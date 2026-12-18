"""Old registrations are retired at cutover and survive a failed handover."""
import hashlib
import json
from pathlib import Path
import tempfile
import time
import tomllib
import unittest
from unittest.mock import patch

from packet_inspector.image_config import cleanup_retired_tool, tool_directory
from packet_inspector.restart_notice import RestartNotices
from packet_inspector.server import InspectorServer
from packet_inspector.upgrade_compatibility import configuration_upgrade


class ConfigurationUpgradeTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.data = self.root / "data"
        self.data.mkdir()
        self.config = self.root / "config.toml"
        self.config.write_text('model="test"\n[tools]\nweb_search=false\n', encoding="utf8")
        self.settings = self.data / "settings.json"
        self.state = self.data / "image-tool.json"
        self.profile = self.root / "isolated-vision.config.toml"
        self.notices = RestartNotices(self.data, self.config)

    def legacy(self, *, disabled=False, target=50000):
        self.settings.write_text(json.dumps({"image_direct_limit_bytes":target,
            "image_analysis_mode": "disabled" if disabled else "optimized",
            "image_isolation_enabled":not disabled, "relay_token":"fixture"}))
        config = self.config.read_text() + "[features]\nview_image=false\njs_repl=true\n"
        config += "[mcp_servers.isolated_vision]\ncommand='original'\n"
        state = {"config":str(self.config.resolve()), "schema_version":5, "enabled":not disabled}
        if disabled:
            config += "enabled=false\n"
            state.update(mode="disabled", disabled_original={"native_feature_present": True, "native_feature":True,
                "mcp_present":True,"mcp_enabled_present":False})
        else:
            state.update(mode="optimized", managed_mcp={"command":"original"}, profile_created=True, managed_profile={},
                         originals=[{"table":"features","name":"view_image","present":False,"value":None},
                                    {"table":"mcp_servers","name":"isolated_vision","present":False,"value":None}],
                         created_tables=["mcp_servers"])
            self.profile.touch()
        self.config.write_text(config)
        self.state.write_text(json.dumps(state))

    def server(self, **opts):
        server = InspectorServer(("127.0.0.1",0), self.data,self.config,"http://127.0.0.1:9/v1",**opts)
        self.addCleanup(server.server_close)
        return server

    def test_default_native_mode_does_not_create_optional_configuration(self):
        raw = self.config.read_bytes()
        with configuration_upgrade(self.data, self.config) as result:
            self.assertEqual(result["image_tools"]["state"], "skipped")
        self.server()
        self.assertEqual(self.config.read_bytes(), raw)
        self.assertFalse(self.state.exists())
        self.assertFalse(tool_directory(self.config).exists())

    def test_upgrade_restores_native_before_handover_and_notifies_after_commit(self):
        self.legacy(target=100_000)
        candidate = self.server(worker_id="a"*32)
        self.assertIn("isolated_vision", self.config.read_text())
        with configuration_upgrade(self.data, self.config):
            candidate.worker_control({"action":"upgrade_prepare"})
            self.assertFalse(candidate.image_migration_error)
            self.assertEqual(candidate.settings["image_direct_limit_bytes"],100_000)
            self.assertTrue(candidate.settings["image_lossy_compression_enabled"])
            self.assertNotIn("image_analysis_mode",candidate.settings)
            doc = tomllib.loads(self.config.read_text())
            self.assertEqual(doc["features"],{"js_repl":True})
            self.assertEqual(doc["tools"],{"web_search":False})
            self.assertNotIn("mcp_servers",doc)
            self.assertFalse(self.notices.snapshot()["items"])
        notice = candidate.restart_notices.snapshot()
        self.assertEqual(notice["items"], [
            {"key":"image_analysis_mode", "target":"chatgpt", "group":"settings", "scope":""}
        ])
        self.assertEqual(len(list(self.root.glob("config.toml.inspector-backup-*"))),1)
        with patch("packet_inspector.restart_notice.desktop_started_at_ns", return_value=time.time_ns()):
            self.assertFalse(candidate.restart_notices.snapshot(port_pending=False, force_detection=True)["items"])
        with configuration_upgrade(self.data,self.config) as result:
            self.assertFalse(result["image_tools"]["changed"])
        self.assertFalse(self.notices.snapshot()["items"])
        self.assertEqual(len(list(self.root.glob("config.toml.inspector-backup-*"))),1)

    def test_standby_reports_a_deferred_migration_without_editing_shared_files(self):
        self.legacy()
        before = (self.config.read_bytes(), self.state.read_bytes())
        candidate = self.server(worker_id="a"*32)
        candidate.worker_control({"action":"upgrade_prepare"})
        self.assertIn("旧版图片工具", candidate.image_migration_error)
        self.assertEqual((self.config.read_bytes(), self.state.read_bytes()), before)

    def test_disabled_mode_restores_user_setting_and_external_tool(self):
        self.legacy(disabled=True)
        with configuration_upgrade(self.data,self.config):
            doc=tomllib.loads(self.config.read_text())
            self.assertTrue(doc["features"]["view_image"])
            self.assertEqual(doc["mcp_servers"]["isolated_vision"],{"command":"original"})

    def test_manual_upgrade_starts_native_and_replaces_zero_target(self):
        self.legacy(target=0)
        server=self.server()
        self.assertEqual(server.settings["image_direct_limit_bytes"],50_000)
        self.assertTrue(server.settings["image_lossy_compression_enabled"])
        self.assertNotIn("isolated_vision",self.config.read_text())
        self.assertNotIn("view_image",self.config.read_text())
        self.assertNotIn("image_isolation_enabled",json.loads(self.settings.read_text()))
        self.assertIn("image_analysis_mode", {row["key"] for row in server.restart_notices.snapshot()["items"]})

    def test_handover_failure_restores_exact_bytes(self):
        self.legacy()
        before = {p:p.read_bytes() for p in (self.config,self.profile,self.settings,self.state)}
        with self.assertRaisesRegex(RuntimeError,"handover"):
            with configuration_upgrade(self.data,self.config):
                raise RuntimeError("handover")
        for path,original in before.items():
            self.assertEqual(path.read_bytes(),original)
        self.assertFalse(self.notices.snapshot()["items"])

    def test_concurrent_user_edit_during_failed_handover_is_preserved(self):
        self.legacy()
        edit='model="replacement"\n'
        with self.assertRaises(RuntimeError):
            with configuration_upgrade(self.data,self.config):
                self.config.write_text(edit)
                raise RuntimeError("handover")
        self.assertEqual(self.config.read_text(),edit)

    def test_external_mcp_and_user_feature_overrides_are_untouched(self):
        self.legacy()
        self.config.write_text(self.config.read_text().replace("original","custom").replace("view_image=false","view_image=true"))
        raw=self.config.read_bytes()
        with configuration_upgrade(self.data,self.config):
            pass
        self.assertEqual(self.config.read_bytes(),raw)
        self.assertFalse(self.notices.snapshot()["items"])

    def test_unparseable_config_defers_and_preserves_registration_for_retry(self):
        self.legacy()
        raw=self.state.read_bytes()
        self.config.write_bytes(b"[broken")
        with configuration_upgrade(self.data,self.config) as result:
            self.assertEqual(result["image_tools"]["state"],"deferred")
        self.assertEqual(self.state.read_bytes(),raw)
        self.assertFalse(self.notices.snapshot()["items"])

    def test_cleanup_waits_for_restart_and_respects_file_ownership(self):
        self.legacy()
        folder = tool_directory(self.config)
        folder.mkdir(parents=True)
        script = folder/"server.ps1"
        script.write_bytes(b"old script")
        keep = folder/"keep.txt"
        keep.touch()
        (folder/"installation.json").write_text(json.dumps({"owner":"codex-packet-inspector/isolated-image-tool",
            "files":{script.name:hashlib.sha256(script.read_bytes()).hexdigest()}}))
        with configuration_upgrade(self.data,self.config):
            pass
        with patch("packet_inspector.desktop_restart.desktop_started_at_ns",return_value=1):
            cleanup_retired_tool(self.config,self.data)
        self.assertTrue(script.exists())
        with patch("packet_inspector.desktop_restart.desktop_started_at_ns",return_value=2**63):
            script.write_bytes(b"user edit")
            cleanup_retired_tool(self.config,self.data)
            self.assertTrue(script.exists())
            script.write_bytes(b"old script")
            cleanup_retired_tool(self.config,self.data)
        self.assertTrue(keep.exists())
        self.assertFalse(script.exists())
        self.assertFalse(self.profile.exists())
        self.assertFalse(self.state.exists())
