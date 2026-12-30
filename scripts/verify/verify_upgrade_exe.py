"""Upgrade disposable packaged services while an HTTP response stays open."""
from __future__ import annotations

import argparse
import http.client
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import threading
import time

from packet_inspector.router import control_worker, local_json, process_alive, worker_info
from packet_inspector.upgrade import CONTINUITY_UNSUPPORTED, Upgrade, digest, free_port
from packet_inspector.window_lifecycle import request_window_exit, tray_panel_host_running, tray_panel_ready

ROOT = Path(__file__).resolve().parents[2]


def wait_for(function, seconds=45):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        try:
            result = function()
            if result:
                return result
        except (OSError, ValueError, KeyError, http.client.HTTPException):
            pass
        time.sleep(.1)
    raise RuntimeError("Packaged upgrade verification timed out")


def stop_test_router(port, token):
    # Closing WebView2 can leave a 12-second revision poll in the router.
    # Keep the normal idle check and retry only its requests-in-flight response.
    deadline = time.monotonic() + 20
    while True:
        try:
            return local_json(port, "/__router__/stop", {}, token)
        except ValueError as exc:
            if str(exc) != "control HTTP 409" or time.monotonic() >= deadline:
                raise
            time.sleep(.25)


def close_test_desktop(data):
    if os.name != "nt":
        return
    if not data.resolve().is_relative_to((ROOT / ".local").resolve()):
        raise ValueError("Only disposable verification desktops may be closed")
    request_window_exit(data)
    wait_for(lambda: not tray_panel_host_running(data), seconds=30)


def verify_presentation(data, status):
    if os.name != "nt":
        return
    assert status["desktop_refresh_supported"] and status["desktop_tray"]
    assert not status["desktop_integration_error"]
    worker = worker_info(data, status["worker_id"])
    assert worker["desktop_tray"] and worker["presentation_committed"]
    import ctypes
    from ctypes import wintypes
    user = ctypes.WinDLL("user32", use_last_error=True)
    user.FindWindowW.argtypes = [wintypes.LPCWSTR, wintypes.LPCWSTR]
    user.FindWindowW.restype = wintypes.HWND
    runtime = json.loads((data / "router-workers" / (worker["id"] + ".runtime.json")).read_text(encoding="utf8"))
    entry = json.loads((data / "runtime.json").read_text(encoding="utf8"))
    tray = user.FindWindowW("CodexPacketInspectorTray-" + str(runtime["pid"]), None)
    assert tray
    wait_for(lambda: not user.FindWindowW("CodexPacketInspectorTray-" + str(entry["pid"]), None), seconds=5)
    # Quiet installs keep only the notification icon alive. Exercise the
    # worker's right-click callback to start the panel on demand. Do not
    # disturb the main window restored by an in-place desktop upgrade.
    if not tray_panel_host_running(data):
        if not data.resolve().is_relative_to((ROOT / ".local").resolve()):
            raise ValueError("Only disposable verification trays may be opened")
        user.PostMessageW.argtypes = [wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM]
        user.PostMessageW.restype = wintypes.BOOL
        if not user.PostMessageW(tray, 0x8001, 1, 0x205):  # NativeTray callback, WM_RBUTTONUP
            raise ctypes.WinError(ctypes.get_last_error())
        wait_for(lambda: tray_panel_ready(data), seconds=40)
    wait_for(lambda: tray_panel_host_running(data), seconds=30)


def verify_fresh_install(release, directory):
    data, config = directory / "fresh-data", directory / "fresh-config.toml"
    config.write_text('model="test-only"\n', encoding="utf8")
    port = free_port()
    process = subprocess.Popen([str(release / "CodexPacketInspector.exe"), "--upgrade", "--quiet",
                                "--port", str(port), "--data-dir", str(data), "--config", str(config)],
                               creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    try:
        assert process.wait(timeout=100) == 0
        result = json.loads((data / "upgrade-result.json").read_text(encoding="utf8"))
        assert result["state"] == "complete" and result["entry_migrated"]
        assert local_json(port, "/health")["router_protocol"] == 1
        status = local_json(port, "/api/status")
        assert status["zstd_enabled"] is True and status["zstd_level"] == 16
        assert status["image_lossy_compression_enabled"] is True
        assert status["image_direct_limit_bytes"] == 50_000
        assert "image_zstd_level" not in status and "auto_image_zstd_level_enabled" not in status
        context = local_json(port, "/api/context-settings")
        assert context["context_tokens"] is None and context["compact_tokens"] is None
        verify_presentation(data, status)
        canonical = data / "bin" / "CodexPacketInspector.exe"
        assert digest(canonical) == digest(release / "CodexPacketInspector.exe")
        print(json.dumps({"phase": "fresh_install_with_shared_application", "result": "ok"}), flush=True)
    finally:
        close_test_desktop(data)
        state_path = data / "router-state.json"
        if state_path.exists():
            state = json.loads(state_path.read_text(encoding="utf8"))
            runtime = json.loads((data / "runtime.json").read_text(encoding="utf8"))
            stop_test_router(port, state["token"])
            wait_for(lambda: not process_alive(runtime["pid"]), seconds=12)
        for descriptor in (data / "router-workers").glob("*.json"):
            if descriptor.name.endswith(".runtime.json"):
                continue
            runtime_path = descriptor.with_suffix(".runtime.json")
            try:
                control_worker(data, descriptor.stem, "stop")
                runtime = json.loads(runtime_path.read_text(encoding="utf8"))
                wait_for(lambda: not process_alive(runtime["pid"]), seconds=12)
            except (OSError, ValueError, http.client.HTTPException):
                pass


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--release-dir", type=Path, required=True)
    parser.add_argument("--desktop", action="store_true", help="also verify an open Windows desktop window")
    options = parser.parse_args()
    release = options.release_dir.resolve()
    assert {path.name for path in release.glob("*.exe")} == {
        "CodexPacketInspector.exe", "CodexPacketInspector-Dev.exe"}
    local = ROOT / ".local"
    local.mkdir(exist_ok=True)
    temporary = tempfile.TemporaryDirectory(prefix="upgrade-exe-smoke-", dir=local)
    directory = Path(temporary.name).resolve()
    data, config = directory / "data", directory / "config.toml"
    config.write_text('model="test-only"\n', encoding="utf8")
    canonical = data / "bin" / "CodexPacketInspector.exe"
    canonical.parent.mkdir(parents=True)
    shutil.copy2(release / canonical.name, canonical)
    port = free_port()
    started, finish = threading.Event(), threading.Event()
    requests = []

    class Upstream(BaseHTTPRequestHandler):
        def log_message(self, *_args):
            pass

        def do_POST(self):
            raw = self.rfile.read(int(self.headers.get("Content-Length", "0")))
            requests.append((self.path, raw, self.headers.get("Authorization")))
            holding = self.headers.get("X-Test-Hold") == "1"
            result = b"first-and-last" if holding else b"complete"
            self.send_response(200)
            self.send_header("Content-Length", str(len(result)))
            self.end_headers()
            self.wfile.write(result[:1])
            self.wfile.flush()
            if holding:
                started.set()
                finish.wait(100)
            self.wfile.write(result[1:])

    upstream = ThreadingHTTPServer(("127.0.0.1", 0), Upstream)
    threading.Thread(target=upstream.serve_forever, daemon=True).start()
    legacy = subprocess.Popen([str(canonical), "--background", "--port", str(port),
                               "--data-dir", str(data), "--config", str(config), "--upstream",
                               f"http://127.0.0.1:{upstream.server_port}"],
                              creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    updater = None
    held = None
    desktop_process = None
    desktop_pid = None
    observer = Upgrade(directory / "unused", data, config, port)

    def api(path, value=None):
        return local_json(port, path, value, timeout=5)

    def upgrade(expected_error=None):
        nonlocal updater
        updater = subprocess.Popen([str(release / "CodexPacketInspector.exe"), "--upgrade", "--quiet",
                                    "--port", str(port), "--data-dir", str(data), "--config", str(config)],
                                   creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        code = updater.wait(timeout=100)
        result = json.loads((data / "upgrade-result.json").read_text(encoding="utf8"))
        if expected_error is not None:
            assert code != 0 and result["state"] == "failed"
            assert result.get("error") == expected_error
            return result
        if code or result["state"] != "complete":
            raise RuntimeError("Packaged upgrade failed: " + result.get("error", str(code)))
        return result

    try:
        verify_fresh_install(release, directory)
        wait_for(lambda: api("/api/status"))
        if api("/api/status").get("connection_policy"):
            api("/api/link", {"action": "restore"})
        else:
            api("/api/settings", {"request_compression": "off"})
        original_config = config.read_bytes()
        settings = json.loads((data / "settings.json").read_text(encoding="utf8"))
        path = "/relay/" + settings["relay_token"] + "/responses?fixture=upgrade"
        body = b'{"model":"fixture","input":[]}'
        seed = http.client.HTTPConnection("127.0.0.1", port, timeout=10)
        seed.request("POST", path, body, {"Authorization": "Bearer test-upgrade"})
        seed_response = seed.getresponse()
        assert seed_response.status == 200 and seed_response.read() == b"complete"
        seed.close()
        historic = wait_for(lambda: next((p for p in api("/api/packets?limit=5") if p["state"] == "complete"), None))
        historic_view = api("/api/packets/" + historic["id"] + "/export")["view"]
        database = Path(api("/api/status")["active_cache_dir"]) / "packets.sqlite"
        database_identity = (database.stat().st_dev, database.stat().st_ino)
        # A direct legacy relay cannot transfer its listening port without an
        # outage. Verify refusal preserves it, then explicitly stop this idle,
        # disposable fixture before testing installation of the stable entry.
        print(json.dumps({"phase": "legacy_rejection_preserves_service"}), flush=True)
        upgrade(expected_error=CONTINUITY_UNSUPPORTED)
        assert legacy.poll() is None
        assert api("/health").get("router_protocol") is None
        assert config.read_bytes() == original_config
        assert (database.stat().st_dev, database.stat().st_ino) == database_identity
        assert api("/api/packets/" + historic["id"] + "/export")["view"] == historic_view
        assert not (data / "router-state.json").exists()
        api("/api/upgrade/stop", {})
        legacy.wait(timeout=15)
        print(json.dumps({"phase": "explicitly_stopped_legacy_to_stable_entry"}), flush=True)
        migrated = upgrade()
        assert migrated["entry_migrated"] is True
        assert digest(canonical) == digest(release / "CodexPacketInspector.exe")
        assert api("/health")["router_protocol"] == 1
        first = api("/api/status")
        verify_presentation(data, first)
        assert first["storage"]["count"] == 1
        assert Path(first["data_dir"]).resolve() == data
        assert api("/api/packets/" + historic["id"] + "/export")["view"] == historic_view
        root_pid = json.loads((data / "runtime.json").read_text(encoding="utf8"))["pid"]
        first_worker = first["worker_id"]
        if options.desktop:
            # The tray check opened a host for this data directory.
            # Release its single-window mutex before starting the checking window.
            close_test_desktop(data)
            report = data / "desktop-upgrade-check.json"
            report.with_suffix(".hold").write_text("hold", encoding="ascii")
            desktop_process = subprocess.Popen([worker_info(data, first_worker)["executable"],
                                               "--port", str(port), "--data-dir", str(data), "--config", str(config),
                                               "--desktop-check", str(report)],
                                              creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
            ready = wait_for(lambda: json.loads(report.read_text(encoding="utf8")), seconds=40)
            assert ready["passed"], ready
            desktop_pid = ready["pid"]
        settings = json.loads((data / "settings.json").read_text(encoding="utf8"))
        path = "/relay/" + settings["relay_token"] + "/responses?fixture=upgrade"
        body = b'{"model":"fixture","input":[]}'
        held = http.client.HTTPConnection("127.0.0.1", port, timeout=100)
        held.request("POST", path, body, {"X-Test-Hold": "1", "Authorization": "Bearer test-upgrade"})
        response = held.getresponse()
        assert response.status == 200 and response.read(1) == b"f"
        assert started.is_set()
        original_packet = api("/api/packets?limit=1")[0]
        assert original_packet["state"] == "streaming"
        print(json.dumps({"phase": "upgrade_during_open_response"}), flush=True)
        updated = upgrade()
        current = api("/api/status")
        verify_presentation(data, current)
        assert updated["entry_migrated"] is False
        assert updated["worker_id"] != first_worker
        assert current["worker_id"] == updated["worker_id"]
        if desktop_process:
            desktop_process.wait(timeout=12)
            assert not process_alive(desktop_pid)
            reopened = wait_for(observer._application_windows, seconds=25)
            assert all(window["pid"] != desktop_pid for window in reopened)
            # Allow WebView initialization, then gracefully close only this test profile.
            time.sleep(3)
            observer._close_windows(reopened)
        assert json.loads((data / "runtime.json").read_text(encoding="utf8"))["pid"] == root_pid
        assert process_alive(root_pid) and current["relay_active_requests"] == 1
        assert api("/api/packets?limit=1")[0]["state"] == "streaming"
        client = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
        client.request("POST", path, body, {"Authorization": "Bearer test-upgrade"})
        fresh = client.getresponse()
        assert fresh.status == 200 and fresh.read() == b"complete"
        client.close()
        finish.set()
        assert response.read() == b"irst-and-last"
        held.close()
        held = None
        wait_for(lambda: api("/api/status")["relay_active_requests"] == 0)
        assert len(requests) == 3
        assert all(item == ("/responses?fixture=upgrade", body, "Bearer test-upgrade") for item in requests)
        assert config.read_bytes() == original_config
        print(json.dumps({"phase": "waiting_for_old_worker_retirement"}), flush=True)
        state = json.loads((data / "router-state.json").read_text(encoding="utf8"))
        wait_for(lambda: not local_json(port, "/__router__/status", token=state["token"])["draining"], seconds=50)
        packets = api("/api/packets?limit=5")
        assert {p["id"] for p in packets} >= {historic["id"], original_packet["id"]}
        assert api("/api/status")["storage"]["count"] == 3
        assert (database.stat().st_dev, database.stat().st_ino) == database_identity
        assert api("/api/packets/" + historic["id"] + "/export")["view"] == historic_view
        assert all(packet["state"] == "complete" for packet in packets)
        print(json.dumps({"phase": "cold_start_restores_stable_entry"}), flush=True)
        state = json.loads((data / "router-state.json").read_text(encoding="utf8"))
        stop_test_router(port, state["token"])
        wait_for(lambda: not process_alive(root_pid), seconds=12)
        worker_runtime = json.loads((data / "router-workers" / (state["active"] + ".runtime.json")).read_text(encoding="utf8"))
        control_worker(data, state["active"], "stop")
        wait_for(lambda: not process_alive(worker_runtime["pid"]), seconds=12)
        launcher = subprocess.Popen([str(canonical), *([] if options.desktop else ["--background"]),
                                     "--port", str(port), "--data-dir", str(data), "--config", str(config)],
                                    creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        wait_for(lambda: api("/health").get("router_protocol") == 1)
        assert api("/api/status")["router_supported"]
        assert config.read_bytes() == original_config
        if options.desktop:
            reopened = wait_for(observer._application_windows, seconds=30)
            time.sleep(3)
            observer._close_windows(reopened)
            launcher.wait(timeout=10)
        print(json.dumps({"packaged_upgrade": "ok", "version": current["version"],
                          "entry_pid_preserved": True, "port_preserved": True,
                          "open_response_preserved": True, "new_requests_use_new_worker": True,
                          "legacy_rejection_preserves_service": True,
                          "old_worker_retired": True, "inference_requests": len(requests),
                           "shared_application_entry": True, "fresh_install_verified": True,
                          "same_database_file": True, "historic_records_and_statistics_preserved": True,
                          "running_desktop_reopened": bool(options.desktop),
                           "cold_start_uses_router": True,
                          "provider_config_unchanged_during_upgrade": True, "production_untouched": True}), flush=True)
    finally:
        finish.set()
        if options.desktop:
            marker = data / "desktop-upgrade-check.hold"
            marker.unlink(missing_ok=True)
            observer._close_windows(observer._application_windows())
        close_test_desktop(data)
        if held:
            held.close()
        if updater and updater.poll() is None:
            updater.wait(timeout=100)
        state_file = data / "router-state.json"
        if state_file.exists():
            state = json.loads(state_file.read_text(encoding="utf8"))
            try:
                stop_test_router(port, state["token"])
                runtime = json.loads((data / "runtime.json").read_text(encoding="utf8"))
                wait_for(lambda: not process_alive(runtime["pid"]), seconds=10)
            except (OSError, ValueError, RuntimeError):
                pass
        for descriptor in (data / "router-workers").glob("*.json"):
            if descriptor.name.endswith(".runtime.json"):
                continue
            try:
                control_worker(data, descriptor.stem, "stop")
            except (OSError, ValueError, http.client.HTTPException):
                pass
        try:
            api("/api/upgrade/stop", {})
        except (OSError, ValueError, http.client.HTTPException):
            pass
        legacy.wait(timeout=10)
        upstream.shutdown()
        upstream.server_close()
        # PyInstaller child processes may need a moment to release their files.
        for attempt in range(100):
            try:
                temporary.cleanup()
                break
            except PermissionError:
                if attempt == 99:
                    raise
                time.sleep(.1)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
