# -*- coding: utf-8 -*-
"""演示模式隔离回归（离线）：独立 data/demo/、忽略真实路径环境变量、首屏不出网。

夹具只使用临时目录/假配置，不读取真实 config.json、Cookie、聊天库或画像。
"""
from __future__ import annotations

import json
import os
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from . import _env
from backend import settings

ROOT = Path(__file__).resolve().parent.parent
DEMO_CFG = ROOT / "demo-config.json"
DEMO_GID = 1000000000000001


def _write_json(path: Path, data: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")


class DemoConfigTest(unittest.TestCase):
    def test_demo_config_is_isolated_and_offline(self):
        cfg = json.loads(DEMO_CFG.read_text(encoding="utf-8"))
        self.assertTrue(cfg.get("demo_mode"))
        for k in ("db_path", "media_root", "profiles_dir", "read_state_db", "cache_root"):
            self.assertTrue(str(cfg.get(k) or "").replace("\\", "/").startswith("data/demo/"),
                            f"{k} 必须落在 data/demo/ 下：{cfg.get(k)}")
        self.assertFalse(cfg.get("send_enabled"))
        self.assertFalse(cfg.get("live_enabled"))
        self.assertFalse((cfg.get("ai") or {}).get("enabled"))
        self.assertEqual(cfg.get("catchup_mode"), "off")
        self.assertEqual(cfg.get("cookie_env_path"), "")
        self.assertNotIn("C:\\", json.dumps(cfg), "演示配置不能带机器专属路径")

    def test_demo_ignores_real_path_env_overrides(self):
        tmp = Path(tempfile.mkdtemp(prefix="wcd_demo_", dir=_env.TMP))
        demo_root = tmp / "demo"
        demo_cfg = demo_root / "demo-config.json"
        _write_json(demo_cfg, {
            "demo_mode": True,
            "db_path": str(demo_root / "demo.db"),
            "media_root": str(demo_root / "media"),
            "profiles_dir": str(demo_root / "profiles"),
            "read_state_db": str(demo_root / "read_state.db"),
            "cache_root": str(demo_root / "cache"),
            "watched_gids": [DEMO_GID],
            "send_enabled": False,
            "live_enabled": False,
            "ai": {"enabled": False},
        })
        real_cfg = tmp / "real-config.json"
        _write_json(real_cfg, {"db_path": str(tmp / "REAL.db"), "watched_gids": [999]})
        fake_real_db = tmp / "REAL.db"
        env = {
            "WEIBOCHATDESK_DEMO": "1",
            "WEIBOCHATDESK_CONFIG": str(real_cfg),
            "WEIBOCHATDESK_DB_PATH": str(fake_real_db),
            "WEIBOCHATDESK_MEDIA_ROOT": str(tmp / "REAL_MEDIA"),
            "WEIBOCHATDESK_CRAWLER_PROJECT_DIR": str(tmp / "REAL_CRAWLER"),
        }
        try:
            with mock.patch.object(settings, "DEMO_CONFIG_PATH", demo_cfg), \
                 mock.patch.dict(os.environ, env):
                cfg = settings.load_config()
            self.assertTrue(cfg["demo_mode"])
            self.assertEqual(Path(cfg["db_path"]), demo_root / "demo.db")
            self.assertEqual(Path(cfg["media_root"]), demo_root / "media")
            self.assertEqual(cfg["watched_gids"], [DEMO_GID])
            # 对照：非演示模式时 WEIBOCHATDESK_DB_PATH 仍然生效
            with mock.patch.dict(os.environ, {k: v for k, v in env.items()
                                              if k != "WEIBOCHATDESK_DEMO"}):
                normal = settings.load_config(real_cfg)
            self.assertFalse(normal["demo_mode"])
            self.assertEqual(Path(normal["db_path"]), fake_real_db)
        finally:
            shutil.rmtree(tmp, ignore_errors=True)

    def test_auto_page_endpoints_make_no_network_calls(self):
        """在子进程里导入 backend.main：自动加载用到的接口全部本地应答。"""
        tmp = Path(tempfile.mkdtemp(prefix="wcd_demo_", dir=_env.TMP))
        demo_root = tmp / "demo"
        demo_cfg = demo_root / "demo-config.json"
        _write_json(demo_cfg, {
            "demo_mode": True,
            "db_path": str(demo_root / "demo.db"),
            "media_root": str(demo_root / "media"),
            "profiles_dir": str(demo_root / "profiles"),
            "read_state_db": str(demo_root / "read_state.db"),
            "cache_root": str(demo_root / "cache"),
            "watched_gids": [DEMO_GID],
            "send_enabled": False,
            "live_enabled": False,
            "catchup_mode": "off",
            "ai": {"enabled": False},
        })
        script = tmp / "probe.py"
        script.write_text(r'''
import asyncio, json, os, sys
from pathlib import Path
REPO = Path(os.environ["REPO"])
sys.path.insert(0, str(REPO))
import requests
def boom(*a, **k):
    raise AssertionError("演示模式不应发起外部请求")
requests.get = boom
requests.post = boom
requests.Session.request = boom
try:
    import websocket
    websocket.create_connection = boom
except Exception:
    pass
import backend.settings as settings
settings.DEMO_CONFIG_PATH = Path(os.environ["DEMO_CFG"])
import backend.main as m
assert m.DEMO is True, "demo 标记未生效"
cfg = m.CFG
assert str(cfg["db_path"]).startswith(os.environ["DEMO_ROOT"]), cfg["db_path"]
assert str(cfg["cache_root"]).startswith(os.environ["DEMO_ROOT"]), cfg["cache_root"]
settings.import_weibo()
m.readstate.init()
import weibo_im.db as wdb
wdb.save_groups([{"gid": int(os.environ["GID"]), "name": "演示群", "member_count": 2}])

class Req:
    query_params = {}
    async def json(self):
        return {}
class PostReq(Req):
    pass

async def run():
    r = await m.api_emotions(None)
    d = json.loads(bytes(r.body))
    assert d.get("demo") is True and d.get("items") == [], d
    r = await m.api_bootstrap(None)
    d = json.loads(bytes(r.body))
    assert d.get("demo") is True and d.get("owners") == {}, d
    assert len(d.get("groups") or []) == 1, d
    r = await m.api_sync(PostReq())
    d = json.loads(bytes(r.body))
    assert d.get("demo") is True and "演示模式" in d.get("message", ""), d
    r = await m.api_explain(PostReq())
    chunks = []
    async for c in r.body_iterator:
        chunks.append(c if isinstance(c, str) else c.decode())
    body = "".join(chunks)
    assert "演示模式" in body and "data:" in body, body
    r = await m.api_profiles(None)
    d = json.loads(bytes(r.body))
    assert "items" in d, d
    print("OK")

asyncio.run(run())
''', encoding="utf-8")
        env = dict(os.environ)
        env.update({
            "REPO": str(ROOT),
            "DEMO_CFG": str(demo_cfg),
            "DEMO_ROOT": str(demo_root),
            "GID": str(DEMO_GID),
            "WEIBOCHATDESK_DEMO": "1",
            # 恶意/误设的真实路径覆盖：演示模式必须忽略
            "WEIBOCHATDESK_CONFIG": str(tmp / "real.json"),
            "WEIBOCHATDESK_DB_PATH": str(tmp / "REAL.db"),
            "WEIBOCHATDESK_MEDIA_ROOT": str(tmp / "REAL_MEDIA"),
            "WEIBOCHATDESK_CRAWLER_PROJECT_DIR": str(tmp / "REAL_CRAWLER"),
        })
        try:
            p = subprocess.run([sys.executable, str(script)], cwd=str(tmp), env=env,
                               capture_output=True, text=True, timeout=120)
            self.assertEqual(p.returncode, 0,
                             f"probe failed\nstdout={p.stdout[-2000:]}\nstderr={p.stderr[-3000:]}")
            self.assertIn("OK", p.stdout)
            # 恶意路径指向的文件不能被创建/读取
            self.assertFalse((tmp / "REAL.db").exists())
        finally:
            shutil.rmtree(tmp, ignore_errors=True)

    def test_make_demo_db_handles_non_utf8_console(self):
        """普通 Windows 非 UTF-8 控制台（PYTHONIOENCODING=gbk）也能生成完。"""
        tmp = Path(tempfile.mkdtemp(prefix="wcd_demo_", dir=_env.TMP))
        db = tmp / "demo.db"
        profiles = tmp / "profiles"
        env = dict(os.environ)
        env["PYTHONIOENCODING"] = "gbk"
        try:
            p = subprocess.run(
                [sys.executable, str(ROOT / "scripts" / "make_demo_db.py"),
                 "--db", str(db), "--profiles", str(profiles)],
                cwd=str(ROOT), env=env, capture_output=True, timeout=120)
            out = (p.stdout or b"").decode("utf-8", "replace")
            err = (p.stderr or b"").decode("utf-8", "replace")
            self.assertEqual(p.returncode, 0, f"stdout={out}\nstderr={err}")
            self.assertNotIn("UnicodeEncodeError", err)
            self.assertTrue(db.is_file())
            con = sqlite3.connect(db)
            try:
                n = con.execute("SELECT COUNT(*) FROM messages").fetchone()[0]
                g = con.execute("SELECT COUNT(*) FROM groups").fetchone()[0]
            finally:
                con.close()
            self.assertEqual(n, 40, "演示消息固定 40 条")
            self.assertEqual(g, 2)
            self.assertEqual(len(list(profiles.glob("*.md"))), 2)
        finally:
            shutil.rmtree(tmp, ignore_errors=True)


if __name__ == "__main__":
    unittest.main()
