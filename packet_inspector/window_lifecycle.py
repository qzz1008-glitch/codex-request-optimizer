"""Keep the desktop window in the tray until the service exits or upgrades it."""
from __future__ import annotations

from contextlib import contextmanager
import ctypes
from ctypes import wintypes
import hashlib
import os
from pathlib import Path
import threading
import time

from .taskbar import TaskbarAttention


EXIT_PROPERTY = "CodexRequestOptimizer.ExitWindow"


def manage_webview_memory(form, *, detach_unused_response_listener=False):
    """Configure response retention and the hidden WebView2 working set on the UI thread."""
    browser = getattr(form, "browser", None)
    view = getattr(browser, "webview", None)
    if view is None:
        return

    def ready(control, event=None):
        if event is not None and not event.IsSuccess:
            return
        core = control.CoreWebView2
        if detach_unused_response_listener:
            # pywebview subscribes during initialization even without Python listeners.
            # WebView2 then retains response buffers for repeated list refreshes.
            try:
                if len(browser.pywebview_window.events.response_received) == 0:
                    core.WebResourceResponseReceived -= browser.on_web_resource_response
            except Exception:
                # Other backend versions may not install this handler.
                pass

        try:
            current = core.MemoryUsageTargetLevel
            low, normal = type(current).Low, type(current).Normal
        except Exception:
            # Older WebView2 runtimes may not implement the SDK property.
            return

        def update(sender, _event):
            nonlocal current
            if sender.IsDisposed or sender.Disposing:
                return
            target = low if not sender.Visible or str(sender.WindowState) == "Minimized" else normal
            if target != current:
                try:
                    core.MemoryUsageTargetLevel = target
                    current = target
                except Exception:
                    # The renderer may already have exited during shutdown.
                    return

        form.VisibleChanged += update
        form.Resize += update
        update(form, None)

    if view.CoreWebView2 is None:
        view.CoreWebView2InitializationCompleted += ready
    else:
        ready(view)


def window_control_prefix(data_dir):
    identity = hashlib.sha256(str(Path(data_dir).resolve()).casefold().encode()).hexdigest()[:20]
    return "Local\\CodexPacketInspector-" + identity


@contextmanager
def window_transition(prefix):
    """Serialize window registration and wake-ups with a tray-only retirement."""
    import win32event

    gate = win32event.CreateMutex(None, False, prefix + "-transition")
    try:
        if win32event.WaitForSingleObject(gate, 5000) == win32event.WAIT_TIMEOUT:
            raise TimeoutError("等待桌面窗口切换超时。")
        try:
            yield
        finally:
            win32event.ReleaseMutex(gate)
    finally:
        gate.Close()


def request_window_exit(data_dir):
    """Signal only this optimizer frontend; the forwarding process stays alive."""
    return _signal_window(data_dir, "-exit")


def allow_window_activation():
    """Pass explicit user activation across the tray/desktop process boundary."""
    if os.name != "nt":
        return False
    user = ctypes.WinDLL("user32", use_last_error=True)
    user.AllowSetForegroundWindow.argtypes = [wintypes.DWORD]
    user.AllowSetForegroundWindow.restype = wintypes.BOOL
    return bool(user.AllowSetForegroundWindow(0xFFFFFFFF))  # ASFW_ANY


def request_main_window(data_dir):
    """Activate an existing desktop host without launching another EXE."""
    return _signal_window(data_dir, "-show")


def activate_from_tray(data_dir, *, timeout_ms=3000):
    """Wait off the tray thread for WinForms to confirm the window was shown."""
    if os.name != "nt":
        return request_main_window(data_dir)
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel.OpenEventW.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.LPCWSTR]
    kernel.OpenEventW.restype = wintypes.HANDLE
    kernel.ResetEvent.argtypes = [wintypes.HANDLE]
    kernel.WaitForSingleObject.argtypes = [wintypes.HANDLE, wintypes.DWORD]
    kernel.WaitForSingleObject.restype = wintypes.DWORD
    kernel.CloseHandle.argtypes = [wintypes.HANDLE]
    # SYNCHRONIZE | EVENT_MODIFY_STATE for the acknowledgement only. Holding the
    # show request open here would hide the desktop's exit from the retry.
    shown = kernel.OpenEventW(0x00100002, False, window_control_prefix(data_dir) + "-shown")
    if not shown:
        # Older desktop versions can only receive the original show signal.
        return request_main_window(data_dir)
    try:
        if not kernel.ResetEvent(shown):
            raise ctypes.WinError(ctypes.get_last_error())
        for _ in range(2):
            if not request_main_window(data_dir):
                return False
            status = kernel.WaitForSingleObject(shown, timeout_ms)
            if status == 0:
                return True
            if status != 0x102:  # WAIT_TIMEOUT
                raise ctypes.WinError(ctypes.get_last_error())
        if not tray_panel_host_running(data_dir):
            return False
        raise TimeoutError("主窗口未确认显示。")
    finally:
        kernel.CloseHandle(shown)


def request_tray_panel(data_dir):
    """Raise an existing panel without launching or extracting another EXE."""
    return _signal_window(data_dir, "-tray-panel")


def tray_panel_host_running(data_dir):
    """Check for the desktop host without showing either of its windows."""
    return _signal_window(data_dir, "-tray-panel", notify=False)


def tray_panel_ready(data_dir):
    """A running host may still be extracting/loading its first WebView page."""
    if os.name != "nt":
        return False
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel.OpenEventW.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.LPCWSTR]
    kernel.OpenEventW.restype = wintypes.HANDLE
    kernel.WaitForSingleObject.argtypes = [wintypes.HANDLE, wintypes.DWORD]
    kernel.WaitForSingleObject.restype = wintypes.DWORD
    kernel.CloseHandle.argtypes = [wintypes.HANDLE]
    handle = kernel.OpenEventW(0x00100000, False, window_control_prefix(data_dir) + "-tray-ready")  # SYNCHRONIZE
    if not handle:
        return False
    try:
        return kernel.WaitForSingleObject(handle, 0) == 0
    finally:
        kernel.CloseHandle(handle)


def _signal_window(data_dir, suffix, *, notify=True):
    if os.name != "nt":
        return False
    prefix = window_control_prefix(data_dir)
    with window_transition(prefix):
        return _send_window_event(prefix, suffix, notify)


def _send_window_event(prefix, suffix, notify):
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel.OpenEventW.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.LPCWSTR]
    kernel.OpenEventW.restype = wintypes.HANDLE
    kernel.SetEvent.argtypes = [wintypes.HANDLE]
    kernel.CloseHandle.argtypes = [wintypes.HANDLE]
    handle = kernel.OpenEventW(0x0002, False, prefix + suffix)
    if not handle:
        return False
    try:
        if notify and suffix == "-show":
            allow_window_activation()
        return bool(kernel.SetEvent(handle)) if notify else True
    finally:
        kernel.CloseHandle(handle)


def window_exit_requested(window):
    if os.name != "nt":
        return False
    user = ctypes.WinDLL("user32", use_last_error=True)
    user.GetPropW.argtypes = [wintypes.HWND, wintypes.LPCWSTR]
    user.GetPropW.restype = wintypes.HANDLE
    return bool(user.GetPropW(int(window.native.Handle.ToInt64()), EXIT_PROPERTY))


def mark_main_window(window, data_dir):
    """Identify only the main WinForms window. The relay and the panel have no such property."""
    user = ctypes.WinDLL("user32", use_last_error=True)
    user.SetPropW.argtypes = [wintypes.HWND, wintypes.LPCWSTR, wintypes.HANDLE]
    if not user.SetPropW(int(window.native.Handle.ToInt64()), window_control_prefix(data_dir) + "-main", 1):
        raise ctypes.WinError(ctypes.get_last_error())


def recover_hung_window(data_dir, executable, current, *, english=False):
    """Offer recovery only for a verified, persistently hung desktop process."""
    import win32api
    import win32con
    import win32event
    import win32gui
    import win32process
    from .frontend_dev import installed_profile

    profile = installed_profile(data_dir)
    pid = profile.get("pid")
    if type(pid) is not int or pid <= 0 or pid == os.getpid() or profile.get("executable") != str(executable):
        return False
    user = ctypes.WinDLL("user32", use_last_error=True)
    user.GetPropW.argtypes = [wintypes.HWND, wintypes.LPCWSTR]
    user.GetPropW.restype = wintypes.HANDLE
    user.IsHungAppWindow.argtypes = [wintypes.HWND]
    marker = window_control_prefix(data_dir) + "-main"

    def hung(hwnd):
        return (user.GetPropW(hwnd, marker) and not user.GetPropW(hwnd, EXIT_PROPERTY)
                and win32process.GetWindowThreadProcessId(hwnd)[1] == pid and user.IsHungAppWindow(hwnd))

    def collect(hwnd, matches):
        if hung(hwnd):
            matches.append(hwnd)
        return True

    matches = []
    win32gui.EnumWindows(collect, matches)
    if len(matches) != 1:
        return False
    # Keep the same process handle across confirmation, even if the PID is reused.
    access = (win32con.PROCESS_QUERY_LIMITED_INFORMATION | win32con.SYNCHRONIZE | win32con.PROCESS_TERMINATE)
    process = win32api.OpenProcess(access, False, pid)
    try:
        kernel = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel.QueryFullProcessImageNameW.argtypes = [wintypes.HANDLE, wintypes.DWORD, wintypes.LPWSTR,
                                                      ctypes.POINTER(wintypes.DWORD)]
        path = ctypes.create_unicode_buffer(32768)
        length = wintypes.DWORD(len(path))
        if not kernel.QueryFullProcessImageNameW(int(process), 0, path, ctypes.byref(length)):
            return False
        if Path(path.value).resolve() != executable or not hung(matches[0]):
            return False
        message = ("The main window is not responding. Reopen it? Unsaved changes may be lost. "
                   "Forwarding will continue." if english else
                   "主窗口持续无响应，是否关闭并重新打开？未保存的设置可能丢失。中转服务会继续运行。")
        answer = win32gui.MessageBox(0, message, "Codex Request Optimizer" if english else "Codex 请求优化器",
                                    win32con.MB_YESNO | win32con.MB_ICONWARNING | win32con.MB_DEFBUTTON2 |
                                    win32con.MB_SETFOREGROUND)
        if answer != win32con.IDYES:
            return False
        if win32event.WaitForSingleObject(process, 0) == win32event.WAIT_OBJECT_0:
            return True
        if not current() or not hung(matches[0]) or installed_profile(data_dir).get("pid") != pid:
            return False
        win32api.TerminateProcess(process, 1)
        return win32event.WaitForSingleObject(process, 3000) == win32event.WAIT_OBJECT_0
    finally:
        process.Close()


class TrayIdle:
    """Release both WebViews together after a quiet spell in the tray."""

    def __init__(self, lifecycle, panel, may_release, *, delay=60):
        self.lifecycle = lifecycle
        self.panel = panel
        self.may_release = may_release
        self.delay = delay
        self.deadline = None
        self.ticket = None

    def reset(self):
        self.deadline = None
        self.ticket = None

    def _inactive(self):
        return (self.lifecycle.hidden.is_set() and not self.panel.visible
                and not self.lifecycle.exiting.is_set() and not self.lifecycle.closed.is_set())

    def run(self):
        # Keep WebView calls off the WinForms and activation threads.
        while not self.lifecycle.closed.wait(1):
            self.check()

    def check(self):
        if not self._inactive():
            self.reset()
            return
        now = time.monotonic()
        if self.deadline is None:
            self.deadline = now + self.delay
        elif now >= self.deadline:
            self.deadline = ticket = now + self.delay
            try:
                if self.lifecycle.can_hide() and self.may_release():
                    self.ticket = ticket
            except Exception:
                # A navigating or unavailable page cannot confirm that its work is saved.
                self.ticket = None

    def ready(self):
        # A wake-up during the page check invalidates the previous deadline.
        return self.ticket is not None and self.ticket == self.deadline and self._inactive()


class WindowLifecycle:
    def __init__(self, window, can_hide):
        self.window, self.can_hide = window, can_hide
        self.exiting = threading.Event()
        self.exit_guard = threading.Lock()
        self.closed = threading.Event()
        self.hidden = threading.Event()
        self.attention = TaskbarAttention(window)
        window.events.closing += self.on_closing
        window.events.closed += self.closed.set
        window._optimizer_exit = self.exit
        window._optimizer_lifecycle = self

    def on_closing(self):
        if self.exiting.is_set() or window_exit_requested(self.window):
            return True
        if self.can_hide():
            self.window.hide()
            self.hidden.set()
        else:
            # A service started without a tray must never leave an unreachable UI.
            self.window.minimize()
        return False

    def show(self, *, prepare=None, displayed=None, failed=None):
        if self.exiting.is_set() or self.closed.is_set():
            return

        def display():
            try:
                self._show(prepare, displayed)
            except Exception as exc:
                if failed is None:
                    raise
                failed(exc)

        if os.name == "nt":
            form = self.window.native
            if form.IsDisposed or form.Disposing:
                return
            if form.InvokeRequired:
                from System import Action
                # Tray/bridge callbacks run outside the WinForms thread. Queue
                # the entire operation so restore and activation stay ordered.
                form.BeginInvoke(Action(display))
                return
        display()

    def _show(self, prepare, displayed):
        # A queued tray action must not resurrect a closing/upgrading window.
        if self.exiting.is_set() or self.closed.is_set():
            return
        form = self.window.native
        if os.name == "nt" and (form.IsDisposed or form.Disposing or window_exit_requested(self.window)):
            return
        if prepare is not None:
            prepare()
        # WinForms must show a hidden minimized form before it can restore its normal bounds.
        self.window.show()
        if str(form.WindowState) == "Minimized":
            self.window.restore()
        if os.name == "nt":
            form.BringToFront()
            form.Activate()
        self.attention.clear()
        self.hidden.clear()
        if displayed is not None and form.Visible and str(form.WindowState) != "Minimized":
            displayed()

    def wait_loaded(self, loaded, timeout=25):
        deadline = time.monotonic() + timeout
        while not self.exiting.is_set() and not self.closed.is_set():
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                return False
            if loaded.wait(min(.1, remaining)):
                return not self.exiting.is_set() and not self.closed.is_set()
        return False

    def exit(self):
        with self.exit_guard:
            if self.exiting.is_set():
                return
            self.exiting.set()
            try:
                if not self.closed.is_set():
                    self.window.destroy()
            except Exception:
                self.exiting.clear()
                raise
