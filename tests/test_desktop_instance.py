"""Repeated desktop launches must not start another relay or frontend."""
from __future__ import annotations

import os
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

from packet_inspector.desktop import SingleWindow, watch_service
from packet_inspector.router import PROTOCOL, atomic_json, open_desktop
from packet_inspector.window_lifecycle import (activate_from_tray, request_window_exit, request_main_window,
                                                request_tray_panel, tray_panel_host_running, tray_panel_ready)


class DesktopHealthTests(unittest.TestCase):
    def test_recovered_health_check_resets_the_disconnect_count(self):
        lifecycle = Mock()
        lifecycle.closed.wait.side_effect = [False] * 5 + [True]
        with patch("packet_inspector.desktop.local_api", side_effect=[TimeoutError, OSError, {}, ValueError, OSError]), \
                patch("packet_inspector.desktop.StartupTrace") as trace:
            watch_service(47844, lifecycle, Path.cwd())
        lifecycle.exit.assert_not_called()
        trace.assert_not_called()

    def test_persistent_disconnect_closes_the_window_and_records_the_reason(self):
        lifecycle = Mock()
        lifecycle.closed.wait.return_value = False
        with patch("packet_inspector.desktop.local_api", side_effect=ConnectionRefusedError) as health, \
                patch("packet_inspector.desktop.StartupTrace") as trace:
            watch_service(47844, lifecycle, Path.cwd())
        self.assertEqual(health.call_count, 3)
        lifecycle.exit.assert_called_once()
        trace.return_value.step.assert_called_once_with("service.disconnected", port=47844, consecutive_failures=3)
        trace.return_value.fail.assert_called_once()


@unittest.skipUnless(os.name == "nt", "Windows named window handles")
class DesktopInstanceTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.folder = Path(temporary.name)

    def test_click_during_retirement_waits_for_unregistration_then_requests_new_host(self):
        owner = SingleWindow(self.folder)
        self.addCleanup(owner.close)
        retiring, clicked, done = threading.Event(), threading.Event(), threading.Event()
        signals = []
        watch = threading.Thread(target=owner.watch, args=(Mock(), retiring.set, None, Mock(ready=lambda: True)), daemon=True)
        watch.start()
        self.assertTrue(retiring.wait(2))

        def click():
            clicked.set()
            signals.append(request_tray_panel(self.folder))
            done.set()

        threading.Thread(target=click, daemon=True).start()
        self.assertTrue(clicked.wait(1))
        self.assertFalse(done.wait(.05))
        owner.close()
        self.assertTrue(done.wait(2))
        self.assertEqual(signals, [False])
        watch.join(1)
        self.assertFalse(watch.is_alive())
        successor = SingleWindow(self.folder)
        self.addCleanup(successor.close)
        self.assertFalse(successor.existing)

    def test_queued_show_cancels_retirement(self):
        owner = SingleWindow(self.folder)
        self.addCleanup(owner.close)
        idle, shown, exited = Mock(), threading.Event(), threading.Event()
        idle.ready.return_value = True
        idle.reset.side_effect = lambda: setattr(idle.ready, "return_value", False)
        self.assertTrue(request_main_window(self.folder))
        watch = threading.Thread(target=owner.watch, args=(shown.set, exited.set, None, idle), daemon=True)
        watch.start()
        self.assertTrue(shown.wait(2))
        self.assertFalse(exited.wait(.35))
        self.assertTrue(request_window_exit(self.folder))
        self.assertTrue(exited.wait(1))
        watch.join(1)

    def test_dev_and_release_processes_raise_existing_window_before_starting_service(self):
        owner = SingleWindow(self.folder)
        self.addCleanup(owner.close)
        self.assertFalse(owner.existing)
        launch = """
import sys
from pathlib import Path
from packet_inspector import desktop
from packet_inspector.frontend_dev import BuildProfile
mode = sys.argv[1]
desktop.load_profile = lambda: BuildProfile(mode, Path.cwd() / 'packet_inspector' / 'ui' if mode == 'dev' else None)
def unexpected_service(options):
    raise AssertionError('a repeated launch tried to start or attach a service')
desktop.ensure_service = unexpected_service
raise SystemExit(desktop.run(sys.argv[2:]))
"""
        for mode, port in [("release", 47844), ("dev", 47844), ("release", 47847), ("dev", 47847)]:
            with self.subTest(mode=mode, port=port):
                child = subprocess.run(
                    [sys.executable, "-c", launch, mode, "--data-dir", str(self.folder),
                     "--config", str(self.folder / "config.toml"), "--port", str(port)],
                    cwd=Path(__file__).resolve().parents[1], capture_output=True, text=True, timeout=25,
                )
                self.assertEqual(child.returncode, 0, child.stderr[-1500:])
                self.assertEqual(owner.kernel.WaitForSingleObject(owner.event, 1000), 0)

    def test_isolated_profiles_remain_independent_and_closing_releases_instance(self):
        first = SingleWindow(self.folder)
        other = SingleWindow(self.folder / "isolated")
        self.addCleanup(first.close)
        self.addCleanup(other.close)
        self.assertFalse(first.existing)
        self.assertFalse(other.existing)
        first.close()
        reopened = SingleWindow(self.folder)
        self.addCleanup(reopened.close)
        self.assertFalse(reopened.existing)

    def test_installed_shortcut_reserves_the_window_before_starting_the_relay(self):
        options = SimpleNamespace(data_dir=self.folder, config=self.folder / "config.toml", port=None)
        binary = self.folder / "bin" / "versions" / "test" / "CodexPacketInspector.exe"
        state = {"protocol": PROTOCOL, "config": str(options.config), "active": "test"}
        atomic_json(self.folder / "router-state.json", state)

        def start_relay(*_args, prepare_worker):
            self.assertTrue(prepare_worker)
            self.assertTrue(tray_panel_host_running(self.folder))
            # A second shortcut can signal the reserved host during cold start.
            self.assertEqual(open_desktop(options, state, Mock()), 0)
            return 49123, {"worker_id": "test"}

        def reuse_launcher(arguments, *, entry_window, prepare_entry):
            self.assertFalse(entry_window.existing)
            self.assertNotIn("--port", arguments)
            self.assertEqual(prepare_entry(), (49123, {"worker_id": "test"}))
            return 0

        with patch.object(sys, "frozen", True, create=True), patch.object(sys, "executable", str(binary)), \
                patch("packet_inspector.router.worker_info", return_value={"executable": str(binary)}), \
                patch("packet_inspector.router.ensure_entry", side_effect=start_relay) as ensure, \
                patch("packet_inspector.desktop.run", side_effect=reuse_launcher) as desktop, \
                patch("packet_inspector.router.subprocess.Popen") as launch:
            self.assertEqual(open_desktop(options, state, Mock()), 0)

        ensure.assert_called_once()
        desktop.assert_called_once()
        launch.assert_not_called()
        self.assertFalse(tray_panel_host_running(self.folder))

    def test_installed_shortcut_hands_off_if_the_active_build_changes(self):
        options = SimpleNamespace(data_dir=self.folder, config=self.folder / "config.toml", port=None)
        versions = self.folder / "bin" / "versions"
        current = versions / "current" / "CodexPacketInspector.exe"
        updated = versions / "updated" / current.name
        state = {"protocol": PROTOCOL, "config": str(options.config), "active": "current"}
        atomic_json(self.folder / "router-state.json", {**state, "active": "updated"})

        def reuse_launcher(_arguments, *, entry_window, prepare_entry):
            self.assertFalse(entry_window.existing)
            self.assertIsNone(prepare_entry())
            return 0

        with patch.object(sys, "frozen", True, create=True), patch.object(sys, "executable", str(current)), \
                patch("packet_inspector.router.worker_info",
                      side_effect=lambda _data, identity: {"executable": str({"current": current, "updated": updated}[identity])}), \
                patch("packet_inspector.router.ensure_entry", return_value=(49123, {})), \
                patch("packet_inspector.desktop.run", side_effect=reuse_launcher), \
                patch("packet_inspector.router.subprocess.Popen") as launch:
            self.assertEqual(open_desktop(options, state, Mock()), 0)

        launch.assert_called_once()
        command = launch.call_args.args[0]
        self.assertEqual(command[0], str(updated))
        self.assertEqual(command[-2:], ["--port", "49123"])
        self.assertFalse(tray_panel_host_running(self.folder))

    def test_direct_main_window_signal_reaches_only_its_existing_profile(self):
        owner = SingleWindow(self.folder)
        other = SingleWindow(self.folder / "isolated")
        self.addCleanup(owner.close)
        self.addCleanup(other.close)
        self.assertTrue(request_main_window(self.folder))
        self.assertEqual(owner.kernel.WaitForSingleObject(owner.event, 1000), 0)
        for handle in (owner.panel_event, owner.exit_event, other.event):
            self.assertNotEqual(owner.kernel.WaitForSingleObject(handle, 0), 0)
        self.assertFalse(request_main_window(self.folder / "missing"))

    def test_stalled_tray_panel_does_not_block_main_window_or_exit(self):
        owner = SingleWindow(self.folder)
        pending, release, exited = threading.Event(), threading.Event(), threading.Event()

        def panel():
            pending.set()
            release.wait(5)

        watcher = threading.Thread(target=owner.watch, args=(owner.acknowledge_show, exited.set, panel), daemon=True)
        watcher.start()
        try:
            self.assertTrue(request_tray_panel(self.folder))
            self.assertTrue(pending.wait(1))
            self.assertTrue(activate_from_tray(self.folder, timeout_ms=500))
            self.assertEqual(owner.activations, 1)
            self.assertTrue(request_window_exit(self.folder))
            self.assertTrue(exited.wait(1))
        finally:
            release.set()
            owner.stop.set()
            watcher.join(2)
            owner.close()

    def test_stale_confirmation_is_reset_and_a_missed_activation_is_retried_once(self):
        owner = SingleWindow(self.folder)
        owner.acknowledge_show()

        def second_attempt():
            if owner.activations == 2:
                owner.acknowledge_show()

        watcher = threading.Thread(target=owner.watch, args=(second_attempt,), daemon=True)
        watcher.start()
        try:
            self.assertTrue(activate_from_tray(self.folder, timeout_ms=150))
            self.assertEqual(owner.activations, 2)
            with self.assertRaises(TimeoutError):
                activate_from_tray(self.folder, timeout_ms=100)
        finally:
            owner.stop.set()
            watcher.join(2)
            owner.close()

    def test_desktop_disappearing_after_receiving_the_signal_requests_a_new_host(self):
        owner = SingleWindow(self.folder)
        watcher = threading.Thread(target=owner.watch, args=(owner.close,), daemon=True)
        watcher.start()
        try:
            self.assertFalse(activate_from_tray(self.folder, timeout_ms=250))
            self.assertEqual(owner.activations, 1)
            self.assertFalse(tray_panel_host_running(self.folder))
        finally:
            owner.stop.set()
            watcher.join(2)
            owner.close()

    def test_tray_panel_signal_does_not_show_main_window_or_start_another_service(self):
        owner = SingleWindow(self.folder)
        self.addCleanup(owner.close)
        script = "from packet_inspector.desktop import run; import sys; raise SystemExit(run(sys.argv[1:]))"
        result = subprocess.run([sys.executable, "-c", script, "--tray-panel", "--data-dir", str(self.folder),
                                 "--config", str(self.folder / "config.toml")],
                                cwd=Path(__file__).resolve().parents[1], capture_output=True, text=True, timeout=10)
        self.assertEqual(result.returncode, 0, result.stderr[-1000:])
        self.assertEqual(owner.kernel.WaitForSingleObject(owner.panel_event, 1000), 0)
        self.assertNotEqual(owner.kernel.WaitForSingleObject(owner.event, 0), 0)

    def test_preload_reuses_the_existing_host_without_opening_either_window(self):
        self.assertFalse(tray_panel_host_running(self.folder))
        owner = SingleWindow(self.folder)
        self.addCleanup(owner.close)
        self.assertTrue(tray_panel_host_running(self.folder))
        script = "from packet_inspector.desktop import run; import sys; raise SystemExit(run(sys.argv[1:]))"
        result = subprocess.run([sys.executable, "-c", script, "--tray-preload", "--data-dir", str(self.folder),
                                 "--config", str(self.folder / "config.toml")],
                                cwd=Path(__file__).resolve().parents[1], capture_output=True, text=True, timeout=10)
        self.assertEqual(result.returncode, 0, result.stderr[-1000:])
        self.assertNotEqual(owner.kernel.WaitForSingleObject(owner.panel_event, 0), 0)
        self.assertNotEqual(owner.kernel.WaitForSingleObject(owner.event, 0), 0)

    def test_panel_readiness_is_separate_from_host_existence_and_not_consumed_by_probes(self):
        self.assertFalse(tray_panel_ready(self.folder))
        owner = SingleWindow(self.folder)
        self.addCleanup(owner.close)
        self.assertTrue(tray_panel_host_running(self.folder))
        self.assertFalse(tray_panel_ready(self.folder))
        owner.set_panel_ready(True)
        duplicate = SingleWindow(self.folder)
        self.addCleanup(duplicate.close)
        self.assertTrue(duplicate.existing)
        for _ in range(2):
            self.assertTrue(tray_panel_ready(self.folder))
        self.assertFalse(tray_panel_ready(self.folder / "other"))
        duplicate.close()
        owner.set_panel_ready(False)
        self.assertFalse(tray_panel_ready(self.folder))
        owner.set_panel_ready(True)
        owner.close()
        self.assertFalse(tray_panel_ready(self.folder))

    def test_upgrade_exit_signal_targets_only_the_same_profile(self):
        owner = SingleWindow(self.folder)
        self.addCleanup(owner.close)
        closed = threading.Event()
        watcher = threading.Thread(target=owner.watch, args=(lambda: None, closed.set), daemon=True)
        watcher.start()
        self.assertFalse(request_window_exit(self.folder / "other"))
        self.assertFalse(closed.wait(.1))
        self.assertTrue(request_window_exit(self.folder))
        self.assertTrue(closed.wait(2))
        watcher.join(2)

    def test_live_tray_panel_opens_by_event_without_launching_a_process_or_showing_main(self):
        owner = SingleWindow(self.folder)
        self.addCleanup(owner.close)
        opened, main = threading.Event(), threading.Event()
        watcher = threading.Thread(target=owner.watch, args=(main.set, None, opened.set), daemon=True)
        watcher.start()
        try:
            self.assertFalse(request_tray_panel(self.folder / "other"))
            self.assertTrue(request_tray_panel(self.folder))
            self.assertTrue(opened.wait(2))
            self.assertFalse(main.is_set())
            self.assertEqual(owner.activations, 0)
        finally:
            owner.stop.set()
            watcher.join(2)


if __name__ == "__main__":
    unittest.main()
