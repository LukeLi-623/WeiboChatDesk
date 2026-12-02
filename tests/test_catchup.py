# -*- coding: utf-8 -*-
"""补抓边界回归测试（问题 1）。

复现场景：断线期间积压 99 条，重连后**先到**的那条实时推送会把
「库内最新 mid」抬到缺口之上，旧实现第一页就判定衔接、只补 49 条。
这里的断言就是「必须补满 99 条」，外加页数上限后的重试、上游拒绝。
"""
from __future__ import annotations

import unittest

from . import _env
from backend import settings
from backend.pipeline import Pipeline

GID = _env.DEFAULT_GID


def raw(mid: int) -> dict:
    """最小 REST 消息（id=mid，时间随 mid 递增，保证排序稳定）。"""
    return {"id": str(mid), "gid": GID, "time": 1700000000 + int(mid)}


class FakeCrawler:
    """内存版历史接口：按 max_mid 从新往旧分页（oldest first）。"""

    class CookieExpiredError(Exception):
        pass

    class FetchRejected(Exception):
        pass

    def __init__(self, mids):
        self.mids = sorted(int(m) for m in mids)
        self.calls: list = []
        self.rejects = 0

    def make_session(self, cookie):
        return object()

    def fetch_messages(self, session, gid, count=50, max_mid=None):
        self.calls.append(max_mid)
        if self.rejects:
            self.rejects -= 1
            raise self.FetchRejected("query_messages result=false (code=10001)")
        pool = [m for m in self.mids if max_mid is None or m < int(max_mid)]
        return [raw(m) for m in pool[-count:]]


def make_pipeline(db: str, mids, seed=()) -> Pipeline:
    import weibo_im.db as wdb

    cfg = dict(settings.get())
    cfg["db_path"] = db
    cfg["watched_gids"] = [GID]
    cfg["download_media"] = False
    # 先写「断线前已归档」的数据，再构造 Pipeline —— 构造发生在本进程实时连接
    # 之前，启动边界就是这一刻的库内最新 mid（与真实启动顺序一致）。
    for m in seed:
        wdb.save_message({"mid": str(m), "gid": GID, "created_at": (1700000000 + int(m)) * 1000,
                          "text": "m%s" % m, "sender_id": 7, "sender_name": "u"})
    p = Pipeline(cfg)
    p.crawler = FakeCrawler(mids)
    # 隔离解析层：这里只测边界/状态机，raw → pm 用最小映射
    def _parse(raws, default_gid=None, on_error=None):
        out = []
        for r in raws:
            if str(r["id"]) in p.bad_mids:          # 模拟「发送者 ID 解析不了」
                if on_error is not None:
                    on_error(str(r["id"]), r, ValueError("invalid literal for int()"))
                continue
            out.append({"mid": str(r["id"]), "gid": int(r.get("gid") or default_gid),
                        "created_at": int(r["time"]) * 1000, "msg_type": 321,
                        "sender_id": 7, "sender_name": "u", "text": "m%s" % r["id"],
                        "media_type": 0, "fid": "", "media_orig_url": ""})
        return out

    p.bad_mids = set()
    p.parse_messages = _parse
    return p


class CatchupBoundaryTest(unittest.TestCase):
    def count(self) -> int:
        import weibo_im.db as wdb
        return wdb.get_conn().execute(
            "SELECT COUNT(*) FROM messages WHERE gid=?", (GID,)).fetchone()[0]

    def mids(self) -> set:
        import weibo_im.db as wdb
        return {int(r[0]) for r in wdb.get_conn().execute(
            "SELECT mid FROM messages WHERE gid=?", (GID,)).fetchall()}

    def test_live_push_first_does_not_hide_gap(self):
        """99 条缺口 + 先到的实时推送 → 必须补满 99 条（旧实现只补 49）。"""
        db = _env.fresh_db()
        # 上游共 110 条：1000..1109；断线前已归档 1000..1009
        p = make_pipeline(db, range(1000, 1110), seed=range(1000, 1010))
        self.assertEqual(p.boundary(GID), 1009)      # 启动时冻结的边界
        p.handle_raw([raw(1109)])                    # 重连后第一条实时推送先入库
        res = p.catch_up(GID, max_pages=10)
        self.assertEqual(res["new"], 99, res)
        self.assertEqual(res["status"], "ok", res)
        self.assertIsNone(p.boundary(GID))           # 接上后解冻
        self.assertEqual(self.count(), 110)
        self.assertEqual(len(p.crawler.calls), 3)    # 50 + 50 + 10，没有白翻页

    def test_page_limit_then_retry_keeps_boundary(self):
        """达到页数上限 → partial，保留边界；再补一次能补齐 200 条。"""
        db = _env.fresh_db()
        p = make_pipeline(db, range(1000, 1206), seed=range(1000, 1006))   # 归档到 1005
        r1 = p.catch_up(GID, max_pages=1)
        self.assertEqual(r1["status"], "partial", r1)
        self.assertTrue(r1["partial"])
        self.assertTrue(r1["gap"])
        self.assertEqual(r1["new"], 50)
        self.assertEqual(p.boundary(GID), 1005)
        r2 = p.catch_up(GID, max_pages=10)
        self.assertEqual(r2["status"], "ok", r2)
        self.assertEqual(r2["new"], 150)             # 1006..1205 共 200 条，第一轮已补 50
        self.assertEqual(self.count(), 206)
        self.assertIsNone(p.boundary(GID))

    def test_upstream_rejection_is_error_not_empty_page(self):
        """result=false 不能当空页：要报 error，并保留边界供重试。"""
        db = _env.fresh_db()
        p = make_pipeline(db, range(1000, 1011), seed=range(1000, 1006))
        p.crawler.rejects = 1
        r1 = p.catch_up(GID, max_pages=3)
        self.assertEqual(r1["status"], "error", r1)
        self.assertIn("上游拒绝", r1["error"])
        self.assertTrue(r1["gap"])
        self.assertEqual(self.count(), 6)            # 一条都没补上
        r2 = p.catch_up(GID, max_pages=3)            # 重试：从同一个边界继续
        self.assertEqual(r2["status"], "ok", r2)
        self.assertEqual(r2["new"], 5)
        self.assertEqual(self.count(), 11)

    def test_db_write_failure_reports_partial(self):
        """写库失败 ≠ 重复消息：要计入 failed，并降级成 partial。"""
        import weibo_im.db as wdb
        from weibo_im.db import DBWriteError

        db = _env.fresh_db()
        p = make_pipeline(db, range(1000, 1011), seed=range(1000, 1006))
        orig = wdb.save_message
        state = {"n": 0}

        def flaky(msg):
            state["n"] += 1
            if state["n"] == 1:
                raise DBWriteError("disk I/O error")
            return orig(msg)

        wdb.save_message = flaky
        try:
            r = p.catch_up(GID, max_pages=3)
        finally:
            wdb.save_message = orig
        self.assertEqual(r["status"], "partial", r)
        self.assertEqual(r["failed"], 1)
        self.assertIn("写库失败", r["error"])
        self.assertGreaterEqual(r["new"], 4)

    def test_large_gap_resumes_from_cursor(self):
        """大缺口（2610 条）：第一次补 2500 条后，第二次要接着补剩下 110 条，
        而不是从最新页重翻一遍、一条也补不到。"""
        db = _env.fresh_db()
        # 断线前归档 1000..1005；缺口 1006..3615（2610 条）
        p = make_pipeline(db, range(1000, 3616), seed=range(1000, 1006))
        r1 = p.catch_up(GID, max_pages=50)
        self.assertEqual(r1["status"], "partial", r1)
        self.assertEqual(r1["new"], 2500)
        self.assertIsNotNone(p.cursor(GID))
        r2 = p.catch_up(GID, max_pages=50)
        self.assertEqual(r2["status"], "ok", r2)
        self.assertEqual(r2["new"], 110, r2)
        self.assertLessEqual(r2["pages"], 6, "第二次应从断点续补，不能重翻 50 页")
        self.assertEqual(self.count(), 2616)
        self.assertIsNone(p.cursor(GID))

    def test_progress_survives_restart(self):
        """重启后（新 Pipeline 实例）边界与断点从库里恢复，继续补完。"""
        import weibo_im.db as wdb

        db = _env.fresh_db()
        p = make_pipeline(db, range(1000, 1206), seed=range(1000, 1006))
        r1 = p.catch_up(GID, max_pages=2)
        self.assertEqual(r1["status"], "partial", r1)
        boundary, cursor = p.boundary(GID), p.cursor(GID)
        self.assertIsNotNone(cursor)

        p2 = make_pipeline(db, range(1000, 1206))       # 模拟进程重启（不重新播种）
        self.assertEqual(p2.boundary(GID), boundary, "边界要从库里恢复")
        self.assertEqual(p2.cursor(GID), cursor, "断点要从库里恢复")
        r2 = p2.catch_up(GID, max_pages=20)
        self.assertEqual(r2["status"], "ok", r2)
        self.assertEqual(self.count(), 206)
        self.assertIsNone(p2.cursor(GID))
        self.assertEqual(wdb.get_config("catchup_state:%d" % GID, ""), "",
                         "补完后要清掉持久化进度")

    def test_resume_covers_messages_arrived_before_retry(self):
        """续补前又新增 80 条：先把增量补完再跳回旧断点，不能只抓 50 条漏 30 条。"""
        db = _env.fresh_db()
        p = make_pipeline(db, range(1000, 3616), seed=range(1000, 1006))
        r1 = p.catch_up(GID, max_pages=50)
        self.assertEqual(r1["status"], "partial", r1)
        self.assertEqual(r1["new"], 2500)
        # 续补前上游又来了 80 条（还没推送到库）
        p.crawler.mids = sorted(p.crawler.mids + list(range(3616, 3696)))
        r2 = p.catch_up(GID, max_pages=60)
        self.assertEqual(r2["status"], "ok", r2)
        self.assertEqual(r2["new"], 190, "110 条旧缺口 + 80 条新消息都要补上")
        self.assertEqual(self.mids(), set(range(1000, 3696)))

    def test_write_failure_page_blocks_cursor(self):
        """中间页写库失败：断点不能越过它，重试必须把这条补回来。"""
        import weibo_im.db as wdb
        from weibo_im.db import DBWriteError

        db = _env.fresh_db()
        p = make_pipeline(db, range(1000, 1206), seed=range(1000, 1006))
        orig = wdb.save_message
        state = {"hit": False}

        def flaky(msg):
            if msg["mid"] == "1150" and not state["hit"]:
                state["hit"] = True
                raise DBWriteError("simulated disk error")
            return orig(msg)

        wdb.save_message = flaky
        try:
            r1 = p.catch_up(GID, max_pages=10)
        finally:
            wdb.save_message = orig
        self.assertEqual(r1["status"], "partial", r1)
        self.assertNotIn(1150, self.mids())
        self.assertEqual(p.cursor(GID), 1156,
                         "断点必须停在上一次全部成功的页（第 1 页最旧 1156）")
        r2 = p.catch_up(GID, max_pages=20)
        self.assertEqual(r2["status"], "ok", r2)
        self.assertEqual(self.mids(), set(range(1000, 1206)), "失败的那条要补回来")

    def test_empty_db_with_live_push_first(self):
        """空库 + 实时推送先到：不能把那条推送当成边界（否则只补最后一页）。"""
        db = _env.fresh_db()
        p = make_pipeline(db, range(1000, 1206))       # 空库，upstream 206 条
        self.assertEqual(p.boundary(GID), 0, "空库应冻结成「下面全都没归档」")
        p.handle_raw([raw(1205)])                     # 重连后第一条推送先入库
        r = p.catch_up(GID, max_pages=10)
        self.assertEqual(r["status"], "ok", r)
        self.assertEqual(r["new"], 205)
        self.assertEqual(self.mids(), set(range(1000, 1206)))

    def test_empty_db_page_limit_then_retry(self):
        """空库首次补抓达到页数上限 → partial；重试必须接着补完而不是报成功。"""
        db = _env.fresh_db()
        p = make_pipeline(db, range(1000, 1206))
        r1 = p.catch_up(GID, max_pages=1)
        self.assertEqual(r1["status"], "partial", r1)
        self.assertEqual(r1["new"], 50)
        r2 = p.catch_up(GID, max_pages=10)
        self.assertEqual(r2["status"], "ok", r2)
        self.assertEqual(self.mids(), set(range(1000, 1206)))

    def test_gap_after_normal_sync_is_resumable(self):
        """上一次同步成功后（无缺口），上游又积压 2610 条：第二次同步要接着补完。"""
        db = _env.fresh_db()
        p = make_pipeline(db, range(1000, 1006), seed=range(1000, 1006))
        r0 = p.catch_up(GID, max_pages=5)
        self.assertEqual(r0["status"], "ok", r0)
        self.assertIsNone(p.boundary(GID))          # 正常同步后没有遗留边界
        # 上游一口气多了 2610 条（工具没在运行时产生的缺口）
        p.crawler.mids = sorted(p.crawler.mids + list(range(1006, 3616)))
        r1 = p.catch_up(GID, max_pages=50)
        self.assertEqual(r1["status"], "partial", r1)
        self.assertEqual(r1["new"], 2500)
        self.assertEqual(p.boundary(GID), 1005,
                         "本轮用的临时边界必须冻结下来，否则下一轮会把它当已接上")
        r2 = p.catch_up(GID, max_pages=10)
        self.assertEqual(r2["status"], "ok", r2)
        self.assertEqual(r2["new"], 110)
        self.assertEqual(self.mids(), set(range(1000, 3616)))

    def test_pending_cleared_after_successful_catchup(self):
        """补完后不能残留 pending，否则每次重启都会多补一次。"""
        db = _env.fresh_db()
        p = make_pipeline(db, range(1000, 1010), seed=range(1000, 1006))
        self.assertFalse(p.pending(GID), "启动冻结本身不代表有未完成的补抓")
        r = p.catch_up(GID, max_pages=5)
        self.assertEqual(r["status"], "ok", r)
        self.assertFalse(p.pending(GID))
        p2 = make_pipeline(db, range(1000, 1010))
        self.assertFalse(p2.pending(GID), "重启后也不该以为还有未完成补抓")

    def test_partial_marks_pending_across_restart(self):
        """没补完（哪怕没有断点）→ pending 落盘，重启后仍然知道要补。"""
        db = _env.fresh_db()
        p = make_pipeline(db, range(1000, 1206), seed=range(1000, 1006))
        r = p.catch_up(GID, max_pages=1)
        self.assertEqual(r["status"], "partial", r)
        self.assertTrue(p.pending(GID))
        p2 = make_pipeline(db, range(1000, 1206))     # 模拟重启
        self.assertTrue(p2.pending(GID))
        r2 = p2.catch_up(GID, max_pages=20)
        self.assertEqual(r2["status"], "ok", r2)
        self.assertEqual(self.mids(), set(range(1000, 1206)))

    def test_parse_failure_is_reported_not_success(self):
        """5 条待补里有 1 条解析失败：不能报成功，要记下失败并可重试补回。"""
        db = _env.fresh_db()
        p = make_pipeline(db, range(1000, 1011), seed=range(1000, 1006))  # 补 1006..1010
        p.bad_mids = {"1008"}
        r1 = p.catch_up(GID, max_pages=5)
        self.assertEqual(r1["status"], "partial", r1)
        self.assertEqual(r1["parse_failed"], 1)
        self.assertEqual(r1["new"], 4)
        self.assertIn("解析失败", r1["error"])
        self.assertNotIn(1008, self.mids())
        self.assertTrue(r1["pending"])
        self.assertEqual([f["mid"] for f in r1["failures"]], ["1008"])
        # 数据修好后再同步 → 补回那一条并清状态
        p.bad_mids = set()
        r2 = p.catch_up(GID, max_pages=5)
        self.assertEqual(r2["status"], "ok", r2)
        self.assertEqual(self.mids(), set(range(1000, 1011)))
        self.assertFalse(p.pending(GID))

    def test_parser_skip_is_not_counted_as_failure(self):
        """解析器主动跳过的消息（SKIP_TYPES 等）不算失败、也不算缺口。"""
        db = _env.fresh_db()
        p = make_pipeline(db, [1000], seed=[1000])
        p.parse_messages = lambda raws, default_gid=None, on_error=None: []
        rep = p._handle_raw_report(
            [{"id": "55", "gid": GID, "time": 1700000000}], default_gid=GID)
        self.assertEqual(rep["parse_failed"], 0)
        self.assertEqual(rep["skipped_parser"], 1)
        self.assertEqual(len(rep["new"]), 0)

    def test_parse_failure_keeps_retry_point_multi_page(self):
        """多页补抓：第二页解析失败 → 断点不能越过它；修好数据重启后要补齐 200 条。"""
        db = _env.fresh_db()
        p = make_pipeline(db, range(1000, 1206), seed=range(1000, 1006))   # 200 待补
        p.bad_mids = {"1150"}                       # 落在第二页（1106..1155）
        r1 = p.catch_up(GID, max_pages=20)
        self.assertEqual(r1["status"], "partial", r1)
        self.assertEqual(r1["new"], 199)
        self.assertEqual(r1["parse_failed"], 1)
        self.assertEqual(p.cursor(GID), 1156,
                         "断点必须停在上一次全部解析成功的页（第 1 页最旧 1156）")
        self.assertTrue(p.pending(GID))
        self.assertNotIn(1150, self.mids())

        # 修好模拟数据 + 重启
        p2 = make_pipeline(db, range(1000, 1206))
        self.assertEqual(p2.cursor(GID), 1156, "重启后断点仍应指向失败页之前")
        self.assertTrue(p2.pending(GID))
        r2 = p2.catch_up(GID, max_pages=20)
        self.assertEqual(r2["status"], "ok", r2)
        self.assertEqual(r2["new"], 1)
        self.assertEqual(self.mids(), set(range(1000, 1206)), "200 条必须一条不少")
        self.assertFalse(p2.pending(GID))
        self.assertEqual(p2._failures.get(GID) or [], [])

    def test_parse_failure_does_not_stall_forever(self):
        """脏数据修好后，断点要能继续推进（不能永远卡在同一页）。"""
        db = _env.fresh_db()
        p = make_pipeline(db, range(1000, 1206), seed=range(1000, 1006))
        p.bad_mids = {"1150"}
        r1 = p.catch_up(GID, max_pages=2)         # 第 1 页成功、第 2 页失败
        self.assertEqual(p.cursor(GID), 1156)
        r2 = p.catch_up(GID, max_pages=2)         # 数据还坏着 → 断点不动
        self.assertEqual(p.cursor(GID), 1156, r2)
        self.assertEqual(r2["status"], "partial")
        p.bad_mids = set()                        # 修好
        r3 = p.catch_up(GID, max_pages=3)         # 断点恢复推进
        self.assertLess(p.cursor(GID), 1156)
        r4 = p.catch_up(GID, max_pages=20)
        self.assertEqual(r4["status"], "ok", r4)
        self.assertEqual(self.mids(), set(range(1000, 1206)))

    def test_parse_failure_in_increment_keeps_top_retry_point(self):
        """已有断点 + 续补期间新到 80 条（1 条解析失败）：修好重启后要补齐全部。"""
        db = _env.fresh_db()
        p = make_pipeline(db, range(1000, 3616), seed=range(1000, 1006))
        r1 = p.catch_up(GID, max_pages=50)          # 先制造未完成的断点
        self.assertEqual(r1["status"], "partial", r1)
        top0, cursor0 = p.top(GID), p.cursor(GID)
        self.assertEqual(top0, 3615)
        self.assertEqual(cursor0, 1116)

        # 续补前又来了 80 条，其中 3650 解析失败
        p.crawler.mids = sorted(p.crawler.mids + list(range(3616, 3696)))
        p.bad_mids = {"3650"}
        r2 = p.catch_up(GID, max_pages=60)
        self.assertEqual(r2["status"], "partial", r2)
        self.assertEqual(r2["parse_failed"], 1, r2)
        self.assertEqual(p.top(GID), top0,
                         "增量段有解析失败时，最新已归档位置不能前移")
        self.assertLessEqual(p.cursor(GID), cursor0,
                             "深区断点可以推进（这段是干净的）")
        self.assertNotIn(3650, self.mids())
        self.assertTrue(p.pending(GID))

        # 修正数据 + 重启 → 续补必须把那条补回来
        p2 = make_pipeline(db, range(1000, 3696))
        self.assertEqual(p2.top(GID), top0)
        r3 = p2.catch_up(GID, max_pages=60)
        self.assertEqual(r3["status"], "ok", r3)
        self.assertEqual(self.mids(), set(range(1000, 3696)),
                         "80 条增量 + 110 条旧缺口一条不少")

    def test_large_increment_beyond_page_budget_resumes(self):
        """旧缺口 110 条 + 新增 2510 条：单轮 50 页放不下，重试必须接着翻而不是原地打转。"""
        db = _env.fresh_db()
        p = make_pipeline(db, range(1000, 3616), seed=range(1000, 1006))
        r1 = p.catch_up(GID, max_pages=50)          # 先补 2500，留下 110 条 + 断点
        self.assertEqual(r1["status"], "partial", r1)
        # 上游又来了 2510 条（超过单轮 50 页 = 2500 条）
        p.crawler.mids = sorted(p.crawler.mids + list(range(3616, 6126)))
        r2 = p.catch_up(GID, max_pages=50)
        self.assertEqual(r2["status"], "partial", r2)
        self.assertEqual(r2["new"], 2500, "第 2 轮先把增量抓满 50 页")
        self.assertIsNotNone(p.up_cursor(GID), "增量段的进度必须落盘，否则下一轮又从头翻")
        r3 = p.catch_up(GID, max_pages=50)
        self.assertEqual(r3["status"], "ok", r3)
        self.assertLessEqual(r3["pages"], 6, "第 3 轮应接着增量进度 + 补旧缺口，不能重翻 50 页")
        self.assertIsNone(p.up_cursor(GID))
        self.assertEqual(self.mids(), set(range(1000, 6126)))

    def test_live_write_failure_marks_retry_point(self):
        """实时推送写库失败：留下回补边界，手动同步要把它补回来。"""
        import weibo_im.db as wdb
        from weibo_im.db import DBWriteError

        db = _env.fresh_db()
        p = make_pipeline(db, range(1000, 1066), seed=range(1000, 1006))
        orig = wdb.save_message
        state = {"hit": False}

        def flaky(msg):
            if msg["mid"] == "1030" and not state["hit"]:
                state["hit"] = True
                raise DBWriteError("database is locked")
            return orig(msg)

        # 模拟「上一次同步已完成、没有遗留边界」的正常状态
        p.release_boundary(GID)
        self.assertIsNone(p.boundary(GID))
        batch = [raw(m) for m in range(1006, 1066)]
        wdb.save_message = flaky
        try:
            p.handle_raw(batch, default_gid=GID)     # 60 条实时推送，1 条失败
        finally:
            wdb.save_message = orig
        self.assertNotIn(1030, self.mids())
        self.assertTrue(p.pending(GID), "实时失败必须留下未完成标记")
        self.assertEqual(p.boundary(GID), 1029, "回补边界 = 失败消息前一条")
        r = p.catch_up(GID, max_pages=5)
        self.assertEqual(r["status"], "ok", r)
        self.assertEqual(r["new"], 1)
        self.assertEqual(self.mids(), set(range(1000, 1066)))
        self.assertFalse(p.pending(GID))

    def test_parse_failure_sample_survives_restart(self):
        """失败样本要落盘，重启后还能看到是哪条没归档。"""
        db = _env.fresh_db()
        p = make_pipeline(db, range(1000, 1011), seed=range(1000, 1006))
        p.bad_mids = {"1007"}
        r1 = p.catch_up(GID, max_pages=5)
        self.assertEqual(r1["status"], "partial", r1)
        p2 = make_pipeline(db, range(1000, 1011))     # 模拟重启
        self.assertTrue(p2.pending(GID))
        saved = p2._failures.get(GID) or []
        self.assertEqual([f["mid"] for f in saved], ["1007"],
                         "失败样本要能从库里读回来")
        r2 = p2.catch_up(GID, max_pages=5)            # 数据修好后重试
        self.assertEqual(r2["status"], "ok", r2)
        self.assertEqual(self.mids(), set(range(1000, 1011)))

    def test_no_gap_means_no_history_requests(self):
        """库里已是最新 → 一次页就停（不额外翻页）。"""
        db = _env.fresh_db()
        p = make_pipeline(db, range(1000, 1010), seed=range(1000, 1010))
        p.release_boundary(GID)
        r = p.catch_up(GID, max_pages=5)
        self.assertEqual(r["new"], 0)
        self.assertEqual(r["status"], "ok")
        self.assertEqual(p.crawler.calls, [None])   # 只请求了第一页


class SaveMessageSemanticsTest(unittest.TestCase):
    def test_duplicate_false_error_raises(self):
        """save_message：重复 → False；写库异常 → DBWriteError（不再混为一谈）。"""
        import weibo_im.db as wdb
        from weibo_im.db import DBWriteError

        _env.fresh_db()
        msg = {"mid": "1", "gid": GID, "created_at": 1700000000000, "text": "x"}
        self.assertTrue(wdb.save_message(msg))
        self.assertFalse(wdb.save_message(msg))       # 正常去重
        conn = wdb.get_conn()
        conn.execute("PRAGMA query_only=1")
        try:
            with self.assertRaises(DBWriteError):
                wdb.save_message({"mid": "2", "gid": GID, "created_at": 1700000000001})
        finally:
            conn.execute("PRAGMA query_only=0")
            conn.rollback()


class FetchRejectedTest(unittest.TestCase):
    """crawler.fetch_messages：result=false → FetchRejected；空页 → []。"""

    class _Resp:
        def __init__(self, data, status=200):
            self._data, self.status_code = data, status

        def raise_for_status(self):
            if self.status_code >= 400:
                raise RuntimeError("http %s" % self.status_code)

        def json(self):
            return self._data

    class _Session:
        def __init__(self, resp):
            self.resp = resp
            self.headers: dict = {}

        def request(self, *a, **kw):
            return self.resp

    def test_rejected(self):
        from weibo_im import crawler
        sess = self._Session(self._Resp({"result": False, "error_code": 10001}))
        with self.assertRaises(crawler.FetchRejected):
            crawler.fetch_messages(sess, GID)

    def test_empty_page(self):
        from weibo_im import crawler
        sess = self._Session(self._Resp({"result": True, "messages": []}))
        self.assertEqual(crawler.fetch_messages(sess, GID), [])

    def test_session_verifies_tls(self):
        from weibo_im import crawler
        self.assertTrue(crawler.make_session("SUB=x").verify)


class ParserErrorReportingTest(unittest.TestCase):
    """parse_messages 必须把「单条解析失败」交给调用方，而不是只写日志。"""

    def test_bad_sender_id_reported(self):
        from weibo_im.parser import parse_messages
        bad = {"id": "1", "type": 321, "content": "hi", "time": 1700000000,
               "from_user": {"id": "not-a-number", "screen_name": "x"}}
        ok = {"id": "2", "type": 321, "content": "ok", "time": 1700000001,
              "from_user": {"id": 7, "screen_name": "u"}}
        errs = []
        pms = parse_messages([bad, ok], default_gid=GID,
                             on_error=lambda mid, raw, e: errs.append((mid, str(e))))
        self.assertEqual([p["mid"] for p in pms], ["2"])
        self.assertEqual(len(errs), 1)
        self.assertEqual(errs[0][0], "1")
        self.assertIn("invalid literal", errs[0][1])

    def test_skip_types_are_not_errors(self):
        """主动跳过的消息（SKIP_TYPES）不算解析失败。"""
        from weibo_im import types as wt
        from weibo_im.parser import parse_messages
        skip_type = sorted(wt.SKIP_TYPES)[0]
        errs = []
        pms = parse_messages([{"id": "9", "type": skip_type, "time": 1700000000}],
                             default_gid=GID,
                             on_error=lambda *a: errs.append(a))
        self.assertEqual(pms, [])
        self.assertEqual(errs, [])


class BoundaryRepairTest(unittest.TestCase):
    """补抓边界修复（2026-11-19）：331 的时间戳 mid 不能当边界，脏状态要保守修复。

    事故现象：11-18 11:30 一条撤回通知（331）恰好是库里最新一条，`freeze_boundary`
    把它 10 位的「发送时刻」冻成边界；此后 `页内最旧 mid <= 边界` 永远不成立，
    pending 一直挂着，每次启动白翻 20 页历史（顺带清掉官方客户端未读）。
    """

    def mids(self) -> set:
        import weibo_im.db as wdb
        return {int(r[0]) for r in wdb.get_conn().execute(
            "SELECT mid FROM messages WHERE gid=?", (GID,)).fetchall()}

    def add331(self, ts) -> None:
        """插一条 331 撤回通知：推送没有 id，parser 用发送时刻（秒）当 mid。"""
        import weibo_im.db as wdb
        wdb.save_message({"mid": str(ts), "gid": GID, "created_at": int(ts) * 1000,
                          "text": "", "sender_id": 7, "sender_name": "u",
                          "msg_type": 331})

    def state(self) -> dict:
        import json
        import weibo_im.db as wdb
        raw = wdb.get_config("catchup_state:%d" % GID, "")
        return json.loads(raw) if raw else {}

    @staticmethod
    def push331(ts, gid=GID, ids=(1005,)) -> dict:
        return {"sub_type": 331, "type": "groupchat",
                "info": {"gid": gid, "ids": list(ids), "time": int(ts), "op_type": 0,
                         "from_uid": 7, "from_user": {"screen_name": "u"}}}

    def use_331_parser(self, p) -> None:
        """把 Pipeline 的解析器换成「CometD 331 → mid=time」的最小实现。"""
        def parse331(raws, default_gid=None, on_error=None):
            out = []
            for r in raws:
                info = r.get("info") or {}
                out.append({"mid": str(info.get("time")),
                            "gid": int(info.get("gid") or default_gid or GID),
                            "created_at": int(info["time"]) * 1000, "msg_type": 331,
                            "sender_id": 7, "sender_name": "u", "text": "",
                            "media_type": 0, "fid": "", "media_orig_url": ""})
            return out
        p.parse_messages = parse331

    # ── 边界来源 ─────────────────────────────────────────────
    def test_boundary_never_uses_time_mid(self):
        """最新一条是 331（时间戳 mid）时，边界必须取它之前的最新普通消息。"""
        db = _env.fresh_db()
        p = make_pipeline(db, range(1000, 1010), seed=range(1000, 1006))
        p.release_boundary(GID)                     # 模拟「上次同步已成功」
        self.add331(1700001200)                     # 撤回通知成了最新一条
        p2 = make_pipeline(db, range(1000, 1010))   # 重启冻结边界
        self.assertEqual(p2.boundary(GID), 1005,
                         "边界不能取 331 的时间戳 mid（旧实现会取到 1700001200）")

    def test_empty_boundary_stays_zero_after_live_push(self):
        """空库的 0 边界是合法哨兵，不能被实时推送抬高。"""
        db = _env.fresh_db()
        p = make_pipeline(db, range(1000, 1005))
        self.assertEqual(p.boundary(GID), 0)
        p.handle_raw([raw(1004)])
        p.freeze_boundary(GID, why="ws-disconnect", pending=True)
        self.assertEqual(p.boundary(GID), 0)

    def test_unknown_boundary_falls_back_to_zero_not_latest(self):
        """查不到的边界无法证明类型 → 用 0 从历史重扫，不能当「最新」掩盖缺口。"""
        import json
        import weibo_im.db as wdb

        db = _env.fresh_db()
        make_pipeline(db, range(1000, 1100), seed=range(1000, 1100)).release_boundary(GID)
        wdb.set_config("catchup_state:%d" % GID, json.dumps({
            "boundary": 5366999999999999, "cursor": None, "top": None, "up": None,
            "pending": True, "failures": []}))
        p2 = make_pipeline(db, range(1000, 1100))
        self.assertEqual(p2.boundary(GID), 0, "无法确认的边界必须 0 重扫，不能取最新")

    # ── 脏状态修复 ───────────────────────────────────────────
    def test_polluted_state_resets_boundary_to_zero(self):
        """脏边界 → 没有可验证证据就回退 0；断点被清；pending/失败样本保留。"""
        import json
        import weibo_im.db as wdb

        db = _env.fresh_db()
        make_pipeline(db, range(1000, 1300), seed=range(1000, 1010)).release_boundary(GID)
        self.add331(1700001200)
        wdb.set_config("catchup_state:%d" % GID, json.dumps({
            "boundary": 1700001200, "cursor": 1002, "top": 1299, "up": None,
            "pending": True, "failures": [{"mid": "x", "why": "write failed"}]}))

        p2 = make_pipeline(db, range(1000, 1300))
        self.assertEqual(p2.boundary(GID), 0,
                         "331 的时间戳只能说明撤回时刻，不能反推边界——必须回退 0")
        self.assertIsNone(p2.cursor(GID), "cursor <= boundary 的旧断点要清掉")
        self.assertTrue(p2.pending(GID), "pending 要保留（缺口还没补完）")
        self.assertEqual(len(p2._failures.get(GID) or []), 1, "失败样本要保留")
        st = self.state()
        self.assertEqual(st.get("boundary"), 0, "修复结果要落盘")
        self.assertIsNone(st.get("cursor"))

    def test_boundary_evidence_restores_verified_progress(self):
        """只有显式记录、比脏边界更旧且可当游标的 boundary_evidence 才允许恢复。"""
        import json
        import weibo_im.db as wdb

        db = _env.fresh_db()
        make_pipeline(db, range(1000, 1300), seed=range(1000, 1010)).release_boundary(GID)
        self.add331(1700001200)
        wdb.set_config("catchup_state:%d" % GID, json.dumps({
            "boundary": 1700001200, "cursor": None, "top": None, "up": None,
            "pending": True, "failures": [], "boundary_evidence": 1009}))
        p2 = make_pipeline(db, range(1000, 1300))
        self.assertEqual(p2.boundary(GID), 1009, "有可验证的原归档进度时按它恢复")

    def test_repaired_state_fills_multi_page_gap_with_live_messages(self):
        """脏状态 + 断线后实时先到 + 缺口超过一页：修复后必须全部补齐。"""
        import json
        import weibo_im.db as wdb

        db = _env.fresh_db()
        p = make_pipeline(db, range(1000, 1300), seed=range(1000, 1010))
        p.release_boundary(GID)
        p.handle_raw([raw(m) for m in range(1290, 1300)])   # 重连后推送先入库
        self.add331(1700001200)
        wdb.set_config("catchup_state:%d" % GID, json.dumps({
            "boundary": 1700001200, "cursor": 1001, "top": 1299, "up": None,
            "pending": True, "failures": []}))

        p2 = make_pipeline(db, range(1000, 1300))
        self.assertEqual(p2.boundary(GID), 0)
        self.assertNotEqual(p2.boundary(GID), 1299,
                            "不能用「当前最新」当边界——那会把 1010..1289 整段盖住")
        r1 = p2.catch_up(GID, max_pages=2)          # 一轮补不完
        self.assertEqual(r1["status"], "partial", r1)
        self.assertFalse(set(range(1000, 1300)).issubset(self.mids()),
                         "第一轮不能已经补齐（分页上限必须生效）")

        p3 = make_pipeline(db, range(1000, 1300))    # 重启继续补
        r2 = p3.catch_up(GID, max_pages=20)
        self.assertEqual(r2["status"], "ok", r2)
        self.assertTrue(set(range(1000, 1300)).issubset(self.mids()),
                        "1010..1289 的缺口必须全部补上，不只是 status=ok")
        self.assertEqual(wdb.get_config("catchup_state:%d" % GID, ""), "")

    def test_polluted_boundary_does_not_skip_unfinished_gap(self):
        """验收反例：旧缺口没补完 → 新实时消息入库 → 331 污染边界 → 重启恢复。

        按「撤回时间之前最新普通消息」反推，会得到 1395（实时先到的那批），
        补两页就 ok、清 pending，1011..1394 全丢；正确做法是回退 0 分页重扫。
        """
        import json
        import weibo_im.db as wdb

        db = _env.fresh_db()
        p = make_pipeline(db, range(1000, 1401), seed=range(1000, 1011))  # 归档到 1010
        p.release_boundary(GID)
        # 断线后实时推进来 1390..1400（缺口 1011..1389 仍在）
        p.handle_raw([raw(m) for m in range(1390, 1401)])
        self.add331(1700001395)     # 撤回通知晚于这些实时消息
        wdb.set_config("catchup_state:%d" % GID, json.dumps({
            "boundary": 1700001395, "cursor": None, "top": None, "up": None,
            "pending": True, "failures": []}))

        p2 = make_pipeline(db, range(1000, 1401))
        self.assertEqual(p2.boundary(GID), 0, "没有可验证证据时必须回退 0，不能抬到 1395")
        r1 = p2.catch_up(GID, max_pages=2)          # 分页上限
        self.assertEqual(r1["status"], "partial", r1)
        p3 = make_pipeline(db, range(1000, 1401))    # 再次重启续补
        r2 = p3.catch_up(GID, max_pages=2)
        self.assertEqual(r2["status"], "partial", r2)
        p4 = make_pipeline(db, range(1000, 1401))
        r3 = p4.catch_up(GID, max_pages=20)
        self.assertEqual(r3["status"], "ok", r3)
        self.assertTrue(set(range(1000, 1401)).issubset(self.mids()),
                        "1011..1394 必须全部补齐（不能只补两页就报成功）")
        self.assertEqual(wdb.get_config("catchup_state:%d" % GID, ""), "")

    # ── 331 写库失败 ─────────────────────────────────────────
    def test_retry_queue_is_not_truncated(self):
        """21+ 条撤回事件写库失败：队列不能截断，重启后全部补回，成功后清空。"""
        import json
        import weibo_im.db as wdb
        from weibo_im.db import DBWriteError

        db = _env.fresh_db()
        p = make_pipeline(db, range(1000, 1010), seed=range(1000, 1010))
        p.release_boundary(GID)
        self.use_331_parser(p)
        times = [1700002000 + i for i in range(25)]
        orig = wdb.save_message

        def flaky(msg):
            if str(msg.get("mid")) in {str(t) for t in times}:
                raise DBWriteError("database is locked")
            return orig(msg)

        wdb.save_message = flaky
        try:
            p.handle_raw([self.push331(t) for t in times], default_gid=GID)
        finally:
            wdb.save_message = orig

        q = json.loads(wdb.get_config("catchup_retry:%d" % GID, "[]") or "[]")
        self.assertEqual(len(q), 25, "队列不能静默截断（旧实现只留 20 条）")
        self.assertEqual({str(x["mid"]) for x in q}, {str(t) for t in times})
        self.assertEqual(len(p._retry.get(GID) or []), 25, "内存队列同样不能截断")

        p2 = make_pipeline(db, range(1000, 1010))      # 重启 → 启动时逐条重试
        self.assertTrue({t for t in times}.issubset(self.mids()),
                        "25 条必须全部补回，最后一条不能丢")
        self.assertEqual(wdb.get_config("catchup_retry:%d" % GID, ""), "",
                         "全部成功后队列要清空")

    def test_retry_keeps_event_queued_during_retry(self):
        """重试 A 期间新失败事件 B 入队：A 成功后 B 仍须在内存与持久化队列里。"""
        import json
        import weibo_im.db as wdb
        from weibo_im.db import DBWriteError

        db = _env.fresh_db()
        p = make_pipeline(db, range(1000, 1010), seed=range(1000, 1010))
        p.release_boundary(GID)
        self.use_331_parser(p)
        ts_a, ts_b = 1700002100, 1700002200
        orig = wdb.save_message
        flag = {"interleaved": False}

        def fail_a(msg):
            if str(msg.get("mid")) == str(ts_a):
                raise DBWriteError("database is locked")
            return orig(msg)

        wdb.save_message = fail_a
        try:
            p.handle_raw([self.push331(ts_a)], default_gid=GID)
        finally:
            wdb.save_message = orig
        self.assertIn(str(ts_a), wdb.get_config("catchup_retry:%d" % GID, ""))

        def flaky(msg):
            mid = str(msg.get("mid"))
            if mid == str(ts_a) and not flag["interleaved"]:
                flag["interleaved"] = True
                # 重试 A 的过程中：B 也写库失败并入队
                p.handle_raw([self.push331(ts_b)], default_gid=GID)
            if mid == str(ts_b):
                raise DBWriteError("database is locked")
            return orig(msg)

        wdb.save_message = flaky
        try:
            p._retry_queued(GID)              # A 成功；期间 B 入队
        finally:
            wdb.save_message = orig

        self.assertIn(ts_a, self.mids())
        self.assertNotIn(ts_b, self.mids())
        self.assertEqual([str(x.get("mid")) for x in (p._retry.get(GID) or [])],
                         [str(ts_b)], "并发入队的 B 不能被重试前的旧快照覆盖")
        q = json.loads(wdb.get_config("catchup_retry:%d" % GID, "[]") or "[]")
        self.assertEqual({str(x["mid"]) for x in q}, {str(ts_b)},
                         "持久化队列也要保留 B")

        p2 = make_pipeline(db, range(1000, 1010))     # 重启补回 B
        self.assertIn(ts_b, self.mids())
        self.assertEqual(wdb.get_config("catchup_retry:%d" % GID, ""), "")

    def test_retry_commit_paused_before_save_cannot_clobber_newer_queue(self):
        """确定性交错：A 的重试提交「已算出快照、还没落盘」时暂停，B 入队并落盘。

        旧实现快照在锁内、`_save_retry()` 在锁外：A 恢复后会用空队列把 B 覆盖掉
        （内存里还留着 B，重启后永久丢失）。修法是读取/入队/出队/落盘共用一把锁，
        所以暂停期间 B 必须被挡在锁外，恢复后 B 仍在持久化队列里，重启能补回。
        """
        import json
        import threading
        import weibo_im.db as wdb
        from weibo_im.db import DBWriteError

        db = _env.fresh_db()
        p = make_pipeline(db, range(1000, 1010), seed=range(1000, 1010))
        p.release_boundary(GID)
        self.use_331_parser(p)
        ts_a, ts_b = 1700002300, 1700002400
        orig = wdb.save_message
        fail = {"a": True, "b": True}

        def flaky(msg):
            mid = str(msg.get("mid"))
            if mid == str(ts_a) and fail["a"]:
                raise DBWriteError("database is locked")
            if mid == str(ts_b) and fail["b"]:
                raise DBWriteError("database is locked")
            return orig(msg)

        wdb.save_message = flaky
        try:
            p.handle_raw([self.push331(ts_a)], default_gid=GID)     # A 写库失败 → 入队
            self.assertIn(str(ts_a), wdb.get_config("catchup_retry:%d" % GID, ""))

            save_started = threading.Event()
            release_save = threading.Event()
            paused = {"done": False}
            orig_save = p._save_retry

            def slow_save(gid, queue):
                # 只在 A 这次提交上暂停：此刻快照已经算好，正处在「落盘之前」
                if not paused["done"]:
                    paused["done"] = True
                    save_started.set()
                    release_save.wait(5)
                return orig_save(gid, queue)

            p._save_retry = slow_save
            errors: list = []

            def run_a():
                try:
                    fail["a"] = False          # 这次重试 A 能写成功
                    p._retry_queued(GID)
                except Exception as e:          # pragma: no cover - 失败要显形
                    errors.append(e)

            ta = threading.Thread(target=run_a, name="retry-A")
            ta.start()
            self.assertTrue(save_started.wait(5), "A 没走到提交点")

            def run_b():
                try:
                    p.handle_raw([self.push331(ts_b)], default_gid=GID)   # B 写库失败 → 入队
                except Exception as e:          # pragma: no cover
                    errors.append(e)

            tb = threading.Thread(target=run_b, name="enqueue-B")
            tb.start()
            tb.join(0.4)                       # 新实现里 B 会卡在队列锁上；旧实现会先落盘
            release_save.set()
            ta.join(10)
            tb.join(10)
            p._save_retry = orig_save
        finally:
            wdb.save_message = orig
        self.assertFalse(ta.is_alive() or tb.is_alive(), "线程没退出（可能死锁）")
        self.assertFalse(errors, errors)

        q_raw = wdb.get_config("catchup_retry:%d" % GID, "")
        q = json.loads(q_raw or "[]")
        self.assertEqual({str(x["mid"]) for x in q}, {str(ts_b)},
                         "A 的旧快照把并发入队的 B 覆盖掉了（重启后会永久丢失）")
        self.assertEqual([str(x.get("mid")) for x in (p._retry.get(GID) or [])],
                         [str(ts_b)], "内存队列也要保留 B")

        p2 = make_pipeline(db, range(1000, 1010))     # 重启：B 必须从盘上补回
        self.assertIn(ts_b, self.mids(), "重启后 B 没有被补回")
        self.assertEqual(wdb.get_config("catchup_retry:%d" % GID, ""), "")

    def test_freeze_clears_stale_progress_in_memory(self):
        """同一实例里脏边界 + 旧断点：重新冻结后 cursor/top/up 内存与持久化都要清。"""
        import json
        import weibo_im.db as wdb

        db = _env.fresh_db()
        p = make_pipeline(db, range(1000, 1300), seed=range(1000, 1010))
        self.add331(1700001200)
        # 直接构造内存脏状态（模拟旧版本写进来、只修了持久化的情形）
        p._frozen[GID] = 1700001200
        p._cursor[GID] = 1002
        p._top[GID] = 1299
        p._up[GID] = 1001
        p._pending[GID] = True

        p.freeze_boundary(GID, why="test")
        self.assertEqual(p.boundary(GID), 0)
        self.assertIsNone(p.cursor(GID), "内存里的旧断点必须显式清掉")
        self.assertIsNone(p.top(GID), "内存里的旧 top 必须显式清掉")
        self.assertIsNone(p.up_cursor(GID), "内存里的旧 up 必须显式清掉")
        self.assertTrue(p.pending(GID), "pending 要保留")
        st = json.loads(wdb.get_config("catchup_state:%d" % GID, "{}") or "{}")
        self.assertEqual(st.get("boundary"), 0)
        self.assertIsNone(st.get("cursor"))
        self.assertIsNone(st.get("top"))
        self.assertIsNone(st.get("up"))

    def test_time_mid_write_failure_not_a_boundary_and_retried(self):
        """331 写库失败：不能拿「时间戳-1」冻边界；原样进重试队列，重启后补回。"""
        import weibo_im.db as wdb
        from weibo_im.db import DBWriteError

        db = _env.fresh_db()
        p = make_pipeline(db, range(1000, 1010), seed=range(1000, 1010))
        p.release_boundary(GID)

        def parse331(raws, default_gid=None, on_error=None):
            out = []
            for r in raws:
                info = r.get("info") or {}
                out.append({"mid": str(info.get("time")),
                            "gid": int(info.get("gid") or default_gid),
                            "created_at": int(info["time"]) * 1000, "msg_type": 331,
                            "sender_id": 7, "sender_name": "u", "text": "",
                            "media_type": 0, "fid": "", "media_orig_url": ""})
            return out

        p.parse_messages = parse331
        ts = 1700001200
        push = {"sub_type": 331, "type": "groupchat",
                "info": {"gid": GID, "ids": [1005], "time": ts, "op_type": 0,
                         "from_uid": 7, "from_user": {"screen_name": "u"}}}
        orig = wdb.save_message

        def flaky(msg):
            if str(msg.get("mid")) == str(ts):
                raise DBWriteError("database is locked")
            return orig(msg)

        wdb.save_message = flaky
        try:
            p.handle_raw([push], default_gid=GID)
        finally:
            wdb.save_message = orig

        self.assertIsNone(p.boundary(GID), "331 写库失败不能把边界冻成时间戳")
        self.assertFalse(p.pending(GID), "331 失败不该触发历史补抓")
        self.assertIn(str(ts), wdb.get_config("catchup_retry:%d" % GID, ""),
                      "失败事件要保留在单独的重试队列里")
        self.assertNotIn(ts, self.mids())

        p2 = make_pipeline(db, range(1000, 1010))    # 重启：启动时重试队列回补
        self.assertIn(ts, self.mids(), "331 事件要能重试回来")


if __name__ == "__main__":
    unittest.main()
