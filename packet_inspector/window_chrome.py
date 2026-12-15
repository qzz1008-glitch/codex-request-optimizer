"""Use the HTML header as the title bar while retaining native resize borders."""
from __future__ import annotations

import ctypes
from ctypes import wintypes
from functools import lru_cache
import json
import os
from threading import Timer

from .window_subclass import WM_NCDESTROY, window_subclass_api


WS_CAPTION = 0x00C00000
GWL_STYLE = -16
SWP_NOSIZE = 0x01
SWP_NOMOVE = 0x02
SWP_FRAMECHANGED = 0x20
WM_WINDOWPOSCHANGING = 0x46
WM_NCCALCSIZE = 0x83
WM_NCHITTEST = 0x84
WM_DPICHANGED = 0x02E0
WM_WTSSESSION_CHANGE = 0x02B1
WM_SETTINGCHANGE = 0x001A
WTS_CONSOLE_CONNECT = 1
WTS_REMOTE_CONNECT = 3
WTS_SESSION_UNLOCK = 8
SPI_GETCLIENTAREAANIMATION = 0x1042
SPI_SETCLIENTAREAANIMATION = 0x1043
HTCLIENT = 1
HTTOP = 12
MONITOR_DEFAULTTONEAREST = 2
DWMWA_BORDER_COLOR = 34
DWMWA_COLOR_NONE = 0xFFFFFFFE


def enable_per_monitor_dpi():
    """Select the monitor's DPI before WinForms creates its UI thread."""
    if os.name != "nt":
        return False
    user = ctypes.WinDLL("user32", use_last_error=True)
    set_context = getattr(user, "SetProcessDpiAwarenessContext", None)
    if set_context is None:
        return False
    set_context.argtypes = [ctypes.c_void_p]
    set_context.restype = wintypes.BOOL
    return bool(set_context(-4))  # DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2


def _client_animations():
    if os.name != "nt":
        return None
    enabled = wintypes.BOOL()
    if _window_api().SystemParametersInfoW(SPI_GETCLIENTAREAANIMATION, 0, ctypes.byref(enabled), 0):
        return bool(enabled.value)
    return None


def _watch_session(hwnd):
    """A desktop reconnect can leave both window focus and resolution unchanged."""
    try:
        wts = ctypes.WinDLL("wtsapi32", use_last_error=True)
        wts.WTSRegisterSessionNotification.argtypes = [wintypes.HWND, wintypes.DWORD]
        wts.WTSUnRegisterSessionNotification.argtypes = [wintypes.HWND]
        if wts.WTSRegisterSessionNotification(hwnd, 0):  # NOTIFY_FOR_THIS_SESSION
            return wts
    except (OSError, AttributeError):
        pass  # Fall back to the page's visibility and focus notifications.
    return None


class WindowPos(ctypes.Structure):
    _fields_ = [("hwnd", wintypes.HWND), ("hwndInsertAfter", wintypes.HWND),
                ("x", ctypes.c_int), ("y", ctypes.c_int),
                ("cx", ctypes.c_int), ("cy", ctypes.c_int), ("flags", wintypes.UINT)]


class WindowInfo(ctypes.Structure):
    _fields_ = [("cbSize", wintypes.DWORD), ("rcWindow", wintypes.RECT), ("rcClient", wintypes.RECT),
                ("dwStyle", wintypes.DWORD), ("dwExStyle", wintypes.DWORD), ("dwWindowStatus", wintypes.DWORD),
                ("cxWindowBorders", wintypes.UINT), ("cyWindowBorders", wintypes.UINT),
                ("atomWindowType", wintypes.WORD), ("wCreatorVersion", wintypes.WORD)]


class MonitorInfo(ctypes.Structure):
    _fields_ = [("cbSize", wintypes.DWORD), ("rcMonitor", wintypes.RECT), ("rcWork", wintypes.RECT),
                ("dwFlags", wintypes.DWORD)]


@lru_cache(maxsize=1)
def _window_api():
    user = ctypes.WinDLL("user32", use_last_error=True)
    user.SystemParametersInfoW.argtypes = [wintypes.UINT, wintypes.UINT, ctypes.c_void_p, wintypes.UINT]
    user.SystemParametersInfoW.restype = wintypes.BOOL
    user.IsZoomed.argtypes = user.IsIconic.argtypes = [wintypes.HWND]
    user.IsZoomed.restype = user.IsIconic.restype = wintypes.BOOL
    user.GetWindowInfo.argtypes = [wintypes.HWND, ctypes.POINTER(WindowInfo)]
    user.GetWindowInfo.restype = wintypes.BOOL
    user.GetWindowRect.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.RECT)]
    user.GetWindowRect.restype = wintypes.BOOL
    user.GetWindowLongW.argtypes = [wintypes.HWND, ctypes.c_int]
    user.GetWindowLongW.restype = ctypes.c_long
    user.SetWindowLongW.argtypes = [wintypes.HWND, ctypes.c_int, ctypes.c_long]
    user.SetWindowLongW.restype = ctypes.c_long
    user.SetWindowPos.argtypes = [wintypes.HWND, wintypes.HWND, ctypes.c_int,
                                  ctypes.c_int, ctypes.c_int, ctypes.c_int, wintypes.UINT]
    user.SetWindowPos.restype = wintypes.BOOL
    user.MonitorFromRect.argtypes = [ctypes.POINTER(wintypes.RECT), wintypes.DWORD]
    user.MonitorFromRect.restype = wintypes.HMONITOR
    user.GetMonitorInfoW.argtypes = [wintypes.HMONITOR, ctypes.POINTER(MonitorInfo)]
    user.GetMonitorInfoW.restype = wintypes.BOOL
    return user


def _fit_maximized_window(user, hwnd, position):
    geometry_flags = SWP_NOMOVE | SWP_NOSIZE
    if position.flags & geometry_flags == geometry_flags:
        return
    info = WindowInfo(ctypes.sizeof(WindowInfo))
    if not user.GetWindowInfo(hwnd, ctypes.byref(info)) or info.dwStyle & WS_CAPTION:
        return

    frame = info.rcWindow
    if position.flags & SWP_NOMOVE:
        x, y = frame.left, frame.top
    else:
        x, y = position.x, position.y
    if position.flags & SWP_NOSIZE:
        width, height = frame.right - frame.left, frame.bottom - frame.top
    else:
        width, height = position.cx, position.cy
    proposed = wintypes.RECT(x, y, x + width, y + height)
    monitor = user.MonitorFromRect(ctypes.byref(proposed), MONITOR_DEFAULTTONEAREST)
    monitor_info = MonitorInfo(ctypes.sizeof(MonitorInfo))
    if not monitor or not user.GetMonitorInfoW(monitor, ctypes.byref(monitor_info)):
        return

    # Fit the visible client area to the work area and retain the invisible resize border.
    client, work = info.rcClient, monitor_info.rcWork
    left = work.left - (client.left - frame.left)
    top = work.top - (client.top - frame.top)
    right = work.right + (frame.right - client.right)
    bottom = work.bottom + (frame.bottom - client.bottom)
    position.x, position.y = left, top
    position.cx, position.cy = right - left, bottom - top
    position.flags &= ~geometry_flags


def _apply_monitor_dpi(user, hwnd, window, dpi, bounds):
    # Convert from the original logical minimum every time, including on a return
    # from a high-DPI remote session. Scaling the previous size accumulates errors.
    form = window.native
    minimum = form.MinimumSize
    width, height = (round(value * dpi / 96) for value in window.min_size)
    if (minimum.Width, minimum.Height) != (width, height):
        form.MinimumSize = type(minimum)(width, height)
    if not user.IsZoomed(hwnd) and not user.IsIconic(hwnd):
        user.SetWindowPos(hwnd, None, bounds.left, bounds.top, bounds.right - bounds.left,
                          bounds.bottom - bounds.top, 0x04 | 0x10)  # NOZORDER | NOACTIVATE


class WindowChrome:
    def __init__(self):
        self._window = None
        self._enabled = False
        self._subclass_hwnd = None

    def _bind(self, window):
        self._window = window
        window.events.before_show += self._before_show
        window.events.shown += self._install
        window.events.maximized += self._notify
        window.events.restored += self._notify

    def _before_show(self):
        if os.name != "nt":
            return
        if self._subclass_hwnd:
            self._install()
            return

        # Install on the UI thread before WinForms processes its first maximize.
        user = _window_api()
        common, callback_type = window_subclass_api()
        resize_top = 0
        session = refresh = None

        @callback_type
        def window_proc(hwnd, message, wparam, lparam, subclass_id, _data):
            nonlocal resize_top, refresh
            if message == WM_NCDESTROY:
                if refresh:
                    refresh.cancel()
                if session:
                    session.WTSUnRegisterSessionNotification(hwnd)
                common.RemoveWindowSubclass(hwnd, self._position_callback, subclass_id)
                self._subclass_hwnd = None
            if ((message == WM_WTSSESSION_CHANGE and wparam in
                 (WTS_CONSOLE_CONNECT, WTS_REMOTE_CONNECT, WTS_SESSION_UNLOCK))
                    or (message == WM_SETTINGCHANGE and wparam == SPI_SETCLIENTAREAANIMATION)):
                # Let the session finish switching. Never wait for WebView2 in WndProc.
                if refresh:
                    refresh.cancel()
                refresh = Timer(0.25, self._send_state)
                refresh.daemon = True
                refresh.start()
            if (message == WM_NCCALCSIZE and lparam and not user.IsIconic(hwnd)
                    and not (user.GetWindowLongW(hwnd, GWL_STYLE) & WS_CAPTION)):
                # RECT is also the first member of NCCALCSIZE_PARAMS. Keep the
                # side and bottom insets; the HTML title bar paints the top edge.
                client = wintypes.RECT.from_address(lparam)
                window_top = client.top
                common.DefSubclassProc(hwnd, message, wparam, lparam)
                if not user.IsZoomed(hwnd):
                    resize_top = client.top - window_top
                client.top = window_top
                return 0
            result = common.DefSubclassProc(hwnd, message, wparam, lparam)
            if message == WM_DPICHANGED and lparam and (wparam & 0xFFFF):
                _apply_monitor_dpi(user, hwnd, self._window, wparam & 0xFFFF,
                                   wintypes.RECT.from_address(lparam))
            if message == WM_NCHITTEST and result == HTCLIENT and resize_top > 0 and not user.IsZoomed(hwnd):
                frame = wintypes.RECT()
                if user.GetWindowRect(hwnd, ctypes.byref(frame)):
                    screen_y = ctypes.c_short((lparam >> 16) & 0xFFFF).value
                    if frame.top <= screen_y < frame.top + resize_top:
                        return HTTOP
            if message == WM_WINDOWPOSCHANGING and lparam and user.IsZoomed(hwnd) and not user.IsIconic(hwnd):
                # WinForms validates WINDOWPOS first. Apply the work area to the final proposal.
                _fit_maximized_window(user, hwnd, WindowPos.from_address(lparam))
            return result

        hwnd = int(self._window.native.Handle.ToInt64())
        self._position_callback = window_proc
        if not common.SetWindowSubclass(hwnd, window_proc, 1, 0):
            raise ctypes.WinError(ctypes.get_last_error())
        self._subclass_hwnd = hwnd
        session = _watch_session(hwnd)
        self._install(refresh_frame=True)

        # With the top in the web view, the remaining DWM outline can be hidden
        # without changing the resize region. Older Windows versions ignore this attribute.
        set_attribute = ctypes.WinDLL("dwmapi").DwmSetWindowAttribute
        set_attribute.argtypes = [wintypes.HWND, wintypes.DWORD, ctypes.c_void_p, wintypes.DWORD]
        set_attribute.restype = ctypes.c_long
        color = wintypes.DWORD(DWMWA_COLOR_NONE)
        set_attribute(hwnd, DWMWA_BORDER_COLOR, ctypes.byref(color), ctypes.sizeof(color))

    def _install(self, *, refresh_frame=False):
        if os.name != "nt":
            return
        user = _window_api()
        hwnd = int(self._window.native.Handle.ToInt64())
        style = user.GetWindowLongW(hwnd, GWL_STYLE)
        if not refresh_frame and not (style & WS_CAPTION):
            self._enabled = True
            return
        # Keep the system resize border and window commands; remove only the
        # duplicate caption. WinForms can reapply it when showing/restoring.
        if style & WS_CAPTION:
            ctypes.set_last_error(0)
            previous = user.SetWindowLongW(hwnd, GWL_STYLE, style & ~WS_CAPTION)
            if not previous and ctypes.get_last_error():
                raise ctypes.WinError(ctypes.get_last_error())
        flags = SWP_FRAMECHANGED | SWP_NOSIZE | SWP_NOMOVE | 0x04 | 0x10
        if not user.SetWindowPos(hwnd, None, 0, 0, 0, 0, flags):
            error = ctypes.get_last_error()
            if style & WS_CAPTION:
                user.SetWindowLongW(hwnd, GWL_STYLE, style)
            raise ctypes.WinError(error)
        self._enabled = True

    def window_state(self):
        return {"enabled": self._enabled,
                "clientAnimations": _client_animations(),
                "maximized": bool(self._window and str(self._window.native.WindowState) == "Maximized")}

    def minimize_window(self):
        if self._enabled:
            self._window.minimize()

    def toggle_maximize(self):
        if self._enabled:
            if self.window_state()["maximized"]:
                self._window.restore()
            else:
                self._window.maximize()
        return self.window_state()

    def close_window(self):
        if self._enabled:
            # WindowLifecycle owns closing, including the existing tray behavior.
            self._window.destroy()

    def _notify(self):
        self._install()
        self._send_state()

    def _send_state(self):
        if self._enabled:
            try:
                self._window.evaluate_js(
                    "window.dispatchEvent(new CustomEvent('desktop-window-state', {detail:"
                    + json.dumps(self.window_state()) + "})); true")
            except Exception:
                pass  # A resize can happen while the document is reloading.
