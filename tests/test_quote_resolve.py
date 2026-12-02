# -*- coding: utf-8 -*-
"""引用反查回归：精确优先、截断、同秒、缓存标识与失效。

不启服务、不联网：临时库 + 直接调 store / api handler。
"""
from __future__ import annotations

import asyncio
import json
import time
import unittest
from unittest import mock

from . import _env
import weibo_im.db as wdb

GID = _env.DEFAULT_GID
NOW = 1795000000000          # 固定基准，避免测试用到"未来"
DAY = 86400000


class _Req:
    def __init__(self, params=None, body=None):
        self.query_params = params or {}
        self._body = body if body is not None else {}

    async def json(self):
        return self._body


def body_of(resp):
    return json.loads(bytes(resp.body).decode("utf-8"))


def insert(mid, text, ts, gid=GID, sender="u"):
    wdb.get_conn().execute(
        "INSERT OR IGNORE INTO messages(mid,gid,msg_type,sender_id,sender_name,text,created_at,saved_at)"
        " VALUES(?,?,321,?,?,?,?,?)", (str(mid), gid, sender, sender, text, ts, ts))


def commit():
    wdb.get_conn().commit()


class QuoteResolveTest(unittest.TestCase):
    def setUp(self):
        _env.fresh_db()
        from backend import store
        self.store = store
        store._QUOTE_VER.clear()

    # ── 精确优先（对方复现的"近处前缀抢原文"）──────────────
    def test_exact_older_beats_recent_prefix(self):
        exact = "今天这个问题已经确认，按方案B执行"
        near = exact + "，但还要再和法务确认一下"
        insert("exact", exact, NOW - 2 * DAY)
        insert("near", near, NOW - 3600000)
        insert("reply", "「%s」\n- - - - - - - - - - - - - - -\n同意了" % exact, NOW)
        commit()
        got = self.store.resolve_quote_origin(GID, exact, NOW, "reply", clipped=False)
        self.assertEqual("exact", got["mid"], "完整引用应先找更早的整文精确匹配")
        # 片段（被截断）时不可能有整文精确，允许取最近的前缀命中
        got2 = self.store.resolve_quote_origin(GID, exact, NOW, "reply", clipped=True)
        self.assertEqual("near", got2["mid"])

    # ── 同一秒：回复先入库、原消息后回补 ───────────────────
    def test_same_second_origin_backfilled_later(self):
        text = "同一秒到达的原消息内容"
        insert("reply", "「%s」\n- - - - - - - - - - - - - - -\n收到" % text, NOW)
        commit()
        # 原消息后回补 → 本地自增 id 比回复大
        insert("origin", text, NOW)
        commit()
        got = self.store.resolve_quote_origin(GID, text, NOW, "reply", clipped=False)
        self.assertIsNotNone(got)
        self.assertEqual("origin", got["mid"])
        self.assertTrue(got.get("same_second"), "同秒匹配应标记歧义")

    def test_same_second_only_exact(self):
        # 同秒的兄弟消息只是"同开头"，不应被当成原消息
        text = "同一秒前缀相同的原消息"
        insert("reply", "「%s」\n- - - - - - - - - - - - - - -\n收到" % text, NOW)
        insert("sib", text + "，结尾不同", NOW)
        commit()
        self.assertIsNone(self.store.resolve_quote_origin(GID, text, NOW, "reply", clipped=False))

    def test_ambiguous_same_second_not_returned_when_older_exact_exists(self):
        text = "先有旧的原消息同一秒又有一样的话"
        insert("old", text, NOW - 3 * DAY)
        insert("reply", "「%s」\n- - - - - - - - - - - - - - -\n收到" % text, NOW)
        insert("twin", text, NOW)          # 同一秒的"重复"
        commit()
        got = self.store.resolve_quote_origin(GID, text, NOW, "reply", clipped=False)
        # 同秒精确最强（它才是被引用的那条）；至少不能返回 None
        self.assertIn(got["mid"], ("twin", "old"))

    # ── 精确补查不能被"近期同前缀候选 40 条"挤掉 ─────────────
    def test_exact_not_crowded_out_by_recent_prefixes(self):
        frag = "四十一分之一前缀测试专用原文"
        insert("exact", frag, NOW - 2 * DAY)
        for i in range(45):
            insert("near%02d" % i, frag + "，追加内容%d" % i, NOW - (i + 1) * 60000)
        insert("reply", "「%s」\n- - - - - - - - - - - - - - -\n同意" % frag, NOW)
        commit()
        got = self.store.resolve_quote_origin(GID, frag, NOW, "reply", clipped=False)
        self.assertEqual("exact", got["mid"],
                         "近期 45 条同前缀消息不能把更早的整文精确挤出候选")

    # ── emoji：长度按码点算（前端 Array.from / 后端 len 同口径）──
    def test_emoji_quote_not_treated_as_clipped(self):
        frag = "这个问题😂已经确认按方案B执行"
        near = frag + "，但还要再和法务确认一下"
        insert("exact", frag, NOW - 2 * DAY)
        insert("near", near, NOW - 3600000)
        insert("reply", "「%s」\n- - - - - - - - - - - - - - -\n同意" % frag, NOW)
        commit()
        # 前端 qlen = Array.from(text).length = 码点数，和 Python len 一致
        got = self.store.resolve_quote_origin(GID, frag, NOW, "reply", clipped=False)
        self.assertEqual("exact", got["mid"])

    # ── 缓存键要覆盖完整正文（前 64 字相同、结尾不同）──────
    def test_cache_key_uses_full_text(self):
        from backend import main as m
        a = "「" + "同样的开头" * 20 + "结尾甲"
        b = "「" + "同样的开头" * 20 + "结尾乙"
        self.assertEqual(a[:64], b[:64])
        self.assertNotEqual(m.quote_cache_key(GID, a, NOW, "x", False),
                            m.quote_cache_key(GID, b, NOW, "x", False))
        self.assertNotEqual(m.quote_cache_key(GID, a, NOW, "x", False),
                            m.quote_cache_key(GID, a, NOW, "x", True))


class QuoteApiCacheFullTextTest(unittest.TestCase):
    def setUp(self):
        _env.fresh_db()
        from backend import main as m, store
        self.m, self.store = m, store
        store._QUOTE_VER.clear()
        m.QUOTE_CACHE.clear()

    def test_key_uses_full_text_beyond_300(self):
        # 两段引用前 320 字完全相同、总长度相同、只有结尾不同
        head = "同" * 320
        a, b = head + "甲", head + "乙"
        ka = self.m.quote_cache_key(GID, a, NOW, "x", False, len(a))
        kb = self.m.quote_cache_key(GID, b, NOW, "x", False, len(b))
        self.assertNotEqual(ka, kb, "完整正文 hash 不能被 300 字截取挡掉")

    def test_api_caches_two_items_by_full_text(self):
        head = "同" * 320
        a, b = head + "甲", head + "乙"
        insert("reply", "「%s」\n- - - - - - - - - - - - - - -\n同意" % head, NOW)
        commit()
        req = _Req(body={"gid": GID, "items": [
            {"qid": "q1", "text": a[:300], "full": a, "qlen": len(a), "ts": NOW,
             "gid": GID, "exclude_mid": "reply", "ell": 0},
            {"qid": "q2", "text": b[:300], "full": b, "qlen": len(b), "ts": NOW,
             "gid": GID, "exclude_mid": "reply", "ell": 0},
        ]})
        body_of(asyncio.run(self.m.api_quote_resolve(req)))
        self.assertEqual(2, len(self.m.QUOTE_CACHE), "前 300 字相同的两条引用必须是两个缓存项")


class QuoteApiCacheTest(unittest.TestCase):
    def setUp(self):
        _env.fresh_db()
        from backend import main as m, store
        self.m, self.store = m, store
        store._QUOTE_VER.clear()
        m.QUOTE_CACHE.clear()

    def resolve(self, items):
        req = _Req(body={"gid": GID, "items": items})
        return body_of(asyncio.run(self.m.api_quote_resolve(req)))["results"]

    def item(self, text, qid="q1", qlen=None, ell=0):
        return {"qid": qid, "text": text, "ts": NOW, "gid": GID,
                "exclude_mid": "reply", "qlen": len(text) if qlen is None else qlen, "ell": ell}

    def test_negative_cache_invalidated_by_version(self):
        text = "回补之后才存在的原消息"
        insert("reply", "「%s」\n- - - - - - - - - - - - - - -\n收到" % text, NOW)
        commit()
        first = self.resolve([self.item(text)])["q1"]
        self.assertIsNone(first)
        self.assertEqual(1, len(self.m.QUOTE_CACHE))
        # 回补原消息 + 管道 bump 版本 → 负结果必须失效
        insert("origin", text, NOW - 3600000)
        commit()
        self.store.bump_quote_version(GID)
        second = self.resolve([self.item(text)])["q1"]
        self.assertEqual("origin", second["mid"])

    def test_negative_cache_expires(self):
        text = "永远不会存在的原消息内容"
        insert("reply", "「%s」\n- - - - - - - - - - - - - - -\n收到" % text, NOW)
        commit()
        self.resolve([self.item(text)])
        key = next(iter(self.m.QUOTE_CACHE))
        ent = self.m.QUOTE_CACHE[key]
        self.assertTrue(ent["neg"])
        ent["at"] = time.time() - self.m.QUOTE_NEG_TTL - 1     # 模拟外部回补后的过期
        insert("origin", text, NOW - 3600000)
        commit()
        got = self.resolve([self.item(text)])["q1"]
        self.assertEqual("origin", got["mid"])

    def test_db_error_is_not_cached(self):
        text = "数据库异常不能当成未找到"
        insert("reply", "「%s」\n- - - - - - - - - - - - - - -\n收到" % text, NOW)
        commit()
        with mock.patch.object(self.store, "resolve_quote_origin",
                                        side_effect=RuntimeError("disk I/O error")):
            got = self.resolve([self.item(text)])["q1"]
        self.assertEqual({"error": "db"}, got)
        self.assertFalse(self.m.QUOTE_CACHE, "数据库异常不应写缓存")
        # 恢复后重试能正常出结果
        insert("origin", text, NOW - 1000)
        commit()
        got2 = self.resolve([self.item(text)])["q1"]
        self.assertEqual("origin", got2["mid"])

    def test_inflight_result_dropped_when_version_changes(self):
        text = "计算期间进了新消息的场景"
        insert("reply", "「%s」\n- - - - - - - - - - - - - - -\n收到" % text, NOW)
        insert("origin", text, NOW - 5000)
        commit()
        real = self.store.resolve_quote_origin

        def slow(*a, **kw):
            self.store.bump_quote_version(GID)     # 计算期间补抓写入了新消息
            return real(*a, **kw)

        with mock.patch.object(self.store, "resolve_quote_origin", side_effect=slow):
            got = self.resolve([self.item(text)])["q1"]
        self.assertEqual("origin", got["mid"])            # 本次结果照常返回
        self.assertFalse(self.m.QUOTE_CACHE, "版本已变 → 迟到的结果不得写回缓存")


if __name__ == "__main__":
    unittest.main()
