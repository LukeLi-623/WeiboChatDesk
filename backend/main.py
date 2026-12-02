# -*- coding: utf-8 -*-
"""WeiboChatDesk 本地服务：REST API + 浏览器 WebSocket 推送。

启动：python -m backend.main   （或双击 start.bat / start.command）
"""
from __future__ import annotations

import asyncio
import errno
import hashlib
import json
import logging
import mimetypes
import os
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import webbrowser
from contextlib import asynccontextmanager
from pathlib import Path
from urllib.parse import quote as urlquote, urljoin, urlparse

import requests
from starlette.applications import Starlette
from starlette.concurrency import run_in_threadpool
from starlette.datastructures import MutableHeaders
from starlette.middleware import Middleware
from starlette.responses import FileResponse, JSONResponse, Response, StreamingResponse
from starlette.routing import Mount, Route, WebSocketRoute
from starlette.staticfiles import StaticFiles
from starlette.websockets import WebSocket, WebSocketDisconnect

from . import aihelper, linkpreview, profiles, readstate, send, settings, store
from .imaging import heic_to_jpeg, is_heif
from .live import LiveClient
from .pipeline import CookieExpiredError, Pipeline

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s %(levelname)s %(name)s: %(message)s",
    datefmt="%H:%M:%S")
log = logging.getLogger("weibochatdesk")

CFG = settings.get()
DEMO = bool(CFG.get("demo_mode"))
FRONTEND_DIR = settings.FRONTEND_DIR
# 缓存/临时目录跟随配置（演示模式独立在 data/demo/cache，不碰真实缓存）
CACHE_DIR = Path(CFG.get("cache_root") or (settings.DATA_DIR / "cache"))
DATA_BASE = CACHE_DIR.parent
PROXY_CACHE = CACHE_DIR / "proxy"
VIDEO_CACHE = CACHE_DIR / "video"
# 超过这个时长的视频只流播、不落盘：15 分钟的片子 720P 就有 64MB，
# 一部 105 分钟的直接几百 MB，缓存目录会失控（本地工具没必要为此吃盘）。
VIDEO_CACHE_MAX_SECS = 600
AUDIO_CACHE = CACHE_DIR / "audio"
FFMPEG_BIN = shutil.which("ffmpeg") or ""
if not FFMPEG_BIN:
    # 分享包环境常没有系统 ffmpeg → 回落到 pip 包内置的静态二进制（AMR→MP3 语音转码用）
    try:
        import imageio_ffmpeg
        FFMPEG_BIN = imageio_ffmpeg.get_ffmpeg_exe()
    except Exception:
        FFMPEG_BIN = ""
QUOTE_CACHE: dict = {}
# 引用反查缓存：正/负结果分别设有效期。
#   * 负结果（未找到）10 分钟内会重试 —— 覆盖"外部进程回补了历史消息"的场景；
#   * 正结果 1 小时，且按群数据版本（store.quote_version）判失效 —— 覆盖实时/补抓/手动同步。
QUOTE_NEG_TTL = 600
QUOTE_POS_TTL = 3600
LINK_CACHE = CACHE_DIR / "links"
EMOTIONS_CACHE = CACHE_DIR / "emotions.json"


def quote_cache_key(gid: int, text: str, ts: int, excl: str | None, clipped: bool,
                    full_len: int = 0):
    """缓存标识必须覆盖完整引用内容：只取前 64 字会让"前 64 字相同、结尾不同"的
    两层引用复用同一个跳转目标（实测嵌套引用里出现过这种前缀碰撞）。
    这里用「收到的全文 + 真实长度」做 hash——前端最多给 300 字，长度用来区分
    「300 字处被我们截断」与「原文本就只有这么长」。"""
    raw = "%d\x00%s\x00%s" % (int(full_len or 0), "1" if clipped else "0", text or "")
    h = hashlib.sha1(raw.encode("utf-8")).hexdigest()[:20]
    return (int(gid), h, int(ts), excl or "")


def quote_cache_get(key, gid: int):
    """返回 (hit, value)。负结果过期 / 该群数据版本变了 → 视为未命中。"""
    ent = QUOTE_CACHE.get(key)
    if not ent:
        return False, None
    ttl = QUOTE_NEG_TTL if ent.get("neg") else QUOTE_POS_TTL
    if ent.get("ver") != store.quote_version(gid) or (time.time() - ent.get("at", 0)) > ttl:
        QUOTE_CACHE.pop(key, None)
        return False, None
    return True, ent.get("val")

EVENTS: asyncio.Queue | None = None
LOOP: asyncio.AbstractEventLoop | None = None
WS_CLIENTS: set[WebSocket] = set()
PIPELINE: Pipeline | None = None
LIVE: LiveClient | None = None
_STARTED_AT = int(time.time() * 1000)
_LAST_CONNECTED_MS = 0   # WS 上次在线时间（判断断线时长，决定是否需要历史接口补齐）
_WS_HOLD_UNTIL = 0.0     # 维护窗口：此前拒绝页面实时连接（见 /api/ws_kick）


# ── 事件桥 ───────────────────────────────────────────────────


def _emit_threadsafe(event: dict):
    loop = LOOP
    if loop and loop.is_running():
        loop.call_soon_threadsafe(_put_event, event)


def _put_event(event: dict):
    if EVENTS is not None:
        try:
            EVENTS.put_nowait(event)
        except Exception:
            pass


def _on_new_messages(pms: list[dict]):
    """Pipeline 回调（任意线程）：新消息入库 → 让主循环取富化对象广播。"""
    by: dict[int, list[str]] = {}
    for pm in pms:
        by.setdefault(pm["gid"], []).append(pm["mid"])
    for gid, mids in by.items():
        _emit_threadsafe({"type": "_fetch_new", "gid": gid, "mids": mids})


def _catchup_mode() -> str:
    """补抓策略。

    on_anomaly（默认）：只有「实时链路断过」才调用历史接口——
        启动时按心跳判断上次是否覆盖到最后一刻；WS 一断线重连就补；
        连续运行期间完全不碰历史接口，因此不会反复清空官方未读。
    always：启动、重连、每 sanity_poll_seconds 都补（消息完整优先，未读必清）。
    on_reconnect：旧策略，启动按心跳判断，重连只在断线≥60 秒时补。
    off：从不自动补，只能手动同步。
    """
    return (CFG.get("catchup_mode") or "on_anomaly").lower()


def _on_live_events(events: list[dict]):
    global _LAST_CONNECTED_MS
    for ev in events:
        if ev.get("type") == "live_status":
            st = ev.get("status") or {}
            _emit_threadsafe({"type": "status", "status": {**st,
                              "just_connected": ev.get("just_connected", False)}})
            c_at = int(st.get("connected_at") or 0)
            if ev.get("just_connected"):
                # 断线期间 WebSocket 不会把消息补回来，只能靠历史接口；
                # 历史接口会清空官方客户端的未读标识，所以只在「断过」时调用。
                mode = _catchup_mode()
                prev = _LAST_CONNECTED_MS
                gap_ms = (c_at - prev) if (prev and c_at) else 0
                _LAST_CONNECTED_MS = c_at or _LAST_CONNECTED_MS
                if mode == "off":
                    log.info("live 重连（catchup_mode=off，不补齐）")
                    continue
                if not prev:
                    # 本进程第一次连上：启动补抓已经处理过（或按心跳判定无需补）。
                    # 只有连上得太晚，才说明启动后有一段时间实时通道没在覆盖。
                    delay = (c_at - _STARTED_AT) if c_at else 0
                    if delay < 90 * 1000:
                        log.info("live 首次连接（启动后 %.1f 秒，不额外调用历史接口）",
                                 max(delay, 0) / 1000)
                        continue
                    why = f"首次连接晚于启动 {delay / 60000:.1f} 分钟"
                elif mode in ("always", "on_anomaly"):
                    why = f"断线重连（距上次连接 {gap_ms / 60000:.1f} 分钟）"
                elif gap_ms >= 60 * 1000:
                    why = f"断线重连（距上次连接 {gap_ms / 60000:.1f} 分钟，on_reconnect）"
                else:
                    log.info("live 重连成功（断线 %.0f 秒，未达补齐阈值，跳过历史接口）",
                             gap_ms / 1000)
                    continue
                log.info("live 需要补齐（%s，策略 %s）→ 后台执行", why, mode)
                for gid in CFG["watched_gids"]:
                    threading.Thread(target=_catchup_bg, args=(gid,),
                                     daemon=True, name=f"catchup-{gid}").start()
            elif st.get("connected") and c_at:
                _LAST_CONNECTED_MS = c_at


def _catchup_bg(gid: int, pages: int = 20):
    try:
        res = PIPELINE.catch_up(gid, pages)
        st = res.get("status") or "ok"
        if res.get("new"):
            log.info("catch-up gid=%s new=%d status=%s", gid, res["new"], st)
            _emit_threadsafe({"type": "sync", "gid": gid, "new": res["new"],
                              "status": st, "auto": True})
        elif st == "error":
            log.warning("catch-up gid=%s 失败: %s", gid, res.get("error"))
        elif st == "partial":
            log.warning("catch-up gid=%s 未补完: %s", gid, res.get("error"))
    except CookieExpiredError as e:
        log.warning("catch-up cookie expired: %s", e)
    except Exception as e:
        log.warning("catch-up error: %s", e)


# ── 后台任务 ─────────────────────────────────────────────────


async def _send_all(obj: dict):
    if not WS_CLIENTS:
        return
    data = json.dumps(obj, ensure_ascii=False)
    dead = []
    for ws in list(WS_CLIENTS):
        try:
            await ws.send_text(data)
        except Exception:
            dead.append(ws)
    for ws in dead:
        WS_CLIENTS.discard(ws)


async def _broadcaster():
    assert EVENTS is not None
    while True:
        ev = await EVENTS.get()
        typ = ev.get("type")
        if typ == "_fetch_new":
            # 撤回映射可能随本批推送变化（331 通知）：先失效缓存再取数据（查询廉价）
            store.invalidate_recall(ev["gid"])
            try:
                items = await run_in_threadpool(store.fetch_by_mids, ev["gid"], ev["mids"])
            except Exception as e:
                log.debug("fetch_by_mids: %s", e)
                items = []
            if items:
                log.info("push %d new msg(s) gid=%s", len(items), ev["gid"])
                await _send_all({"type": "messages", "gid": ev["gid"], "items": items,
                                 "live": True})
        elif typ in ("messages", "status", "read", "sync", "notice", "attitude"):
            await _send_all(ev)


async def _sanity_tick():
    """一次定时对账（仅 catchup_mode=always 真正执行）。

    on_anomaly / on_reconnect 下刻意不调用历史接口：fetch_messages 会清空
    官方客户端的未读标识，而连续运行的实时通道已经覆盖了这段时间。
    """
    if _catchup_mode() != "always":
        return
    for gid in CFG["watched_gids"]:
        try:
            res = await run_in_threadpool(PIPELINE.catch_up, gid, 5)
            if res.get("new"):
                log.info("sanity poll gid=%s new=%d", gid, res["new"])
        except Exception as e:
            log.debug("sanity poll gid=%s: %s", gid, e)


async def _sanity_poll():
    """定时对账循环（默认空转：只有 catchup_mode=always 才真跑）。"""
    interval = max(60, int(CFG.get("sanity_poll_seconds") or 300))
    while True:
        try:
            await asyncio.sleep(interval)
            await _sanity_tick()
        except asyncio.CancelledError:
            return


_MEDIA_WARNED = False


def _download_tick():
    global _MEDIA_WARNED
    cookie, _src = settings.read_cookie()
    media = getattr(PIPELINE, "wmedia", None)
    if media is None or not hasattr(media, "download_pending"):
        # 外部爬虫模块里没有下载实现：说清一次，别再静默
        if not _MEDIA_WARNED:
            _MEDIA_WARNED = True
            log.warning("媒体下载不可用：weibo_im.media 没有 download_pending（内部下载队列未启动）")
        return 0
    try:
        # 下载实现在 weibo_im/media.py（db 模块里没有 download_pending，
        # 旧代码调 PIPELINE.wdb.download_pending 每次都 AttributeError，
        # 被下面的 except 静默吞掉 → 内置队列从来没被消费过）。
        return media.download_pending(limit=6, cookie=cookie or "")
    except Exception as e:
        log.debug("download tick: %s", e)
        return 0


async def _media_worker():
    while True:
        try:
            await asyncio.sleep(20)
            if not CFG.get("download_media", True):
                continue
            await run_in_threadpool(_download_tick)
        except asyncio.CancelledError:
            return


async def _status_heartbeat():
    while True:
        try:
            await asyncio.sleep(25)
            if LIVE:
                await _send_all({"type": "status", "status": LIVE.snapshot()})
        except asyncio.CancelledError:
            return


COVERAGE_FILE = DATA_BASE / "live_coverage.json"


def _last_coverage_ms() -> int:
    """上次"实时覆盖"心跳时间（工具运行中每 60 秒落一次盘）。"""
    try:
        d = json.loads(COVERAGE_FILE.read_text(encoding="utf-8"))
        return int(d.get("ts") or 0)
    except Exception:
        return 0


async def _coverage_ticker():
    """运行期心跳：记录"刚刚还在实时覆盖"的时间点，供重启后判断是否需要历史接口补齐。"""
    while True:
        try:
            await asyncio.sleep(60)
            st = LIVE.snapshot() if LIVE else None
            if st and st.get("connected"):
                COVERAGE_FILE.write_text(
                    json.dumps({"ts": int(time.time() * 1000)}), encoding="utf-8")
        except asyncio.CancelledError:
            return
        except Exception:
            pass


def _startup_decision(gid: int, mode: str, now_ms: int, cov: int,
                      freshest: int, stale_ms: int) -> tuple[bool, str]:
    """启动时是否补抓。返回 (补不补, 原因文案)。

    优先级（高 → 低）：
      1. catchup_mode=always：总是补
      2. 库里有未完成的断点：必须续补（不能被「重启太快」吞掉）
      3. 库里没有任何已归档消息（边界=0，首次使用）：必须补。绝不能因为
         「刚收到一条实时推送，库内数据很新鲜」就跳过 —— 那正是空库第一次启动的
         典型场景，跳过会把边界清掉，之后手动同步只补最后一页（实测 206 条漏 156 条）
      4. 有运行期心跳：心跳新鲜=重启太快不补，否则补
      5. 无心跳（首次运行/旧版本）：退回用库内最新消息时间做保守判断
    """
    if mode == "always":
        return True, "catchup_mode=always"
    if PIPELINE is None:
        return True, "PIPELINE 未就绪"
    cursor = PIPELINE.cursor(gid)
    if PIPELINE.pending(gid):
        # 只要「补抓已开始但没补完」就必须续补，哪怕还没有翻页断点
        #（典型：第一页就写库失败 → 边界还在、断点没生成 → 快速重启不能跳过）
        if cursor is not None:
            return True, "上次补抓未完成，从断点 %s 继续" % cursor
        return True, "上次补抓未完成（边界 %s），按原边界重试" % PIPELINE.boundary(gid)
    if PIPELINE.boundary(gid) == 0:
        return True, "库里还没有任何已归档消息（首次补抓）"
    if cov:
        if now_ms - cov < stale_ms:
            return False, "工具 %d 秒前仍在实时覆盖，重启太快无缺口" % ((now_ms - cov) // 1000)
        return True, "上次覆盖在 %d 秒前，存在停机缺口" % ((now_ms - cov) // 1000)
    if freshest and now_ms - freshest < stale_ms:
        return False, "无心跳，库内数据 %d 秒前" % ((now_ms - freshest) // 1000)
    return True, "无心跳且库内数据较旧" if freshest else "无心跳（首次运行）"


async def _startup_catchup():
    await asyncio.sleep(2)
    mode = _catchup_mode()
    if mode == "off":
        # 不做补抓：启动时冻结的边界没有意义，解除它，免得以后手动同步
        # 还按旧边界一路往回翻（多打一批历史接口、多清一次未读）。
        for gid in CFG["watched_gids"]:
            try:
                # 有未完成的补抓（pending/断点）时保留进度：之后手动同步还能接着补；
                # 空库（边界=0）也保留：否则手动同步只能补最后一页
                if not PIPELINE.pending(gid) and PIPELINE.boundary(gid) != 0:
                    PIPELINE.release_boundary(gid)
            except Exception:
                pass
        log.info("startup catch-up 跳过（catchup_mode=off）")
        return
    now_ms = int(time.time() * 1000)
    for gid in CFG["watched_gids"]:
        try:
            stale_ms = int(CFG.get("catchup_stale_seconds") or 30) * 1000
            cov = _last_coverage_ms()
            # 没有心跳时才需要查库内最新时间（一次 DB 查询）
            freshest = 0 if cov else await run_in_threadpool(store.latest_ts, gid)
            go, why = _startup_decision(gid, mode, now_ms, cov, freshest, stale_ms)
            if not go:
                # 认定「重启太快、缺口可忽略」→ 一并解除冻结，避免以后
                # 每次补抓都按这个旧边界多翻页
                PIPELINE.release_boundary(gid)
                log.info("startup catch-up 跳过 gid=%s（%s）", gid, why)
                continue
            log.info("startup catch-up gid=%s（%s）", gid, why)
            res = await run_in_threadpool(PIPELINE.catch_up, gid, 20)
            log.info("startup catch-up gid=%s new=%s status=%s",
                     gid, res.get("new"), res.get("status"))
            # 补抓只写库、不经过实时推送，已打开的页面看不到这些消息（首次安装时
            # 页面几乎是空的）。这里主动广播一次，前端据此重新加载当前视图。
            n = int(res.get("new") or 0)
            if n:
                _emit_threadsafe({"type": "sync", "gid": gid, "new": n,
                                  "status": res.get("status") or "ok",
                                  "auto": True, "boot": True})
        except Exception as e:
            log.warning("startup catch-up gid=%s: %s", gid, e)


@asynccontextmanager
async def lifespan(app):
    global EVENTS, LOOP, PIPELINE, LIVE
    # 线程池扩容：图片流 / 外链预览等同步任务较多，默认 40 上限会把 quote_resolve 等
    # 短任务排到队尾（表现为"解析迟迟不出结果"）。读多写少的 sqlite 并发无碍。
    # 注意：必须在事件循环内设置（模块导入时无循环会抛错）。
    try:
        from anyio import to_thread as _anyio_to_thread
        _anyio_to_thread.current_default_thread_limiter().total_tokens = 160
        log.info("thread limiter 扩容至 160")
    except Exception as e:
        log.warning("thread limiter 扩容失败: %s", e)
    LOOP = asyncio.get_running_loop()
    EVENTS = asyncio.Queue()
    readstate.init()
    settings.import_weibo()
    # 老库补建搜索覆盖索引：大库上可能需要数秒，放后台线程，不挡启动；
    # 索引缺失时搜索照常可用（只是回主表扫描，慢一个数量级）。
    threading.Thread(target=store.ensure_search_index,
                     name="search-index", daemon=True).start()
    PIPELINE = Pipeline(CFG, on_new=_on_new_messages)
    if CFG.get("live_enabled", True) and not DEMO:
        LIVE = LiveClient(CFG, PIPELINE, on_events=_on_live_events)
        LIVE.start()
    else:
        log.info("实时连接已禁用（%s）", "演示模式" if DEMO else "live_enabled=false")
    tasks = [
        asyncio.create_task(_broadcaster(), name="broadcaster"),
        asyncio.create_task(_sanity_poll(), name="sanity"),
        asyncio.create_task(_media_worker(), name="media"),
        asyncio.create_task(_status_heartbeat(), name="status"),
    ]
    if not DEMO:
        tasks.append(asyncio.create_task(_startup_catchup(), name="startup-catchup"))
        tasks.append(asyncio.create_task(_coverage_ticker(), name="coverage"))
    log.info("WeiboChatDesk ready → %s",
             settings.access_url(CFG.get("host"), CFG.get("port") or 8766))
    log.info("catchup 策略：%s（on_anomaly=只有启动/断线才碰历史接口，不清未读）", _catchup_mode())
    yield
    if LIVE:
        LIVE.stop_flag.set()
    for t in tasks:
        t.cancel()


# ── HTTP API ─────────────────────────────────────────────────


def _int(params, key, default=None):
    v = params.get(key)
    if v in (None, "", "null"):
        return default
    try:
        return int(v)
    except (TypeError, ValueError):
        return default


def _gids_param(params):
    """解析查询作用域：gids=1,2（合并视图）优先，退回单群 gid。返回 int 或 list。"""
    raw = params.get("gids")
    if raw:
        try:
            lst = [int(x) for x in raw.split(",") if x.strip()]
        except (TypeError, ValueError):
            return 0
        return lst
    return _int(params, "gid")


async def idx(request):
    return FileResponse(FRONTEND_DIR / "index.html")


async def favicon(request):
    p = FRONTEND_DIR / "favicon.ico"
    if p.is_file():
        return FileResponse(p)
    return Response(status_code=204)


# 群主映射的兜底表：形如 {"<群 gid>": <群主 uid>}。
# 留空即可——正常情况下会通过 contacts.json 动态获取；
# 这里只是给「拉取失败也想显示群主标识」的用户一个手动补充的位置。
OWNERS_FALLBACK: dict = {}
_OWNERS = {"ts": 0.0, "data": {}}


def _fetch_owners() -> dict:
    """contacts.json → {gid: owner_id}（群主映射）。"""
    cookie, _src = settings.read_cookie()
    if not cookie:
        return {}
    session = PIPELINE.crawler.make_session(cookie)
    rows = PIPELINE.crawler.fetch_contacts(session)
    out = {}
    for r in rows or []:
        gid = r.get("gid") or r.get("id")
        oid = r.get("owner_id")
        if gid and oid:
            out[str(gid)] = int(oid)
    return out


def _owners_get() -> dict:
    """群主映射（6 小时缓存；失败回落静态表）。"""
    if DEMO:
        # 演示模式只读本地示例库：不请求 contacts.json（否则首屏会带 Cookie 出网）
        return {}
    if _OWNERS["data"] and time.time() - _OWNERS["ts"] < 6 * 3600:
        return _OWNERS["data"]
    try:
        data = _fetch_owners()
        if data:
            _OWNERS.update(ts=time.time(), data=data)
    except Exception as e:
        log.debug("owners fetch: %s", e)
    # 兜底仅在监控列表中时生效（分享包/新用户不会带上他人的群主映射）
    fb = {g: o for g, o in OWNERS_FALLBACK.items() if int(g) in CFG["watched_gids"]}
    return _OWNERS["data"] or fb


async def api_bootstrap(request):
    read = readstate.get_all()
    groups = []
    for gid in CFG["watched_gids"]:
        try:
            had_watermark = gid in read and read[gid] > 0
            ov = await run_in_threadpool(store.group_overview, gid,
                                         read.get(gid, 0) if had_watermark else 0)
            if not had_watermark and ov.get("last_ts"):
                # 首次使用：已读水位从“当前最新”开始，只提示今后的新消息
                new_ts = await run_in_threadpool(readstate.mark_read, gid, ov["last_ts"])
                read[gid] = new_ts
                ov["unread"] = 0
            groups.append(ov)
        except Exception as e:
            log.warning("overview %s: %s", gid, e)
            groups.append({"gid": gid, "name": str(gid), "error": str(e),
                           "unread": 0, "total": 0, "last_ts": 0, "preview": ""})
    ai = aihelper.ai_config()
    return JSONResponse({
        "groups": groups, "read": read,
        "demo": DEMO,
        "owners": await run_in_threadpool(_owners_get),
        "live": LIVE.snapshot() if LIVE else None,
        # 前端据此在 AI 面板里直接提示「未配置」，而不是等用户提交后才报错
        "ai": {"configured": bool(ai.get("configured")),
               "tavily": bool(ai.get("tavily_key")),
               "model": ai.get("model") or ""},
        # 发送能力（没有 cookie / 演示模式 / 未配置群时前端不显示输入框）
        "send": _send_info(),
        "server_time": int(time.time() * 1000), "started_at": _STARTED_AT,
    })


async def api_messages(request):
    p = request.query_params
    gids = _gids_param(p)
    if not gids:
        return JSONResponse({"error": "gid required"}, status_code=400)
    items = await run_in_threadpool(
        store.page, gids, _int(p, "before_ts"), _int(p, "before_id"),
        min(_int(p, "limit", 60) or 60, 300))
    return JSONResponse({"items": items})


async def api_newer(request):
    p = request.query_params
    gids = _gids_param(p)
    after_ts = _int(p, "after_ts", 0)
    after_id = _int(p, "after_id")
    if not gids:
        return JSONResponse({"error": "gid required"}, status_code=400)
    items = await run_in_threadpool(store.newer_than, gids, after_ts,
                                    min(_int(p, "limit", 200) or 200, 500), after_id)
    return JSONResponse({"items": items})


async def api_bymids(request):
    """按 mid 批量取消息（如撤回存档查看）。"""
    p = request.query_params
    mids = [m.strip() for m in (p.get("mids") or "").split(",") if m.strip()]
    items = await run_in_threadpool(store.by_mids, mids) if mids else []
    return JSONResponse({"items": items})


async def api_ws_kick(request):
    """断开全部页面的实时连接（可选：hold 秒数内拒绝重连）。

    用途：部署/维护后让页面刷新连接；测试"断线补齐"逻辑。
    """
    global _WS_HOLD_UNTIL
    p = request.query_params
    hold = min(max(_int(p, "hold", 0) or 0, 0), 300)
    if hold:
        _WS_HOLD_UNTIL = time.time() + hold
    dead = list(WS_CLIENTS)
    for ws in dead:
        try:
            await ws.close(code=1012)
        except Exception:
            pass
    WS_CLIENTS.difference_update(dead)
    return JSONResponse({"closed": len(dead), "hold_s": hold})


async def api_quote_resolve(request):
    """批量解析引用文本对应的原消息（作者 + 跳转目标）。

    POST {"gid":..,"items":[{"qid","text","ts","exclude_mid"},..]}
    → {"results": {qid: {"mid","sender_name","ts",..} | null}}
    """
    try:
        body = await request.json()
    except Exception:
        body = {}
    gid = int(body.get("gid") or 0)
    items = body.get("items") if isinstance(body.get("items"), list) else []
    results: dict = {}
    sem = asyncio.Semaphore(10)

    async def _one(it: dict):
        qid = str(it.get("qid") or "")
        raw_text = str(it.get("text") or "")
        full_text = str(it.get("full") or raw_text)   # 前端超过 300 时会把完整正文一起带上
        text = full_text[:200]
        ts = int(it.get("ts") or 0)
        excl = str(it.get("exclude_mid") or "") or None
        # 截断状态显式传入：前端 300 字截取、接口 200 字截取、微博自己的「…」，
        # 末尾没有省略号也可能已经是片段 —— 不能靠"看起来完整"去猜。
        full_len = int(it.get("qlen") or 0) or len(full_text)
        # 长度统一按"码点"算（Python len 与前端 Array.from 同口径），emoji 不会再被误判成截断
        clipped = bool(it.get("ell")) or full_len > len(text) or len(full_text) > len(text)
        # 每条引用各自所属群（合并时间线批量里会混有两个群的消息；批量 gid 仅作兜底）。
        # 用错群 gid 反查会把隔壁群同文消息当成原消息（作者/跳转全错）。
        g_it = int(it.get("gid") or 0) or gid
        if not qid or not g_it or not text.strip() or not ts:
            return qid, None
        key = quote_cache_key(g_it, full_text, ts, excl, clipped, full_len)
        hit, val = quote_cache_get(key, g_it)
        if hit:
            return qid, val
        async with sem:
            ver = store.quote_version(g_it)
            try:
                origin = await run_in_threadpool(
                    store.resolve_quote_origin, g_it, text, ts, excl, clipped)
                err = None
            except Exception:
                log.exception("quote resolve failed (gid=%s)", g_it)
                origin, err = None, "db"
        if err:
            # 数据库异常 ≠ 查无结果：必须让前端知道（不写缓存、保持可重试），
            # 否则一次抖动会把这条引用永久标成「未找到」。
            return qid, {"error": err}
        if store.quote_version(g_it) == ver:
            # 计算期间该群又进了新消息（或缓存被清）→ 结果可能已过时，不落缓存。
            if len(QUOTE_CACHE) > 30000:
                QUOTE_CACHE.clear()
            QUOTE_CACHE[key] = {"val": origin, "ver": ver,
                                "at": time.time(), "neg": origin is None}
        return qid, origin

    for qid, origin in await asyncio.gather(*[_one(it) for it in items[:60] if isinstance(it, dict)]):
        results[qid] = origin
    return JSONResponse({"results": results})


async def api_around(request):
    p = request.query_params
    gids, mid = _gids_param(p), p.get("mid")
    if not gids or not mid:
        return JSONResponse({"error": "gid & mid required"}, status_code=400)
    res = await run_in_threadpool(store.around, gids, mid,
                                  _int(p, "before", 30) or 30, _int(p, "after", 30) or 30)
    return JSONResponse(res)


async def api_day(request):
    p = request.query_params
    gids, date = _gids_param(p), p.get("date")
    if not gids or not date:
        return JSONResponse({"error": "gid & date required"}, status_code=400)
    res = await run_in_threadpool(store.day, gids, date, _int(p, "limit", 500) or 500)
    return JSONResponse(res)


async def api_search(request):
    p = request.query_params
    q = p.get("q") or ""
    gid = _gids_param(p)
    sender_id = _int(p, "sender_id")
    ts_from = _int(p, "from")
    ts_to = _int(p, "to")
    if not q.strip() and not sender_id and not ts_from and not ts_to:
        return JSONResponse({"items": []})
    limit = min(_int(p, "limit", 50) or 50, 200)
    order = (p.get("order") or "desc").lower()
    if order not in ("asc", "desc"):
        order = "desc"
    cursor_ts = _int(p, "cursor_ts")       # 继续翻页的游标（配合 cursor_id 处理同毫秒）
    cursor_id = _int(p, "cursor_id")
    items = await run_in_threadpool(store.search, gid, q, sender_id, ts_from, ts_to,
                                    limit, order, cursor_ts, cursor_id)
    return JSONResponse({"items": items})


async def api_members(request):
    gid = _int(request.query_params, "gid")
    if not gid:
        return JSONResponse({"error": "gid required"}, status_code=400)
    items = await run_in_threadpool(store.members, gid)
    return JSONResponse({"items": items})


async def api_stats(request):
    gid = _int(request.query_params, "gid")
    if not gid:
        return JSONResponse({"error": "gid required"}, status_code=400)
    data = await run_in_threadpool(store.stats, gid)
    return JSONResponse(data)


# ── 人物档案（profiles/<uid>.md 画像档案）──────────────────────────

def _conc_payload(uid, conc_map: dict, names: dict) -> dict:
    """浓度：近 30 天各群发言占比。{total, items:[{gid,name,count,pct}]}"""
    if not str(uid).isdigit():
        return {"total": 0, "items": []}
    counts = conc_map.get(int(uid))
    if not counts:
        return {"total": 0, "items": []}
    total = sum(counts.values())
    items = [{"gid": gid, "name": names.get(gid, str(gid)), "count": c,
              "pct": round(c * 100.0 / total)}
             for gid, c in sorted(counts.items(), key=lambda x: -x[1])]
    return {"total": total, "items": items}


async def api_profiles(request):
    items = await run_in_threadpool(profiles.list_profiles)
    info = await run_in_threadpool(profiles.status)
    uids = [it["uid"] for it in items]
    avs = await run_in_threadpool(store.avatars_for, uids)
    conc = await run_in_threadpool(store.concentration_for, uids)
    names = await run_in_threadpool(store.group_names)
    for it in items:
        it["avatar"] = avs.get(int(it["uid"]), "") if str(it["uid"]).isdigit() else ""
        it["conc"] = _conc_payload(it["uid"], conc, names)
        it.pop("sections", None)   # 列表接口只给摘要
    return JSONResponse({"items": items, "total": len(items), **info})


async def api_profile(request):
    uid = (request.query_params.get("uid") or "").strip()
    if not uid.isdigit():
        return JSONResponse({"error": "uid required"}, status_code=400)
    data = await run_in_threadpool(profiles.get_profile, uid)
    if not data:
        return JSONResponse({"error": "not found"}, status_code=404)
    # 浓度按「全部档案 uid」计算（与 /api/profiles 共用同一缓存键，避免单 uid 重复扫描）
    all_items = await run_in_threadpool(profiles.list_profiles)
    all_uids = [it["uid"] for it in all_items]
    avs, conc, names = await asyncio.gather(
        run_in_threadpool(store.avatars_for, [uid]),
        run_in_threadpool(store.concentration_for, all_uids),
        run_in_threadpool(store.group_names),
    )
    data["avatar"] = avs.get(int(uid), "")
    data["conc"] = _conc_payload(uid, conc, names)
    return JSONResponse(data)


async def api_senders(request):
    gid = _int(request.query_params, "gid")
    if not gid:
        return JSONResponse({"error": "gid required"}, status_code=400)
    items = await run_in_threadpool(store.recent_senders, gid)
    return JSONResponse({"items": items})


async def api_read(request):
    try:
        body = await request.json()
    except Exception:
        body = {}
    gid, ts = body.get("gid"), body.get("ts")
    if not gid:
        return JSONResponse({"error": "gid required"}, status_code=400)
    new_ts = await run_in_threadpool(readstate.mark_read, int(gid),
                                     int(ts) if ts else None)
    _put_event({"type": "read", "gid": int(gid), "ts": new_ts})
    return JSONResponse({"gid": int(gid), "ts": new_ts})


async def api_sync(request):
    """手动「立即同步」：对每个群做一次补抓，逐群返回真实结果。

    每个结果带 status（ok / partial / error），前端据此显示
    「新增 N 条」「补了一部分，还没补完」「同步失败」，不再把失败显示成成功。
    """
    if DEMO:
        # 演示模式不持有 cookie，也不连微博：明确告诉用户这是示例数据
        return JSONResponse({
            "demo": True, "results": [], "ok": True, "partial": False, "failed": False,
            "message": "演示模式：当前是本机示例数据，不会连接微博或同步新消息。",
        })
    gids = list(CFG["watched_gids"])
    try:
        body = await request.json()
        if body.get("gid"):
            gids = [int(body["gid"])]
    except Exception:
        pass
    results = []
    for gid in gids:
        try:
            res = await run_in_threadpool(PIPELINE.catch_up, gid, 50)
            results.append(res)
        except CookieExpiredError as e:
            results.append({"gid": gid, "new": 0, "status": "error",
                            "partial": False, "error": str(e)})
        except Exception as e:
            results.append({"gid": gid, "new": 0, "status": "error",
                            "partial": False, "error": f"{type(e).__name__}: {e}"})
    return JSONResponse({
        "results": results,
        "ok": all((r.get("status") or "ok") == "ok" for r in results),
        "partial": any(r.get("status") == "partial" for r in results),
        "failed": any(r.get("status") == "error" for r in results),
    })


def _send_info() -> dict:
    """发送能力（前端据此显示/隐藏输入框、给出上限提示）。"""
    st = LIVE.snapshot() if LIVE else {}
    return {
        "enabled": bool(CFG.get("send_enabled", True)) and bool(CFG["watched_gids"]),
        "own_uid": int(st.get("own_uid") or 0) if st else 0,
        "own_name": (st.get("own_name") or "") if st else "",
        "max_image": send.MAX_IMAGE,
        "max_file": send.MAX_FILE,
        "max_video": send.MAX_VIDEO,
        "max_video_secs": send.MAX_VIDEO_SECS,
    }


def _send_origin_ok(request) -> bool:
    """只接受本页面发起的写请求（防别的网页 CSRF 调本地端口）。

    浏览器跨站 POST 一定带 Origin；同源页面/命令行工具可能不带，缺省放行。
    """
    origin = request.headers.get("origin") or ""
    if not origin:
        return True
    try:
        host = urlparse(origin).hostname or ""
    except Exception:
        return False
    if host not in ("127.0.0.1", "localhost", "[::1]", "::1"):
        return False
    return True


def _remember_sent(raw: dict, gid: int) -> tuple[dict | None, dict]:
    """把刚发出去的消息按正常 Pipeline 路径归档，并返回 (item, 归档状态)。

    发送成功（上游已确认）≠ 本地归档成功：写库/解析失败时保留补抓边界，接口仍然
    报 ok（消息确实发出去了），但用 archived=False / archive_pending=True 让前台
    提示「本地归档待补」，不能把它显示成可重发的发送失败。
    """
    mid = send.sent_mid(raw)
    status = {"archived": False, "pending": False, "error": None}
    if not mid:
        status["error"] = "发送响应缺少消息 ID"
        return None, status
    if int(gid) not in CFG["watched_gids"]:
        return None, status       # 不在监控列表的群不写本地库（界面也不会展示）
    try:
        rep = PIPELINE.archive_sent(raw, int(gid), mid)
    except Exception as e:
        log.warning("remember sent mid=%s: %s", mid, e)
        item = None
        try:
            items = store.fetch_by_mids(int(gid), [mid])
            item = items[0] if items else None
        except Exception:
            pass
        if item:
            status["archived"] = True
            return item, status
        status["pending"] = True
        status["error"] = f"{type(e).__name__}: {e}"
        try:
            PIPELINE.mark_incomplete(int(gid), int(mid) - 1,
                                     why="发送成功但本地归档异常")
        except Exception:
            pass
        return None, status
    item = None
    if rep.get("archived"):
        try:
            items = store.fetch_by_mids(int(gid), [mid])
            item = items[0] if items else None
        except Exception as e:
            log.debug("fetch sent mid=%s: %s", mid, e)
    status["archived"] = bool(rep.get("archived"))
    status["pending"] = not status["archived"]
    status["error"] = rep.get("error")
    return item, status


def _sent_payload(raw: dict, item: dict | None, status: dict, **extra) -> dict:
    out = {"ok": True, "mid": send.sent_mid(raw), "item": item,
           "archived": bool(status.get("archived")),
           "archive_pending": bool(status.get("pending")),
           "archive_error": status.get("error")}
    out.update(extra)
    return out


def _send_error(e: Exception) -> JSONResponse:
    if isinstance(e, send.CookieExpiredError):
        return JSONResponse({"error": str(e), "code": e.code}, status_code=401)
    if isinstance(e, send.UnsupportedFile):
        return JSONResponse({"error": str(e), "code": e.code}, status_code=400)
    if isinstance(e, send.SendError):
        return JSONResponse({"error": str(e), "code": e.code}, status_code=502)
    log.exception("send failed")
    return JSONResponse({"error": f"发送失败：{type(e).__name__}: {e}"}, status_code=500)


async def api_send_text(request):
    """发文字/表情：POST {gid, text} → 微博 → 落库 → 推给页面。"""
    if not _send_origin_ok(request):
        return JSONResponse({"error": "forbidden"}, status_code=403)
    if not CFG.get("send_enabled", True):
        return JSONResponse({"error": "当前配置下发送功能已关闭", "code": "disabled"},
                            status_code=403)
    try:
        body = await request.json()
    except Exception:
        body = {}
    try:
        gid = int(body.get("gid") or 0)
    except Exception:
        gid = 0
    text = str(body.get("text") or "")
    if not gid:
        return JSONResponse({"error": "gid required"}, status_code=400)
    try:
        raw = await run_in_threadpool(send.send_group_text, gid, text)
    except Exception as e:
        return _send_error(e)
    item, arch = _remember_sent(raw, gid)
    # 入库成功时 Pipeline 的 on_new 已经统一广播过；重复回推走 INSERT OR IGNORE，
    # 这里不再补发 _fetch_new，避免同一条消息被广播两次。
    return JSONResponse(_sent_payload(raw, item, arch))


async def api_send_upload(request):
    """发图片/文件/视频：原始字节流上传（?gid=&name=&kind=auto）。

    用裸 body 而不是 multipart：Starlette 的表单解析对单个 part 有大小上限，
    而这里要支持 100MB 的视频；同时便于前端用 XHR 显示上传进度。
    """
    if not _send_origin_ok(request):
        return JSONResponse({"error": "forbidden"}, status_code=403)
    if not CFG.get("send_enabled", True):
        return JSONResponse({"error": "当前配置下发送功能已关闭", "code": "disabled"},
                            status_code=403)
    try:
        gid = int(request.query_params.get("gid") or 0)
    except Exception:
        gid = 0
    if not gid:
        return JSONResponse({"error": "gid required"}, status_code=400)
    name = (request.query_params.get("name") or "file").strip()
    name = re.sub(r"""[\\/:*?"<>|
\n]""", "_", name).strip()[:180] or "file"
    kind = (request.query_params.get("kind") or "auto").lower()
    if kind not in ("auto", "image", "file", "video"):
        kind = "auto"

    tmpdir = DATA_BASE / "tmp"
    tmpdir.mkdir(parents=True, exist_ok=True)
    suffix = Path(name).suffix[:12]
    fd, tmp_path = tempfile.mkstemp(prefix="wcd-upload-", suffix=suffix, dir=str(tmpdir))
    total = 0
    limit = send.MAX_FILE
    try:
        with os.fdopen(fd, "wb") as f:
            async for chunk in request.stream():
                total += len(chunk)
                if total > limit:
                    raise send.UnsupportedFile(f"文件不能超过 {limit // (1024 * 1024)}MB")
                f.write(chunk)
        if not total:
            raise send.SendError("空文件，没有可发送的内容")
        # 单独建一个工作目录、文件名保持原样：微博按文件名展示文件卡片，
        # 之前用「pid-时间戳-名字」会把这个前缀也显示给群友。
        jobdir = tempfile.mkdtemp(prefix="wcd-job-", dir=str(tmpdir))
        upload_path = os.path.join(jobdir, name)
        os.replace(tmp_path, upload_path)
        try:
            raw, meta = await run_in_threadpool(
                send.send_group_media, gid, upload_path, kind, None, name)
        finally:
            shutil.rmtree(jobdir, ignore_errors=True)
    except Exception as e:
        try:
            os.remove(tmp_path)
        except OSError:
            pass
        return _send_error(e)

    item, arch = _remember_sent(raw, gid)
    return JSONResponse(_sent_payload(raw, item, arch, kind=meta.get("kind"),
                                      name=meta.get("name"), size=meta.get("size")))


async def api_send_info(request):
    return JSONResponse(_send_info())


async def api_status(request):
    return JSONResponse({
        "live": LIVE.snapshot() if LIVE else None,
        "server_time": int(time.time() * 1000),
        "uptime_s": int((time.time() * 1000 - _STARTED_AT) / 1000),
        "watched_gids": CFG["watched_gids"],
    })


# ── 媒体文件与代理 ───────────────────────────────────────────

# 浏览器能直接展示、不需要落盘的类型：PDF 查看器 / HTML / 纯文本 / 图片 / 音视频。
# 其余（zip、epub、office、apk…）一律 attachment 下载 —— 否则 Chrome 会先开一个
# 空白标签页再关掉，看起来就是「闪一下」。
_INLINE_FILE_EXTS = {
    ".pdf", ".html", ".htm", ".xhtml", ".txt", ".md", ".markdown", ".log",
    ".json", ".jsonl", ".xml", ".svg", ".png", ".jpg", ".jpeg", ".gif",
    ".webp", ".bmp", ".ico", ".mp3", ".wav", ".ogg", ".m4a", ".flac",
    ".mp4", ".webm", ".m4v", ".mov",
}
_BAD_FILENAME_CHARS = re.compile(r'[\x00-\x1f\x7f"\\/:*?<>|]')

# 浏览器会按「主动文档」解析的类型：HTML/XHTML/SVG/XML 都能执行脚本、提交表单
# 或加载外部资源。文件预览必须隔离到不透明源（sandbox，且不授予脚本/同源），
# 只保留静态排版需要的行内样式与 data: 图片。
_ACTIVE_DOC_MEDIA_TYPES = frozenset({
    "text/html", "application/xhtml+xml", "image/svg+xml",
    "text/xml", "application/xml", "application/rss+xml",
    "application/atom+xml", "application/xslt+xml", "text/xsl",
})
_ACTIVE_DOC_EXTS = frozenset({".html", ".htm", ".xhtml", ".svg", ".xml", ".xsl", ".xslt"})
_ACTIVE_DOC_CSP = (
    "sandbox; default-src 'none'; script-src 'none'; object-src 'none'; "
    "connect-src 'none'; form-action 'none'; base-uri 'none'; "
    "style-src 'unsafe-inline'; img-src data:; font-src data:"
)


def _is_active_doc_response(ctype: str, name: str = "", target: Path | None = None) -> bool:
    """根据响应 MIME 和文件名/路径判断是否需要文档隔离。

    对无法确定类型的二进制内容一律加隔离头，避免依据有限的文件头推测类型。
    已知安全的 PDF、普通图片、音视频和文本保留原有预览行为。
    """
    mt = (ctype or "").split(";", 1)[0].strip().lower()
    if (mt in _ACTIVE_DOC_MEDIA_TYPES or mt.endswith("+xml")
            or mt in ("", "application/octet-stream", "binary/octet-stream",
                      "application/binary")):
        return True
    exts = []
    if name:
        exts.append(Path(name).suffix.lower())
    if target is not None:
        exts.append(target.suffix.lower())
    return any(ext in _ACTIVE_DOC_EXTS for ext in exts)


def _media_security_headers(ctype: str, name: str = "", target: Path | None = None) -> dict:
    """媒体响应的防御头：所有代理/本地媒体都 nosniff，主动文档再加严格 CSP。"""
    headers = {"X-Content-Type-Options": "nosniff"}
    if _is_active_doc_response(ctype, name=name, target=target):
        headers["Content-Security-Policy"] = _ACTIVE_DOC_CSP
    return headers


def _safe_download_name(name: str) -> str:
    """只留文件名部分，去掉路径分隔符和 Windows 不允许的字符。"""
    name = str(name or "").replace("\\", "/").rsplit("/", 1)[-1]
    name = _BAD_FILENAME_CHARS.sub("_", name).strip(" .")
    if not name:
        name = "download"
    if len(name) > 180:                 # 留出扩展名，避免超出文件系统上限
        stem, ext = os.path.splitext(name)
        name = stem[:180 - len(ext)] + ext
    return name


def _file_response_headers(name: str) -> dict:
    """文件消息的响应头：原名 + 浏览器可直接看的内联类型。

    `filename*` 传 UTF-8 原名（中文群文件名基本都是中文），`filename` 给一个
    ASCII 兜底；没有它时 Chrome 要么拿落盘路径（可能是 fid.bin）当文件名，
    要么把上游 URL 编码留下的 `+` 原样保存下来。
    """
    name = _safe_download_name(name)
    ext = Path(name).suffix.lower()
    disposition = "inline" if ext in _INLINE_FILE_EXTS else "attachment"
    ascii_name = name.encode("ascii", "ignore").decode("ascii").strip() or ("file" + ext)
    ascii_name = ascii_name.replace('"', "'")
    # 中文名 encode 后可能只剩 "_.zip" 这种空壳；给不懂 filename* 的客户端一个体面兜底
    if not os.path.splitext(ascii_name)[0].strip(" _.-"):
        ascii_name = "download" + ext
    return {
        "Content-Disposition": "%s; filename=\"%s\"; filename*=UTF-8''%s"
                               % (disposition, ascii_name, urlquote(name, safe="")),
        "X-Content-Type-Options": "nosniff",
    }


async def media_file(request):
    rel = request.path_params.get("path") or ""
    root = Path(CFG["media_root"]).resolve()
    try:
        target = (root / rel).resolve()
        target.relative_to(root)
    except Exception:
        return Response(status_code=404)
    if not target.is_file():
        return Response(status_code=404)
    ctype, _ = mimetypes.guess_type(str(target))
    name = request.query_params.get("name") or ""
    if name:
        # 落盘名可能是 fid.bin（下载时没拿到扩展名），类型要以消息里的原名为准；
        # 否则一个 .md 会被按 octet-stream 处理，点了只会触发下载。
        ctype = mimetypes.guess_type(name)[0] or ctype
    ctype = ctype or "application/octet-stream"
    # 安全头按实际 MIME、落盘扩展名和名字扩展名综合判断，
    # 不能因为调用方省略 name 就绕过主动文档隔离。
    headers = _media_security_headers(ctype, name=name, target=target)
    if name:
        headers.update(_file_response_headers(name))
    return FileResponse(target, media_type=ctype, headers=headers)


_PROXY_ALLOW = ("sinaimg.cn", "sina.com.cn", "sina.com", "weibo.com", "weibo.cn",
                "sinajs.cn", "weibocdn.com", "image.storage.weibo.com",
                "qpic.cn")   # 微信公众号文章封面/配图（mmbiz.qpic.cn）

# 需要、也有权收到微博 Cookie 的主机（接口 + 聊天媒体）。图床/CDN
# （sinaimg / sinajs / weibocdn / qpic）不需要登录态，带上就等于把 Cookie
# 发给第三方图床 —— 旧实现给「所有允许访问的目标」都加了 Cookie。
_CRED_ALLOW = ("api.weibo.com", "upload.api.weibo.com", "weibo.com", "weibo.cn")


def _host_match(host: str, suffixes) -> bool:
    host = (host or "").lower()
    # 只认「相等」或「子域」：不能写 host.endswith(s)，否则 notweibo.com 也会命中
    return any(host == s or host.endswith("." + s) for s in suffixes)


def _proxy_allowed(u: str) -> bool:
    try:
        p = urlparse(u)
        if p.scheme not in ("http", "https"):
            return False
        return _host_match(p.hostname or "", _PROXY_ALLOW)
    except Exception:
        return False


def _cred_allowed(host: str, scheme: str = "https") -> bool:
    """该目标是否应当收到微博 Cookie：必须是 https，且主机在凭证白名单里。

    http 一律不发——明文传输的 Cookie 等于公开登录态。
    """
    return (scheme or "").lower() == "https" and _host_match(host, _CRED_ALLOW)


_PROXY_MAX_REDIRECTS = 4


def _proxy_open(u: str, extra: dict | None = None):
    """发起上游流式请求，返回 (resp, ctype)。extra 用来追加 Range 等请求头。

    * 默认校验证书（`settings.tls_verify()`，旧实现是 verify=False）
    * Cookie 只发给明确需要凭证的主机（`_CRED_ALLOW`）
    * 手动跟随重定向：每一跳都重新校验白名单与凭证归属。requests 自动跟随
      重定向时不会剥掉手写的 Cookie 头，等于把登录态转给了跳转目标。
    """
    for _hop in range(_PROXY_MAX_REDIRECTS + 1):
        parsed = urlparse(u)
        host = (parsed.hostname or "").lower()
        # 微信图床（mmbiz.qpic.cn）有防盗链：带 weibo 的 Referer 会返回
        # 「此图片来自微信公众平台，未经允许不可引用」占位图；换成公众号域即可拿原图。
        referer = "https://mp.weixin.qq.com/" if host.endswith("qpic.cn") else "https://weibo.com/"
        headers = {"User-Agent": ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
                                  "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"),
                   "Referer": referer}
        if _cred_allowed(host, parsed.scheme):
            cookie, _ = settings.read_cookie()
            if cookie:
                headers["Cookie"] = cookie
        if extra:
            headers.update({k: v for k, v in extra.items() if v})
        r = requests.get(u, headers=headers, timeout=25,
                         verify=settings.tls_verify(), stream=True,
                         allow_redirects=False)
        loc = r.headers.get("Location") if r.status_code in (301, 302, 303, 307, 308) else None
        if loc:
            try:
                r.close()
            except Exception:
                pass
            nxt = urljoin(u, loc)
            if not _proxy_allowed(nxt):
                raise ValueError(f"redirect to disallowed host: {urlparse(nxt).hostname}")
            u = nxt
            continue
        r.raise_for_status()
        return r, (r.headers.get("Content-Type") or "application/octet-stream")
    raise ValueError("too many redirects")


def _proxy_cache_find(sub: Path, key: str):
    if not sub.is_dir():
        return None
    files = [f for f in sub.iterdir()
             if f.name.startswith(key) and f.is_file() and f.stat().st_size > 0]
    if not files:
        return None
    # 同一 key 可能同时存在旧 .bin（HEIC 原样缓存）与新 .jpg（转码后）：优先 .jpg，其余清掉
    files.sort(key=lambda f: (f.suffix.lower() != ".jpg", f.name))
    keep = files[0]
    for f in files[1:]:
        try:
            f.unlink()
        except Exception:
            pass
    return keep


def _proxy_cache_save(sub: Path, key: str, ext: str, data: bytes) -> Path:
    sub.mkdir(parents=True, exist_ok=True)
    p = sub / (key + ext)
    p.write_bytes(data)
    return p


def _file_head(p: Path, n: int = 16) -> bytes:
    try:
        with open(p, "rb") as fh:
            return fh.read(n)
    except Exception:
        return b""


def _take_first(it):
    try:
        return next(it)
    except StopIteration:
        return b""


def _is_msget_image(u: str) -> bool:
    """微博聊天图片原图（可能是 iPhone HEIC）。"""
    return "upload.api.weibo.com/2/mss/msget" in u and "imageType=origin" in u


async def api_proxy(request):
    if DEMO:
        return JSONResponse({"error": "演示模式不访问外部网络", "demo": True}, status_code=403)
    u = request.query_params.get("u")
    if not u or not _proxy_allowed(u):
        return JSONResponse({"error": "url not allowed"}, status_code=400)
    # 文件消息走这里时带 name：响应头用原始文件名（见 _file_response_headers）
    name = request.query_params.get("name") or ""
    dl_headers = _file_response_headers(name) if name else {}
    key = hashlib.sha1(u.encode("utf-8")).hexdigest()
    sub = PROXY_CACHE / key[:2]
    cached = _proxy_cache_find(sub, key)
    if cached:
        # 旧缓存可能把 iPhone 原图存成了 .bin（HEIC）：浏览器解不了 → 转 JPEG 并替换
        if cached.suffix.lower() in (".bin", ".jpg", ".jpeg") and _file_head(cached)[4:8] == b"ftyp":
            data = await run_in_threadpool(cached.read_bytes)
            jpg = await run_in_threadpool(heic_to_jpeg, data)
            if jpg:
                newp = await run_in_threadpool(_proxy_cache_save, sub, key, ".jpg", jpg)
                try:
                    cached.unlink(missing_ok=True)
                except Exception:
                    pass
                return FileResponse(
                    newp, media_type="image/jpeg",
                    headers={"Cache-Control": "max-age=86400",
                             **_media_security_headers("image/jpeg", name=name, target=newp),
                             **dl_headers})
        ctype = mimetypes.guess_type(cached.name)[0] or "application/octet-stream"
        return FileResponse(
            cached, media_type=ctype,
            headers={"Cache-Control": "max-age=86400",
                     **_media_security_headers(ctype, name=name, target=cached),
                     **dl_headers})
    try:
        r, ctype = await run_in_threadpool(_proxy_open, u)
    except Exception as e:
        log.debug("proxy fetch %s: %s", u[:120], e)
        return Response(status_code=502)
    total = r.headers.get("Content-Length")
    it = r.iter_content(65536)
    first = await run_in_threadpool(_take_first, it)

    # 聊天图片原图若是 HEIC（iPhone），Chromium 无法解码 → 收全后转 JPEG 再下发
    if _is_msget_image(u) and is_heif(first or b""):
        def gen_heic():
            buf = [first]
            try:
                for ch in it:
                    buf.append(ch)
            finally:
                r.close()
            data = b"".join(buf)
            jpg = heic_to_jpeg(data)
            if jpg:
                try:
                    _proxy_cache_save(sub, key, ".jpg", jpg)
                except Exception:
                    pass
                yield jpg
            else:                       # 转码失败：原样返回，避免彻底看不到
                try:
                    _proxy_cache_save(sub, key, ".bin", data)
                except Exception:
                    pass
                yield data
        return StreamingResponse(gen_heic(), media_type="image/jpeg",
                                 headers={"Cache-Control": "max-age=86400",
                                          **_media_security_headers("image/jpeg", name=name),
                                          **dl_headers})

    def gen():
        # 流式转发给浏览器（大图可显示真实下载进度）；完整下载后才落缓存
        buf = [first]
        done = False
        try:
            if first:
                yield first
            for chunk in it:
                buf.append(chunk)
                yield chunk
            done = True
        finally:
            r.close()
            if done:
                try:
                    _proxy_cache_save(sub, key, mimetypes.guess_extension(ctype.split(";")[0].strip()) or ".bin",
                                      b"".join(buf))
                except Exception:
                    pass

    hdrs = {"Cache-Control": "max-age=86400",
            **_media_security_headers(ctype, name=name),
            **dl_headers}
    if total:
        hdrs["Content-Length"] = total
    return StreamingResponse(gen(), media_type=ctype, headers=hdrs)


def _video_url_allowed(u: str) -> bool:
    if u.startswith("https://upload.api.weibo.com/2/mss/msget?"):
        return True
    try:
        p = urlparse(u)
    except Exception:
        return False
    # 微博视频 CDN：常态是 f.video.weibocdn.com；地区受限的视频会换到
    # locallimit.us.sinaimg.cn 这类 sinaimg 主机（实测同样是 206 video/mp4）。
    return (p.scheme in ("http", "https")
            and _host_match(p.hostname or "", ("weibocdn.com", "sinaimg.cn"))
            and p.path.lower().endswith(".mp4"))


def _video_cache_key(u: str) -> str:
    """视频 CDN URL 带 Expires/ssig（每次解析都变）：按 path+label 归一化，避免缓存碎片。"""
    try:
        p = urlparse(u)
        if _host_match(p.hostname or "", ("weibocdn.com", "sinaimg.cn")):
            label = ""
            for part in p.query.split("&"):
                if part.startswith("label="):
                    label = part[6:]
                    break
            return hashlib.sha1((p.path + "|" + label).encode("utf-8")).hexdigest()
    except Exception:
        pass
    return hashlib.sha1(u.encode("utf-8")).hexdigest()


async def api_video(request):
    """视频流式代理（weibo msget / 视频 CDN mp4）。

    - 未缓存：直接流式转发（边下边播），同时落盘；完整下载后转为本地缓存。
    - 已缓存：FileResponse（支持 Range → 可拖动进度条）。
    仅允许 upload.api.weibo.com 的 msget 地址与 f.video.weibocdn.com 的 mp4
    （原博视频、分享的微博视频）。`oid=` 形式用于分享视频：库里的 CDN 地址
    是发送当时的签名（一两天后 403），播放时按 oid 重新解析。
    """
    u = request.query_params.get("u") or ""
    oid = (request.query_params.get("oid") or "").strip()
    q = (request.query_params.get("q") or "").strip().lower()
    dur = 0.0
    if DEMO:
        return JSONResponse({"error": "演示模式不访问外部网络", "demo": True}, status_code=403)
    if not u and oid:
        # 分享的微博视频（链接卡片）：库里存的是发送当时的 CDN 地址，ssig 早已过期
        # → 播放这一刻按 oid 重新签名（h5 Playinfo 接口，免登录），下面照常走
        # 流式代理 + 磁盘缓存（缓存键按 path+label 归一，重签地址不会产生碎片）。
        info = await run_in_threadpool(linkpreview.resolve_video_oid, oid)
        urls = info.get("urls") or {}
        want = q if q in urls else str(info.get("quality") or "")
        u = urls.get(want) or info.get("url") or ""
        dur = float(info.get("duration") or 0)
        if not u:
            return JSONResponse({"error": info.get("error") or "resolve failed"},
                                status_code=404)
    if not dur:                      # 直接 mp4（mt=10 / 原博视频）：前端知道时长就带 dur=
        try:
            dur = float(request.query_params.get("dur") or 0)
        except Exception:
            dur = 0.0
    if not _video_url_allowed(u):
        return JSONResponse({"error": "url not allowed"}, status_code=400)
    key = _video_cache_key(u)
    sub = VIDEO_CACHE / key[:2]
    f = sub / (key + ".mp4")
    if f.is_file() and f.stat().st_size > 0:
        return FileResponse(f, media_type="video/mp4",
                            headers={"Cache-Control": "max-age=86400",
                                     "X-Video-Cache": "hit"})
    # 长视频只流播：不写 .part、不转正，下次播放重新拉（省下几百 MB 磁盘）
    bypass_cache = dur > VIDEO_CACHE_MAX_SECS
    rng = (request.headers.get("range") or "").strip()
    try:
        r, ctype = await run_in_threadpool(_proxy_open, u, {"Range": rng} if rng else None)
    except Exception as e:
        log.debug("video fetch %s: %s", u[:120], e)
        return Response(status_code=502)
    total = r.headers.get("Content-Length")
    crange = r.headers.get("Content-Range")
    up_status = r.status_code          # 上游对 Range 的回应：206 或 200
    # 只有「从头要整份」才值得落盘当缓存；中途 seek 的片段写进去会把缓存污染成残片
    full_fetch = (not rng) or rng.replace(" ", "").lower() == "bytes=0-"
    part = sub / (key + f".{os.getpid()}.{threading.get_ident()}.part")

    hdrs = {"Cache-Control": "max-age=86400",
            "X-Video-Cache": ("bypass" if bypass_cache else "store")}
    if total:
        hdrs["Content-Length"] = total
    if crange:
        hdrs["Content-Range"] = crange
    hdrs["Accept-Ranges"] = r.headers.get("Accept-Ranges") or "bytes"

    def gen_stream():
        """片段请求：纯转发，绝不碰磁盘。

        播放器会对同一个视频并发发好几个 Range（首屏一段、seek 再一段），
        如果都往同一个 .part 里写、再各自删掉，先到的流会被后来者截断，
        播放中断 → Chrome 重试 → 从头开始，看起来就是「自动循环」。
        """
        try:
            for chunk in r.iter_content(65536):
                yield chunk
        finally:
            r.close()

    if not full_fetch or bypass_cache:
        return StreamingResponse(gen_stream(), status_code=up_status,
                                 media_type="video/mp4", headers=hdrs)

    def gen_full():
        done = False
        try:
            sub.mkdir(parents=True, exist_ok=True)
            with open(part, "wb") as fh:
                for chunk in r.iter_content(65536):
                    fh.write(chunk)
                    yield chunk
            done = True
        finally:
            r.close()
            try:
                if done:
                    part.replace(f)          # 完整下载 → 转正为缓存（下次走 FileResponse）
                else:
                    part.unlink(missing_ok=True)   # 中途断开 → 丢弃半成品
            except Exception:
                pass

    return StreamingResponse(gen_full(), status_code=up_status,
                             media_type="video/mp4", headers=hdrs)


async def api_videoinfo(request):
    """分享视频的可选清晰度（播放器角标用）：oid → {qualities, default, duration, cache}。

    只返回**这一条视频真的有**的档位（1080P/720P/480P 不一定齐全）；
    `cache=false` 表示超过 10 分钟、只流播不落盘。
    """
    oid = (request.query_params.get("oid") or "").strip()
    if DEMO:
        return JSONResponse({"ok": False, "error": "演示模式不访问外部网络", "demo": True},
                            status_code=403)
    info = await run_in_threadpool(linkpreview.resolve_video_oid, oid)
    if not info.get("ok"):
        return JSONResponse({"ok": False, "error": info.get("error") or "resolve failed"},
                            status_code=404)
    urls = info.get("urls") or {}
    qs = [x for x in ("480p", "720p", "1080p") if urls.get(x)]
    qs += [x for x in urls if x not in qs]        # 兜底：非常规档位
    dur = float(info.get("duration") or 0)
    return JSONResponse({
        "ok": True, "oid": oid, "qualities": qs,
        "default": info.get("quality") or (qs[0] if qs else ""),
        "duration": round(dur, 1),
        "cache": dur <= VIDEO_CACHE_MAX_SECS,
        "title": info.get("title") or "",
        "cover": info.get("cover") or "",
    })


def _voice_download(u: str, sub: Path, key: str):
    """下载原始语音（AMR）到缓存目录；失败返回 None。"""
    dst = sub / (key + ".amr")
    if dst.is_file() and dst.stat().st_size > 0:
        return dst
    part = sub / (key + ".amr.part")
    try:
        sub.mkdir(parents=True, exist_ok=True)
        r, _ctype = _proxy_open(u)
        try:
            with open(part, "wb") as fh:
                for chunk in r.iter_content(65536):
                    fh.write(chunk)
        finally:
            r.close()
        if part.stat().st_size <= 0:
            part.unlink(missing_ok=True)
            return None
        part.replace(dst)
        return dst
    except Exception as e:
        log.debug("voice download %s: %s", u[:120], e)
        try:
            part.unlink(missing_ok=True)
        except Exception:
            pass
        return None


def _voice_transcode(src: Path, dst: Path) -> bool:
    """AMR → MP3（Chromium 不能直接解码 AMR）；成功返回 True。"""
    if not FFMPEG_BIN:
        return False
    part = dst.parent / (dst.stem + ".part.mp3")
    try:
        dst.parent.mkdir(parents=True, exist_ok=True)
        p = subprocess.run(
            [FFMPEG_BIN, "-hide_banner", "-loglevel", "error", "-y", "-i", str(src),
             "-vn", "-ac", "1", "-ar", "16000", "-c:a", "libmp3lame", "-b:a", "32k", str(part)],
            capture_output=True, timeout=120)
        if p.returncode != 0 or not part.is_file() or part.stat().st_size <= 0:
            log.warning("voice transcode failed rc=%s: %s", p.returncode,
                        (p.stderr or b"").decode("utf-8", "replace")[-300:])
            part.unlink(missing_ok=True)
            return False
        part.replace(dst)
        return True
    except Exception as e:
        log.warning("voice transcode error: %s", e)
        try:
            part.unlink(missing_ok=True)
        except Exception:
            pass
        return False


async def api_audio(request):
    """语音消息播放（media_type=4）。

    上游 msget 返回 audio/amr，浏览器（Chromium）无法直接播放 → 取源文件后
    用 ffmpeg 转 MP3（磁盘缓存，第二次直接 FileResponse）。`raw=1` 返回原始 AMR 下载。
    """
    mid = (request.query_params.get("mid") or "").strip()
    if not mid.isdigit():
        return JSONResponse({"error": "bad mid"}, status_code=400)
    if DEMO:
        return JSONResponse({"error": "演示模式不访问外部网络", "demo": True}, status_code=403)
    row = await run_in_threadpool(store.voice_row, mid)
    if not row:
        return JSONResponse({"error": "voice not found"}, status_code=404)
    want_raw = (request.query_params.get("raw") or "") in ("1", "true")
    key = hashlib.sha1(("voice|%s|%s" % (mid, row.get("fid") or "")).encode("utf-8")).hexdigest()
    sub = AUDIO_CACHE / key[:2]
    mp3 = sub / (key + ".mp3")
    if not want_raw and mp3.is_file() and mp3.stat().st_size > 0:
        return FileResponse(mp3, media_type="audio/mpeg",
                            headers={"Cache-Control": "max-age=2592000"})
    src = None
    local = str(row.get("media_local_path") or "").strip()
    if local:
        try:
            lp = Path(local)
            if lp.is_file() and lp.stat().st_size > 0:
                src = lp
        except Exception:
            src = None
    if src is None:
        orig = str(row.get("media_orig_url") or "").strip()
        if not orig.startswith("https://upload.api.weibo.com/2/mss/msget?"):
            return JSONResponse({"error": "no source"}, status_code=404)
        src = await run_in_threadpool(_voice_download, orig, sub, key)
        if src is None:
            return JSONResponse({"error": "download failed"}, status_code=502)
    if want_raw:
        return FileResponse(src, media_type="audio/amr", filename="voice_%s.amr" % mid)
    ok = await run_in_threadpool(_voice_transcode, src, mp3)
    if not ok or not mp3.is_file():
        return JSONResponse({"error": "transcode failed"}, status_code=502)
    return FileResponse(mp3, media_type="audio/mpeg",
                        headers={"Cache-Control": "max-age=2592000"})


async def api_linkpreview(request):
    """链接 → 正文预览（微博博文 / 通用网页）。磁盘缓存 30 天，失败不缓存。"""
    u = request.query_params.get("u") or ""
    if not (u.startswith("http://") or u.startswith("https://")):
        return JSONResponse({"ok": False, "error": "bad url"}, status_code=400)
    if DEMO:
        return JSONResponse({"ok": False, "error": "演示模式不访问外部网络", "demo": True},
                            status_code=403)
    key = hashlib.sha1(u.encode("utf-8")).hexdigest()
    try:
        LINK_CACHE.mkdir(parents=True, exist_ok=True)
    except Exception:
        pass
    f = LINK_CACHE / (key + ".json")
    if f.is_file():
        try:
            if time.time() - f.stat().st_mtime < 30 * 86400:
                return JSONResponse(json.loads(f.read_text(encoding="utf-8")))
        except Exception:
            pass
    try:
        data = await run_in_threadpool(linkpreview.fetch_preview, u)
    except Exception as e:
        log.debug("linkpreview %s: %s", u[:120], e)
        data = {"ok": False}
    if data.get("ok"):
        try:
            f.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
        except Exception:
            pass
    return JSONResponse(data)


RTVIDEO_CACHE: dict = {}          # u -> (ts, data)；卡片渲染时会「探一下」，别每次都打接口
RTVIDEO_TTL = 6 * 3600


async def api_rtvideo(request):
    """原博视频：u=原博链接（weibo.com/<uid>/<bid> 或 t.cn）→ 播放地址/封面/时长。

    `kind: video|link` 给前端用：卡片先探测、只有 video 才显示「▶ 原博视频」，
    否则直接不给按钮（省得点开才说「原博不是视频」）。
    """
    u = request.query_params.get("u") or ""
    if not (u.startswith("http://") or u.startswith("https://")):
        return JSONResponse({"ok": False, "video": False, "error": "bad url"}, status_code=400)
    if DEMO:
        return JSONResponse({"ok": False, "video": False, "kind": "link",
                            "error": "演示模式不访问外部网络", "demo": True},
                            status_code=403)
    now = time.time()
    hit = RTVIDEO_CACHE.get(u)
    if hit and now - hit[0] < RTVIDEO_TTL:
        return JSONResponse(hit[1])
    try:
        data = await run_in_threadpool(linkpreview.fetch_video_info, u)
    except Exception as e:
        log.debug("rtvideo %s: %s", u[:120], e)
        data = {"ok": False, "video": False, "error": str(e)[:200]}
    data["kind"] = "video" if data.get("video") else "link"
    # 网络抖动（超时/连接/SSL）不缓存，下次还能重试；「不是视频」「没权限」这类确定结论缓存起来
    err = str(data.get("error") or "")
    if data.get("video") or not re.search(r"(Timeout|Connection|SSLError|Max retries|EOF)", err):
        RTVIDEO_CACHE[u] = (now, data)
    return JSONResponse(data)


_EMOTIONS_LOCK = threading.Lock()
_EMOTIONS_REFRESHING = False


def _fetch_emotions() -> dict:
    """从微博拉最新表情短语表（阻塞调用）。"""
    cookie, _ = settings.read_cookie()
    headers = {"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/131.0.0.0 Safari/537.36",
               "Referer": "https://api.weibo.com/chat"}
    if cookie:
        headers["Cookie"] = cookie
    r = requests.get("https://api.weibo.com/webim/emotions.json",
                     params={"source": "209678993", "t": int(time.time() * 1000)},
                     headers=headers, timeout=20, verify=settings.tls_verify())
    r.raise_for_status()
    data = r.json()
    # 无 cookie / cookie 失效时接口返回的是错误对象而不是列表（{"error":...}），
    # 以前直接迭代会抛 'str' object has no attribute 'get'，整站表情退化成文字。
    if isinstance(data, dict):
        data = data.get("items") or data.get("emotions") or []
        if isinstance(data, dict):
            data = list(data.values())
    if not isinstance(data, list):
        log.warning("emotions: unexpected payload type=%s", type(data).__name__)
        return {"items": []}
    out = []
    for item in data:
        if not isinstance(item, dict):
            continue
        phrase, url = item.get("phrase"), item.get("url")
        if phrase and url:
            out.append({"p": phrase, "u": url})
    return {"items": out}


def _refresh_emotions_async() -> None:
    """后台刷新表情缓存（同一时刻至多一个刷新任务；失败静默，旧缓存继续可用）。"""
    global _EMOTIONS_REFRESHING
    with _EMOTIONS_LOCK:
        if _EMOTIONS_REFRESHING:
            return
        _EMOTIONS_REFRESHING = True

    def _run():
        global _EMOTIONS_REFRESHING
        try:
            result = _fetch_emotions()
            EMOTIONS_CACHE.parent.mkdir(parents=True, exist_ok=True)
            EMOTIONS_CACHE.write_text(json.dumps(result, ensure_ascii=False), encoding="utf-8")
            log.info("emotions cache refreshed: %d items", len(result.get("items") or []))
        except Exception as e:
            log.warning("emotions refresh: %s", e)
        finally:
            with _EMOTIONS_LOCK:
                _EMOTIONS_REFRESHING = False

    threading.Thread(target=_run, name="emotions-refresh", daemon=True).start()


async def api_emotions(request):
    """表情短语 → 图片 URL。

    缓存优先：即使缓存已过期也先原样返回（后台线程静默刷新）——表情映射是表态图标
    和正文表情渲染的依赖，绝不能因上游慢/失败而阻塞首屏或返回空（否则整页表情
    退化为文字）。
    """
    if DEMO:
        # 演示模式首屏就会请求本接口：绝不能出网。示例文本用不到完整表情表。
        return JSONResponse({"items": [], "demo": True})
    cached = None
    fresh = False
    cached_count = 0
    try:
        if EMOTIONS_CACHE.is_file():
            cached = json.loads(EMOTIONS_CACHE.read_text(encoding="utf-8"))
            cached_count = len(cached.get("items") or []) if isinstance(cached, dict) else 0
            # 未登录/半登录时接口只回公共子集（实测 341 条，完整表 564 条）：这种半份表
            # 不能当"新鲜缓存"用 7 天，否则 [好运连连] 这类短语会一直渲染成文字。
            fresh = cached_count >= 450 and time.time() - EMOTIONS_CACHE.stat().st_mtime < 7 * 86400
    except Exception:
        cached = None
    if cached and cached.get("items"):
        if not fresh:
            _refresh_emotions_async()
        return JSONResponse(cached)
    # 无可用缓存（首次运行/缓存损坏）：同步抓一次
    try:
        result = await run_in_threadpool(_fetch_emotions)
        EMOTIONS_CACHE.parent.mkdir(parents=True, exist_ok=True)
        EMOTIONS_CACHE.write_text(json.dumps(result, ensure_ascii=False), encoding="utf-8")
        return JSONResponse(result)
    except Exception as e:
        log.warning("emotions fetch: %s", e)
        if cached:
            return JSONResponse(cached)
        return JSONResponse({"items": []})


async def api_explain(request):
    """AI 解读：选中文字/整条消息 + 上下文 → 大模型流式解读（SSE）。

    POST {context:[{sender,text,ts,mark,group}], selection, mode, turns:[{q,a}]}
    → text/event-stream，每行 data: {"delta"|"reasoning"|"error"|"done"}
    """
    try:
        body = await request.json()
    except Exception:
        body = {}
    if not isinstance(body, dict):
        body = {}
    if DEMO:
        def _demo_sse():
            yield ("data: " + json.dumps(
                {"error": "演示模式已关闭 AI 与联网：这里只展示本地示例数据，不会把内容发给任何服务。"},
                ensure_ascii=False) + "\n\n")
        return StreamingResponse(_demo_sse(), media_type="text/event-stream",
                                 headers={"Cache-Control": "no-cache"})
    return StreamingResponse(
        aihelper.stream_explain(body),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"})


async def api_media_by_fid(request):
    fid = request.query_params.get("fid") or ""
    if not fid:
        return Response(status_code=400)
    p = await run_in_threadpool(store.media_abs_path, fid)
    if not p:
        return Response(status_code=404)
    try:
        root = Path(CFG["media_root"]).resolve()
        target = Path(p).resolve()
        target.relative_to(root)
    except Exception:
        return Response(status_code=404)
    if not target.is_file():
        return Response(status_code=404)
    ctype, _ = mimetypes.guess_type(str(target))
    name = request.query_params.get("name") or ""
    headers = _file_response_headers(name) if name else None
    return FileResponse(target, media_type=ctype or "application/octet-stream",
                        headers=headers)


# ── WebSocket ────────────────────────────────────────────────


async def ws_endpoint(ws: WebSocket):
    await ws.accept()
    global _WS_HOLD_UNTIL
    if time.time() < _WS_HOLD_UNTIL:
        # 维护/调试窗口：暂时拒绝页面实时连接（到期后自动恢复）
        try:
            await ws.close(code=1013)
        except Exception:
            pass
        return
    WS_CLIENTS.add(ws)
    try:
        await ws.send_text(json.dumps({
            "type": "hello",
            "status": LIVE.snapshot() if LIVE else None,
            "server_time": int(time.time() * 1000),
        }, ensure_ascii=False))
        while True:
            msg = await ws.receive_text()
            if msg == "ping":
                await ws.send_text('{"type":"pong"}')
    except WebSocketDisconnect:
        pass
    except Exception:
        pass
    finally:
        WS_CLIENTS.discard(ws)


# ── 应用 ─────────────────────────────────────────────────────

routes = [
    Route("/", idx),
    Route("/favicon.ico", favicon),
    Route("/healthz", lambda r: Response("ok")),
    Route("/api/bootstrap", api_bootstrap),
    Route("/api/messages", api_messages),
    Route("/api/newer", api_newer),
    Route("/api/around", api_around),
    Route("/api/day", api_day),
    Route("/api/search", api_search),
    Route("/api/members", api_members),
    Route("/api/stats", api_stats),
    Route("/api/profiles", api_profiles),
    Route("/api/profile", api_profile),
    Route("/api/senders", api_senders),
    Route("/api/read", api_read, methods=["POST"]),
    Route("/api/sync", api_sync, methods=["POST"]),
    Route("/api/send", api_send_text, methods=["POST"]),
    Route("/api/send/upload", api_send_upload, methods=["POST"]),
    Route("/api/send/info", api_send_info),
    Route("/api/status", api_status),
    Route("/api/proxy", api_proxy),
    Route("/api/video", api_video),
    Route("/api/videoinfo", api_videoinfo),
    Route("/api/audio", api_audio),
    Route("/api/linkpreview", api_linkpreview),
    Route("/api/rtvideo", api_rtvideo),
    Route("/api/bymids", api_bymids),
    Route("/api/ws_kick", api_ws_kick, methods=["POST"]),
    Route("/api/quote_resolve", api_quote_resolve, methods=["POST"]),
    Route("/api/emotions", api_emotions),
    Route("/api/explain", api_explain, methods=["POST"]),
    Route("/api/media", api_media_by_fid),
    Route("/media/{path:path}", media_file),
    WebSocketRoute("/ws", ws_endpoint),
    Mount("/assets", app=StaticFiles(directory=str(FRONTEND_DIR))),
]

class _NoCacheAssets:
    """给 /assets/* 的响应加 `Cache-Control: no-cache`（仍然允许 304 条件请求）。

    前端是原生 HTML/CSS/JS、没有构建步骤，文件名也不带内容 hash，浏览器会按启发式
    缓存长期用旧文件——改了代码刷新看不到效果，容易误判成"没改对"。加了之后普通
    刷新就会校验新鲜度（命中 304 时几乎没有额外开销）。
    """

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope.get("type") != "http" or not str(scope.get("path", "")).startswith("/assets/"):
            return await self.app(scope, receive, send)

        async def send_wrap(message):
            if message["type"] == "http.response.start":
                MutableHeaders(scope=message)["cache-control"] = "no-cache"
            await send(message)

        await self.app(scope, receive, send_wrap)


app = Starlette(routes=routes, lifespan=lifespan, middleware=[Middleware(_NoCacheAssets)])
# 静态资源加 no-cache：前端没有构建步骤、文件名也不带内容 hash，浏览器会按「启发式缓存」
# 一直用旧的 app.js / style.css（症状：改完代码刷新还是旧行为，只有 Ctrl+F5 才生效）。
# 这里只对 /assets/* 生效，媒体代理与接口不受影响。


BIND_OK = "ok"
BIND_IN_USE = "in_use"
BIND_INVALID_HOST = "invalid_host"
BIND_ERROR = "bind_error"


def probe_bind(host: str, port: int) -> tuple[str, str]:
    """按 Uvicorn 将要使用的方式预检监听地址。

    只有 EADDRINUSE（Windows 10048）才算“端口被占用”；非法主机名、权限不足、
    地址不可用等其它绑定错误单独返回，不能一律冒充端口占用。
    返回 (状态, 说明)，状态为 BIND_OK / BIND_IN_USE / BIND_INVALID_HOST / BIND_ERROR。
    """
    host = settings.normalize_host(host)
    try:
        infos = socket.getaddrinfo(host, int(port), type=socket.SOCK_STREAM)
    except (socket.gaierror, UnicodeError, ValueError, OverflowError) as e:
        return BIND_INVALID_HOST, f"{host!r}: {e}"
    seen = set()
    candidates = []
    for family, socktype, proto, _canon, sockaddr in infos:
        if family not in (socket.AF_INET, socket.AF_INET6):
            continue
        key = (family, sockaddr)
        if key in seen:
            continue
        seen.add(key)
        candidates.append((family, socktype or socket.SOCK_STREAM, proto or 0, sockaddr))
    if not candidates:
        return BIND_INVALID_HOST, f"{host!r}: 没有可用的 IPv4/IPv6 地址"

    other_errors = []
    for family, socktype, proto, sockaddr in candidates:
        try:
            s = socket.socket(family, socktype, proto)
        except OSError as e:
            # 资源不足/驱动异常等也可能在创建 socket 时就失败；这是实际错误，
            # 不能让它直接冒泡成没有诊断的崩溃。
            other_errors.append(e)
            continue
        try:
            # 不设 SO_REUSEADDR：Windows 上它允许重复绑定到已监听的端口，
            # 会把“被占用”误判成“可用”。
            s.bind(sockaddr)
            return BIND_OK, ""
        except OSError as e:
            if e.errno == errno.EADDRINUSE or getattr(e, "winerror", None) == 10048:
                return BIND_IN_USE, str(e)
            other_errors.append(e)
        finally:
            s.close()
    e = other_errors[0] if other_errors else OSError("bind failed")
    return BIND_ERROR, f"{type(e).__name__}: {e}"


def _open_browser_when_started(server, url: str, opener=None) -> threading.Thread:
    """仅在 Uvicorn 完成绑定 + 启动后打开浏览器。

    `uvicorn.Server.started` 只有监听 socket 创建成功、lifespan 启动完成后才为 True；
    端口占用/启动失败时不会打开。先检查退出状态再看 started：server.run 抛异常或
    返回时若仍在等待，线程必须结束，不能继续等或补开浏览器。浏览器自身异常只记日志，
    不影响服务。
    """
    def _wait():
        while True:
            if getattr(server, "should_exit", False):
                return
            if getattr(server, "started", False):
                break
            time.sleep(0.05)
        # 退出状态优先：即使 started 短暂为 True，只要服务已判定退出就不再打开
        if getattr(server, "should_exit", False):
            return
        try:
            (opener or webbrowser.open)(url)
        except Exception as e:
            log.warning("自动打开浏览器失败（服务仍在运行）：%s", e)

    t = threading.Thread(target=_wait, name="open-browser", daemon=True)
    t.start()
    return t


def main():
    import uvicorn
    host = settings.normalize_host(CFG.get("host"))
    try:
        port = int(CFG.get("port") or 8766)
    except (TypeError, ValueError):
        print("[错误] config.json 里的 port 不是有效数字。")
        sys.exit(1)
    if not 0 < port < 65536:
        print("[错误] config.json 里的 port 必须在 1-65535 之间。")
        sys.exit(1)

    # 端口被占用/地址无效时 Uvicorn 会直接退出。这里先检查并给出可操作提示，
    # 但不把非法主机、权限不足等其它绑定错误都报成“端口占用”。
    status, detail = probe_bind(host, port)
    if status == BIND_IN_USE:
        print(f"[错误] 端口 {port} 已被占用，服务没有启动。")
        print("       1) 结束占用该端口的程序（或关掉已经在运行的 WeiboChatDesk）")
        print("       2) 或修改 config.json 里的 port 换一个端口")
        sys.exit(1)
    if status == BIND_INVALID_HOST:
        print(f"[错误] config.json 里的 host 无法解析：{detail}")
        print("       请改成 127.0.0.1（仅本机）、::1（IPv6 本机）或本机可用的地址。")
        sys.exit(1)
    if status == BIND_ERROR:
        print(f"[错误] 无法监听 {host}:{port}（不是端口占用）。")
        print(f"       原因：{detail}")
        print("       请检查 host 是否为本机可用地址，以及是否有权限监听该端口。")
        sys.exit(1)

    if DEMO:
        print(f"[演示模式] 仅展示本机示例数据，不联网、不读取任何真实账号或聊天库。")
    url = settings.access_url(host, port)
    print(f"[启动] 服务地址：{url}")
    print(f"[启动] 端口来自 {'demo-config.json（演示）' if DEMO else 'config.json'}；"
          f"在此窗口按 Ctrl+C 停止服务。")

    config = uvicorn.Config(app, host=host, port=port, log_level="info")
    server = uvicorn.Server(config)
    browser_thread = None
    if CFG.get("open_browser", True):
        browser_thread = _open_browser_when_started(server, url)
    try:
        server.run()
    except KeyboardInterrupt:
        # Recent Uvicorn versions re-raise SIGINT after graceful shutdown.
        print("[停止] 已收到 Ctrl+C，服务已停止。")
    finally:
        # server.run 抛异常或未 started 就返回时，等待线程不能继续存活；
        # should_exit 先于打开检查，避免退出过程中误开浏览器。
        server.should_exit = True
        if browser_thread is not None:
            browser_thread.join(1)
    if not server.started:
        print("[错误] 服务没有成功启动。")
        sys.exit(1)


if __name__ == "__main__":
    main()
