"""Managed Windows installs use verified files and preserve unknown additions."""
import hashlib
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

from packet_inspector import managed_runtime as runtime
from scripts.build_inspector import split_runtime
from scripts.build_source import SourceError


class ManagedRuntimeTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.data = Path(temporary.name).resolve()
        self.app = self.data / "bin" / "versions" / ("a" * 64) / runtime.APP_EXE
        self.app.parent.mkdir(parents=True)
        self.app.write_bytes(b"self-contained application")
        self.resources = self.data / "bundle"
        embedded = self.resources / runtime.EMBEDDED_RUNTIME
        embedded.mkdir(parents=True)
        self.loader = embedded / runtime.APP_EXE
        self.loader.write_bytes(b"installed executable")
        self.asset = self.resources / "packet_inspector" / "ui" / "index.html"
        self.asset.parent.mkdir()
        self.asset.write_bytes(b"captured frontend")
        self.marker = embedded / runtime.LAYOUT_FILE
        self.layout = {"version": 1, "exe": runtime.sha256_file(self.loader),
                       "files": {"packet_inspector/ui/index.html": runtime.sha256_file(self.asset)}}
        self.marker.write_text(json.dumps(self.layout), encoding="utf8")

    def test_install_retains_payload_and_reuses_verified_runtime(self):
        self.assertEqual(runtime.install_runtime(self.app), self.app)
        executable = runtime.install_runtime(self.app, self.resources)
        self.assertEqual(executable.read_bytes(), self.loader.read_bytes())
        self.assertEqual((executable.parent / runtime.LIBRARIES / "packet_inspector/ui/index.html").read_bytes(),
                         self.asset.read_bytes())
        self.assertEqual(runtime.application_payload(executable, self.data), self.app)
        self.assertEqual(runtime.install_runtime(self.app), executable)
        self.assertEqual(self.app.read_bytes(), b"self-contained application")

    def prepare_shared_modules(self):
        modules = hashlib.shake_128(b"shared archive fixture").digest(32768)
        installed = b"installed loader" + modules + b"installed table"
        self.app.write_bytes(b"single file loader" + modules + b"another table and signature")
        parts, shared = split_runtime(installed, modules)
        self.assertNotIn(modules, parts)
        self.loader.unlink()
        self.loader.with_name(runtime.RUNTIME_PARTS).write_bytes(parts)
        self.layout.update(shared_pyz=shared, exe=hashlib.sha256(installed).hexdigest())
        self.marker.write_text(json.dumps(self.layout), encoding="utf8")
        return modules, installed

    def test_shared_modules_reproduce_the_exact_installed_exe_and_support_cleanup(self):
        _, installed = self.prepare_shared_modules()
        payload = self.app.read_bytes()
        executable = runtime.install_runtime(self.app, self.resources)
        self.assertEqual(executable.read_bytes(), installed)
        self.assertEqual(self.app.read_bytes(), payload)
        self.assertEqual(runtime.install_runtime(self.app), executable)
        self.assertEqual(runtime.install_runtime(self.app, self.resources), executable)
        self.assertTrue(runtime.remove_runtime(executable.parent))

    def test_build_refuses_a_missing_or_duplicate_module_archive(self):
        modules = bytes(range(128))
        for binary in (b"no archive", b"loader" + modules * 2 + b"table"):
            with self.assertRaises(SourceError):
                split_runtime(binary, modules)

    def test_missing_ambiguous_truncated_or_corrupt_shared_modules_are_never_installed(self):
        modules, _ = self.prepare_shared_modules()
        for payload in (b"missing", modules * 2, modules[:-1], modules[:-1] + b"!"):
            with self.subTest(length=len(payload)):
                self.app.write_bytes(payload)
                with self.assertRaises(ValueError):
                    runtime.install_runtime(self.app, self.resources)
                self.assertEqual(list(self.app.parent.iterdir()), [self.app])

    def test_invalid_shared_module_metadata_cannot_publish_an_executable(self):
        self.prepare_shared_modules()
        valid = self.layout["shared_pyz"]
        for override in ({"size": True}, {"size": -1}, {"offset": 10**9}, {"prefix": "bad"}):
            self.layout["shared_pyz"] = {**valid, **override}
            self.marker.write_text(json.dumps(self.layout), encoding="utf8")
            with self.assertRaisesRegex(ValueError, "Invalid shared module"):
                runtime.install_runtime(self.app, self.resources)
            self.assertEqual(list(self.app.parent.iterdir()), [self.app])

    @unittest.skipUnless(sys.platform == "win32", "Windows file replacement sharing")
    def test_temporary_lock_retries_only_the_verified_directory_rename(self):
        _, installed = self.prepare_shared_modules()
        original = Path.rename
        failed = PermissionError("directory temporarily busy")
        failed.winerror = 5
        attempts = []

        def rename(source, target):
            attempts.append(source)
            if len(attempts) == 1:
                raise failed
            return original(source, target)

        with patch.object(Path, "rename", rename), patch.object(runtime, "_verify", wraps=runtime._verify) as verify:
            executable = runtime.install_runtime(self.app, self.resources)
        verify.assert_called_once()
        self.assertEqual(attempts, [attempts[0]] * 2)
        self.assertEqual(executable.read_bytes(), installed)

    @unittest.skipUnless(sys.platform == "win32", "Windows file replacement sharing")
    def test_persistent_lock_never_publishes_a_partial_runtime(self):
        self.prepare_shared_modules()
        failed = PermissionError("directory busy")
        failed.winerror = 32
        with patch.object(Path, "rename", side_effect=failed) as rename, patch("time.sleep") as wait:
            with self.assertRaises(PermissionError):
                runtime.install_runtime(self.app, self.resources)
        self.assertEqual(rename.call_count, 5)
        self.assertAlmostEqual(sum(call.args[0] for call in wait.call_args_list), .5)
        self.assertEqual(list(self.app.parent.iterdir()), [self.app])

    def test_partial_install_is_never_published(self):
        self.asset.write_bytes(b"altered after verification")
        with self.assertRaisesRegex(ValueError, "failed verification"):
            runtime.install_runtime(self.app, self.resources)
        self.assertEqual(list(self.app.parent.iterdir()), [self.app])

    def test_layout_cannot_address_a_file_outside_its_directory(self):
        self.layout["files"]["../outside"] = "a" * 64
        self.marker.write_text(json.dumps(self.layout), encoding="utf8")
        with self.assertRaisesRegex(ValueError, "Invalid Windows runtime files"):
            runtime.install_runtime(self.app, self.resources)

    @unittest.skipUnless(sys.platform == "win32", "Windows path limit")
    def test_single_file_installation_still_supports_deep_paths(self):
        self.layout["files"]["long/" + "x" * 128] = "a" * 64
        self.marker.write_text(json.dumps(self.layout), encoding="utf8")
        self.assertEqual(runtime.install_runtime(self.app, self.resources), self.app)
        self.assertEqual(list(self.app.parent.iterdir()), [self.app])

    def test_retention_only_removes_unchanged_managed_files(self):
        executable = runtime.install_runtime(self.app, self.resources)
        extra = executable.parent / "keep.txt"
        extra.write_bytes(b"custom")
        self.assertFalse(runtime.remove_runtime(executable.parent))
        self.assertTrue(executable.is_file())
        extra.unlink()
        executable.write_bytes(b"custom")
        self.assertFalse(runtime.remove_runtime(executable.parent))
        executable.write_bytes(self.loader.read_bytes())
        self.assertTrue(runtime.remove_runtime(executable.parent))
        self.assertFalse(executable.parent.exists())
        self.assertTrue(self.app.is_file())
