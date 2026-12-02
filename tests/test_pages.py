# -*- coding: utf-8 -*-
"""分页回归测试（问题 6）。

* 向后翻页（newer_than）必须用 (created_at, id) 复合游标：页末 60 条同一毫秒
  时，只用时间戳会把同一批重复返回，前端去重后误判「已到底」。
* 向前翻页（page）的复合游标同样不能重复/漏条。
"""
from __future__ import annotations

import unittest

from . import _env
import weibo_im.db as wdb

GID = _env.DEFAULT_GID
TS0 = 1700000000000


def insert(mid: str, ts: int, gid: int = GID, sender: int = 1):
    wdb.get_conn().execute(
        "INSERT OR IGNORE INTO messages(mid,gid,msg_type,sender_id,sender_name,text,created_at,saved_at)"
        " VALUES(?,?,321,?,?,?,?,?)", (mid, gid, sender, "u", "t" + mid, ts, ts))


class NewerThanCursorTest(unittest.TestCase):
    def setUp(self):
        _env.fresh_db()
        # 60 条同一毫秒 + 之后 10 条（问题场景）
        for i in range(60):
            insert("same%02d" % i, TS0)
        for i in range(60, 70):
            insert("later%02d" % i, TS0 + 1)
        wdb.get_conn().commit()

    def test_ts_only_repeats_same_page(self):
        """基线：只用 after_ts 会原样返回同一批（旧实现的 bug 现场）。"""
        from backend import store
        first = store.newer_than(GID, 0, limit=60)
        self.assertEqual(len(first), 60)
        again = store.newer_than(GID, first[-1]["ts"], limit=60)
        self.assertEqual({m["id"] for m in again}, {m["id"] for m in first})

    def test_after_id_advances_past_same_ms(self):
        from backend import store
        first = store.newer_than(GID, 0, limit=60)
        last = first[-1]
        nxt = store.newer_than(GID, last["ts"], limit=60, after_id=last["id"])
        self.assertEqual(len(nxt), 10, "同毫秒的 60 条之后必须能继续往后取")
        self.assertFalse({m["id"] for m in nxt} & {m["id"] for m in first})
        self.assertTrue(all(m["mid"].startswith("later") for m in nxt))

    def test_backward_page_no_overlap(self):
        from backend import store
        p1 = store.page(GID, None, None, 30)
        self.assertEqual(len(p1), 30)
        p2 = store.page(GID, p1[0]["ts"], p1[0]["id"], 30)
        self.assertEqual(len(p2), 30)
        self.assertFalse({m["id"] for m in p1} & {m["id"] for m in p2})
        # 三次翻完 70 条，不重不漏
        p3 = store.page(GID, p2[0]["ts"], p2[0]["id"], 30)
        ids = {m["id"] for m in p1 + p2 + p3}
        self.assertEqual(len(ids), 70)


if __name__ == "__main__":
    unittest.main()
