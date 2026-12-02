# -*- coding: utf-8 -*-
"""数据读取层：历史库（只读）查询、消息富化、媒体路径解析。"""
from __future__ import annotations

import json
import html as html_mod
import logging
import re
import sqlite3
import threading
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from urllib.parse import quote as _urlquote

from . import settings
from .quoting import parse_message_text

log = logging.getLogger("weibochatdesk.store")

TZ = timezone(timedelta(hours=8))

# 微博官方「粉丝群」助手 (sid=5394206608)：其消息本质是系统通知
# （防诈提醒 / 成员升级 / 签到 / 红包手气等，实测 34670 条全部如此）。
# 统一按系统消息样式展示（与撤回一致），并从成员列表与统计榜单中排除。
SYSTEM_SENDER_IDS = {5394206608}
_SYS_SENDER_SQL = ",".join(str(x) for x in sorted(SYSTEM_SENDER_IDS))

_MEDIA_EXTS_IMAGE = {".jpg", ".jpeg", ".png", ".gif", ".webp", ".bmp", ".heic"}

# 微博 mid ↔ bid 的 base62 字母表（数字、小写、大写）
_B62 = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ"


# ── 连接 ─────────────────────────────────────────────────────


def connect_ro() -> sqlite3.Connection:
    cfg = settings.get()
    path = Path(cfg["db_path"]).as_posix()
    conn = sqlite3.connect(f"file:{_urlquote(path)}?mode=ro", uri=True, timeout=20)
    conn.row_factory = sqlite3.Row
    return conn


def _q(conn, sql: str, params=()):
    """执行查询；带索引提示的语句在索引不存在时自动去掉提示重试。"""
    try:
        return conn.execute(sql, params)
    except sqlite3.OperationalError as e:
        if "no such index" in str(e) and "INDEXED BY" in sql:
            return conn.execute(re.sub(r"\s+INDEXED BY\s+\w+", "", sql), params)
        raise


# ── 搜索覆盖索引 ────────────────────────────────────────────
# 子串搜索是 LIKE '%词%'，索引没法直接命中；但把 text 放进 (gid, created_at, id, text)
# 索引后，扫描只读索引页，不必回主表取每行的 raw_json —— 冷热都能差一个数量级。
# 新建库在 weibo_im/db.py 建表时就带上；老库启动时后台补建（见 ensure_search_index）。
SEARCH_INDEX = "idx_msg_search"
_SEARCH_INDEX_SQL = ("CREATE INDEX IF NOT EXISTS idx_msg_search "
                     "ON messages(gid, created_at, id, text, sender_id)")


def ensure_search_index() -> bool:
    """老库补建搜索覆盖索引；已存在/建不了都返回 False，搜索照常可用（只是慢）。"""
    conn = None
    try:
        cfg = settings.get()
        path = Path(cfg["db_path"]).as_posix()
        conn = sqlite3.connect(f"file:{_urlquote(path)}?mode=rw", uri=True, timeout=60)
        conn.execute("PRAGMA busy_timeout=60000")
        if conn.execute("SELECT 1 FROM sqlite_master WHERE type='index' AND name=?",
                        (SEARCH_INDEX,)).fetchone():
            return False
        t = time.time()
        conn.execute(_SEARCH_INDEX_SQL)
        conn.commit()
        log.info("搜索覆盖索引 %s 已建立（%.1fs）", SEARCH_INDEX, time.time() - t)
        return True
    except Exception as e:
        log.warning("搜索覆盖索引检查/建立失败（搜索仍可用，只是更慢）: %s", e)
        return False
    finally:
        if conn is not None:
            conn.close()


_COLS = ("id, mid, gid, msg_type, msg_type_name, media_type, sender_id, sender_name, "
         "text, fid, media_orig_url, media_local_path, url_objects, pic_infos, "
         "template, template_data, recall_mids, recall_by, created_at, raw_json")


# ── 富化：DB 行 → 前端消息对象 ────────────────────────────────


def _jload(s, default):
    try:
        v = json.loads(s) if s else default
        return v if v is not None else default
    except Exception:
        return default


_AVATAR_KEYS = ("profile_image_url", "avatar_large", "profile_image_url_large", "avatar")


def _avatar_from_raw(raw_json: str) -> str:
    raw = _jload(raw_json, None)
    if not isinstance(raw, (dict, list)):
        return ""
    stack = [raw]
    seen = 0
    while stack and seen < 50:
        seen += 1
        cur = stack.pop()
        if isinstance(cur, dict):
            fu = cur.get("from_user")
            if isinstance(fu, dict):
                for k in _AVATAR_KEYS:
                    u = fu.get(k)
                    if isinstance(u, str) and u.startswith("http"):
                        return u
                stack.append(fu)
            for v in cur.values():
                if isinstance(v, (dict, list)):
                    stack.append(v)
        elif isinstance(cur, list):
            stack.extend(x for x in cur if isinstance(x, (dict, list)))
    return ""


def _clean_avatar_url(u: str) -> str:
    """去掉会过期的签名参数，保留稳定路径部分。"""
    if not u:
        return ""
    return u.split("?", 1)[0]


def _media_abs_to_url(cfg: dict, abs_path: str) -> str:
    """把媒体的绝对路径转成 /media/<相对路径>；不在 media_root 下返回 ''。"""
    if not abs_path:
        return ""
    try:
        root = Path(cfg["media_root"]).resolve()
        p = Path(abs_path).resolve()
        rel = p.relative_to(root)
        return "/media/" + "/".join(rel.parts)
    except Exception:
        return ""


# 文件消息的 text 有时候只是占位词，真实文件名在落盘路径里（下载时按
# Content-Disposition 命名）。不处理的话卡片和下载名会显示成「分享文件」
# 或一串 fid，用户看不出这是什么。
_FILE_EXT_RE = re.compile(r"\.[A-Za-z0-9]{1,8}$")
_FID_SUFFIX_RE = re.compile(r"\.\d{10,}(?=\.[^.]+$)")
_GENERIC_FILE_NAMES = {"分享文件", "文件消息", "文件", "群文件", "下载文件", "未命名文件"}


def _clean_file_basename(p: str) -> str:
    """落盘文件名 → 可展示的名字。

    下载器保留了上游 Content-Disposition 里 URL 编码的空格（`+`），同名文件
    冲突时还会加 `.<fid>` 尾巴，这两样都不该出现在卡片和下载名里。
    """
    # Archives may contain paths written on Windows even when viewed on macOS.
    name = Path(str(p or "").replace("\\", "/")).name.replace("+", " ")
    name = re.sub(r"\s+", " ", name).strip()
    name = _FID_SUFFIX_RE.sub("", name)
    return name


def _file_display_name(text: str, local_path: str = "", orig_url: str = "") -> str:
    """给文件消息挑一个「像文件名」的名字：优先带扩展名的消息文本，
    其次落盘名（占位文本时），最后才是未命名。"""
    title = (text or "").strip()
    if title.startswith("[文件]"):
        title = title[4:].strip()
    title = Path(title.replace("\\", "/")).name
    base = _clean_file_basename(local_path)
    if base.lower().endswith(".bin"):
        base = ""                       # fid.bin：只有扩展名，没有可读信息
    base_ok = bool(_FILE_EXT_RE.search(base))
    if base_ok and (not _FILE_EXT_RE.search(title) or title in _GENERIC_FILE_NAMES):
        title = base
    if not title or title in _GENERIC_FILE_NAMES:
        cand = Path(str(orig_url or "").split("?", 1)[0]).name
        title = cand if _FILE_EXT_RE.search(cand) else ""
    return title or "未命名文件"


def _parse_attitude_list(alist) -> list[dict]:
    out = []
    if not isinstance(alist, list):
        return out
    for it in alist:
        if isinstance(it, dict) and it.get("name"):
            out.append({"name": str(it["name"]), "count": int(it.get("count") or 0)})
        elif isinstance(it, str) and it.strip():
            out.append({"name": it.strip(), "count": 0})
    return out


def extract_attitudes(d: dict) -> list[dict]:
    """提取消息表态（[{'name','count'}]）。兼容 raw_json 多种承载位置 + attitude_data 列。

    历史接口（query_messages.json）的 raw 里带顶层 attitude_info（parser 只读 CometD
    包装层导致该列长期为空），故在展示层直接从 raw_json 重新提取。
    """
    holders = []
    try:
        raw = _jload(d.get("raw_json") or "", {})
        if isinstance(raw, dict):
            holders.append(raw)
            info = raw.get("info")
            if isinstance(info, dict):
                holders.append(info)
                if isinstance(info.get("data"), dict):
                    holders.append(info["data"])
            if isinstance(raw.get("data"), dict):
                holders.append(raw["data"])
            for src in (raw, raw.get("info")):
                if isinstance(src, dict):
                    ann = src.get("annotations")
                    if isinstance(ann, dict) and isinstance(ann.get("push_proc_ext"), dict):
                        holders.append(ann["push_proc_ext"])
    except Exception:
        pass
    try:
        ad = _jload(d.get("attitude_data") or "", {})
        if isinstance(ad, dict) and ad:
            holders.append(ad)
    except Exception:
        pass
    for h in holders:
        if not isinstance(h, dict):
            continue
        att = h.get("attitude_info")
        if isinstance(att, dict):
            rows = _parse_attitude_list(att.get("attitudes"))
            if rows:
                return rows
        rows2 = _parse_attitude_list(h.get("attitudes"))
        if rows2:
            return rows2
    return []


def _own_part(text: str) -> str:
    """候选消息的"正文"部分（引用分隔行之后的内容；无引用时即整文）。

    App 端引用只复制原消息的最新正文（不带原消息自己的引用标记），
    PC 端引用则整段复制——匹配时两种形态都要支持，故需单独取出正文参与比对。
    """
    try:
        from .quoting import parse_message_text
        own = parse_message_text(text or "")["own"]
        return own if isinstance(own, str) else (text or "")
    except Exception:
        return text or ""


# ── 引用反查的数据版本（缓存失效用）──────────────────────────
# 每有新消息入库（实时推送 / 补抓 / 手动同步）就把该群的版本 +1，
# main.QUOTE_CACHE 用「版本 + 结果类型 TTL」判断是否还能用。
# 外部进程（backfill.py 等）直接写库时服务端看不到，由 TTL 兜底。
_QUOTE_VER: dict = {}


def quote_version(gid) -> int:
    try:
        return int(_QUOTE_VER.get(int(gid), 0))
    except Exception:
        return 0


def bump_quote_version(gid) -> None:
    """该群有新消息入库：引用反查结果（尤其"未找到"）作废。"""
    try:
        g = int(gid)
    except Exception:
        return
    _QUOTE_VER[g] = _QUOTE_VER.get(g, 0) + 1



# ── 被撤回消息映射 ────────────────────────────────────────────

_RECALL_CACHE: dict = {}   # gid -> (fetched_at, {被撤mid: 撤回人}, {被撤mid: 原作者})
_RECALL_TTL = 15.0


def _recall_text_of(raw_json) -> str:
    """331 推送里的撤回文案 recall_text（"XX 撤回了一条消息"）。

    两种包装：REST 扁平 / CometD 推送（info 下，可能再套一层 data）。为空表示这条
    推送**没说撤回人**——部分 op_type=0 的推送连 from_uid 都会被填成收件人自己，
    所以缺 recall_text 时绝不能拿 sender_name 当撤回人。
    """
    try:
        raw = _jload(raw_json or "", {})
        if not isinstance(raw, dict):
            return ""
        src = raw.get("info") if isinstance(raw.get("info"), dict) else raw
        if isinstance(src.get("data"), dict):
            src = src["data"]
        return str((src or {}).get("recall_text") or "").strip()
    except Exception:
        return ""


def _recall_index(gid) -> tuple[dict, dict]:
    """(被撤 mid -> 撤回人, 被撤 mid -> 原作者)，进程内 15s 缓存。"""
    now = time.time()
    ent = _RECALL_CACHE.get(gid)
    if ent and now - ent[0] < _RECALL_TTL:
        return ent[1], ent[2]
    by: dict = {}
    author: dict = {}
    mids: list[str] = []
    try:
        conn = connect_ro()
        try:
            for r in conn.execute(
                    "SELECT recall_mids, sender_name, raw_json FROM messages "
                    "WHERE gid=? AND msg_type=331", (gid,)):
                try:
                    ids = [str(m) for m in _jload(r["recall_mids"] or "[]", [])]
                except Exception:
                    continue
                # 没写撤回人的推送（op_type=0）不署名：前端只显示「已被撤回」，
                # 通知胶囊则改用被撤消息的作者描述（见 _recall_note_text）。
                who = (r["sender_name"] or "") if _recall_text_of(r["raw_json"]) else ""
                for m in ids:
                    by[m] = who
                    mids.append(m)
            for i in range(0, len(mids), 400):   # 分批：SQLite 变量数有上限
                chunk = mids[i:i + 400]
                qs = ",".join("?" * len(chunk))
                for r in conn.execute(
                        "SELECT mid, sender_name FROM messages WHERE mid IN (%s)" % qs, chunk):
                    author[str(r["mid"])] = r["sender_name"] or ""
        finally:
            conn.close()
    except Exception:
        pass
    _RECALL_CACHE[gid] = (now, by, author)
    return by, author


def recall_map(gid) -> dict:
    """gid -> {被撤回消息mid: 撤回人}（撤回人未知时为空串）。

    来源：331 撤回通知（实时推送）的 recall_mids 列。注意 344 历史通知不带原消息 id，
    recall_status=1 是红包状态而非撤回标记，均不可用于关联。
    """
    return _recall_index(gid)[0]


def recall_authors(gid) -> dict:
    """gid -> {被撤回消息mid: 原作者}。

    撤回推送没写撤回人时用它描述「谁的消息被撤回」，避免把收件人自己署成撤回人。
    """
    return _recall_index(gid)[1]


def _recall_note_text(d: dict) -> str:
    """缺 recall_text 的撤回通知文案：「XX 的一条消息被撤回」。

    只陈述事实（被撤的是谁的消息），不猜撤回人；作者查不到时退化为通用文案。
    """
    mids = [str(x) for x in _jload(d.get("recall_mids") or "[]", [])]
    names = set()
    if mids:
        amap = recall_authors(d.get("gid"))
        names = {(amap.get(m) or "").strip() for m in mids}
    if len(names) == 1:
        who = next(iter(names))
        if who:
            return who + " 的一条消息被撤回"
    return "一条消息被撤回"


def invalidate_recall(gid=None):
    """撤回通知到达后清缓存，让映射尽快生效。"""
    try:
        if gid is None:
            _RECALL_CACHE.clear()
        else:
            _RECALL_CACHE.pop(gid, None)
    except Exception:
        pass


def _like_esc(s: str) -> str:
    return (s or "").replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


def _quote_payload(r, gid: int, exact: bool, **extra) -> dict:
    out = {"gid": gid, "mid": str(r["mid"]),
           "sender_id": r["sender_id"], "sender_name": r["sender_name"] or "",
           "ts": r["created_at"], "exact": bool(exact)}
    out.update(extra)
    return out


def _rank_candidate(t: str, own: str, frag: str, piece: str) -> int:
    """0=整文/正文精确，1=前缀，2=包含，3=疑似引用副本（只命中引用部分）。"""
    if t == frag or own.strip() == frag:
        return 0
    if t.lstrip().startswith(piece) or own.lstrip().startswith(piece):
        return 1
    if t.lstrip().startswith("「") or "\n-" in t or "\n—" in t or "\n–" in t:
        return 3
    return 2


def _query_piece(conn, gid: int, piece: str, before_ts: int, days: int):
    sql = ("SELECT mid, sender_id, sender_name, created_at, text FROM messages "
           "INDEXED BY idx_msg_ctime "
           "WHERE gid=? AND created_at<? AND created_at>=? AND text LIKE ? ESCAPE '\\' "
           "ORDER BY created_at DESC, id DESC LIMIT 40")
    params = (gid, before_ts, before_ts - days * 86400 * 1000, f"%{_like_esc(piece)}%")
    try:
        return conn.execute(sql, params).fetchall()
    except sqlite3.OperationalError:
        return conn.execute(sql.replace(" INDEXED BY idx_msg_ctime ", " "), params).fetchall()


def _query_exact(conn, gid: int, frag: str, before_ts: int, days: int):
    """只看「整文/正文完全等于 frag」的候选。

    不能复用前缀 LIKE + LIMIT 40：近期大量"同开头"的消息会把更早的精确原文挤出候选。
    这里直接按 text=frag 或"以 frag 结尾"（App 引用只复制正文）查，候选集很小。
    """
    sql = ("SELECT mid, sender_id, sender_name, created_at, text FROM messages "
           "INDEXED BY idx_msg_ctime "
           "WHERE gid=? AND created_at<? AND created_at>=? "
           "AND (text=? OR text LIKE ? ESCAPE '\\') "
           "ORDER BY created_at DESC, id DESC LIMIT 40")
    params = (gid, before_ts, before_ts - days * 86400 * 1000, frag, f"%{_like_esc(frag)}")
    try:
        return conn.execute(sql, params).fetchall()
    except sqlite3.OperationalError:
        return conn.execute(sql.replace(" INDEXED BY idx_msg_ctime ", " "), params).fetchall()


def _pick_best(rows, frag: str, piece: str, exclude_mid: str | None):
    """返回 (row, rank)。行按时间倒序，同 rank 取最近的一条。"""
    best, best_rank = None, 9
    for r in rows:
        if exclude_mid and str(r["mid"]) == exclude_mid:
            continue
        t = r["text"] or ""
        rk = _rank_candidate(t, _own_part(t), frag, piece)
        if rk < best_rank:
            best, best_rank = r, rk
            if rk == 0:
                break
    return best, best_rank


def _same_second_exact(conn, gid: int, frag: str, ts: int,
                       exclude_mid: str, clipped: bool):
    """同一秒内的保守匹配：只认正文完全一致（截断片段才放宽到前缀）。

    为什么不能用 id / mid 定先后（实测于 90 天真实数据）：
      * created_at 只有秒精度；同一秒多条消息很常见（218 个这样的秒）。
      * id 是本地入库顺序：原消息若是后来回补的，id 会大于回复本身。
      * mid 不带全局时序：218 个同秒组里，id 顺序与 mid 顺序有 98 个不一致。
    所以同一秒只能"保守匹配"：正文完全一致就认，并标 same_second 让上层知道有歧义。
    """
    sql = ("SELECT mid, sender_id, sender_name, created_at, text FROM messages "
           "WHERE gid=? AND created_at=? AND mid<>? AND text LIKE ? ESCAPE '\\' "
           "ORDER BY id DESC LIMIT 50")
    rows = conn.execute(sql, (gid, ts, exclude_mid, f"%{_like_esc(frag)}%")).fetchall()
    for r in rows:
        t = r["text"] or ""
        own = _own_part(t)
        if t == frag or own.strip() == frag:
            return r
        if clipped and (t.lstrip().startswith(frag) or own.lstrip().startswith(frag)):
            return r
    return None


def resolve_quote_origin(gid: int, text: str, before_ts: int,
                         exclude_mid: str | None = None,
                         clipped: bool = False) -> dict | None:
    """在库内反查引用文本对应的原消息（同群、早于 before_ts、排除引用者本身）。

    仅回溯 90 天内（引用几乎都发生在当天~数天内）。
    择优：整文精确 > 前缀匹配 > 包含匹配；同类取最新（最接近引用时刻）。
    疑似"引用副本"（文本本身以引言/分隔行开头）降级为最后手段。

    clipped=True 表示 text 只是引用原文的前缀（微博截断 / 前端 300 字 / 接口 200 字）：
    此时不可能存在"整文精确"，前缀命中就该接受；clipped=False 则先在所有时间窗里
    找整文精确，找不到才退回最近的前缀/包含命中——否则"1 天内同开头、结尾不同"的
    近处消息会抢在"几天前的真正原文"前面。
    """
    frag = (text or "").strip()
    if len(frag) < 4:
        return None
    exclude_mid = str(exclude_mid) if exclude_mid else None
    # 长片段从近到远逐窗扫描；较短片段仅作降级兜底、只扫大窗。
    pieces: list = []
    for n in (64, 24, 12):
        piece = frag[:n] if len(frag) > n else frag
        if len(piece) < 4 or piece in pieces:
            continue
        pieces.append(piece)
    conn = connect_ro()
    try:
        # ① 同一秒（0 秒差）：保守匹配。必须在 created_at < 之前查——
        #    同秒的原消息会被 `<` 直接排除掉，正是"回复先入库、原消息后回补"的场景。
        if exclude_mid:
            row = _same_second_exact(conn, gid, frag, before_ts, exclude_mid, clipped)
            if row is not None:
                return _quote_payload(row, gid, exact=True, same_second=True)

        # ② 第一段（最长片段）：从 1 天逐步放大到 90 天。
        #    未截断时不在"前缀命中"上提前收工，继续找更早的整文精确匹配。
        first = pieces[0] if pieces else frag
        fast = None
        for days in (1, 7, 30, 90):
            rows = _query_piece(conn, gid, first, before_ts, days)
            best, rank = _pick_best(rows, frag, first, exclude_mid)
            if best is None:
                continue
            if rank == 0:
                return _quote_payload(best, gid, exact=True)
            if fast is None:
                fast = (best, rank)
            if clipped:
                break          # 片段：不可能有整文精确，最近的前缀命中即可
        # ③ 精确补查（完整引用才做）：直接按整文/正文相等查，不受前缀候选数量限制。
        if not clipped:
            for _r in _query_exact(conn, gid, frag, before_ts, 90):
                if exclude_mid and str(_r["mid"]) == exclude_mid:
                    continue
                _t = _r["text"] or ""
                if _t == frag or _own_part(_t).strip() == frag:
                    return _quote_payload(_r, gid, exact=True)
        if fast is not None:
            return _quote_payload(fast[0], gid, exact=False)

        # ④ 更短片段的兜底（只在第一段完全没命中时用）
        for idx, piece in enumerate(pieces[1:], start=1):
            days = 90 if idx == 1 else 30
            rows = _query_piece(conn, gid, piece, before_ts, days)
            best, rank = _pick_best(rows, frag, piece, exclude_mid)
            if best is not None and rank <= 2:
                return _quote_payload(best, gid, exact=(rank == 0))

        # ④ 兜底：忽略空格的匹配（引用常出现空格/全角空格差异），限定 90 天窗口控制成本
        clean = frag[:24].replace(" ", "").replace("\u3000", "").replace("\u00a0", "")
        if len(clean) >= 6 and clean != frag[:24]:
            sql2 = ("SELECT mid, sender_id, sender_name, created_at, text FROM messages "
                    "INDEXED BY idx_msg_ctime "
                    "WHERE gid=? AND created_at<? AND created_at>=? "
                    "AND REPLACE(REPLACE(REPLACE(text,' ',''),'\u3000',''),CHAR(160),'') LIKE ? ESCAPE '\\' "
                    "ORDER BY created_at DESC, id DESC LIMIT 40")
            params2 = (gid, before_ts, before_ts - 90 * 86400 * 1000, f"%{_like_esc(clean)}%")
            try:
                rows = conn.execute(sql2, params2).fetchall()
            except sqlite3.OperationalError:
                rows = conn.execute(sql2.replace(" INDEXED BY idx_msg_ctime ", " "), params2).fetchall()
            for r in rows:
                if exclude_mid and str(r["mid"]) == exclude_mid:
                    continue
                t = (r["text"] or "")
                own = _own_part(t)

                def _c(x):
                    return (x or "").replace(" ", "").replace("\u3000", "").replace("\u00a0", "")

                ct, co = _c(t), _c(own)
                if co.strip() == clean or ct == clean or co.lstrip().startswith(clean) or ct.lstrip().startswith(clean):
                    return _quote_payload(r, gid, exact=False, loose=True)
                if t.lstrip().startswith("「") or "\n-" in t or "\n—" in t or "\n–" in t:
                    continue  # 只命中引用部分的副本 → 跳过
                return _quote_payload(r, gid, exact=False, loose=True)
        return None
    finally:
        conn.close()


def _clean_post_text(s) -> str:
    """微博博文 HTML → 纯文本（去标签/实体/零宽字符，保留换行）。"""
    t = re.sub(r"(?i)<br\s*/?>", "\n", str(s or ""))
    t = re.sub(r"(?is)<span class=\"expand\">.*?</span>", "", t)
    t = re.sub(r"<[^>]+>", "", t)
    t = html_mod.unescape(t)
    t = re.sub(r"[\u200b\u200c\u200d]+", "", t)
    t = re.sub(r"[ \t]+", " ", t)
    return "\n".join(line.strip() for line in t.splitlines()).strip()


def _is_redenvelope(raw_json) -> bool:
    """media_type=13 的消息可能是红包（raw 带 is_redenvelope=1，兼容两种 raw 格式）。"""
    try:
        r = _jload(raw_json or "", {})
        if not isinstance(r, dict):
            return False
        for holder in (r, r.get("info"), r.get("data")):
            if isinstance(holder, dict) and int(holder.get("is_redenvelope") or 0) == 1:
                return True
    except Exception:
        pass
    return False


def _raw_find(obj, key, depth=0):
    """在嵌套 raw 结构里递归查找某个键（兼容 REST 扁平 / CometD 两种格式）。"""
    if depth > 8:
        return None
    if isinstance(obj, dict):
        if key in obj:
            return obj[key]
        for v in obj.values():
            x = _raw_find(v, key, depth + 1)
            if x is not None:
                return x
    elif isinstance(obj, list):
        for v in obj:
            x = _raw_find(v, key, depth + 1)
            if x is not None:
                return x
    return None


def _video_link_payload(uo_json: str) -> dict | None:
    """链接分享里的**微博视频**：从 url_objects 离线取 oid / 封面 / 时长。

    分享视频走 media_type=13（也会是 11），库里 text 只有一个 t.cn；
    url_objects[].object.object_type == "video" 时才值得做成播放卡片
    （话题/AI摘要/文章等同为 13，但点开是网页，别误判成视频）。
    """
    try:
        for o in _jload(uo_json or "[]", []) or []:
            if not isinstance(o, dict):
                continue
            ob = o.get("object") if isinstance(o.get("object"), dict) else {}
            if str(ob.get("object_type") or "").lower() != "video":
                continue
            inner = ob.get("object") if isinstance(ob.get("object"), dict) else {}
            oid = str(inner.get("id") or ob.get("object_id") or o.get("object_id") or "").strip()
            if not re.fullmatch(r"\d{1,6}:\d{6,25}", oid):
                continue
            info = o.get("info") if isinstance(o.get("info"), dict) else {}
            links = inner.get("links") if isinstance(inner.get("links"), dict) else {}
            page_url = str(inner.get("target_url") or links.get("url")
                           or info.get("url_long") or o.get("url_ori") or "").strip()
            cover = ""
            img = inner.get("image") if isinstance(inner.get("image"), dict) else {}
            if img.get("url"):
                # orj480 是小图（480 宽）；卡片按封面撑满，换 large 更清晰
                cover = re.sub(r"(sinaimg\.cn/)(orj\d+|thumbnail|bmiddle|small)",
                               r"\1large", str(img["url"]))
            elif inner.get("video_cover"):
                cover = "https://wx1.sinaimg.cn/large/%s.jpg" % inner["video_cover"]
            try:
                dur = float(inner.get("duration") or 0)
            except Exception:
                dur = 0.0
            return {
                "oid": oid, "page_url": page_url, "cover": cover,
                "title": str(inner.get("display_name") or info.get("title") or "").strip()[:160],
                "duration": dur,
                "orientation": str(inner.get("video_orientation") or ""),
            }
    except Exception:
        return None
    return None


def _video_payload(d: dict) -> dict:
    """视频/链接分享消息的载荷。

    media_type=10：原生视频（team 上传），media_orig_url 即 msget 流地址，
    封面 = video_pic_fid（同 source 参数）→ 点击后在页面内在线播放。
    media_type=13：t.cn 短链分享（话题/AI摘要/文章等），url_objects 里已带
    解析后的 url_long → 以链接卡片呈现，点击在浏览器打开。
    """
    mtype = int(d.get("media_type") or 0)
    raw = _jload(d.get("raw_json") or "", {})
    if not isinstance(raw, dict):
        raw = {}
    if mtype == 10:
        orig = str(d.get("media_orig_url") or "").strip()
        if not (orig.startswith("https://upload.api.weibo.com/") and "fid=" in orig):
            return {"play": "", "cover": "", "href": "", "title": "", "note": "视频未保存到本地"}
        out = {"play": "/api/video?u=" + _urlquote(orig, safe=""), "cover": "", "href": "", "title": ""}
        fid = _raw_find(raw, "video_pic_fid")
        if fid:
            m = re.search(r"[?&]source=(\d+)", orig)
            source = m.group(1) if m else "209678993"
            cover_u = "https://upload.api.weibo.com/2/mss/msget?fid=%s&source=%s" % (fid, source)
            out["cover"] = "/api/proxy?u=" + _urlquote(cover_u, safe="")
        return out
    # mtype == 13：链接分享。若分享的是微博视频 → 直接给播放地址，前端渲染成
    # 可点播的视频卡片（库里的 share_video_url 是发送当时的签名，早过期 403，
    # 所以只传 oid，播放时由 /api/video?oid= 重新解析）。
    vid = _video_link_payload(d.get("url_objects") or "[]")
    if vid and vid.get("oid"):
        return {
            "play": "/api/video?oid=" + _urlquote(vid["oid"], safe=":"),
            "cover": ("/api/proxy?u=" + _urlquote(vid["cover"], safe="")) if vid["cover"] else "",
            "href": vid["page_url"], "title": vid["title"],
            "duration": vid["duration"], "orientation": vid["orientation"], "note": "",
            "oid": vid["oid"],          # 播放器角标据此拉 /api/videoinfo 换清晰度
        }
    href, title = "", ""
    try:
        for o in _jload(d.get("url_objects") or "[]", []) or []:
            if not isinstance(o, dict):
                continue
            info = o.get("info") if isinstance(o.get("info"), dict) else {}
            u = str(info.get("url_long") or "").strip()
            if u.startswith(("http://", "https://")):
                href = u
                break
    except Exception:
        pass
    t = str(d.get("text") or "").strip()
    if not href and re.fullmatch(r"https?://\S+", t):
        href = t
    push = _raw_find(raw, "push_content")
    if isinstance(push, str) and push.strip():
        title = push.strip()
    if not title:
        title = t
    title = re.sub(r"^\[链接\]\s*", "", title).strip()
    return {"play": "", "cover": "", "href": href, "title": title[:160], "note": "" if href else "视频未保存到本地"}


def _live_photo_payload(d: dict) -> dict | None:
    """iPhone 实况照片（live photo）：图片消息附一段短视频（live_photo_video_fid）。

    raw 里 annotations.live_photo_video_fid（或顶层同名字段）指向视频；
    与图片同样走 msget 下载（source 与图片 URL 保持一致）→ 前端在图片上
    叠"实况"标记，悬停预览 / 点开灯箱播放。
    """
    try:
        raw = _jload(d.get("raw_json") or "", {})
        if not isinstance(raw, dict):
            return None
        vfid = _raw_find(raw, "live_photo_video_fid")
        if vfid is None:
            return None
        vfid = str(vfid).strip()
        if not vfid.isdigit():
            return None
        src = "209678993"
        m = re.search(r"[?&]source=(\d+)", str(d.get("media_orig_url") or ""))
        if m:
            src = m.group(1)
        u = "https://upload.api.weibo.com/2/mss/msget?fid=%s&source=%s" % (vfid, src)
        return {"video": "/api/video?u=" + _urlquote(u, safe="")}
    except Exception:
        return None


def _voice_payload(d: dict) -> dict:
    """语音消息（media_type=4）：源文件是 AMR（audio/amr），Chromium 无法直接解码。

    → 统一走 /api/audio?mid=… （服务端转码 MP3，带磁盘缓存）；raw=1 提供原始 AMR 下载。
    """
    mid = str(d.get("mid") or "").strip()
    if not mid:
        return {"play": "", "raw": "", "note": "语音消息"}
    q = _urlquote(mid, safe="")
    return {"play": "/api/audio?mid=" + q, "raw": "/api/audio?mid=" + q + "&raw=1", "note": ""}


def voice_row(mid: str) -> dict | None:
    """按 mid 取语音消息的媒体信息（仅 media_type=4）。"""
    conn = connect_ro()
    try:
        r = conn.execute(
            "SELECT mid, gid, sender_id, media_type, fid, media_local_path, media_orig_url "
            "FROM messages WHERE mid=? AND media_type=4 LIMIT 1", (str(mid),)).fetchone()
        return dict(r) if r else None
    finally:
        conn.close()


def _status_pics(st: dict) -> list[dict]:
    """博文配图：pic_ids → 缩略图/大图 URL（浏览时直连 CDN 惰性加载，不落本地）。"""
    pics = []
    pids = st.get("pic_ids")
    if isinstance(pids, list):
        for pid in pids:
            pid = str(pid or "").strip()
            if pid:
                pics.append({
                    "thumb": "https://wx1.sinaimg.cn/thumbnail/%s.jpg" % pid,
                    "large": "https://wx1.sinaimg.cn/large/%s.jpg" % pid,
                })
    if not pics:
        for p in (st.get("pics") or []):
            if isinstance(p, dict):
                lg = p.get("large") if isinstance(p.get("large"), dict) else {}
                u2 = str(lg.get("url") or p.get("url") or "")
                if u2:
                    pics.append({"thumb": u2, "large": u2})
    return pics


def _mid_to_bid(mid: str) -> str:
    """数字 mid → 微博 base62 bid（weibo.com/<uid>/<bid> 里那一段）。

    按 7 位十进制一段（62^4 > 10^7）从右往左转 4 位 base62，最高段不补零。
    例：5355743272502213 → Rno8vauWh
    """
    s = str(mid or "")
    if not s.isdigit():
        return ""
    out = ""
    while s:
        chunk, s = s[-7:], s[:-7]
        n, part = int(chunk), ""
        while n:
            part = _B62[n % 62] + part
            n //= 62
        if s:
            part = part.rjust(4, "0")
        out = part + out
    return out


def _status_url(st: dict) -> str:
    """博文可点击链接：优先生成 weibo.com/<uid>/<bid>（浏览器已登录可直接打开），
    无法构造时退回 m.weibo.cn/status/<mid>。"""
    smid = str(st.get("mid") or st.get("idstr") or "")
    user = st.get("user") if isinstance(st.get("user"), dict) else {}
    uid = str(user.get("id") or "")
    bid = _mid_to_bid(smid)
    if uid.isdigit() and bid:
        return "https://weibo.com/%s/%s" % (uid, bid)
    return ("https://m.weibo.cn/status/" + smid) if smid.isdigit() else ""


def _status_brief(st: dict) -> dict:
    """博文摘要：作者 / 正文 / 配图 / 时间 / 原文链接 / 是否截断。"""
    stext = _clean_post_text(st.get("longTextContent") or "") or \
        _clean_post_text(st.get("text") or "")
    user = st.get("user") if isinstance(st.get("user"), dict) else {}
    return {
        "author": str(user.get("screen_name") or ""),
        "text": stext[:600],
        "pics": _status_pics(st),
        "created": str(st.get("created_at") or ""),
        "url": _status_url(st),
        "truncated": (bool(st.get("isLongText"))
                      or bool(st.get("truncated"))
                      or stext.endswith("...")),
    }


def _cards_from_url_objects(uo_json: str) -> list[dict]:
    cards = []
    for obj in _jload(uo_json, []) or []:
        if not isinstance(obj, dict):
            continue
        url = str(obj.get("url_ori") or "")
        info = obj.get("info")
        if isinstance(info, dict):
            long_url = str(info.get("url_long") or "")
            # 短链（t.cn）优先换成展开后的长链：点击直达原站，预览缓存也稳定
            if long_url.startswith("http") and (not url or re.search(r"https?://t\.cn/", url)):
                url = long_url
            url = url or str(info.get("url_short") or "")

        # 微博博文分享：url_objects.status 内已带正文（离线提取，无需联网）
        status = obj.get("status")
        if isinstance(status, dict):
            brief = _status_brief(status)
            if brief["text"] or brief["author"]:
                pics = brief["pics"]
                card = {
                    "url": url, "title": brief["author"], "desc": brief["text"],
                    "pic": pics[0]["large"] if pics else "",
                    "pics": pics,
                    "kind": "weibo", "author": brief["author"],
                    "created": brief["created"],
                    "truncated": brief["truncated"],
                }
                # 转发微博：status.retweeted_status 里带原博（作者/正文/配图），一并下发
                rt = status.get("retweeted_status")
                if isinstance(rt, dict):
                    rb = _status_brief(rt)
                    if rb["text"] or rb["author"]:
                        card["rt"] = rb
                cards.append(card)
                continue

        # 其他链接：info 字段 + 浅层 walk 兜底

        title = desc = pic = ""
        if isinstance(info, dict):
            title = str(info.get("title") or info.get("content_title") or "")
            desc = str(info.get("description") or info.get("desc") or info.get("content") or "")

        def walk(d, depth=0):
            nonlocal title, desc, pic, url
            if not isinstance(d, dict) or depth > 5:
                return
            for k, v in d.items():
                if isinstance(v, str):
                    if not title and k in ("title", "content_title", "page_title", "name"):
                        title = v
                    elif not desc and k in ("description", "desc", "summary"):
                        desc = v
                    elif not pic and k in ("thumbnail_pic", "pic", "thumbnail", "original_pic",
                                           "image_url", "cover_image"):
                        pic = v
                    elif not url and k in ("url", "stream_url", "page_url", "link"):
                        if v.startswith("http"):
                            url = v
                elif isinstance(v, (dict, list)):
                    walk(v, depth + 1)

        walk(obj)
        # 没有标题就不要拿 URL 顶替（卡片底部已有域名一行；裸 URL 当标题很丑）
        title = title or desc or ""
        cards.append({"url": url, "title": title[:200], "desc": desc[:300], "pic": pic,
                      "kind": "web"})
    return [c for c in cards if c["url"] or c["title"]]


def enrich_row(row: sqlite3.Row, cfg: dict | None = None) -> dict:
    """DB 行 → 前端消息对象。任何异常都退化为最基础字段。"""
    cfg = cfg or settings.get()
    d = dict(row)
    text = d.get("text") or ""
    mtype = int(d.get("media_type") or 0)
    mstype = int(d.get("msg_type") or 321)

    try:
        q = parse_message_text(text)
    except Exception:
        q = {"own": text, "quote": None}

    out = {
        "id": d.get("id"),
        "mid": str(d.get("mid") or ""),
        "gid": d.get("gid"),
        "ts": int(d.get("created_at") or 0),
        "sender_id": d.get("sender_id") or 0,
        "sender_name": d.get("sender_name") or "",
        "avatar": "",
        "msg_type": mstype,
        "msg_type_name": d.get("msg_type_name") or "",
        "media_type": mtype,
        "text": text,
        "own_text": q.get("own") if q.get("quote") else text,
        "quote": q.get("quote"),
        "kind": "normal",
        "images": [],
        "file": None,
        "cards": [],
        "video": None,
        "recall_mids": [],
        "recall_by": d.get("recall_by") or "",
        "system_text": "",
    }

    try:
        avatar = _clean_avatar_url(_avatar_from_raw(d.get("raw_json") or ""))
        if avatar:
            avatar = "/api/proxy?u=" + _urlquote(avatar, safe="")
        out["avatar"] = avatar
    except Exception:
        pass

    # 微博分享（「我发布了新微博，快来围观吧！」）：官方网页版/客户端按**系统消息**显示——
    # 居中胶囊、不发头像，不是本人发言。msg_type=100 全库 2918 条、文本只有这一句，
    # 且 url_objects 全为空（没有可点的原博链接），所以只用「发送者名 + 原文」拼system_text。
    if mstype == 100:
        out["kind"] = "system"
        who = (d.get("sender_name") or "").strip()
        body = (text or "").strip() or "发布了新微博"
        if body.startswith("我"):
            body = body[1:]      # 原文是第一人称「我发布了新微博…」；系统消息里换成发送者名
        out["system_text"] = (who + " " + body) if who else body
        return out

    # 官方「粉丝群」助手：本质是系统通知 → 与撤回同款系统样式
    if int(d.get("sender_id") or 0) in SYSTEM_SENDER_IDS:
        out["kind"] = "system"
        out["system_text"] = text.strip() or "系统通知"
        try:
            raw = _jload(d.get("raw_json") or "", {})
            if not isinstance(raw, dict):
                raw = {}
            # 兼容两种 raw 格式：REST 扁平（data 在顶层）与 CometD 推送（data 在 info 下）
            dat = raw.get("data")
            if not isinstance(dat, dict):
                info = raw.get("info")
                dat = info.get("data") if isinstance(info, dict) else None
            if isinstance(dat, dict):
                for v in dat.values():
                    if isinstance(v, dict):
                        val, sch = v.get("value"), v.get("scheme")
                        if val and isinstance(sch, str) and sch.startswith("http") \
                                and str(val) in text:
                            out["system_link"] = {"text": str(val), "url": sch}
                            break
        except Exception:
            pass
        return out

    # 模板消息（管理操作 / 成就 / 解除禁言 …）：raw 里带非空 `template` 字段就是微博
    # 服务端下发的**模板通知**，不是用户日常发言（大量普通消息抽样中带 template 的
    # 只有粉丝群助手与本类，普通聊天零命中）。官方客户端一律居中显示、不带头像：
    #   群主 张三 开启了全员禁言 / 李四 被管理员禁言1小时 /
    #   恭喜 XX 首位解锁“…”成就
    # 这种消息的 sender_id 是**当事人**（被禁言的人），按普通发言渲染会出现
    # 「李四：李四 被管理员禁言1小时」这种重复署名的假消息。
    tmpl, tdat = _raw_template(d)
    if tmpl:
        out["kind"] = "system"
        st = text.strip()
        if not st or "{{" in st:      # 原文未渲染（模板占位符还在）时按 raw.data 渲染
            st = _render_template(tmpl, tdat) or st
        out["system_text"] = st or tmpl
        return out

    # 媒体
    local_url = _media_abs_to_url(cfg, d.get("media_local_path") or "")
    proxy_url = ""
    if d.get("media_orig_url"):
        proxy_url = "/api/proxy?u=" + _urlquote(d["media_orig_url"], safe="")
    pic_urls = []
    for p in _jload(d.get("pic_infos") or "[]", []) or []:
        if isinstance(p, dict):
            u = p.get("original_pic") or p.get("bmiddle_pic") or p.get("thumbnail_pic")
            if isinstance(u, str) and u.startswith("http"):
                pic_urls.append("/api/proxy?u=" + _urlquote(u, safe=""))

    if mstype == 321:
        if mtype == 1:
            out["kind"] = "image"
            if local_url:
                out["images"] = [local_url]
            elif proxy_url:
                out["images"] = [proxy_url]
            lv = _live_photo_payload(d)   # iPhone 实况照片附带的短视频
            if lv:
                out["live"] = lv
        elif mtype == 4:
            out["kind"] = "voice"
            out["voice"] = _voice_payload(d)
        elif mtype == 5:
            out["kind"] = "file"
            name = _file_display_name(text, d.get("media_local_path") or "",
                                      d.get("media_orig_url") or "")
            url = local_url or proxy_url
            if url:
                # name 让服务端回 Content-Disposition（原名、正确的下载/内联方式），
                # 否则浏览器会拿 /media 下的落盘名或代理 URL 当文件名。
                url += ("&" if "?" in url else "?") + "name=" + _urlquote(name, safe="")
            out["file"] = {"name": name, "url": url, "local": bool(local_url)}
        elif mtype == 14:
            out["kind"] = "card"
            out["cards"] = _cards_from_url_objects(d.get("url_objects") or "[]")
            if not out["cards"] and pic_urls:
                out["images"] = pic_urls[:1]
        elif mtype == 15:
            out["kind"] = "minicard"
            out["cards"] = _cards_from_url_objects(d.get("url_objects") or "[]")
            out["images"] = pic_urls[:3]
        elif mtype == 9:
            # 表情包/图片分享（t.cn 链接）：url_objects.object.object.pic_ids 即图片本体（多为 GIF 动图），直接按图片渲染
            pid_list = []
            try:
                for o in _jload(d.get("url_objects") or "[]", []) or []:
                    obj2 = o.get("object") if isinstance(o.get("object"), dict) else {}
                    inner = obj2.get("object") if isinstance(obj2.get("object"), dict) else {}
                    for p in (inner.get("pic_ids") or []):
                        p = str(p or "").strip()
                        if p:
                            pid_list.append(p)
            except Exception:
                pass
            if pid_list:
                out["kind"] = "image"
                out["images"] = [
                    "/api/proxy?u=" + _urlquote("https://wx1.sinaimg.cn/large/%s.gif" % p, safe="")
                    for p in pid_list[:9]
                ]
            else:
                out["kind"] = "normal"
                if pic_urls and not text.strip():
                    out["images"] = pic_urls[:1]
        elif mtype in (10, 13):
            if mtype == 13 and _is_redenvelope(d.get("raw_json")):
                out["kind"] = "redpacket"  # media_type=13 也可能是红包（is_redenvelope=1）
            else:
                out["kind"] = "video"
                out["video"] = _video_payload(d)
        elif mtype == 16:
            out["kind"] = "redpacket"
        elif mtype == 11:
            # 外链分享（mt=11）：微博只给短链 + url_long，标题/开头正文靠 /api/linkpreview 补
            #（微信公众号另有专用解析，见 linkpreview._wechat）
            out["kind"] = "card"
            out["cards"] = _cards_from_url_objects(d.get("url_objects") or "[]")
        else:
            out["kind"] = "normal"
            if pic_urls and not text.strip():
                out["images"] = pic_urls[:1]
    else:
        # 非普通消息：系统类
        if mstype in (331, 344):  # 331=实时撤回通知, 344=历史撤回通知
            out["kind"] = "recall"
            # 两种撤回是不同场景：
            #   331 = 实时推来的通知，raw.info.ids 里带原消息 mid → 给那条消息打「已撤回」；
            #   344 = 抓取历史时原文就已经被撤回，服务端把它替换成这条通知（不带原消息 id）。
            #         所以这条通知**就是**那条被撤回的消息本身，没有别的消息可以关联。
            if mstype == 344:
                out["recall_self"] = True
        else:
            # 100（微博分享）在上面的分支已按系统消息提前返回；入群/管理员变更/未知类型同样归系统
            out["kind"] = "system"
        # 系统消息文本：优先模板渲染素材
        tmpl = d.get("template") or ""
        tdata = _jload(d.get("template_data") or "{}", {})
        if tmpl:
            out["system_text"] = _render_template(tmpl, tdata)
        else:
            out["system_text"] = text.strip()
        # 撤回通知（331）：库内 text 列为空，撤回人名称在 raw 的 recall_text
        #（"XX 撤回了一条消息"；管理员撤回为"管理员 XX 撤回了一条成员消息"）。
        # 缺 recall_text 的推送不署名（op_type=0 时 from_uid 实测会被填成收件人自己，
        # 拿 sender_name 兜底会把“别人被撤的图”写成“你自己撤回”），改按原消息作者描述。
        if out["kind"] == "recall" and not out["system_text"]:
            rt = _recall_text_of(d.get("raw_json"))
            if rt:
                # 文案自带撤回人（"XX 撤回" / "管理员 XX 撤回了一条成员消息"）
                out["recall_by"] = (d.get("sender_name") or "").strip()
            else:
                # 推送没写撤回人（op_type=0 时 from_uid 实测会被填成收件人自己）：
                # 不署名，文案改用被撤消息的作者描述。
                rt = _recall_note_text(d)
            out["system_text"] = rt
        out["template"] = tmpl
        out["template_data"] = tdata

    try:
        out["recall_mids"] = [str(x) for x in _jload(d.get("recall_mids") or "[]", [])]
    except Exception:
        pass

    # 被撤回标记：mid 命中某条撤回通知（331）的 recall_mids
    try:
        rm = recall_map(d.get("gid"))
        if rm:
            mid_s = str(d.get("mid"))
            if mid_s in rm:
                out["recalled"] = True
                out["recalled_by"] = rm[mid_s]
    except Exception:
        pass

    # 表态（态度/点赞）
    try:
        out["attitudes"] = extract_attitudes(d)
    except Exception:
        out["attitudes"] = []

    return out


_TMPL_VAR = re.compile(r"\{\{([A-Za-z0-9_]+)\.DATA\}\}")


def _raw_template(d: dict) -> tuple[str, dict]:
    """raw 里的「模板消息」标记 → (template, data)；普通发言返回 ("", {})。

    微博服务端下发的模板通知（管理操作 / 成就 / 等级 / 红包 …）带 `template` 字段，
    两种格式：REST 扁平（template/data 在顶层）与实时 CometD 推送（包在 info 下）。
    普通聊天消息没有这个字段（全库实测 100 万+ 条零命中）。
    """
    raw = _jload(d.get("raw_json") or "", {})
    if not isinstance(raw, dict):
        return "", {}
    for src in (raw, raw.get("info")):
        if isinstance(src, dict):
            t = src.get("template")
            if isinstance(t, str) and t.strip():
                dat = src.get("data")
                return t.strip(), dat if isinstance(dat, dict) else {}
    return "", {}


def _render_template(tmpl: str, tdata: dict) -> str:
    def sub(m):
        key = m.group(1)
        v = tdata.get(key)
        if isinstance(v, dict):
            return str(v.get("value") or "")
        return str(v if v is not None else "")
    try:
        return _TMPL_VAR.sub(sub, tmpl).strip()
    except Exception:
        return tmpl


# ── 查询 ─────────────────────────────────────────────────────

_cache_lock = threading.Lock()
_stats_cache: dict = {}
_members_cache: dict = {}
_senders_cache: dict = {}    # (gid, limit) -> (ts, items)


def _gids_clause(gids) -> tuple[str, list]:
    """构造 gid 过滤片段：单个 gid → ('gid=?', [g])；列表 → ('gid IN (?,?)', [..])。"""
    if isinstance(gids, (list, tuple, set)):
        lst = [int(g) for g in gids if int(g)]
        if not lst:
            return "gid IS NULL", []
        if len(lst) == 1:
            return "gid=?", [lst[0]]
        marks = ",".join("?" * len(lst))
        return f"gid IN ({marks})", lst
    return "gid=?", [int(gids)]


def _fetch_rows(gids, ids: list[int]) -> list[dict]:
    if not ids:
        return []
    cfg = settings.get()
    gsql, gparam = _gids_clause(gids)
    conn = connect_ro()
    try:
        marks = ",".join("?" * len(ids))
        rows = conn.execute(
            f"SELECT {_COLS} FROM messages WHERE id IN ({marks}) AND {gsql}",
            (*ids, *gparam)).fetchall()
    finally:
        conn.close()
    by_id = {r["id"]: r for r in rows}
    ordered = [by_id[i] for i in ids if i in by_id]
    return [enrich_row(r, cfg) for r in ordered]


def page(gids, before_ts: int | None = None, before_id: int | None = None,
         limit: int = 60) -> list[dict]:
    """按时间倒序翻页取更早消息；返回按时间正序的结果。gids 可为单群或列表（合并视图）。"""
    gsql, gparam = _gids_clause(gids)
    conn = connect_ro()
    try:
        if before_ts is not None:
            rows = _q(conn,
                f"""SELECT id FROM messages INDEXED BY idx_msg_ctime WHERE {gsql}
                   AND (created_at < ? OR (created_at = ? AND id < ?))
                   ORDER BY created_at DESC, id DESC LIMIT ?""",
                (*gparam, before_ts, before_ts, before_id or (1 << 62), limit)).fetchall()
        else:
            rows = _q(conn,
                f"""SELECT id FROM messages INDEXED BY idx_msg_ctime WHERE {gsql}
                   ORDER BY created_at DESC, id DESC LIMIT ?""",
                (*gparam, limit)).fetchall()
        ids = [r["id"] for r in rows][::-1]
    finally:
        conn.close()
    return _fetch_rows(gids, ids)


def newer_than(gids, after_ts: int, limit: int = 200,
               after_id: int | None = None) -> list[dict]:
    """取 after_ts 之后的消息（升序），游标 = (created_at, id)。

    只用 created_at 卡边界时，若页末有 N 条同一毫秒的消息，下一次请求会把
    同一批原样再返回一遍 —— 前端去重后判定「没有更多」，积压超过一页就永远
    补不上。
    after_id 与 page() 的向前翻页用同一套复合游标。
    """
    gsql, gparam = _gids_clause(gids)
    conn = connect_ro()
    try:
        if after_id:
            rows = _q(conn,
                f"""SELECT id FROM messages INDEXED BY idx_msg_ctime WHERE {gsql}
                   AND (created_at > ? OR (created_at = ? AND id > ?))
                   ORDER BY created_at ASC, id ASC LIMIT ?""",
                (*gparam, int(after_ts), int(after_ts), int(after_id), limit)).fetchall()
        else:
            rows = _q(conn,
                f"""SELECT id FROM messages INDEXED BY idx_msg_ctime WHERE {gsql} AND created_at >= ?
                   ORDER BY created_at ASC, id ASC LIMIT ?""",
                (*gparam, after_ts, limit)).fetchall()
        ids = [r["id"] for r in rows]
    finally:
        conn.close()
    return _fetch_rows(gids, ids)


def around(gids, mid: str, before: int = 30, after: int = 30) -> dict:
    gsql, gparam = _gids_clause(gids)
    conn = connect_ro()
    try:
        row = conn.execute(
            f"SELECT id, created_at FROM messages WHERE {gsql} AND mid=?",
            (*gparam, str(mid))).fetchone()
        if not row:
            return {"items": [], "mid": str(mid)}
        ts, rid = row["created_at"], row["id"]
        older = _q(conn,
            f"""SELECT id FROM messages INDEXED BY idx_msg_ctime WHERE {gsql}
               AND (created_at < ? OR (created_at = ? AND id < ?))
               ORDER BY created_at DESC, id DESC LIMIT ?""",
            (*gparam, ts, ts, rid, before)).fetchall()
        newer = _q(conn,
            f"""SELECT id FROM messages INDEXED BY idx_msg_ctime WHERE {gsql}
               AND (created_at > ? OR (created_at = ? AND id > ?))
               ORDER BY created_at ASC, id ASC LIMIT ?""",
            (*gparam, ts, ts, rid, after)).fetchall()
        ids = [r["id"] for r in older][::-1] + [rid] + [r["id"] for r in newer]
    finally:
        conn.close()
    return {"items": _fetch_rows(gids, ids), "mid": str(mid)}


def day(gids, date_str: str, limit: int = 500) -> dict:
    """取指定日期（北京时间）的消息，从当天开始顺序加载。gids 可为单群或列表。"""
    dt = datetime.strptime(date_str, "%Y-%m-%d").replace(tzinfo=TZ)
    ts0 = int(dt.timestamp() * 1000)
    ts1 = ts0 + 86400000
    gsql, gparam = _gids_clause(gids)
    conn = connect_ro()
    try:
        total = _q(conn,
            f"SELECT COUNT(*) FROM messages INDEXED BY idx_msg_ctime WHERE {gsql} AND created_at>=? AND created_at<?",
            (*gparam, ts0, ts1)).fetchone()[0]
        rows = _q(conn,
            f"""SELECT id FROM messages INDEXED BY idx_msg_ctime
               WHERE {gsql} AND created_at>=? AND created_at<? 
               ORDER BY created_at ASC, id ASC LIMIT ?""",
            (*gparam, ts0, ts1, limit)).fetchall()
        ids = [r["id"] for r in rows]
    finally:
        conn.close()
    return {"items": _fetch_rows(gids, ids), "total": total, "date": date_str,
            "day_ts": ts0}


def latest_ts(gid: int) -> int:
    """该群库内最新消息时间戳（毫秒）；无数据返回 0。"""
    conn = connect_ro()
    try:
        row = conn.execute(
            "SELECT created_at FROM messages INDEXED BY idx_msg_ctime WHERE gid=? "
            "ORDER BY created_at DESC, id DESC LIMIT 1", (gid,)).fetchone()
        return int(row["created_at"]) if row else 0
    except Exception:
        return 0
    finally:
        conn.close()


def by_mids(mids: list) -> list[dict]:
    """按 mid 列表批量取消息（撤回存档查看等）。"""
    mids = [str(m).strip() for m in (mids or []) if str(m).strip()][:30]
    if not mids:
        return []
    marks = ",".join("?" * len(mids))
    conn = connect_ro()
    try:
        rows = conn.execute(
            f"SELECT {_COLS} FROM messages WHERE mid IN ({marks})", mids).fetchall()
    finally:
        conn.close()
    out = []
    for d in rows:
        try:
            out.append(enrich_row(d))
        except Exception:
            pass
    return out


def _search_sql(gid: int | None, q: str, sender_id: int | None = None,
                ts_from: int | None = None, ts_to: int | None = None,
                limit: int = 50, order: str = "desc",
                cursor_ts: int | None = None, cursor_id: int | None = None):
    """构造搜索 SQL（独立出来便于用 EXPLAIN QUERY PLAN 测量真实查询）。"""
    q = (q or "").strip()
    asc = str(order or "desc").lower() == "asc"
    # 有关键词时钉住覆盖索引：LIKE 仍要逐行比，但只在 (gid, created_at, id, text)
    # 索引里比，不读主表；排序也顺着索引走（索引不存在时 _q 会自动去掉提示）。
    hint = f" INDEXED BY {SEARCH_INDEX}" if q else ""
    sql = f"SELECT id FROM messages{hint} WHERE 1=1"
    params: list = []
    if q:
        esc = q.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
        sql += " AND text LIKE ? ESCAPE '\\'"
        params.append(f"%{esc}%")
    if gid:
        gsql, gparam = _gids_clause(gid)
        sql += f" AND {gsql}"
        params.extend(gparam)
    if sender_id:
        sql += " AND sender_id=?"
        params.append(int(sender_id))
    if ts_from:
        sql += " AND created_at>=?"
        params.append(int(ts_from))
    if ts_to:
        sql += " AND created_at<?"
        params.append(int(ts_to))
    if cursor_ts:
        if cursor_id:
            op = ">" if asc else "<"
            sql += f" AND (created_at {op} ? OR (created_at = ? AND id {op} ?))"
            params.extend([int(cursor_ts), int(cursor_ts), int(cursor_id)])
        else:
            sql += " AND created_at " + (">" if asc else "<") + " ?"
            params.append(int(cursor_ts))
    sql += " ORDER BY created_at " + ("ASC, id ASC" if asc else "DESC, id DESC") + " LIMIT ?"
    params.append(int(limit))
    return sql, params, asc


def search(gid: int | None, q: str, sender_id: int | None = None,
           ts_from: int | None = None, ts_to: int | None = None,
           limit: int = 50, order: str = "desc",
           cursor_ts: int | None = None, cursor_id: int | None = None) -> list[dict]:
    """子串（LIKE '%关键词%'）检索。q 为空时可按成员/时间范围筛选。

    order：desc=最新在前（默认），asc=最早在前。
    cursor_ts/cursor_id 是「继续往下翻」的游标，用 (created_at, id) 复合比较，
    同一毫秒里有多条也不会重复或漏掉；比较方向随 order 翻转。

    为什么不用 FTS5：FTS 是分词匹配，"关键词" 搜不到 "关键词们"、也搜不到
    处于词中间的片段；本工具的搜索语义是**子串包含**（用户习惯搜片段）。
    代价是全表扫描，但扫描走 idx_msg_search 覆盖索引（只读 text，不回主表读
    raw_json）；有命中的查询提前停，零命中需扫完索引。
    详见 docs/SEARCH-PERFORMANCE.md。
    """
    q = (q or "").strip()
    if not q and not sender_id and not ts_from and not ts_to:
        return []
    sql, params, asc = _search_sql(gid, q, sender_id, ts_from, ts_to,
                                   limit, order, cursor_ts, cursor_id)
    conn = connect_ro()
    try:
        rows = _q(conn, sql, params).fetchall()
        ids = [r["id"] for r in rows]
        gids = {}
        if ids:
            marks = ",".join("?" * len(ids))
            for r in conn.execute(
                    f"SELECT id, gid FROM messages WHERE id IN ({marks})", ids):
                gids[r["id"]] = r["gid"]
    finally:
        conn.close()
    # 按分组取行
    out = []
    by_gid: dict[int, list[int]] = {}
    for i in ids:
        by_gid.setdefault(gids.get(i, gid or 0), []).append(i)
    for g, idlist in by_gid.items():
        out.extend(_fetch_rows(g, idlist))
    out.sort(key=lambda m: (m["ts"], m["id"] or 0), reverse=not asc)
    return out[:limit]


def fetch_by_mids(gid: int, mids: list[str]) -> list[dict]:
    """按 mid 列表取富化消息（供实时推送用）。"""
    if not mids:
        return []
    cfg = settings.get()
    conn = connect_ro()
    try:
        marks = ",".join("?" * len(mids))
        rows = conn.execute(
            f"SELECT {_COLS} FROM messages WHERE gid=? AND mid IN ({marks})",
            (gid, *[str(m) for m in mids])).fetchall()
    finally:
        conn.close()
    out = [enrich_row(r, cfg) for r in rows]
    out.sort(key=lambda m: (m["ts"], m["id"] or 0))
    return out


_ov_cache: dict = {}


def group_overview(gid: int, read_ts: int = 0) -> dict:
    now = time.time()
    with _cache_lock:
        hit = _ov_cache.get(gid)
        static = dict(hit[1]) if hit and now - hit[0] < 120 else None
    if static is None:
        conn = connect_ro()
        try:
            g = conn.execute("SELECT * FROM groups WHERE gid=?", (gid,)).fetchone()
            last = conn.execute(
                f"SELECT {_COLS} FROM messages INDEXED BY idx_msg_ctime WHERE gid=? "
                "ORDER BY created_at DESC, id DESC LIMIT 1",
                (gid,)).fetchone()
            total = conn.execute(
                "SELECT COUNT(*) FROM messages WHERE gid=?", (gid,)).fetchone()[0]
        except sqlite3.OperationalError:
            conn.close()
            conn = connect_ro()
            g = conn.execute("SELECT * FROM groups WHERE gid=?", (gid,)).fetchone()
            last = conn.execute(
                f"SELECT {_COLS} FROM messages WHERE gid=? ORDER BY created_at DESC, id DESC LIMIT 1",
                (gid,)).fetchone()
            total = conn.execute(
                "SELECT COUNT(*) FROM messages WHERE gid=?", (gid,)).fetchone()[0]
        finally:
            conn.close()
        cfg = settings.get()
        static = {
            "gid": gid,
            "name": (g["name"] if g else str(gid)),
            "avatar": ((g["round_avatar"] or g["avatar"]) if g else "") or "",
            "member_count": (g["member_count"] if g else 0) or 0,
            "total": total,
            "last_ts": int(last["created_at"]) if last else 0,
            "preview": "",
        }
        if last:
            static["preview"] = _preview_of(enrich_row(last, cfg))
        with _cache_lock:
            _ov_cache[gid] = (now, dict(static))
    info = dict(static)
    conn = connect_ro()
    try:
        info["unread"] = _q(conn,
            """SELECT COUNT(*) FROM messages INDEXED BY idx_msg_ctime
               WHERE gid=? AND created_at>?""",
            (gid, read_ts or 0)).fetchone()[0]
    except sqlite3.OperationalError:
        info["unread"] = _q(conn,
            "SELECT COUNT(*) FROM messages WHERE gid=? AND created_at>?",
            (gid, read_ts or 0)).fetchone()[0]
    finally:
        conn.close()
    return info


def _preview_of_raw(m: dict) -> str:
    if m["kind"] == "image":
        return "[图片]"
    if m["kind"] == "redpacket":
        who = (m.get("sender_name") or "").strip()
        return ("🧧 " + who + " 的红包") if who else "🧧 红包消息"
    if m["kind"] == "file":
        return "[文件] " + (m["file"] or {}).get("name", "")
    if m["kind"] == "video":
        return "[视频]"
    if m["kind"] == "voice":
        return "[语音]"
    if m["kind"] in ("card", "minicard"):
        c = (m["cards"] or [{}])[0]
        base = (c.get("desc") or c.get("title") or "").replace("\n", " ")
        if not base:
            # 无卡片内容（如动画表情 minicard）：退回自身文本占位，避免出现空的「[链接]」
            base = (m.get("own_text") or m.get("text") or "").strip()
            return base[:60] or "[消息]"
        return "[链接] " + base[:60]
    if m["kind"] == "system":
        st = (m.get("system_text") or "").strip()
        if m.get("msg_type_name") in ("", "普通消息"):
            return st[:60]
        return "[" + (m["msg_type_name"] or "系统") + "] " + st[:40]
    if m["kind"] == "recall":
        return "[撤回] " + (m["system_text"] or m["text"] or "")[:40]
    base = m["own_text"] or m["text"] or ""
    if m.get("quote") and not base:
        base = "「引用」" + (m["quote"].get("text") or "")[:40]
    return base.replace("\n", " ")[:80]


_EE_TOK_RE = re.compile(r"\[/ee[0-9A-Za-z]+\.png\]")


def _preview_of(m: dict) -> str:
    """预览文本：编号表情 token → [表情]（用于群列表/搜索结果署名）。"""
    return _EE_TOK_RE.sub("[表情]", _preview_of_raw(m))


def members(gid: int, limit: int = 400) -> list[dict]:
    key = (gid, limit)
    now = time.time()
    with _cache_lock:
        hit = _members_cache.get(key)
        if hit and now - hit[0] < 600:
            return hit[1]
    conn = connect_ro()
    try:
        rows = conn.execute(
            f"""SELECT sender_id, MAX(sender_name) name, COUNT(*) cnt, MAX(created_at) last_ts
               FROM messages WHERE gid=? AND sender_id != 0
               AND sender_id NOT IN ({_SYS_SENDER_SQL})
               GROUP BY sender_id
               ORDER BY cnt DESC LIMIT ?""",
            (gid, limit)).fetchall()
        out = [{"sender_id": r["sender_id"], "sender_name": r["name"],
                "count": r["cnt"], "last_ts": r["last_ts"]} for r in rows]
    finally:
        conn.close()
    with _cache_lock:
        _members_cache[key] = (now, out)
    return out


_AVATAR_CACHE: dict = {}      # uid(str) -> (ts, url 或 "" 表示窗口内无头像)
_AVATAR_TTL = 600.0

_GROUP_NAMES_CACHE: dict = {"t": 0.0, "data": None}
_CONC_CACHE: dict = {}
_CONC_TTL = 300.0


def group_names() -> dict:
    """gid -> 群名（10 分钟缓存）。"""
    now = time.time()
    if _GROUP_NAMES_CACHE["data"] is not None and now - _GROUP_NAMES_CACHE["t"] < 600:
        return _GROUP_NAMES_CACHE["data"]
    out: dict = {}
    conn = connect_ro()
    try:
        for r in conn.execute("SELECT gid, name FROM groups"):
            if r["gid"]:
                out[int(r["gid"])] = (r["name"] or str(r["gid"]))
    except Exception:
        pass
    finally:
        conn.close()
    _GROUP_NAMES_CACHE.update({"t": now, "data": out})
    return out


def concentration_for(uids, days: int = 30) -> dict:
    """近 N 天每人在各群的发言数（用于「浓度」标签）。

    返回 {uid: {gid: count}}（只含 >0 项）。走 idx_msg_ctime 窗口扫描，
    结果进程内缓存 5 分钟。
    """
    ids = []
    for u in uids or []:
        s = str(u)
        if s.isdigit() and s not in ids:
            ids.append(s)
    if not ids:
        return {}
    key = (tuple(ids), days)
    now = time.time()
    hit = _CONC_CACHE.get(key)
    if hit and now - hit[0] < _CONC_TTL:
        return hit[1]
    cutoff = int(time.time() * 1000) - days * 86400000
    out: dict = {}
    conn = connect_ro()
    try:
        for i in range(0, len(ids), 200):
            chunk = ids[i:i + 200]
            qs = ",".join("?" * len(chunk))
            try:
                rows = conn.execute(
                    f"""SELECT sender_id, gid, COUNT(*) c FROM messages
                        INDEXED BY idx_msg_ctime
                        WHERE created_at > ? AND sender_id IN ({qs})
                        GROUP BY sender_id, gid""",
                    (cutoff, *chunk)).fetchall()
            except sqlite3.OperationalError:
                # 索引不存在时回退（无 hint 时优化器可能误选 idx_msg_gid 全扫，2s vs 0.05s）
                try:
                    rows = conn.execute(
                        f"""SELECT sender_id, gid, COUNT(*) c FROM messages
                            WHERE created_at > ? AND sender_id IN ({qs})
                            GROUP BY sender_id, gid""",
                        (cutoff, *chunk)).fetchall()
                except sqlite3.OperationalError:
                    rows = []
            for r in rows:
                out.setdefault(int(r["sender_id"]), {})[int(r["gid"])] = r["c"]
    finally:
        conn.close()
    if len(_CONC_CACHE) > 400:
        _CONC_CACHE.clear()
    _CONC_CACHE[key] = (now, out)
    return out


def avatars_for(uids, window_days: int = 240) -> dict:
    """给一组 sender_id 取各自最新的头像（转为 /api/proxy 地址）。

    messages 表没有 sender_id 索引，全表扫要 10s+；改为先在最近
    window_days 天窗口内查（走 idx_msg_ctime，亚秒级）。窗口外从未
    近期发言者取不到头像，前端回退为文字首字母头像即可。
    """
    ids = []
    for u in uids or []:
        s = str(u)
        if s.isdigit() and s not in ids:
            ids.append(s)
    out: dict = {}
    if not ids:
        return out
    now = time.time()
    missing = []
    for s in ids:
        hit = _AVATAR_CACHE.get(s)
        if hit and now - hit[0] < _AVATAR_TTL:
            if hit[1]:
                out[int(s)] = hit[1]
        else:
            missing.append(s)
    if not missing:
        return out
    if len(_AVATAR_CACHE) > 5000:
        _AVATAR_CACHE.clear()
    cutoff = int(time.time() * 1000) - window_days * 86400000
    conn = connect_ro()
    try:
        for i in range(0, len(missing), 200):
            chunk = missing[i:i + 200]
            qs = ",".join("?" * len(chunk))
            try:
                rows = conn.execute(
                    f"""SELECT m.sender_id AS sid, m.raw_json AS raw FROM messages m
                        JOIN (SELECT sender_id, MAX(id) AS mid FROM messages
                              WHERE created_at > ? AND sender_id IN ({qs})
                              GROUP BY sender_id) t
                          ON m.id = t.mid""",
                    (cutoff, *chunk)).fetchall()
            except sqlite3.OperationalError:
                rows = []
            for r in rows:
                a = _clean_avatar_url(_avatar_from_raw(r["raw"] or ""))
                if a:
                    url = "/api/proxy?u=" + _urlquote(a, safe="")
                    out[int(r["sid"])] = url
                    _AVATAR_CACHE[str(r["sid"])] = (now, url)
    finally:
        conn.close()
    for s in missing:                      # 负缓存：窗口内无头像的短期记住，避免每次重扫
        if int(s) not in out:
            _AVATAR_CACHE[s] = (now, "")
    return out


def stats(gid: int) -> dict:
    now = time.time()
    with _cache_lock:
        hit = _stats_cache.get(gid)
        if hit and now - hit[0] < 900:
            return hit[1]
    conn = connect_ro()
    try:
        total = conn.execute("SELECT COUNT(*) FROM messages WHERE gid=?", (gid,)).fetchone()[0]
        hours = [0] * 24
        for r in conn.execute(
                """SELECT CAST(((created_at/1000 + 28800) % 86400) / 3600 AS INTEGER) h, COUNT(*) c
                   FROM messages WHERE gid=? GROUP BY h""", (gid,)):
            if 0 <= r["h"] < 24:
                hours[r["h"]] = r["c"]
        days = []
        for r in conn.execute(
                """SELECT CAST((created_at/1000 + 28800) / 86400 AS INTEGER) d, COUNT(*) c
                   FROM messages WHERE gid=? GROUP BY d ORDER BY d DESC LIMIT 30""", (gid,)):
            days.append({
                "date": datetime.fromtimestamp(r["d"] * 86400, TZ).strftime("%m-%d"),
                "count": r["c"]})
        days.reverse()
        top = [{"name": r["name"], "count": r["c"]} for r in conn.execute(
            f"""SELECT MAX(sender_name) name, COUNT(*) c FROM messages
               WHERE gid=? AND sender_id NOT IN (0, {_SYS_SENDER_SQL}) GROUP BY sender_id
               ORDER BY c DESC LIMIT 12""", (gid,))]
    finally:
        conn.close()
    out = {"total": total, "hours": hours, "days": days, "top": top}
    with _cache_lock:
        _stats_cache[gid] = (now, out)
    return out


def media_abs_path(fid: str) -> str | None:
    """按 fid 找本地媒体文件绝对路径。"""
    conn = connect_ro()
    try:
        r = conn.execute(
            "SELECT local_path FROM media_files WHERE fid=? AND status='done' AND local_path!=''",
            (str(fid),)).fetchone()
        if r and r["local_path"]:
            return r["local_path"]
        r = conn.execute(
            "SELECT media_local_path FROM messages WHERE fid=? AND media_local_path!=''",
            (str(fid),)).fetchone()
        if r and r["media_local_path"]:
            return r["media_local_path"]
    finally:
        conn.close()
    return None


def recent_senders(gid: int, limit: int = 0) -> list[dict]:
    """某个群的全部发送者（含 UID），供搜索面板的成员选择器用。

    数据来自 group_senders 汇总表（weibo_im/db.py 建表 + 插入触发器自动维护），
    查它是毫秒级；原来对 messages 全表 GROUP BY，大群要数秒。
    limit=0 表示不限条数（返回全量，通常几百到一千多人）。
    """
    key = (gid, limit)
    now = time.time()
    with _cache_lock:
        hit = _senders_cache.get(key)
        if hit and now - hit[0] < 300:
            return hit[1]
    conn = connect_ro()
    try:
        sql = f"""SELECT sender_id, name, cnt, last_ts FROM group_senders
                  WHERE gid=? AND sender_id NOT IN ({_SYS_SENDER_SQL})
                  ORDER BY last_ts DESC"""
        rows = conn.execute(sql if not limit else sql + f" LIMIT {int(limit)}",
                            (gid,)).fetchall()
        out = [{"sender_id": r["sender_id"], "name": r["name"] or "",
                "count": r["cnt"], "last_ts": r["last_ts"]} for r in rows]
    except Exception:
        # 汇总表还没建（老库/首次运行）→ 临时退回旧写法，不至于让下拉空着
        try:
            rows = conn.execute(
                f"""SELECT sender_id, MAX(sender_name) name, COUNT(*) cnt, MAX(created_at) last_ts
                   FROM messages WHERE gid=? AND sender_id != 0
                   AND sender_id NOT IN ({_SYS_SENDER_SQL})
                   GROUP BY sender_id ORDER BY last_ts DESC LIMIT 1000""", (gid,)).fetchall()
            out = [{"sender_id": r["sender_id"], "name": r["name"] or "",
                    "count": r["cnt"], "last_ts": r["last_ts"]} for r in rows]
        except Exception:
            out = []
    finally:
        conn.close()
    with _cache_lock:
        _senders_cache[key] = (now, out)
    return out
