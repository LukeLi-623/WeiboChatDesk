# -*- coding: utf-8 -*-
"""监听地址 / 端口预检 / 浏览器启动时机回归（本地临时端口，不联网）。"""
from __future__ import annotations

import contextlib
import errno
import io
import socket
import sys
import threading
import types
import unittest
from unittest import mock

from . import _env

try:  # 当前测试环境可能没装 websocket-client；只测启动逻辑，不需要真实连接
    import websocket  # noqa: F401
except ImportError:
    sys.modules.setdefault("websocket", types.ModuleType("websocket"))

from backend import main as m
from backend import settings


class HostUrlTest(unittest.TestCase):
    def test_ipv4_wildcard_maps_to_loopback(self):
        self.assertEqual(settings.normalize_host("0.0.0.0"), "127.0.0.1")
        self.assertEqual(settings.access_url("0.0.0.0", 8766), "http://127.0.0.1:8766/")
        self.assertEqual(settings.access_url("", 8766), "http://127.0.0.1:8766/")

    def test_ipv6_wildcard_maps_to_loopback_and_brackets_url(self):
        self.assertEqual(settings.normalize_host("::"), "::1")
        self.assertEqual(settings.access_url("::", 8766), "http://[::1]:8766/")

    def test_explicit_ipv6_is_kept_and_bracketed(self):
        self.assertEqual(settings.normalize_host("2001:db8::5"), "2001:db8::5")
        self.assertEqual(settings.access_url("2001:db8::5", 9000),
                         "http://[2001:db8::5]:9000/")
        self.assertEqual(settings.access_url("[::1]", 8766), "http://[::1]:8766/")

    def test_explicit_ipv4_is_not_replaced(self):
        self.assertEqual(settings.access_url("192.168.1.20", 8766),
                         "http://192.168.1.20:8766/")


class FakeServer:
    def __init__(self, started=False, should_exit=False):
        self.started = started
        self.should_exit = should_exit


class BrowserStartTest(unittest.TestCase):
    def test_opens_only_after_uvicorn_started(self):
        calls = []
        t = m._open_browser_when_started(
            FakeServer(started=True), "http://127.0.0.1:8766/", opener=calls.append)
        t.join(2)
        self.assertFalse(t.is_alive())
        self.assertEqual(calls, ["http://127.0.0.1:8766/"])

    def test_failed_startup_never_opens_browser(self):
        calls = []
        t = m._open_browser_when_started(
            FakeServer(started=False, should_exit=True),
            "http://127.0.0.1:8766/", opener=calls.append)
        t.join(2)
        self.assertFalse(t.is_alive())
        self.assertEqual(calls, [])

    def test_browser_exception_does_not_escape(self):
        def boom(url):
            raise RuntimeError("no browser")

        t = m._open_browser_when_started(
            FakeServer(started=True), "http://127.0.0.1:8766/", opener=boom)
        t.join(2)
        self.assertFalse(t.is_alive())

    def test_exit_state_wins_over_started(self):
        calls = []
        t = m._open_browser_when_started(
            FakeServer(started=True, should_exit=True),
            "http://127.0.0.1:8766/", opener=calls.append)
        t.join(2)
        self.assertFalse(t.is_alive())
        self.assertEqual(calls, [])


class PortProbeTest(unittest.TestCase):
    def _listener(self, family, addr):
        s = socket.socket(family, socket.SOCK_STREAM)
        try:
            s.bind((addr, 0))
            s.listen(1)
        except OSError:
            s.close()
            self.skipTest("当前环境不支持该监听地址")
        return s

    def test_real_ipv4_occupied_port_is_in_use(self):
        s = self._listener(socket.AF_INET, "127.0.0.1")
        try:
            port = s.getsockname()[1]
            status, _ = m.probe_bind("127.0.0.1", port)
            self.assertEqual(status, m.BIND_IN_USE)
        finally:
            s.close()

    def test_free_local_port_is_bindable(self):
        s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        s.bind(("127.0.0.1", 0))
        port = s.getsockname()[1]
        s.close()
        status, _ = m.probe_bind("127.0.0.1", port)
        self.assertEqual(status, m.BIND_OK)

    def test_real_ipv6_occupied_port_is_in_use(self):
        s = self._listener(socket.AF_INET6, "::1")
        try:
            port = s.getsockname()[1]
            status, _ = m.probe_bind("::1", port)
            self.assertEqual(status, m.BIND_IN_USE)
        finally:
            s.close()

    def test_invalid_host_is_not_reported_as_in_use(self):
        with mock.patch.object(m.socket, "getaddrinfo",
                               side_effect=socket.gaierror(-2, "bad host")):
            status, _ = m.probe_bind("no-such-host.invalid", 8766)
        self.assertEqual(status, m.BIND_INVALID_HOST)
        self.assertNotEqual(status, m.BIND_IN_USE)

    def test_permission_error_is_not_reported_as_in_use(self):
        class DeniedSocket:
            def bind(self, addr):
                raise OSError(errno.EACCES, "permission denied")

            def close(self):
                pass

        info = [(socket.AF_INET, socket.SOCK_STREAM, 0, "",
                 ("127.0.0.1", 8766))]
        with mock.patch.object(m.socket, "getaddrinfo", return_value=info), \
                mock.patch.object(m.socket, "socket", return_value=DeniedSocket()):
            status, _ = m.probe_bind("127.0.0.1", 8766)
        self.assertEqual(status, m.BIND_ERROR)
        self.assertNotEqual(status, m.BIND_IN_USE)

    def test_socket_creation_error_is_reported(self):
        info = [(socket.AF_INET, socket.SOCK_STREAM, 0, "",
                 ("127.0.0.1", 8766))]
        err = OSError(errno.EMFILE, "too many open files")
        with mock.patch.object(m.socket, "getaddrinfo", return_value=info), \
                mock.patch.object(m.socket, "socket", side_effect=err):
            status, detail = m.probe_bind("127.0.0.1", 8766)
        self.assertEqual(status, m.BIND_ERROR)
        self.assertNotEqual(status, m.BIND_IN_USE)
        self.assertIn("OSError", detail)
        self.assertIn("too many open files", detail)


class MainStartupTest(unittest.TestCase):
    class FakeConfig:
        def __init__(self, app, host, port, log_level):
            self.host = host
            self.port = port
            self.log_level = log_level

    class FakeServer:
        def __init__(self, config):
            self.config = config
            self.started = False
            self.should_exit = False

        def run(self):
            self.started = True

    def _run_main(self, cfg, probe=(m.BIND_OK, "")):
        out = io.StringIO()
        with mock.patch.object(m, "CFG", cfg), \
                mock.patch.object(m, "probe_bind", return_value=probe), \
                mock.patch.object(m, "_open_browser_when_started") as browser, \
                mock.patch("uvicorn.Config", self.FakeConfig), \
                mock.patch("uvicorn.Server", self.FakeServer), \
                contextlib.redirect_stdout(out):
            m.main()
        return out.getvalue(), browser

    def test_main_binds_loopback_for_ipv4_wildcard(self):
        out, browser = self._run_main(
            {"host": "0.0.0.0", "port": 8766, "open_browser": True})
        self.assertIn("http://127.0.0.1:8766/", out)
        browser.assert_called_once()
        self.assertEqual(browser.call_args[0][1], "http://127.0.0.1:8766/")

    def test_main_binds_loopback_for_ipv6_wildcard_with_brackets(self):
        out, browser = self._run_main(
            {"host": "::", "port": 8766, "open_browser": True})
        self.assertIn("http://[::1]:8766/", out)
        self.assertEqual(browser.call_args[0][1], "http://[::1]:8766/")

    def test_port_in_use_exits_before_browser_thread(self):
        out = io.StringIO()
        with mock.patch.object(m, "CFG",
                               {"host": "127.0.0.1", "port": 8766, "open_browser": True}), \
                mock.patch.object(m, "probe_bind",
                                  return_value=(m.BIND_IN_USE, "busy")), \
                mock.patch.object(m, "_open_browser_when_started") as browser, \
                contextlib.redirect_stdout(out):
            with self.assertRaises(SystemExit) as cm:
                m.main()
        self.assertEqual(cm.exception.code, 1)
        browser.assert_not_called()
        self.assertIn("端口 8766 已被占用", out.getvalue())

    def test_ctrl_c_after_start_stops_without_traceback(self):
        def interrupted(server):
            server.started = True
            raise KeyboardInterrupt()

        with mock.patch.object(self.FakeServer, "run", interrupted):
            self._run_main({"host": "127.0.0.1", "port": 8766,
                            "open_browser": False})


if __name__ == "__main__":
    unittest.main()
