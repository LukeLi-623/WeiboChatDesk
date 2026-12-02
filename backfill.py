# -*- coding: utf-8 -*-
"""深度回补：把最近 N 小时的消息重新对照入库，修复任意历史空洞。

用法（项目根目录执行）：
    .venv\\Scripts\\python.exe backfill.py              # 回补最近 24 小时，全部已关注群
    .venv\\Scripts\\python.exe backfill.py --hours 6   # 只回补最近 6 小时
    .venv\\Scripts\\python.exe backfill.py --gid 1234567890123456 --hours 48

背景：服务后台的自动补抓（catch_up）只能补「停机→重启」产生的缺口；
若缺口不在最新数据附近（例如工具当时未运行），需要本脚本按时间窗逐页回补。
入库走 INSERT OR IGNORE，与已有数据天然去重，可安全重复执行。
"""
from __future__ import annotations

import argparse
import sys
import time
from datetime import datetime, timezone, timedelta
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

from backend import settings
from backend.pipeline import Pipeline

CST = timezone(timedelta(hours=8))


def main() -> int:
    ap = argparse.ArgumentParser(description="WeiboChatDesk 深度回补")
    ap.add_argument("--hours", type=float, default=24, help="回补最近 N 小时（默认 24）")
    ap.add_argument("--gid", type=int, default=None, help="只回补指定群（默认全部已关注群）")
    ap.add_argument("--max-pages", type=int, default=40, help="每群最多翻页数（默认 40，每页 50 条）")
    args = ap.parse_args()

    cfg = settings.get()
    gids = [args.gid] if args.gid else list(cfg.get("watched_gids") or [])
    cutoff = int((datetime.now(CST) - timedelta(hours=args.hours)).timestamp() * 1000)

    p = Pipeline(cfg)
    cookie, _src = settings.read_cookie()
    if not cookie:
        print("没有可用 cookie：请重新运行 setup.bat 更新 Cookie；"
              "如果使用外置 Cookie 文件，检查 config.json 的 cookie_env_path")
        return 1
    session = p.crawler.make_session(cookie)

    def f(ms: int) -> str:
        return datetime.fromtimestamp(ms / 1000, CST).strftime("%m-%d %H:%M:%S")

    grand = 0
    for gid in gids:
        cursor, total, pages = None, 0, 0
        for i in range(args.max_pages):
            msgs = p.crawler.fetch_messages(session, gid, count=50, max_mid=cursor)
            if not msgs:
                break
            pms = [pm for pm in p.parse_messages(msgs, default_gid=gid) if pm]
            t_old = min((pm["created_at"] for pm in pms), default=0)
            new = p.handle_raw(msgs, default_gid=gid)
            total += len(new)
            pages += 1
            if new:
                print(f"  gid={gid} page{i}: +{len(new)} 条（最早 {f(t_old)}）")
            if t_old < cutoff or len(msgs) < 50:
                break
            cursor = str(msgs[0].get("id"))
            time.sleep(0.4)  # 轻微限速
        print(f"gid={gid}: 翻 {pages} 页，新增 {total} 条")
        grand += total
    print(f"完成，共新增 {grand} 条")
    return 0


if __name__ == "__main__":
    sys.exit(main())
