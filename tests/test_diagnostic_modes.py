"""Release behavior must not depend on developer tools or a previous installation."""
from functools import partial
import sys
import unittest
from unittest.mock import patch

from packet_inspector.bad_request_retry import retry_bad_request
from packet_inspector.build_info import development_build
from packet_inspector.network_diagnostics import exception_detail
from scripts.build_inspector import DEV_DIAGNOSTICS, MEMORY_PROBE, diagnostic_modules, verify_diagnostics
from scripts.build_source import SourceError
from tests import test_packet_inspector as fixtures
from tests.response_fixtures import FAILED, SUCCESS, Response


class BuildModeTests(unittest.TestCase):
    def test_only_dev_metadata_enables_tools_and_frames(self):
        for mode in ("dev", "release", None):
            identity = {"mode": mode} if mode else {}
            with self.subTest(mode=mode), patch("packet_inspector.build_info.build_info", return_value=identity):
                self.assertEqual(development_build(), mode == "dev")
                detail, = exception_detail(OSError(10061, "refused"))
                self.assertEqual(detail["errno"], 10061)
                self.assertEqual("frames" in detail, mode == "dev")

    def test_development_features_are_verified_in_both_package_formats(self):
        for windows in (True, False):
            self.assertFalse(diagnostic_modules("release", windows))
            verify_diagnostics("release", windows, {"packet_inspector.server"}, {})
            for module in DEV_DIAGNOSTICS:
                with self.subTest(module=module), self.assertRaises(SourceError):
                    verify_diagnostics("release", windows, {module}, {})
            with self.assertRaises(SourceError):
                verify_diagnostics("release", windows, set(), {MEMORY_PROBE})
            expected = diagnostic_modules("dev", windows)
            for name in ("packet_inspector.memory_diagnostics", "packet_inspector.memory_trace"):
                self.assertEqual(name in expected, windows)
            assets = {MEMORY_PROBE} if windows else set()
            if windows:
                with self.assertRaisesRegex(SourceError, "win32timezone"):
                    verify_diagnostics("dev", windows, expected, assets)
                expected = expected | {"win32timezone"}
            verify_diagnostics("dev", windows, expected, assets)
            with self.assertRaises(SourceError):
                verify_diagnostics("dev", windows, expected - {"packet_inspector.retry_diagnostics"}, assets)
        with self.assertRaises(SourceError):
            verify_diagnostics("dev", True, DEV_DIAGNOSTICS, {})


class ReleaseRelayTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        identity = patch("packet_inspector.build_info.build_info", return_value={"mode": "release"})
        identity.start()
        cls.addClassCleanup(identity.stop)
        missing = patch.dict(sys.modules, {name: None for name in DEV_DIAGNOSTICS})
        missing.start()
        cls.addClassCleanup(missing.stop)
        fixtures.RelayTests.setUpClass.__func__(cls)

    @classmethod
    def tearDownClass(cls):
        fixtures.RelayTests.tearDownClass.__func__(cls)

    api = fixtures.RelayTests.api
    relay = fixtures.RelayTests.relay
    latest = fixtures.RelayTests.latest

    def setUp(self):
        self.server.settings.update(capture_enabled=True, capacity_retry_enabled=False, bad_request_retry_enabled=False)

    def test_status_routes_and_normal_forwarding_without_developer_dependencies(self):
        self.assertIsNone(self.server.retry_journal)
        status = self.api("/api/status")[1]
        for kind in ("capacity_retry", "network", "connection"):
            self.assertFalse(status[kind + "_diagnostics_supported"])
        for route in ("retry-diagnostics", "retry-diagnostics/abc", "network-diagnostics", "connection-diagnostics"):
            self.assertEqual(self.api("/api/" + route + "?download=1")[0], 404)
        self.assertFalse((self.server.log_dir / "retry-diagnostics.sqlite").exists())
        with patch.object(self.server.local_opener, "open", return_value=Response(SUCCESS)):
            self.assertEqual(self.relay(b"{}"), (200, SUCCESS))
        self.assertNotIn("capacity_retry_diagnostic", self.latest()[0])
        self.assertFalse((self.server.log_dir / "retry-diagnostics.sqlite").exists())

    def test_archive_from_a_previous_dev_installation_is_not_opened_or_exported(self):
        path = self.server.log_dir / "retry-diagnostics.sqlite"
        path.write_bytes(b"previous-dev-data")
        self.addCleanup(path.unlink, missing_ok=True)
        with patch.object(self.server.local_opener, "open", return_value=Response(SUCCESS)):
            self.relay(b"{}")
        meta, _ = self.latest()
        self.server.store.update(meta["id"], capacity_retry_diagnostic={"id": "dev", "events": ["old"]})
        url = "/api/packets/" + meta["id"]
        self.assertNotIn("capacity_retry_diagnostic", self.api(url)[1])
        self.assertNotIn("capacity_retry_diagnostic", self.api(url + "/export")[1]["metadata"])
        self.server._maintenance_step()
        self.assertEqual(path.read_bytes(), b"previous-dev-data")

    def test_user_retry_indicators_still_follow_actual_action(self):
        self.server.settings.update(capacity_retry_enabled=True, capacity_retry_delay_seconds=30)
        with patch.object(self.server.local_opener, "open", return_value=Response(FAILED)):
            status, body = self.relay(b"{}")
        self.assertEqual(status, 200)
        self.assertIn(b'"Retry-After":"30"', body)
        self.assertTrue(self.latest()[0]["native_retry_advised"])
        self.server.settings.update(bad_request_retry_enabled=True, bad_request_retry_max_retries=1)
        responses = [Response(b'{"detail":"Bad Request"}', 400, "application/json"), Response(SUCCESS)]
        with patch.object(self.server.local_opener, "open", side_effect=responses), \
                patch("packet_inspector.server.retry_bad_request", partial(retry_bad_request, wait=lambda _: None)):
            self.assertEqual(self.relay(b"{}"), (200, SUCCESS))
        self.assertEqual(self.latest()[0]["bad_request_retry_count"], 1)

    def test_errors_remain_diagnosable_with_capture_off(self):
        self.server.settings.update(capture_enabled=False)
        with patch.object(self.server.local_opener, "open", return_value=Response(FAILED)), \
                patch.object(self.server.network_diagnostics, "_save") as save:
            self.assertEqual(self.relay(b"{}"), (200, FAILED))
        save.assert_called_once()
        record = save.call_args.args[0]
        self.assertIn("server_is_overloaded", record["stream_error"])
        self.assertNotIn("process", record)
