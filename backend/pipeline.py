# -*- coding: utf-8 -*-
"""消息落库管道：解析 → 去重入库（与定时爬虫同格式）→ 媒体入队 → 通知上层。

复用现有爬虫项目 weibo_im 的解析器（parser）与存储层（db），
保证实时消息与每日抓取备份的数据格式完全一致（mid 唯一去重）。

补抓边界（为什么不能直接用「库内最新 mid」）
-------------------------------------------
断线重连后，实时推送往往先到：一条最新消息先入库，库内最新 mid 就跳到了缺口
之上。若拿它当补抓的停止边界，第一页翻下来就「衔接上了」，断线期间的缺口被
整条盖住。

所以边界取「断线前已归档到哪」，并在这些时刻冻结：
  * 进程启动（Pipeline 构造早于实时连接启动，此刻库里最新 mid 就是上次归档进度）
  * WS 断开/异常（live.py 调 freeze_boundary，此刻还没有任何断线后的消息入库）

只有补抓真正翻到边界才解冻；一次没补完（页数上限 / 上游拒绝 / 写库失败）保留
冻结值，下次重试从同一个边界继续往下补 —— 不会因为中途来了新消息而提前收工。

结果状态（status）三态，避免「失败」被显示成「成功、新增 0 条」：
  ok       成功（new=0 表示确实没有新消息；new>0 表示已补到边界）
  partial  已写入一部分（new 可能 >0），但还没补完
  error    失败，一条都没补上
"""
from __future__ import annotations

import json
import logging
import sys

from . import settings
from . import store

log = logging.getLogger("weibochatdesk.pipeline")

# 这些消息的 mid 不是「消息游标」：331 撤回通知在推送里没有 id 时，解析器用
# **发送时刻（秒）**当 mid（weibo_im/parser.py: mid = str(info.get("time"))）。
# 它和普通消息的 16 位 mid 不在同一数值空间 —— 一旦被当成补抓边界，
# 「页内最旧 mid <= 边界」永远不成立，补抓就永远接不上（实测：pending 挂了
# 十几次启动，每次白翻 20 页历史、顺带清掉官方客户端未读）。
_TIME_MID_TYPES = (331,)


def _raw_msg_type(raw) -> int:
    """与 weibo_im.parser.parse_message 同口径取 msg_type。"""
    if not isinstance(raw, dict):
        return 0
    info = raw.get("info") if isinstance(raw.get("info"), dict) else {}
    try:
        mt = (raw.get("sub_type") or info.get("type", 321)) if info else raw.get("type", 321)
        return int(mt)
    except Exception:
        return 0


def _raw_mid(raw) -> str:
    """与 parser 同口径取消息 mid（331 缺 id 时退化成 time）。"""
    if not isinstance(raw, dict):
        return ""
    info = raw.get("info") if isinstance(raw.get("info"), dict) else {}
    v = info.get("id") or raw.get("id") or info.get("current_version") or ""
    if not v and _raw_msg_type(raw) in _TIME_MID_TYPES:
        v = info.get("time") or raw.get("time") or ""
    return str(v or "")


class CookieExpiredError(Exception):
    pass


class Pipeline:
    _catchup_locks: dict = {}
    _catchup_locks_guard = None

    def __init__(self, cfg: dict, on_new=None):
        import threading as _th
        self._catchup_locks_guard = _th.Lock()
        self._boundary_lock = _th.Lock()
        # 重试队列单独一把锁：读取 / 入队 / 出队 / **持久化提交** 必须同一把锁串行，
        # 否则「先算快照、锁外再保存」的旧快照会覆盖掉这期间新入队的事件（重启后永久丢失）。
        # 用 RLock：将来若在持锁路径里再入队，同线程不会自锁。
        self._retry_lock = _th.RLock()
        self.cfg = cfg
        self.on_new = on_new or (lambda msgs: None)
        proj = cfg.get("crawler_project_dir")
        if proj and proj not in sys.path:
            sys.path.insert(0, proj)
        import weibo_im.db as wdb
        import weibo_im.crawler as crawler
        try:
            import weibo_im.media as wmedia
        except Exception as e:
            # 外部爬虫项目（crawler_project_dir）版本过旧时可能没有 media 模块：
            # 不能因此让整个服务起不来，只是内置下载队列不可用。
            log.warning("weibo_im.media 不可用（外部爬虫模块过旧？）：%s", e)
            wmedia = None
        from weibo_im.parser import parse_messages

        if not hasattr(crawler, "FetchRejected"):
            log.warning("外部爬虫模块缺少 FetchRejected：上游 result=false 会被当成空页，"
                        "同步状态可能不准（建议使用随包内置的 weibo_im）")

        wdb.set_db_path(cfg["db_path"])
        self.wdb = wdb
        self.wmedia = wmedia          # 内置媒体下载队列（db 模块里没有 download_pending）
        self.crawler = crawler
        self.parse_messages = parse_messages
        self._whitelist = None
        # 下载目录必须与页面读取的 media_root 一致：页面只把 media_root 下的文件
        # 映射成 /media/<rel>，下载器写到别处 → 下载成功也显示不出来。
        root = cfg.get("media_root")
        if root:
            try:
                if wmedia is not None:
                    wmedia.set_media_root(root)
            except Exception as e:
                log.warning("media_root 注入失败（weibo_im.media）：%s", e)
            try:
                import weibo_im.links as wlinks
                wlinks.set_media_root(root)
            except Exception as e:
                log.debug("media_root 注入失败（weibo_im.links）：%s", e)
        self._frozen: dict[int, int] = {}
        self._cursor: dict[int, int] = {}     # 深区已翻到哪（续补用）
        self._top: dict[int, int] = {}        # 上一轮已覆盖到的最新 mid（续补先补增量）
        self._up: dict[int, int] = {}         # 增量段（top 之上）本次已翻到哪（大增量续翻）
        self._pending: dict[int, bool] = {}   # 补抓已开始但未完成（哪怕还没生成断点）
        self._failures: dict[int, list] = {}  # 解析失败样本（mid + 原因），供排查/重试
        self._retry: dict[int, list] = {}     # 写库失败的实时消息（原样保留，单独重试）
        # 外部/旧版解析器可能没有 on_error 参数：首次使用时探测（None=未探测）
        self._parser_reports_errors = None
        # 构造发生在本进程实时连接启动之前：此刻库内最新 mid 就是「上次归档到哪」。
        for gid in (cfg.get("watched_gids") or []):
            try:
                self.freeze_boundary(int(gid), why="startup")
            except Exception as e:
                log.debug("freeze_boundary(%s) @startup: %s", gid, e)
            try:
                # 上次写库失败的实时消息（尤其 331 撤回通知）单独重试一次：
                # 它们的 mid 是时间戳，不能当历史补抓边界，只能原样重存。
                self._retry_queued(int(gid))
            except Exception as e:
                log.debug("retry_queued(%s) @startup: %s", gid, e)

    # ── 补抓进度（持久化，重启后可续补）────────────────────

    def _state_key(self, gid: int) -> str:
        return "catchup_state:%d" % int(gid)

    def _load_state(self, gid: int) -> dict:
        """从库 config 表读回未完成的补抓进度 {boundary, cursor, top, pending}。

        top = 上一轮「已连续归档」到的最新 mid。续补时先把 (top, 现在] 这段增量
        抓完再跳回 cursor，否则续补前新到的消息会被整段跳过（实测漏 30 条）。
        """
        try:
            raw = self.wdb.get_config(self._state_key(gid), "")
        except Exception:
            return {}
        if not raw:
            return {}
        try:
            d = json.loads(raw)
        except Exception:
            return {}
        out = {}
        if isinstance(d, dict):
            for k in ("boundary", "cursor", "top", "up", "boundary_evidence"):
                v = d.get(k)
                if v is not None and str(v).isdigit():
                    out[k] = int(v)
            out["pending"] = bool(d.get("pending"))
            f = d.get("failures")
            if isinstance(f, list):
                out["failures"] = [x for x in f if isinstance(x, dict)][:10]
        return out

    def _save_state(self, gid: int, boundary=None, cursor=None, top=None,
                    pending: bool = False, failures=None, up=None):
        try:
            self.wdb.set_config(self._state_key(gid),
                                json.dumps({"boundary": boundary, "cursor": cursor,
                                            "top": top, "up": up,
                                            "pending": bool(pending),
                                            "failures": list(failures or [])},
                                           ensure_ascii=False))
        except Exception as e:
            log.debug("save catchup state gid=%s: %s", gid, e)

    def _clear_state(self, gid: int):
        try:
            self.wdb.set_config(self._state_key(gid), "")
        except Exception:
            pass

    # ── 写库失败的实时消息：单独重试（绝不参与补抓边界）──────

    def _retry_key(self, gid: int) -> str:
        return "catchup_retry:%d" % int(gid)

    def _load_retry(self, gid: int) -> list:
        try:
            raw = self.wdb.get_config(self._retry_key(gid), "")
        except Exception:
            return []
        if not raw:
            return []
        try:
            v = json.loads(raw)
        except Exception:
            return []
        # 不截断：写库失败的事件（尤其 331 撤回通知）只能靠这条队列补回，
        # 静默丢头几条等于永久丢消息。
        return [x for x in v if isinstance(x, dict)] if isinstance(v, list) else []

    def _save_retry(self, gid: int, queue: list):
        try:
            self.wdb.set_config(self._retry_key(gid),
                                json.dumps(queue, ensure_ascii=False) if queue else "")
        except Exception as e:
            log.debug("save retry(%s): %s", gid, e)

    def _queue_retry(self, gid: int, pms: list):
        """把写库失败的实时消息原样记下来（持久化），下次启动/补抓时单独重试。

        331 撤回通知的 mid 是发送时刻，不能当历史补抓边界，只能走这条路：
        原始解析结果原样保留、逐条重试，而不是把「时间戳 - 1」冻成边界。
        队列不设上限（截断会静默丢事件）。

        入队与持久化必须在**同一把锁**内完成：先算快照、锁外再保存的话，另一个线程
        可能在两步之间入队并保存，随后旧快照把新事件覆盖掉（重启后永久丢失）。
        """
        gid = int(gid)
        if not gid or not pms:
            return
        with self._retry_lock:
            if gid not in self._retry:
                self._retry[gid] = self._load_retry(gid)
            cur = list(self._retry.get(gid) or [])
            seen = {str(x.get("mid") or "") for x in cur}
            for pm in pms:
                mid = str(pm.get("mid") or "")
                if not mid or mid in seen:
                    continue
                cur.append(pm)
                seen.add(mid)
            self._retry[gid] = cur
            self._save_retry(gid, list(cur))      # 锁内提交：旧快照不可能后写覆盖

    def _retry_queued(self, gid: int) -> list:
        """重试之前写库失败的实时消息，返回本轮真正处理掉的消息。

        出队只能移除**本轮确认处理过**的事件（刚写入成功、或库里已经存在）；
        重试期间新入队的事件必须保留 —— 所以结尾要拿「当前队列」做减法，
        不能用开始时的快照 `left` 覆盖回去（那会把并发入队的事件连同持久化一起删掉）。
        结尾的「减法 + 持久化」同样在同一把锁内完成（见 _queue_retry 的说明）。
        """
        gid = int(gid)
        with self._retry_lock:
            if gid not in self._retry:
                self._retry[gid] = self._load_retry(gid)
            q = list(self._retry.get(gid) or [])
        if not q:
            return []
        done: list = []
        for pm in q:
            try:
                self.wdb.save_message(pm)      # 返回 False = 已在库里，同样算处理完
            except Exception as e:
                log.debug("retry save_message(%s): %s", pm.get("mid"), e)
                continue
            done.append(pm)
        if not done:
            return []
        done_mids = {str(pm.get("mid") or "") for pm in done}
        with self._retry_lock:
            # 以内存里的「当前队列」为准做减法；再把盘上可能比内存更完整的快照并进来
            # （防止较旧的队列快照覆盖较新的持久化结果）。
            cur = list(self._retry.get(gid) or [])
            seen = {str(pm.get("mid") or "") for pm in cur}
            for pm in self._load_retry(gid):
                mid = str(pm.get("mid") or "")
                if mid and mid not in seen:
                    cur.append(pm)
                    seen.add(mid)
            remain = [pm for pm in cur if str(pm.get("mid") or "") not in done_mids]
            if remain:
                self._retry[gid] = remain
            else:
                self._retry.pop(gid, None)
            self._save_retry(gid, list(remain))   # 锁内提交：与入队串行，不会被旧快照覆盖
        log.info("重试写库成功 gid=%s %d 条（%s）%s", gid, len(done),
                 ", ".join(str(x.get("mid")) for x in done[:3]),
                 "，剩余 %d 条待重试" % len(remain) if remain else "")
        try:
            self.on_new(done)
        except Exception as e:
            log.debug("on_new (retry): %s", e)
        return done

    # ── 补抓边界 ──────────────────────────────────────────

    def _mid_usable(self, gid: int, mid) -> bool:
        """这个 mid 能不能当历史补抓游标：库里查得到，且不是 331（时间戳当 mid）。

        不按位数判断：边界值可能来自历史状态，唯一靠得住的证据是「库里的这条消息
        到底是什么类型」；查不到就不认（交给 _conservative_boundary 兜底）。
        """
        try:
            m = int(mid)
        except Exception:
            return False
        if m <= 0:
            return False
        try:
            row = self.wdb.get_conn().execute(
                "SELECT msg_type FROM messages WHERE gid=? AND mid=? LIMIT 1",
                (int(gid), str(m))).fetchone()
        except Exception:
            # 查询失败 ≠ 边界可疑：别因一次 DB 抖动就把边界清成 0 去重扫
            return True
        return bool(row) and int(row[0] or 0) not in _TIME_MID_TYPES

    def _latest_catchup_mid(self, gid: int) -> int | None:
        """库内最新一条「能当补抓游标」的消息 mid（跳过 331 时间戳 mid）。

        绝不能退回 wdb.get_latest_mid 这种「取最新一条（含 331）」的写法 —— 那正是
        本次事故的来源：撤回通知恰好在最后一条，边界就被冻成了发送时刻。
        """
        try:
            row = self.wdb.get_conn().execute(
                "SELECT mid FROM messages WHERE gid=? AND msg_type NOT IN (331) "
                "ORDER BY created_at DESC, id DESC LIMIT 1", (int(gid),)).fetchone()
            if row and row[0] and str(row[0]).isdigit():
                return int(row[0])
        except Exception as e:
            log.debug("latest_catchup_mid(%s): %s", gid, e)
        return None

    def _recover_boundary(self, gid: int, polluted_mid, state: dict | None = None) -> int:
        """脏边界的恢复：只有「可验证的原归档进度」才敢用，否则回退到 0 重扫。

        331 的 mid 只是**撤回发生的时刻**，它证明不了那之前的缺口已经补完 ——
        撤回之前完全可能就有没补完的旧缺口（实测反例：原边界 …0009，按撤回时间反推
        得到 …0200，补两页就报 ok、清掉 pending，中间 190 条永远丢掉）。
        「某条消息已经在库里」同样不是证据：它只说明这一条到了，不说明它是连续的。

        唯一接受的证据是状态里显式记录、且**比脏边界更旧**的 `boundary_evidence`
        （人工/日志核对出来的原归档进度；必须是能当游标的 mid、不是 331）。
        没有任何证据就返回 0 —— 从历史重新扫，靠分页续补把缺口补完。
        """
        hint = (state or {}).get("boundary_evidence")
        try:
            h = int(hint) if hint is not None else 0
        except Exception:
            h = 0
        try:
            polluted = int(polluted_mid)
        except Exception:
            polluted = 0
        if h > 0 and h < polluted and self._mid_usable(gid, h):
            log.warning("补抓边界按 boundary_evidence=%s 恢复（脏边界 %s）", h, polluted_mid)
            return h
        return 0

    def _repair_state(self, gid: int, st: dict, why: str = "") -> dict:
        """修正持久化的补抓进度（脏边界 / 无效断点），返回修正后的字段。

        * 边界必须来自「能当游标的 mid」：331 撤回通知的 mid 是发送时刻（秒），
          一旦被冻成边界，`页内最旧 mid <= 边界` 永远不成立 → 永远接不上。
          发现这种边界时**不能按时间反推**（撤回前可能就有没补完的旧缺口），
          只能从可验证的 `boundary_evidence` 恢复，否则用 0 从历史重扫。
          **绝不用「当前最新正常消息」**：那可能是断线后先到的实时推送，会把缺口盖住。
        * 断点必须严格大于边界：`cursor <= boundary` 是旧状态残留（这次事故里
          cursor=10-22、boundary=11-18），扫描会一路往回翻已归档的旧历史。
          清掉 cursor/top/up，从最新重新扫。
        pending / failures 一律保留：缺口没补完的事实没变。
        """
        gid = int(gid)
        b = st.get("boundary")
        cursor = st.get("cursor")
        top = st.get("top")
        up = st.get("up")
        if b is not None and int(b) > 0 and not self._mid_usable(gid, b):
            newb = self._recover_boundary(gid, b, st)
            log.warning("补抓边界不可用 gid=%s mid=%s（撤回通知的时间戳 mid 或库里查不到）"
                        "→ 改用 %s%s", gid, b, newb,
                        "（从历史重扫）" if newb == 0 else "")
            b, cursor, top, up = newb, None, None, None
        if cursor is not None and b is not None and int(cursor) <= int(b):
            log.warning("补抓断点无效 gid=%s cursor=%s <= boundary=%s"
                        "（旧状态残留）→ 清除断点，从最新重扫", gid, cursor, b)
            cursor = top = up = None
        return {"boundary": b, "cursor": cursor, "top": top, "up": up,
                "pending": st.get("pending"), "failures": st.get("failures")}

    def _repair_current(self, gid: int) -> None:
        """把内存里的脏补抓进度修掉（启动/写库失败/旧状态都可能留下）。

        与 _repair_state 同一套规则，只是作用对象是内存字典；内存与持久化一起改。
        """
        gid = int(gid)
        with self._boundary_lock:
            st = {"boundary": self._frozen.get(gid), "cursor": self._cursor.get(gid),
                  "top": self._top.get(gid), "up": self._up.get(gid),
                  "pending": self._pending.get(gid)}
            failures = list(self._failures.get(gid) or [])
        rep = self._repair_state(gid, st)
        if (rep["boundary"] == st["boundary"] and rep["cursor"] == st["cursor"]
                and rep["top"] == st["top"] and rep["up"] == st["up"]):
            return
        with self._boundary_lock:
            if rep["boundary"] is None:
                self._frozen.pop(gid, None)
            else:
                self._frozen[gid] = int(rep["boundary"])
            for key, store in (("cursor", self._cursor), ("top", self._top),
                               ("up", self._up)):
                if rep[key] is None:
                    store.pop(gid, None)
                else:
                    store[gid] = int(rep[key])
            pending = bool(st["pending"])
        self._save_state(gid, rep["boundary"], rep["cursor"], rep["top"],
                         pending, failures, rep["up"])

    def freeze_boundary(self, gid: int, why: str = "",
                        pending: bool | None = None) -> int | None:
        """冻结补抓边界 = 断线前已归档到的最新 mid（幂等，取较小值）。

        已有冻结值时取较小者：连续断线 / 多次重试期间缺口只会往下延伸，
        边界不能被后到的消息抬高，否则缺口会被再次掩盖。

        同时把「已翻到哪（cursor）」一起持久化到库 config 表：进程重启后
        还能从断点继续补，而不是从头把已知的页再翻一遍。
        """
        gid = int(gid)
        with self._boundary_lock:
            cur = self._frozen.get(gid)
            cur_cursor = self._cursor.get(gid)
            cur_top = self._top.get(gid)
            cur_up = self._up.get(gid)
            cur_pending = self._pending.get(gid)
        if cur is None:
            st = self._load_state(gid)      # 重启后恢复未完成的进度
            if st:
                cur_pending = bool(st.get("pending")) or bool(cur_pending)
                if st.get("failures"):
                    self._failures[gid] = list(st["failures"])
                st = self._repair_state(gid, st, why="load")
                if st.get("boundary") is not None:
                    cur = st["boundary"]
                    cur_cursor = st.get("cursor")
                    cur_top = st.get("top")
                    cur_up = st.get("up")
        elif not self._mid_usable(gid, cur):
            # 内存里的边界也可能是脏的（运行中被写进来）：同样就地修
            st = self._repair_state(gid, {"boundary": cur, "cursor": cur_cursor,
                                          "top": cur_top, "up": cur_up,
                                          "pending": cur_pending}, why="memory")
            cur = st["boundary"]
            cur_cursor, cur_top, cur_up = st["cursor"], st["top"], st["up"]
        # 边界只能取「能当游标的 mid」：跳过 331（它的 mid 是发送时刻）
        latest = self._latest_catchup_mid(gid)
        latest_i = int(latest) if (latest is not None and str(latest).isdigit()) else None
        with self._boundary_lock:
            if latest_i is None:
                # 库是空的：没有「已归档到哪」可言，用 0 表示「下面全都没归档」。
                # 此时若先收到一条实时推送，也不能把它当成边界（否则只补最后一页，
                # 前面 156 条会被漏掉却返回成功）。
                val = cur if cur is not None else 0
            elif cur is None:
                val = latest_i
            else:
                val = min(cur, latest_i)
            self._frozen[gid] = val
            # 修复结果里被清成 None 的字段要**显式删掉**：只“不再赋值”会让内存继续用
            # 旧断点（持久化已是 null），重启前后行为不一致。
            for _v, _store in ((cur_cursor, self._cursor), (cur_top, self._top),
                               (cur_up, self._up)):
                if _v is None:
                    _store.pop(gid, None)
                else:
                    _store[gid] = int(_v)
            # pending 由调用方决定：断线/补抓未完成 → True；启动冻结 → 保留原值
            if pending is not None:
                cur_pending = bool(pending)
            self._pending[gid] = bool(cur_pending)
            cur_failures = list(self._failures.get(gid) or [])
        self._save_state(gid, val, cur_cursor, cur_top, bool(cur_pending),
                         cur_failures, cur_up)
        if why and val is not None:
            log.info("补抓边界冻结 gid=%s mid=%s%s（%s）", gid, val,
                     "，断点 %s" % cur_cursor if cur_cursor else "", why)
        return val

    def release_boundary(self, gid: int) -> bool:
        """解除冻结（缺口已接上，或明确决定不补这段时间的缺口）。"""
        gid = int(gid)
        with self._boundary_lock:
            had = self._frozen.pop(gid, None) is not None
            self._cursor.pop(gid, None)
            self._top.pop(gid, None)
            self._up.pop(gid, None)
            self._pending.pop(gid, None)
            self._failures.pop(gid, None)
        self._clear_state(gid)
        return had

    def boundary(self, gid: int) -> int | None:
        with self._boundary_lock:
            return self._frozen.get(int(gid))

    def cursor(self, gid: int) -> int | None:
        """本缺口已经翻到哪（下一页从比它更旧的开始）；没有则 None。"""
        with self._boundary_lock:
            return self._cursor.get(int(gid))

    def up_cursor(self, gid: int) -> int | None:
        """增量段（top 之上）本次已翻到哪；用于「新增远超单轮页数」时续翻。"""
        with self._boundary_lock:
            return self._up.get(int(gid))

    def mark_incomplete(self, gid: int, retry_from: int | None = None, why: str = ""):
        """记录「有消息没入库」，并留下能重新抓到的边界。

        实时推送的写库/解析失败不会自己重试。若不在这里留位置，下一次同步会拿
        「库内最新 mid」当边界，一页就判定接上，那条消息永远缺失。
        retry_from = 失败消息的 mid - 1：补抓会翻到它之前，把这条重新抓一遍。
        """
        gid = int(gid)
        with self._boundary_lock:
            cur = self._frozen.get(gid)
            if retry_from is not None and int(retry_from) > 0:
                self._frozen[gid] = min(cur, int(retry_from)) if cur is not None else int(retry_from)
            if self._frozen.get(gid) is None:
                # 只能用「能当游标的 mid」：331 的时间戳 mid 会把边界拽进另一空间
                latest = self._latest_catchup_mid(gid)
                self._frozen[gid] = int(latest) if latest is not None else 0
            self._pending[gid] = True
            boundary = self._frozen.get(gid)
            cursor = self._cursor.get(gid)
            top = self._top.get(gid)
            up = self._up.get(gid)
            failures = list(self._failures.get(gid) or [])
        self._save_state(gid, boundary, cursor, top, True, failures, up)
        if why:
            log.warning("入库未完成 gid=%s（%s）：保留回补边界 %s", gid, why, boundary)

    def top(self, gid: int) -> int | None:
        """上一轮已连续归档到的最新 mid（续补时先补它之上的增量）。"""
        with self._boundary_lock:
            return self._top.get(int(gid))

    def pending(self, gid: int) -> bool:
        """补抓是否「已开始但未完成」：哪怕第一页就失败、还没有翻页断点，也算。"""
        gid = int(gid)
        with self._boundary_lock:
            if self._pending.get(gid):
                return True
            return self._cursor.get(gid) is not None

    def _set_progress(self, gid: int, cursor: int | None = None, top: int | None = None,
                      pending: bool | None = None, up: int | None = None,
                      clear_up: bool = False):
        gid = int(gid)
        with self._boundary_lock:
            if cursor is not None:
                self._cursor[gid] = int(cursor)
            if top is not None:
                self._top[gid] = int(top)
            if clear_up:
                self._up.pop(gid, None)
            elif up is not None:
                self._up[gid] = int(up)
            if pending is not None:
                self._pending[gid] = bool(pending)
            boundary = self._frozen.get(gid)
            cur_cursor = self._cursor.get(gid)
            cur_top = self._top.get(gid)
            cur_pending = self._pending.get(gid, False)
            cur_failures = list(self._failures.get(gid) or [])
            cur_up = self._up.get(gid)
        self._save_state(gid, boundary, cur_cursor, cur_top, bool(cur_pending),
                         cur_failures, cur_up)

    # ── 内部 ──────────────────────────────────────────────

    def _whitelist_get(self):
        if self._whitelist is None:
            try:
                self._whitelist = self.wdb.get_image_whitelist()
            except Exception:
                self._whitelist = set()
        return self._whitelist

    def _enqueue_media(self, pm: dict):
        if not self.cfg.get("download_media", True):
            return
        if not (pm.get("fid") and pm.get("media_orig_url")):
            return
        if pm.get("media_type") in (10, 13):
            return  # 视频不保存（与爬虫一致）
        wl = self._whitelist_get()
        if pm.get("media_type") == 1 and wl and pm.get("sender_id") not in wl:
            return
        try:
            self.wdb.save_media_file(
                fid=pm["fid"], gid=pm["gid"], mid=pm["mid"],
                media_type=pm["media_type"], orig_url=pm["media_orig_url"])
        except Exception as e:
            log.debug("save_media_file: %s", e)

    # ── 对外 ──────────────────────────────────────────────

    def _handle_raw_report(self, raws: list[dict], default_gid: int | None = None) -> dict:
        """解析 + 入库，返回详细统计。

        parsed=解析成功条数，skipped=主动跳过（群不在监控列表），
        failed=写库失败，parse_failed=单条解析失败（脏数据，必须让上层看见）。
        """
        parse_errors: list[dict] = []

        def _on_parse_error(mid, raw, exc):
            parse_errors.append({"mid": str(mid or ""),
                                 "why": str(exc)[:160] if exc else "parse failed"})

        if self._parser_reports_errors is None:
            try:
                import inspect
                self._parser_reports_errors = "on_error" in inspect.signature(
                    self.parse_messages).parameters
            except Exception:
                self._parser_reports_errors = False
            if not self._parser_reports_errors:
                log.warning("解析器不支持 on_error：单条解析失败只能记日志，"
                            "同步状态可能把「少存一条」显示成成功（建议用随包内置的 weibo_im）")
        try:
            if self._parser_reports_errors:
                pms = self.parse_messages(raws, default_gid=default_gid,
                                          on_error=_on_parse_error)
            else:
                pms = self.parse_messages(raws, default_gid=default_gid)
        except Exception as e:
            log.warning("parse_messages: %s", e)
            return {"new": [], "parsed": 0, "skipped": 0, "failed": 0,
                    "parse_failed": len(raws), "parse_errors": [],
                    "errors": [f"parse_messages: {e}"]}
        new: list[dict] = []
        failed = 0
        failed_mids: list[str] = []
        failed_pms: list[dict] = []
        skipped = 0
        errors: list[str] = []
        for pm in pms:
            if self.cfg["watched_gids"] and pm["gid"] not in self.cfg["watched_gids"]:
                skipped += 1
                continue
            try:
                inserted = self.wdb.save_message(pm)
            except Exception as e:      # DBWriteError / 其它写库异常
                failed += 1
                failed_mids.append(str(pm.get("mid") or ""))
                failed_pms.append(pm)       # 原样留着单独重试（不参与补抓边界）
                if len(errors) < 5:
                    errors.append(f"{pm.get('mid')}: {e}")
                log.warning("save_message(%s): %s", pm.get("mid"), e)
                continue
            if inserted:
                new.append(pm)
                self._enqueue_media(pm)
        if parse_errors or failed_mids:
            # 记录样本 + 留下「回补边界」：这些消息还没归档，下一次补抓/重启要能
            # 重新抓到并重试，不能悄悄少一条（实时推送路径尤其重要 —— 它不会自己重试）。
            gid_for_state = int(default_gid or 0) or (int(pms[0]["gid"]) if pms else 0)
            bad = [x["mid"] for x in parse_errors] + failed_mids
            # 331 撤回通知的 mid 是发送时刻（秒），「它 - 1」同样不是消息游标：
            # 拿它当边界会把边界拽进另一数值空间（本次补抓空转事故就是这么来的）。
            # 这类事件只能原样进重试队列，由 _retry_queued 单独补存。
            time_mids = {_raw_mid(r) for r in raws if _raw_msg_type(r) in _TIME_MID_TYPES}
            nums = [int(m) for m in bad
                    if str(m).isdigit() and str(m) not in time_mids]
            retry_from = (min(nums) - 1) if nums else None
            if gid_for_state:
                with self._boundary_lock:
                    cur = list(self._failures.get(gid_for_state) or [])
                    cur.extend(parse_errors)
                    cur.extend({"mid": m, "why": "write failed"} for m in failed_mids)
                    self._failures[gid_for_state] = cur[:10]
                if failed_pms:
                    # 只有「mid 不能当游标」的消息（331 撤回通知）才进重试队列；
                    # 普通消息仍走边界回补（历史接口能重新抓到，已有回归测试守着）。
                    queued = [pm for pm in failed_pms
                              if str(pm.get("mid") or "") in time_mids]
                    if queued:
                        self._queue_retry(gid_for_state, queued)
                if retry_from is not None or parse_errors:
                    try:
                        self.mark_incomplete(gid_for_state, retry_from,
                                             why=f"{len(bad)} 条未入库")
                    except Exception as e:
                        log.debug("mark_incomplete: %s", e)
                elif failed_pms:
                    log.warning("gid=%s %d 条实时消息写库失败（时间戳 mid，如 331 撤回通知）："
                                "已进单独重试队列，不冻补抓边界",
                                gid_for_state, len(failed_pms))
            if parse_errors:
                log.warning("解析失败 %d 条（gid=%s）：%s", len(parse_errors),
                            gid_for_state or "?", "; ".join(
                                f"{x['mid']}: {x['why']}" for x in parse_errors[:3]))
                errors.extend(f"parse {x['mid']}: {x['why']}" for x in parse_errors[:5])
        if new:
            try:
                self.on_new(new)
            except Exception as e:
                log.debug("on_new: %s", e)
            # 新消息入库 → 该群的引用反查缓存（尤其"未找到"）立刻作废。
            # 实时、启动补抓、手动同步都走这里；外部 backfill.py 走库层，由 TTL 兜底。
            try:
                for _g in {int(m.get("gid") or 0) for m in new if m.get("gid")}:
                    store.bump_quote_version(_g)
            except Exception as e:
                log.debug("bump_quote_version: %s", e)
        return {"new": new, "parsed": len(pms), "skipped": skipped,
                # 解析器主动跳过（SKIP_TYPES 等）：不是失败，也不该算进缺口
                "skipped_parser": max(0, len(raws) - len(pms) - len(parse_errors)),
                "failed": failed, "parse_failed": len(parse_errors),
                "parse_errors": parse_errors, "errors": errors}

    def archive_sent(self, raw: dict, gid: int, mid: str | None = None) -> dict:
        """归档「本工具刚发出去」的消息（复用正常解析/入库/媒体/版本失效/失败处理）。

        发送成功只代表上游收下了；本地入库可能失败。返回：
          {mid, inserted, archived, error}
        archived=False 时保留补抓边界（用这条消息的有效 mid 定位），下一次同步或重启
        能重新抓到并补回。已有记录走 INSERT OR IGNORE，不会重复入库/重复广播。
        """
        gid = int(gid)
        mid = str(mid or "").strip()
        if not mid:
            for key in ("id", "mid"):
                v = (raw or {}).get(key)
                if v is not None and str(v).strip().isdigit() and int(str(v).strip()) > 0:
                    mid = str(v).strip()
                    break
        if mid.isdigit() and int(mid) > 0:
            # 发送响应有时只给 mid、不给 id。共用解析器（外置爬虫可能仍在用旧版）
            # 不认 mid，这里只归一化归档用的副本：已验证的 mid 填进 id。
            cur_id = str((raw or {}).get("id") or "").strip()
            if not (cur_id.isdigit() and int(cur_id) > 0):
                raw = dict(raw or {})
                raw["id"] = mid
        report = self._handle_raw_report([raw], default_gid=gid)
        failed = int(report.get("failed") or 0) + int(report.get("parse_failed") or 0)
        skipped = int(report.get("skipped") or 0)
        archived = (not failed
                    and int(report.get("parsed") or 0) - skipped > 0)
        error = ""
        if failed:
            error = "; ".join(report.get("errors") or []) or f"{failed} 条消息未入库"
        elif not archived:
            error = "消息未入库（解析器跳过或群不在监控列表）"
        if not archived and mid.isdigit() and int(mid) > 0:
            # 兜底：整批解析异常等路径不会经过 _handle_raw_report 的边界逻辑，
            # 这里用有效消息 ID 明确留下「从哪条之前重抓」。
            try:
                self.mark_incomplete(gid, int(mid) - 1,
                                     why="发送成功但本地归档未完成")
            except Exception as e:
                log.debug("archive_sent mark_incomplete: %s", e)
        return {"mid": mid, "inserted": bool(report.get("new")),
                "archived": archived, "error": error or None}

    def handle_raw(self, raws: list[dict], default_gid: int | None = None) -> list[dict]:
        """raws: REST 格式消息或 CometD 推送 data 对象列表。返回新入库消息。"""
        return self._handle_raw_report(raws, default_gid)["new"]

    def catch_up(self, gid: int, max_pages: int = 30) -> dict:
        """增量补齐：从最新往前翻页，翻到与「断线前已归档」的边界衔接为止。"""
        with self._catchup_locks_guard:
            lock = self._catchup_locks.setdefault(gid, __import__("threading").Lock())
        with lock:
            return self._catch_up_locked(gid, max_pages)

    def _catch_up_locked(self, gid: int, max_pages: int = 30) -> dict:
        wdb, crawler = self.wdb, self.crawler
        cookie, _src = settings.read_cookie()
        boundary = self.boundary(gid)
        if not cookie:
            return self._result(gid, 0, boundary, status="error", error="no cookie")
        # 之前写库失败的实时消息先单独重试（331 的时间戳 mid 不能当边界，只能这样补回）
        try:
            self._retry_queued(gid)
        except Exception as e:
            log.debug("retry_queued(%s): %s", gid, e)
        # 旧版本/写库失败路径可能留下脏进度（331 时间戳边界、断点落在边界之外）：
        # 补之前先修，否则 `页内最旧 mid <= 边界` 永不成立，补抓只会空转。
        self._repair_current(gid)
        boundary = self.boundary(gid)
        session = crawler.make_session(cookie)
        if boundary is None:
            # 没有冻结边界（本进程已补完 / 从未断线）：以当前库内最新 mid 为界。
            # 只能用「能当游标的 mid」（跳过 331 的时间戳 mid）。
            latest = self._latest_catchup_mid(gid)
            boundary = int(latest) if latest is not None else None
            if boundary is not None:
                # 这轮用的是「临时边界」，必须冻结+落盘：否则补到页数上限时，
                # 下一轮会把「这一轮刚补进来的最新 mid」当成边界，第一页就判定
                # 接上、返回成功，剩下的缺口永远补不到。
                self.freeze_boundary(gid, why="同步开始（临时边界转正）")
                boundary = self.boundary(gid) or boundary
        if boundary is not None:
            # 「已开始但未完成」必须在开翻之前落盘：即使第一页就写库失败、还没生成
            # 翻页断点，快速重启后也要按原边界重试，不能被「心跳新鲜 + 无断点」跳过。
            self._set_progress(gid, pending=True)

        new_count = 0
        pages = 0
        failed = 0
        parse_failed = 0
        errors: list[str] = []
        joined = False
        fetch_error = ""
        # 续补：上次（或上个进程）已经翻到 cursor，下一页从比它更旧的开始。
        # 但第一页仍要从「最新」抓一遍 —— 上次跑到一半之后、停机期间新到的消息
        # 都在 cursor 之上，只从 cursor 往下翻会把它们漏掉。
        resume_cursor = self.cursor(gid) if boundary is not None else None
        prev_top = self.top(gid) if boundary is not None else None
        up_cursor = self.up_cursor(gid) if boundary is not None else None
        max_mid = None
        # 「增量段」= prev_top 之上的新消息。没有断点、也没有增量进度时，
        # 直接从最新往下翻（不需要先补增量）。
        in_deep = resume_cursor is None and up_cursor is None
        jump_to_up = up_cursor is not None   # 先补一页最新，再跳到上次的增量进度
        run_top = None                   # 本轮看到的最新 mid（进深区时落盘）
        # 两个「可重试位置」要各自保护，不能共用一个标志：
        #   phase1_failed → 不推进 top（增量段已覆盖到哪），否则续补前新到的脏消息
        #                   会被算进「已覆盖」，重试时整段被跳过；
        #   deep_failed   → 不推进 cursor（向旧翻到哪），否则重试会从失败页下方开始。
        # 只要解析失败，对应位置就停在失败页之前；下一轮重新抓到这一页、解析通过后继续。
        phase1_failed = False
        deep_failed = False
        for _page in range(max_pages):
            pages += 1
            try:
                msgs = crawler.fetch_messages(session, gid, count=50, max_mid=max_mid or None)
            except crawler.CookieExpiredError:
                raise CookieExpiredError("Cookie 已过期 (error_code=21301)")
            except Exception as e:
                # FetchRejected（上游 result=false / 限流）与网络错误都在这里：
                # 这不是「没有更早的消息」，不能当成补完了。
                fetch_error = (("上游拒绝：" if type(e).__name__ == "FetchRejected"
                                else f"{type(e).__name__}: ") + str(e))[:300]
                log.warning("catch-up gid=%s 第 %d 页取数失败: %s", gid, pages, fetch_error)
                break
            if not msgs:
                joined = True       # 空页 = 没有更早的历史，衔接完成
                break
            newest_id = str(msgs[-1].get("id") or "")
            oldest_id = str(msgs[0].get("id") or "")
            if run_top is None and newest_id.isdigit():
                run_top = int(newest_id)
            # 先整页入库再判断衔接：临界页常同时含「已知旧消息 + 新增消息」，
            # 旧消息靠 INSERT OR IGNORE 去重，若在入库前 break 会把页内的新消息一起丢掉
            # （库里最新 mid 晚于页内最旧 mid 时必然触发——小缺口补抓永远失效）。
            rep = self._handle_raw_report(msgs, default_gid=gid)
            new_count += len(rep["new"])
            failed += rep["failed"]
            parse_failed += rep.get("parse_failed", 0)
            errors.extend(rep["errors"])
            if rep["failed"]:
                # 本页有写库失败：立刻停。继续往下翻会让断点越过这一页，重试时
                # 就跳过失败的那几条，最后还报成功。
                # 断点保持在上一次「全部写入成功」的页，下一轮会重抓这一页。
                log.warning("catch-up gid=%s 第 %d 页有 %d 条写库失败，停在断点等待重试",
                            gid, pages, rep["failed"])
                break
            if boundary is not None and oldest_id.isdigit() and int(oldest_id) <= boundary:
                joined = True       # 页内最旧已翻到断线前进度，更早的不用再翻
                break
            if not in_deep:
                # 续补的第一段：先把「上次覆盖点 prev_top 之上」的增量补完，再跳回旧断点。
                # 只抓最新一页就跳会漏掉中间那段。
                if rep.get("parse_failed"):
                    phase1_failed = True      # 增量段有脏数据：top 不能前移
                done = ((not prev_top)
                        or (oldest_id.isdigit() and int(oldest_id) <= prev_top)
                        or len(msgs) < 50)
                if done:
                    in_deep = True
                    max_mid = resume_cursor or oldest_id
                    if boundary is not None and run_top and not phase1_failed:
                        self._set_progress(gid, top=run_top, clear_up=True)
                    continue
                if jump_to_up:
                    # 已经先抓过最新一页：跳到上次的增量进度继续，不从最新页重翻
                    #（新增 2510 条 > 单轮 50 页时，否则每轮都把同样的 50 页重抓一遍）
                    jump_to_up = False
                    max_mid = up_cursor
                    continue
                max_mid = oldest_id
                if boundary is not None and not phase1_failed:
                    # 记录增量段翻到哪：本轮页数用尽也能在下一轮接着补
                    self._set_progress(gid, up=int(oldest_id))
                continue
            if len(msgs) < 50:
                joined = True       # 深区出现短页 = 历史到底
                break
            if rep.get("parse_failed"):
                deep_failed = True
            if oldest_id.isdigit():
                max_mid = oldest_id
                # 每翻完一页就落盘「已翻到哪」：进程重启/页数上限后能接着补，
                # 不会下次又从最新页重翻一遍已知的 50 页。
                # 但本轮一旦有解析失败，断点就停在失败页之前（见 deep_failed）。
                if boundary is not None and not deep_failed:
                    # 增量段（phase 1）有解析失败时不能顺手把 top 抬上去，
                    # 否则下次续补会以为那段已经覆盖过，失败的那条永远补不到。
                    self._set_progress(gid, cursor=int(oldest_id),
                                       top=None if phase1_failed else run_top)

        if joined and not failed and not parse_failed:
            # 缺口已接上：解除冻结，后续补抓重新以「当前最新」为界
            self.release_boundary(gid)
        if new_count:
            try:
                wdb.refresh_group_range(gid)
            except Exception:
                pass

        if joined and not failed and not parse_failed:
            status, error = "ok", ""
        elif not new_count and not joined and not parse_failed:
            status, error = "error", (fetch_error or (errors[0] if errors else "补抓失败"))
        else:
            status = "partial"
            if fetch_error:
                error = fetch_error
            elif failed:
                error = f"{failed} 条写库失败：{errors[0] if errors else ''}"
            elif parse_failed:
                # 解析失败不会自己好：记录 + 保留边界，等修好数据/升级解析器后重试
                sample = errors[0] if errors else ""
                error = (f"{parse_failed} 条解析失败（已跳过，未归档）：{sample}"
                         if sample else f"{parse_failed} 条解析失败（已跳过，未归档）")
            else:
                error = f"达到页数上限（{pages} 页），更早的缺口还没补完，可再次同步继续"
        res = self._result(gid, new_count, boundary, status=status, error=error)
        res["pages"] = pages
        res["failed"] = failed
        res["parse_failed"] = parse_failed
        res["failures"] = list(self._failures.get(int(gid)) or [])[-5:]
        if new_count or status != "ok":
            log.info("catch-up gid=%s new=%d status=%s pages=%d %s",
                     gid, new_count, status, pages, error or "")
        return res

    def _result(self, gid: int, new_count: int, boundary: int | None,
                status: str = "ok", error: str = "") -> dict:
        cur = self.boundary(gid)
        return {
            "gid": gid, "new": new_count, "status": status,
            "partial": status == "partial", "ok": status == "ok",
            "gap": cur is not None, "boundary": boundary,
            "pending": self.pending(gid),
            "error": error or None,
        }
