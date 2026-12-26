"""Display changes while the optimizer stays open across Windows sessions."""
from collections import namedtuple
import ctypes
from ctypes import wintypes
from types import SimpleNamespace
import unittest
from unittest.mock import MagicMock, Mock, call, patch

from packet_inspector import window_chrome as chrome


class DisplayTests(unittest.TestCase):
    def test_tray_session_survives_main_page_startup_and_is_consumed_only_once(self):
        bridge = chrome.WindowChrome()
        bridge._window = Mock()
        bridge._window.evaluate_js.side_effect = RuntimeError("navigating")
        bridge._request_session("first")
        bridge._request_session("latest")
        self.assertEqual(bridge.take_session_request(), "latest")
        self.assertIsNone(bridge.take_session_request())
        bridge._window.evaluate_js.side_effect = None
        thread_id = "session with 'quotes'"
        bridge._request_session(thread_id)
        event = bridge._window.evaluate_js.call_args.args[0]
        self.assertIn("desktop-session-request", event)
        self.assertNotIn(thread_id, event)
        self.assertEqual(bridge.take_session_request(), thread_id)
        self.assertIsNone(bridge.take_session_request())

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
        self.enterContext(patch.object(chrome, "_is_rdp_session", return_value=False))
        with patch.object(chrome, "os", SimpleNamespace(name="nt")), patch.object(chrome, "_window_api", return_value=api):
            def query(action, size, output, flags):
                self.assertEqual(action, chrome.SPI_GETCLIENTAREAANIMATION)
                output._obj.value = int(bool(enabled))
                return enabled is not None

            api.SystemParametersInfoW.side_effect = query
            for enabled in (False, True, None):
                self.assertIs(state.window_state()["clientAnimations"], enabled)

    def test_rdp_suppression_and_return_to_console_without_restarting(self):
        state = chrome.WindowChrome()
        user, wts = Mock(), Mock()
        protocol = wintypes.WORD(0)
        self.enterContext(patch.object(chrome, "os", SimpleNamespace(name="nt")))
        self.enterContext(patch.object(chrome, "_window_api", return_value=user))
        self.enterContext(patch.object(chrome, "_session_api", return_value=wts))
        saved = self.enterContext(patch.object(chrome, "_saved_client_animations", return_value=True))

        def query(server, session, kind, output, size):
            self.assertEqual((server, session, kind), (None, 0xFFFFFFFF, 16))
            output._obj.value = ctypes.addressof(protocol)
            size._obj.value = length
            return True

        wts.WTSQuerySessionInformationW.side_effect = query
        user.SystemParametersInfoW.return_value = True  # Live BOOL stays false.
        length = ctypes.sizeof(protocol)
        self.assertIs(state.window_state()["clientAnimations"], False)
        saved.assert_not_called()
        protocol.value = 2
        for preference in (True, False, None):
            saved.return_value = preference
            self.assertIs(state.window_state()["clientAnimations"], preference is True)
        saved.return_value = True
        protocol.value = 0
        self.assertIs(state.window_state()["clientAnimations"], False)
        protocol.value, length = 2, 1
        self.assertIs(state.window_state()["clientAnimations"], False)
        wts.WTSQuerySessionInformationW.side_effect = OSError()
        self.assertIs(state.window_state()["clientAnimations"], False)
        self.assertEqual(wts.WTSFreeMemory.call_count, 6)
        self.assertEqual(saved.call_count, 3)

    def test_saved_animation_bit_requires_a_readable_known_mask(self):
        registry = MagicMock(REG_BINARY=3)
        with patch.dict("sys.modules", winreg=registry):
            for mask, kind, expected in [
                (bytes.fromhex("00000000 02000000"), 3, True),
                (bytes.fromhex("ffffffff fdffffff"), 3, False),
                (bytes(4), 3, None), (None, 3, None), (bytes(8), 1, None),
            ]:
                registry.QueryValueEx.return_value = (mask, kind)
                self.assertIs(chrome._saved_client_animations(), expected)
            registry.OpenKey.assert_called_with(registry.HKEY_CURRENT_USER, r"Control Panel\Desktop")
            registry.QueryValueEx.assert_called_with(registry.OpenKey.return_value.__enter__.return_value,
                                                     "UserPreferencesMask")
            registry.OpenKey.side_effect = PermissionError()
            self.assertIsNone(chrome._saved_client_animations())

    def install_frame(self):
        state = chrome.WindowChrome()
        state._window = Mock()
        state._window.native.Handle.ToInt64.return_value = 9
        self.user, self.common, self.session = Mock(), Mock(), Mock()
        self.user.IsZoomed.return_value = self.user.IsIconic.return_value = False
        self.enterContext(patch.object(chrome, "os", SimpleNamespace(name="nt")))
        self.enterContext(patch.object(chrome, "_window_api", return_value=self.user))
        self.enterContext(patch.object(chrome, "_is_rdp_session", return_value=False))
        self.enterContext(patch.object(chrome, "window_subclass_api", return_value=(self.common, lambda f: f)))
        self.enterContext(patch.object(chrome, "_watch_session", return_value=self.session))
        self.enterContext(patch.object(chrome.ctypes, "WinDLL", create=True))
        state._before_show()
        return state

    def test_drag_regions_are_enabled_on_webview_initialization(self):
        state = chrome.WindowChrome()
        ready = MagicMock()
        view = SimpleNamespace(CoreWebView2=None, CoreWebView2InitializationCompleted=ready)
        state._window = Mock()
        state._window.native.browser.webview = view
        self.enterContext(patch.object(chrome, "_client_animations", return_value=True))
        state._prepare_drag_regions()
        callback = ready.__iadd__.call_args.args[0]
        self.assertFalse(state.window_state()["nativeDrag"])
        settings = SimpleNamespace(IsNonClientRegionSupportEnabled=False)
        view.CoreWebView2 = SimpleNamespace(Settings=settings)
        callback(view, SimpleNamespace(IsSuccess=False))
        self.assertFalse(settings.IsNonClientRegionSupportEnabled)
        callback(view, SimpleNamespace(IsSuccess=True))
        self.assertTrue(settings.IsNonClientRegionSupportEnabled)
        self.assertTrue(state.window_state()["nativeDrag"])

    def test_drag_regions_use_existing_control_and_fall_back_on_old_runtimes(self):
        state = chrome.WindowChrome()
        state._window = Mock()
        self.enterContext(patch.object(chrome, "_client_animations", return_value=True))
        view = state._window.native.browser.webview
        view.CoreWebView2.Settings = object()  # SDK without the non-client region property.
        state._prepare_drag_regions()
        self.assertFalse(state.window_state()["nativeDrag"])
        view.CoreWebView2.Settings = SimpleNamespace(IsNonClientRegionSupportEnabled=False)
        state._prepare_drag_regions()
        self.assertTrue(state.window_state()["nativeDrag"])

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

    def test_restore_preserves_bounds_only_on_the_original_display(self):
        proc = self.install_frame()._position_callback
        self.user.MonitorFromWindow.return_value = 3

        def get_rect(hwnd, pointer):
            rect = pointer._obj
            rect.left, rect.top, rect.right, rect.bottom = bounds
            return True

        def apply_command(hwnd, message, command, lparam):
            if message == chrome.WM_SYSCOMMAND:
                self.user.IsZoomed.return_value = command == chrome.SC_MAXIMIZE
            return 0

        self.user.GetWindowRect.side_effect = get_rect
        self.common.DefSubclassProc.side_effect = apply_command
        for moved, display_changed in [(False, False), (True, False), (False, True)]:
            with self.subTest(moved=moved, display_changed=display_changed):
                self.user.SetWindowPos.reset_mock()
                self.user.MonitorFromWindow.return_value = 3
                bounds = (-1280, 20, 0, 780)
                proc(9, chrome.WM_SYSCOMMAND, chrome.SC_MAXIMIZE, 0, 1, 0)
                if moved:
                    self.user.MonitorFromWindow.return_value = 4
                if display_changed:
                    proc(9, chrome.WM_DISPLAYCHANGE, 0, 0, 1, 0)
                bounds = (-1280, 0, 0, 760)
                proc(9, chrome.WM_SYSCOMMAND, chrome.SC_RESTORE, 0, 1, 0)
                if moved or display_changed:
                    self.user.SetWindowPos.assert_not_called()
                else:
                    self.user.SetWindowPos.assert_called_once_with(9, None, -1280, 20, 1280, 760, 0x14)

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
