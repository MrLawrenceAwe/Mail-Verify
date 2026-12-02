"""Check that the installed companion runs independently of the source tree."""

import contextlib
import io
import json
from pathlib import Path
import struct
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "companion"))
import install


class InstallerTests(unittest.TestCase):
    def test_runtime_module_discovery_includes_new_modules(self):
        with tempfile.TemporaryDirectory() as temporary:
            companion = Path(temporary) / "companion"
            companion.mkdir()
            for name in ("host.py", "new_runtime.py", "install.py"):
                (companion / name).write_text("")
            with patch.object(install, "PROJECT_ROOT", Path(temporary)):
                self.assertEqual(install.companion_files(), ("host.py", "new_runtime.py"))

    @unittest.skipUnless(sys.platform == "darwin", "macOS companion")
    def test_unsupported_python_does_not_install(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            destination = root / "Application Support" / "Yahoo Code Fill"
            manifest_path = root / "NativeMessagingHosts" / "local.yahoo_code_fill.json"
            with patch.object(install, "INSTALL_DIR", destination), patch.object(
                install, "HOST_MANIFEST_PATH", manifest_path
            ), patch.object(sys, "argv", ["install.py"]), patch.object(
                sys, "version_info", (3, 8, 20)
            ):
                with self.assertRaisesRegex(SystemExit, "Python 3.9 or newer"):
                    install.main()
            self.assertFalse(destination.exists())
            self.assertFalse(manifest_path.exists())

    @unittest.skipUnless(sys.platform == "darwin", "macOS companion")
    def test_install_launch_and_uninstall(self):
        with tempfile.TemporaryDirectory(prefix="yahoo companion ") as temporary:
            root = Path(temporary)
            destination = root / "Application Support" / "Yahoo Code Fill"
            manifest_path = root / "NativeMessagingHosts" / "local.yahoo_code_fill.json"
            with patch.object(install, "INSTALL_DIR", destination), patch.object(
                install, "HOST_MANIFEST_PATH", manifest_path
            ), patch.object(sys, "argv", ["install.py"]), contextlib.redirect_stdout(
                io.StringIO()
            ):
                destination.mkdir(parents=True)
                obsolete_paths = [destination / name for name in ("mail_session.py", "account_sessions.py")]
                for obsolete in obsolete_paths:
                    obsolete.write_text("old installed module")
                install.main()
                for obsolete in obsolete_paths:
                    self.assertFalse(obsolete.exists())
                manifest = json.loads(manifest_path.read_text())
                self.assertEqual(
                    manifest["allowed_origins"],
                    ["chrome-extension://ggmcbkkmgcdiimnpkekakaegmclkgkjj/"],
                )
                # An unsupported action exercises imports and framing without accessing Keychain or Yahoo.
                request = json.dumps({"action": "unsupported"}).encode()
                result = subprocess.run(
                    [manifest["path"]],
                    input=struct.pack("=I", len(request)) + request,
                    cwd=root,
                    capture_output=True,
                    timeout=5,
                    check=True,
                )
                length = struct.unpack("=I", result.stdout[:4])[0]
                self.assertEqual(length, len(result.stdout[4:]))
                self.assertEqual(
                    json.loads(result.stdout[4:]),
                    {"ok": False, "error": "Unsupported request.", "errorCode": "unsupportedRequest"},
                )
                unrelated = destination / "personal-note.txt"
                unrelated.write_text("Keep this file.")
                account_lock = destination / "accounts.lock"
                account_lock.touch()
                for obsolete in obsolete_paths:
                    obsolete.write_text("old installed module")
                with patch.object(sys, "argv", ["install.py", "--uninstall"]):
                    install.main()
                self.assertFalse(manifest_path.exists())
                for obsolete in obsolete_paths:
                    self.assertFalse(obsolete.exists())
                self.assertFalse((destination / "launch-host").exists())
                self.assertFalse(account_lock.exists())
                for filename in install.companion_files():
                    self.assertFalse((destination / filename).exists())
                self.assertEqual(unrelated.read_text(), "Keep this file.")
