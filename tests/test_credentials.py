# -*- coding: utf-8 -*-
"""凭证范围 + TLS 校验回归测试（问题 3）。

断言四件事：
  1. 代理白名单只认「相等 / 子域」，不能靠字符串后缀放行（notweibo.com）
  2. Cookie 只发给明确需要凭证的主机（api/upload.weibo.com、weibo.com/cn），
     图床 sinaimg / sinajs / weibocdn / qpic 一律不带
  3. 重定向手动跟随：每一跳重新判定主机与凭证，跳去非白名单直接拒绝
  4. 所有带凭证/密钥的请求都开启证书校验，且不自动跟随重定向
"""
from __future__ import annotations

import pathlib
import tempfile
import unittest
from unittest import mock

from . import _env
from backend import aihelper, main as m, settings
from weibo_im import crawler, media

GID = _env.DEFAULT_GID

PROXY_IMG = "https://wx1.sinaimg.cn/large/abc.jpg"
PROXY_MSGET = "https://upload.api.weibo.com/2/mss/msget?fid=1&imageType=origin"
WEIBO_PAGE = "https://weibo.com/ajax/profile/info"


class _Resp:
    def __init__(self, status=200, headers=None, payload=None):
        self.status_code = status
        self.headers = headers or {}
        self._payload = payload

    def close(self):
        pass

    def raise_for_status(self):
        if self.status_code >= 400:
            raise RuntimeError("HTTP %s" % self.status_code)

    def json(self):
        return self._payload or {}


class ProxyPolicyTest(unittest.TestCase):
    def test_host_matching_requires_domain_boundary(self):
        self.assertTrue(m._proxy_allowed(PROXY_IMG))
        self.assertTrue(m._proxy_allowed("https://mmbiz.qpic.cn/x.jpg"))
        self.assertFalse(m._proxy_allowed("https://notweibo.com/x.jpg"))
        self.assertFalse(m._proxy_allowed("https://evil.com/weibo.com/x.jpg"))
        self.assertFalse(m._proxy_allowed("file:///c:/windows/win.ini"))
        self.assertFalse(m._proxy_allowed("http://127.0.0.1:8766/api/bootstrap"))

    def test_credential_hosts(self):
        self.assertTrue(m._cred_allowed("upload.api.weibo.com"))
        self.assertTrue(m._cred_allowed("api.weibo.com"))
        self.assertTrue(m._cred_allowed("m.weibo.cn"))
        for h in ("wx1.sinaimg.cn", "img.t.sinajs.cn", "f.video.weibocdn.com",
                  "mmbiz.qpic.cn"):
            self.assertFalse(m._cred_allowed(h), h)
        # 微博自家子域算第一方（不是第三方图床），允许带凭证
        self.assertTrue(m._cred_allowed("image.storage.weibo.com"))


class ProxyOpenTest(unittest.TestCase):
    def _run(self, url, redirects=()):
        seen = []
        hops = list(redirects)

        def fake_get(u, **kw):
            seen.append((u, kw))
            if hops:
                return _Resp(302, {"Location": hops.pop(0)})
            return _Resp(200, {"Content-Type": "image/jpeg"})

        with mock.patch.object(m.requests, "get", side_effect=fake_get):
            resp, ctype = m._proxy_open(url)
        return seen, resp, ctype

    def test_image_cdn_gets_no_cookie(self):
        seen, _resp, _ct = self._run(PROXY_IMG)
        self.assertNotIn("Cookie", seen[0][1]["headers"])
        self.assertTrue(seen[0][1]["verify"], "必须校验证书")
        self.assertFalse(seen[0][1]["allow_redirects"], "重定向要自己接管")

    def test_weibo_hosts_get_cookie(self):
        for u in (PROXY_MSGET, WEIBO_PAGE):
            seen, _resp, _ct = self._run(u)
            self.assertIn("Cookie", seen[0][1]["headers"], u)
            self.assertIn("test_cookie_value", seen[0][1]["headers"]["Cookie"])

    def test_redirect_rechecks_credentials(self):
        """从 weibo.com 跳到图床：第二跳不能再带 Cookie。"""
        seen, _resp, _ct = self._run(WEIBO_PAGE, ["https://wx1.sinaimg.cn/x.jpg"])
        self.assertEqual(len(seen), 2)
        self.assertIn("Cookie", seen[0][1]["headers"])
        self.assertNotIn("Cookie", seen[1][1]["headers"])

    def test_redirect_to_foreign_host_rejected(self):
        with self.assertRaises(ValueError):
            self._run(WEIBO_PAGE, ["https://evil.example/x.jpg"])

    def test_relative_redirect_ok(self):
        seen, _resp, _ct = self._run("https://weibo.com/a", ["/b.jpg"])
        self.assertEqual(seen[1][0], "https://weibo.com/b.jpg")


class MediaRedirectTest(unittest.TestCase):
    """weibo_im/media.py 的下载流：手动跟跳，换域摘 Cookie。"""

    def test_redirect_drops_cookie(self):
        seen = []

        class R:
            def __init__(self, status, headers):
                self.status_code = status
                self.headers = headers

            def close(self):
                pass

        def fake_get(u, **kw):
            seen.append((u, kw))
            if len(seen) == 1:
                return R(302, {"Location": "https://wx1.sinaimg.cn/x.jpg"})
            return R(200, {"Content-Type": "image/jpeg"})

        with mock.patch("weibo_im.media.requests.get", side_effect=fake_get):
            media._open_stream("https://upload.api.weibo.com/2/mss/msget?fid=1",
                               {"Cookie": "SUB=secret"})
        self.assertIn("Cookie", seen[0][1]["headers"])
        self.assertNotIn("Cookie", seen[1][1]["headers"], "换域后不能再带微博 Cookie")
        self.assertFalse(seen[0][1]["allow_redirects"])
        self.assertTrue(seen[0][1]["verify"])


class LinkFetchCredentialTest(unittest.TestCase):
    """批量抓取的外链探测/下载（weibo_im/links.py）也不能泄露 Cookie。"""

    class _R:
        def __init__(self, status=200, headers=None, chunks=None):
            self.status_code = status
            self.headers = headers or {}
            self._chunks = chunks or []
            self.url = ""

        def close(self):
            pass

        def iter_content(self, chunk_size=65536):
            for c in self._chunks:
                yield c

    def setUp(self):
        from weibo_im import links
        _env.fresh_db()          # download_link_file 会写 link_files 表
        self.links = links
        self.tmp = tempfile.mkdtemp(dir=_env.TMP)
        self._old_root = links.FILES_ROOT
        links.set_cookie("SUB=secret_cookie")

    def tearDown(self):
        self.links.FILES_ROOT = self._old_root

    def _capture(self, url, headers=None, status=200, chunks=None):
        seen = []

        def fake_request(method, u, **kw):
            seen.append((method, u, kw))
            return self._R(status, headers or {}, chunks)

        with mock.patch.object(self.links.requests, "request", side_effect=fake_request):
            self.links.is_downloadable_file(url)
        return seen

    def test_external_link_gets_no_cookie(self):
        seen = self._capture("https://example.com/some/doc")
        self.assertNotIn("Cookie", seen[0][2]["headers"])
        self.assertTrue(seen[0][2]["verify"], "外链请求也要校验证书")
        self.assertFalse(seen[0][2]["allow_redirects"])

    def test_weibo_link_gets_cookie_over_https(self):
        seen = self._capture("https://weibo.com/abc/def")
        self.assertIn("Cookie", seen[0][2]["headers"])

    def test_weibo_link_over_http_gets_no_cookie(self):
        seen = self._capture("http://weibo.com/abc/def")
        self.assertNotIn("Cookie", seen[0][2]["headers"], "http 一律不发 Cookie")

    def test_redirect_drops_cookie(self):
        seen = []

        def fake_request(method, u, **kw):
            seen.append((u, kw))
            if len(seen) == 1:
                return self._R(302, {"Location": "https://example.com/real"})
            return self._R(200, {"Content-Type": "application/pdf"})

        with mock.patch.object(self.links.requests, "request", side_effect=fake_request):
            got = self.links.is_downloadable_file("https://weibo.com/abc")
        self.assertEqual(got[0], "pdf")
        self.assertIn("Cookie", seen[0][1]["headers"])
        self.assertNotIn("Cookie", seen[1][1]["headers"])

    def test_download_writes_under_media_root(self):
        self.links.set_media_root(self.tmp)
        body = self._R(200, {"Content-Length": "4", "Content-Type": "application/pdf"},
                       [b"abcd"])
        with mock.patch.object(self.links.requests, "request", return_value=body):
            r = self.links.download_link_file("https://x/y.pdf", "pdf", "1", GID)
        self.assertEqual(r["status"], "done")
        self.assertTrue(r["local_path"].startswith(str(pathlib.Path(self.tmp) / "files")))
        self.assertTrue(pathlib.Path(r["local_path"]).is_file())
        self.assertEqual(list((pathlib.Path(self.tmp) / "files").glob("*.part")), [])

    def test_download_length_mismatch_fails(self):
        self.links.set_media_root(self.tmp)
        body = self._R(200, {"Content-Length": "99"}, [b"abcd"])
        with mock.patch.object(self.links.requests, "request", return_value=body):
            r = self.links.download_link_file("https://x/z.pdf", "pdf", "1", GID)
        self.assertEqual(r["status"], "failed")


class TlsDefaultsTest(unittest.TestCase):
    def test_settings_default_true(self):
        self.assertTrue(settings.tls_verify())

    def test_http_target_never_gets_cookie(self):
        """主媒体代理也只对 https 的目标发 Cookie。"""
        seen = []

        def fake_get(u, **kw):
            seen.append(kw)
            return _Resp(200, {"Content-Type": "image/jpeg"})

        with mock.patch.object(m.requests, "get", side_effect=fake_get):
            m._proxy_open("http://upload.api.weibo.com/2/mss/msget?fid=1")
        self.assertNotIn("Cookie", seen[0]["headers"], "http 明文请求不能带登录态")

    def test_media_and_crawler_verify(self):
        self.assertTrue(media.TLS_VERIFY)
        self.assertTrue(crawler.make_session("SUB=x").verify)

    def test_ai_post_verifies_and_refuses_redirect(self):
        calls = {}

        def fake_post(url, **kw):
            calls.update(kw)
            return _Resp(302, {"Location": "https://evil.example/"})

        with mock.patch("requests.post", side_effect=fake_post):
            with self.assertRaises(Exception):
                aihelper._post_ai("https://api.deepseek.com/v1/chat/completions",
                                  {"model": "x"}, {"Authorization": "Bearer k"},
                                  timeout=5, attempts=1)
        self.assertTrue(calls.get("verify"))
        self.assertFalse(calls.get("allow_redirects"))

    def test_ai_post_rejects_tls_downgrade_flag(self):
        """_post_ai 不接受调用方关掉证书校验（verify 由 settings 决定）。"""
        import inspect
        src = inspect.getsource(aihelper._post_ai)
        self.assertIn("settings.tls_verify()", src)
        self.assertNotIn("verify=False", src)


if __name__ == "__main__":
    unittest.main()
