"""Tray close and explicit exit must keep their different service lifetimes."""
from __future__ import annotations

from enum import Enum
from types import SimpleNamespace
import sys
import threading
import unittest
from unittest.mock import Mock, patch

from packet_inspector.tray_panel import TrayPanel
from packet_inspector.window_lifecycle import TrayIdle, WindowLifecycle, manage_webview_memory
from tests import test_router


class TrayIdleTests(unittest.TestCase):
    def setUp(self):
        self.life = SimpleNamespace(hidden=threading.Event(), exiting=threading.Event(), closed=threading.Event(),
                                    can_hide=Mock(return_value=True))
        self.panel = SimpleNamespace(visible=False)
        self.page = Mock(return_value=True)
        self.idle = TrayIdle(self.life, self.panel, self.page)

    def check(self, now):
        with patch("packet_inspector.window_lifecycle.time.monotonic", return_value=now):
            self.idle.check()
            return self.idle.ready()

    def test_idle_worker_keeps_visible_window_without_polling_relay(self):
        self.life.exit = Mock()
        with patch.object(self.life.closed, "wait", side_effect=[False] * 10 + [True]), \
                patch("packet_inspector.desktop.local_api", side_effect=TimeoutError) as api:
            self.idle.run()
        api.assert_not_called()
        self.life.exit.assert_not_called()
        self.page.assert_not_called()
        self.assertFalse(self.idle.ready())

    def test_idle_worker_still_checks_hidden_host_after_grace_period(self):
        self.life.hidden.set()
        with patch.object(self.life.closed, "wait", side_effect=[False, False, False, True]), \
                patch("packet_inspector.window_lifecycle.time.monotonic", side_effect=[10, 69, 70]):
            self.idle.run()
        self.page.assert_called_once()
        self.assertTrue(self.idle.ready())

    def test_no_release_for_visible_minimized_or_just_hidden_window(self):
        self.assertFalse(self.check(0))
        self.assertFalse(self.check(1000))
        self.life.hidden.set()
        self.assertFalse(self.check(1001))
        self.assertFalse(self.check(1060))
        self.page.assert_not_called()
        self.assertTrue(self.check(1061))
        self.life.hidden.clear()
        self.assertFalse(self.idle.ready())

    def test_panel_only_launch_restarts_the_grace_period_on_dismiss(self):
        self.life.hidden.set()
        self.assertFalse(self.check(1))
        self.panel.visible = True
        self.assertFalse(self.check(62))
        self.panel.visible = False
        self.assertFalse(self.check(100))
        self.assertFalse(self.check(159))
        self.assertTrue(self.check(160))
        self.page.assert_called_once()
        self.life.exiting.set()
        self.assertFalse(self.idle.ready())

    def test_no_tray_busy_page_and_unavailable_page_do_not_discard_work(self):
        self.life.hidden.set()
        self.life.can_hide.side_effect = [False, True, True, True]
        self.page.side_effect = [False, RuntimeError("navigation"), True]
        for t in (0, 60, 120, 121, 180, 181):
            self.assertFalse(self.check(t))
        self.assertTrue(self.check(240))
        self.assertEqual(self.page.call_count, 3)

    def test_click_during_page_check_invalidates_old_result(self):
        self.life.hidden.set()
        self.page.side_effect = lambda: (self.idle.reset(), True)[1]
        self.assertFalse(self.check(0))
        self.assertFalse(self.check(60))
        self.page.side_effect = None
        self.assertFalse(self.check(61))
        self.assertTrue(self.check(121))


class Callbacks(list):
    def __iadd__(self, callback):
        self.append(callback)
        return self

    def __isub__(self, callback):
        self.remove(callback)
        return self


class WebViewMemoryTests(unittest.TestCase):
    def setUp(self):
        self.level = Enum("Level", ["Normal", "Low"])
        self.view = SimpleNamespace(CoreWebView2=None, CoreWebView2InitializationCompleted=Callbacks())
        self.form = SimpleNamespace(browser=SimpleNamespace(webview=self.view), Visible=False,
                                    WindowState="Normal", IsDisposed=False, Disposing=False,
                                    VisibleChanged=Callbacks(), Resize=Callbacks())

    def response_events(self):
        browser = self.form.browser
        browser.pywebview_window = SimpleNamespace(events=SimpleNamespace(response_received=Callbacks()))
        browser.on_web_resource_response = Mock()
        return Callbacks([browser.on_web_resource_response])

    def test_only_unused_response_handler_removed_on_successful_initialization(self):
        manage_webview_memory(self.form, detach_unused_response_listener=True)
        ready = self.view.CoreWebView2InitializationCompleted[0]
        responses = self.response_events()
        other = Mock()
        responses += other
        requests = Callbacks([other])
        self.view.CoreWebView2 = SimpleNamespace(WebResourceResponseReceived=responses,
                                                WebResourceRequested=requests)
        ready(self.view, SimpleNamespace(IsSuccess=False))
        self.assertEqual(len(responses), 2)
        ready(self.view, SimpleNamespace(IsSuccess=True))
        self.assertEqual(responses, [other])
        self.assertEqual(requests, [other])

    def test_existing_control_keeps_subscribers_and_tray_listener(self):
        for detach, subscribed in ((False, False), (True, True), (True, False)):
            with self.subTest(detach=detach, subscribed=subscribed):
                responses = self.response_events()
                if subscribed:
                    self.form.browser.pywebview_window.events.response_received += Mock()
                self.view.CoreWebView2 = SimpleNamespace(WebResourceResponseReceived=responses)
                manage_webview_memory(self.form, detach_unused_response_listener=detach)
                self.assertEqual(bool(responses), subscribed or not detach)

    def test_absent_response_handler_does_not_disable_hidden_window_policy(self):
        self.response_events()
        self.view.CoreWebView2 = SimpleNamespace(MemoryUsageTargetLevel=self.level.Normal,
                                                WebResourceResponseReceived=Callbacks())
        manage_webview_memory(self.form, detach_unused_response_listener=True)
        self.assertEqual(self.view.CoreWebView2.MemoryUsageTargetLevel, self.level.Low)

    def test_hidden_until_shown_then_minimized_and_restored(self):
        manage_webview_memory(self.form)
        self.assertFalse(self.form.Resize)
        core = self.view.CoreWebView2 = SimpleNamespace(MemoryUsageTargetLevel=self.level.Normal)
        self.view.CoreWebView2InitializationCompleted[0](self.view, SimpleNamespace(IsSuccess=True))
        self.assertEqual(core.MemoryUsageTargetLevel, self.level.Low)
        self.form.Visible = True
        self.form.VisibleChanged[0](self.form, None)
        self.assertEqual(core.MemoryUsageTargetLevel, self.level.Normal)
        self.form.WindowState = "Minimized"
        self.form.Resize[0](self.form, None)
        self.assertEqual(core.MemoryUsageTargetLevel, self.level.Low)
        self.form.WindowState = "Maximized"
        self.form.Resize[0](self.form, None)
        self.assertEqual(core.MemoryUsageTargetLevel, self.level.Normal)
        self.form.Visible = False
        self.form.VisibleChanged[0](self.form, None)
        self.assertEqual(core.MemoryUsageTargetLevel, self.level.Low)

    def test_existing_view_and_older_runtime(self):
        self.view.CoreWebView2 = object()
        manage_webview_memory(self.form)
        self.assertFalse(self.form.VisibleChanged)
        self.view.CoreWebView2 = SimpleNamespace(MemoryUsageTargetLevel=self.level.Normal)
        manage_webview_memory(self.form)
        self.assertEqual(self.view.CoreWebView2.MemoryUsageTargetLevel, self.level.Low)


class WindowLifecycleTests(unittest.TestCase):
    def setUp(self):
        self.window = Mock()
        self.window.events = SimpleNamespace(closing=Callbacks(), closed=Callbacks(), before_show=Callbacks())
        self.window.native = Mock(WindowState="Normal", InvokeRequired=False, IsDisposed=False, Disposing=False)
        platform = patch("packet_inspector.window_lifecycle.os", SimpleNamespace(name="nt"))
        platform.start()
        self.addCleanup(platform.stop)
        self.marked = patch("packet_inspector.window_lifecycle.window_exit_requested", return_value=False)
        self.exit_requested = self.marked.start()
        self.addCleanup(self.marked.stop)
        self.lifecycle = WindowLifecycle(self.window, lambda: True)

    def test_close_keeps_window_alive_and_open_restores_same_window(self):
        self.assertFalse(self.window.events.closing[0]())
        self.window.hide.assert_called_once()
        self.window.destroy.assert_not_called()
        self.assertFalse(self.lifecycle.closed.is_set())
        self.assertTrue(self.lifecycle.hidden.is_set())
        self.window.native.WindowState = "Minimized"
        self.lifecycle.show()
        self.window.restore.assert_called_once()
        self.window.show.assert_called_once()
        self.window.native.BringToFront.assert_called_once()
        self.window.native.Activate.assert_called_once()
        self.assertFalse(self.lifecycle.hidden.is_set())

    def test_covered_maximized_window_is_activated_without_changing_its_size(self):
        self.window.native.WindowState = "Maximized"
        calls = Mock()
        calls.attach_mock(self.window.show, "show")
        calls.attach_mock(self.window.native.BringToFront, "front")
        calls.attach_mock(self.window.native.Activate, "activate")
        self.lifecycle.show()
        self.assertEqual([call[0] for call in calls.mock_calls], ["show", "front", "activate"])
        self.window.restore.assert_not_called()
        self.assertEqual(self.window.native.WindowState, "Maximized")

    def test_show_acknowledged_only_after_native_visibility_and_activation(self):
        prepare, displayed, failed = Mock(), Mock(), Mock()
        self.window.native.Visible = False
        self.lifecycle.show(prepare=prepare, displayed=displayed, failed=failed)
        displayed.assert_not_called()
        self.window.native.Visible = True
        self.window.native.InvokeRequired = True
        with patch.dict(sys.modules, {"System": SimpleNamespace(Action=lambda fn: fn)}):
            self.lifecycle.show(prepare=prepare, displayed=displayed, failed=failed)
        displayed.assert_not_called()
        self.window.native.BeginInvoke.call_args.args[0]()
        displayed.assert_called_once()
        failed.assert_not_called()

    def test_main_navigation_failure_is_reported_and_the_next_activation_can_retry(self):
        error = RuntimeError("navigation failed")
        prepare, displayed, failed = Mock(side_effect=[error, None]), Mock(), Mock()
        self.lifecycle.show(prepare=prepare, displayed=displayed, failed=failed)
        failed.assert_called_once_with(error)
        displayed.assert_not_called()
        self.window.show.assert_not_called()
        self.lifecycle.show(prepare=prepare, displayed=displayed, failed=failed)
        displayed.assert_called_once()
        self.window.show.assert_called_once()

    def queue_show(self):
        self.window.native.InvokeRequired = True
        with patch.dict(sys.modules, {"System": SimpleNamespace(Action=lambda callback: callback)}):
            self.lifecycle.show()
        self.window.native.BeginInvoke.assert_called_once()
        self.window.show.assert_not_called()
        self.window.native.Activate.assert_not_called()
        return self.window.native.BeginInvoke.call_args.args[0]

    def test_tray_thread_queues_the_entire_restore_and_activation_on_the_ui_thread(self):
        self.window.native.WindowState = "Minimized"
        self.lifecycle.hidden.set()
        calls = Mock()
        calls.attach_mock(self.window.show, "show")
        calls.attach_mock(self.window.restore, "restore")
        calls.attach_mock(self.window.native.Activate, "activate")
        queued = self.queue_show()
        self.assertEqual(calls.mock_calls, [])
        queued()
        self.assertEqual([call[0] for call in calls.mock_calls], ["show", "restore", "activate"])
        self.assertFalse(self.lifecycle.hidden.is_set())

    def test_custom_menu_exit_and_restart_activate_the_same_main_window(self):
        panel = TrayPanel(Mock(), "http://127.0.0.1/", ".", self.lifecycle.show)

        def confirm_in_main_window(_folder, show):
            show()
            return {"ok": True}

        with patch("packet_inspector.exit_flow.request_exit", side_effect=confirm_in_main_window), \
                patch("packet_inspector.service_restart.restart_from_tray", side_effect=confirm_in_main_window):
            for action in (panel.exit_app, panel.restart_service):
                with self.subTest(action=action.__name__):
                    self.window.native.Activate.reset_mock()
                    self.assertEqual(action(), {"ok": True})
                    self.window.native.Activate.assert_called_once()
                    self.window.destroy.assert_not_called()

    def test_queued_show_does_not_reopen_an_exiting_closed_or_disposed_window(self):
        for state in ("exiting", "closed", "disposed", "disposing", "upgrade"):
            with self.subTest(state=state):
                self.window.native.BeginInvoke.reset_mock()
                queued = self.queue_show()
                if state in ("exiting", "closed"):
                    getattr(self.lifecycle, state).set()
                elif state == "upgrade":
                    self.exit_requested.return_value = True
                else:
                    setattr(self.window.native, "IsDisposed" if state == "disposed" else "Disposing", True)
                queued()
                self.window.show.assert_not_called()
                self.window.native.Activate.assert_not_called()
                self.lifecycle.exiting.clear()
                self.lifecycle.closed.clear()
                self.window.native.IsDisposed = self.window.native.Disposing = False
                self.exit_requested.return_value = False

    def test_no_tray_keeps_window_reachable_in_taskbar(self):
        self.lifecycle.can_hide = lambda: False
        self.assertFalse(self.lifecycle.on_closing())
        self.window.hide.assert_not_called()
        self.window.minimize.assert_called_once()

    def test_service_exit_closes_window_instead_of_hiding_it(self):
        self.lifecycle.exit()
        self.assertTrue(self.lifecycle.on_closing())
        self.window.destroy.assert_called_once()
        self.window.hide.assert_not_called()
        self.window.events.closed[0]()
        self.lifecycle.show()
        self.window.show.assert_not_called()

    def test_upgrade_mark_allows_graceful_close_without_touching_service(self):
        self.exit_requested.return_value = True
        self.assertTrue(self.lifecycle.on_closing())
        self.window.hide.assert_not_called()
        self.window.minimize.assert_not_called()

    def test_exit_closes_once_when_confirmation_and_health_poll_overlap(self):
        start = threading.Barrier(2)

        def exit_window():
            start.wait(1)
            self.lifecycle.exit()

        threads = [threading.Thread(target=exit_window, daemon=True) for _ in range(2)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(1)
            self.assertFalse(thread.is_alive())
        self.window.destroy.assert_called_once()
        self.lifecycle.show()
        self.window.show.assert_not_called()

    def test_exit_cancels_loading_wait_so_a_starting_window_can_upgrade(self):
        result = []
        loading = threading.Event()
        waiter = threading.Thread(target=lambda: result.append(self.lifecycle.wait_loaded(loading)), daemon=True)
        waiter.start()
        self.lifecycle.exit()
        waiter.join(1)
        self.assertFalse(waiter.is_alive())
        self.assertEqual(result, [False])

    def test_a_failed_native_close_can_be_retried(self):
        self.window.destroy.side_effect = [RuntimeError("Window not ready"), None]
        with self.assertRaises(RuntimeError):
            self.lifecycle.exit()
        self.assertFalse(self.lifecycle.exiting.is_set())
        self.lifecycle.exit()
        self.assertTrue(self.lifecycle.exiting.is_set())
        self.assertEqual(self.window.destroy.call_count, 2)

    def test_loading_wait_accepts_a_ready_page_but_not_a_closed_window(self):
        loaded = threading.Event()
        loaded.set()
        self.assertTrue(self.lifecycle.wait_loaded(loaded))
        self.window.events.closed[0]()
        self.assertFalse(self.lifecycle.wait_loaded(loaded))


class TrayServiceExitTests(unittest.TestCase):
    def test_exit_keeps_provider_configuration_and_stops_all_managed_workers(self):
        fixture = test_router.RouterTests(methodName="runTest")
        fixture.setUp()
        self.addCleanup(fixture.doCleanups)
        fixture.first.link.activate(f"http://127.0.0.1:{fixture.router.port}/v1",
                                    f"http://127.0.0.1:{fixture.upstream.server_port}")
        self.assertTrue(fixture.first.link.profile()["active"])
        previous = fixture.config.read_bytes()
        old = fixture.worker("2" * 32)
        fixture.router.state["draining"] = [old.worker_id]
        with patch("packet_inspector.router.control_worker") as control:
            self.assertEqual(fixture.api("/api/stop", {})[0], 200)
            fixture.router.shutdown()
            fixture.router.server_close()
        self.assertEqual(fixture.config.read_bytes(), previous)
        self.assertTrue(fixture.first.upgrade_draining)
        self.assertEqual({call.args[1] for call in control.call_args_list},
                         {fixture.first.worker_id, old.worker_id})
        self.assertTrue(all(call.args[2] == "stop" for call in control.call_args_list))


if __name__ == "__main__":
    unittest.main()
