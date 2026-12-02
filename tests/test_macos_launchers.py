"""Run real shell entry points in a disposable project; never contact Weibo."""
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]


@unittest.skipIf(os.name == "nt", "macOS shell launchers")
class MacLauncherTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix="wcd mac test ")
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name).resolve()
        (self.root / "scripts").mkdir()
        for name in ("setup.command", "start.command", "demo.command",
                     "scripts/launch_macos.sh"):
            shutil.copy2(ROOT / name, self.root / name)
        self.bin = self.root / "fake bin"
        self.bin.mkdir()
        fake = self.bin / "python3"
        fake.write_text("#!" + sys.executable + "\n" + '''
import json, os, pathlib, shutil, sys
args = sys.argv[1:]
with open(os.environ["CALL_LOG"], "a") as f:
    f.write(json.dumps([args, os.getcwd(), os.getenv("WEIBOCHATDESK_DEMO"), os.getenv("WEIBOCHATDESK_CONFIG")]) + "\\n")
if args[:2] == ["-m", "venv"]:
    dest = pathlib.Path(args[2]) / "bin" / "python"
    dest.parent.mkdir(parents=True)
    shutil.copy2(__file__, dest)
elif args[:1] == ["-c"]:
    sys.exit(int(os.getenv("VERSION_RC", "0")))
elif args == ["scripts/check_deps.py"]:
    sys.exit(int(os.getenv("DEPS_RC", "0")))
elif args[:2] == ["-m", "pip"]:
    sys.exit(int(os.getenv("PIP_RC", "0")))
elif args == ["scripts/first_setup.py"]:
    rc = int(os.getenv("SETUP_RC", "0"))
    if not rc: pathlib.Path("config.json").write_text("{}")
    sys.exit(rc)
elif args == ["scripts/check_ready.py"]:
    sys.exit(int(os.getenv("READY_RC", "0")))
elif args == ["-u", "-m", "backend.main"]:
    sys.exit(int(os.getenv("BACKEND_RC", "0")))
''')
        fake.chmod(0o755)
        self.log = self.root / "calls.jsonl"
        self.env = os.environ.copy()
        self.env.update(PATH=str(self.bin) + os.pathsep + self.env["PATH"],
                        CALL_LOG=str(self.log), WEIBOCHATDESK_DEMO="1",
                        WEIBOCHATDESK_CONFIG="/wrong/config.json")

    def run_launcher(self, mode, **env):
        result = subprocess.run(["/bin/bash", str(self.root / (mode + ".command"))],
                                cwd="/", env=dict(self.env, **env),
                                capture_output=True, text=True, timeout=10)
        calls = [json.loads(line) for line in self.log.read_text().splitlines()]
        return result, calls

    def test_demo_isolated_and_runs_from_project_with_spaces(self):
        result, calls = self.run_launcher("demo")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertTrue(any(c[0] == ["scripts/make_demo_db.py"] for c in calls))
        backend = next(c for c in calls if c[0] == ["-u", "-m", "backend.main"])
        self.assertEqual(backend[1:], [str(self.root), "1", None])
        self.assertFalse(any(c[0] == ["scripts/first_setup.py"] for c in calls))

    def test_start_configures_missing_config_and_clears_demo(self):
        result, calls = self.run_launcher("start")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        backend = calls[-1]
        self.assertEqual(backend[0], ["-u", "-m", "backend.main"])
        self.assertEqual(backend[2:], [None, str(self.root / "config.json")])
        self.assertTrue(any(c[0] == ["scripts/check_ready.py"] for c in calls))

    def test_setup_cancellation_stops_start(self):
        result, calls = self.run_launcher("start", SETUP_RC="130")
        self.assertEqual(result.returncode, 130)
        self.assertFalse(any("backend.main" in c[0] for c in calls))

    def test_invalid_config_stops_start(self):
        (self.root / "config.json").write_text("{}")
        result, calls = self.run_launcher("start", READY_RC="1")
        self.assertEqual(result.returncode, 1)
        self.assertFalse(any("backend.main" in c[0] for c in calls))

    def test_failed_install_stops_before_demo(self):
        result, calls = self.run_launcher("demo", DEPS_RC="1", PIP_RC="7")
        self.assertEqual(result.returncode, 7)
        self.assertFalse(any(c[0] == ["scripts/make_demo_db.py"] for c in calls))

    def test_backend_status_is_preserved(self):
        result, _ = self.run_launcher("demo", BACKEND_RC="23")
        self.assertEqual(result.returncode, 23)

    def test_setup_does_not_start_backend(self):
        result, calls = self.run_launcher("setup")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertTrue((self.root / "config.json").exists())
        self.assertFalse(any("backend.main" in c[0] for c in calls))

    def test_obsolete_existing_venv_stops_with_explanation(self):
        dest = self.root / ".venv/bin/python"
        dest.parent.mkdir(parents=True)
        shutil.copy2(self.bin / "python3", dest)
        result, calls = self.run_launcher("demo", VERSION_RC="1")
        self.assertEqual(result.returncode, 1)
        self.assertIn("低于 3.10", result.stdout)
        self.assertFalse(any(c[0] == ["scripts/check_deps.py"] for c in calls))

    def test_existing_config_does_not_repeat_setup(self):
        (self.root / "config.json").write_text("{}")
        result, calls = self.run_launcher("start")
        self.assertEqual(result.returncode, 0)
        self.assertFalse(any(c[0] == ["scripts/first_setup.py"] for c in calls))

    def test_install_success_but_missing_deps_stops(self):
        result, calls = self.run_launcher("demo", DEPS_RC="1")
        self.assertEqual(result.returncode, 1)
        self.assertEqual(sum(c[0] == ["scripts/check_deps.py"] for c in calls), 2)
        self.assertFalse(any("backend.main" in c[0] for c in calls))


class MacReleaseTest(unittest.TestCase):
    def test_command_files_are_required_and_executable_in_zip(self):
        from scripts import make_release as mr
        for name in ("setup.command", "start.command", "demo.command"):
            self.assertIn(name, mr.REQUIRED)
            self.assertTrue(mr._allowed(name))
            self.assertTrue(mr._zip_info("WeiboChatDesk/" + name, 1700000000).external_attr >> 16 & 0o111)

    def test_final_zip_contains_executable_lf_launchers(self):
        from scripts import make_release as mr
        from tests.test_release import _fake_git
        from unittest import mock
        import zipfile
        names = ("setup.command", "start.command", "demo.command", "scripts/launch_macos.sh")
        contents = {name: (ROOT / name).read_bytes() for name in names}
        with tempfile.TemporaryDirectory() as tmp, \
                mock.patch.object(mr, "OUT_DIR", Path(tmp)), \
                mock.patch.object(mr, "_git", _fake_git(sorted(mr.REQUIRED), contents)):
            with zipfile.ZipFile(mr.build()) as archive:
                for name in names:
                    entry = mr.ZIP_ROOT + "/" + name
                    self.assertEqual(archive.read(entry), contents[name])
                    self.assertNotIn(b"\r", archive.read(entry))
                    self.assertTrue(archive.getinfo(entry).external_attr >> 16 & 0o111)


if __name__ == "__main__":
    unittest.main()
