"""UI iteration must preserve the independently running forwarding service."""
from __future__ import annotations

import http.client
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from concurrent.futures import ThreadPoolExecutor
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch

from scripts.build_inspector import output_directory
from packet_inspector import VERSION, release_notes
from packet_inspector.developer_diagnostics import network_report
from packet_inspector.desktop_ui import DesktopUI
from packet_inspector.frontend_dev import FIRST_RUN_PENDING
from packet_inspector.linux_images import SETTINGS_BYTES


class RelayHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *_args):
        pass

    def handle_request(self):
        body = self.rfile.read(int(self.headers.get("Content-Length", 0)))
        self.server.requests.append((self.command, self.path, dict(self.headers), body))
        if self.path == "/business-stream":
            self.send_response(200)
            self.send_header("Content-Length", "6")
            self.end_headers()
            self.wfile.write(b"a")
            self.wfile.flush()
            self.server.started.set()
            self.server.release.wait(5)
            self.wfile.write(b"bcdef")
            return
        if body == b"drop-response":
            self.close_connection = True
            return
        status = 200
        if self.path == "/health":
            value = {"app": "codex-packet-inspector", "version": VERSION}
        elif self.path == "/api/status":
            value = {"version": VERSION, "active_requests": 1}
        elif self.path == "/api/session-summaries":
            status, value = self.server.summaries
        elif self.path == "/api/packets/wait?after=41":
            value = {"revision": 42}
        elif self.path == "/api/packets/" + "a" * 32 + "?view=detail":
            value = self.server.test_packet
        elif self.path.startswith("/api/packets?") and hasattr(self.server, "test_packet"):
            value = getattr(self.server, "test_following", [{"created": 103}])
        else:
            value = {"received": body.decode()}
        raw = json.dumps(value).encode()
        self.send_response(404 if self.path == "/api/packets/missing" else status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    do_GET = handle_request
    do_POST = handle_request


class DesktopUITests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.folder = Path(self.temporary.name)
        for name, text in {"index.html": "<html><head></head><body>new UI</body></html>",
                           "app.js": "'use strict';", "i18n.js": "'use strict';", "style.css": "body { color: black; }",
                           "session_ui.js": "'use strict';", "session_ui.css": ".session-meter { display: flex; }",
                           "sharing.js": "'use strict';", "sharing.css": ".sharing-workspace { display: block; }",
                           "tray.html": "<html><head></head><body>tray</body></html>",
                           "tray.js": "'use strict';", "tray.css": "body { background: white; }"}.items():
            (self.folder / name).write_text(text, encoding="utf8")
        self.backend = ThreadingHTTPServer(("127.0.0.1", 0), RelayHandler)
        self.backend.daemon_threads = True
        self.backend.requests = []
        self.backend.started = threading.Event()
        self.backend.release = threading.Event()
        self.backend_thread = threading.Thread(target=self.backend.serve_forever, kwargs={"poll_interval": .05}, daemon=True)
        self.backend_thread.start()
        self.ui = DesktopUI(self.backend.server_port, ui_dir=self.folder).start()

    def tearDown(self):
        self.backend.release.set()
        if self.ui is not None:
            self.ui.close()
        self.backend.shutdown()
        self.backend.server_close()
        self.backend_thread.join(timeout=2)
        self.temporary.cleanup()

    def request(self, path, method="GET", body=None, headers=None):
        connection = http.client.HTTPConnection("127.0.0.1", self.ui.port, timeout=3)
        try:
            connection.request(method, path, body, headers or {})
            response = connection.getresponse()
            return response.status, response.read(), dict(response.getheaders())
        finally:
            connection.close()

    def test_starting_desktop_does_not_load_relay_and_diagnostic_modules(self):
        subprocess.run([sys.executable, "-c", """
import sys
from packet_inspector.desktop_ui import DesktopUI
with DesktopUI(None) as desktop:
    for module in ('linux_images', 'config_link', 'providers', 'token_window', 'network_diagnostics'):
        assert 'packet_inspector.' + module not in sys.modules, module
    assert desktop.token_windows is desktop.token_windows
    assert 'packet_inspector.token_window' in sys.modules
"""], cwd=Path(__file__).resolve().parents[1], check=True, timeout=15)

    def test_installed_notes_are_available_offline_in_the_initial_page_as_inert_json(self):
        template = Path(__file__).resolve().parents[1] / "packet_inspector/ui/index.html"
        (self.folder / "index.html").write_bytes(template.read_bytes())
        notes = [{"version": VERSION, "zh": "版本更新", "en": "Text </script><script>untrusted()</script>"}]
        (self.folder / release_notes.NOTES_FILE).write_text(json.dumps(notes, ensure_ascii=False), encoding="utf8")
        release_notes.recent_releases.cache_clear()
        self.addCleanup(release_notes.recent_releases.cache_clear)
        with patch.object(sys, "frozen", True, create=True), patch.object(release_notes, "__file__", str(self.folder / "release_notes.py")):
            status, page, _headers = self.request("/")
        self.assertEqual(status, 200)
        self.assertEqual(self.backend.requests, [])
        self.assertNotIn(b"<script>untrusted()", page)
        value = page.split(b'<script id="recent-release-notes" type="application/json">', 1)[1].split(b"</script>", 1)[0]
        self.assertEqual(json.loads(value), notes)

    def test_desktop_reports_relay_and_ui_versions(self):
        status, body, headers = self.request("/")
        self.assertEqual(status, 200)
        self.assertIn(b"new UI", body)
        self.assertEqual(headers["Cache-Control"], "no-store")
        self.assertEqual(self.backend.requests, [])
        status, body, _headers = self.request("/api/status")
        data = json.loads(body)
        self.assertEqual((status, data["version"], data["ui_version"]), (200, VERSION, VERSION))
        self.assertEqual(data["active_requests"], 1)

    def test_main_page_is_available_before_the_relay_can_receive_ui_requests(self):
        self.ui.close()
        self.ui = DesktopUI(None, ui_dir=self.folder, exit_data_dir=self.folder).start()
        pending = self.folder / FIRST_RUN_PENDING
        pending.touch()

        status, page, _ = self.request("/")
        self.assertEqual(status, 200)
        self.assertIn(b'data-desktop-startup="service"', page)
        self.assertEqual(self.request("/style.css")[0], 200)
        self.assertEqual(self.request("/api/status")[0], 503)
        self.assertEqual(self.request("/api/first-run", "POST", b"{}")[0], 503)
        self.assertEqual(self.backend.requests, [])
        self.assertTrue(pending.is_file())

        with ThreadPoolExecutor(max_workers=1) as client:
            startup = client.submit(self.request, "/api/desktop-startup")
            self.ui.attach_relay(self.backend.server_port)
            status, result, _ = startup.result(timeout=4)
        self.assertEqual((status, json.loads(result)), (200, {"ready": True}))
        self.assertIn(b'data-desktop-startup="sessions"', self.request("/")[1])
        status, result, _ = self.request("/api/status")
        self.assertEqual(status, 200)
        self.assertTrue(json.loads(result)["ui_first_run_pending"])

    def test_appearance_is_local_and_survives_a_new_desktop_instance(self):
        self.ui.close()
        self.ui = DesktopUI(None, exit_data_dir=self.folder).start()
        self.assertIn(b'content="light" data-saved-theme="light"', self.request("/")[1])

        route = "/api/appearance"
        self.assertEqual(self.request(route, "POST", b'{"theme":"dark"}', {"Origin": "https://example.test"})[0], 403)
        for theme in (None, ["dark"], "<script>"):
            self.assertEqual(self.request(route, "POST", json.dumps({"theme": theme}))[0], 400)
        self.assertEqual(self.request(route, "POST", b'{"theme":"dark"}')[0], 200)
        self.assertEqual(self.backend.requests, [])
        self.assertEqual(json.loads((self.folder / "ui-appearance.json").read_text(encoding="utf8")), {"theme": "dark"})

        self.ui.close()
        self.ui = DesktopUI(self.backend.server_port, exit_data_dir=self.folder).start()
        self.assertEqual(self.ui.theme, "dark")
        for page in ("/", "/tray.html"):
            self.assertIn(b'content="dark" data-saved-theme="dark"', self.request(page)[1])
        self.assertEqual(self.request(route, "POST", b'{"theme":"system"}')[0], 200)
        self.assertIn(b'content="light dark" data-saved-theme="system"', self.request("/")[1])
        self.assertEqual(self.backend.requests, [])

    def test_first_launch_is_claimed_once_and_stays_consumed_after_reopening(self):
        self.ui.close()
        self.ui = DesktopUI(self.backend.server_port, ui_dir=self.folder, exit_data_dir=self.folder).start()
        pending = self.folder / FIRST_RUN_PENDING
        pending.touch()

        status, body, _ = self.request("/api/status")
        self.assertEqual(status, 200)
        self.assertIs(json.loads(body)["ui_first_run_pending"], True)
        self.assertEqual(self.request("/api/first-run", "POST", b"{}", {"Origin": "https://example.invalid"})[0], 403)
        self.assertTrue(pending.is_file())

        self.backend.requests.clear()
        for expected in (True, False):
            status, body, _ = self.request("/api/first-run", "POST", b"{}")
            self.assertEqual((status, json.loads(body)), (200, {"show": expected}))
        self.assertEqual(self.backend.requests, [])
        self.assertFalse(pending.exists())

        self.ui.close()
        self.ui = DesktopUI(self.backend.server_port, ui_dir=self.folder, exit_data_dir=self.folder).start()
        status, body, _ = self.request("/api/status")
        self.assertEqual(status, 200)
        self.assertIs(json.loads(body)["ui_first_run_pending"], False)

    def test_proxy_settings_forward_bypass_rules_and_preserve_the_other_body_limits(self):
        body = json.dumps({"mode": "manual", "address": "http://proxy.invalid:8080",
                           "bypass": "测试" * 2000}, ensure_ascii=False).encode()
        self.assertGreater(len(body), 8192)
        self.assertEqual(self.request("/api/proxy-settings")[0], 200)
        for path in ("/api/proxy-settings", "/api/proxy-test"):
            self.assertEqual(self.request(path, "POST", body)[0], 200)
            self.assertEqual(self.backend.requests[-1][3], body)
        forwarded = len(self.backend.requests)
        self.assertEqual(self.request("/api/context-settings", "POST", body)[0], 400)
        for path in ("/api/proxy-settings", "/api/proxy-test"):
            self.assertEqual(self.request(path, "POST", b"", {"Content-Length": "65537"})[0], 400)
            self.assertEqual(self.request(path, "POST", b"{}", {"Origin": "https://example.com"})[0], 403)
        self.assertEqual(len(self.backend.requests), forwarded)

    def test_sharing_assets_reload_and_control_api_keeps_origin_validation(self):
        self.ui.live_reload = True
        before = json.loads(self.request('/__dev__/state')[1])['build']
        self.assertEqual(self.request('/sharing.js')[0], 200)
        self.assertEqual(self.request('/sharing.css')[0], 200)
        (self.folder / 'sharing.js').write_text('/* changed sharing UI */', encoding='utf8')
        self.assertNotEqual(json.loads(self.request('/__dev__/state')[1])['build'], before)
        origin = {'Origin': f'http://127.0.0.1:{self.ui.port}'}
        self.assertEqual(self.request('/api/sharing', headers=origin)[0], 200)
        body = json.dumps({'action': 'host_stop'}).encode()
        self.assertEqual(self.request('/api/sharing', 'POST', body, origin)[0], 200)
        count = len(self.backend.requests)
        self.assertEqual(self.request('/api/sharing', 'POST', body, {'Origin': 'https://example.invalid'})[0], 403)
        self.assertEqual(len(self.backend.requests), count)
        self.assertEqual(self.request('/api/connections', headers=origin)[0], 200)
        self.assertEqual(self.request('/api/connections', 'POST', b'{}', origin)[0], 200)
        count = len(self.backend.requests)
        self.assertEqual(self.request('/api/connections', 'POST', b'{}', {'Origin': 'https://example.invalid'})[0], 403)
        self.assertEqual(len(self.backend.requests), count)

    def test_token_window_is_read_locally_without_writes(self):
        self.backend.test_packet = {"id": "a" * 32, "thread_id": "thread-test", "created": 100}
        expected = {"state": "available", "used_tokens": 40500, "input_tokens": 40000}
        with patch.object(self.ui.token_windows, "lookup", return_value=expected) as lookup:
            status, body, _headers = self.request("/api/packets/" + "a" * 32 + "/token-window")
        self.assertEqual((status, json.loads(body)), (200, expected))
        lookup.assert_called_once_with(self.backend.test_packet, 103)
        self.assertEqual(len(self.backend.requests), 2)
        self.assertTrue(all(r[0] == "GET" and "/token-window" not in r[1] for r in self.backend.requests))

    def test_token_window_obeys_origin_validation(self):
        status, _body, _headers = self.request("/api/packets/" + "a" * 32 + "/token-window",
                                              headers={"Origin": "https://example.com"})
        self.assertEqual(status, 403)
        self.assertEqual(self.backend.requests, [])

    def test_tool_search_has_no_model_usage_and_does_not_scan_history(self):
        self.backend.test_packet = {"id": "a" * 32, "method": "POST", "path": "/alpha/search", "created": 100}
        with patch.object(self.ui.token_windows, "lookup_ready") as lookup:
            status, body, _ = self.request("/api/packets/" + "a" * 32 + "/token-window")
        self.assertEqual((status, json.loads(body)), (200, {"state": "unavailable"}))
        lookup.assert_not_called()
        self.assertEqual(len(self.backend.requests), 1)

    def test_tool_search_does_not_cut_off_the_preceding_model_usage(self):
        self.backend.test_packet = {"id": "a" * 32, "method": "POST", "path": "/responses", "created": 100}
        self.backend.test_following = [
            {"method": "POST", "path": "/alpha/search", "created": 101},
            {"method": "POST", "path": "/responses", "is_compaction": True, "created": 103},
        ]
        expected = {"state": "available", "input_tokens": 237211}
        with patch.object(self.ui.token_windows, "lookup_ready", return_value=expected) as lookup:
            status, body, _ = self.request("/api/packets/" + "a" * 32 + "/token-window")
        self.assertEqual((status, json.loads(body)), (200, expected))
        lookup.assert_called_once_with(self.backend.test_packet, 103)

    def test_ambiguous_boundary_after_many_auxiliary_requests_is_not_guessed(self):
        self.backend.test_packet = {"id": "a" * 32, "method": "POST", "path": "/responses", "created": 100}
        self.backend.test_following = [{"method": "POST", "path": "/alpha/search", "created": 101+i} for i in range(32)]
        with patch.object(self.ui.token_windows, "lookup_ready") as lookup:
            status, body, _ = self.request("/api/packets/" + "a" * 32 + "/token-window")
        self.assertEqual((status, json.loads(body)), (200, {"state": "unavailable"}))
        lookup.assert_not_called()

    def test_session_summaries_forward_relay_response_without_probing_other_endpoints(self):
        expected = {"state": "available", "sessions": [{"thread_id": "thread-test", "title": "会话名称"}]}
        for response in [(200, expected), (503, {"error": "unavailable"}), (404, {"error": "not_found"})]:
            with self.subTest(status=response[0]):
                self.backend.summaries = response
                self.backend.requests.clear()
                status, body, _headers = self.request("/api/session-summaries")
                self.assertEqual((status, json.loads(body)), response)
                self.assertEqual([(r[0], r[1]) for r in self.backend.requests], [("GET", "/api/session-summaries")])

    def test_ui_request_origin_is_translated_only_after_local_validation(self):
        status, _body, _headers = self.request("/api/settings", "POST", b'{"budget_bytes":1000000}',
                                             {"Origin": self.ui.ui_url.rstrip("/")})
        self.assertEqual(status, 200)
        request = self.backend.requests[-1]
        self.assertEqual(request[2]["Origin"], f"http://127.0.0.1:{self.backend.server_port}")
        self.assertEqual(request[3], b'{"budget_bytes":1000000}')
        self.assertEqual(self.request("/api/settings", "POST", b"{}", {"Origin": "https://outside.invalid"})[0], 403)
        self.assertEqual(self.request("/api/status", headers={"Host": "outside.invalid"})[0], 403)
        self.assertEqual(len(self.backend.requests), 1)

    def test_rejected_request_does_not_wait_for_a_missing_body(self):
        connection = http.client.HTTPConnection("127.0.0.1", self.ui.port, timeout=2)
        self.addCleanup(connection.close)
        connection.putrequest("POST", "/api/settings")
        connection.putheader("Origin", "https://outside.invalid")
        connection.putheader("Content-Length", "4096")
        connection.endheaders()
        response = connection.getresponse()
        self.assertEqual(response.status, 403)
        self.assertEqual(json.loads(response.read()), {"error": "local_origin_required"})
        self.assertEqual(self.backend.requests, [])

    def test_lifecycle_and_business_paths_are_not_proxied(self):
        for path in ["/api/stop", "/api/installation", "/relay/fake/responses", "/business-stream"]:
            self.assertEqual(self.request(path, "POST", b"{}")[0], 404)
        self.assertEqual(self.backend.requests, [])

    def test_absolute_urls_are_rejected(self):
        self.assertEqual(self.request("http://outside.invalid/api/status", headers={"Host": f"127.0.0.1:{self.ui.port}"})[0], 400)
        self.assertEqual(self.backend.requests, [])

    def test_oversize_ui_write_is_rejected_before_forwarding(self):
        headers = {"Content-Length": str(SETTINGS_BYTES + 1)}
        self.assertEqual(self.request("/api/settings", "POST", b"", headers)[0], 400)
        self.assertEqual(self.backend.requests, [])

    def test_directory_open_uses_the_desktop_without_forwarding_or_saving(self):
        directory = self.folder / "日志 & cache"
        directory.mkdir()
        with patch("packet_inspector.desktop_ui.os.startfile", create=True) as opener:
            status, body, _ = self.request("/api/open-directory", "POST",
                                           json.dumps({"path": str(directory)}).encode())
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(body), {"opened": True, "path": str(directory.resolve())})
        opener.assert_called_once_with(str(directory.resolve()), "explore")
        self.assertEqual(self.backend.requests, [])
        self.assertFalse((self.folder / "settings.json").exists())

    def test_directory_open_rejects_files_missing_paths_and_invalid_input(self):
        missing = self.folder / "missing"
        values = [str(self.folder / "app.js"), str(missing), "relative/folder", "", None, 42]
        with patch("packet_inspector.desktop_ui.os.startfile", create=True) as opener:
            for value in values:
                with self.subTest(value=value):
                    status, body, _ = self.request("/api/open-directory", "POST",
                                                   json.dumps({"path": value}).encode())
                    self.assertEqual(status, 400)
                    self.assertIn("error", json.loads(body))
            opener.assert_not_called()
        self.assertFalse(missing.exists())
        self.assertEqual(self.backend.requests, [])

    def test_image_open_uses_the_default_viewer_without_reading_or_forwarding(self):
        image = self.folder / "参考图 & logo.PNG"
        image.touch()
        with patch("packet_inspector.desktop_ui.os.startfile", create=True) as opener:
            status, body, _ = self.request("/api/open-image", "POST",
                                           json.dumps({"path": str(image)}).encode())
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(body), {"opened": True, "path": str(image.resolve())})
        opener.assert_called_once_with(str(image.resolve()), "open")
        self.assertEqual(image.stat().st_size, 0)
        self.assertEqual(self.backend.requests, [])

    def test_image_reveal_selects_the_file_in_explorer_without_forwarding(self):
        image = self.folder / "参考图 & logo, 01.PNG"
        image.touch()
        with patch("packet_inspector.desktop_ui._reveal_in_explorer") as selector:
            status, body, _ = self.request("/api/reveal-image", "POST",
                                           json.dumps({"path": str(image)}).encode())
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(body), {"opened": True, "path": str(image.resolve())})
        selector.assert_called_once_with(image.resolve())
        self.assertEqual(image.stat().st_size, 0)
        self.assertEqual(self.backend.requests, [])

    def test_image_actions_reject_non_images_missing_paths_and_invalid_input(self):
        executable = self.folder / "command.exe"
        executable.touch()
        directory = self.folder / "folder.png"
        directory.mkdir()
        values = [str(executable), str(directory), str(self.folder / "missing.png"),
                  "relative/image.png", "https://example.test/image.png", "", None, 42]
        with patch("packet_inspector.desktop_ui.os.startfile", create=True) as opener, \
                patch("packet_inspector.desktop_ui._reveal_in_explorer") as selector:
            for route in ("/api/open-image", "/api/reveal-image"):
                for value in values:
                    with self.subTest(route=route, value=value):
                        status, body, _ = self.request(route, "POST", json.dumps({"path": value}).encode())
                        self.assertEqual(status, 400)
                        self.assertIn("error", json.loads(body))
            opener.assert_not_called()
            selector.assert_not_called()
        self.assertEqual(self.backend.requests, [])

    def test_path_open_validates_origin_method_and_body_before_opening(self):
        image = self.folder / "image.png"
        image.touch()
        with patch("packet_inspector.desktop_ui.os.startfile", create=True) as opener, \
                patch("packet_inspector.desktop_ui._reveal_in_explorer") as selector:
            for route, path in [("/api/open-directory", self.folder), ("/api/open-image", image),
                                ("/api/reveal-image", image)]:
                body = json.dumps({"path": str(path)}).encode()
                self.assertEqual(self.request(route, "POST", body,
                                              {"Origin": "http://outside.invalid"})[0], 403)
                self.assertEqual(self.request(route)[0], 404)
                for invalid in [b"[]", b"{", b"", b"x" * 8193]:
                    self.assertEqual(self.request(route, "POST", invalid)[0], 400)
            opener.assert_not_called()
            selector.assert_not_called()
        self.assertEqual(self.backend.requests, [])

    def test_path_open_failure_is_reported_without_forwarding(self):
        image = self.folder / "image.png"
        image.touch()
        with patch("packet_inspector.desktop_ui.os.startfile", side_effect=OSError("unavailable"), create=True), \
                patch("packet_inspector.desktop_ui._reveal_in_explorer", side_effect=OSError("unavailable")):
            for route, path, error in [("/api/open-directory", self.folder, "无法打开目录，请检查路径和权限。"),
                                       ("/api/open-image", image, "无法打开图片，请检查路径和默认图片查看器。"),
                                       ("/api/reveal-image", image, "无法在文件夹中显示图片，请检查路径和权限。")]:
                status, body, _ = self.request(route, "POST", json.dumps({"path": str(path)}).encode())
                self.assertEqual(status, 503)
                self.assertEqual(json.loads(body), {"error": error})
        self.assertEqual(self.backend.requests, [])

    def test_directory_open_capability_comes_from_the_desktop(self):
        with patch("packet_inspector.desktop_ui.os.startfile", create=True):
            status, body, _ = self.request("/api/status")
        self.assertEqual(status, 200)
        self.assertTrue(json.loads(body)["open_directory_supported"])
        self.assertTrue(json.loads(body)["open_image_supported"])
        self.assertEqual(json.loads(body)["reveal_image_supported"], os.name == "nt")
        self.assertEqual(json.loads(body)["version"], VERSION)
        with patch("packet_inspector.desktop_ui.os.startfile", None, create=True):
            self.assertFalse(json.loads(self.request("/api/status")[1])["open_directory_supported"])
            self.assertFalse(json.loads(self.request("/api/status")[1])["open_image_supported"])
            self.assertEqual(json.loads(self.request("/api/status")[1])["reveal_image_supported"], os.name == "nt")
            status, _, _ = self.request("/api/open-directory", "POST",
                                        json.dumps({"path": str(self.folder)}).encode())
        self.assertEqual(status, 400)

    def test_packet_wait_preserves_revision_on_the_desktop_route(self):
        code, body, _ = self.request("/api/packets/wait?after=41")
        self.assertEqual((code, json.loads(body)), (200, {"revision": 42}))

    def test_backend_error_status_is_preserved(self):
        self.assertEqual(self.request("/api/packets/missing")[0], 404)

    def enable_diagnostics(self):
        self.ui.close()
        storage = self.folder / "custom"
        (self.folder / "settings.json").write_text(json.dumps({"storage_dir": str(storage)}), encoding="utf8")
        self.ui = DesktopUI(self.backend.server_port, ui_dir=self.folder, exit_data_dir=self.folder).start()
        journal = self.ui.network_diagnostics
        self.assertEqual(journal.path, storage.resolve() / "logs" / "network-diagnostics.sqlite")
        return journal

    def test_only_local_forwarding_failures_log_the_trend_route(self):
        journal = self.enable_diagnostics()
        self.assertEqual(self.request("/api/packets?view=trend")[0], 200)
        self.assertEqual(self.request("/api/packets/missing")[0], 404)
        self.assertEqual(self.request("/api/status", headers={"Host": "outside.invalid"})[0], 403)
        self.assertFalse(journal.path.exists())

        def disconnect(handler):
            handler.close_connection = True

        with patch.object(RelayHandler, "do_GET", disconnect):
            code, body, _ = self.request("/api/packets?view=trend&after=private-id&q=private-search")
        self.assertEqual((code, json.loads(body)), (502, {"error": "forwarding_service_unavailable"}))
        record, = network_report(journal)["records"]
        self.assertEqual((record["kind"], record["error_code"]), ("desktop_forwarding_error", json.loads(body)["error"]))
        self.assertEqual((record["method"], record["path"], record["view"], record["page"]),
                         ("GET", "/api/packets", "trend", "next"))
        self.assertEqual((record["phase"], record["relay_port"], record["timeout_seconds"]),
                         ("response_headers", self.backend.server_port, 30))
        self.assertGreaterEqual(record["timings_ms"]["total"], 0)
        self.assertEqual(record["exception"][0]["type"], "RemoteDisconnected")
        self.assertTrue(record["exception"][0]["message"])
        self.assertNotIn("private-", json.dumps(record))

    def test_forwarding_diagnostics_do_not_echo_bad_responses_or_packet_paths(self):
        journal = self.enable_diagnostics()

        def malformed(handler):
            handler.close_connection = True
            if handler.path == "/api/status":
                handler.wfile.write(b"HTTP/1.1 200 OK\r\nConnection: close\r\n\r\nprivate-body")
            else:
                handler.wfile.write(b"private-status-line\r\n")

        packet_id = "d" * 32
        with patch.object(RelayHandler, "do_GET", malformed):
            self.assertEqual(self.request(f"/api/packets/{packet_id}/image-preview?path=private-file")[0], 502)
            self.assertEqual(self.request("/api/status")[0], 502)
        records = {record["path"]: record for record in network_report(journal)["records"]}
        preview = records["/api/packets/{id}/image-preview"]
        self.assertEqual((preview["timeout_seconds"], preview["exception"][0]["type"]), (35, "BadStatusLine"))
        status = records["/api/status"]
        self.assertEqual((status["phase"], status["exception"][0]["type"]), ("decode_status", "JSONDecodeError"))
        self.assertNotIn("private-", json.dumps(records))
        self.assertNotIn(packet_id, json.dumps(records))

    def test_forwarding_diagnostics_preserve_local_connection_error(self):
        journal = self.enable_diagnostics()
        connect = http.client.HTTPConnection.connect

        def refuse_relay(connection):
            if connection.port == self.backend.server_port:
                raise ConnectionRefusedError(10061, "connection refused")
            return connect(connection)

        with patch.object(http.client.HTTPConnection, "connect", refuse_relay):
            self.assertEqual(self.request("/api/packets?view=trend")[0], 502)
        record, = network_report(journal)["records"]
        self.assertEqual((record["phase"], record["page"]), ("connect_and_send", "first"))
        error = record["exception"][0]
        self.assertEqual((error["type"], error["errno"], error["message"]),
                         ("ConnectionRefusedError", 10061, "[Errno 10061] connection refused"))

    def test_forwarding_diagnostics_measure_a_response_header_timeout(self):
        journal = self.enable_diagnostics()
        getresponse = http.client.HTTPConnection.getresponse

        def stall(handler):
            handler.server.release.wait(2)
            handler.close_connection = True

        def short_read_timeout(connection):
            if connection.port == self.backend.server_port:
                connection.sock.settimeout(.05)
            return getresponse(connection)

        with patch.object(RelayHandler, "do_GET", stall), \
                patch.object(http.client.HTTPConnection, "getresponse", short_read_timeout):
            self.assertEqual(self.request("/api/packets?q=private-search")[0], 502)
        record, = network_report(journal)["records"]
        self.assertNotIn("view", record)
        self.assertNotIn("private-search", json.dumps(record))
        self.assertEqual((record["phase"], record["exception"][0]["type"]), ("response_headers", "TimeoutError"))
        self.assertGreaterEqual(record["timings_ms"]["total"], 40)

    def test_failed_post_is_not_retried(self):
        journal = self.enable_diagnostics()
        self.assertEqual(self.request("/api/settings", "POST", b"drop-response")[0], 502)
        self.assertEqual(len(self.backend.requests), 1)
        record, = network_report(journal)["records"]
        self.assertEqual((record["method"], record["path"]), ("POST", "/api/settings"))
        self.assertNotIn("drop-response", json.dumps(record))

    def test_diagnostic_write_failure_does_not_change_failed_post(self):
        journal = self.enable_diagnostics()
        with patch.object(journal, "_save", side_effect=OSError("log unavailable")):
            code, body, _ = self.request("/api/settings", "POST", b"drop-response")
        self.assertEqual((code, json.loads(body)), (502, {"error": "forwarding_service_unavailable"}))
        self.assertEqual(len(self.backend.requests), 1)
        self.assertEqual(journal.errors, 1)

    def test_file_changes_are_visible_and_change_live_reload_fingerprint(self):
        self.ui.live_reload = True
        before = json.loads(self.request("/__dev__/state")[1])["build"]
        page = self.request("/")[1]
        self.assertIn(b'/__dev__/reload.js', page)
        self.assertIn(before.encode(), self.request("/__dev__/reload.js")[1])
        (self.folder / "style.css").write_text("body { color: blue; }", encoding="utf8")
        after = json.loads(self.request("/__dev__/state")[1])["build"]
        self.assertNotEqual(before, after)
        self.assertIn(b"blue", self.request("/style.css")[1])
        self.assertEqual(self.backend.requests, [])

    def test_dev_endpoints_are_absent_from_regular_desktop_ui(self):
        self.assertEqual(self.request("/__dev__/state")[0], 404)
        self.assertNotIn(b'/__dev__/reload.js', self.request("/")[1])

    def test_closing_ui_does_not_interrupt_an_inflight_business_request(self):
        connection = http.client.HTTPConnection("127.0.0.1", self.backend.server_port, timeout=4)
        try:
            connection.request("GET", "/business-stream")
            response = connection.getresponse()
            self.assertEqual(response.read(1), b"a")
            self.assertTrue(self.backend.started.wait(2))
            self.ui.close()
            self.ui = None
            self.backend.release.set()
            self.assertEqual(response.read(), b"bcdef")
            self.assertTrue(self.backend_thread.is_alive())
        finally:
            connection.close()


class DevelopmentSafetyTests(unittest.TestCase):
    def test_default_builds_use_distinct_version_directories(self):
        first, second = output_directory(), output_directory()
        self.assertNotEqual(first, second)
        self.assertTrue(first.name.startswith(VERSION + "-"))
        self.assertFalse(first.exists())

    def test_existing_release_cannot_be_overwritten(self):
        with tempfile.TemporaryDirectory() as directory:
            executable = Path(directory) / "CodexPacketInspector.exe"
            executable.write_bytes(b"in-use-release")
            with self.assertRaises(ValueError):
                output_directory(directory)
            self.assertEqual(executable.read_bytes(), b"in-use-release")

    @unittest.skipUnless(os.name == "nt", "Windows installation helper")
    def test_upgrade_helper_rejects_unknown_exe_without_mutating_running_services_or_tasks(self):
        helper = Path(__file__).resolve().parents[1] / "scripts" / "windows" / "update_inspector_service.ps1"
        wrapper = r'''
param($Helper, $Executable, $Case)
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$global:inspectorTestMutated = $false
$global:inspectorTestCase = $Case
$global:inspectorTestInstalled = Join-Path $env:USERPROFILE '.codex-packet-inspector\bin\CodexPacketInspector.exe'
function Get-ScheduledTask {
    param($TaskName, $ErrorAction)
    if ($global:inspectorTestCase -eq 'task') { [pscustomobject]@{State='Running'; Actions=@([pscustomobject]@{Execute=$global:inspectorTestInstalled})} }
}
function Get-NetTCPConnection {
    param($LocalPort, $State, $ErrorAction)
    if ($global:inspectorTestCase -eq 'listener') { [pscustomobject]@{LocalPort=47844; OwningProcess=12345} }
}
function Get-CimInstance {
    param($ClassName, $Filter, $ErrorAction)
    if ($global:inspectorTestCase -eq 'process') { [pscustomobject]@{ExecutablePath=$global:inspectorTestInstalled} }
}
function Stop-ScheduledTask { $global:inspectorTestMutated=$true; throw 'mutation attempted' }
function Stop-Process { $global:inspectorTestMutated=$true; throw 'mutation attempted' }
function New-Item { $global:inspectorTestMutated=$true; throw 'mutation attempted' }
function Copy-Item { $global:inspectorTestMutated=$true; throw 'mutation attempted' }
function Register-ScheduledTask { $global:inspectorTestMutated=$true; throw 'mutation attempted' }
function Start-ScheduledTask { $global:inspectorTestMutated=$true; throw 'mutation attempted' }
try { & $Helper -SourceExecutable $Executable; throw 'installer unexpectedly continued' }
catch { [pscustomobject]@{mutated=$global:inspectorTestMutated; reason=$_.Exception.Message} | ConvertTo-Json -Compress }
'''
        with tempfile.TemporaryDirectory() as directory:
            folder = Path(directory)
            script = folder / "guard-check.ps1"
            script.write_text(wrapper, encoding="utf8")
            source = folder / "test.exe"
            source.write_bytes(b"synthetic")
            for case in ("listener", "task", "process"):
                with self.subTest(case=case):
                    result = subprocess.run(["powershell.exe", "-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
                                             "-File", str(script), str(helper), str(source), case],
                                            capture_output=True, encoding="utf8", timeout=15,
                                            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
                    self.assertEqual(result.returncode, 0, result.stderr)
                    data = json.loads(result.stdout)
                    self.assertFalse(data["mutated"])
                    self.assertIn("Use CodexPacketInspector.exe", data["reason"])


class DesktopProcessLifetimeTests(unittest.TestCase):
    def test_independent_launch_resets_inherited_onefile_environment(self):
        from packet_inspector import desktop

        inherited = {"PYINSTALLER_RESET_ENVIRONMENT": "0",
                     "_PYI_APPLICATION_HOME_DIR": "removed-parent-extraction",
                     "INSPECTOR_LIFETIME_TEST": "preserve-me"}
        for frozen in (False, True):
            with self.subTest(frozen=frozen), patch.dict(os.environ, inherited), \
                    patch.object(desktop.sys, "frozen", frozen, create=True), \
                    patch.object(desktop.subprocess, "Popen") as popen:
                child = desktop.start_process(["--background", "--tray", "--port", "12345"])
                self.assertIs(child, popen.return_value)
                command = popen.call_args.args[0]
                prefix = [desktop.sys.executable] + ([] if frozen else ["-m", "packet_inspector"])
                self.assertEqual(command, prefix + ["--background", "--tray", "--port", "12345"])
                child_environment = popen.call_args.kwargs["env"]
                self.assertEqual(child_environment["PYINSTALLER_RESET_ENVIRONMENT"], "1")
                self.assertEqual(child_environment["INSPECTOR_LIFETIME_TEST"], "preserve-me")
                self.assertEqual(os.environ["PYINSTALLER_RESET_ENVIRONMENT"], "0")
                self.assertIsNot(child_environment, os.environ)


if __name__ == "__main__":
    unittest.main()
