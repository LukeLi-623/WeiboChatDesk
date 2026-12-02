# -*- coding: utf-8 -*-
"""分享包白名单/敏感路径过滤（不打包、不依赖 Git）。

真正的打包验证见 docs/RELEASING.md：在干净目录解压 ZIP 后跑测试。
"""
from __future__ import annotations

import os
import shutil
import subprocess
import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest import mock

from scripts import make_release as mr


class ReleaseFilterTest(unittest.TestCase):
    def test_source_paths_are_allowed(self):
        for p in ("backend/main.py", "frontend/app.js", "weibo_im/db.py",
                  "scripts/first_setup.py", "tests/test_onboarding.py",
                  "tests/test_credentials.py", "tests/_chrome.js",
                  "docs/CHANGELOG.md", "docs/screenshot.png",
                  "config.example.json", "start.bat", ".gitignore"):
            self.assertTrue(mr._allowed(p), p)
            self.assertFalse(mr._is_sensitive(p), p)

    def test_sensitive_paths_and_types_are_rejected(self):
        for p in ("config.json", "config.local.json", "data/weibo_im.db",
                  "data/profiles/1.md", "backend/cookie.env", ".env",
                  "docs/trace.har", "deploy/server.pem", "deploy/id.key",
                  "backend/cache/auth.token", "profiles/1.md",
                  ".snapshots/old/backend/main.py", "dist/app.zip",
                  "backend/main.pyc", "backend/weibo_im.db-wal",
                  "config.json.bak", "config.json.old", "config.json~",
                  "config.backup.json", "config_backup.json",
                  "Config.Json.Backup", "backup/config.json.bak"):
            self.assertTrue(mr._is_sensitive(p), p)

    def test_unknown_top_level_paths_are_not_included(self):
        for p in ("config.json", "data/demo/demo.db", ".snapshots/x.py",
                  "scratch/tool.py", "2026-01-01 00-00-00.txt"):
            self.assertFalse(mr._allowed(p), p)

    def test_env_variants_db_sidecars_and_case_are_rejected(self):
        for p in (".env.local", ".env.production", "backend/.env.test",
                  "data/weibo_im.db-backup", "backend/app.db.bak",
                  "data/sqlite-wal", "DATA/weibo_im.db", "Config.Json",
                  "Profiles/1.md", "Deploy/Server.PEM"):
            self.assertTrue(mr._is_sensitive(p), p)


def _fake_git(tree, contents=None):
    """只 mock git 输出：ls-tree 返回给定路径，show 返回给定内容。"""
    contents = contents or {}

    def fake(*args, binary=False):
        if args[0] == "rev-parse":
            return "0" * 40 + "\n"
        if args[0] == "show" and "-s" in args:
            return "1700000000\n"
        if args[0] == "ls-tree":
            return "\0".join(tree) + "\0"
        if args[0] == "show":
            path = args[1].split(":", 1)[1]
            data = contents.get(path, b"hello\n")
            return data if binary else data.decode("utf-8", "replace")
        raise AssertionError(f"unexpected git call: {args}")

    return fake


class ReleaseBuildGuardTest(unittest.TestCase):
    """打包前的敏感路径/内容自检：用假的 git 树，不碰真实仓库。"""

    def _build(self, tree, contents=None, check=None):
        with tempfile.TemporaryDirectory() as tmp, \
                mock.patch.object(mr, "_git", _fake_git(tree, contents)), \
                mock.patch.object(mr, "OUT_DIR", Path(tmp)):
            zip_path = mr.build("HEAD")
            if check is not None:
                check(zip_path)
            return zip_path

    def test_tracked_but_unlisted_sensitive_path_is_rejected(self):
        tree = sorted(mr.REQUIRED) + ["config.json"]
        with self.assertRaises(SystemExit) as cm:
            self._build(tree)
        self.assertIn("config.json", str(cm.exception))

    def test_config_json_backup_in_tree_is_rejected(self):
        tree = sorted(set(mr.REQUIRED) | {"config.json.bak", "config.backup.json"})
        with self.assertRaises(SystemExit) as cm:
            self._build(tree)
        msg = str(cm.exception)
        self.assertIn("config.json.bak", msg)
        self.assertIn("config.backup.json", msg)

    def test_private_key_content_is_rejected(self):
        contents = {"backend/main.py":
                    b"-----BEGIN " + b"ENCRYPTED " + b"PRIVATE KEY-----\n"}
        with self.assertRaises(SystemExit) as cm:
            self._build(sorted(mr.REQUIRED), contents)
        self.assertIn("私钥", str(cm.exception))

    def test_clean_tree_builds(self):
        def check(zip_path):
            self.assertTrue(Path(zip_path).exists(), zip_path)
        self._build(sorted(mr.REQUIRED), check=check)


class ReleaseBatchLineEndingTest(unittest.TestCase):
    """最终 ZIP 内的 .bat/.cmd 必须是 CRLF：Git blob 是 LF，cmd.exe 会截断 LF 批处理。"""

    LF_BAT = b"@echo off\nset local\ncd /d \"%~dp0\"\ncho hello\n"
    CRLF_BAT = b"@echo off\r\nset local\r\ncd /d \"%~dp0\"\r\ncho hello\r\n"
    # 混合行尾 + 纯 LF + 孤立 CR，全部应规范成 CRLF
    MIXED_CMD = b"@echo off\r\nrem a\nrem b\rrem c\r\n"
    PY_SRC = b"def f():\n    return 1\n\r\n# trailing\r\n"

    def _zip_bytes(self, contents):
        tree = sorted(set(mr.REQUIRED) | set(contents))
        holder = {}

        with tempfile.TemporaryDirectory() as tmp, \
                mock.patch.object(mr, "_git", _fake_git(tree, contents)), \
                mock.patch.object(mr, "OUT_DIR", Path(tmp)):
            mr.build("HEAD")
            zips = list(Path(tmp).glob("*.zip"))
            self.assertEqual(len(zips), 1, zips)
            with zipfile.ZipFile(zips[0]) as z:
                for name in z.namelist():
                    self.assertTrue(name.startswith(mr.ZIP_ROOT + "/"), name)
                    holder[name.split("/", 1)[1]] = z.read(name)
        return holder

    def _assert_all_crlf(self, data, label):
        self.assertFalse(data.startswith(b"\xef\xbb\xbf"), f"{label} 不应带 BOM")
        self.assertNotIn(b"\r\r", data, label)
        # 去掉所有 CRLF 后不得残留任何换行符（既无裸 LF 也无裸 CR）
        rest = data.replace(b"\r\n", b"")
        self.assertNotIn(b"\n", rest, f"{label} 含裸 LF")
        self.assertNotIn(b"\r", rest, f"{label} 含裸 CR")

    def test_lf_and_crlf_bat_are_both_crlf_in_final_zip(self):
        contents = {
            "demo.bat": self.LF_BAT,
            "start.bat": self.CRLF_BAT,
            "scripts/build.cmd": self.MIXED_CMD,
        }
        data = self._zip_bytes(contents)
        for name in ("demo.bat", "start.bat", "scripts/build.cmd"):
            self.assertIn(name, data)
            self._assert_all_crlf(data[name], name)
        # CRLF 输入保持不变，LF 输入只换行尾
        self.assertEqual(data["start.bat"], self.CRLF_BAT)
        self.assertEqual(data["demo.bat"], self.LF_BAT.replace(b"\n", b"\r\n"))

    def test_non_bat_bytes_are_untouched(self):
        contents = {
            "demo.bat": self.LF_BAT,
            "backend/main.py": self.PY_SRC,
            "README.md": b"# title\n\nbody\n",
        }
        data = self._zip_bytes(contents)
        self.assertEqual(data["backend/main.py"], self.PY_SRC)
        self.assertEqual(data["README.md"], b"# title\n\nbody\n")
        self._assert_all_crlf(data["demo.bat"], "demo.bat")


class GitignoreConfigBackupTest(unittest.TestCase):
    """本地 config 备份必须被忽略，但示例模板 config.example.json 必须可提交。

    发布 ZIP 解压后没有 .git；测试在临时 Git 仓库里复制 .gitignore，
    这样既能验证规则，也不依赖发布目录本身是仓库。
    """

    def _ignored(self, path):
        git = shutil.which("git")
        if not git:
            self.skipTest("没有 git，跳过 .gitignore 行为检查")
        src = mr.ROOT / ".gitignore"
        self.assertTrue(src.is_file(), src)
        with tempfile.TemporaryDirectory() as tmp:
            shutil.copy2(src, Path(tmp) / ".gitignore")
            # Windows 下 mock.patch.dict(os.environ) 恢复空值时，
            # 原生进程环境可能丢失该变量；显式传递完整环境。
            env = os.environ.copy()
            init = subprocess.run(
                [git, "init", "-q", tmp],
                env=env, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, check=False)
            self.assertEqual(
                init.returncode, 0,
                "git init 失败，无法检查 .gitignore：" + init.stderr.decode("utf-8", "replace"))
            r = subprocess.run(
                [git, "-C", tmp, "check-ignore", "--no-index", "-q", "--", path],
                env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=False)
        self.assertIn(r.returncode, (0, 1), f"git check-ignore 执行失败：{path}")
        return r.returncode == 0

    def test_backup_variants_ignored_but_example_is_not(self):
        for p in ("config.json", "config.json.bak", "config.json.old",
                  "config.json~", "config.backup.json", "config_backup.json",
                  "config.local.json"):
            self.assertTrue(self._ignored(p), p)
        self.assertFalse(self._ignored("config.example.json"))


if __name__ == "__main__":
    unittest.main()
