# -*- coding: utf-8 -*-
"""微博 WebIM CometD WebSocket 实时客户端。

协议（公开黑盒观测整理；示例中的 uid/gid/mid 均为虚构占位）：
  1. 连接 wss://web.im.weibo.com/im（一次性 WebSocket，CometD 3.6.2 服务器）
  2. /meta/handshake → 获得 clientId
  3. POST api.weibo.com/webim/report.json（type1 会话初始化 + type3 绑定
     clientId 到当前账号）——**缺少此步订阅会被 403 create_denied 拒绝**
  4. /meta/subscribe 订阅 /im/<自己uid>：所有群聊与私信推送都从这里来
     （订阅 /im/<群gid> 会被权限拒绝，不需要）
  5. /meta/connect 长连接；服务器在 advice.timeout(170s) 超时后回包，需续发
  6. 群消息推送：{"channel": "/im/<uid>",
                  "data": {"sub_type":321, "type":"groupchat", "info":{...含 gid/mid/content/fids}}}

本模块为后台线程：断线自动重连（指数退避），重连成功后由上层触发补齐。
"""
from __future__ import annotations

import json
import logging
import random
import ssl
import string
import threading
import time
from urllib.parse import quote as urlquote

import requests
import urllib3
import websocket

from . import settings, tlschain

urllib3.disable_warnings()
log = logging.getLogger("weibochatdesk.live")

WS_URL = "wss://web.im.weibo.com/im"
API = "https://api.weibo.com"
UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36")


class _Reconnect(Exception):
    pass


class CookieExpiredError(Exception):
    pass


def _rid(n: int = 12) -> str:
    return "".join(random.choice(string.ascii_lowercase + string.digits) for _ in range(n))


class LiveClient(threading.Thread):
    def __init__(self, cfg: dict, pipeline, on_events=None):
        super().__init__(daemon=True, name="weibo-cometd")
        self.cfg = cfg
        self.pipeline = pipeline
        self.on_events = on_events or (lambda events: None)
        self.stop_flag = threading.Event()
        self._msg_id = 0
        self._lock = threading.Lock()
        self._status = {
            "state": "starting", "connected": False, "subscribed": False,
            "own_uid": "", "own_name": "", "client_id": "",
            "connected_at": 0, "last_push_at": 0, "last_error": "",
            "pushed": 0, "cookie_warn": "",
        }

    # ── 状态 ──────────────────────────────────────────────

    def snapshot(self) -> dict:
        with self._lock:
            st = dict(self._status)
        st["thread_alive"] = self.is_alive()
        return st

    def _set(self, emit: bool = True, **kw):
        with self._lock:
            self._status.update(kw)
            st = dict(self._status)
        if emit:
            self.on_events([{"type": "live_status", "status": st,
                             "just_connected": kw.get("_just_connected", False)}])

    # ── 主循环 ────────────────────────────────────────────

    def run(self):
        backoff = 5
        while not self.stop_flag.is_set():
            ws = None
            try:
                ws = self._connect_once()
                backoff = 5
                backoff = self._frame_loop(ws)
            except CookieExpiredError as e:
                self._note_gap("cookie-expired")
                self._set(state="cookie_expired", connected=False, subscribed=False,
                          last_error=f"Cookie 已过期：{e}", cookie_warn="cookie_expired")
                backoff = 300
            except _Reconnect as e:
                self._note_gap("ws-disconnect")
                self._set(state="reconnecting", connected=False, subscribed=False,
                          last_error=str(e))
            except Exception as e:
                detail = f"{type(e).__name__}: {e}"
                if "CERTIFICATE_VERIFY_FAILED" in str(e):
                    detail = ("实时连接证书校验失败：请检查系统时间和本机证书环境；"
                              "服务端缺少中间证书也可能导致此错误。"
                              "自动补链未能解决此错误，详见 README 的常见问题。"
                              f"原始错误：{detail}")
                log.warning("live loop error: %s", detail)
                self._note_gap("ws-error")
                self._set(state="error", connected=False, subscribed=False,
                          last_error=detail)
            finally:
                if ws is not None:
                    try:
                        ws.close()
                    except Exception:
                        pass
            # 可中断等待
            for _ in range(int(backoff)):
                if self.stop_flag.is_set():
                    return
                time.sleep(1)
            backoff = min(backoff * 2, 120)

    def _note_gap(self, why: str):
        """实时通道断了：立刻冻结补抓边界（「断线前归档到哪」）。

        必须在这一刻冻结，而不是等到重连之后：重连后第一条推送会先入库，
        那时再读「库内最新 mid」就已经把缺口盖住了。
        """
        try:
            for gid in (self.cfg.get("watched_gids") or []):
                self.pipeline.freeze_boundary(int(gid), why=why, pending=True)
        except Exception as e:
            log.debug("freeze boundary on gap: %s", e)

    # ── 单次连接 ──────────────────────────────────────────

    def _make_session(self, cookie: str) -> requests.Session:
        s = requests.Session()
        # 请求带整套登录 Cookie：必须校验证书
        s.verify = settings.tls_verify()
        s.headers.update({
            "User-Agent": UA,
            "Origin": "https://api.weibo.com",
            "Referer": "https://api.weibo.com/chat",
            "Cookie": cookie,
        })
        return s

    def _own_uid(self, sess: requests.Session) -> tuple[str, str]:
        ts = int(time.time() * 1000)
        r = sess.get(f"{API}/webim/query_primary_info.json",
                     params={"source": "209678993", "t": ts}, timeout=20)
        d = r.json()
        if d.get("error_code") == 21301:
            raise CookieExpiredError("query_primary_info 21301")
        prof = d.get("profile") or {}
        uid = str(prof.get("id") or "")
        if not uid:
            raise _Reconnect(f"cannot resolve own uid: {str(d)[:200]}")
        return uid, prof.get("screen_name") or ""

    def _report(self, sess: requests.Session, payload: dict):
        body = "data=" + urlquote(json.dumps(payload, ensure_ascii=False)) + "&source=209678993"
        r = sess.post(f"{API}/webim/report.json", data=body,
                      headers={"Content-Type": "application/x-www-form-urlencoded",
                               "X-Requested-With": "XMLHttpRequest"},
                      timeout=20)
        try:
            d = r.json()
            if d.get("error_code") == 21301:
                raise CookieExpiredError("report 21301")
        except ValueError:
            pass

    def _next_id(self) -> str:
        self._msg_id += 1
        return str(self._msg_id)

    def _connect_once(self):
        cookie, src = settings.read_cookie()
        if not cookie:
            raise _Reconnect("未找到微博 cookie：请重新运行 setup.bat（Windows）或 setup.command（macOS）更新 Cookie；"
                             "如果使用外置 Cookie 文件，检查 config.json 的 cookie_env_path")
        sess = self._make_session(cookie)
        self._set(emit=False, state="connecting", connected=False,
                  subscribed=False, cookie_warn="")
        own_uid, own_name = self._own_uid(sess)

        # WebSocket 也带着 Cookie：默认校验证书（sslopt 里绝不能常开 CERT_NONE）
        sslopt = ({"cert_reqs": ssl.CERT_REQUIRED, "check_hostname": True}
                  if settings.tls_verify() else {"cert_reqs": ssl.CERT_NONE})
        connect_options = dict(
            header={"Cookie": cookie, "Origin": "https://api.weibo.com", "User-Agent": UA},
            sslopt=sslopt,
            timeout=60, enable_multithread=True)
        if settings.tls_verify():
            ws = tlschain.connect_websocket(settings.DATA_DIR / "certs", **connect_options)
        else:
            ws = websocket.create_connection(WS_URL, **connect_options)
        log.info("cometd ws connected, own_uid=%s (%s)", own_uid, own_name)

        # handshake
        ws.send(json.dumps([{
            "id": self._next_id(), "version": "1.0", "minimumVersion": "1.0",
            "channel": "/meta/handshake",
            "supportedConnectionTypes": ["websocket", "long-polling", "callback-polling"],
            "advice": {"timeout": 60000, "interval": 0}}]))
        rep = self._recv_single(ws)
        if not rep or not rep.get("successful"):
            raise _Reconnect(f"handshake failed: {str(rep)[:200]}")
        client_id = rep.get("clientId")
        if not client_id:
            raise _Reconnect("handshake: no clientId")

        # report 绑定 clientId ↔ 账号
        sid = _rid(15)
        self._report(sess, {"sid": sid, "type": 1, "browser": "chrome",
                            "browser_ver": "131.0.0.0", "screen": "1920x1080",
                            "os": "Win10", "source_from": ""})
        self._report(sess, {"sid": sid, "type": 3, "client_id": client_id, "client_id_old": ""})

        # 订阅自己的频道
        ws.send(json.dumps([{"id": self._next_id(), "channel": "/meta/subscribe",
                             "clientId": client_id, "subscription": f"/im/{own_uid}"}]))

        self._set(emit=False, own_uid=own_uid, own_name=own_name, client_id=client_id)

        # 建立 connect 长连接
        ws.send(json.dumps([{"id": self._next_id(), "channel": "/meta/connect",
                             "connectionType": "websocket", "advice": {"timeout": 0},
                             "clientId": client_id}]))
        return ws

    def _recv_single(self, ws) -> dict | None:
        """收一帧，取第一个 meta 消息（握手阶段用）。"""
        try:
            raw = ws.recv()
        except Exception as e:
            raise _Reconnect(f"recv during handshake: {e}")
        try:
            arr = json.loads(raw)
        except Exception:
            return None
        if isinstance(arr, dict):
            arr = [arr]
        return arr[0] if arr else None

    # ── 帧循环 ────────────────────────────────────────────

    def _frame_loop(self, ws) -> int:
        """持续收帧。正常路径上只会在需要重连时退出（抛 _Reconnect）。"""
        ws.settimeout(240)
        last_frame = time.time()
        connected_emitted = False
        while not self.stop_flag.is_set():
            try:
                raw = ws.recv()
            except websocket.WebSocketTimeoutException:
                if time.time() - last_frame > 260:
                    raise _Reconnect("no frames for 260s")
                continue
            except (websocket.WebSocketConnectionClosedException,
                    ConnectionResetError, OSError) as e:
                raise _Reconnect(f"ws closed: {e}")
            last_frame = time.time()
            try:
                arr = json.loads(raw)
            except Exception:
                continue
            if isinstance(arr, dict):
                arr = [arr]
            for m in arr:
                ch = m.get("channel") or ""
                if ch == "/meta/connect":
                    if m.get("successful"):
                        if not connected_emitted:
                            connected_emitted = True
                            self._set(state="connected", connected=True,
                                      connected_at=int(time.time() * 1000),
                                      last_error="", _just_connected=True)
                        # 立刻续发下一条 connect
                        ws.send(json.dumps([{
                            "id": self._next_id(), "channel": "/meta/connect",
                            "connectionType": "websocket",
                            "clientId": self._status["client_id"]}]))
                    else:
                        advice = (m.get("advice") or {}).get("reconnect")
                        err = m.get("error") or ""
                        if advice == "handshake" or "Unknown client" in str(err):
                            raise _Reconnect(f"connect rejected: {err}")
                        time.sleep(0.5)
                        try:
                            ws.send(json.dumps([{
                                "id": self._next_id(), "channel": "/meta/connect",
                                "connectionType": "websocket",
                                "clientId": self._status["client_id"]}]))
                        except Exception as e:
                            raise _Reconnect(f"re-connect send failed: {e}")
                elif ch == "/meta/subscribe":
                    if m.get("successful"):
                        self._set(subscribed=True)
                        log.info("subscribed %s", m.get("subscription"))
                    else:
                        raise _Reconnect(f"subscribe denied: {m.get('error')}")
                elif ch.startswith("/im/"):
                    self._on_push(m.get("data") or {})
                elif ch.startswith("/meta/"):
                    pass
        return 0

    # ── 推送处理 ──────────────────────────────────────────

    def _on_attitude_push(self, gid: int, info: dict):
        """表态更新推送 → 广播给浏览器（不入库；展示层以内存覆盖为准）。"""
        try:
            mid = str(info.get("mid") or info.get("id") or "")
            src = info.get("data") if isinstance(info.get("data"), dict) else info
            alist = src.get("attitudes") or info.get("attitudes") or []
            attitudes = []
            for it in (alist if isinstance(alist, list) else []):
                if isinstance(it, dict) and it.get("name"):
                    attitudes.append({"name": str(it["name"]), "count": int(it.get("count") or 0)})
                elif isinstance(it, str) and it.strip():
                    attitudes.append({"name": it.strip(), "count": 0})
            if not mid:
                return
            log.info("attitude update gid=%s mid=%s (%d 项)", gid, mid, len(attitudes))
            self.on_events([{"type": "attitude", "gid": gid, "mid": mid, "attitudes": attitudes}])
        except Exception as e:
            log.debug("attitude push parse: %s", e)

    def _on_push(self, data: dict):
        if not isinstance(data, dict):
            return
        if data.get("type") != "groupchat":
            return
        info = data.get("info") or {}
        try:
            gid = int(info.get("gid") or 0)
        except (TypeError, ValueError):
            return
        if self.cfg["watched_gids"] and gid not in self.cfg["watched_gids"]:
            return
        with self._lock:
            self._status["last_push_at"] = int(time.time() * 1000)
        # 表态更新推送（sub_type=9999, info.type=attitude_update）：不是消息，单独处理
        if int(data.get("sub_type") or 0) == 9999:
            self._on_attitude_push(gid, info)
            return
        try:
            new = self.pipeline.handle_raw([data], default_gid=gid)
        except Exception as e:
            log.warning("push handle error: %s", e)
            return
        if new:
            with self._lock:
                self._status["pushed"] = self._status.get("pushed", 0) + len(new)
