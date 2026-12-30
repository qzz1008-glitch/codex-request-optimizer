"""Use the HTML header as the title bar while retaining native resize borders."""
from __future__ import annotations

from collections import deque
import ctypes
from ctypes import wintypes
from functools import lru_cache
import json
import os
from threading import Timer

from .window_lifecycle import manage_webview_memory
from .window_subclass import WM_NCDESTROY, window_subclass_api


SWP_NOSIZE = 0x01
SWP_NOMOVE = 0x02
SWP_FRAMECHANGED = 0x20
WM_WINDOWPOSCHANGING = 0x46
WM_WINDOWPOSCHANGED = 0x47
WM_SYSCOMMAND = 0x0112
SC_MINIMIZE = 0xF020
SC_MAXIMIZE = 0xF030
SC_RESTORE = 0xF120
WM_NCCALCSIZE = 0x83
WM_NCHITTEST = 0x84
WM_DPICHANGED = 0x02E0
WM_WTSSESSION_CHANGE = 0x02B1
WM_SETTINGCHANGE = 0x001A
WM_DISPLAYCHANGE = 0x007E
SPI_SETWORKAREA = 0x002F
WTS_CONSOLE_CONNECT = 1
WTS_REMOTE_CONNECT = 3
WTS_SESSION_UNLOCK = 8
WTS_CURRENT_SESSION = 0xFFFFFFFF
WTS_CLIENT_PROTOCOL_TYPE = 16
WTS_PROTOCOL_RDP = 2
SPI_GETCLIENTAREAANIMATION = 0x1042
SPI_SETCLIENTAREAANIMATION = 0x1043
CLIENT_AREA_ANIMATION_BIT = 1 << 33
HTCLIENT = 1
HTTOP = 12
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


@lru_cache(maxsize=1)
def _session_api():
    wts = ctypes.WinDLL("wtsapi32", use_last_error=True)
    wts.WTSRegisterSessionNotification.argtypes = [wintypes.HWND, wintypes.DWORD]
    wts.WTSUnRegisterSessionNotification.argtypes = [wintypes.HWND]
    wts.WTSQuerySessionInformationW.argtypes = [
        wintypes.HANDLE, wintypes.DWORD, ctypes.c_int,
        ctypes.POINTER(ctypes.c_void_p), ctypes.POINTER(wintypes.DWORD)]
    wts.WTSQuerySessionInformationW.restype = wintypes.BOOL
    wts.WTSFreeMemory.argtypes = [ctypes.c_void_p]
    wts.WTSFreeMemory.restype = None
    return wts


def _is_rdp_session():
    try:
        wts = _session_api()
        data, size = ctypes.c_void_p(), wintypes.DWORD()
        if not wts.WTSQuerySessionInformationW(None, WTS_CURRENT_SESSION, WTS_CLIENT_PROTOCOL_TYPE,
                                               ctypes.byref(data), ctypes.byref(size)) or not data:
            return False
        try:
            return (size.value >= ctypes.sizeof(wintypes.WORD)
                    and wintypes.WORD.from_address(data.value).value == WTS_PROTOCOL_RDP)
        finally:
            wts.WTSFreeMemory(data)
    except (OSError, AttributeError):
        return False


def _saved_client_animations():
    """Only interpret the known eight-byte Windows desktop effects mask."""
    try:
        import winreg
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, r"Control Panel\Desktop") as key:
            mask, kind = winreg.QueryValueEx(key, "UserPreferencesMask")
    except (ImportError, OSError):
        return None
    if kind != winreg.REG_BINARY or not isinstance(mask, bytes) or len(mask) != 8:
        return None
    return bool(int.from_bytes(mask, "little") & CLIENT_AREA_ANIMATION_BIT)


def _client_animations():
    if os.name != "nt":
        return None
    enabled = wintypes.BOOL()
    if not _window_api().SystemParametersInfoW(SPI_GETCLIENTAREAANIMATION, 0, ctypes.byref(enabled), 0):
        return None
    # RDP can suppress live animations without changing the user's saved choice.
    if not enabled.value and _is_rdp_session():
        return _saved_client_animations() is True
    return bool(enabled.value)


def _watch_session(hwnd):
    """A desktop reconnect can leave both window focus and resolution unchanged."""
    try:
        wts = _session_api()
        if wts.WTSRegisterSessionNotification(hwnd, 0):  # NOTIFY_FOR_THIS_SESSION
            return wts
    except (OSError, AttributeError):
        pass  # Fall back to the page's visibility and focus notifications.
    return None


class WindowPos(ctypes.Structure):
    _fields_ = [("hwnd", wintypes.HWND), ("hwndInsertAfter", wintypes.HWND),
                ("x", ctypes.c_int), ("y", ctypes.c_int),
                ("cx", ctypes.c_int), ("cy", ctypes.c_int), ("flags", wintypes.UINT)]


@lru_cache(maxsize=1)
def _window_api():
    user = ctypes.WinDLL("user32", use_last_error=True)
    user.SystemParametersInfoW.argtypes = [wintypes.UINT, wintypes.UINT, ctypes.c_void_p, wintypes.UINT]
    user.SystemParametersInfoW.restype = wintypes.BOOL
    user.IsZoomed.argtypes = user.IsIconic.argtypes = [wintypes.HWND]
    user.IsZoomed.restype = user.IsIconic.restype = wintypes.BOOL
    user.GetWindowRect.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.RECT)]
    user.GetWindowRect.restype = wintypes.BOOL
    user.MonitorFromWindow.argtypes = [wintypes.HWND, wintypes.DWORD]
    user.MonitorFromWindow.restype = wintypes.HANDLE
    user.SendMessageW.argtypes = [wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM]
    user.SendMessageW.restype = ctypes.c_ssize_t
    user.SetWindowPos.argtypes = [wintypes.HWND, wintypes.HWND, ctypes.c_int,
                                  ctypes.c_int, ctypes.c_int, ctypes.c_int, wintypes.UINT]
    user.SetWindowPos.restype = wintypes.BOOL
    return user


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
        self._session_requests = deque(maxlen=1)
        self._enabled = False
        self._native_drag = False
        self._subclass_hwnd = None

    def _bind(self, window):
        self._window = window
        window.events.before_show += self._before_show
        window.events.maximized += self._send_state
        window.events.restored += self._send_state

    def _enable_drag_regions(self, view, event=None):
        if event is not None and not event.IsSuccess:
            return
        try:
            settings = view.CoreWebView2.Settings
            settings.IsNonClientRegionSupportEnabled = True
            self._native_drag = bool(settings.IsNonClientRegionSupportEnabled)
        except Exception:
            # The installed WebView2 runtime can be older than the bundled SDK.
            # Leave the pywebview title-bar handler enabled in that case.
            self._native_drag = False

    def _prepare_drag_regions(self):
        # This setting takes effect on navigation. Subscribe on the WinForms UI
        # thread before the first page loads, including a tray launch on about:blank.
        view = getattr(getattr(self._window.native, "browser", None), "webview", None)
        if view is None:
            return
        if view.CoreWebView2 is None:
            view.CoreWebView2InitializationCompleted += self._enable_drag_regions
        else:
            self._enable_drag_regions(view)

    def _before_show(self):
        if os.name != "nt" or self._subclass_hwnd:
            return

        self._prepare_drag_regions()
        manage_webview_memory(self._window.native, detach_unused_response_listener=True)
        # Install on the UI thread before WinForms processes its first maximize.
        user = _window_api()
        common, callback_type = window_subclass_api()
        resize_top = caption_inset = 0
        restoring = None
        normal_frame = None
        session = refresh = None

        @callback_type
        def window_proc(hwnd, message, wparam, lparam, subclass_id, _data):
            nonlocal resize_top, caption_inset, restoring, refresh, normal_frame
            if (message in (WM_DPICHANGED, WM_DISPLAYCHANGE)
                    or (message == WM_SETTINGCHANGE and wparam == SPI_SETWORKAREA)):
                normal_frame = None
            if message == WM_SYSCOMMAND and not user.IsIconic(hwnd):
                command = wparam & 0xFFF0
                if command == SC_MAXIMIZE and not user.IsZoomed(hwnd):
                    frame = wintypes.RECT()
                    monitor = user.MonitorFromWindow(hwnd, 2)
                    normal_frame = (monitor, frame) if monitor and user.GetWindowRect(hwnd, ctypes.byref(frame)) else None
                elif command == SC_RESTORE and user.IsZoomed(hwnd) and normal_frame:
                    # Windows can adjust the restore rectangle on small desktops.
                    # Correct only an explicit restore on the same display.
                    result = common.DefSubclassProc(hwnd, message, wparam, lparam)
                    saved, normal_frame = normal_frame, None
                    if (saved and not user.IsZoomed(hwnd) and not user.IsIconic(hwnd)
                            and user.MonitorFromWindow(hwnd, 2) == saved[0]):
                        original = saved[1]
                        current = wintypes.RECT()
                        if user.GetWindowRect(hwnd, ctypes.byref(current)) and bytes(current) != bytes(original):
                            user.SetWindowPos(hwnd, None, original.left, original.top,
                                              original.right - original.left, original.bottom - original.top,
                                              0x04 | 0x10)  # NOZORDER | NOACTIVATE
                    return result
            if message == WM_NCDESTROY:
                if refresh:
                    refresh.cancel()
                if session:
                    session.WTSUnRegisterSessionNotification(hwnd)
                common.RemoveWindowSubclass(hwnd, self._position_callback, subclass_id)
                self._subclass_hwnd = None
                self._enabled = False
            if ((message == WM_WTSSESSION_CHANGE and wparam in
                 (WTS_CONSOLE_CONNECT, WTS_REMOTE_CONNECT, WTS_SESSION_UNLOCK))
                    or (message == WM_SETTINGCHANGE and wparam == SPI_SETCLIENTAREAANIMATION)):
                # Let the session finish switching. Never wait for WebView2 in WndProc.
                if refresh:
                    refresh.cancel()
                refresh = Timer(0.25, self._send_state)
                refresh.daemon = True
                refresh.start()
            if message == WM_NCCALCSIZE and lparam and not user.IsIconic(hwnd):
                # Keep the native caption style for the system's window transitions,
                # but give its pixels to the HTML header. RECT comes first in NCCALCSIZE_PARAMS.
                client = wintypes.RECT.from_address(lparam)
                top, bottom = client.top, client.bottom
                common.DefSubclassProc(hwnd, message, wparam, lparam)
                # The bottom inset is the resize border without the system caption.
                # Windows maximizes with this border outside the monitor work area.
                resize_top = max(0, bottom - client.bottom)
                caption_inset = client.top - top
                client.top = top + resize_top if user.IsZoomed(hwnd) else top
                return 0
            if message == WM_WINDOWPOSCHANGED and lparam:
                pos = WindowPos.from_address(lparam)
                if (pos.flags & SWP_FRAMECHANGED and not pos.flags & SWP_NOSIZE
                        and not user.IsZoomed(hwnd) and not user.IsIconic(hwnd)):
                    restoring = pos.cx, pos.cy
                    try:
                        return common.DefSubclassProc(hwnd, message, wparam, lparam)
                    finally:
                        restoring = None
            if message == WM_WINDOWPOSCHANGING and restoring and lparam:
                # WinForms can issue a nested size request during restore that adds
                # the caption back. Ignore only that exact adjustment, never a drag.
                pos = WindowPos.from_address(lparam)
                width, height = restoring
                if (pos.flags & SWP_NOMOVE and not pos.flags & SWP_NOSIZE
                        and pos.cx == width and pos.cy == height + caption_inset):
                    pos.cy = height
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
            return result

        hwnd = int(self._window.native.Handle.ToInt64())
        self._position_callback = window_proc
        if not common.SetWindowSubclass(hwnd, window_proc, 1, 0):
            raise ctypes.WinError(ctypes.get_last_error())
        self._subclass_hwnd = hwnd
        session = _watch_session(hwnd)
        flags = SWP_FRAMECHANGED | SWP_NOSIZE | SWP_NOMOVE | 0x04 | 0x10
        if not user.SetWindowPos(hwnd, None, 0, 0, 0, 0, flags):
            raise ctypes.WinError(ctypes.get_last_error())
        self._enabled = True

        # With the top in the web view, the remaining DWM outline can be hidden
        # without changing the resize region. Older Windows versions ignore this attribute.
        set_attribute = ctypes.WinDLL("dwmapi").DwmSetWindowAttribute
        set_attribute.argtypes = [wintypes.HWND, wintypes.DWORD, ctypes.c_void_p, wintypes.DWORD]
        set_attribute.restype = ctypes.c_long
        color = wintypes.DWORD(DWMWA_COLOR_NONE)
        set_attribute(hwnd, DWMWA_BORDER_COLOR, ctypes.byref(color), ctypes.sizeof(color))

    def _request_session(self, thread_id):
        # A tray-only launch starts on about:blank. Wake the live page, or
        # let the next ready page take the latest selection through its bridge.
        self._session_requests.append(thread_id)
        try:
            self._window.evaluate_js("window.dispatchEvent(new Event('desktop-session-request')); true")
        except Exception:
            pass  # The main WebView may still be navigating.

    def take_session_request(self):
        try:
            return self._session_requests.pop()
        except IndexError:
            return None

    def window_state(self):
        return {"enabled": self._enabled,
                "nativeDrag": self._native_drag,
                "clientAnimations": _client_animations(),
                "maximized": bool(self._window and str(self._window.native.WindowState) == "Maximized")}

    def minimize_window(self):
        if self._enabled and self._subclass_hwnd:
            _window_api().SendMessageW(self._subclass_hwnd, WM_SYSCOMMAND, SC_MINIMIZE, 0)

    def toggle_maximize(self):
        if self._enabled and self._subclass_hwnd:
            user = _window_api()
            command = SC_RESTORE if user.IsZoomed(self._subclass_hwnd) else SC_MAXIMIZE
            user.SendMessageW(self._subclass_hwnd, WM_SYSCOMMAND, command, 0)
        return self.window_state()

    def close_window(self):
        if self._enabled:
            # WindowLifecycle owns closing, including the existing tray behavior.
            self._window.destroy()

    def _send_state(self):
        if self._enabled:
            try:
                self._window.evaluate_js(
                    "window.dispatchEvent(new CustomEvent('desktop-window-state', {detail:"
                    + json.dumps(self.window_state()) + "})); true")
            except Exception:
                pass  # A resize can happen while the document is reloading.
