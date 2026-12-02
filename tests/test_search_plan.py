# -*- coding: utf-8 -*-
"""搜索：查询计划 + 耗时实测（问题 7）+ 子串语义回归。

默认 10 万条（CI 可接受）；要看百万级的数字：
    WCD_PERF_ROWS=1000000 .venv\\Scripts\\python.exe -m unittest tests.test_search_plan -v
结果表格见 docs/SEARCH-PERFORMANCE.md。

注意：本工具的关键词搜索是 LIKE '%词%'（子串包含），不是 FTS5 分词匹配。
这里把两种方案都测一遍，用于判断「百万级秒级搜索」这句话在什么范围内成立。
"""
from __future__ import annotations

import os
import time
import unittest

from . import _env
import weibo_im.db as wdb

GID = _env.DEFAULT_GID
ROWS = int(os.environ.get("WCD_PERF_ROWS", "100000"))
TS0 = 1700000000000

COMMON = ["哈哈", "好的", "确实", "早上好", "笑死", "离谱", "收到", "谢谢", "晚安", "在吗"]
FILLER = "今天天气不错，群里聊了点技术话题，顺便记录一下。"


class SearchPlanTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        _env.fresh_db()
        conn = wdb.get_conn()
        rows = []
        for i in range(ROWS):
            ts = TS0 + i * 1000
            sender = 1000 + (i % 60)
            if i % 37 == 0:
                text = "这里提到了量子纠缠的实验结果"
            elif i % 3 == 0:
                text = "今天的会议纪要：" + FILLER
            else:
                text = COMMON[i % len(COMMON)] + "，" + FILLER
            rows.append(("p%07d" % i, GID, 321, sender, "u%d" % sender, text, ts, ts))
        conn.executemany(
            "INSERT INTO messages(mid,gid,msg_type,sender_id,sender_name,text,created_at,saved_at)"
            " VALUES(?,?,?,?,?,?,?,?)", rows)
        conn.commit()
        cls.n = ROWS

    def _plan(self, sql, params):
        conn = wdb.get_conn()
        return [" ".join(str(x) for x in r) for r in
                conn.execute("EXPLAIN QUERY PLAN " + sql, params).fetchall()]

    def _timeit(self, fn, repeat=3):
        best = 1e9
        for _ in range(repeat):
            t = time.perf_counter()
            fn()
            best = min(best, time.perf_counter() - t)
        return best * 1000.0

    def _report(self, label, sql, params, fn):
        plan = self._plan(sql, params)
        ms = self._timeit(fn)
        print("\n[搜索] %-28s rows=%d  %.1f ms" % (label, self.n, ms))
        for p in plan:
            print("        plan: " + p)
        return ms

    def test_measure_like_search(self):
        from backend import store
        cases = [
            ("中文短词（高命中）", "哈哈", None, None, None),
            ("中文短词（低命中）", "量子纠缠", None, None, None),
            ("关键词 + 成员", "哈哈", 1007, None, None),
            ("关键词 + 日期范围", "哈哈", None, TS0 + 1000 * 1000,
             TS0 + 1000 * 1000 + 86400000 * 30),
            ("仅成员 + 日期（无关键词）", "", 1007, TS0, TS0 + 86400000 * 30),
        ]
        timings = {}
        for label, q, sender, t0, t1 in cases:
            sql, params, _ = store._search_sql(GID, q, sender, t0, t1, 50)
            items = store.search(GID, q, sender, t0, t1, 50)
            self.assertLessEqual(len(items), 50)
            timings[label] = self._report(
                label, sql, params,
                lambda q=q, s=sender, a=t0, b=t1: store.search(GID, q, s, a, b, 50))
        # 语义：低命中词必须真能搜到（子串匹配，不是分词）
        hits = store.search(GID, "量子纠缠", None, None, None, 10)
        self.assertTrue(hits and all("量子纠缠" in h["text"] for h in hits))
        sub = store.search(GID, "纠缠的实", None, None, None, 10)   # 词中间的片段
        self.assertTrue(sub, "子串搜索必须能命中词中间片段（FTS 分词做不到）")
        # 成员过滤是真的在过滤
        by_sender = store.search(GID, "哈哈", 1007, None, None, 200)
        self.assertTrue(all(int(h["sender_id"]) == 1007 for h in by_sender))

    def test_compare_fts5_match(self):
        """对照：FTS5 MATCH 很快，但语义是分词（搜不到片段）。"""
        conn = wdb.get_conn()
        sql = ("SELECT rowid FROM messages_fts WHERE messages_fts MATCH ? "
               "ORDER BY rowid DESC LIMIT 50")
        ms = self._report("FTS5 MATCH '量子纠缠'", sql, ('"量子纠缠"',),
                          lambda: conn.execute(sql, ('"量子纠缠"',)).fetchall())
        self.assertLess(ms, 2000)     # 只是记录，不做性能断言


if __name__ == "__main__":
    unittest.main()
