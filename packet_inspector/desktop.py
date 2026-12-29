"""Windows WebView2 window; the forwarding service runs in a separate process."""
from __future__ import annotations

import argparse
from concurrent.futures import ThreadPoolExecutor
import ctypes
from ctypes import wintypes
from http.client import HTTPException
import json
import os
from pathlib import Path
import subprocess
import sys
import threading
import time
from urllib.error import URLError
from urllib.request import Request, ProxyHandler, build_opener

from .service_options import argument_parser, default_data_dir
from .app_icon import APP_ICON
from .build_info import development_build
from .frontend_dev import load_profile, validate_ui_dir, resolve_profile, remember_profile, installed_profile
from .window_lifecycle import (TrayIdle, WindowLifecycle, allow_window_activation, mark_main_window,
                               window_control_prefix, window_transition)
from .window_chrome import WindowChrome, enable_per_monitor_dpi
from .startup_diagnostics import StartupTrace, startup_environment, startup_wait_seconds, wait_for_startup


def app_command():
    return [sys.executable] if getattr(sys, "frozen", False) else [sys.executable, "-m", "packet_inspector"]


def service_arguments(options):
    args = ["--port", str(options.port), "--data-dir", str(options.data_dir.resolve()),
            "--config", str(options.config.resolve())]
    if options.upstream:
        args += ["--upstream", options.upstream]
    return args


def local_api(port, path, data=None, timeout=2):
    request = Request(f"http://127.0.0.1:{port}" + path,
                      data=None if data is None else json.dumps(data).encode(),
                      headers={} if data is None else {"Content-Type": "application/json"})
    with build_opener(ProxyHandler({})).open(request, timeout=timeout) as response:
        return json.load(response)


def start_process(arguments):
    # A UI or background service can outlive its launcher. Give every frozen
    # instance its own extraction directory instead of sharing the launcher's.
    return subprocess.Popen(app_command() + arguments,
                            cwd=None if getattr(sys, "frozen", False) else str(Path(__file__).resolve().parent.parent),
                            env=startup_environment(),
                            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))


def ensure_service(options, *, start_background=True, prepared_status=None):
    trace = StartupTrace(options.data_dir, "desktop")
    try:
        return _ensure_service(options, trace, start_background=start_background, prepared_status=prepared_status)
    except Exception as exc:
        trace.fail(exc)
        raise


def _ensure_service(options, trace, *, start_background=True, prepared_status=None):
    child = None
    trace.step("service.wait", port=options.port)

    def ready():
        nonlocal prepared_status
        status, prepared_status = prepared_status, None
        if status is None:
            health = local_api(options.port, "/health")
            if health.get("app") != "codex-packet-inspector":
                raise RuntimeError("此端口被其他程序占用，请先释放端口。")
            if not start_background:
                from .router import PROTOCOL
                if health.get("router_protocol") != PROTOCOL:
                    raise RuntimeError("此端口未由中转入口管理。")
            status = local_api(options.port, "/api/status")
            if Path(status["data_dir"]).resolve() != options.data_dir.resolve():
                raise RuntimeError("此端口正在使用另一个数据目录。")
            if Path(status["profile"]["config_path"]).resolve() != options.config.resolve():
                raise RuntimeError("此端口正在使用另一份 Codex 配置。")
        if (status.get("provider_routing_supported") and status.get("auto_detect_providers")
                and status.get("profile", {}).get("active")):
            local_api(options.port, "/api/providers/sync", {}, timeout=10)
            status = local_api(options.port, "/api/status")
        trace.ready()
        return status

    def retry(_error):
        nonlocal child
        if child is None:
            child = start_process(["--background", "--tray"] + service_arguments(options))
            trace.step("service.wait", child_pid=child.pid, port=options.port)
        elif child.poll() is not None:
            # A concurrent launcher may have started the same service.
            time.sleep(.2)

    def failed():
        if child is not None:
            trace.record["details"]["child_exit_code"] = child.poll()
        return RuntimeError("后台服务未能启动，请查看日志目录中的 startup 文件夹。")

    return wait_for_startup(ready, startup_wait_seconds(),
        errors=(URLError, TimeoutError, ConnectionError, OSError), timeout=failed,
        on_retry=retry if start_background else None, interval=.15)


def tray_available(data_dir, status):
    if status.get("desktop_tray"):
        return True
    try:
        runtime = json.loads((Path(data_dir) / "runtime.json").read_text(encoding="utf8"))
        user = ctypes.WinDLL("user32", use_last_error=True)
        user.FindWindowW.argtypes = [wintypes.LPCWSTR, wintypes.LPCWSTR]
        user.FindWindowW.restype = wintypes.HWND
        return bool(user.FindWindowW("CodexPacketInspectorTray-" + str(int(runtime["pid"])), None))
    except (OSError, ValueError, KeyError, TypeError):
        return False


def watch_service(port, lifecycle, data_dir, *, idle=None):
    """A busy local entry or a short transport failure must not dispose the UI."""
    failures = 0
    while not lifecycle.closed.wait(1):
        try:
            local_api(port, "/health")
        except (OSError, ValueError, HTTPException) as exc:
            failures += 1
            if failures < 3:
                continue
            trace = StartupTrace(data_dir, "desktop")
            trace.step("service.disconnected", port=port, consecutive_failures=failures)
            trace.fail(exc)
            lifecycle.exit()
            return
        failures = 0
        if idle is not None:
            idle.check()


class SingleWindow:
    """One UI per data directory across builds, modes, and entry ports."""

    def __init__(self, data_dir):
        self.prefix = window_control_prefix(data_dir)
        self.released = threading.Event()
        with window_transition(self.prefix):
            self._register(self.prefix)

    def _register(self, prefix):
        self.kernel = ctypes.WinDLL("kernel32", use_last_error=True)
        self.kernel.CreateEventW.argtypes = [ctypes.c_void_p, wintypes.BOOL, wintypes.BOOL, wintypes.LPCWSTR]
        self.kernel.CreateEventW.restype = wintypes.HANDLE
        self.kernel.CreateMutexW.argtypes = [ctypes.c_void_p, wintypes.BOOL, wintypes.LPCWSTR]
        self.kernel.CreateMutexW.restype = wintypes.HANDLE
        self.kernel.SetEvent.argtypes = [wintypes.HANDLE]
        self.kernel.ResetEvent.argtypes = [wintypes.HANDLE]
        self.kernel.WaitForSingleObject.argtypes = [wintypes.HANDLE, wintypes.DWORD]
        self.kernel.WaitForMultipleObjects.argtypes = [wintypes.DWORD, ctypes.POINTER(wintypes.HANDLE), wintypes.BOOL, wintypes.DWORD]
        self.kernel.WaitForMultipleObjects.restype = wintypes.DWORD
        self.kernel.CloseHandle.argtypes = [wintypes.HANDLE]
        # Editing the entry port or switching EXEs must not open another UI for
        # the same settings and records. A repeated launch only raises its window.
        self.event = self.kernel.CreateEventW(None, False, False, prefix + "-show")
        self.panel_event = self.kernel.CreateEventW(None, False, False, prefix + "-tray-panel")
        self.panel_ready_event = self.kernel.CreateEventW(None, True, False, prefix + "-tray-ready")
        self.exit_event = self.kernel.CreateEventW(None, False, False, prefix + "-exit")
        ctypes.set_last_error(0)
        self.mutex = self.kernel.CreateMutexW(None, False, prefix + "-window")
        error = ctypes.get_last_error()
        self.existing = error == 183  # ERROR_ALREADY_EXISTS
        self.shown_event = None if self.existing else self.kernel.CreateEventW(None, True, False, prefix + "-shown")
        if not (self.event and self.panel_event and self.panel_ready_event and self.exit_event and self.mutex
                and (self.existing or self.shown_event)):
            self.close()
            raise OSError("无法创建桌面窗口标识。")
        if not self.existing:
            self.kernel.ResetEvent(self.panel_ready_event)
        self.activations = 0
        self.stop = threading.Event()

    def signal(self):
        allow_window_activation()
        self.kernel.SetEvent(self.event)

    def signal_panel(self):
        self.kernel.SetEvent(self.panel_event)

    def set_panel_ready(self, ready):
        if self.panel_ready_event:
            (self.kernel.SetEvent if ready else self.kernel.ResetEvent)(self.panel_ready_event)

    def acknowledge_show(self):
        if self.shown_event and not self.stop.is_set():
            self.kernel.SetEvent(self.shown_event)

    def watch(self, show, exit_window=None, show_panel=None, idle=None):
        handles = (wintypes.HANDLE * 3)(self.exit_event, self.event, self.panel_event)
        panel_thread = None
        while not self.stop.is_set():
            signaled = self.kernel.WaitForMultipleObjects(3, handles, False, 250)
            if idle is not None and signaled == 0x102 and idle.ready() and exit_window:
                # A click either wins the last check or waits for the old
                # registration to go away so the tray can start a fresh host.
                with window_transition(self.prefix):
                    signaled = self.kernel.WaitForMultipleObjects(3, handles, False, 0)
                    if (signaled == 0x102 and idle.ready() and not self.stop.is_set()
                            and not (panel_thread and panel_thread.is_alive())):
                        exit_window()
                        self.released.wait(4)
                        return
            if idle is not None and signaled in (1, 2):
                idle.reset()
            if signaled == 0 and exit_window:
                exit_window()
                return
            if signaled == 1:
                self.activations += 1
                show()
            if signaled == 2 and show_panel and not (panel_thread and panel_thread.is_alive()):
                # The panel can wait for WinForms. Keep activation and exit signals independent.
                panel_thread = threading.Thread(target=show_panel, name="tray-panel-open", daemon=True)
                panel_thread.start()

    def close(self):
        if hasattr(self, "stop"):
            self.stop.set()
        for name in ("event", "panel_event", "panel_ready_event", "exit_event", "shown_event", "mutex"):
            handle = getattr(self, name, None)
            if handle:
                self.kernel.CloseHandle(handle)
                setattr(self, name, None)
        self.released.set()


def run(arguments, *, entry_window=None, prepare_entry=None):
    if os.name != "nt":
        raise RuntimeError("桌面窗口当前支持 Windows。其他平台可使用 --background 启动服务。")
    parser = argument_parser()
    parser.add_argument("--desktop-check", type=Path, help="isolated packaged UI verification report")
    parser.add_argument("--desktop-check-ui", type=Path, help=argparse.SUPPRESS)
    parser.add_argument("--tray-panel", action="store_true", help=argparse.SUPPRESS)
    parser.add_argument("--tray-origin", type=int, nargs=2, help=argparse.SUPPRESS)
    parser.add_argument("--tray-preload", action="store_true", help=argparse.SUPPRESS)
    options = parser.parse_args(arguments)
    profile = load_profile()
    ui_dir = profile.ui_dir
    if options.desktop_check:
        report = options.desktop_check.resolve()
        if (options.data_dir.resolve() == default_data_dir().resolve()
                or not report.is_relative_to(options.data_dir.resolve())):
            raise ValueError("桌面验证只允许使用隔离的数据目录。")
    if options.desktop_check_ui:
        if (not options.desktop_check or installed_profile(options.data_dir).get("mode", profile.mode) != "dev"
                or not options.desktop_check_ui.resolve().is_relative_to(options.data_dir.resolve())):
            raise ValueError("测试前端只允许用于隔离的开发版桌面验证。")
        ui_dir = validate_ui_dir(options.desktop_check_ui.resolve())
    instance = entry_window if entry_window is not None else SingleWindow(options.data_dir)
    ui = None
    try:
        if instance.existing:
            if options.tray_panel:
                instance.signal_panel()
            elif not options.tray_preload:
                instance.signal()
            return 0
        enable_per_monitor_dpi()
        profile = resolve_profile(profile, options.data_dir)
        if not options.desktop_check_ui:
            ui_dir = profile.ui_dir

        def prepare_service():
            prepared_status = None
            if prepare_entry is not None:
                prepared = prepare_entry()
                if prepared is None:
                    return None
                options.port, prepared_status = prepared
            status = ensure_service(options, start_background=prepare_entry is None, prepared_status=prepared_status)
            remember_profile(options.data_dir, profile)
            return status

        main_loaded = not (options.tray_panel or options.tray_preload)
        startup = None
        if main_loaded:
            # Serve the actual main page while the entry and WebView2 initialize.
            # The UI only attaches to a service after its profile is verified.
            launcher = ThreadPoolExecutor(max_workers=1, thread_name_prefix="entry-start")
            startup = launcher.submit(prepare_service)
            launcher.shutdown(wait=False)
            status = {}
        else:
            status = prepare_service()
        from .desktop_ui import DesktopUI, window_geometry
        ui = DesktopUI(None if startup is not None else options.port, ui_dir=ui_dir,
                       live_reload=profile.development, exit_data_dir=options.data_dir).start()

        import webview

        webview.settings["ALLOW_DOWNLOADS"] = True
        # Native WebView2 captions move the window without sending mouse coordinates to Python.
        webview.settings["DRAG_REGION_SELECTOR"] = ".desktop-titlebar:not(.native-drag) :is(.app-header,.brand)"
        webview.settings["DRAG_REGION_DIRECT_TARGET_ONLY"] = True
        # Explicitly require Chromium. Do not fall back to an external browser or IE.
        title = "Codex 请求优化器 · 开发版" if profile.development else "Codex 请求优化器"
        chrome = WindowChrome()
        background = "#11161e" if ui.theme == "dark" else "#f5f7fb"
        window = webview.create_window(title, ui.ui_url if main_loaded else "about:blank",
                                       **window_geometry(ui_dir), maximized=False,
                                       js_api=chrome, text_select=True, background_color=background, hidden=bool(options.desktop_check or not main_loaded))
        chrome._bind(window)
        lifecycle = WindowLifecycle(window, lambda: tray_available(options.data_dir, status))
        if not main_loaded:
            lifecycle.hidden.set()
        window.events.before_show += lambda: mark_main_window(window, options.data_dir)

        def load_main():
            nonlocal main_loaded
            if not main_loaded:
                window.load_url(ui.ui_url)
                main_loaded = True

        def displayed():
            ui.window_opened += 1
            instance.acknowledge_show()

        def activation_failed(exc):
            trace = StartupTrace(options.data_dir, "desktop")
            trace.step("desktop.activate", main_loaded=main_loaded)
            trace.fail(exc)

        def show(thread_id=None):
            idle.reset()
            try:
                lifecycle.show(prepare=load_main, displayed=displayed, failed=activation_failed)
                if thread_id is not None:
                    chrome._request_session(thread_id)
            except Exception as exc:
                activation_failed(exc)

        from .tray_panel import TrayPanel
        startup_error = None
        # A window created after webview.start() can already have been shown
        # and hidden by WinForms by the time create_window() returns.
        panel = TrayPanel(webview.create_window, ui.ui_url, options.data_dir, show, ready_changed=instance.set_panel_ready)

        def may_release():
            if ui.exit_requests.pending or ui.restart_requests.pending:
                return False
            return not main_loaded or window.evaluate_js("window.inspectorCanRelease?.()") is True

        idle = TrayIdle(lifecycle, panel, may_release)
        window.events.closed += panel.destroy
        panel.prepare()

        def workers():
            nonlocal status, startup_error
            ui.exit_callback = lifecycle.exit
            window.events.closed += ui.exit_requests.window_closed
            if startup is not None:
                try:
                    service_status = startup.result()
                    if service_status is None:
                        lifecycle.exit()  # The active build changed during startup.
                        return
                    status = service_status
                    ui.attach_relay(options.port)
                except Exception as exc:
                    startup_error = exc
                    lifecycle.exit()
                    return
            threading.Thread(target=instance.watch, args=(show, lifecycle.exit, panel.show, idle), daemon=True).start()
            if options.tray_panel:
                panel.show(options.tray_origin)
            if options.desktop_check:
                if not lifecycle.wait_loaded(window.events.loaded):
                    if not lifecycle.exiting.is_set() and not lifecycle.closed.is_set():
                        options.desktop_check.write_text(json.dumps({"passed": False, "error": "page_load_timeout"}), encoding="utf-8")
                        lifecycle.exit()
                    return
                if options.desktop_check.with_suffix(".hold").exists():
                    from .desktop_upgrade_check import check_window
                    check_window(window, options, instance)
                else:
                    from .desktop_check import check_window
                    check_window(window, options, instance, ui)
                return
            if development_build():
                from .memory_diagnostics import monitor
                threading.Thread(target=monitor, args=(options.data_dir, window, panel, lifecycle.closed),
                                 name="desktop-memory", daemon=True).start()
            # A tray-only host starts on about:blank. It may never receive the
            # main page's loaded event, but still needs health and idle checks.
            watch_service(options.port, lifecycle, options.data_dir, idle=idle)

        webview.start(workers, gui="edgechromium", private_mode=True, debug=False, icon=str(APP_ICON))
        if startup_error is not None:
            raise startup_error
        return 0
    finally:
        if ui is not None:
            ui.close()
        instance.stop.set()
        # Let the wait complete before closing its Windows handle.
        time.sleep(.27)
        instance.close()
