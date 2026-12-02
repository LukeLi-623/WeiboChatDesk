# -*- coding: utf-8 -*-
"""媒体下载回归测试（问题 4）。

三件事：
  1. 中断的下载不能留下「非空残缺文件」被下次当成已完成（原子改名）
  2. Content-Length 对不上 = 失败（连接被掐时 requests 不一定抛异常）
  3. 失败可重试：pending + attempts，直到上限才 failed
  4. 后端后台任务用的是内置实现（media.download_pending），不是 db 模块
"""
from __future__ import annotations

import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

from . import _env
import weibo_im.db as wdb
import weibo_im.media as media

GID = _env.DEFAULT_GID
URL = "https://wx1.sinaimg.cn/large/abc.jpg"


class FakeStream:
    def __init__(self, chunks, headers=None, status=200, fail_after=None):
        self.chunks = list(chunks)
        self.headers = headers or {}
        self.status_code = status
        self.fail_after = fail_after

    def iter_content(self, chunk_size=8192, **kw):
        for i, c in enumerate(self.chunks):
            if self.fail_after is not None and i >= self.fail_after:
                raise IOError("connection reset by peer")
            yield c


class MediaDownloadTest(unittest.TestCase):
    def setUp(self):
        _env.fresh_db()
        self.root = Path(tempfile.mkdtemp(dir=_env.TMP))
        self._old_root = media.MEDIA_ROOT
        media.MEDIA_ROOT = self.root
        media.set_cookie("SUB=test_cookie")

    def tearDown(self):
        media.MEDIA_ROOT = self._old_root

    def final_path(self, fid="fid1"):
        return self.root / "images" / f"{fid}.jpg"

    def parts(self):
        d = self.root / "images"
        return list(d.glob("*.part")) if d.is_dir() else []

    def test_interrupted_download_leaves_no_final_file(self):
        bad = FakeStream([b"abc", b"def"], headers={"Content-Length": "10"}, fail_after=1)
        with mock.patch.object(media.requests, "get", return_value=bad):
            r = media.download_file("fid1", URL, 1)
        self.assertEqual(r["status"], "failed")
        self.assertFalse(self.final_path().exists(), "残缺文件不能落到正式路径")
        self.assertEqual(self.parts(), [], "临时文件要清掉")

    def test_short_content_length_is_failure(self):
        short = FakeStream([b"01234"], headers={"Content-Length": "10",
                                                "Content-Type": "image/jpeg"})
        with mock.patch.object(media.requests, "get", return_value=short):
            r = media.download_file("fid1", URL, 1)
        self.assertEqual(r["status"], "failed")
        self.assertFalse(self.final_path().exists())

    def test_retry_after_failure_succeeds(self):
        bad = FakeStream([b"abc", b"def"], headers={"Content-Length": "10"}, fail_after=1)
        with mock.patch.object(media.requests, "get", return_value=bad):
            self.assertEqual(media.download_file("fid1", URL, 1)["status"], "failed")
        good = FakeStream([b"0123456789"], headers={"Content-Length": "10",
                                                    "Content-Type": "image/jpeg"})
        with mock.patch.object(media.requests, "get", return_value=good):
            r = media.download_file("fid1", URL, 1)
        self.assertEqual(r["status"], "done")
        self.assertEqual(self.final_path().read_bytes(), b"0123456789")
        self.assertEqual(self.parts(), [])

    def test_download_verifies_tls(self):
        good = FakeStream([b"x"], headers={"Content-Length": "1"})
        with mock.patch.object(media.requests, "get", return_value=good) as g:
            media.download_file("fid2", URL, 1)
        self.assertTrue(g.call_args.kwargs.get("verify"))

    def test_content_disposition_plus_decodes_to_space(self):
        """上游 filename= 是 URL 编码：`The+Book.epub` 应落成 `The Book.epub`。"""
        p = self.root / "files" / "fid9.bin"
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(b"x")
        new = media._patch_ext_from_response(
            str(p), "application/epub+zip",
            'attachment; filename="The+Book.epub"', "fid9")
        self.assertEqual(Path(new).name, "The Book.epub")

    def test_content_disposition_star_keeps_literal_plus(self):
        """RFC 5987 的 filename*= 里 `+` 是字面加号，不能当空格。"""
        p = self.root / "files" / "fid10.bin"
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(b"x")
        new = media._patch_ext_from_response(
            str(p), "application/pdf",
            "attachment; filename*=UTF-8''C%2B%2B%20Primer.pdf", "fid10")
        self.assertEqual(Path(new).name, "C++ Primer.pdf")


class MediaQueueRetryTest(unittest.TestCase):
    def setUp(self):
        _env.fresh_db()
        self.root = Path(tempfile.mkdtemp(dir=_env.TMP))
        self._old_root = media.MEDIA_ROOT
        media.MEDIA_ROOT = self.root

    def tearDown(self):
        media.MEDIA_ROOT = self._old_root

    def row(self, fid="f1"):
        r = wdb.get_conn().execute(
            "SELECT status, attempts FROM media_files WHERE fid=?", (fid,)).fetchone()
        return (r["status"], r["attempts"]) if r else (None, None)

    def test_pending_retries_then_done(self):
        wdb.save_media_file("f1", GID, "100", 1, URL)
        failed = {"status": "failed", "local_path": "", "file_size": 0, "md5": ""}
        with mock.patch.object(media, "download_file", return_value=failed):
            media.download_pending(limit=5)
        self.assertEqual(self.row(), ("pending", 1))     # 失败但可重试
        ok = {"status": "done", "local_path": "/x.jpg", "file_size": 3, "md5": "m"}
        with mock.patch.object(media, "download_file", return_value=ok):
            media.download_pending(limit=5)
        self.assertEqual(self.row(), ("done", 2))

    def test_gives_up_after_max_attempts(self):
        wdb.save_media_file("f2", GID, "101", 1, URL)
        failed = {"status": "failed", "local_path": "", "file_size": 0, "md5": ""}
        with mock.patch.object(media, "download_file", return_value=failed):
            for _ in range(media.MAX_ATTEMPTS):
                media.download_pending(limit=5)
        self.assertEqual(self.row("f2")[0], "failed")
        with mock.patch.object(media, "download_file", side_effect=AssertionError("不该再试")):
            self.assertEqual(media.download_pending(limit=5), 0)   # 不再被取出


class MediaRootWiringTest(unittest.TestCase):
    """内置下载器必须写到页面读取的那个 media_root，否则下载成功也显示不出来。"""

    def test_pipeline_points_downloader_at_configured_media_root(self):
        import tempfile
        from pathlib import Path as _P

        from backend import settings, store
        from backend.pipeline import Pipeline
        from weibo_im import links

        db = _env.fresh_db()
        root = _P(tempfile.mkdtemp(dir=_env.TMP)) / "media_root"
        cfg = dict(settings.get())
        cfg.update({"db_path": db, "watched_gids": [], "media_root": str(root)})
        old_media, old_links = media.MEDIA_ROOT, links.FILES_ROOT
        try:
            Pipeline(cfg)
            self.assertEqual(_P(media.MEDIA_ROOT), root)
            self.assertEqual(_P(links.FILES_ROOT), root / "files")
            good = FakeStream([b"xx"], headers={"Content-Length": "2",
                                                "Content-Type": "image/jpeg"})
            with mock.patch.object(media.requests, "get", return_value=good):
                r = media.download_file("rootfid", URL, 1)
            self.assertEqual(r["status"], "done")
            self.assertTrue(_P(r["local_path"]).is_relative_to(root), r["local_path"])
            # 页面用 /media/<rel> 取本地文件：路径必须落在 media_root 下才能映射
            url = store._media_abs_to_url({"media_root": str(root)}, r["local_path"])
            self.assertEqual(url, "/media/images/rootfid.jpg")
        finally:
            media.MEDIA_ROOT, links.FILES_ROOT = old_media, old_links


class DownloadTickWiringTest(unittest.TestCase):
    """后台任务必须走内置实现（旧代码调 PIPELINE.wdb.download_pending → AttributeError 被吞）。"""

    def test_tick_calls_builtin_media_module(self):
        import backend.main as m
        calls = {}

        class FakeMedia:
            def download_pending(self, limit=10, cookie=""):
                calls["args"] = (limit, cookie)
                return 3

        # wdb 上没有 download_pending（正是旧代码踩空的地方）
        fake_pipeline = SimpleNamespace(wmedia=FakeMedia(), wdb=SimpleNamespace())
        old = m.PIPELINE
        m.PIPELINE = fake_pipeline
        try:
            self.assertEqual(m._download_tick(), 3)
        finally:
            m.PIPELINE = old
        self.assertEqual(calls["args"][0], 6)


if __name__ == "__main__":
    unittest.main()
