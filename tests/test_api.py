# -*- coding: utf-8 -*-
"""接口层回归：/api/newer 的复合游标、/api/sync 的三态结果（问题 2、6）。

不启服务、不联网：直接调 handler（Starlette 的 run_in_threadpool 在
asyncio.run 里可用），请求对象用最小桩。
"""
from __future__ import annotations

import asyncio
import json
import unittest
from unittest import mock

from . import _env
import weibo_im.db as wdb

GID = _env.DEFAULT_GID
TS0 = 1700000000000


class _Params(dict):
    def get(self, k, default=None):
        return dict.get(self, k, default)


class _Req:
    def __init__(self, params=None, body=None):
        self.query_params = _Params(params or {})
        self._body = body if body is not None else {}

    async def json(self):
        return self._body


def body_of(resp):
    return json.loads(bytes(resp.body).decode("utf-8"))


def insert(mid, ts, gid=GID, sender=1):
    wdb.get_conn().execute(
        "INSERT OR IGNORE INTO messages(mid,gid,msg_type,sender_id,sender_name,text,created_at,saved_at)"
        " VALUES(?,?,321,?,?,?,?,?)", (mid, gid, sender, "u", "t" + mid, ts, ts))


class NewerApiTest(unittest.TestCase):
    def setUp(self):
        _env.fresh_db()
        for i in range(60):
            insert("same%02d" % i, TS0)
        for i in range(60, 70):
            insert("later%02d" % i, TS0 + 1)
        wdb.get_conn().commit()

    def test_after_id_pages_through_same_ms(self):
        from backend import main as m
        r1 = asyncio.run(m.api_newer(_Req({"gid": GID, "after_ts": 0, "limit": 60})))
        page1 = body_of(r1)["items"]
        self.assertEqual(len(page1), 60)
        last = page1[-1]
        r2 = asyncio.run(m.api_newer(_Req({
            "gid": GID, "after_ts": last["ts"], "after_id": last["id"], "limit": 60})))
        page2 = body_of(r2)["items"]
        self.assertEqual(len(page2), 10)
        self.assertFalse({x["mid"] for x in page1} & {x["mid"] for x in page2})


class SyncStatusTest(unittest.TestCase):
    def setUp(self):
        _env.fresh_db()
        import backend.main as m
        self.m = m
        self._old = m.PIPELINE
        m.CFG["watched_gids"] = [GID]

    def tearDown(self):
        self.m.PIPELINE = self._old

    def run_sync(self, result):
        class FakePipeline:
            def catch_up(self, gid, pages=50):
                return dict(result, gid=gid)
        self.m.PIPELINE = FakePipeline()
        resp = asyncio.run(self.m.api_sync(_Req({}, {})))
        return body_of(resp)

    def test_ok(self):
        d = self.run_sync({"new": 0, "status": "ok", "partial": False, "error": None})
        self.assertTrue(d["ok"])
        self.assertFalse(d["failed"])
        self.assertEqual(d["results"][0]["status"], "ok")

    def test_partial(self):
        d = self.run_sync({"new": 40, "status": "partial", "partial": True,
                           "error": "达到页数上限（50 页）"})
        self.assertFalse(d["ok"])
        self.assertTrue(d["partial"])
        self.assertFalse(d["failed"])
        self.assertEqual(d["results"][0]["new"], 40)

    def test_error(self):
        d = self.run_sync({"new": 0, "status": "error", "partial": False,
                           "error": "上游拒绝：result=false"})
        self.assertTrue(d["failed"])
        self.assertFalse(d["ok"])
        self.assertIn("上游拒绝", d["results"][0]["error"])


class SyncCookieExpiredTest(unittest.TestCase):
    def test_cookie_expired_is_error_status(self):
        import backend.main as m
        from backend.pipeline import CookieExpiredError

        class FakePipeline:
            def catch_up(self, gid, pages=50):
                raise CookieExpiredError("Cookie 已过期")

        old = m.PIPELINE
        m.PIPELINE = FakePipeline()
        try:
            d = body_of(asyncio.run(m.api_sync(_Req({}, {}))))
        finally:
            m.PIPELINE = old
        self.assertTrue(d["failed"])
        self.assertEqual(d["results"][0]["status"], "error")


class StartupDecisionTest(unittest.TestCase):
    """空库首次启动不能被「刚收到一条实时推送」骗过（否则只补最后一页）。"""

    def setUp(self):
        _env.fresh_db()
        import backend.main as m
        self.m = m
        self._old = m.PIPELINE

    def tearDown(self):
        self.m.PIPELINE = self._old

    def _pipeline(self, seed=(), mids=range(1000, 1206)):
        from tests.test_catchup import make_pipeline
        self.m.PIPELINE = make_pipeline(_env.fresh_db(), mids, seed=seed)
        return self.m.PIPELINE

    def test_empty_db_must_catch_up_even_if_data_looks_fresh(self):
        p = self._pipeline()
        self.assertEqual(p.boundary(GID), 0)
        now = 1_700_000_000_000
        go, why = self.m._startup_decision(
            GID, "on_anomaly", now, 0, now - 1000, 30_000)   # 库里 1 秒前刚有消息
        self.assertTrue(go, why)
        self.assertIn("首次补抓", why)

    def test_empty_db_with_live_push_still_catches_up(self):
        p = self._pipeline()
        from tests.test_catchup import raw
        p.handle_raw([raw(1205)])            # 实时推送先到
        now = 1_700_000_000_000
        go, why = self.m._startup_decision(GID, "on_anomaly", now, 0, now, 30_000)
        self.assertTrue(go, why)
        self.assertEqual(p.boundary(GID), 0, "边界不能被那条推送抬高")

    def test_quick_restart_with_existing_data_may_skip(self):
        p = self._pipeline(seed=range(1000, 1010))
        now = 1_700_000_000_000
        go, why = self.m._startup_decision(GID, "on_anomaly", now, now - 5000, 0, 30_000)
        self.assertFalse(go, why)

    def test_pending_cursor_forces_catch_up(self):
        p = self._pipeline(seed=range(1000, 1010))
        p._set_progress(GID, cursor=1005, top=1009)
        now = 1_700_000_000_000
        go, why = self.m._startup_decision(GID, "on_anomaly", now, now - 5000, 0, 30_000)
        self.assertTrue(go, why)
        self.assertIn("断点", why)


class StartupEntryTest(unittest.TestCase):
    """走真正的启动入口（_startup_catchup），验证不会因「数据新鲜」跳过空库补抓。"""

    def setUp(self):
        _env.fresh_db()
        import backend.main as m
        self.m = m
        self._old = m.PIPELINE
        self._old_gids = list(m.CFG["watched_gids"])

    def tearDown(self):
        self.m.PIPELINE = self._old
        self.m.CFG["watched_gids"] = self._old_gids

    def test_empty_db_with_live_push_fills_whole_history(self):
        from tests.test_catchup import make_pipeline, raw

        p = make_pipeline(_env.fresh_db(), range(1000, 1206))
        p.handle_raw([raw(1205)])              # 实时推送先入库
        self.m.PIPELINE = p
        self.m.CFG["watched_gids"] = [GID]
        calls = []
        orig = p.catch_up
        p.catch_up = lambda gid, pages=20: (calls.append((gid, pages)), orig(gid, pages))[1]

        async def _nosleep(_s):
            return None

        with mock.patch.object(self.m, "_last_coverage_ms", return_value=0),                 mock.patch.object(self.m.asyncio, "sleep", _nosleep):
            asyncio.run(self.m._startup_catchup())

        self.assertEqual(len(calls), 1, "空库必须执行启动补抓")
        mids = {int(r[0]) for r in wdb.get_conn().execute(
            "SELECT mid FROM messages WHERE gid=?", (GID,)).fetchall()}
        self.assertEqual(mids, set(range(1000, 1206)))


class SyncEntryResumeTest(unittest.TestCase):
    """走真正的「立即同步」入口：大缺口要点两次，第二次接着补完。"""

    def setUp(self):
        _env.fresh_db()
        import backend.main as m
        self.m = m
        self._old = m.PIPELINE
        self._old_gids = list(m.CFG["watched_gids"])
        self.m.CFG["watched_gids"] = [GID]

    def tearDown(self):
        self.m.PIPELINE = self._old
        self.m.CFG["watched_gids"] = self._old_gids

    def test_two_sync_clicks_fill_large_gap(self):
        from tests.test_catchup import make_pipeline

        p = make_pipeline(_env.fresh_db(), range(1000, 3616), seed=range(1000, 1006))
        self.m.PIPELINE = p
        d1 = body_of(asyncio.run(self.m.api_sync(_Req({}, {}))))
        self.assertEqual(d1["results"][0]["status"], "partial", d1)
        self.assertEqual(d1["results"][0]["new"], 2500)
        d2 = body_of(asyncio.run(self.m.api_sync(_Req({}, {}))))
        self.assertEqual(d2["results"][0]["status"], "ok", d2)
        self.assertEqual(d2["results"][0]["new"], 110)
        mids = {int(r[0]) for r in wdb.get_conn().execute(
            "SELECT mid FROM messages WHERE gid=?", (GID,)).fetchall()}
        self.assertEqual(mids, set(range(1000, 3616)))


class StartupAfterFirstPageFailureTest(unittest.TestCase):
    """第一页写库失败（还没生成断点）→ 快速重启 → 手动同步，必须补齐。"""

    def setUp(self):
        _env.fresh_db()
        import backend.main as m
        self.m = m
        self._old = m.PIPELINE
        self._old_gids = list(m.CFG["watched_gids"])
        self.m.CFG["watched_gids"] = [GID]

    def tearDown(self):
        self.m.PIPELINE = self._old
        self.m.CFG["watched_gids"] = self._old_gids

    def test_first_page_write_failure_survives_quick_restart(self):
        from tests.test_catchup import make_pipeline

        db = _env.fresh_db()
        p = make_pipeline(db, range(1000, 1206), seed=range(1000, 1006))   # 200 条待补
        orig = wdb.save_message

        def flaky(msg):
            if msg["mid"] == "1205":          # 第一页里的一条
                raise wdb.DBWriteError("simulated")
            return orig(msg)

        wdb.save_message = flaky
        try:
            r1 = p.catch_up(GID, max_pages=20)
        finally:
            wdb.save_message = orig
        self.assertEqual(r1["status"], "partial", r1)
        self.assertIsNone(p.cursor(GID), "第一页就失败 → 还没有翻页断点")
        self.assertTrue(p.pending(GID), "必须留下「已开始但未完成」的标记")
        self.assertEqual(p.boundary(GID), 1005)

        # 快速重启：新 Pipeline 从库里恢复状态
        p2 = make_pipeline(db, range(1000, 1206))
        self.assertTrue(p2.pending(GID), "重启后也要知道上次没补完")
        self.m.PIPELINE = p2
        now = 1_700_000_000_000
        go, why = self.m._startup_decision(
            GID, "on_anomaly", now, now - 5_000, 0, 30_000)   # 心跳很新鲜
        self.assertTrue(go, why)          # 仍然必须补
        self.assertIn("未完成", why)

        # 手动同步（真实入口）→ 补齐全部
        d = body_of(asyncio.run(self.m.api_sync(_Req({}, {}))))
        self.assertEqual(d["results"][0]["status"], "ok", d)
        mids = {int(r[0]) for r in wdb.get_conn().execute(
            "SELECT mid FROM messages WHERE gid=?", (GID,)).fetchall()}
        self.assertEqual(mids, set(range(1000, 1206)))
        self.assertFalse(p2.pending(GID), "补完后要清掉 pending")


if __name__ == "__main__":
    unittest.main()
