# -*- coding: utf-8 -*-
"""文件消息回归：卡片显示原名、保存下来的也是原名，zip/epub 不再弹空白标签页。

覆盖四处：
  1. 占位文本（分享文件 / 文件消息）不能盖住真实文件名，落盘名里的 `+`、fid 尾巴要清掉
  2. 文件 URL 必须带 name，服务端才能回 Content-Disposition
  3. /media 响应：PDF/HTML inline，zip/epub attachment，中文名走 filename*
  4. 主动文档（HTML/XHTML/SVG/XML）预览带严格 sandbox CSP，脚本/外部资源/表单/连接禁用

本文件所有群名、附件名与 ID 均为虚构测试样例，不对应任何真实消息或文件。
"""
from __future__ import annotations

import asyncio
import hashlib
import tempfile
import unittest
from pathlib import Path
from unittest import mock
from urllib.parse import quote

from . import _env
from backend import main as m
from backend import store


TEST_ID = "0000000000000000"


class _Params(dict):
    def get(self, k, default=None):
        return dict.get(self, k, default)


class _Req:
    def __init__(self, params=None, path_params=None):
        self.query_params = _Params(params or {})
        self.path_params = path_params or {}


def _assert_sandbox_csp(tc, resp):
    csp = resp.headers.get("content-security-policy")
    tc.assertIsNotNone(csp, "主动文档缺少 Content-Security-Policy")
    tc.assertIn("sandbox", csp)
    tc.assertIn("default-src 'none'", csp)
    tc.assertIn("form-action 'none'", csp)
    tc.assertIn("base-uri 'none'", csp)
    tc.assertNotIn("allow-scripts", csp)
    tc.assertNotIn("allow-same-origin", csp)
    tc.assertEqual(resp.headers.get("x-content-type-options"), "nosniff")


class FileDisplayNameTest(unittest.TestCase):
    def test_generic_text_uses_local_basename(self):
        n = store._file_display_name(
            "分享文件",
            r"C:\m\files\示例文档+(虚构作者)+(测试合集).epub",
            "https://upload.api.weibo.com/2/mss/msget?fid=1")
        self.assertEqual(n, "示例文档 (虚构作者) (测试合集).epub")

    def test_fid_suffix_and_bin_are_cleaned(self):
        self.assertEqual(
            store._file_display_name("", r"C:\m\files\qr." + TEST_ID + ".html"),
            "qr.html")
        # .bin 没有可读信息：保留消息文本里的原名
        self.assertEqual(
            store._file_display_name("虚构说明文档.md",
                                     r"C:\m\files" + "\\" + TEST_ID + ".bin"),
            "虚构说明文档.md")

    def test_bracketed_prefix_is_stripped(self):
        self.assertEqual(
            store._file_display_name("[文件]示例群_虚构年度档案.html", ""),
            "示例群_虚构年度档案.html")

    def test_no_useful_name(self):
        self.assertEqual(store._file_display_name("分享文件", "", ""), "未命名文件")

    def test_real_filename_wins_over_fid_name(self):
        self.assertEqual(
            store._file_display_name("2099-01《示例手册》.epub",
                                     r"C:\m\files\2099-01《示例手册》." + TEST_ID + ".epub"),
            "2099-01《示例手册》.epub")


class EnrichFileTest(unittest.TestCase):
    def setUp(self):
        _env.fresh_db()
        self.root = Path(tempfile.mkdtemp(dir=_env.TMP)) / "media"
        (self.root / "files").mkdir(parents=True)

    def row(self, text, local):
        return {
            "mid": "m-file-1", "gid": _env.DEFAULT_GID, "created_at": 1700000000000,
            "sender_id": 1, "sender_name": "u", "msg_type": 321, "msg_type_name": "",
            "media_type": 5, "text": text, "fid": "f1",
            "media_orig_url": "https://upload.api.weibo.com/2/mss/msget?fid=f1&source=209678993",
            "media_local_path": str(local), "pic_infos": "[]", "url_objects": "[]",
            "raw_json": "{}",
        }

    def test_file_url_carries_original_name_for_content_disposition(self):
        local = self.root / "files" / "示例文档+(虚构作者).epub"
        local.write_bytes(b"PK")
        msg = store.enrich_row(self.row("分享文件", local), {"media_root": str(self.root)})
        self.assertEqual(msg["kind"], "file")
        self.assertEqual(msg["file"]["name"], "示例文档 (虚构作者).epub")
        self.assertTrue(msg["file"]["local"])
        self.assertTrue(msg["file"]["url"].startswith("/media/files/"))
        self.assertIn("name=" + quote("示例文档 (虚构作者).epub", safe=""),
                      msg["file"]["url"])


class MediaResponseTest(unittest.TestCase):
    def setUp(self):
        self.root = Path(tempfile.mkdtemp(dir=_env.TMP)) / "media"
        (self.root / "files").mkdir(parents=True)
        self._old = m.CFG["media_root"]
        m.CFG["media_root"] = str(self.root)

    def tearDown(self):
        m.CFG["media_root"] = self._old

    def call(self, rel, name=None):
        q = {"name": name} if name is not None else {}
        return asyncio.run(m.media_file(_Req(q, {"path": rel})))

    def test_zip_is_attachment_with_original_utf8_name(self):
        (self.root / "files" / "123.zip").write_bytes(b"PK\x03\x04")
        resp = self.call("files/123.zip", "示例合集_重排版.zip")
        cd = resp.headers["content-disposition"]
        self.assertTrue(cd.startswith("attachment;"), cd)
        self.assertIn("filename*=UTF-8''" + quote("示例合集_重排版.zip", safe=""), cd)

    def test_pdf_is_inline_so_browser_viewer_opens(self):
        (self.root / "files" / "123.pdf").write_bytes(b"%PDF-1.4")
        resp = self.call("files/123.pdf", "示例日报_000000.pdf")
        cd = resp.headers["content-disposition"]
        self.assertTrue(cd.startswith("inline;"), cd)
        self.assertIn("filename*=UTF-8''" + quote("示例日报_000000.pdf", safe=""), cd)

    def test_html_preview_is_inline_and_sandboxed_with_or_without_name(self):
        (self.root / "files" / "123.html").write_bytes(
            b"<!doctype html><html><body><p>static</p></body></html>")
        for name in (None, "示例看板.html"):
            with self.subTest(name=name):
                resp = self.call("files/123.html", name)
                if name:
                    self.assertTrue(
                        resp.headers["content-disposition"].startswith("inline;"))
                _assert_sandbox_csp(self, resp)

    def test_active_document_variants_are_sandboxed(self):
        cases = {
            "a.xhtml": b"<html xmlns=\"http://www.w3.org/1999/xhtml\"></html>",
            "b.svg": b"<svg xmlns=\"http://www.w3.org/2000/svg\"></svg>",
            "c.xml": b"<?xml version=\"1.0\"?><root/>",
        }
        for rel, body in cases.items():
            with self.subTest(rel=rel):
                (self.root / "files" / rel).write_bytes(body)
                _assert_sandbox_csp(self, self.call("files/" + rel))

    def test_active_document_detected_from_actual_file_not_query_name(self):
        # 查询名伪装成 .txt，实际落盘是 .html：仍须隔离
        (self.root / "files" / "real.html").write_bytes(
            b"<!doctype html><html></html>")
        _assert_sandbox_csp(self, self.call("files/real.html", "伪装文本.txt"))
        # 没有可识别类型、MIME 只是 octet-stream：统一加隔离头
        (self.root / "files" / "fid.bin").write_bytes(
            b"<!doctype html><html></html>")
        _assert_sandbox_csp(self, self.call("files/fid.bin"))
        (self.root / "files" / "unknown.bin").write_bytes(b"example")
        _assert_sandbox_csp(self, self.call("files/unknown.bin"))

    def test_safe_media_has_no_csp_but_nosniff(self):
        (self.root / "files" / "a.pdf").write_bytes(b"%PDF-1.4")
        (self.root / "files" / "a.txt").write_bytes(b"<p>plain text</p>")
        (self.root / "files" / "a.jpg").write_bytes(b"\xff\xd8")
        (self.root / "files" / "a.mp4").write_bytes(b"\x00\x00\x00\x18ftypmp42")
        (self.root / "files" / "a.zip").write_bytes(b"PK\x03\x04")
        cases = (
            ("files/a.pdf", "示例.pdf", "inline;"),
            ("files/a.txt", "示例文本.txt", "inline;"),
            ("files/a.jpg", "示例图片.jpg", "inline;"),
            ("files/a.mp4", "示例视频.mp4", "inline;"),
            ("files/a.zip", "示例压缩包.zip", "attachment;"),
        )
        for rel, name, disposition in cases:
            with self.subTest(rel=rel):
                resp = self.call(rel, name)
                self.assertNotIn("content-security-policy", resp.headers)
                self.assertEqual(resp.headers.get("x-content-type-options"), "nosniff")
                self.assertTrue(
                    resp.headers["content-disposition"].startswith(disposition))

    def test_legacy_image_url_without_name_has_no_disposition(self):
        (self.root / "files" / "a.jpg").write_bytes(b"\xff\xd8")
        resp = self.call("files/a.jpg")
        self.assertNotIn("content-disposition", resp.headers)
        self.assertEqual(resp.headers.get("x-content-type-options"), "nosniff")

    def test_bin_local_file_uses_original_name_for_content_type(self):
        # 落盘名是 fid.bin，原名叫 .md：不能按 octet-stream 下发，否则点开只会下载
        (self.root / "files" / "fid.bin").write_bytes(b"# title")
        resp = self.call("files/fid.bin", "虚构说明.md")
        self.assertTrue(resp.headers["content-type"].startswith("text/markdown"),
                        resp.headers["content-type"])
        self.assertTrue(resp.headers["content-disposition"].startswith("inline;"))

    def test_path_traversal_and_illegal_chars_are_stripped(self):
        (self.root / "files" / "123.zip").write_bytes(b"PK")
        resp = self.call("files/123.zip", '../../etc/pass:wd?.zip')
        cd = resp.headers["content-disposition"]
        self.assertNotIn("..", cd)
        self.assertIn("filename=\"pass_wd_.zip\"", cd)

    def test_proxy_file_download_uses_original_name(self):
        """.bin 没落盘时前端走 /api/proxy：缓存命中也必须回原名 + attachment。"""
        url = "https://wx1.sinaimg.cn/large/example.jpg"
        key = hashlib.sha1(url.encode("utf-8")).hexdigest()
        root = Path(tempfile.mkdtemp(dir=_env.TMP)) / "proxy"
        sub = root / key[:2]
        sub.mkdir(parents=True)
        (sub / (key + ".zip")).write_bytes(b"PK")
        old = m.PROXY_CACHE
        m.PROXY_CACHE = root
        try:
            resp = asyncio.run(m.api_proxy(_Req({"u": url, "name": "示例压缩包.zip"})))
        finally:
            m.PROXY_CACHE = old
        cd = resp.headers["content-disposition"]
        self.assertTrue(cd.startswith("attachment;"), cd)
        self.assertIn("filename*=UTF-8''" + quote("示例压缩包.zip", safe=""), cd)
        self.assertEqual(resp.headers.get("x-content-type-options"), "nosniff")

    def test_proxy_cached_active_document_is_sandboxed(self):
        root = Path(tempfile.mkdtemp(dir=_env.TMP)) / "proxy"
        old = m.PROXY_CACHE
        m.PROXY_CACHE = root
        try:
            for suffix in (".html", ".bin"):
                url = "https://wx1.sinaimg.cn/large/example-%s.jpg" % suffix[1:]
                key = hashlib.sha1(url.encode("utf-8")).hexdigest()
                sub = root / key[:2]
                sub.mkdir(parents=True, exist_ok=True)
                (sub / (key + suffix)).write_bytes(
                    b"<!doctype html><html><body>static</body></html>")
                for name in (None, "示例页面.html"):
                    with self.subTest(suffix=suffix, name=name):
                        q = {"u": url}
                        if name:
                            q["name"] = name
                        resp = asyncio.run(m.api_proxy(_Req(q)))
                        _assert_sandbox_csp(self, resp)
        finally:
            m.PROXY_CACHE = old

    def test_proxy_streaming_active_document_is_sandboxed(self):
        body = b"<!doctype html><html><body>static</body></html>"

        class Upstream:
            def __init__(self):
                self.headers = {"Content-Type": "text/html; charset=utf-8"}

            def iter_content(self, size):
                yield body

            def close(self):
                pass

        root = Path(tempfile.mkdtemp(dir=_env.TMP)) / "proxy"
        old = m.PROXY_CACHE
        m.PROXY_CACHE = root
        try:
            for idx, name in enumerate((None, "示例页面.html")):
                url = "https://wx1.sinaimg.cn/large/stream-%d.jpg" % idx
                q = {"u": url}
                if name:
                    q["name"] = name
                with self.subTest(name=name), \
                        mock.patch.object(m, "_proxy_open",
                                          side_effect=lambda _u: (
                                              Upstream(), "text/html; charset=utf-8")):
                    async def run():
                        resp = await m.api_proxy(_Req(q))
                        chunks = [c async for c in resp.body_iterator]
                        return resp, b"".join(chunks)
                    resp, data = asyncio.run(run())
                self.assertEqual(data, body)
                _assert_sandbox_csp(self, resp)
        finally:
            m.PROXY_CACHE = old


if __name__ == "__main__":
    unittest.main()
