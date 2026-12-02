# -*- coding: utf-8 -*-
"""测试隔离环境：临时目录 + 临时 SQLite，绝不触碰真实库 / Cookie / AI Key。

用法：先 `from . import _env; _env.bootstrap()`（或直接 import 各测试模块，
它们在 import 时就会调用），再 import backend / weibo_im。
"""
from __future__ import annotations

import json
import os
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

TMP = Path(tempfile.mkdtemp(prefix="wcd_test_"))
CFG_PATH = TMP / "config.json"
ENV_PATH = TMP / "cookie.env"

DEFAULT_GID = 1001


def bootstrap(**extra) -> Path:
    """写一份临时 config.json + 临时 cookie.env，用环境变量指过去。"""
    cfg = {
        "db_path": str(TMP / "test.db"),
        "crawler_project_dir": "",          # 用随包内置的 weibo_im
        "media_root": str(TMP / "media"),
        "cookie_env_path": str(ENV_PATH),
        "host": "127.0.0.1",
        "port": 8799,
        "watched_gids": [DEFAULT_GID],
        "live_enabled": False,
        "catchup_mode": "on_anomaly",
        "download_media": True,
        "read_state_db": str(TMP / "read_state.db"),
        "send_enabled": True,          # 测试夹具显式开启发送（产品默认是关闭）
        "tls_verify": True,
        "ai": {"api_key": "", "api_key_env": "WCD_TEST_UNSET_KEY",
               "api_key_file": "", "tavily_api_key": ""},
    }
    cfg.update(extra)
    CFG_PATH.write_text(json.dumps(cfg, ensure_ascii=False), encoding="utf-8")
    ENV_PATH.write_text("WEIBO_COOKIE=SUB=test_cookie_value\n", encoding="utf-8")
    os.environ["WEIBOCHATDESK_CONFIG"] = str(CFG_PATH)
    # 别让真实环境变量泄漏进测试
    for k in ("WEIBOCHATDESK_DB_PATH", "WEIBOCHATDESK_MEDIA_ROOT",
              "WEIBOCHATDESK_CRAWLER_PROJECT_DIR"):
        os.environ.pop(k, None)
    return CFG_PATH


def fresh_db(path: Path | None = None) -> str:
    """切到一个全新的库：重置 weibo_im.db 的线程内连接（否则会沿用上一个库的句柄），
    并把 backend.settings 的 db_path 指到同一个文件（store 层从这里读）。"""
    import weibo_im.db as wdb
    from backend import settings
    p = Path(path or (TMP / f"db_{os.urandom(4).hex()}.db"))
    if p.exists():
        p.unlink()
    wdb.set_db_path(str(p))
    wdb._local.conn = None
    wdb.init_db()
    cfg = settings.load_config()
    cfg["db_path"] = str(p)
    cfg["media_root"] = str(TMP / "media")
    settings._config = cfg
    return str(p)


bootstrap()
