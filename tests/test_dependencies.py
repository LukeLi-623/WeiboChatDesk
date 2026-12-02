"""Existing environments must upgrade unsupported certificate-parser versions."""
import contextlib
import io
from pathlib import Path
import tempfile
import unittest
from unittest import mock

from scripts import check_deps


class DependencyVersionTest(unittest.TestCase):
    def test_old_cryptography_triggers_install_without_writing_success_marker(self):
        with tempfile.TemporaryDirectory() as tmp, \
                mock.patch.object(check_deps, "MARKER", Path(tmp) / ".deps-ok"), \
                mock.patch.object(check_deps, "_requirements", return_value=["cryptography"]), \
                mock.patch("importlib.metadata.version", return_value="42.0.8"), \
                contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(check_deps.main(), 1)
            self.assertFalse(check_deps.MARKER.exists())

    def test_supported_cryptography_passes(self):
        with tempfile.TemporaryDirectory() as tmp, \
                mock.patch.object(check_deps, "MARKER", Path(tmp) / ".deps-ok"), \
                mock.patch.object(check_deps, "_requirements", return_value=["cryptography"]), \
                mock.patch("importlib.metadata.version", return_value="43.0.0"), \
                contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(check_deps.main(), 0)
            self.assertTrue(check_deps.MARKER.exists())


if __name__ == "__main__":
    unittest.main()
