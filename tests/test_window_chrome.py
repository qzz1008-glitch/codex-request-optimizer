"""Display changes while the optimizer stays open across Windows sessions."""
from collections import namedtuple
import ctypes
from ctypes import wintypes
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, call, patch

from packet_inspector import window_chrome as chrome


class DisplayTests(unittest.TestCase):
    def test_per_monitor_v2_or_platform_fallback(self):
        user = Mock()
        user.SetProcessDpiAwarenessContext.return_value = 1
        with patch.object(chrome, "os", SimpleNamespace(name="nt")), \
                patch.object(chrome.ctypes, "WinDLL", create=True, return_value=user):
            self.assertTrue(chrome.enable_per_monitor_dpi())
            user.SetProcessDpiAwarenessContext.assert_called_once_with(-4)
            user.SetProcessDpiAwarenessContext = None
            self.assertFalse(chrome.enable_per_monitor_dpi())

    def test_suggested_bounds_and_minimum_on_return_to_console(self):
        size = namedtuple("Size", "Width Height")
        form = SimpleNamespace(MinimumSize=size(1200, 720))
        window = SimpleNamespace(native=form, min_size=(1200, 720))
        user = Mock()
        user.IsIconic.return_value = user.IsZoomed.return_value = False
        for dpi, expected in [(144, (1800, 1080)), (120, (1500, 900)), (96, (1200, 720))]:
            bounds = wintypes.RECT(-2000, 20, -100, 1220)
            chrome._apply_monitor_dpi(user, 9, window, dpi, bounds)
            self.assertEqual(form.MinimumSize, expected)
            user.SetWindowPos.assert_called_with(9, None, -2000, 20, 1900, 1200, 0x14)
        for zoomed in [True, False]:
            user.IsZoomed.return_value = zoomed
            user.IsIconic.return_value = not zoomed
            user.SetWindowPos.reset_mock()
            chrome._apply_monitor_dpi(user, 9, window, 144, bounds)
            user.SetWindowPos.assert_not_called()
            self.assertEqual(form.MinimumSize, (1800, 1080))

    def test_window_state_reads_current_preference_and_distinguishes_query_failure(self):
        api = Mock()
        state = chrome.WindowChrome()
        with patch.object(chrome, "os", SimpleNamespace(name="nt")), patch.object(chrome, "_window_api", return_value=api):
            def query(action, size, output, flags):
                self.assertEqual(action, chrome.SPI_GETCLIENTAREAANIMATION)
                output._obj.value = int(bool(enabled))
                return enabled is not None

            api.SystemParametersInfoW.side_effect = query
            for enabled in (False, True, None):
                self.assertIs(state.window_state()["clientAnimations"], enabled)

    def install_frame(self):
        state = chrome.WindowChrome()
        state._window = Mock()
        state._window.native.Handle.ToInt64.return_value = 9
        self.user, self.common, self.session = Mock(), Mock(), Mock()
        self.user.IsZoomed.return_value = self.user.IsIconic.return_value = False
        self.enterContext(patch.object(chrome, "os", SimpleNamespace(name="nt")))
        self.enterContext(patch.object(chrome, "_window_api", return_value=self.user))
        self.enterContext(patch.object(chrome, "window_subclass_api", return_value=(self.common, lambda f: f)))
        self.enterContext(patch.object(chrome, "_watch_session", return_value=self.session))
        self.enterContext(patch.object(chrome.ctypes, "WinDLL", create=True))
        state._before_show()
        return state

    def test_title_bar_uses_system_transitions_and_preserves_caption_style(self):
        state = self.install_frame()
        self.user.SetWindowLongW.assert_not_called()
        state.toggle_maximize()
        self.user.IsZoomed.return_value = True
        state.toggle_maximize()
        state.minimize_window()
        self.assertEqual(self.user.SendMessageW.call_args_list, [
            call(9, chrome.WM_SYSCOMMAND, command, 0)
            for command in (chrome.SC_MAXIMIZE, chrome.SC_RESTORE, chrome.SC_MINIMIZE)
        ])

    def test_client_top_and_nested_restore_use_actual_frame_insets(self):
        proc = self.install_frame()._position_callback
        restored = chrome.WindowPos(cx=1280, cy=760, flags=chrome.SWP_FRAMECHANGED)
        nested = chrome.WindowPos(cx=1280, cy=791, flags=chrome.SWP_NOMOVE)

        def default_proc(hwnd, message, wparam, lparam):
            if message == chrome.WM_NCCALCSIZE:
                rect = wintypes.RECT.from_address(lparam)
                rect.top += 31
                rect.bottom -= 8
            elif message == chrome.WM_WINDOWPOSCHANGED:
                proc(hwnd, chrome.WM_WINDOWPOSCHANGING, 0, ctypes.addressof(nested), 1, 0)
            return 0

        self.common.DefSubclassProc.side_effect = default_proc
        for zoomed, top, expected in [(True, -8, 0), (False, 80, 80)]:
            self.user.IsZoomed.return_value = zoomed
            bounds = wintypes.RECT(-1280, top, 0, top + 760)
            proc(9, chrome.WM_NCCALCSIZE, 1, ctypes.addressof(bounds), 1, 0)
            self.assertEqual(bounds.top, expected)
        proc(9, chrome.WM_WINDOWPOSCHANGED, 0, ctypes.addressof(restored), 1, 0)
        self.assertEqual(nested.cy, 760)
        nested.cy = 791
        proc(9, chrome.WM_WINDOWPOSCHANGING, 0, ctypes.addressof(nested), 1, 0)
        self.assertEqual(nested.cy, 791, "An ordinary resize must remain untouched")

    def test_reconnection_without_focus_change_refreshes_once_and_cleans_up(self):
        state = self.install_frame()
        with patch.object(chrome, "Timer") as timer:
            proc = state._position_callback
            proc(9, chrome.WM_WTSSESSION_CHANGE, chrome.WTS_CONSOLE_CONNECT, 0, 1, 0)
            timer.assert_called_once_with(0.25, state._send_state)
            timer.return_value.start.assert_called_once()
            proc(9, chrome.WM_NCDESTROY, 0, 0, 1, 0)
            timer.return_value.cancel.assert_called_once()
            self.session.WTSUnRegisterSessionNotification.assert_called_once_with(9)
