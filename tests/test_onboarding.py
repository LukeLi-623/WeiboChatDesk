# -*- coding: utf-8 -*-
"""首次配置向导回归：全部离线假输入，不联网、不读写真实配置/数据库。

覆盖：取消、已有 Cookie 过期、群列表失败后重试、全新成功、无效输入重试、
外置 cookie 优先级、已有配置保留、凭证只发给 api.weibo.com + TLS 校验。
"""
from __future__ import annotations

import contextlib
import io
import json
import os
import shutil
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from . import _env
from backend import settings
from scripts import check_ready
from scripts import first_setup as fs

ROOT = Path(__file__).resolve().parent.parent
G1, G2 = 1001, 1002
GROUPS = [
    {"id": G1, "name": "群一", "member_count": 3},
    {"id": G2, "name": "群二", "member_count": 5},
    {"id": G1, "name": "重复群一", "member_count": 3},   # 重复群号：必须去重
]


def _seed_db(path: Path, cookie: str = "") -> None:
    import weibo_im.db as wdb
    path.parent.mkdir(parents=True, exist_ok=True)
    wdb.set_db_path(str(path))
    wdb._local.conn = None
    wdb.init_db()
    if cookie:
        wdb.set_cookie(cookie)


class OnboardingTest(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="wcd_onboard_", dir=_env.TMP))
        shutil.copy(ROOT / "config.example.json", self.tmp / "config.example.json")
        self.cfg_path = self.tmp / "config.json"

    def tearDown(self):
        import weibo_im.db as wdb
        try:
            if wdb._local.conn is not None:
                wdb._local.conn.close()
        except Exception:
            pass
        wdb._local.conn = None
        shutil.rmtree(self.tmp, ignore_errors=True)

    def _run(self, secrets, answers, validate=None, groups=None):
        validate = validate or (lambda c: ("42", "我"))
        if groups is None:
            groups = lambda c: list(GROUPS)
        out = io.StringIO()
        with mock.patch.object(fs, "_ask_secret", side_effect=list(secrets)), \
             mock.patch.object(fs, "_ask", side_effect=list(answers)), \
             mock.patch.object(fs, "validate_cookie", side_effect=validate), \
             mock.patch.object(fs, "fetch_joined_groups", side_effect=groups), \
             contextlib.redirect_stdout(out):
            code = fs.main(root=self.tmp)
        return code, out.getvalue()

    # ── 取消 / 不完整 ─────────────────────────────────────
    def test_cancel_at_cookie_leaves_no_config(self):
        code, out = self._run(["q"], [])
        self.assertEqual(code, fs.EXIT_CANCELLED)
        self.assertFalse(self.cfg_path.exists(), "取消后不能留下 config.json")
        self.assertIn("已取消", out)

    def test_cancel_after_group_fetch_failure(self):
        calls = {"n": 0}

        def boom(cookie):
            calls["n"] += 1
            raise RuntimeError("网络不可用")

        code, out = self._run(["SUB=new"], ["", "q"], groups=boom)
        self.assertEqual(code, fs.EXIT_CANCELLED)
        self.assertFalse(self.cfg_path.exists())
        self.assertEqual(calls["n"], 2, "失败后回车重试应再次拉取，然后 q 退出")
        self.assertIn("拉取群列表失败", out)

    def test_empty_group_list_cannot_complete(self):
        code, _ = self._run(["SUB=new"], ["", "q"], groups=lambda c: [])
        self.assertEqual(code, fs.EXIT_CANCELLED)
        self.assertFalse(self.cfg_path.exists())

    def test_expired_existing_cookie_is_not_kept_on_enter(self):
        db = self.tmp / "data" / "weibo_im.db"
        _seed_db(db, "SUB=expired")
        self.cfg_path.write_text(json.dumps({
            "db_path": str(db), "watched_gids": [G1], "port": 8766,
        }), encoding="utf-8")
        before = self.cfg_path.read_text(encoding="utf-8")

        def expired(cookie):
            raise RuntimeError("Cookie 已失效（未登录，error 21301）")

        # 回车想沿用过期 Cookie → 必须被拒绝并继续要输入；随后 q 取消
        code, out = self._run(["", "q"], [], validate=expired)
        self.assertEqual(code, fs.EXIT_CANCELLED)
        self.assertIn("需要粘贴一个新的 Cookie", out)
        self.assertEqual(self.cfg_path.read_text(encoding="utf-8"), before,
                         "取消后已有配置必须原样保留")

    # ── 全新安装成功 ──────────────────────────────────────
    def test_fresh_install_success_dedupes_and_only_joined_groups(self):
        code, out = self._run(["SUB=good"], ["1,2,1", "1"], groups=lambda c: list(GROUPS))
        self.assertEqual(code, fs.EXIT_OK, out[-800:])
        cfg = json.loads(self.cfg_path.read_text(encoding="utf-8"))
        self.assertEqual(cfg["watched_gids"], [G1, G2], "选群要按顺序去重")
        self.assertFalse(cfg.get("send_enabled"), "新装默认关闭真实发送")
        import weibo_im.db as wdb
        wdb.set_db_path(cfg["db_path"] if Path(cfg["db_path"]).is_absolute()
                        else str(self.tmp / cfg["db_path"]))
        wdb._local.conn = None
        self.assertEqual(wdb.get_cookie(), "SUB=good")
        self.assertIn("全部完成", out)

    def test_invalid_selection_retries_then_accepts_only_joined(self):
        code, out = self._run(["SUB=good"], ["999", "2"])
        self.assertEqual(code, fs.EXIT_OK)
        cfg = json.loads(self.cfg_path.read_text(encoding="utf-8"))
        self.assertEqual(cfg["watched_gids"], [G2])
        self.assertIn("无效选择", out)
        self.assertTrue(self.cfg_path.exists())

    def test_final_hint_brackets_explicit_ipv6_url(self):
        db = self.tmp / "data" / "weibo_im.db"
        _seed_db(db, "SUB=valid")
        self.cfg_path.write_text(json.dumps({
            "db_path": str(db), "watched_gids": [G1],
            "host": "::1", "port": 9012,
        }), encoding="utf-8")
        code, out = self._run([""], [""])
        self.assertEqual(code, fs.EXIT_OK, out[-800:])
        self.assertIn("http://[::1]:9012/", out)

    def test_group_fetch_failure_can_retry_and_succeed(self):
        seq = [RuntimeError("第一次超时"), list(GROUPS)]

        def flaky(cookie):
            v = seq.pop(0)
            if isinstance(v, Exception):
                raise v
            return v

        code, out = self._run(["SUB=good"], ["", "1"], groups=flaky)
        self.assertEqual(code, fs.EXIT_OK)
        self.assertEqual(json.loads(self.cfg_path.read_text(encoding="utf-8"))["watched_gids"], [G1])
        self.assertIn("拉取群列表失败", out)

    # ── 已有配置 / 外置 cookie ────────────────────────────
    def test_existing_config_preserved_and_external_cookie_preferred(self):
        db = self.tmp / "data" / "weibo_im.db"
        _seed_db(db, "SUB=from_db")
        env_file = self.tmp / "cookie.env"
        env_file.write_text("WEIBO_COOKIE=SUB=from_env\n", encoding="utf-8")
        self.cfg_path.write_text(json.dumps({
            "db_path": str(db), "cookie_env_path": str(env_file),
            "watched_gids": [G1], "port": 9123, "custom_flag": "keep-me",
            "send_enabled": True,
        }), encoding="utf-8")
        seen = []

        def validate(cookie):
            seen.append(cookie)
            return "42", "我"

        code, _ = self._run([""], [""], validate=validate, groups=lambda c: list(GROUPS))
        self.assertEqual(code, fs.EXIT_OK)
        self.assertEqual(seen, ["SUB=from_env"], "外置 cookie 文件优先于数据库")
        cfg = json.loads(self.cfg_path.read_text(encoding="utf-8"))
        self.assertEqual(cfg["port"], 9123)
        self.assertEqual(cfg["custom_flag"], "keep-me")
        self.assertTrue(cfg["send_enabled"], "已有用户的发送开关不能被向导改掉")
        self.assertEqual(cfg["watched_gids"], [G1])

    def test_cancel_after_existing_config_keeps_file(self):
        db = self.tmp / "data" / "weibo_im.db"
        _seed_db(db, "SUB=valid")
        self.cfg_path.write_text(json.dumps({
            "db_path": str(db), "watched_gids": [G1], "port": 8767,
        }), encoding="utf-8")
        before = self.cfg_path.read_text(encoding="utf-8")
        # 当前 cookie 有效 → 回车可保留；随后在群选择里 q 取消
        code, _ = self._run([""], ["q"])
        self.assertEqual(code, fs.EXIT_CANCELLED)
        self.assertEqual(self.cfg_path.read_text(encoding="utf-8"), before)

    # ── 外置 cookie → 本地库 的切换确认 ──────────────────
    def _external_setup(self):
        db = self.tmp / "data" / "weibo_im.db"
        _seed_db(db, "SUB=from_db")
        env_file = self.tmp / "cookie.env"
        env_file.write_text("WEIBO_COOKIE=SUB=from_env\n", encoding="utf-8")
        self.cfg_path.write_text(json.dumps({
            "db_path": str(db), "cookie_env_path": str(env_file),
            "watched_gids": [G1], "port": 9123, "custom_flag": "keep-me",
        }), encoding="utf-8")
        return db, env_file, self.cfg_path.read_text(encoding="utf-8")

    def test_new_cookie_with_external_source_needs_confirm_then_clears_path(self):
        db, env_file, before = self._external_setup()
        code, out = self._run(["SUB=new"], ["", "y"], validate=lambda c: ("42", "我"))
        self.assertEqual(code, fs.EXIT_OK, out[-800:])
        cfg = json.loads(self.cfg_path.read_text(encoding="utf-8"))
        self.assertFalse(str(cfg.get("cookie_env_path") or "").strip(),
                         "确认后配置里的外置来源应被清空")
        self.assertEqual(cfg["custom_flag"], "keep-me")
        self.assertEqual(env_file.read_text(encoding="utf-8"),
                         "WEIBO_COOKIE=SUB=from_env\n", "外置文件必须原样保留")
        import weibo_im.db as wdb
        wdb.set_db_path(str(db))
        wdb._local.conn = None
        self.assertEqual(wdb.get_cookie(), "SUB=new")
        self.assertIn("外置 cookie 文件", out)
        self.assertIn("cookie_env_path 会被清空", out)

    def test_new_cookie_with_external_source_refused_cancels_without_changes(self):
        db, env_file, before = self._external_setup()
        code, _ = self._run(["SUB=new"], ["", "n"], validate=lambda c: ("42", "我"))
        self.assertEqual(code, fs.EXIT_CANCELLED)
        self.assertEqual(self.cfg_path.read_text(encoding="utf-8"), before)
        self.assertEqual(env_file.read_text(encoding="utf-8"),
                         "WEIBO_COOKIE=SUB=from_env\n")
        import weibo_im.db as wdb
        wdb.set_db_path(str(db))
        wdb._local.conn = None
        self.assertEqual(wdb.get_cookie(), "SUB=from_db",
                         "取消后数据库里的旧凭证不能变")

    def test_enter_keeps_external_cookie_path_untouched(self):
        db, env_file, _ = self._external_setup()
        seen = []

        def validate(cookie):
            seen.append(cookie)
            return "42", "我"

        before = self.cfg_path.read_text(encoding="utf-8")
        code, _ = self._run([""], [""], validate=validate)
        self.assertEqual(code, fs.EXIT_OK)
        self.assertEqual(seen, ["SUB=from_env"], "保持旧凭证时不读库、不改来源")
        cfg = json.loads(self.cfg_path.read_text(encoding="utf-8"))
        self.assertEqual(cfg["cookie_env_path"], str(env_file))
        self.assertEqual(json.loads(before)["cookie_env_path"], cfg["cookie_env_path"])
        import weibo_im.db as wdb
        wdb.set_db_path(str(db))
        wdb._local.conn = None
        self.assertEqual(wdb.get_cookie(), "SUB=from_db")

    # ── 旧监控群不在可选列表时不能写空群 ──────────────────
    def test_stale_watched_gid_enter_reprompts_and_cancel_keeps_config(self):
        db = self.tmp / "data" / "weibo_im.db"
        _seed_db(db, "SUB=valid")
        self.cfg_path.write_text(json.dumps({
            "db_path": str(db), "watched_gids": [999], "port": 8766,
        }), encoding="utf-8")
        before = self.cfg_path.read_text(encoding="utf-8")
        groups = lambda c: [{"id": 111, "name": "唯一可选群", "member_count": 1}]
        code, out = self._run([""], ["", "q"], validate=lambda c: ("42", "我"), groups=groups)
        self.assertEqual(code, fs.EXIT_CANCELLED)
        self.assertIn("不能原样保留", out)
        self.assertEqual(self.cfg_path.read_text(encoding="utf-8"), before,
                         "取消后原 config 必须原样保留（不能被写成空群）")

    def test_stale_watched_gid_requires_pick_then_writes_new_group(self):
        db = self.tmp / "data" / "weibo_im.db"
        _seed_db(db, "SUB=valid")
        self.cfg_path.write_text(json.dumps({
            "db_path": str(db), "watched_gids": [999], "port": 8766,
        }), encoding="utf-8")
        groups = lambda c: [{"id": 111, "name": "唯一可选群", "member_count": 1}]
        code, out = self._run([""], ["", "1"], validate=lambda c: ("42", "我"), groups=groups)
        self.assertEqual(code, fs.EXIT_OK, out[-800:])
        self.assertEqual(json.loads(self.cfg_path.read_text(encoding="utf-8"))["watched_gids"], [111])

    # ── 安全输入 / 损坏配置 / 写失败 ──────────────────────
    def test_ask_secret_never_falls_back_to_echoing_input(self):
        with mock.patch.object(fs.getpass, "getpass",
                               side_effect=fs.getpass.GetPassWarning("no tty")), \
             mock.patch.object(fs, "_ask", side_effect=AssertionError("不能回退到 input")):
            with self.assertRaises(fs.StepFailed) as cm:
                fs._ask_secret("cookie: ")
        self.assertIn("不支持安全输入", str(cm.exception))

    def test_corrupt_existing_config_is_not_silently_overwritten(self):
        db = self.tmp / "data" / "weibo_im.db"
        _seed_db(db, "SUB=valid")
        self.cfg_path.write_text("{not json", encoding="utf-8")
        code, out = self._run([], [])
        self.assertEqual(code, fs.EXIT_INCOMPLETE)
        self.assertIn("损坏", out)
        self.assertEqual(self.cfg_path.read_text(encoding="utf-8"), "{not json",
                         "损坏的原配置必须原样保留")

    def test_config_write_failure_restores_old_db_cookie_and_hides_path(self):
        db = self.tmp / "data" / "weibo_im.db"
        _seed_db(db, "SUB=old_account")
        self.cfg_path.write_text(json.dumps({
            "db_path": str(db), "watched_gids": [G1], "port": 8766,
        }), encoding="utf-8")
        before = self.cfg_path.read_text(encoding="utf-8")
        with mock.patch.object(fs, "_atomic_write_json", side_effect=OSError("disk full")):
            code, out = self._run(["SUB=new_account"], ["", ""])
        self.assertEqual(code, fs.EXIT_INCOMPLETE)
        self.assertEqual(self.cfg_path.read_text(encoding="utf-8"), before)
        import weibo_im.db as wdb
        wdb.set_db_path(str(db))
        wdb._local.conn = None
        self.assertEqual(wdb.get_cookie(), "SUB=old_account",
                         "配置没提交成功时不能把已有 DB 凭证换成另一个账号")
        self.assertNotIn(str(self.tmp), out, "失败提示不应暴露完整路径")
        self.assertNotIn("disk full", out)

    # ── 凭证请求边界 ──────────────────────────────────────
    def test_api_request_verifies_tls_and_never_follows_redirect(self):
        class R:
            status_code = 200
            def json(self):
                return {"profile": {"id": 1, "screen_name": "x"}}

        calls = []

        class S:
            headers = {}
            def get(self, url, **kw):
                calls.append((url, kw))
                return R()

        fs._api_get_json(S(), "/webim/query_primary_info.json", "SUB=secret")
        url, kw = calls[0]
        self.assertTrue(url.startswith("https://api.weibo.com/"))
        self.assertIs(kw["verify"], True, "TLS 证书校验必须开启")
        self.assertIs(kw["allow_redirects"], False, "不能自动跟随重定向")
        self.assertEqual(kw["headers"]["Cookie"], "SUB=secret")

    def test_redirect_is_rejected_without_response_body(self):
        class R:
            status_code = 302
            headers = {"Location": "https://evil.example/"}
            text = "SUB=secret should not leak"
            def json(self):
                return {}

        class S:
            def get(self, url, **kw):
                return R()

        with self.assertRaises(RuntimeError) as cm:
            fs._api_get_json(S(), "/webim/query_primary_info.json", "SUB=secret")
        msg = str(cm.exception)
        self.assertIn("重定向", msg)
        self.assertNotIn("SUB=secret", msg)
        self.assertNotIn("evil.example", msg)


class StartReadinessTest(unittest.TestCase):
    """start.bat 的启动前自检：未完成/无群/无 Cookie 必须返回非 0。"""

    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="wcd_ready_", dir=_env.TMP))

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def _check(self, cfg=None, cookie="SUB=x"):
        if cfg is not None:
            (self.tmp / "config.json").write_text(
                cfg if isinstance(cfg, str) else json.dumps(cfg), encoding="utf-8")
        env = {"WEIBOCHATDESK_CONFIG": "", "WEIBOCHATDESK_DEMO": ""}
        with mock.patch.object(check_ready, "ROOT", self.tmp), \
             mock.patch.dict(os.environ, env), \
             mock.patch.object(settings, "read_cookie",
                               return_value=(cookie, "db")):
            return check_ready.check()

    def test_missing_config_is_not_ready(self):
        code, msg = self._check()
        self.assertEqual(code, 2)
        self.assertIn("setup.bat", msg)

    def test_broken_json_is_not_ready(self):
        code, msg = self._check("{not json")
        self.assertEqual(code, 2)
        self.assertIn("重新运行 setup.bat", msg)

    def test_no_watched_group_is_not_ready(self):
        code, msg = self._check({"watched_gids": []})
        self.assertEqual(code, 2)
        self.assertIn("监控群", msg)

    def test_no_cookie_is_not_ready(self):
        code, msg = self._check({"watched_gids": [G1], "db_path": str(self.tmp / "x.db")},
                                cookie="")
        self.assertEqual(code, 2)
        self.assertIn("Cookie", msg)

    def test_complete_config_reports_actual_port(self):
        code, detail = self._check({"watched_gids": [G1], "db_path": str(self.tmp / "x.db"),
                                    "host": "127.0.0.1", "port": 9012})
        self.assertEqual(code, 0)
        self.assertIn("9012", detail)

    def test_wildcard_and_ipv6_access_urls_are_normalized(self):
        for host, want in (("0.0.0.0", "http://127.0.0.1:9012/"),
                           ("::", "http://[::1]:9012/"),
                           ("::1", "http://[::1]:9012/"),
                           ("2001:db8::5", "http://[2001:db8::5]:9012/")):
            code, detail = self._check({"watched_gids": [G1],
                                        "db_path": str(self.tmp / "x.db"),
                                        "host": host, "port": 9012})
            self.assertEqual(code, 0, host)
            self.assertEqual(detail, want, host)

    def test_no_db_path_is_not_ready(self):
        code, msg = self._check({"watched_gids": [G1]})
        self.assertEqual(code, 2)
        self.assertIn("db_path", msg)

    def test_honors_explicit_config_env_like_backend(self):
        """check_ready 必须看后台实际使用的那份配置（WEIBOCHATDESK_CONFIG）。"""
        alt = self.tmp / "actual-config.json"
        alt.write_text(json.dumps({
            "watched_gids": [G1], "db_path": str(self.tmp / "x.db"),
            "host": "127.0.0.1", "port": 9333,
        }), encoding="utf-8")
        # ROOT 指向空目录：若忽略环境变量就会误报「还没有完成首次配置」
        empty = self.tmp / "empty"
        empty.mkdir()
        with mock.patch.object(check_ready, "ROOT", empty), \
             mock.patch.dict(os.environ, {"WEIBOCHATDESK_CONFIG": str(alt),
                                          "WEIBOCHATDESK_DEMO": ""}), \
             mock.patch.object(settings, "read_cookie", return_value=("SUB=x", "db")):
            code, detail = check_ready.check()
        self.assertEqual(code, 0)
        self.assertIn("9333", detail)

    def test_demo_mode_checks_demo_config(self):
        (self.tmp / "demo-config.json").write_text(json.dumps({
            "watched_gids": [G1], "db_path": str(self.tmp / "demo.db"), "port": 8799,
        }), encoding="utf-8")
        with mock.patch.object(check_ready, "ROOT", self.tmp), \
             mock.patch.dict(os.environ, {"WEIBOCHATDESK_CONFIG": "",
                                          "WEIBOCHATDESK_DEMO": "1"}), \
             mock.patch.object(settings, "read_cookie", return_value=("SUB=demo", "db")):
            code, detail = check_ready.check()
        self.assertEqual(code, 0)
        self.assertIn("8799", detail)


if __name__ == "__main__":
    unittest.main()
