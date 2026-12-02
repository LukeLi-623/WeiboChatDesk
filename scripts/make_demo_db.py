# -*- coding: utf-8 -*-
"""生成一份演示数据库（假群、假成员、假消息），用于在没有 cookie / 没有历史的情况下
预览界面。不会碰你的真实数据库。

用法：
    python scripts/make_demo_db.py            # 生成 data/demo/demo.db + data/demo/profiles/
    python scripts/make_demo_db.py --force    # 覆盖已有的演示库

演示数据独立在 data/demo/，不会碰真实库 data/weibo_im.db、真实 media/profiles。
然后双击 demo.bat（Windows）或 demo.command（macOS）；
也可设置 WEIBOCHATDESK_DEMO=1 后运行 python -m backend.main。
"""
from __future__ import annotations

import argparse
import sys
import time
from pathlib import Path

# 普通 Windows 控制台（非 UTF-8 代码页）里 print("✓…") 会抛 UnicodeEncodeError：
# 生成已经成功，最后一步却报错退出，demo.bat 会误判为失败。这里统一改成可降级编码。
for _stream in (sys.stdout, sys.stderr):
    try:
        _stream.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from weibo_im.db import init_db, save_groups, save_message, set_db_path  # noqa: E402

G1, G2 = 1000000000000001, 1000000000000002
G1_NAME, G2_NAME = "示例群 · 产品部", "示例群 · 闲聊"

PEOPLE = {
    100000001: "阿明", 100000002: "小林", 100000003: "老周", 100000004: "小满",
    100000005: "阿May", 100000006: "大熊", 100000007: "七喜", 100000008: "阿北",
}

# (gid, uid, text, 相对第一条的分钟数)
SCRIPT = [
    (G1, 100000001, "早", 0),
    (G1, 100000002, "早早早", 1),
    (G1, 100000003, "早上好", 2),
    (G1, 100000004, "早呀", 3),
    (G1, 100000001, "今天的演示环境准备好了吗？", 22),
    (G1, 100000002, "好了，地址还是老地方，直接打开就行。", 24),
    (G1, 100000003, "「演示环境的地址发我一下」\n- - - - - - -\n在这里：example.com/demo", 27),
    (G1, 100000004, "这个版本把搜索翻页和图片灯箱都改了一遍，翻起来快很多。", 31),
    (G1, 100000001, "收到，我下午找两个人一起过一下。", 33),
    (G1, 100000002, "@阿明 记得看下合并时间线，双栏那条。", 36),
    (G1, 100000001, "好。", 37),
    (G2, 100000005, "有人在吗", 40),
    (G2, 100000006, "有", 41),
    (G2, 100000007, "刚吃完午饭", 43),
    (G2, 100000005, "「周末去爬山吗」\n- - - - - - -\n看天气，不下雨就去。", 46),
    (G2, 100000008, "我上周去了，山顶风很大，记得带外套。", 49),
    (G2, 100000006, "带我一个。", 51),
    (G2, 100000007, "我也去，顺便试试新买的相机。", 53),
    (G1, 100000003, "刚看完演示，整体没问题；就是第一次打开的时候消息区是空的，等了几秒才出来。", 70),
    (G1, 100000002, "那是后台在自动补最近的历史，补完会自己刷出来。", 72),
    (G1, 100000001, "这个体验要记一下，回头加个加载提示。", 74),
    (G1, 100000004, "另外人物档案那块，没有档案的时候面板会告诉你去哪个目录放文件。", 78),
    (G1, 100000001, "对，新用户至少不会一脸懵。", 80),
    (G2, 100000008, "相机拍出来记得发群里看看。", 95),
    (G2, 100000007, "必须的。", 96),
    (G2, 100000005, "对了，周末几点集合？", 120),
    (G2, 100000006, "八点地铁口，老地方。", 122),
    (G2, 100000008, "收到。", 123),
    # 第二天
    (G1, 100000002, "昨天的反馈整理好了，一共 6 条，三条已经改完。", 1440),
    (G1, 100000003, "效率可以。", 1442),
    (G1, 100000001, "剩下三条今天能收尾吗？", 1445),
    (G1, 100000002, "能，下午发你验收。", 1446),
    (G1, 100000004, "我把截图也补上了，README 里那三张。", 1450),
    (G2, 100000007, "昨天拍的样片，色彩比想象中好。", 1460),
    (G2, 100000005, "好看。", 1461),
    (G2, 100000006, "这周末天气看起来不错。", 1465),
    # 第三天
    (G1, 100000001, "验收过了，可以发版。", 2880),
    (G1, 100000002, "收到，我打标签。", 2882),
    (G2, 100000008, "出发前记得看群公告。", 2890),
    (G2, 100000007, "好。", 2891),
]

PROFILE_1 = """# 阿明（uid=100000001）

> 创建于 2026-01-01 ｜ 最后更新：2026-01-03 ｜ 累计消息：128 ｜ 持续更新中

**简介**：示例群的产品负责人，说话简短，习惯把讨论收束成待办。

## 档案卡
- 角色：示例群的产品负责人，负责排期和验收。
- 风格：短句、少用表情，常用「收到」「好」结束讨论。
- 习惯：喜欢把结论写成清单，第二天跟进。

## 特征
- 说话直接，偏好先给结论再解释。
- 群里出现分歧时会把话题拉回「下一步做什么」。

## 时间线
- **2026-01-01**：在群里确认演示环境准备情况。
- **2026-01-02**：跟进反馈清单，要求当天收尾。

## 修正记录
- （示例档案，无修正）

## 经典台词
- 「收到，我下午找两个人一起过一下。」
- 「验收过了，可以发版。」
"""

PROFILE_2 = """# 阿May（uid=100000005）

> 创建于 2026-01-01 ｜ 最后更新：2026-01-03 ｜ 累计消息：86 ｜ 持续更新中

**简介**：示例群的活跃成员，负责把冷场的话题重新捞起来。

## 档案卡
- 坐标：示例城市。
- 爱好：爬山、拍照，周末常组织活动。
- 角色：群里的气氛组，常发起周末计划。

## 特征
- 提问多、回复快，喜欢用短句接话。
- 组织活动时会主动确认时间和集合点。

## 时间线
- **2026-01-01**：发起周末爬山的话题。
- **2026-01-02**：确认集合时间和地点。

## 修正记录
- （示例档案，无修正）

## 经典台词
- 「有人在吗」
- 「对了，周末几点集合？」
"""


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--db", default=str(ROOT / "data" / "demo" / "demo.db"))
    ap.add_argument("--profiles", default=str(ROOT / "data" / "demo" / "profiles"))
    ap.add_argument("--force", action="store_true")
    args = ap.parse_args()

    db = Path(args.db)
    if db.exists() and not args.force:
        print(f"演示库已存在：{db}（要重建加 --force）")
        return
    db.parent.mkdir(parents=True, exist_ok=True)
    if db.exists():
        db.unlink()

    set_db_path(str(db))
    init_db()
    save_groups([
        {"gid": G1, "name": G1_NAME, "member_count": 4, "owner_id": 100000001,
         "summary": "演示数据：产品讨论"},
        {"gid": G2, "name": G2_NAME, "member_count": 4, "owner_id": 100000005,
         "summary": "演示数据：闲聊"},
    ])

    base = int(time.time() * 1000) - 2 * 86400_000
    base -= base % 60000          # 对齐到分钟，日期分隔更整齐
    n = 0
    for i, (gid, uid, text, minute) in enumerate(SCRIPT):
        ts = base + minute * 60000
        ok = save_message({
            "mid": str(9000000000000000 + i),
            "gid": gid,
            "msg_type": 321,
            "msg_type_name": "聊天消息",
            "media_type": 0,
            "sender_id": uid,
            "sender_name": PEOPLE[uid],
            "text": text,
            "created_at": ts,
            "saved_at": ts,
        })
        n += 1 if ok else 0

    # 演示档案（只写进 data/profiles，不进仓库）
    pd = Path(args.profiles)
    pd.mkdir(parents=True, exist_ok=True)
    (pd / "100000001.md").write_text(PROFILE_1, encoding="utf-8")
    (pd / "100000005.md").write_text(PROFILE_2, encoding="utf-8")

    print(f"✓ 演示数据已生成：{db}")
    print(f"  消息 {n} 条｜群 2 个｜成员 {len(PEOPLE)} 人")
    print(f"  演示档案：{pd}（2 份）")
    print("  启动：双击 demo.bat（Windows）或 demo.command（macOS）")
    print("  也可激活项目虚拟环境，设置 WEIBOCHATDESK_DEMO=1 后运行 python -m backend.main")
    print("  （独立目录 data/demo/；不会读取或改动真实配置、Cookie、聊天库、画像）")


if __name__ == "__main__":
    main()
