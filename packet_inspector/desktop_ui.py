"""Serve this build's UI while leaving the existing forwarding service alone."""
from __future__ import annotations

import hashlib
import http.client
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import re
import sqlite3
import threading
from urllib.parse import parse_qs, urlencode, urlsplit

from . import VERSION
from .app_icon import APP_ICON
from .build_info import build_info
from .token_window import TokenWindows, is_token_request
from .response_usage import packet_usage
from .session_summary import SessionSummaries
from .entry_port import port_status, save_port
from .restart_notice import RestartNotices
from .updates import Updates
from .http_io import discard_small_body
from .exit_flow import ExitError, ExitRequests, perform_exit
from .frontend_dev import FIRST_RUN_PENDING
from .service_restart import RestartRequests, perform_restart
from .storage_paths import resolve_directory
from .request_context import local_image_path
from .proxy_settings import MAX_PROXY_SETTINGS_BYTES
from .linux_images import SETTINGS_BYTES
from .router import atomic_json

UI_DIR = Path(__file__).with_name("ui")
THEME_SCHEMES = {"light": "light", "dark": "dark", "system": "light dark"}
UI_FILES = {"/": ("index.html", "text/html; charset=utf-8"),
            "/app-icon.ico": (APP_ICON, "image/x-icon"),
            "/i18n.js": ("i18n.js", "text/javascript; charset=utf-8"),
            "/app.js": ("app.js", "text/javascript; charset=utf-8"),
            "/style.css": ("style.css", "text/css; charset=utf-8"),
            "/sharing.js": ("sharing.js", "text/javascript; charset=utf-8"),
            "/sharing.css": ("sharing.css", "text/css; charset=utf-8"),
            "/tray.html": ("tray.html", "text/html; charset=utf-8"),
            "/tray.js": ("tray.js", "text/javascript; charset=utf-8"),
            "/tray.css": ("tray.css", "text/css; charset=utf-8")}
POST_PATHS = {"/api/settings", "/api/proxy-settings", "/api/proxy-test", "/api/context-settings", "/api/link", "/api/sharing", "/api/restart-notice", "/api/connection/resume", "/api/connections"}
GET_PATHS = {"/api/status", "/api/proxy-settings", "/api/tray-status", "/api/context-settings", "/api/packet-filters", "/api/packets", "/api/sharing", "/api/restart-notice", "/api/connections", "/api/session-labels/wait"}


def open_directory(value):
    if not isinstance(value, str) or not value.strip():
        raise ValueError("请选择需要打开的目录。")
    directory = resolve_directory(Path.home(), value)
    if not directory.is_dir():
        raise ValueError("目录不存在。")
    opener = getattr(os, "startfile", None)
    if not callable(opener):
        raise ValueError("当前系统不支持打开目录。")
    opener(str(directory), "explore")
    return str(directory)


def _image_file(value):
    value = local_image_path(value)
    if value is None or not Path(value).is_absolute():
        raise ValueError("请选择有效的本地图片路径。")
    image = Path(value).resolve()
    if local_image_path(str(image)) is None:
        raise ValueError("请选择有效的本地图片路径。")
    if not image.is_file():
        raise ValueError("图片不存在。")
    return image


def open_image(value):
    image = _image_file(value)
    opener = getattr(os, "startfile", None)
    if not callable(opener):
        raise ValueError("当前系统不支持查看图片。")
    opener(str(image), "open")
    return str(image)


def _reveal_in_explorer(image):
    if os.name != "nt":
        raise ValueError("当前系统不支持在文件夹中显示图片。")
    import time
    import pythoncom
    import pywintypes
    from win32com.client import Dispatch
    from win32com.shell import shell

    pythoncom.CoInitialize()
    try:
        item = shell.SHParseDisplayName(str(image), 0, None)[0]
        shell.SHOpenFolderAndSelectItems(item, [], 0)
        explorer = Dispatch("Shell.Application")
        deadline = time.monotonic() + 8
        while time.monotonic() < deadline:
            for window in explorer.Windows():
                try:
                    view = window.Document
                    if Path(view.Folder.Self.Path) != image.parent:
                        continue
                    file = view.Folder.ParseName(image.name)
                    if file is None:
                        continue
                    # Reapply after the new folder view loads; initial navigation can clear selection.
                    view.SelectItem(file, 1 | 4 | 8 | 16)  # select, deselect others, ensure visible, focus
                    selected = view.SelectedItems()
                    if any(Path(selected.Item(i).Path).resolve() == image for i in range(selected.Count)):
                        return
                except pywintypes.com_error:
                    continue
            pythoncom.PumpWaitingMessages()
            time.sleep(.05)
        raise OSError("Windows Explorer did not confirm the image selection.")
    except (pywintypes.com_error, pywintypes.error) as exc:
        raise OSError("Windows Explorer could not select the image.") from exc
    finally:
        explorer = window = view = file = selected = None  # Release proxies before their COM apartment.
        pythoncom.CoUninitialize()


def reveal_image(value):
    image = _image_file(value)
    _reveal_in_explorer(image)
    return str(image)


def window_geometry(ui_dir=None):
    """Read the native window dimensions from the shared UI stylesheet."""
    css = (Path(ui_dir or UI_DIR) / "style.css").read_text(encoding="utf8")
    values = {}
    for key in ("width", "height", "min-width", "min-height"):
        match = re.search(r"--desktop-" + key + r"\s*:\s*(\d+)px", css)
        if not match:
            raise ValueError("missing desktop window dimension: " + key)
        values[key] = int(match[1])
    if not (800 <= values["min-width"] <= values["width"] <= 1920
            and 500 <= values["min-height"] <= values["height"] <= 1200):
        raise ValueError("invalid desktop window dimensions")
    return {"width": values["width"], "height": values["height"],
            "min_size": (values["min-width"], values["min-height"])}


def ui_build_id(ui_dir=None, *, tray=False):
    digest = hashlib.sha256(VERSION.encode())
    names = ("tray.html", "tray.js", "tray.css", "i18n.js") if tray else ("index.html", "app.js", "style.css", "i18n.js", "sharing.js", "sharing.css")
    for name in names:
        digest.update((Path(ui_dir or UI_DIR) / name).read_bytes())
    return digest.hexdigest()[:20]


class DesktopUI(ThreadingHTTPServer):
    daemon_threads = True

    def __init__(self, relay_port, *, live_reload=False, ui_dir=None, exit_data_dir=None):
        self.relay_ready = threading.Event()
        self.relay_port = None
        if relay_port is not None:
            self.attach_relay(relay_port)
        self.ui_dir = Path(ui_dir or UI_DIR)
        self.live_reload = bool(live_reload)
        self.token_windows = TokenWindows()
        self.session_summaries = SessionSummaries(self.token_windows)
        self.updates = None
        self.updates_guard = threading.Lock()
        self.exit_requests = ExitRequests(exit_data_dir) if exit_data_dir is not None else None
        self.first_run_pending = Path(exit_data_dir) / FIRST_RUN_PENDING if exit_data_dir is not None else None
        self.appearance_path = Path(exit_data_dir) / "ui-appearance.json" if exit_data_dir is not None else None
        self.exit_callback = None
        self.restart_requests = RestartRequests(exit_data_dir) if exit_data_dir is not None else None
        self.window_opened = 0
        self.thread = None
        super().__init__(("127.0.0.1", 0), UIHandler)
        self.port = self.server_address[1]

    @property
    def ui_url(self):
        return f"http://127.0.0.1:{self.port}/"

    @property
    def theme(self):
        if self.appearance_path is not None:
            try:
                data = json.loads(self.appearance_path.read_text(encoding="utf8"))
                theme = data.get("theme") if isinstance(data, dict) else None
                if isinstance(theme, str) and theme in THEME_SCHEMES:
                    return theme
            except (OSError, ValueError):
                pass
        return "light"

    def attach_relay(self, port):
        if not 1 <= port <= 65535:
            raise ValueError("invalid forwarding service port")
        self.relay_port = port
        self.relay_ready.set()

    def start(self):
        self.thread = threading.Thread(target=self.serve_forever, kwargs={"poll_interval": .1}, daemon=True)
        self.thread.start()
        return self

    def close(self):
        if self.thread:
            self.shutdown()
            self.thread.join(timeout=2)
        self.server_close()


class UIHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *_args):
        pass

    def _headers(self, status, kind, length=None, *, same_origin=False):
        self.send_response(status)
        self.send_header("Content-Type", kind)
        if length is not None:
            self.send_header("Content-Length", str(length))
        self.send_header("Connection", "close")
        self.send_header("Cache-Control", "no-store")
        if same_origin:
            self.send_header("Cross-Origin-Resource-Policy", "same-origin")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("Content-Security-Policy", "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'")
        self.end_headers()
        self.close_connection = True

    def _bytes(self, status, data, kind):
        self._headers(status, kind, len(data))
        self.wfile.write(data)

    def _json(self, status, value):
        self._bytes(status, json.dumps(value, ensure_ascii=False).encode(), "application/json; charset=utf-8")

    def _save_appearance(self):
        path = self.server.appearance_path
        if path is None:
            self._reject_json(404, {"error": "ui_route_not_found"})
            return
        try:
            length = int(self.headers.get("Content-Length", "0"))
            if self.headers.get("Transfer-Encoding") or not 1 <= length <= 256:
                raise ValueError()
        except ValueError:
            self._reject_json(400, {"error": "invalid_ui_request_body"})
            return
        try:
            data = json.loads(self.rfile.read(length))
            theme = data.get("theme") if isinstance(data, dict) else None
            if not isinstance(theme, str) or theme not in THEME_SCHEMES:
                raise ValueError()
        except (OSError, ValueError):
            self._json(400, {"error": "无效的界面主题。"})
            return
        try:
            atomic_json(path, {"theme": theme})
        except OSError:
            self._json(500, {"error": "界面主题未保存，请重试。"})
            return
        self._json(200, {"theme": theme})

    def _reject_json(self, status, value):
        discard_small_body(self)
        self._json(status, value)

    def _claim_first_run(self):
        discard_small_body(self)
        pending = self.server.first_run_pending
        if pending is None:
            self._json(404, {"error": "ui_route_not_found"})
            return
        try:
            pending.unlink()
        except FileNotFoundError:
            self._json(200, {"show": False})
        except OSError:
            self._json(503, {"error": "无法保存首次启动状态。"})
        else:
            self._json(200, {"show": True})

    def _relay_json(self, path, data=None):
        connection = http.client.HTTPConnection("127.0.0.1", self.server.relay_port, timeout=5)
        try:
            body = None if data is None else json.dumps(data).encode()
            headers = {"Origin": f"http://127.0.0.1:{self.server.relay_port}"}
            if body is not None:
                headers["Content-Type"] = "application/json"
            connection.request("GET" if data is None else "POST", path, body, headers)
            response = connection.getresponse()
            data = response.read(4 * 1024 * 1024 + 1)
            if len(data) > 4 * 1024 * 1024:
                raise ValueError("metadata response too large")
            return response.status, json.loads(data)
        finally:
            connection.close()

    def _exit(self):
        requests = self.server.exit_requests
        if requests is None:
            self._json(404, {"error": "ui_route_not_found"})
            return
        try:
            length = int(self.headers.get("Content-Length", "0"))
            if self.headers.get("Transfer-Encoding") or not 0 < length <= 1024:
                raise ValueError()
            raw = self.rfile.read(length)
            if len(raw) != length:
                raise ValueError()
            data = json.loads(raw)
            if not isinstance(data, dict) or data.get("action") not in {"restore", "direct", "disconnected", "cancel"}:
                raise ValueError()
        except (ValueError, TypeError):
            self._json(400, {"error": "invalid_ui_request_body"})
            return
        try:
            requests.begin(data.get("request_id"))
        except ValueError as exc:
            self._json(409, {"error": str(exc)})
            return
        completed = stopped = False
        error = ""
        code = 200
        requests.record(state="requested", request_id=data["request_id"], action=data["action"],
                        relay_port=self.server.relay_port, stopped=False,
                        window_close_requested=False, window_closed=False, error="")
        try:
            result = ({"cancelled": True} if data["action"] == "cancel"
                      else perform_exit(self._relay_json, data["action"]))
            completed = True
            stopped = result.get("stopped") is True
        except ExitError as exc:
            error = str(exc)
            code, result = exc.status, {"error": str(exc)}
        except (OSError, ValueError, TypeError, http.client.HTTPException) as exc:
            error = type(exc).__name__ + ": 退出未完成，请检查中转服务后重试。"
            code, result = 502, {"error": "退出未完成，请检查中转服务后重试。"}
        finally:
            close_window = self.server.exit_callback if stopped else None
            requests.record(state="stopped" if stopped else "cancelled" if completed else "failed",
                            stopped=stopped, window_close_requested=callable(close_window), error=error)
            requests.finish(completed=completed)
        try:
            self._json(code, result)
        except (OSError, ValueError, http.client.HTTPException) as exc:
            self.close_connection = True
            requests.record(error=type(exc).__name__ + ": exit_response_write_failed")
        finally:
            if callable(close_window):
                try:
                    # Closing is part of the committed exit, even if the entry restarts
                    # before the desktop's next health poll or the HTTP client disconnects.
                    close_window()
                except Exception as exc:
                    requests.record(state="window_close_failed", error=type(exc).__name__)

    def _service_restart(self):
        requests = self.server.restart_requests
        if requests is None:
            self._json(404, {"error": "ui_route_not_found"})
            return
        if self.command == "GET":
            self._json(200, {"request": requests.current()})
            return
        try:
            length = int(self.headers.get("Content-Length", "0"))
            if self.headers.get("Transfer-Encoding") or not 0 < length <= 1024:
                raise ValueError()
            raw = self.rfile.read(length)
            data = json.loads(raw) if len(raw) == length else None
            if not isinstance(data, dict) or data.get("action") not in {"restart", "cancel"}:
                raise ValueError()
        except (ValueError, TypeError):
            self._json(400, {"error": "invalid_ui_request_body"})
            return
        try:
            intent = requests.begin(data.get("request_id"))
        except ValueError as exc:
            self._json(409, {"error": str(exc)})
            return
        completed = False
        try:
            result = {"cancelled": True} if data["action"] == "cancel" else perform_restart(requests.folder, intent)
            completed = True
            self._json(200, result)
        except ValueError as exc:
            self._json(409, {"error": str(exc)})
        finally:
            requests.finish(completed=completed)

    def _token_window(self, packet_id):
        try:
            status, packet = self._relay_json("/api/packets/" + packet_id)
            if status != 200:
                self._json(status, {"state": "unavailable"})
                return
            if not is_token_request(packet):
                self._json(200, {"state": "unavailable"})
                return
            if packet_usage(packet) is not None:
                self._json(200, self.server.token_windows.lookup_ready(packet))
                return
            query = urlencode({"thread": packet.get("thread_id", ""), "limit": 32,
                               "sort": "created", "direction": "asc", "after": packet_id})
            status, following = self._relay_json("/api/packets?" + query)
            if status != 200 or not isinstance(following, list):
                self._json(200, {"state": "unavailable"})
                return
            following_model = next((row for row in following if is_token_request(row, include_compaction=True)), None)
            if following_model is None and len(following) >= 32:
                self._json(200, {"state": "unavailable"})
                return
            next_created = following_model.get("created") if following_model else None
            self._json(200, self.server.token_windows.lookup_ready(packet, next_created))
        except (OSError, http.client.HTTPException, ValueError, TypeError, AttributeError):
            self._json(200, {"state": "unavailable"})

    def _session_summaries(self):
        try:
            status, summary = self._relay_json("/api/session-summaries")
            if status not in (404, 405):
                self._json(status, summary)
                return
            # Only relays without the summaries endpoint need the local fallback.
            status, data = self._relay_json("/api/status")
            if status != 200 or not isinstance(data.get("data_dir"), str):
                self._json(200, {"state": "unavailable", "sessions": []})
                return
            self._json(200, self.server.session_summaries.read(data.get("active_cache_dir", data["data_dir"])))
        except (OSError, http.client.HTTPException, ValueError, TypeError, AttributeError, sqlite3.Error):
            self._json(200, {"state": "unavailable", "sessions": []})

    def _entry_port(self):
        try:
            value = None
            if self.command == "POST":
                length = int(self.headers.get("Content-Length", "0"))
                if self.headers.get("Transfer-Encoding") or not 0 < length <= 8192:
                    raise ValueError("invalid_ui_request_body")
                body = self.rfile.read(length)
                if len(body) != length:
                    raise ValueError("invalid_ui_request_body")
                data = json.loads(body)
                if not isinstance(data, dict):
                    raise ValueError("invalid_entry_port_settings")
                value = data.get("port")
            code, status = self._relay_json("/api/status")
            if code != 200 or not isinstance(status.get("data_dir"), str):
                self._json(503, {"error": "无法读取中转配置目录。"})
                return
            # Entry configuration is independent of the running relay settings.
            # It never changes the live relay, provider URLs or running requests.
            previous = port_status(status["data_dir"], self.server.relay_port)
            result = (save_port(status["data_dir"], self.server.relay_port, value)
                      if self.command == "POST" else port_status(status["data_dir"], self.server.relay_port))
            config_path = status.get("profile", {}).get("config_path")
            if self.command == "POST" and config_path:
                notices = RestartNotices(status["data_dir"], config_path)
                notices.change("entry_port", previous["configured_port"], result["configured_port"])
                result["restart_notice"] = notices.snapshot()
            self._json(200, result)
        except (ValueError, TypeError) as exc:
            self._json(400, {"error": str(exc)})
        except (OSError, http.client.HTTPException):
            self._json(503, {"error": "入口端口配置暂不可用。"})

    def _open_path(self, opener, failure_message):
        try:
            length = int(self.headers.get("Content-Length", "0"))
            if self.headers.get("Transfer-Encoding") or not 0 < length <= 8192:
                raise ValueError("invalid_ui_request_body")
            raw = self.rfile.read(length)
            if len(raw) != length:
                raise ValueError("invalid_ui_request_body")
            data = json.loads(raw)
            if not isinstance(data, dict):
                raise ValueError("invalid_ui_request_body")
            path = opener(data.get("path"))
            self._json(200, {"opened": True, "path": path})
        except (ValueError, TypeError) as exc:
            self._json(400, {"error": str(exc)})
        except OSError:
            self._json(503, {"error": failure_message})

    def _updates(self):
        try:
            data = None
            if self.command == "POST":
                length = int(self.headers.get("Content-Length", "0"))
                if self.headers.get("Transfer-Encoding") or not 0 < length <= 8192:
                    raise ValueError("invalid_ui_request_body")
                raw = self.rfile.read(length)
                if len(raw) != length:
                    raise ValueError("invalid_ui_request_body")
                data = json.loads(raw)
                if not isinstance(data, dict):
                    raise ValueError("invalid_update_request")
            code, status = self._relay_json("/api/status")
            if code != 200:
                raise ValueError("无法读取当前中转版本。")
            with self.server.updates_guard:
                if self.server.updates is None:
                    self.server.updates = Updates(status["data_dir"], status["profile"]["config_path"],
                                                  self.server.relay_port, status["version"])
                self.server.updates.current_version = status["version"]
                updates = self.server.updates
            if data is None:
                if not status.get("updates_supported"):
                    updates.poll()
                result = updates.status()
            elif data.get("action") == "acknowledge":
                result = updates.acknowledge(data)
            elif data.get("action") == "configure":
                result = updates.configure(data)
                if result["automatic"] and not status.get("updates_supported"):
                    updates.start("check")
            else:
                result = updates.start(data.get("action"))
            self._json(200, result)
        except (ValueError, TypeError) as exc:
            self._json(400, {"error": str(exc)})
        except (OSError, KeyError, http.client.HTTPException):
            self._json(503, {"error": "版本更新功能暂不可用。"})

    def _handle(self):
        self.connection.settimeout(30)
        allowed_hosts = {f"127.0.0.1:{self.server.port}", f"localhost:{self.server.port}"}
        origin = self.headers.get("Origin")
        if self.headers.get("Host") not in allowed_hosts or (origin and origin not in {"http://" + host for host in allowed_hosts}):
            self._reject_json(403, {"error": "local_origin_required"})
            return
        target = urlsplit(self.path)
        if target.scheme or target.netloc or target.fragment:
            self._reject_json(400, {"error": "invalid_ui_path"})
            return
        path = target.path
        image_preview = bool(re.fullmatch(r"/api/packets/[0-9a-f]{32}/image-preview", path))
        if image_preview and self.headers.get("Sec-Fetch-Site") not in {None, "same-origin", "none"}:
            self._reject_json(403, {"error": "local_origin_required"})
            return
        if path == "/api/desktop-startup" and self.command == "GET":
            self._json(200, {"ready": self.server.relay_ready.wait(15)})
            return
        if path == "/api/appearance" and self.command == "POST":
            self._save_appearance()
            return
        if path.startswith("/api/") and not self.server.relay_ready.is_set():
            self._reject_json(503, {"error": "desktop_starting"})
            return
        if path == "/api/first-run" and self.command == "POST":
            self._claim_first_run()
            return
        if path == "/api/exit" and self.command == "POST":
            self._exit()
            return
        if path == "/api/service-restart" and self.command in {"GET", "POST"}:
            self._service_restart()
            return
        if path == "/api/open-directory" and self.command == "POST":
            self._open_path(open_directory, "无法打开目录，请检查路径和权限。")
            return
        if path == "/api/open-image" and self.command == "POST":
            self._open_path(open_image, "无法打开图片，请检查路径和默认图片查看器。")
            return
        if path == "/api/reveal-image" and self.command == "POST":
            self._open_path(reveal_image, "无法在文件夹中显示图片，请检查路径和权限。")
            return
        if path == "/api/updates" and self.command in {"GET", "POST"}:
            self._updates()
            return
        if path == "/api/entry-port" and self.command in {"GET", "POST"}:
            self._entry_port()
            return
        if self.command == "GET" and path == "/api/session-summaries":
            self._session_summaries()
            return
        token_route = re.fullmatch(r"/api/packets/([0-9a-f]{32})/token-window", path)
        if self.command == "GET" and token_route:
            self._token_window(token_route[1])
            return
        if self.command == "GET" and self.server.live_reload and path == "/__dev__/state":
            try:
                tray = parse_qs(target.query).get("view") == ["tray"]
                self._json(200, {"app": "codex-packet-inspector-desktop-ui", "build": ui_build_id(self.server.ui_dir, tray=tray),
                                 "ui_version": VERSION, "relay_port": self.server.relay_port})
            except OSError:
                self._json(503, {"error": "ui_files_updating"})
            return
        if self.command == "GET" and self.server.live_reload and path == "/__dev__/reload.js":
            try:
                tray = parse_qs(target.query).get("view") == ["tray"]
                initial = json.dumps(ui_build_id(self.server.ui_dir, tray=tray))
            except OSError:
                self._json(503, {"error": "ui_files_updating"})
                return
            script = """\"use strict\";
(() => {
  const initial = INITIAL;
  window.addEventListener('keydown', event => {
    if (event.key === 'F5' || ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'r')) {
      event.preventDefault();
      if (!event.repeat) location.reload();
    }
  }, true);
  let checking = false, pending = null;
  setInterval(async () => {
    if (checking || document.hidden) return;
    checking = true;
    try {
      const response = await fetch(STATE_URL, {cache: 'no-store'});
      if (!response.ok) return;
      const {build} = await response.json();
      if (build !== initial && build === pending) location.reload();
      pending = build;
    } catch (_) {} finally { checking = false; }
  }, 1000);
})();
""".replace("INITIAL", initial).replace("STATE_URL", json.dumps("/__dev__/state?view=tray" if tray else "/__dev__/state"))
            self._bytes(200, script.encode(), "text/javascript; charset=utf-8")
            return
        if self.command == "GET" and path in UI_FILES:
            name, kind = UI_FILES[path]
            try:
                data = (self.server.ui_dir / name).read_bytes()
                reload_page = self.server.live_reload
            except OSError:
                self._json(503, {"error": "ui_files_updating"})
                return
            if path == "/" and self.server.exit_requests is not None:
                stage = b"sessions" if self.server.relay_ready.is_set() else b"service"
                data = data.replace(b"<body>", b'<body data-desktop-startup="' + stage + b'">', 1)
            if path in {"/", "/tray.html"} and self.server.appearance_path is not None:
                theme = self.server.theme
                setting = f'<meta name="color-scheme" content="{THEME_SCHEMES[theme]}" data-saved-theme="{theme}">'.encode("ascii")
                data = data.replace(b'<meta name="color-scheme" content="light">', setting, 1)
            if path in {"/", "/tray.html"} and reload_page:
                script = b"/__dev__/reload.js?view=tray" if path == "/tray.html" else b"/__dev__/reload.js"
                data = data.replace(b"</head>", b'<script src="' + script + b'" defer></script></head>', 1)
            self._bytes(200, data, kind)
            return
        allowed = (self.command == "GET" and (path in GET_PATHS or path.startswith("/api/packets/"))) or (self.command == "POST" and path in POST_PATHS)
        if not allowed:
            self._reject_json(404, {"error": "ui_route_not_found"})
            return
        body = None
        if self.command == "POST":
            try:
                length = int(self.headers.get("Content-Length", "0"))
                limit = {"/api/settings": SETTINGS_BYTES, "/api/proxy-settings": MAX_PROXY_SETTINGS_BYTES,
                         "/api/proxy-test": MAX_PROXY_SETTINGS_BYTES, "/api/connections": 16384}.get(path, 8192)
                if self.headers.get("Transfer-Encoding") or not 0 <= length <= limit:
                    raise ValueError()
                body = self.rfile.read(length)
                if len(body) != length:
                    raise ValueError()
            except ValueError:
                self._json(400, {"error": "invalid_ui_request_body"})
                return
        connection = http.client.HTTPConnection("127.0.0.1", self.server.relay_port, timeout=35 if image_preview else 30)
        sent = False
        try:
            headers = {"Origin": f"http://127.0.0.1:{self.server.relay_port}"}
            if body is not None:
                headers["Content-Type"] = "application/json"
            connection.request(self.command, self.path, body, headers)
            response = connection.getresponse()
            kind = response.getheader("Content-Type", "application/json; charset=utf-8")
            if path == "/api/status" and response.status == 200:
                data = response.read(1024 * 1024 + 1)
                if len(data) > 1024 * 1024:
                    raise ValueError("status response too large")
                status = json.loads(data)
                status["ui_version"] = VERSION
                status["ui_build"] = build_info()
                status["ui_live_reload"] = self.server.live_reload
                status["open_directory_supported"] = callable(getattr(os, "startfile", None))
                status["open_image_supported"] = callable(getattr(os, "startfile", None))
                status["reveal_image_supported"] = os.name == "nt"
                status["ui_desktop"] = self.server.exit_requests is not None
                status["ui_window_opened"] = self.server.window_opened
                pending = self.server.first_run_pending
                status["ui_first_run_pending"] = pending is not None and pending.is_file()
                if self.server.exit_requests is not None:
                    status["ui_exit_request"] = self.server.exit_requests.current()
                if self.server.restart_requests is not None:
                    status["ui_restart_request"] = self.server.restart_requests.current()
                if isinstance(status.get("data_dir"), str):
                    status["entry_port_supported"] = True
                    status["entry_port"] = port_status(status["data_dir"], self.server.relay_port)
                sent = True
                self._json(200, status)
            else:
                length = response.getheader("Content-Length")
                self._headers(response.status, kind, int(length) if length is not None else None,
                              same_origin=image_preview)
                sent = True
                while chunk := response.read(65536):
                    self.wfile.write(chunk)
        except (OSError, http.client.HTTPException, ValueError, TypeError):
            if not sent:
                self._json(502, {"error": "forwarding_service_unavailable"})
        finally:
            connection.close()

    do_GET = _handle
    do_POST = _handle
    do_PUT = _handle
    do_DELETE = _handle
    do_OPTIONS = _handle
