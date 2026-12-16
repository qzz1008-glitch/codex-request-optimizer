"""Reconcile an existing connection after startup or committed worker takeover."""
from copy import deepcopy
import json
import secrets
import threading
import time

from .network_diagnostics import safe_text
from .loopback_proxy import ProxyRepairError
from .providers import ProviderManager
from . import VERSION


RECOVERY_DELAYS = (3, 10)


class ConnectionResume:
    def __init__(self, server):
        self.server = server
        self.guard = threading.RLock()
        self.ready = False
        self.pending = not bool(server.worker_id)
        self.waiting_local = False
        self.next_migration_check = 0
        self.attempt = 0
        self.retry_at = 0
        self.current = {"id": "", "state": "pending" if self.pending else "idle", "result": {}, "error": ""}

    def status(self):
        with self.guard:
            return deepcopy(self.current)

    def schedule(self):
        with self.guard:
            self.attempt = 0
            self.retry_at = 0
            self.pending = True
            self.current = {"id": secrets.token_hex(12), "state": "pending", "result": {}, "error": ""}
            return deepcopy(self.current)

    def cancel_local(self):
        with self.guard:
            self.pending = False
            self.retry_at = 0
            self.attempt = 0
            self.waiting_local = False
            self.current = {"id": "", "state": "idle", "result": {}, "error": ""}

    def is_active(self):
        server = self.server
        if not self.ready or server.worker_state != "active" or server.upgrade_draining or server.analysis_stop.is_set():
            return False
        if not server.worker_id:
            return True
        try:
            state = json.loads((server.data_dir / "router-state.json").read_text(encoding="utf8"))
            return isinstance(state, dict) and state.get("active") == server.worker_id
        except (OSError, ValueError):
            return False

    def retry(self):
        with self.server.provider_guard:
            if not (self.server.settings["auto_detect_providers"] and self.server.connection_profile()["active"]):
                raise ValueError("当前未接入，无需同步。")
            return self.schedule()

    def diagnostics(self):
        server = self.server
        secrets = (server.settings.get("relay_token", ""), server.worker_token)

        def clean(value, depth=0):
            if depth > 12:
                return "[limit]"
            if isinstance(value, str):
                return safe_text(value, secrets, limit=24000)
            if isinstance(value, dict):
                return {str(key): clean(item, depth + 1) for key, item in list(value.items())[:64]}
            if isinstance(value, list):
                return [clean(item, depth + 1) for item in value[:500]]
            return value

        return clean({"version": 1, "application_version": VERSION, "created": time.time(),
                      "log_directory": str(server.log_dir),
                      "connection_snapshot": str(server.data_dir / "connection-resume.json"),
                      "connection": self.status(), "provider_error": server.provider_sync_error,
                      "provider_warnings": server.provider_sync_result.get("warnings", []),
                      "network": server.network_diagnostics.export()})

    def _watch_deferred(self):
        if self.waiting_local and time.monotonic() >= self.next_migration_check and self.is_active():
            self.next_migration_check = time.monotonic() + 30
            with self.server.provider_guard:
                if self.waiting_local:
                    self.schedule()

    def step(self):
        # Called by the background thread, never the HTTP/control handler.
        with self.guard:
            if self.retry_at:
                if time.monotonic() < self.retry_at:
                    return
                self.retry_at = 0
                self.pending = True
        if not self.pending:
            self._watch_deferred()
        if not self.pending or not self.is_active():
            return
        server = self.server
        with server.provider_guard:
            if not self.pending or not self.is_active():
                return
            with self.guard:
                self.pending = False
                self.attempt += 1
                self.current = {"id": self.current.get("id") or secrets.token_hex(12),
                                "state": "checking", "result": {}, "error": "",
                                "attempt": self.attempt, "max_attempts": len(RECOVERY_DELAYS) + 1}
            started = time.monotonic()
            result, error = {"active": False, "reload_required": False, "local_reload_required": False}, ""
            try:
                if server.settings["auto_detect_providers"] and server.connection_profile()["active"]:
                    provider = server.sync_providers()
                    reload_required = bool(provider.get("reload_required") or server.connection_reload_required)
                    result = {"active": True, "changed": bool(provider.get("changed")),
                              "local_reload_required": bool(provider.get("reload_required")),
                              "reload_required": reload_required, "warnings": provider.get("warnings", [])[:16],
                              "session_migration": provider.get("session_migration", {})}
                    if not server.sharing.remote:
                        try:
                            loopback = server.repair_local_loopback(codex_only=True)
                        except ProxyRepairError as exc:
                            result["loopback_proxy"] = exc.report
                            raise
                        if loopback.get("changes"):
                            result["loopback_proxy"] = loopback
                        if loopback["changed"]:
                            result.update(changed=True, local_reload_required=True, reload_required=True)
                            server.restart_notices.mark("connection")
                elif not server.settings["auto_detect_providers"] and not server.sharing.remote:
                    migration = ProviderManager(server.link, server.endpoint, server.settings["upstream"]).reconcile_sessions(
                        server.settings["provider_routes"])
                    local_changed = bool(migration["changed"])
                    local_reload = bool(migration.get("waiting_for_reload")
                                        or local_changed and not migration.get("verified_after_reload"))
                    server.provider_sync_result["warnings"] = migration["warnings"]
                    result.update(changed=local_changed, local_reload_required=local_reload,
                                  reload_required=local_reload, warnings=migration["warnings"][:16],
                                  session_migration=migration)
                    if local_reload and (local_changed or not self.waiting_local):
                        server.restart_notices.mark("connection")
            except Exception as exc:
                error = safe_text(type(exc).__name__ + ": " + str(exc), (server.settings["relay_token"],), limit=1000)
            self.waiting_local = bool(result.get("session_migration", {}).get("waiting_for_reload"))
            self.next_migration_check = time.monotonic() + 30
            result["restart_notice"] = server.restart_notices.snapshot()
            attention = bool(error or result.get("warnings"))
            with self.guard:
                delay = (RECOVERY_DELAYS[self.attempt - 1]
                         if error and self.attempt <= len(RECOVERY_DELAYS) else 0)
                self.retry_at = time.monotonic() + delay if delay else 0
                state = "recovering" if delay else "attention" if attention else "awaiting_reload" if self.waiting_local else "complete"
                self.current = {**self.current, "state": state,
                                "result": result, "error": error,
                                "retry_in_seconds": delay, "updated": time.time(),
                                "duration_ms": round((time.monotonic() - started) * 1000)}
                record = {**self.current, "worker_id": server.worker_id}
            if not self.is_active():
                return
            try:
                # One bounded snapshot; startup checks do not append a log or
                # invoke the external proxy/environment probe used by Connect.
                path = server.data_dir / "connection-resume.json"
                staging = path.with_suffix(".new")
                staging.write_text(json.dumps(record, ensure_ascii=False), encoding="utf8")
                staging.replace(path)
            except OSError:
                pass  # The live status still exposes the complete result.
