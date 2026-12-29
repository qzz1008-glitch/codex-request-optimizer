"""Automatic connection reconciliation preserves user intent and relay ownership."""
import json
from contextlib import closing
from http.client import HTTPConnection
from pathlib import Path
import sqlite3
import tempfile
import threading
import tomllib
import unittest
from unittest.mock import patch

from packet_inspector.config_link import PROVIDER
from packet_inspector.developer_diagnostics import connection_report
from packet_inspector.server import InspectorServer
from packet_inspector.loopback_proxy import repair_loopback_proxy
from tests.test_loopback_proxy import FakeWindows


class ConnectionResumeTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.config = self.root / "config.toml"
        self.writer = self.enterContext(patch("packet_inspector.provider_migration.local_writer_before", return_value=False))
        self.config.write_text('model="test"\nmodel_auto_compact_token_limit=250000\n', encoding="utf8")
        self.server = self.make_server()
        self.resume = self.server.connection_resume
        self.resume.ready = True
        self.repair = patch("packet_inspector.server.repair_loopback_proxy",
                            return_value={"state": "not_needed", "changed": False})
        self.repair_mock = self.repair.start()
        self.addCleanup(self.repair.stop)
        self.cloud_probe = patch("packet_inspector.network_diagnostics.NetworkDiagnostics._probe")
        self.cloud_mock = self.cloud_probe.start()
        self.addCleanup(self.cloud_probe.stop)

    def make_server(self, **kwargs):
        server = InspectorServer(("127.0.0.1", 0), self.root / "data", self.config, **kwargs)
        server.analysis_stop.set()
        server.analysis_thread.join(timeout=3)
        self.assertFalse(server.analysis_thread.is_alive())
        server.analysis_stop.clear()
        self.addCleanup(server.server_close)
        return server

    def acknowledge_local(self):
        notices = self.server.restart_notices
        notices.acknowledge("chatgpt", notices.snapshot()["revision"])

    def connected(self):
        self.server.save_settings({**self.server.settings, "zstd_level": 16, "budget_bytes": 812000})
        self.server.sync_providers()
        self.acknowledge_local()

    def test_upgrade_preserves_096_data_directories_without_connecting_to_them(self):
        directories = {"wsl:" + "a" * 24: "/srv/old", "remote-ssh-codex-managed:lab": "/srv/lab"}
        settings = {**self.server.settings, "linux_data_directories": directories}
        self.server.settings_path.write_text(json.dumps(settings), encoding="utf8")
        upgraded = self.make_server()
        self.assertEqual(upgraded.settings["linux_data_directories"], directories)
        with patch.object(upgraded.connections, "transport") as transport:
            transport.needs_resume.return_value = True
            upgraded.connections.resume()
            rows = upgraded.connections.snapshot(refresh=True)["targets"]
            self.assertEqual([row["id"] for row in rows], ["local"])
            transport.set_hosts.assert_called_with([])
            transport.assert_not_called()

    def test_connected_startup_retains_settings_without_external_probes(self):
        self.connected()
        before = self.config.read_bytes()
        self.resume.step()
        event = self.resume.status()
        self.assertEqual(event["state"], "complete")
        self.assertNotIn("wsl", event["result"])
        self.assertTrue(self.server.connection_profile()["active"])
        self.assertEqual(self.config.read_bytes(), before)
        self.assertFalse(hasattr(self.server, "wsl"))
        self.assertEqual(self.server.settings["zstd_level"], 16)
        self.assertEqual(self.server.settings["budget_bytes"], 812000)
        self.assertEqual(tomllib.loads(self.config.read_text(encoding="utf8"))["model_auto_compact_token_limit"], 250000)
        self.repair_mock.assert_called_once_with(codex_home=self.config.parent, relay_host="127.0.0.1", codex_only=True)
        self.cloud_mock.assert_not_called()
        report = json.loads((self.root / "data" / "connection-resume.json").read_text(encoding="utf8"))
        self.assertEqual(report["id"], event["id"])

    def test_disconnected_installation_stays_disconnected_and_unchanged(self):
        self.server.save_settings({**self.server.settings, "auto_detect_providers": False})
        before = self.config.read_bytes()
        self.resume.step()
        self.assertFalse(self.resume.status()["result"]["active"])
        self.assertFalse(self.server.settings["auto_detect_providers"])
        self.assertEqual(before, self.config.read_bytes())

    def test_repeated_activation_needs_no_restart_when_configuration_is_unchanged(self):
        self.connected()
        self.resume.step()
        self.acknowledge_local()
        self.resume.schedule()
        before = self.config.read_bytes()
        self.resume.step()
        self.assertFalse(self.resume.status()["result"]["reload_required"])
        self.assertEqual(before, self.config.read_bytes())

    def test_connected_startup_repairs_dotenv_without_rewriting_provider_or_windows_proxy(self):
        self.connected()
        self.resume.step()
        snapshot = self.config.read_bytes()
        dotenv = self.config.parent / ".env"
        dotenv.write_bytes(b"HTTP_PROXY=http://corp-proxy.invalid:8080\nNO_PROXY=localhost\n")
        windows = FakeWindows()
        self.repair_mock.side_effect = lambda **kwargs: repair_loopback_proxy(windows, **kwargs)
        self.acknowledge_local()
        self.resume.schedule()
        self.resume.step()
        result = self.resume.status()["result"]
        self.assertEqual(self.config.read_bytes(), snapshot)
        self.assertTrue(result["active"])
        self.assertTrue(result["local_reload_required"])
        self.assertTrue(result["loopback_proxy"]["changed"])
        self.assertTrue(any(item["key"] == "connection" for item in result["restart_notice"]["items"]))
        self.assertTrue(dotenv.read_bytes().endswith(b"NO_PROXY=localhost,127.0.0.1\n"))
        self.assertFalse(windows.writes)

    def test_upgrade_reconciliation_migrates_old_provider_and_requests_restart_without_a_toml_change(self):
        self.connected()
        self.resume.step()
        before = self.config.read_bytes()
        database = self.root / "state_99.sqlite"
        with closing(sqlite3.connect(database)) as db, db:
            db.execute("CREATE TABLE threads(id TEXT PRIMARY KEY,model_provider TEXT)")
            db.execute("INSERT INTO threads VALUES ('saved-chat','openai')")
        self.resume.schedule()
        self.resume.step()
        result = self.resume.status()["result"]
        self.assertEqual(self.config.read_bytes(), before)
        self.assertTrue(result["local_reload_required"])
        self.assertTrue(result["reload_required"])
        self.assertEqual(result["session_migration"]["changed"], 1)
        self.assertTrue(any(item["key"] == "connection" and item["target"] == "chatgpt"
                            for item in result["restart_notice"]["items"]))
        with closing(sqlite3.connect(database)) as db:
            self.assertEqual(db.execute("SELECT model_provider FROM threads").fetchone()[0], "codex_packet_inspector")
        report = json.loads((self.root / "data" / "connection-resume.json").read_text(encoding="utf8"))
        self.assertEqual(report["result"]["session_migration"]["changed"], 1)
        self.resume.schedule()
        self.resume.step()
        self.assertEqual(self.resume.status()["result"]["session_migration"]["changed"], 0)

    def test_disconnected_upgrade_repairs_metadata_without_activating_connection(self):
        self.connected()
        self.server.set_connection(False)
        notice = self.server.restart_notices.snapshot()
        self.server.restart_notices.acknowledge("chatgpt", notice["revision"])
        before = self.config.read_bytes()
        database = self.root / "state_99.sqlite"
        with closing(sqlite3.connect(database)) as db, db:
            db.execute("CREATE TABLE threads(id TEXT PRIMARY KEY,model_provider TEXT)")
            db.execute("INSERT INTO threads VALUES ('old-chat','openai')")
        self.resume.schedule()
        self.resume.step()
        result = self.resume.status()["result"]
        self.assertFalse(result["active"])
        self.assertFalse(self.server.settings["auto_detect_providers"])
        self.assertTrue(result["local_reload_required"])
        self.assertEqual(result["session_migration"]["changed"], 1)
        self.assertEqual(self.config.read_bytes(), before)
        self.assertTrue(any(item["key"] == "connection" for item in result["restart_notice"]["items"]))

    def test_local_failure_is_reported_and_retry_recovers_without_toggling_connection(self):
        self.connected()
        with patch.object(self.server, "sync_providers", side_effect=OSError("config busy")):
            self.resume.step()
        failed = self.resume.status()
        self.assertEqual(failed["state"], "recovering")
        self.assertIn("config busy", failed["error"])
        self.assertTrue(self.server.connection_profile()["active"])
        self.resume.retry()
        self.resume.step()
        self.assertEqual(self.resume.status()["state"], "complete")
        self.assertNotEqual(self.resume.status()["id"], failed["id"])

    def test_transient_failure_recovers_automatically_after_the_retry_delay(self):
        self.connected()
        with patch("packet_inspector.connection_resume.time.monotonic", return_value=100) as clock:
            with patch.object(self.server, "sync_providers", side_effect=OSError("config busy")):
                self.resume.step()
            event = self.resume.status()
            self.assertEqual((event["state"], event["attempt"]), ("recovering", 1))
            clock.return_value = 102
            self.resume.step()
            self.assertEqual(self.resume.status()["attempt"], 1)
            clock.return_value = 103
            self.resume.step()
        recovered = self.resume.status()
        self.assertEqual((recovered["state"], recovered["attempt"]), ("complete", 2))
        self.assertEqual(recovered["id"], event["id"])
        self.assertEqual(self.resume.retry_at, 0)
        self.cloud_mock.assert_not_called()

    def test_persistent_failure_stops_after_three_attempts_and_keeps_the_connection(self):
        self.connected()
        with patch.object(self.server, "sync_providers", side_effect=OSError("config busy")), \
                patch("packet_inspector.connection_resume.time.monotonic", return_value=100) as clock:
            self.resume.step()
            clock.return_value = 103
            self.resume.step()
            clock.return_value = 113
            self.resume.step()
            failed = self.resume.status()
            clock.return_value = 1000
            self.resume.step()
        self.assertEqual((failed["state"], failed["attempt"], failed["max_attempts"]), ("attention", 3, 3))
        self.assertEqual(self.resume.status(), failed)
        self.assertEqual(self.resume.retry_at, 0)
        self.assertTrue(self.server.connection_profile()["active"])

    def test_unsupported_upstream_is_reported_without_repeating_the_same_change(self):
        self.connected()
        warning = {"provider": "custom", "reason": "unsupported_upstream", "detail": "HTTPS required"}
        with patch.object(self.server, "sync_providers", return_value={"warnings": [warning]}) as sync:
            self.resume.step()
            self.resume.step()
        self.assertEqual(self.resume.status()["state"], "attention")
        self.assertEqual(self.resume.status()["attempt"], 1)
        self.assertEqual(self.resume.retry_at, 0)
        sync.assert_called_once()

    def test_diagnostic_report_contains_error_and_active_log_path_without_credentials(self):
        secret = self.server.settings["relay_token"]
        self.resume.current = {"state": "attention", "error":
            f"Bearer fixture-token\nhttp://user:fixture-password@localhost/relay/{secret}?key=fixture-query\napi_key=fixture-key"}
        with patch.object(self.server.network_diagnostics, "_probe") as probe:
            report = connection_report(self.server)
        text = json.dumps(report)
        for private in (secret, "fixture-token", "fixture-password", "fixture-query", "fixture-key"):
            self.assertNotIn(private, text)
        self.assertEqual(report["log_directory"], str(self.server.log_dir))
        self.assertEqual(report["connection"]["state"], "attention")
        self.assertTrue(report["connection_snapshot"].endswith("connection-resume.json"))
        probe.assert_not_called()

    def test_standby_worker_waits_for_router_commit_and_does_not_wait_for_draining(self):
        self.connected()
        second = self.make_server(worker_id="2" * 32, public_port=self.server.public_port)
        second.connection_resume.ready = True
        state = self.root / "data" / "router-state.json"
        state.write_text(json.dumps({"active": "1" * 32}), encoding="utf8")
        second.worker_control({"action": "activate", "maintenance": False})
        before = self.config.read_bytes()
        second.connection_resume.step()
        self.assertEqual(before, self.config.read_bytes())
        self.assertEqual(second.connection_resume.status()["state"], "pending")
        state.write_text(json.dumps({"active": second.worker_id}), encoding="utf8")
        second.connection_resume.step()
        self.assertFalse(second.maintenance_enabled)
        self.assertEqual(second.connection_resume.status()["state"], "complete")
        self.assertTrue(second.connection_resume.status()["result"]["active"])

    def test_manual_disconnect_cancels_pending_automatic_work(self):
        self.connected()
        self.resume.schedule()
        self.server.set_connection(False)
        self.resume.step()
        self.assertFalse(self.resume.pending)
        self.assertFalse(self.server.connection_profile()["active"])
        self.assertFalse(self.server.settings["auto_detect_providers"])
        with self.assertRaisesRegex(ValueError, "当前未接入"):
            self.resume.retry()

    def test_no_automatic_work_before_serving_http(self):
        self.connected()
        self.resume.ready = False
        before = self.config.read_bytes()
        self.resume.step()
        self.assertTrue(self.resume.pending)
        self.assertEqual(before, self.config.read_bytes())


if __name__ == "__main__":
    unittest.main()
