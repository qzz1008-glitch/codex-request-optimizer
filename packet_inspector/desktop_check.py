"""Native WebView2 integration checks, restricted to an isolated data directory."""
from __future__ import annotations

import ctypes
from ctypes import wintypes
import json
import time


def check_window(window, options, instance, ui):
    report = {"passed": False, "development": ui.live_reload}
    loads = [0]

    def loaded():
        loads[0] += 1

    window.events.loaded += loaded

    def wait_until(predicate, message, timeout=10):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            try:
                result = predicate()
                if result:
                    return result
            except Exception:
                pass
            time.sleep(.05)
        raise AssertionError(message)

    def state():
        return window.evaluate_js("""({
          ready: typeof state !== 'undefined' && !!state.status?.version && !document.body.dataset.desktopStartup,
          minimalHeader: !document.querySelector('#ui-refresh, #desktop-build, .brand-wordmark'),
          logoLoaded: document.querySelector('.brand svg')?.getBoundingClientRect().width > 0,
          developerSettings: !!document.getElementById('ui-development-settings'),
          reloadScript: !!document.querySelector('script[src="/__dev__/reload.js"]'),
          dialog: document.getElementById('settings-dialog')?.open
        })""")

    def ready():
        result = wait_until(lambda: state()["ready"], "status did not render")
        wait_until(lambda: window.evaluate_js("typeof connectChecking === 'undefined' || !connectChecking"),
                   "first-run connection check did not finish")
        window.evaluate_js("if(document.getElementById('connect-confirm-dialog')?.open)document.getElementById('connect-confirm-cancel').click(); true")
        return result

    def reload(action, expected=True):
        prior = loads[0]
        window.evaluate_js("setTimeout(() => {" + action + "}, 50); true")
        if expected:
            wait_until(lambda: loads[0] > prior, "native page did not reload")
            ready()
        else:
            time.sleep(.3)
            assert loads[0] == prior, "release unexpectedly reloaded"

    try:
        import win32api
        import win32con
        import win32gui

        ready()
        wait_until(lambda: window.evaluate_js("document.documentElement.classList.contains('desktop-titlebar')"),
                   "desktop title bar did not initialize")
        user = ctypes.WinDLL("user32", use_last_error=True)
        user.GetWindowLongW.argtypes = [ctypes.c_void_p, ctypes.c_int]
        user.GetWindowLongW.restype = ctypes.c_long
        user.IsZoomed.argtypes = [ctypes.c_void_p]
        user.IsZoomed.restype = wintypes.BOOL
        hwnd = int(window.native.Handle.ToInt64())

        def native_frame():
            style = user.GetWindowLongW(hwnd, -16)
            assert style & win32con.WS_CAPTION == win32con.WS_CAPTION, "window transitions lost the native frame"
            assert style & win32con.WS_THICKFRAME, "native resize border was removed"
            left, top, right, _ = win32gui.GetWindowRect(hwnd)
            # The caption style enables native transitions. Only its visible inset is removed.
            assert win32gui.ClientToScreen(hwnd, (0, 0))[1] == top, "native strip remains above the page"
            point = win32api.MAKELONG((left + right) // 2, top)
            assert win32gui.SendMessage(hwnd, win32con.WM_NCHITTEST, 0, point) == win32con.HTTOP, "top resize was lost"

        def fits_work_area():
            if not user.IsZoomed(hwnd):
                return False
            _, _, width, height = win32gui.GetClientRect(hwnd)
            visible = (*win32gui.ClientToScreen(hwnd, (0, 0)),
                       *win32gui.ClientToScreen(hwnd, (width, height)))
            work = win32api.GetMonitorInfo(win32api.MonitorFromWindow(hwnd, 2))["Work"]
            return visible == work

        native_frame()
        header = window.evaluate_js("""(() => {
          const header=document.querySelector('.app-header'),r=header.getBoundingClientRect();
          const groups=[...header.children].filter(n=>n.getBoundingClientRect().width);
          return {height:r.height,controls:!document.getElementById('window-controls').hidden,
            fits:groups.every(n=>{const b=n.getBoundingClientRect();return b.left>=r.left&&b.right<=r.right&&b.top>=r.top&&b.bottom<=r.bottom;})};
        })()""")
        assert header == {"height": 48, "controls": True, "fits": True}, header
        # WinForms records state for a hidden window without applying the native bounds.
        window.show()
        wait_until(lambda: win32gui.IsWindowVisible(hwnd), "desktop window did not show")
        normal_bounds = win32gui.GetWindowRect(hwnd)
        window.evaluate_js("document.getElementById('window-maximize').click(); true")
        wait_until(lambda: str(window.native.WindowState) == "Maximized", "maximize button did not maximize")
        wait_until(lambda: window.evaluate_js("document.documentElement.classList.contains('desktop-maximized')"),
                   "maximize icon did not update")
        wait_until(fits_work_area, "maximized window extends beyond the monitor work area")
        window.evaluate_js("document.getElementById('window-maximize').click(); true")
        wait_until(lambda: str(window.native.WindowState) == "Normal", "restore button did not restore")
        wait_until(lambda: win32gui.GetWindowRect(hwnd) == normal_bounds, "restore changed the original window bounds")
        native_frame()
        window.evaluate_js("document.getElementById('window-minimize').click(); true")
        wait_until(lambda: str(window.native.WindowState) == "Minimized", "minimize button did not minimize")
        window.restore()
        wait_until(lambda: str(window.native.WindowState) == "Normal", "window did not restore after minimize")
        native_frame()
        window.evaluate_js("document.getElementById('window-close').click(); true")
        lifecycle = window._optimizer_lifecycle
        wait_until(lambda: lifecycle.hidden.is_set() or str(window.native.WindowState) == "Minimized",
                   "close button did not use the existing tray lifecycle")
        assert not lifecycle.closed.is_set(), "close button destroyed the desktop process"
        window.restore()
        report.update(single_title_bar=True, native_resize_border=True,
                      maximized_to_work_area=True, window_buttons=True)
        attention = window._optimizer_lifecycle.attention
        assert attention.hwnd, "taskbar attention suppression was not installed"
        report["taskbar_attention_suppression"] = True
        current = state()
        assert not current["developerSettings"], "runtime developer settings still exist"
        assert current["minimalHeader"] and current["logoLoaded"]
        assert current["reloadScript"] is ui.live_reload
        window.evaluate_js("document.getElementById('settings-open').click(); true")
        wait_until(lambda: state()["dialog"], "settings did not open")
        window.evaluate_js("document.getElementById('settings-dialog').close(); true")
        reload("window.dispatchEvent(new KeyboardEvent('keydown', {key:'F5'}))", ui.live_reload)
        reload("window.dispatchEvent(new KeyboardEvent('keydown', {key:'r', ctrlKey:true}))", ui.live_reload)
        report.update(settings_open=True, minimal_header=True, shortcut_behavior=True)
        if ui.live_reload:
            if options.desktop_check_ui:
                css = ui.ui_dir / "style.css"
                original = css.read_bytes()
                try:
                    # A hidden integration-test window must still exercise the polling path.
                    window.evaluate_js("Object.defineProperty(document, 'hidden', {configurable:true, get:()=>false}); true")
                    prior = loads[0]
                    css.write_bytes(original + b"\n/* native developer refresh check */\n")
                    wait_until(lambda: loads[0] > prior, "saved frontend did not refresh")
                    ready()
                    report["automatic_refresh"] = True
                finally:
                    css.write_bytes(original)
        report["passed"] = True
    except Exception as exc:
        report["error"] = type(exc).__name__ + ": " + str(exc)
        try:
            report["ui_diagnostic"] = window.evaluate_js("""({
              notice:document.getElementById('notice')?.textContent?.slice(0,300),
              dialogs:[...document.querySelectorAll('dialog[open]')].map(n=>n.id)
            })""")
        except Exception:
            pass
    finally:
        options.desktop_check.write_text(json.dumps(report), encoding="utf8")
        getattr(window, "_optimizer_exit", window.destroy)()
