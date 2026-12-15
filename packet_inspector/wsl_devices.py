"""WSL targets in the desktop connection menu. No SSH or distribution startup."""
from __future__ import annotations

import threading
import time

from .network_diagnostics import safe_text
from .wsl_connection import WslError


_ERRORS = {
    "relay_unreachable": "WSL 无法访问本机中转，未修改配置。",
    "relay_instance_mismatch": "WSL 连接到其他服务，未修改配置。",
    "restore_pending": "WSL 配置尚未恢复。",
    "wsl_timeout": "WSL 操作超时，请检查该发行版的运行状态。",
    "reconnect_unconfirmed": "重连结果未确认，请刷新状态后检查；待生效提醒已保留。",
}


class WslDevices:
    def __init__(self, server):
        self.server = server
        self.scanning = False
        self.next_scan = 0
        self.last_selection = None
        self.guard = threading.Lock()

    def preview(self, name=None):
        return self.server.wsl.preview(name)

    def refresh(self, force=False):
        # Listing installed Linux environments can be slow. Never hold the
        # connection-menu lock or wait on wsl.exe in the desktop HTTP handler.
        with self.guard:
            selection = self.server.wsl.selection()
            if selection == frozenset():
                self.last_selection = selection
                return
            if self.scanning or (not force and selection == self.last_selection and time.monotonic() < self.next_scan):
                return
            self.last_selection = selection
            self.scanning = True
        threading.Thread(target=self._scan, name="wsl-devices", daemon=True).start()

    def _scan(self):
        server = self.server
        try:
            server.wsl.devices(server.endpoint, server.settings["provider_routes"])
        finally:
            with self.guard:
                self.scanning = False
                self.next_scan = time.monotonic() + 15

    def targets(self):
        rows = self.server.wsl.device_rows
        if not rows:
            return []
        notices = self.server.restart_notices.snapshot()
        pending = {item["scope"] for item in notices["items"] if item["target"] == "wsl"}
        return [{**row, "kind": "wsl", "name": "WSL · " + row["distribution"],
                 "reload_required": row["distribution"] in pending,
                 "notice_revision": notices["revision"] if row["distribution"] in pending else None,
                 "pending_settings": ["wsl"] if row["distribution"] in pending else []}
                for row in rows if self.server.wsl.selected(row["distribution"])]

    def _reconnect(self, identity):
        server = self.server
        _, target, _ = server.wsl.resolve(identity)
        distribution = target["distribution"]
        before = server.restart_notices.snapshot()
        # Native restart may take a while. Keep other devices and the relay
        # available. A newer settings revision must never be acknowledged here.
        result = server.wsl.backend.reconnect(distribution, target["home"])
        if result["state"] == "reloaded" and not result.get("warning"):
            if any(item["target"] == "wsl" and item["scope"] == distribution for item in before["items"]):
                try:
                    server.restart_notices.acknowledge("wsl", before["revision"], scope=distribution)
                except ValueError as exc:
                    result["warning"] = str(exc)
            if distribution in server.connection_resume.waiting_wsl:
                server.connection_resume.schedule()
        return {"codex_reconnect": result}

    def operate(self, identity, action):
        server = self.server
        try:
            if action == "reconnect":
                details = self._reconnect(identity)
            else:
                with server.provider_guard:
                    if server.upgrade_draining or server.sharing_handover.pending:
                        raise ValueError("正在交接服务，请稍后修改接入设置。")
                    settings = server.settings
                    result = server.wsl.apply(action == "activate", server.endpoint, settings["upstream"],
                        settings["provider_routes"], lambda routes: server.save_settings(
                            {**server.settings, "provider_routes": routes}), target_id=identity,
                        retry_limit=settings["capacity_retry_max_retries"] if settings["capacity_retry_enabled"] else None)
                    if not result["targets"]:
                        problem = next(iter(result["warnings"]), {})
                        reason = problem.get("reason")
                        raise ValueError(_ERRORS.get(reason) or problem.get("detail") or reason or "接入配置未完全更新，请查看设备状态。")
                    target = result["targets"][0]
                    server._record_connection_notice({"wsl": result})
                    if target.get("migration_waiting") or target["distribution"] in server.connection_resume.waiting_wsl:
                        server.connection_resume.schedule()
                    details = {"state": "connected" if target["active"] else "disconnected",
                               "warning_count": len(result["warnings"]), "error": ""}
            return {**next((row for row in self.targets() if row["id"] == identity), {}), **details}
        except WslError as exc:
            raise ValueError(_ERRORS.get(str(exc)) or safe_text(exc.detail or str(exc), limit=500)) from None
        finally:
            self.next_scan = 0
