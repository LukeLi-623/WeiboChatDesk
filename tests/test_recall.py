# -*- coding: utf-8 -*-
"""撤回通知署名（A 方案）：331 推送没写 recall_text 时不得把 from_uid 当撤回人。

背景：个别 331 推送只有 {ids, op_type:0, from_uid}，没有 recall_text，
而 from_uid 被填成了收件人自己 → 旧逻辑兜底 sender_name，把“别人被撤的图片”显示成
“你自己 撤回了一条消息”。现在：通知胶囊按**被撤消息的作者**描述，被撤消息的
「已撤回」标签也不再署名。
"""
from __future__ import annotations

import json
import unittest

from . import _env
import weibo_im.db as wdb

GID = _env.DEFAULT_GID
TS = 1700000000000


def _raw331(gid, ids, from_uid, name, recall_text=None, op_type=0):
    info = {"gid": gid, "ids": ids, "time": TS // 1000, "op_type": op_type,
            "from_uid": from_uid, "from_user": {"screen_name": name}}
    if recall_text is not None:
        info["recall_text"] = recall_text
    return {"sub_type": 331, "push_did": "x", "type": "groupchat", "info": info}


def _raw344(text):
    return {"type": 344, "sub_type": 101, "content": text}


class RecallLabelTest(unittest.TestCase):
    def setUp(self):
        _env.fresh_db()
        from backend import store
        self.store = store
        store.invalidate_recall()

    # ── helpers ──────────────────────────────────────────────
    def add(self, mid, mt=321, sender=1, name="u", text="", ts=TS,
            raw=None, recall_mids=None, media_type=0):
        wdb.get_conn().execute(
            "INSERT OR REPLACE INTO messages"
            "(mid,gid,msg_type,media_type,sender_id,sender_name,text,created_at,saved_at,"
            " raw_json,recall_mids,url_objects,pic_infos)"
            " VALUES(?,?,?,?,?,?,?,?,?,?,?,'[]','[]')",
            (str(mid), GID, mt, media_type, sender, name, text, ts, ts,
             json.dumps(raw or {}, ensure_ascii=False),
             json.dumps([str(x) for x in (recall_mids or [])])))
        wdb.get_conn().commit()
        self.store.invalidate_recall()

    def enrich(self, mid):
        r = wdb.get_conn().execute(
            "SELECT * FROM messages WHERE mid=?", (str(mid),)).fetchone()
        self.assertIsNotNone(r, "测试数据没插进去: %s" % mid)
        return self.store.enrich_row(r)

    # ── 用例 ─────────────────────────────────────────────────
    def test_missing_recall_text_uses_author_not_from_uid(self):
        """样例：331 通知（op_type=0、无 recall_text、from_uid=收件人）。"""
        self.add("9000000000000012", sender=900000011, name="甲群友",
                 text="分享图片", media_type=1)
        self.add("1700000060", mt=331, sender=900000012, name="乙群友",
                 ts=TS + 60000,
                 raw=_raw331(GID, [9000000000000012], 900000012, "乙群友"),
                 recall_mids=["9000000000000012"])

        note = self.enrich("1700000060")
        self.assertEqual(note["kind"], "recall")
        self.assertEqual(note["system_text"], "甲群友 的一条消息被撤回")
        self.assertNotIn("乙群友", note["system_text"])
        self.assertEqual(note.get("recall_by") or "", "", "撤回人未知时不能署名")

        orig = self.enrich("9000000000000012")
        self.assertTrue(orig["recalled"])
        self.assertEqual(orig["recalled_by"], "", "撤回人未知时不能署名")

    def test_missing_recall_text_and_missing_target_degrades(self):
        self.add("900", mt=331, sender=900000012, name="乙群友", ts=TS,
                 raw=_raw331(GID, [123456], 900000012, "乙群友"),
                 recall_mids=["123456"])
        self.assertEqual(self.enrich("900")["system_text"], "一条消息被撤回")

    def test_missing_recall_text_multi_author_is_generic(self):
        self.add("501", sender=111, name="甲")
        self.add("502", sender=222, name="乙")
        self.add("901", mt=331, sender=900000012, name="乙群友", ts=TS,
                 raw=_raw331(GID, [501, 502], 900000012, "乙群友"),
                 recall_mids=["501", "502"])
        self.assertEqual(self.enrich("901")["system_text"], "一条消息被撤回")

    def test_admin_recall_text_unchanged(self):
        """带 recall_text 的管理员撤回：文案与撤回人保持原样。"""
        self.add("503", sender=900000013, name="丙群友", media_type=1)
        self.add("902", mt=331, sender=900000014, name="丁群友", ts=TS,
                 raw=_raw331(GID, [503], 900000014, "丁群友",
                             recall_text="管理员 丁群友 撤回了一条成员消息", op_type=1),
                 recall_mids=["503"])
        note = self.enrich("902")
        self.assertEqual(note["system_text"], "管理员 丁群友 撤回了一条成员消息")
        self.assertEqual(note.get("recall_by"), "丁群友")
        self.assertEqual(self.enrich("503")["recalled_by"], "丁群友")

    def test_self_recall_text_unchanged(self):
        self.add("504", sender=700, name="某人")
        self.add("903", mt=331, sender=700, name="某人", ts=TS,
                 raw=_raw331(GID, [504], 700, "某人",
                             recall_text="某人 撤回了一条消息", op_type=1),
                 recall_mids=["504"])
        self.assertEqual(self.enrich("903")["system_text"], "某人 撤回了一条消息")
        self.assertEqual(self.enrich("903")["recall_by"], "某人")
        self.assertEqual(self.enrich("504")["recalled_by"], "某人")

    def test_flat_rest_wrapper_also_reads_recall_text(self):
        """REST 扁平包装（info 下再套 data）同样能取到 recall_text。"""
        self.add("505", sender=700, name="某人")
        self.add("904", mt=331, sender=700, name="某人", ts=TS,
                 raw={"sub_type": 331, "info": {"gid": GID, "ids": [505],
                                                "data": {"recall_text": "某人 撤回了一条消息"}}},
                 recall_mids=["505"])
        self.assertEqual(self.enrich("904")["system_text"], "某人 撤回了一条消息")

    def test_344_history_notice_untouched(self):
        """344 历史通知：text 列已有完整文案，不受影响，仍标 recall_self。"""
        self.add("905", mt=344, sender=900000012, name="乙群友", ts=TS,
                 text="乙群友 撤回了一条消息", raw=_raw344("乙群友 撤回了一条消息"))
        obj = self.enrich("905")
        self.assertTrue(obj.get("recall_self"))
        self.assertEqual(obj["system_text"], "乙群友 撤回了一条消息")


if __name__ == "__main__":
    unittest.main()
