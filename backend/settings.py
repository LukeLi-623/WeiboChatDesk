# -*- coding: utf-8 -*-
"""配置加载 + 现有爬虫项目（weibo_im 包）的接入。"""
from __future__ import annotations

import json
import os
import sys
from pathlib import Path

TOOL_ROOT = Path(__file__).resolve().parent.parent
DATA_DIR = TOOL_ROOT / "data"
FRONTEND_DIR = TOOL_ROOT / "frontend"

DEFAULTS = {
    # 演示模式：独立数据目录，且忽略 WEIBOCHATDESK_* 的数据路径覆盖。
    "demo_mode": False,
    "db_path": "",
    "crawler_project_dir": "",
    "media_root": "",
    "profiles_dir": "",
    # 留空=只看数据库里的 cookie。不预填任何机器专属路径。
    "cookie_env_path": "",
    "host": "127.0.0.1",
    "port": 8766,
    "watched_gids": [],
    "sanity_poll_seconds": 300,
    # on_anomaly=只有启动/断线重连才补抓（默认，连续运行时不碰官方未读）
    # always=启动+重连+定时对账（消息完整优先） / on_reconnect=断线>60s才补 / off=不主动补
    "catchup_mode": "on_anomaly",
    "catchup_stale_seconds": 30,
    "live_enabled": True,             # 演示模式可关掉实时连接（没有 cookie 时避免反复重连）
    "read_state_db": "",              # 已读状态库（默认 data/read_state.db；演示模式单独一份）
    "download_media": True,
    "open_browser": True,
    # 发送消息（群聊）：按网页版接口真实发送。默认关闭——新用户必须显式
    # 把 send_enabled 改成 true，才会出现输入栏并使用自己的账号真实发送。
    "send_enabled": False,
    # 校验 HTTPS 证书。带微博 Cookie / AI API Key 的请求一律走这个开关，
    # 默认开启；只有本机装了会做 MITM 的代理（自签 CA）时才需要关掉。
    "tls_verify": True,
    # AI 解读（选中消息文字 → 连同上下文交给大模型解释）
    # key 解析顺序：api_key（明文）→ 环境变量 api_key_env → api_key_file（.env 风格文件里找 api_key_env 的值）
    "ai": {
        "enabled": True,
        "base_url": "https://api.deepseek.com/v1",
        "model": "deepseek-flash",
        "api_key": "",
        "api_key_env": "DEEPSEEK_API_KEY",
        "api_key_file": "",
        "tavily_api_key": "",
        "http_proxy": "",       # 留空=跟随系统环境代理；指定则 AI/检索请求走该代理（如 http://127.0.0.1:7890）
        "max_tokens": 2000,
    },
}

_config = None


def normalize_host(host: str) -> str:
    """监听/访问地址归一：通配地址只落到本机回环，避免自动暴露到局域网。

    显式地址（含显式 IPv6）原样保留；空值仍按默认的 127.0.0.1 处理。
    """
    h = str(host or "").strip()
    if h.startswith("[") and h.endswith("]"):
        h = h[1:-1].strip()
    if h in ("", "*", "0.0.0.0"):
        return "127.0.0.1"
    if h == "::":
        return "::1"
    return h


def access_url(host: str, port: int) -> str:
    """本机访问 URL：IPv6 字面量必须加方括号。"""
    h = normalize_host(host)
    if ":" in h:
        h = f"[{h}]"
    return f"http://{h}:{int(port)}/"


DEMO_CONFIG_PATH = TOOL_ROOT / "demo-config.json"
_TRUTHY = ("1", "true", "yes", "on")


def _env_truthy(name: str) -> bool:
    return (os.environ.get(name) or "").strip().lower() in _TRUTHY


def load_config(path=None) -> dict:
    # 演示模式：固定读随包的 demo-config.json，且不接受 WEIBOCHATDESK_CONFIG
    # 指向别处（避免误把演示界面接到真实库）。
    demo_env = _env_truthy("WEIBOCHATDESK_DEMO")
    if demo_env:
        path = DEMO_CONFIG_PATH
    else:
        path = Path(path or os.environ.get("WEIBOCHATDESK_CONFIG", TOOL_ROOT / "config.json"))
    cfg = dict(DEFAULTS)
    try:
        cfg.update(json.loads(path.read_text(encoding="utf-8")))
    except FileNotFoundError:
        pass
    except Exception:
        # 配置损坏时用默认值继续（接口会返回「未配置」而不是崩溃）
        pass
    if demo_env:
        cfg["demo_mode"] = True
    demo = bool(cfg.get("demo_mode"))
    # 环境变量覆盖（便于临时调试）。演示模式忽略数据路径覆盖：
    # 否则 WEIBOCHATDESK_DB_PATH / MEDIA_ROOT 会把演示界面指到真实数据。
    if not demo:
        for k in ("db_path", "crawler_project_dir", "media_root"):
            v = os.environ.get("WEIBOCHATDESK_" + k.upper())
            if v:
                cfg[k] = v
    ob = os.environ.get("WEIBOCHATDESK_OPEN_BROWSER")
    if ob is not None and not demo:
        cfg["open_browser"] = ob not in ("0", "false", "False", "")
    if not cfg["db_path"] and cfg["crawler_project_dir"]:
        cfg["db_path"] = str(Path(cfg["crawler_project_dir"]) / "weibo_im.db")
    if not cfg["media_root"] and cfg["crawler_project_dir"]:
        cfg["media_root"] = str(Path(cfg["crawler_project_dir"]) / "media")
    # 相对路径按"工具根目录"解析（便携包解压到任意位置都能运行）
    for _k in ("db_path", "media_root", "profiles_dir", "read_state_db", "cache_root"):
        _v = str(cfg.get(_k) or "")
        if _v and not Path(_v).is_absolute():
            cfg[_k] = str((TOOL_ROOT / _v).resolve())
    # 画像目录：留空，由 backend/profiles.py 按同级/旧布局推导
    # （这里不能先填 <db 父父>/profiles，否则会覆盖旧布局的兼容逻辑）。
    cfg["cache_root"] = str(Path(cfg.get("cache_root") or DATA_DIR / "cache"))
    cfg["watched_gids"] = [int(g) for g in cfg.get("watched_gids") or []]
    return cfg


def get() -> dict:
    global _config
    if _config is None:
        _config = load_config()
        DATA_DIR.mkdir(parents=True, exist_ok=True)
    return _config


_weibo_ready = False


def import_weibo():
    """把现有爬虫项目的 weibo_im 包接入 sys.path 并初始化库路径。

    若未配置 crawler_project_dir，则使用随包内置的 weibo_im（便携分享包形态）。
    首次调用时自动建表（幂等），新用户开箱即可用。
    """
    global _weibo_ready
    cfg = get()
    # 内置依赖兜底：分享包形态下 weibo_im 随包放在工具根目录
    if str(TOOL_ROOT) not in sys.path:
        sys.path.insert(0, str(TOOL_ROOT))
    proj = cfg["crawler_project_dir"]
    if proj and proj not in sys.path:
        sys.path.insert(0, proj)
    import weibo_im.db as wdb
    wdb.set_db_path(cfg["db_path"])
    if not _weibo_ready:
        _weibo_ready = True
        try:
            wdb.init_db()
        except Exception:
            pass
    return wdb


def tls_verify() -> bool:
    """是否校验 HTTPS 证书（配置项 tls_verify，默认 True）。"""
    v = get().get("tls_verify", True)
    if isinstance(v, str):
        return v.strip().lower() not in ("0", "false", "no", "off", "")
    return bool(v)


def read_cookie(cfg: dict | None = None) -> tuple[str, str]:
    """读取微博 cookie。优先配置里的外置 cookie 文件，回落数据库。

    返回 (cookie, 来源说明)。cfg 传入时用这一份配置（启动自检与后台必须看同一份）。
    """
    explicit = cfg is not None
    cfg = cfg if explicit else get()
    env_path = Path(cfg.get("cookie_env_path") or "")
    if env_path and env_path.is_file():
        try:
            for line in env_path.read_text(encoding="utf-8", errors="ignore").splitlines():
                line = line.strip()
                if line.startswith("WEIBO_COOKIE"):
                    _, _, val = line.partition("=")
                    val = val.strip().strip('"').strip("'")
                    if val:
                        return val, "env"
        except Exception:
            pass
    if not explicit:
        wdb = import_weibo()
        return (wdb.get_cookie() or ""), "db"
    # 显式传入配置时，用同一份配置里的 db_path 读库
    dbp = str(cfg.get("db_path") or "").strip()
    if not dbp:
        return "", "db"
    try:
        import weibo_im.db as wdb2
        wdb2.set_db_path(dbp)
        try:
            wdb2._local.conn = None
        except Exception:
            pass
        return (wdb2.get_cookie() or ""), "db"
    except Exception:
        return "", "db"
