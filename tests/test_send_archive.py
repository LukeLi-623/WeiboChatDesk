# -*- coding: utf-8 -*-
"""发送成功后的本地归档回归（不触网、只用临时库）。

场景：上游发送成功，但第一次写库失败。此时不能把发送报成失败；必须留下可重新补到的
边界，较新的消息先入库、重启/补抓之后仍能补齐这一条。重复回推不能重复广播。
"""
from __future__ import annotations

import asyncio
import json
import unittest
from unittest import mock

from . import _env
import weibo_im.db as wdb

GID = _env.DEFAULT_GID


def _raw(mid: int) -> dict:
    return {"id": str(mid), "gid": GID, "type": 321, "time": 1700000000 + int(mid),
            "content": "m%s" % mid, "media_type": 0,
            "from_user": {"id": 7, "screen_name": "u"}}


class _Req:
    def __init__(self, body):
        self.headers = {}
        self._body = body

    async def json(self):
        return self._body


def _body(resp):
    return json.loads(bytes(resp.body).decode("utf-8"))


class SendArchiveTest(unittest.TestCase):
    def setUp(self):
        self.db = _env.fresh_db()
        import backend.main as m
        from tests.test_catchup import make_pipeline
        self.m = m
        self.make_pipeline = make_pipeline
        self.p = make_pipeline(self.db, range(1000, 1021), seed=range(1000, 1006))
        m.PIPELINE = self.p
        self._old_gids = list(m.CFG["watched_gids"])
        m.CFG["watched_gids"] = [GID]

    def tearDown(self):
        self.m.PIPELINE = None
        self.m.CFG["watched_gids"] = self._old_gids

    def _mids(self) -> set:
        return {int(r[0]) for r in wdb.get_conn().execute(
            "SELECT mid FROM messages WHERE gid=?", (GID,)).fetchall()}

    def _send_api(self, mid: int):
        with mock.patch.object(self.m.send, "send_group_text",
                               return_value=_raw(mid)):
            return asyncio.run(self.m.api_send_text(
                _Req({"gid": GID, "text": "hi"})))

    def test_write_failure_keeps_send_ok_and_recovers_after_restart(self):
        orig = wdb.save_message

        def flaky(msg):
            if msg["mid"] == "1008":
                raise wdb.DBWriteError("simulated")
            return orig(msg)

        wdb.save_message = flaky
        try:
            resp = self._send_api(1008)
        finally:
            wdb.save_message = orig

        d = _body(resp)
        self.assertEqual(resp.status_code, 200)
        self.assertTrue(d["ok"], "上游发送成功，不能报成可重发的发送失败")
        self.assertIsNone(d["item"])
        self.assertFalse(d["archived"])
        self.assertTrue(d["archive_pending"])
        self.assertEqual(d["mid"], "1008")
        self.assertNotIn("1008", self._mids())
        # 已有正常边界 1005 不能被失败消息抬高；pending 让下次启动/同步必补
        self.assertEqual(self.p.boundary(GID), 1005, "已有归档边界要保持较低值")
        self.assertTrue(self.p.pending(GID))

        # 之后较新的消息先入库，模拟实时推送先到
        self.p.handle_raw([_raw(1010)])
        self.assertIn(1010, self._mids())

        # 重启（新 Pipeline 从库里的状态恢复）→ 补抓把发送那条补齐
        p2 = self.make_pipeline(self.db, range(1000, 1021))
        self.assertTrue(p2.pending(GID), "重启后仍要知道本地归档没完成")
        self.m.PIPELINE = p2
        res = p2.catch_up(GID, max_pages=10)
        self.assertEqual(res["status"], "ok", res)
        self.assertIn(1008, self._mids(), "补抓必须找回发送成功但没入库的那条")
        self.assertFalse(p2.pending(GID))

    def test_existing_record_is_deduplicated_and_broadcast_once(self):
        events = []
        self.p.on_new = lambda msgs: events.append([m["mid"] for m in msgs])

        rep1 = self.p.archive_sent(_raw(1008), GID, "1008")
        self.assertTrue(rep1["archived"])
        self.assertTrue(rep1["inserted"])
        self.assertEqual(events, [["1008"]], "首次入库只广播一次")

        # 实时通道随后又推同一条：INSERT OR IGNORE 去重，不再广播
        rep2 = self.p.archive_sent(_raw(1008), GID, "1008")
        self.assertTrue(rep2["archived"])
        self.assertFalse(rep2["inserted"])
        self.p.handle_raw([_raw(1008)])
        self.assertEqual(events, [["1008"]], "重复回推不能双重广播")
        self.assertEqual(sum(1 for r in wdb.get_conn().execute(
            "SELECT mid FROM messages WHERE gid=? AND mid=?", (GID, "1008")).fetchall()), 1)

    def test_mid_only_send_response_is_archived_and_broadcast_once(self):
        """发送响应只有 mid、没有 id（其余字段正常）：仍需经真实解析器归档并广播一次。"""
        events = []
        self.p.on_new = lambda msgs: events.append([m["mid"] for m in msgs])
        raw = _raw(1008)
        raw.pop("id")
        raw["mid"] = "1008"

        rep = self.p.archive_sent(raw, GID, "1008")
        self.assertTrue(rep["archived"], rep)
        self.assertTrue(rep["inserted"], rep)
        self.assertEqual(rep["mid"], "1008")
        self.assertIn(1008, self._mids())
        row = wdb.get_conn().execute(
            "SELECT text FROM messages WHERE gid=? AND mid=?",
            (GID, "1008")).fetchone()
        self.assertEqual(row[0], "m1008", "归档内容要来自真实解析器，不是占位记录")
        self.assertEqual(events, [["1008"]], "首次入库只广播一次")
        self.assertEqual(raw.get("mid"), "1008")
        self.assertNotIn("id", raw, "归一化不能改动调用方的响应对象")

    def test_parse_failure_retries_from_valid_message_id(self):
        self.p.bad_mids.add("1008")          # 模拟解析器暂时解析不了这条
        rep = self.p.archive_sent(_raw(1008), GID, "1008")
        self.assertFalse(rep["archived"])
        self.assertIn("1008", rep["error"] or "")
        self.assertTrue(self.p.pending(GID))
        self.assertEqual(self.p.boundary(GID), 1005, "已有边界不能被解析失败抬高")

        self.p.bad_mids.clear()              # 解析器修好/数据恢复
        res = self.p.catch_up(GID, max_pages=10)
        self.assertEqual(res["status"], "ok", res)
        self.assertIn(1008, self._mids(), "解析失败的消息要能按原 mid 重抓回来")


if __name__ == "__main__":
    unittest.main()
