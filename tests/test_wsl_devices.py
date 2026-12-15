"""Independent WSL devices using isolated Codex homes and a real connection controller."""
from pathlib import Path
import tempfile
import time
import tomllib
import unittest
from unittest.mock import patch

from packet_inspector.server import InspectorServer
from packet_inspector.wsl_connection import LocalWsl, WslError
from tests.test_wsl_connection import FakeWsl


class Distributions(FakeWsl):
    def __init__(self, root):
        super().__init__(root)
        self.distributions = ["Ubuntu", "Debian"]
        self.homes = {name: "/home/test/.codex" for name in self.distributions}
        self.paths = {"Ubuntu": self.config_path, "Debian": root / "debian" / "config.toml"}
        self.paths["Debian"].parent.mkdir()
        self.paths["Debian"].write_bytes(self.config_path.read_bytes())
        self.restarts = []

    def home(self, distribution):
        if distribution not in self.distributions:
            raise AssertionError("Attempted to wake a stopped distribution")
        return self.homes[distribution]

    def config(self, distribution, home):
        assert self.home(distribution) == home
        return self.paths[distribution]

    def migrate_providers(self, distribution, home, aliases, **options):
        self.config(distribution, home)
        return {"changed": 0, "backups": [], "warnings": []}

    def reconnect(self, distribution, home):
        self.restarts.append((distribution, home))
        return {"state": "reloaded"}


class WslDeviceTests(unittest.TestCase):
    def setUp(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.config = root / "config.toml"
        self.config.write_text('model = "local"\n', encoding="utf8")
        self.backend = Distributions(root)
        server = self.server = InspectorServer(("127.0.0.1", 0), root / "data", self.config)
        self.addCleanup(server.server_close)
        server.analysis_stop.set()
        server.analysis_thread.join(timeout=3)
        server.analysis_stop.clear()
        server.wsl.backend = self.backend
        server.connection_resume.ready = True
        server.save_settings({**server.settings, "auto_detect_providers": False,
                              "server_targets": {"wsl": self.backend.distributions, "ssh": []}})
        self.devices = server.connections
        self.devices.ssh_config = root / "no-ssh"
        self.enterContext(patch("packet_inspector.server.repair_loopback_proxy", return_value={"changed": False}))
        self.enterContext(patch("packet_inspector.network_diagnostics.NetworkDiagnostics._probe"))
        self.rows = self.read(refresh=True)

    def read(self, *, refresh=False):
        deadline = time.monotonic() + 8
        snapshot = self.devices.snapshot(refresh=refresh)
        while snapshot["discovering"] or any(row.get("busy") for row in snapshot["targets"]):
            self.assertLess(time.monotonic(), deadline, "Device operation did not settle")
            time.sleep(.01)
            snapshot = self.devices.snapshot()
        self.revision = snapshot["revision"]
        self.assertFalse(snapshot["error"])
        return {row["distribution"]: row for row in snapshot["targets"] if row["kind"] == "wsl"}

    def operate(self, name, action):
        identity = self.rows[name]["id"]
        accepted = self.devices.apply([identity], action, revision=self.revision)["accepted"]
        self.rows = self.read()
        row = self.rows[name]
        self.assertEqual(row["operation_id"], accepted[identity])
        self.assertEqual(row["completed_action"], action)
        return row

    def test_independent_routes_restore_and_restart(self):
        before = self.config.read_bytes()
        other = self.backend.paths["Debian"].read_bytes()
        self.assertEqual(set(self.rows), {"Ubuntu", "Debian"})
        self.assertTrue(all(row["state"] == "disconnected" for row in self.rows.values()))
        ubuntu = self.operate("Ubuntu", "activate")
        self.assertEqual(ubuntu["state"], "connected", ubuntu.get("error"))
        self.assertTrue(ubuntu["reload_required"])
        self.assertEqual(ubuntu["pending_settings"], ["wsl"])
        self.assertEqual(ubuntu["notice_revision"], self.server.restart_notices.snapshot()["revision"])
        self.assertEqual(self.config.read_bytes(), before)
        self.assertEqual(self.backend.paths["Debian"].read_bytes(), other)
        self.assertEqual(self.operate("Debian", "activate")["state"], "connected")
        for name, path in self.backend.paths.items():
            route = tomllib.loads(path.read_text(encoding="utf8"))["openai_base_url"].rsplit("/", 1)[1]
            self.assertEqual("wsl:" + self.server.settings["provider_routes"][route]["wsl_connection_key"],
                             self.rows[name]["id"])
        row = self.operate("Ubuntu", "reconnect")
        self.assertEqual(row["codex_reconnect"]["state"], "reloaded")
        self.assertEqual(self.backend.restarts, [("Ubuntu", self.backend.homes["Ubuntu"])])
        self.assertFalse(row["reload_required"])
        self.assertEqual(row["pending_settings"], [])
        self.assertIsNone(row["notice_revision"])
        self.assertTrue(self.rows["Debian"]["reload_required"])
        self.assertEqual(self.operate("Ubuntu", "restore")["state"], "disconnected")
        self.assertEqual(self.rows["Debian"]["state"], "connected")
        self.assertNotIn(self.server.endpoint, self.backend.paths["Ubuntu"].read_text(encoding="utf8"))
        self.server.connection_resume.schedule()
        self.server.connection_resume.step()
        rows = self.read(refresh=True)
        self.assertEqual(rows["Ubuntu"]["state"], "disconnected")
        self.assertEqual(rows["Debian"]["state"], "connected")
        self.assertEqual(self.config.read_bytes(), before)

    def test_local_switch_and_discovery_leave_unmanaged_distributions_untouched(self):
        before = {name: path.read_bytes() for name, path in self.backend.paths.items()}
        with patch.object(self.backend, "probe") as probe:
            self.server.set_connection(True)
            self.server.connection_resume.schedule()
            self.server.connection_resume.step()
            self.server.set_connection(False)
            probe.assert_not_called()
        self.assertEqual({name: path.read_bytes() for name, path in self.backend.paths.items()}, before)
        self.assertFalse(self.server.wsl.has_installations())

    def test_explicit_detection_and_saved_wsl_scope(self):
        # Simulate an existing Windows-only computer with no saved WSL targets.
        self.server.save_settings({**self.server.settings, "server_targets": {"wsl": [], "ssh": []}})
        self.backend.distributions.append("No-Codex")
        self.backend.homes["No-Codex"] = "/home/test/.codex"
        self.backend.paths["No-Codex"] = None
        before = self.config.read_bytes()
        with patch.object(self.backend, "running", wraps=self.backend.running) as running:
            self.assertEqual(self.read(), {})
            self.server.wsl._find_labels([])
            self.server.set_connection(True)
            self.server.connection_resume.schedule()
            self.server.connection_resume.step()
            running.assert_not_called()
        windows = self.config.read_bytes()
        self.assertNotEqual(before, windows)
        self.assertEqual({r["distribution"] for r in self.devices.preview()}, {"Ubuntu", "Debian"})
        self.assertEqual(self.devices.preview("wsl", "ubuntu")[0]["id"], self.rows["Ubuntu"]["id"])
        with self.assertRaisesRegex(ValueError, "未找到"):
            self.devices.preview("wsl", "No-Codex")
        with self.assertRaisesRegex(ValueError, "未运行"):
            self.devices.preview("wsl", "Stopped")
        self.assertEqual(self.read(), {})
        self.assertEqual(self.config.read_bytes(), windows)
        self.assertFalse(self.server.status()["wsl_connection"]["warnings"])
        self.server.save_settings({**self.server.settings, "server_targets": {"wsl": ["Debian"], "ssh": []}})
        with patch.object(self.backend, "home", wraps=self.backend.home) as home:
            self.assertEqual(set(self.read()), {"Debian"})
            self.server.wsl._find_labels([])
            self.assertEqual({call.args[0] for call in home.call_args_list}, {"Debian"})

    def test_upgrade_remembers_known_wsl_then_preserves_removal(self):
        settings = {k: v for k, v in self.server.settings.items() if k != "server_targets"}
        self.server.save_settings(settings)
        replacement = InspectorServer(("127.0.0.1", 0), self.server.data_dir, self.config)
        try:
            self.assertEqual(set(replacement.settings["server_targets"]["wsl"]), {"Ubuntu", "Debian"})
            replacement.save_settings({**replacement.settings, "server_targets": {"wsl": [], "ssh": []}})
        finally:
            replacement.server_close()
        reopened = InspectorServer(("127.0.0.1", 0), self.server.data_dir, self.config)
        self.addCleanup(reopened.server_close)
        self.assertEqual(reopened.settings["server_targets"]["wsl"], [])

    def test_stopped_or_changed_user_cannot_receive_old_action(self):
        old = self.rows["Ubuntu"]["id"]
        self.backend.distributions.remove("Ubuntu")
        with self.assertRaisesRegex(ValueError, "未运行"):
            self.server.wsl.resolve(old)
        self.rows = self.read(refresh=True)
        self.assertEqual(self.rows["Ubuntu"]["state"], "offline")
        for action in ("activate", "restore", "reconnect"):
            with self.assertRaisesRegex(ValueError, "未运行"):
                self.devices.apply([old], action, revision=self.revision)
        self.backend.distributions.append("Ubuntu")
        self.backend.homes["Ubuntu"] = "/home/new/.codex"
        with self.assertRaisesRegex(ValueError, "配置目录已变化"):
            self.server.wsl.resolve(old)
        rows = self.read(refresh=True)
        self.assertNotEqual(rows["Ubuntu"]["id"], old)
        self.assertEqual(len(rows), 2)
        self.assertFalse(self.backend.restarts)

    def test_rejected_probe_and_unconfirmed_reconnect_keep_state(self):
        before = self.backend.paths["Ubuntu"].read_bytes()
        self.backend.probe_error = "relay_unreachable"
        self.assertTrue(self.operate("Ubuntu", "activate")["error"])
        self.assertEqual(self.backend.paths["Ubuntu"].read_bytes(), before)
        self.backend.probe_error = None
        self.assertTrue(self.operate("Ubuntu", "activate")["reload_required"])
        with patch.object(self.backend, "reconnect", return_value={"state": "unconfirmed", "error": "Not ready"}):
            row = self.operate("Ubuntu", "reconnect")
        self.assertEqual(row["codex_reconnect"]["error"], "Not ready")
        self.assertTrue(row["reload_required"])
        self.assertEqual(row["state"], "connected")

    def test_reconnect_invokes_only_selected_distribution_and_requires_confirmation(self):
        cli = LocalWsl()
        with patch.object(cli, "run", return_value="login text\n") as run:
            with self.assertRaisesRegex(WslError, "reconnect_unconfirmed"):
                cli.reconnect("Ubuntu", self.backend.homes["Ubuntu"])
        self.assertEqual(run.call_args.args[0][:3], ["-d", "Ubuntu", "--exec"])
        script = run.call_args.kwargs["data"].decode("utf-8")
        compile(script, "<wsl-reconnect>", "exec")
        self.assertNotIn("tunnel_write", script)
