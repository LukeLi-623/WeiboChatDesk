# -*- coding: utf-8 -*-
"""启动前自检（start.bat / start.command 共用）：配置是否真的可用。

只做本地检查（读实际配置 / cookie 文件 / 本地库），不联网、不发送任何凭证。
与后台使用同一份配置：认 WEIBOCHATDESK_DEMO / WEIBOCHATDESK_CONFIG；
两个启动入口会清掉这两个变量，明确使用本目录的 config.json。
退出码：0=可以启动；2=配置未完成（启动入口会提示怎么修）；3=内部错误。
"""
from __future__ import annotations

import json
import os
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

for _stream in (sys.stdout, sys.stderr):
    try:
        _stream.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass

MSG_NO_CONFIG = "还没有完成首次配置：请先双击 setup.bat（Windows）或 setup.command（macOS），粘贴 Cookie 并选择群。"
MSG_BAD_CONFIG = "config.json 内容不完整或已损坏：请重新运行 setup.bat（Windows）或 setup.command（macOS）。"
MSG_NO_GROUP = "config.json 里没有监控群：请重新运行 setup.bat（Windows）或 setup.command（macOS），选择至少一个已加入的群。"
MSG_NO_DB = "config.json 里没有数据库路径（db_path）：请重新运行 setup.bat（Windows）或 setup.command（macOS）。"
MSG_NO_COOKIE = "没有找到可用的微博 Cookie：请重新运行 setup.bat（Windows）或 setup.command（macOS），粘贴 Cookie。"

_TRUTHY = ("1", "true", "yes", "on")


def _config_path() -> Path:
    """后台实际会用的配置路径（与 backend.settings.load_config 口径一致）。"""
    if (os.environ.get("WEIBOCHATDESK_DEMO") or "").strip().lower() in _TRUTHY:
        return ROOT / "demo-config.json"
    explicit = os.environ.get("WEIBOCHATDESK_CONFIG")
    return Path(explicit) if explicit else ROOT / "config.json"


def check() -> tuple[int, str]:
    cfg_path = _config_path()
    if not cfg_path.is_file():
        return 2, MSG_NO_CONFIG
    try:
        raw = json.loads(cfg_path.read_text(encoding="utf-8"))
    except Exception:
        return 2, MSG_BAD_CONFIG
    if not isinstance(raw, dict):
        return 2, MSG_BAD_CONFIG
    try:
        gids = [int(g) for g in (raw.get("watched_gids") or [])]
        port = int(raw.get("port") or 8766)
        if not (0 < port < 65536):
            raise ValueError("bad port")
    except Exception:
        return 2, MSG_BAD_CONFIG
    if not gids:
        return 2, MSG_NO_GROUP
    if not str(raw.get("db_path") or "").strip():
        return 2, MSG_NO_DB

    from backend import settings
    cfg = settings.load_config(cfg_path)
    try:
        cookie, _src = settings.read_cookie(cfg)
    except Exception:
        cookie = ""
    if not cookie:
        return 2, MSG_NO_COOKIE
    host = raw.get("host") or cfg.get("host") or "127.0.0.1"
    return 0, settings.access_url(host, port)


def main() -> int:
    code, detail = check()
    if code == 0:
        print(f"[检查] 配置可用，服务地址：{detail}")
        return 0
    print(f"[检查] {detail}")
    return code


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as e:      # 自检本身失败也要给出可操作提示
        print(f"[检查] 启动前检查出错（{type(e).__name__}），请重新运行 setup.bat（Windows）或 setup.command（macOS）。")
        sys.exit(3)
