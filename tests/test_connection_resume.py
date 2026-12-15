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
from packet_inspector.server import InspectorServer
from packet_inspector.loopback_proxy import repair_loopback_proxy
from tests.test_loopback_proxy import FakeWindows
from tests.test_wsl_connection import FakeWsl


class ConnectionResumeTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.config = self.root / "config.toml"
        self.writer = self.enterContext(patch("packet_inspector.provider_migration.local_writer_before", return_value=False))
        self.config.write_text('model="test"\nmodel_auto_compact_token_limit=250000\n', encoding="utf8")
        self.backend = FakeWsl(self.root)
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
        server.wsl.backend = self.backend
        self.addCleanup(server.server_close)
        return server

    def acknowledge_local(self):
        notices = self.server.restart_notices
        notices.acknowledge("chatgpt", notices.snapshot()["revision"])

    def connected(self, *, wsl=True):
        self.server.save_settings({**self.server.settings, "zstd_level": 16, "budget_bytes": 812000})
        self.server.sync_providers()
        if wsl:
            # Simulate an existing linked installation from before an entry-port change.
            server = self.server
            server.save_settings({**server.settings, "server_targets": {"wsl": ["Ubuntu-Test"], "ssh": []}})
            endpoint = server.endpoint.replace(":" + str(server.public_port) + "/", ":12345/")
            self.assertTrue(server.wsl.apply(True, endpoint, server.settings["upstream"],
                server.settings["provider_routes"], lambda routes: server.save_settings(
                    {**server.settings, "provider_routes": routes}))["targets"])
        self.acknowledge_local()

    def test_connected_startup_synchronizes_wsl_without_disconnecting_or_external_probes(self):
        self.connected()
        before = self.config.read_bytes()
        self.resume.step()
        event = self.resume.status()
        self.assertEqual(event["state"], "complete")
        self.assertTrue(event["result"]["reload_required"])
        self.assertTrue(self.server.connection_profile()["active"])
        self.assertEqual(self.config.read_bytes(), before)
        data = tomllib.loads(self.backend.config_path.read_text(encoding="utf8"))
        self.assertTrue(data["openai_base_url"].startswith(self.server.endpoint))
        self.assertFalse(data["features"]["enable_request_compression"])
        self.assertEqual(self.server.settings["zstd_level"], 16)
        self.assertEqual(self.server.settings["budget_bytes"], 812000)
        self.assertEqual(tomllib.loads(self.config.read_text(encoding="utf8"))["model_auto_compact_token_limit"], 250000)
        self.repair_mock.assert_called_once_with(codex_home=self.config.parent, relay_host="127.0.0.1", codex_only=True)
        self.cloud_mock.assert_not_called()
        report = json.loads((self.root / "data" / "connection-resume.json").read_text(encoding="utf8"))
        self.assertEqual(report["id"], event["id"])

    def test_disconnected_installation_stays_disconnected_and_unchanged(self):
        self.server.save_settings({**self.server.settings, "auto_detect_providers": False})
        before = self.config.read_bytes(), self.backend.config_path.read_bytes()
        with patch.object(self.server.wsl, "apply") as apply:
            self.resume.step()
        apply.assert_not_called()
        self.assertFalse(self.resume.status()["result"]["active"])
        self.assertFalse(self.server.settings["auto_detect_providers"])
        self.assertEqual(before, (self.config.read_bytes(), self.backend.config_path.read_bytes()))

    def test_repeated_activation_needs_no_restart_when_configuration_is_unchanged(self):
        self.connected()
        self.resume.step()
        self.acknowledge_local()
        self.resume.schedule()
        before = self.config.read_bytes(), self.backend.config_path.read_bytes()
        self.resume.step()
        self.assertFalse(self.resume.status()["result"]["reload_required"])
        self.assertEqual(before, (self.config.read_bytes(), self.backend.config_path.read_bytes()))

    def test_retry_settings_resync_connected_wsl(self):
        self.connected()
        self.resume.step()
        listener = threading.Thread(target=self.server.serve_forever, daemon=True)
        listener.start()
        self.addCleanup(listener.join, 3)
        self.addCleanup(self.server.shutdown)
        with closing(HTTPConnection("127.0.0.1", self.server.port, timeout=5)) as client:
            client.request("POST", "/api/settings", json.dumps({
                "capacity_retry_enabled": True, "capacity_retry_max_retries": 30}).encode("ascii"))
            with client.getresponse() as response:
                self.assertEqual(response.status, 200)
                response.read()
        self.assertEqual(self.resume.status()["state"], "pending")
        self.resume.step()
        data = tomllib.loads(self.backend.config_path.read_text(encoding="utf8"))
        self.assertEqual(data["model_provider"], PROVIDER)
        provider = data["model_providers"][PROVIDER]
        self.assertEqual(provider["stream_max_retries"], 30)
        self.assertEqual(provider["request_max_retries"], 0)
        self.assertTrue(provider["base_url"].startswith(self.server.endpoint))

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

    def test_disconnected_wsl_completes_pending_migration_when_distribution_returns(self):
        self.backend.old_writer = True
        self.connected()
        self.resume.step()
        self.assertEqual(self.resume.waiting_wsl, {"Ubuntu-Test"})
        identity = self.server.wsl.result["targets"][0]["id"]
        self.server.connections.wsl.operate(identity, "restore")
        self.server.set_connection(False)
        before = self.backend.config_path.read_bytes()
        database = self.backend.config_path.parent / "state_99.sqlite"
        with closing(sqlite3.connect(database)) as db, db:
            db.execute("CREATE TABLE threads(id TEXT PRIMARY KEY,model_provider TEXT)")
            db.execute("INSERT INTO threads VALUES ('finishing','openai')")

        self.backend.distributions = []
        with patch("packet_inspector.connection_resume.time.monotonic", return_value=100) as clock:
            self.resume.step()
            self.assertEqual(self.resume.deferred_wsl, {"Ubuntu-Test"})
            self.backend.old_writer = False
            self.backend.distributions = ["Ubuntu-Test"]
            clock.return_value = 131
            self.resume.step()

        self.assertFalse(self.resume.status()["result"]["active"])
        self.assertEqual(self.resume.status()["result"]["wsl"]["targets"][0]["migrated_sessions"], 1)
        self.assertEqual(before, self.backend.config_path.read_bytes())
        with closing(sqlite3.connect(database)) as db:
            self.assertEqual(db.execute("SELECT model_provider FROM threads").fetchone(), (PROVIDER,))

    def test_local_migration_restart_notice_survives_a_later_wsl_failure(self):
        self.connected()
        self.server.set_connection(False)
        database = self.root / "state_99.sqlite"
        with closing(sqlite3.connect(database)) as db, db:
            db.execute("CREATE TABLE threads(id TEXT PRIMARY KEY,model_provider TEXT)")
            db.execute("INSERT INTO threads VALUES ('old-chat','openai')")
        self.resume.schedule()
        with patch.object(self.server.wsl, "reconcile_sessions", side_effect=OSError("WSL unavailable")):
            self.resume.step()
        event = self.resume.status()
        self.assertEqual(event["state"], "recovering")
        self.assertIn("WSL unavailable", event["error"])
        self.assertEqual(event["result"]["session_migration"]["changed"], 1)
        self.assertTrue(event["result"]["local_reload_required"])
        self.assertTrue(any(item["key"] == "connection" for item in event["result"]["restart_notice"]["items"]))

    def test_wsl_pending_changes_are_separate_and_sticky_reload_does_not_recreate_them(self):
        self.connected()
        notice = self.server.restart_notices.snapshot()
        self.server.restart_notices.acknowledge("chatgpt", notice["revision"])
        self.resume.step()
        result = self.resume.status()["result"]
        self.assertFalse(result["local_reload_required"])
        self.assertEqual({row["target"] for row in result["restart_notice"]["items"]}, {"wsl"})
        self.server.restart_notices.acknowledge("wsl", result["restart_notice"]["revision"])
        self.resume.schedule()
        self.resume.step()
        self.assertFalse(self.resume.status()["result"]["reload_required"], "A WSL change must not set the Windows restart flag")
        self.assertEqual(self.resume.status()["result"]["restart_notice"]["items"], [])

    def test_probe_failure_is_reported_and_retry_recovers_without_toggling_connection(self):
        self.connected()
        self.backend.probe_error = "relay_unreachable"
        self.resume.step()
        failed = self.resume.status()
        self.assertEqual(failed["state"], "recovering")
        self.assertEqual(failed["result"]["wsl"]["warnings"][0]["reason"], "relay_unreachable")
        self.assertTrue(self.server.connection_profile()["active"])
        self.backend.probe_error = None
        self.resume.retry()
        self.resume.step()
        self.assertEqual(self.resume.status()["state"], "complete")
        self.assertNotEqual(self.resume.status()["id"], failed["id"])

    def test_transient_failure_recovers_automatically_after_the_retry_delay(self):
        self.connected()
        self.backend.probe_error = "relay_unreachable"
        with patch("packet_inspector.connection_resume.time.monotonic", return_value=100) as clock:
            self.resume.step()
            event = self.resume.status()
            self.assertEqual((event["state"], event["attempt"]), ("recovering", 1))
            self.backend.probe_error = None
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
        self.backend.probe_error = "relay_unreachable"
        with patch("packet_inspector.connection_resume.time.monotonic", return_value=100) as clock:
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

    def test_local_disconnect_preserves_scheduled_wsl_recovery(self):
        self.connected()
        self.backend.probe_error = "relay_unreachable"
        self.resume.step()
        self.assertGreater(self.resume.retry_at, 0)
        self.server.set_connection(False)
        self.assertEqual(self.resume.retry_at, 0)
        self.backend.probe_error = None
        self.resume.step()
        self.assertTrue(self.resume.status()["result"]["wsl"]["targets"][0]["active"])
        self.assertFalse(self.server.connection_profile()["active"])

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
            report = self.resume.diagnostics()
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
        before = self.backend.config_path.read_bytes()
        second.connection_resume.step()
        self.assertEqual(before, self.backend.config_path.read_bytes())
        self.assertEqual(second.connection_resume.status()["state"], "pending")
        state.write_text(json.dumps({"active": second.worker_id}), encoding="utf8")
        second.connection_resume.step()
        self.assertFalse(second.maintenance_enabled)
        self.assertEqual(second.connection_resume.status()["state"], "complete")
        self.assertTrue(second.connection_resume.status()["result"]["wsl"]["targets"])

    def test_upgrade_resumes_wsl_image_tool_and_marks_existing_reload_notice(self):
        self.connected()
        self.server.save_settings({**self.server.settings, "image_analysis_mode": "optimized"})
        self.resume.step()
        notices = self.server.restart_notices
        notices.acknowledge("wsl", notices.snapshot()["revision"])
        before = self.backend.config_path.read_bytes()
        self.backend.image_tool_changed = True
        candidate = self.make_server(worker_id="2" * 32, public_port=self.server.public_port)
        candidate.connection_resume.ready = True
        state = self.root / "data" / "router-state.json"
        state.write_text(json.dumps({"active": "1" * 32}), encoding="utf8")
        candidate.worker_control({"action": "upgrade_prepare"})
        candidate.worker_control({"action": "activate", "maintenance": False})
        candidate.connection_resume.step()
        self.assertTrue(self.backend.image_tool_changed)

        state.write_text(json.dumps({"active": candidate.worker_id}), encoding="utf8")
        candidate.connection_resume.step()
        result = candidate.connection_resume.status()["result"]
        self.assertFalse(self.backend.image_tool_changed)
        self.assertEqual(self.backend.config_path.read_bytes(), before)
        self.assertTrue(result["wsl"]["reload_required"])
        self.assertIn({"key": "wsl", "target": "wsl", "scope": "Ubuntu-Test"}, result["restart_notice"]["items"])

    def test_manual_disconnect_cancels_pending_automatic_work(self):
        self.connected(wsl=False)
        self.resume.schedule()
        self.server.set_connection(False)
        self.resume.step()
        self.assertFalse(self.resume.pending)
        self.assertFalse(self.server.connection_profile()["active"])
        self.assertFalse(self.server.settings["auto_detect_providers"])
        with self.assertRaisesRegex(ValueError, "当前未接入"):
            self.resume.retry()

    def test_previously_known_wsl_is_synchronized_when_it_starts_later(self):
        self.connected()
        self.resume.step()
        self.acknowledge_local()
        self.backend.distributions = []
        self.resume.schedule()
        self.resume.step()
        deferred = self.resume.status()
        self.assertEqual(self.resume.deferred_wsl, {"Ubuntu-Test"})
        self.assertFalse(deferred["result"]["reload_required"])
        self.backend.distributions = ["Ubuntu-Test"]
        self.resume.next_wsl_scan = 0
        with patch.object(self.backend, "probe", wraps=self.backend.probe) as probe:
            self.resume.step()
        probe.assert_called_once()
        self.assertFalse(self.resume.deferred_wsl)
        self.assertNotEqual(self.resume.status()["id"], deferred["id"])

    def test_no_automatic_work_before_serving_http(self):
        self.connected()
        self.resume.ready = False
        before = self.backend.config_path.read_bytes()
        self.resume.step()
        self.assertTrue(self.resume.pending)
        self.assertEqual(before, self.backend.config_path.read_bytes())

    def test_pending_wsl_migration_resumes_after_the_linux_writer_exits(self):
        self.backend.old_writer = True
        self.connected()
        self.resume.step()
        self.assertEqual(self.resume.status()["state"], "awaiting_reload")
        self.assertEqual(self.resume.waiting_wsl, {"Ubuntu-Test"})
        database = self.backend.config_path.parent / "state_99.sqlite"
        with closing(sqlite3.connect(database)) as db, db:
            db.execute("CREATE TABLE threads(id TEXT PRIMARY KEY,model_provider TEXT)")
            db.execute("INSERT INTO threads VALUES ('finishing','openai')")

        self.backend.old_writer = False
        self.resume.next_wsl_scan = 0
        self.resume.step()
        self.assertEqual(self.resume.status()["state"], "complete")
        self.assertFalse(self.resume.waiting_wsl)
        with closing(sqlite3.connect(database)) as db:
            self.assertEqual(db.execute("SELECT model_provider FROM threads").fetchone(), (PROVIDER,))

    def test_replaced_worker_cannot_publish_routes_after_a_slow_probe(self):
        self.connected()
        before = self.backend.config_path.read_bytes()
        routes = dict(self.server.settings["provider_routes"])
        with patch.object(self.backend, "probe", side_effect=lambda *_: setattr(self.server, "worker_state", "draining")):
            self.resume.step()
        self.assertEqual(self.backend.config_path.read_bytes(), before)
        self.assertEqual(self.server.settings["provider_routes"], routes)


if __name__ == "__main__":
    unittest.main()
