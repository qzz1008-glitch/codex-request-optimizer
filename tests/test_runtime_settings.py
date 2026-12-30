import http.client
import json
from pathlib import Path
import unittest
import tempfile
import sqlite3
import threading
import time
from unittest.mock import patch

from tests import test_packet_inspector as fixtures
from tests.response_fixtures import CREATED, FAILED, SUCCESS, Response, frame
from packet_inspector.startup import configure_startup, startup_supported
from packet_inspector.config_link import ConfigLink
from packet_inspector.server import MAX_STORAGE_BYTES, InspectorServer
from packet_inspector.analyzer import encode, inspect_request


class RuntimeSettingsTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        with patch("packet_inspector.server.development_build", return_value=True):
            fixtures.RelayTests.setUpClass.__func__(cls)

    @classmethod
    def tearDownClass(cls):
        fixtures.RelayTests.tearDownClass.__func__(cls)

    api = fixtures.RelayTests.api
    relay = fixtures.RelayTests.relay
    latest = fixtures.RelayTests.latest

    def setUp(self):
        self.server.save_settings({**self.server.settings, "start_on_login": False, "capacity_retry_enabled": False,
                                   "capacity_retry_max_retries": 3, "capacity_retry_delay_seconds": 50})
        self.server.startup_state_known = True

    def test_ssh_inventory_is_read_only_and_refresh_reads_chatgpt(self):
        manager = self.server.connections
        identity = "remote-ssh-codex-managed:lab"
        state = {"codex-managed-remote-connections": [{"hostId": identity, "hostname": "lab"}]}
        with patch("packet_inspector.remote_connections.read_global_state", return_value=state), \
                patch.object(manager, "transport", return_value={"state": "disconnected"}) as ssh:
            status, snapshot = self.api("/api/connections?refresh=1")
            self.assertEqual(status, 200)
            self.assertEqual([row["id"] for row in snapshot["targets"]], ["local", identity])
            deadline = time.monotonic() + 2
            while not ssh.called and time.monotonic() < deadline:
                time.sleep(.01)
            self.assertEqual(ssh.call_args.args[0].id, identity)
            self.assertEqual(self.api("/api/connections", {
                "action": "activate", "targets": ["remote-ssh-discovered:other"], "revision": snapshot["revision"]
            })[0], 400)
            state.clear()
            _, refreshed = self.api("/api/connections?refresh=1")
            self.assertEqual([row["id"] for row in refreshed["targets"]], ["local"])
            self.assertEqual(self.api("/api/connections", {"action": "activate", "targets": [identity],
                                                            "revision": snapshot["revision"]})[0], 400)
            self.assertEqual(ssh.call_count, 1)

    def test_saved_retry_changes_immediately_sync_ssh_and_wake_the_connections_view(self):
        manager = self.server.connections
        state = {"codex-managed-remote-connections": [{"hostId": "remote-ssh-codex-managed:lab", "hostname": "lab"}]}
        started, release = threading.Event(), threading.Event()
        writes = []

        def transport(host, action, origin):
            enabled = self.server.settings["capacity_retry_enabled"]
            if action == "settings":
                writes.append(enabled)
                started.set()
                release.wait(3)
            return {"state": "connected", "reload_required": enabled,
                    "pending_settings": ["capacity_retry"] if enabled else []}

        def read(after=""):
            status, body = self.api("/api/connections" + ("?after=" + after if after else ""))
            self.assertEqual(status, 200)
            return body

        with patch("packet_inspector.remote_connections.read_global_state", return_value=state), \
                patch.object(manager, "transport", transport):
            snapshot = read()
            if snapshot.get("watch"):
                snapshot = read(snapshot["watch"])
            self.assertFalse(snapshot["targets"][1]["reload_required"])
            self.assertEqual(self.api("/api/settings", {"capacity_retry_max_retries": 5})[0], 200)
            self.assertNotIn("watch", read())
            for enabled in (True, False):
                started.clear()
                release.clear()
                try:
                    self.assertEqual(self.api("/api/settings", {"capacity_retry_enabled": enabled})[0], 200)
                    self.assertTrue(started.wait(1))
                    pending = read()
                    self.assertEqual(pending["targets"][1]["reload_required"], not enabled)
                    self.assertTrue(pending["targets"][1]["busy"])
                finally:
                    release.set()
                # Completion can race the browser's follow-up GET.
                result = read(pending["watch"])
                self.assertNotIn("watch", result)
                self.assertEqual(result["revision"], snapshot["revision"])
                self.assertEqual(result["targets"][1]["reload_required"], enabled)
            self.assertEqual(writes, [True, False])

    def test_linux_data_directory_updates_require_absolute_paths(self):
        previous = dict(self.server.settings)
        self.addCleanup(self.server.save_settings, previous)
        saved = {"ssh-existing": "~/old", "wsl:ubuntu": "/srv/old"}
        self.server.save_settings({**previous, "linux_data_directories": saved})

        for invalid in ("~/new", "~/.cache/codex-request-optimizer", "relative/path", "C:/cache", "/srv\\cache", "/a\nb"):
            with self.subTest(invalid=invalid):
                status, _ = self.api("/api/settings", {"linux_data_directories": {**saved, "ssh-existing": invalid}})
                self.assertEqual(status, 400)
                self.assertEqual(self.server.settings["linux_data_directories"], saved)

        status, result = self.api("/api/settings", {"linux_data_directories": {
            **saved, "wsl:ubuntu": " ", "ssh-new": " /srv/new data ",
        }})
        self.assertEqual(status, 200)
        expected = {"ssh-existing": "~/old", "ssh-new": "/srv/new data"}
        self.assertEqual(result["linux_data_directories"], expected)
        self.assertEqual(json.loads(self.server.settings_path.read_text(encoding="utf8"))["linux_data_directories"], expected)

    def test_linux_directory_length_rejects_new_overrides_and_keeps_saved_paths(self):
        previous = dict(self.server.settings)
        self.addCleanup(self.server.save_settings, previous)
        limit = self.server.status()["storage_dir_max_bytes"]
        boundary = "/" + "图" * 36 + "aa"
        self.assertEqual(len(boundary.encode("utf-8")), limit)
        long_path = boundary + "a"
        saved = {"ssh-old": long_path}
        self.server.save_settings({**previous, "linux_data_directories": saved})

        status, _ = self.api("/api/settings", {"linux_data_directories": {**saved, "ssh-new": long_path}})
        self.assertEqual(status, 400)
        self.assertEqual(self.server.settings["linux_data_directories"], saved)
        status, result = self.api("/api/settings", {"linux_data_directories": {**saved, "ssh-new": boundary}})
        self.assertEqual(status, 200)
        self.assertEqual(result["linux_data_directories"], {**saved, "ssh-new": boundary})

    def test_fractional_storage_limits_are_rounded_and_stay_normalized(self):
        previous = dict(self.server.settings)
        def restore():
            self.server.save_settings(previous)
            self.server.store.configure_limits(previous["max_storage_bytes"])
        self.addCleanup(restore)
        status, result = self.api("/api/settings", {"max_storage_bytes": 512000123})
        self.assertEqual(status, 200)
        self.assertEqual(result["max_storage_bytes"], 513_000_000)
        self.assertEqual(result["storage"]["max_bytes"], 513_000_000)
        self.assertEqual(result["max_storage_mb"], 490)
        status, result = self.api("/api/settings", {"capture_enabled": previous["capture_enabled"]})
        self.assertEqual(status, 200)
        self.assertEqual(result["storage"]["max_bytes"], 513_000_000)
        saved = json.loads(self.server.settings_path.read_text(encoding="utf8"))
        self.assertEqual(saved["max_storage_bytes"], 513_000_000)

    def test_invalid_storage_byte_limits_reject_the_entire_update(self):
        previous = dict(self.server.settings)
        for fields in ({"max_storage_bytes": value} for value in (True, "512000000", 512000000.0, 0, MAX_STORAGE_BYTES + 1)):
            with self.subTest(fields=fields):
                status, _ = self.api("/api/settings", {"max_packets": 10, **fields})
                self.assertEqual(status, 400)
                self.assertEqual(self.server.settings, previous)
        status, _ = self.api("/api/settings", {"max_storage_bytes": 512000000, "max_storage_mb": 512})
        self.assertEqual(status, 400)
        self.assertEqual(self.server.settings, previous)

    def test_retired_limit_fields_from_old_clients_are_ignored(self):
        before = self.server.store.max_bytes
        status, result = self.api("/api/settings", {"max_packets": 1, "max_detail_packets": 0})
        self.assertEqual(status, 200)
        self.assertEqual(self.server.store.max_bytes, before)
        saved = json.loads(self.server.settings_path.read_text(encoding="utf8"))
        for values in (result, self.server.settings, saved):
            self.assertNotIn("max_packets", values)
            self.assertNotIn("max_detail_packets", values)
            self.assertEqual(values["retention_policy"], "capacity_only")

    def test_defaults_and_capabilities(self):
        status, result = self.api("/api/status")
        self.assertEqual(status, 200)
        self.assertFalse(result["start_on_login"])
        self.assertFalse(result["capacity_retry_enabled"])
        self.assertEqual(result["capacity_retry_max_retries"], 3)
        self.assertFalse(result["start_on_login_supported"])
        self.assertTrue(result["capacity_retry_supported"])
        self.assertTrue(result["capacity_retry_diagnostics_supported"])
        self.assertNotIn("packet_limit_max", result)
        self.assertNotIn("max_detail_packets", result)
        self.assertNotIn("max_packets", result)
        oldest = self.server.store.list(limit=1, sort="created", direction="asc")
        self.assertEqual(result["storage"]["oldest_created"], oldest[0]["created"] if oldest else None)

    def test_tray_status_returns_aggregate_counters_without_request_payloads(self):
        statistics = {"recorded_requests": 20, "protected_requests": 3,
                      "compaction_samples": 2, "average_compact_input_tokens": 200000}
        with patch.object(self.server, "connection_profile", return_value={"active": True}), \
                patch.object(self.server.store, "tray_statistics", return_value=statistics):
            status, result = self.api("/api/tray-status")
        self.assertEqual(status, 200)
        self.assertEqual(result, {"connection_state": "connected", "relay_state": "running",
                                  "language": self.server.settings["ui_language"], **statistics})

    def test_tray_reuses_session_summaries_and_checks_for_changes_before_reading_again(self):
        summary = {"state": "available", "sessions": [{"thread_id": "test", "title": "Active", "in_flight": True}]}
        context = {"model": "model", "default_context_tokens": 200000}
        with patch.object(self.server.session_summaries, "read", side_effect=lambda _: dict(summary)) as read, \
                patch.object(self.server.link, "session_context", return_value=("initial", context)), \
                patch.object(self.server.session_label_updates, "revision", return_value=5) as labels:
            path = "/api/session-summaries?view=tray"
            status, result = self.api(path)
            self.assertEqual(status, 200)
            self.assertEqual(result["sessions"], summary["sessions"])
            self.assertEqual(result["context"]["default_context_tokens"], 200000)
            self.assertNotIn("config_path", result["context"])
            self.assertEqual(result["budget_bytes"], self.server.settings["budget_bytes"])
            self.assertEqual(result["packet_size_protection_enabled"], self.server.settings["packet_size_protection_enabled"])
            after = path + "&after=" + result["version"]
            self.server.store.add({"method": "GET", "path": "/models"})
            self.assertEqual(self.api(after), (200, {"state": "unchanged"}))
            read.assert_called_once()
            labels.return_value = 6
            _, changed = self.api(after)
            self.assertNotEqual(changed["version"], result["version"])
            with patch.object(self.server.store, "packet_revision", return_value=self.server.store.packet_revision() + 1):
                _, latest = self.api(path + "&after=" + changed["version"])
            self.assertNotEqual(latest["version"], changed["version"])
            self.assertNotIn("context", self.api("/api/session-summaries")[1])

    def test_sidebar_and_tray_share_windows_and_invalidate_without_a_packet_write(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            config = root / "config.toml"
            config.write_text('model="small"\n', encoding="utf8")
            (root / "models_cache.json").write_text(json.dumps({"models": [
                {"slug": "small", "context_window": 200000}, {"slug": "large", "context_window": 400000}
            ]}), encoding="utf8")
            link = ConfigLink(config, root / "link.json")
            sidebar, tray = "/api/session-summaries?view=sidebar", "/api/session-summaries?view=tray"
            with patch.object(self.server, "link", link), \
                    patch.object(self.server.session_summaries, "read", side_effect=lambda _: {"state": "available", "sessions": []}), \
                    patch.object(link, "_read", wraps=link._read) as read, \
                    patch.object(link, "_catalog_limits", wraps=link._catalog_limits) as catalog:
                initial = self.api(sidebar)[1]
                panel = self.api(tray)[1]
                self.assertEqual(initial["context"], panel["context"])
                self.assertEqual(panel["context"]["default_context_tokens"], 190000)
                self.assertNotIn("config_path", panel["context"])
                self.assertNotIn("compact_tokens", panel["context"]["model_defaults"][0])
                check = sidebar + "&context_revision=" + initial["context_revision"]
                self.assertNotIn("context", self.api(check)[1])
                self.assertEqual((read.call_count, catalog.call_count), (1, 1))
                config.write_text('model="large"\nmodel_context_window=300000\n', encoding="utf8")
                changed = self.api(check)[1]
                self.assertNotEqual(changed["context_revision"], initial["context_revision"])
                self.assertEqual(changed["context"]["context_tokens"], 285000)
                self.assertEqual(changed["context"]["default_context_tokens"], 380000)
                self.assertEqual(self.api(tray + "&after=" + panel["version"])[1]["context"], changed["context"])
                self.assertEqual((read.call_count, catalog.call_count), (2, 1))
                status, saved = self.api("/api/context-settings", {"context_tokens": None, "compact_tokens": None})
                self.assertEqual(status, 200)
                cleared = self.api(sidebar + "&context_revision=" + changed["context_revision"])[1]
                self.assertIsNone(cleared["context"]["context_tokens"])
                self.assertEqual(cleared["context"]["default_context_tokens"], saved["default_context_tokens"])

    def test_sidebar_title_preview_only_expands_the_original_redacted_input(self):
        thread = "71a13b6e-808f-4fef-be5f-eaada70948fa"
        text = "示例" * 26 + " sk-0123456789abcdefghijklm " + "测试" * 100
        for index, message in enumerate((text, "Follow-up")):
            meta, view = inspect_request(encode({"input": [
                {"role": "user", "content": "<environment_context>skip</environment_context>"},
                {"role": "user", "content": message}
            ]}), {"x-codex-thread-id": thread}, "/responses")
            packet = self.server.store.add({**meta, "method": "POST", "path": "/responses"}, view,
                                           created=100 + index)
            if not index:
                first = packet
        sidebar = self.api("/api/session-summaries?view=sidebar")[1]
        row = next(s for s in sidebar["sessions"] if s["thread_id"] == thread)
        self.assertEqual(row["title"], text[:48] + "…")
        self.assertEqual(row["title_packet_id"], first)
        status, result = self.api(f"/api/packets/{first}?view=title")
        self.assertEqual(status, 200)
        redacted = text.replace("sk-0123456789abcdefghijklm", "[credential redacted]")
        self.assertEqual(result, {"preview": redacted[:180] + "…"})
        self.assertEqual(self.server.store.get(first)[0]["title"], row["title"])

    def test_trend_projection_keeps_real_usage_and_markers_without_response_payloads(self):
        now = time.time()
        meta = {"thread_id": "trend-api-fixture", "method": "POST", "path": "/responses",
                "upstream_usage": {"input_tokens": 12345, "output_tokens": 30, "payload": "x" * 200000},
                "reported_usage": {"input_tokens": 500000}, "input_items": [{"kind": "message:user", "label": "private"}],
                "capacity_retry_diagnostic": {"events": ["private"]}, "outbound_wire_bytes": 800000,
                "usage_override_applied": True, "overflow_cache_hit": True, "native_retry_advised": True}
        for age in (3600, 13 * 3600):
            with patch("packet_inspector.storage.time.time", return_value=now - age):
                packet = self.server.store.add(meta)
            self.server.store.update(packet, state="complete", status=200)
        status, compact = self.api(f"/api/packets?thread=trend-api-fixture&view=trend&since={now - 12 * 3600}")
        self.assertEqual(status, 200)
        self.assertEqual(len(compact), 1)
        row = compact[0]
        self.assertEqual(row["upstream_usage"], {"input_tokens": 12345})
        self.assertEqual(row["outbound_wire_bytes"], 800000)
        for key in ("usage_override_applied", "overflow_cache_hit", "native_retry_advised"):
            self.assertIs(row[key], True)
        for key in ("reported_usage", "input_items", "capacity_retry_diagnostic"):
            self.assertNotIn(key, row)
        self.assertLess(len(json.dumps(compact)), 2000)
        status, detail = self.api("/api/packets/" + row["id"] + "?view=trend")
        self.assertEqual(status, 200)
        self.assertNotIn("request_token_estimate", detail)
        self.assertEqual(detail, row)
        refreshed = self.api(f"/api/packets?thread=trend-api-fixture&view=trend&since={now - 12 * 3600}")[1]
        self.assertEqual(refreshed[0], row)
        status, full = self.api("/api/packets?thread=trend-api-fixture")
        self.assertEqual(status, 200)
        self.assertEqual(len(full), 2)
        self.assertEqual(full[0]["upstream_usage"], meta["upstream_usage"])
        self.assertGreater(len(json.dumps(full)), 400000)
        self.assertTrue(self.api("/api/status")[1]["trend_packets_supported"])

    def test_trend_projection_never_substitutes_reported_or_missing_usage(self):
        meta = {"thread_id": "trend-missing-fixture", "method": "POST", "path": "/responses",
                "reported_usage": {"input_tokens": 500000}, "usage_override_applied": True,
                "request_purpose": "image_analysis", "is_compaction": True}
        packet = self.server.store.add(meta)
        self.server.store.update(packet, state="complete", status=200)
        status, rows = self.api("/api/packets?thread=trend-missing-fixture&view=trend")
        self.assertEqual(status, 200)
        self.assertEqual(len(rows), 1)
        self.assertNotIn("upstream_usage", rows[0])
        self.assertNotIn("reported_usage", rows[0])
        self.assertEqual(rows[0]["request_purpose"], "image_analysis")
        self.assertTrue(rows[0]["is_compaction"])

    def test_storage_budget_removes_the_whole_request_and_keeps_remaining_exports(self):
        previous = dict(self.server.settings)
        def restore():
            self.server.save_settings(previous)
            self.server.store.configure_limits(previous["max_storage_bytes"])
        self.addCleanup(restore)
        self.server.store.configure_limits(1)  # Clear records from the shared relay fixture.
        status, result = self.api("/api/settings", {"max_packets": 10, "max_detail_packets": 1, "max_storage_mb": 16})
        self.assertEqual(status, 200)
        self.assertEqual(result["max_storage_bytes"], 17_000_000)
        self.assertEqual(result["retention_policy"], "capacity_only")
        packets = []
        for index in range(10):
            meta, content = inspect_request(encode({"model": "test", "input": [{"role": "user", "content": "private body"}]}),
                                            {"session_id": "retention-api"}, "/responses")
            meta.update(method="POST", path="/responses")
            packet = self.server.store.add(meta, content)
            self.server.store.update(packet, state="complete", status=200,
                                     upstream_usage={"input_tokens": 456, "output_tokens": 12, "total_tokens": 468})
            packets.append(packet)
        self.assertTrue(all(self.server.store.get(packet, content=True)[1] is not None for packet in packets))
        self.assertEqual(self.server.store.stats()["count"], 10)
        budget = self.server.store.stats()["stored"] - 1
        self.server.store.configure_limits(budget)
        for suffix in ("", "/export", "/token-window"):
            status, _ = self.api("/api/packets/" + packets[0] + suffix)
            self.assertEqual(status, 404)
        self.assertEqual(self.server.store.stats()["count"], 9)
        status, usage = self.api("/api/packets/" + packets[1] + "/token-window")
        self.assertEqual(status, 200)
        self.assertEqual(usage["input_tokens"], 456)
        self.assertIsNone(self.server.store.compare(packets[1]))
        status, diff = self.api("/api/packets/" + packets[-1] + "/diff")
        self.assertEqual(status, 200)
        self.assertEqual(diff["previous_id"], packets[-2])
        self.assertNotEqual(diff.get("state"), "details_unavailable")
        status, export = self.api("/api/packets/" + packets[-1] + "/export")
        self.assertEqual(status, 200)
        self.assertIsNotNone(export["view"])
        status, result = self.api("/api/settings", {"max_detail_packets": 0})
        self.assertEqual(status, 200)
        self.assertNotIn("max_detail_packets", result)
        self.assertNotIn("detail_count", result["storage"])
        self.assertIn("private body", json.dumps(export))
        self.assertLessEqual(result["storage"]["stored"], result["storage"]["max_bytes"])

    def test_legacy_zero_detail_limit_keeps_full_capture_and_forwarding(self):
        before = dict(self.server.settings)
        def restore():
            self.server.save_settings(before)
            self.server.store.configure_limits(before["max_storage_bytes"])
        self.addCleanup(restore)
        status, _ = self.api("/api/settings", {"max_detail_packets": 0})
        self.assertEqual(status, 200)
        raw = b'{"model":"test","input":[{"role":"user","content":"complete private request body"}]}'
        status, response = self.relay(raw)
        self.assertEqual(status, 200)
        self.assertTrue(response)
        self.assertEqual(self.up.requests[-1]["body"], raw)
        packet = self.server.store.list(limit=1)[0]
        meta, content = self.server.store.get(packet["id"], content=True)
        self.assertIsNotNone(content)
        self.assertFalse(meta.get("details_evicted", False))
        self.assertEqual(meta["wire_bytes"], len(raw))

    def test_capacity_setting_is_persisted_and_can_be_disabled(self):
        for enabled in [True, False]:
            status, result = self.api("/api/settings", {"capacity_retry_enabled": enabled})
            self.assertEqual(status, 200)
            self.assertEqual(result["capacity_retry_enabled"], enabled)
            saved = json.loads(self.server.settings_path.read_text(encoding="utf8"))
            self.assertEqual(saved["capacity_retry_enabled"], enabled)

    def test_sharing_tab_is_opt_in_and_the_preference_is_persisted(self):
        self.assertIs(self.api("/api/status")[1]["sharing_tab_enabled"], False)
        for enabled in (True, False):
            status, result = self.api("/api/settings", {"sharing_tab_enabled": enabled})
            self.assertEqual(status, 200)
            self.assertIs(result["sharing_tab_enabled"], enabled)
            saved = json.loads(self.server.settings_path.read_text(encoding="utf8"))
            self.assertIs(saved["sharing_tab_enabled"], enabled)

    def test_language_is_persisted_and_invalid_changes_are_atomic(self):
        try:
            for language in ("en", "zh"):
                status, result = self.api("/api/settings", {"ui_language": language})
                self.assertEqual((status, result["ui_language"]), (200, language))
                self.assertEqual(json.loads(self.server.settings_path.read_text())["ui_language"], language)
            before = self.server.settings_path.read_bytes()
            for invalid in (None, [], True, "fr"):
                self.assertEqual(self.api("/api/settings", {"ui_language": invalid, "capacity_retry_enabled": True})[0], 400)
                self.assertEqual(self.server.settings_path.read_bytes(), before)
        finally:
            self.server.save_settings({**self.server.settings, "ui_language": "zh"})

    def test_boolean_validation_does_not_accept_numbers_or_strings(self):
        for key in ["start_on_login", "capacity_retry_enabled", "sharing_tab_enabled"]:
            for value in [1, "true", None]:
                with self.subTest(key=key, value=value):
                    self.assertEqual(self.api("/api/settings", {key: value})[0], 400)
                    self.assertFalse(self.server.settings[key])

    def test_retry_limit_is_persisted(self):
        for limit in [1, 5, 9, 99]:
            with self.subTest(limit=limit):
                status, result = self.api("/api/settings", {"capacity_retry_max_retries": limit})
                self.assertEqual(status, 200)
                self.assertEqual(result["capacity_retry_max_retries"], limit)
                saved = json.loads(self.server.settings_path.read_text(encoding="utf8"))
                self.assertEqual(saved["capacity_retry_max_retries"], limit)

    def test_native_retry_advice_uses_live_wait_setting_and_never_replays(self):
        self.api("/api/settings", {"capacity_retry_enabled": True, "capacity_retry_delay_seconds": 7})
        prefix = CREATED + frame("response.output_text.delta", delta="already delivered")
        for delay, upstream_delay in ((7, None), (2, None), (30, 355)):
            self.api("/api/settings", {"capacity_retry_delay_seconds": delay})
            headers = {"Retry-After": str(upstream_delay)} if upstream_delay is not None else {}
            upstream = Response(prefix + FAILED, extra=headers)
            with patch.object(self.server.local_opener, "open", return_value=upstream) as opened:
                status, data = self.relay(b"{}")
            self.assertEqual(status, 200)
            self.assertTrue(data.startswith(prefix))
            self.assertIn(f'"Retry-After":"{max(delay, upstream_delay or 0)}"'.encode(), data[len(prefix):])
            self.assertEqual(opened.call_count, 1)
            meta, _ = self.latest()
            self.assertTrue(meta["native_retry_advised"])
            self.assertEqual(meta["capacity_retry_count"], 0)
            self.assertEqual(meta["capacity_retry_diagnostic"]["attempt_count"], 1)
            status, detail = self.api("/api/packets/" + meta["id"])
            self.assertEqual(status, 200)
            self.assertEqual(detail["configured_retry_delay_ms"], delay * 1000)
            self.assertEqual(detail["upstream_retry_delay_ms"],
                             upstream_delay * 1000 if upstream_delay is not None else None)

    def test_invalid_wait_setting_does_not_partially_save(self):
        before = dict(self.server.settings)
        for delay in (0, -1, 100, True, 1.5, "3", None):
            status, _ = self.api("/api/settings", {"capacity_retry_enabled": True, "capacity_retry_delay_seconds": delay})
            self.assertEqual(status, 400)
            self.assertEqual(self.server.settings, before)

    def test_invalid_retry_limit_rejects_entire_settings_change(self):
        before = self.server.settings_path.read_bytes()
        for limit in [0, -1, 100, 101, True, False, "3", 2.5, None]:
            with self.subTest(limit=limit):
                status, _ = self.api("/api/settings", {"capacity_retry_enabled": True,
                                                      "capacity_retry_max_retries": limit})
                self.assertEqual(status, 400)
                self.assertFalse(self.server.settings["capacity_retry_enabled"])
                self.assertEqual(self.server.settings["capacity_retry_max_retries"], 3)
                self.assertEqual(self.server.settings_path.read_bytes(), before)

    def test_loading_previous_retry_limits_preserves_other_settings(self):
        for limit, expected in [(3, 3), (9, 9), (12, 12), (99, 99), (100, 99)]:
            with self.subTest(limit=limit), tempfile.TemporaryDirectory() as temp:
                root = Path(temp)
                config = root / "config.toml"
                config.write_text("", encoding="utf8")
                data = root / "data"
                data.mkdir()
                saved = {"capacity_retry_enabled": True, "capacity_retry_max_retries": limit,
                         "zstd_level": 11, "packet_size_protection_enabled": True}
                (data / "settings.json").write_text(json.dumps(saved), encoding="utf8")
                with patch("packet_inspector.server.startup_supported", return_value=False):
                    server = InspectorServer(("127.0.0.1", 0), data, config, "http://127.0.0.1:9/v1")
                try:
                    self.assertEqual(server.settings["capacity_retry_max_retries"], expected)
                    self.assertTrue(server.settings["capacity_retry_enabled"])
                    self.assertEqual(server.settings["zstd_level"], 11)
                    self.assertTrue(server.settings["packet_size_protection_enabled"])
                    self.assertEqual(json.loads(server.settings_path.read_text())["capacity_retry_max_retries"], expected)
                finally:
                    server.server_close()

    def test_login_setting_uses_installation_helper_without_stopping_service(self):
        with patch("packet_inspector.server.configure_startup") as configure:
            for enabled in [True, False]:
                status, result = self.api("/api/settings", {"start_on_login": enabled})
                self.assertEqual(status, 200)
                self.assertEqual(result["start_on_login"], enabled)
                configure.assert_called_with(enabled, self.server.data_dir, self.server.link.config, self.server.port)
                self.assertEqual(self.api("/health")[0], 200)
        self.assertEqual(configure.call_count, 2)

    def test_failed_startup_change_rolls_back_combined_settings(self):
        before = self.server.settings_path.read_bytes()
        with patch("packet_inspector.server.configure_startup", side_effect=ValueError("Task registration failed")):
            status, result = self.api("/api/settings", {"start_on_login": True, "capacity_retry_enabled": True})
        self.assertEqual(status, 400, result)
        self.assertEqual(self.server.settings_path.read_bytes(), before)
        self.assertFalse(self.server.settings["start_on_login"])
        self.assertFalse(self.server.settings["capacity_retry_enabled"])

    def test_unknown_startup_state_can_be_reconciled_without_changing_checkbox(self):
        self.server.startup_state_known = False
        with patch("packet_inspector.server.configure_startup") as configure:
            status, result = self.api("/api/settings", {"start_on_login": False})
        self.assertEqual(status, 200)
        configure.assert_called_once()
        self.assertTrue(result["startup_state_known"])

    def test_disposable_instance_cannot_modify_login_task(self):
        self.assertEqual(self.api("/api/settings", {"start_on_login": True})[0], 400)
        self.assertFalse(self.server.settings["start_on_login"])


    def test_disabled_retry_passes_failure_unchanged(self):
        with patch.object(self.server.local_opener, "open", return_value=Response(CREATED + FAILED)) as opened:
            status, data = self.relay(b"{}")
        self.assertEqual((status, data, opened.call_count), (200, CREATED + FAILED, 1))
        diagnostic = self.latest()[0]["capacity_retry_diagnostic"]
        self.assertEqual((diagnostic["outcome"], diagnostic["stop_reason"], diagnostic["retry_count"]), ("capacity_error", "disabled", 0))
        self.assertFalse(diagnostic["enabled"])



    def test_retry_journal_query_download_and_packet_eviction(self):
        with patch.object(self.server.local_opener, "open", return_value=Response(FAILED)):
            self.relay(b"{}")
        metadata = self.latest()[0]
        request_id = metadata["capacity_retry_diagnostic"]["id"]
        self.assertTrue(self.api("/api/packets/" + metadata["id"])[1]["capacity_retry_diagnostic"]["journal_available"])
        # Match normal retention: removing packet+summary must not remove the audit.
        with self.server.store.lock, self.server.store.connect() as db:
            db.execute("DELETE FROM packets WHERE id=?", (metadata["id"],))
        self.assertEqual(self.api("/api/packets/" + metadata["id"])[0], 404)
        status, result = self.api("/api/retry-diagnostics?session_id=test-thread&packet_id=" + request_id)
        self.assertEqual((status, len(result["records"])), (200, 1))
        self.assertNotIn("events", result["records"][0])
        self.assertEqual(result["records"][0]["outcome"], "capacity_error")
        self.assertEqual(self.api("/api/retry-diagnostics?limit=101")[0], 400)
        self.assertEqual(self.api("/api/retry-diagnostics/missing")[0], 404)
        connection = http.client.HTTPConnection("127.0.0.1", self.server.port, timeout=5)
        try:
            connection.request("GET", "/api/retry-diagnostics/" + request_id + "?download=1")
            response = connection.getresponse()
            record = json.loads(response.read())
            self.assertEqual(response.status, 200)
            self.assertIn("attachment", response.getheader("Content-Disposition"))
            self.assertEqual(record["session_id"], "test-thread")
            self.assertEqual(record["outcome"], "capacity_error")
        finally:
            connection.close()

    def test_pruned_audit_does_not_offer_broken_download(self):
        with patch.object(self.server.local_opener, "open", return_value=Response(SUCCESS)):
            self.relay(b"{}")
        metadata = self.latest()[0]
        with self.server.retry_journal.lock, self.server.retry_journal._connect() as db:
            db.execute("DELETE FROM retry_requests WHERE id=?", (metadata["id"],))
        diagnostic = self.api("/api/packets/" + metadata["id"])[1]["capacity_retry_diagnostic"]
        self.assertFalse(diagnostic["journal_available"])
        self.assertEqual(diagnostic["outcome"], "success")

    def test_paused_capture_still_audits_and_native_compact_is_not_retried(self):
        self.api("/api/settings", {"capacity_retry_enabled": True, "capture_enabled": False})
        try:
            with patch.object(self.server.local_opener, "open", return_value=Response(FAILED)) as opened:
                self.assertEqual(self.relay(b"{}", path="/responses/compact", headers={"session_id": "compact-audit"}), (200, FAILED))
            self.assertEqual(opened.call_count, 1)
            records = self.api("/api/retry-diagnostics?session_id=compact-audit")[1]["records"]
            self.assertEqual(len(records), 1)
            self.assertIsNone(records[0]["packet_id"])
            self.assertEqual((records[0]["outcome"], records[0]["stop_reason"]), ("capacity_error", "endpoint_not_eligible"))
            self.assertFalse(records[0]["eligible"])
        finally:
            self.api("/api/settings", {"capture_enabled": True})

    def test_audit_failure_does_not_interrupt_forwarding(self):
        for target in ("begin", "save"):
            with self.subTest(target=target), patch.object(self.server.retry_journal, target, side_effect=sqlite3.OperationalError("private details")), \
                    patch.object(self.server.local_opener, "open", return_value=Response(SUCCESS)):
                self.assertEqual(self.relay(b"{}"), (200, SUCCESS))
            self.assertEqual(self.latest()[0]["state"], "complete")
        self.assertGreater(self.api("/api/status")[1]["capacity_retry_diagnostics_errors"], 0)


class StartupHelperTests(unittest.TestCase):
    def test_enable_and_disable_use_specific_task_actions(self):
        folder = Path("disposable")
        with patch("packet_inspector.startup.startup_supported", return_value=True), \
                patch("packet_inspector.startup.manage_installation", return_value={"supported": True}) as manage:
            configure_startup(True, folder, folder / "config.toml", 1234)
            self.assertEqual(manage.call_args.args[0], "EnableStartup")
            configure_startup(False, folder, folder / "config.toml", 1234)
            self.assertEqual(manage.call_args.args[0], "DisableStartup")

    def test_source_or_disposable_directories_cannot_configure_startup(self):
        self.assertFalse(startup_supported(Path("disposable")))
        with self.assertRaisesRegex(ValueError, "Windows"):
            configure_startup(True, Path("disposable"), Path("config.toml"), 1234)


class StartupInitializationTests(unittest.TestCase):
    def test_existing_login_state_is_read_without_changing_task(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            config = root / "config.toml"
            config.write_text('model="test"', encoding="utf8")
            with patch("packet_inspector.server.startup_supported", return_value=True), \
                    patch("packet_inspector.server.manage_installation", return_value={"login_start": True}) as manage:
                server = InspectorServer(("127.0.0.1", 0), root / "data", config, "http://127.0.0.1:9/v1")
                try:
                    self.assertTrue(server.settings["start_on_login"])
                    self.assertTrue(server.startup_state_known)
                    self.assertEqual(manage.call_args.args[0], "Status")
                finally:
                    server.server_close()

    def test_unavailable_task_scheduler_does_not_prevent_service_start(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            config = root / "config.toml"
            config.write_text('model="test"', encoding="utf8")
            with patch("packet_inspector.server.startup_supported", return_value=True), \
                    patch("packet_inspector.server.manage_installation", side_effect=ValueError("Unavailable")):
                server = InspectorServer(("127.0.0.1", 0), root / "data", config, "http://127.0.0.1:9/v1")
                try:
                    self.assertFalse(server.startup_state_known)
                    self.assertFalse(server.settings["start_on_login"])
                    self.assertEqual(server.status()["storage"]["count"], 0)
                finally:
                    server.server_close()


if __name__ == "__main__":
    unittest.main()
