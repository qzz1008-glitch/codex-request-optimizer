"""Per-host connection ownership, bounded discovery and SSH control contracts."""
from contextlib import closing, contextmanager, redirect_stdout
import base64
import hashlib
import io
import json
import os
from pathlib import Path
import signal
import sqlite3
import stat
import struct
import subprocess
import sys
import tempfile
import threading
import time
import tomllib
import tomlkit
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, call, patch
from urllib.error import HTTPError
from urllib.request import Request, build_opener, ProxyHandler

from packet_inspector.config_link import PROVIDER
from packet_inspector.remote_connections import Connections, Host, SshControl, saved_hosts
from packet_inspector.remote_control import SCRIPT, RESULT_PREFIX
from packet_inspector.remote_relay import RemoteRelays, config_changes
from packet_inspector.session_summary import SessionSummaries
from packet_inspector.ssh_session_labels import SshSessionLabels
from packet_inspector.storage import Store
from packet_inspector.token_window import TokenWindows


def ssh_environment(**proxy):
    # Linux treats upper and lower case as separate variables, even on a Windows test host.
    clean = {k: v for k, v in os.environ.items()
             if k.lower() not in {"http_proxy", "https_proxy", "all_proxy", "no_proxy"}}
    return patch("os.environ", {**clean, **proxy})


class RemoteConnectionsTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.home = self.root / "codex"
        self.home.mkdir()
        self.ssh = self.root / "config"
        self.ssh.write_text("Host server-a\n HostName 192.0.2.1\nHost git.example\nHost *\n", encoding="utf8")
        self.rows = [{"hostId": "remote-ssh-codex-managed:a", "displayName": "Server A", "alias": "server-a"},
                     {"hostId": "remote-ssh-codex-managed:b", "hostname": "192.0.2.2", "sshPort": 2202}]
        self.catalog(self.rows)
        self.local_active = False
        self.local_calls, self.remote_calls = [], []
        self.remote_active = {row["hostId"]: False for row in self.rows}
        self.manager = Connections(self.home, self.profile, self.apply_local, transport=self.transport, ssh_config=self.ssh)
        self.addCleanup(self.manager.close)

    def catalog(self, rows, **extra):
        (self.home / ".codex-global-state.json").write_text(json.dumps({"codex-managed-remote-connections": rows, **extra}), encoding="utf8")

    def profile(self):
        return {"active": self.local_active, "can_restore": self.local_active}

    def apply_local(self, connected):
        self.local_calls.append(connected)
        self.local_active = connected
        return {"reload_required": True}

    def transport(self, host, action, origin):
        self.remote_calls.append((host.id, action))
        if action in {"activate", "restore"}:
            self.remote_active[host.id] = action == "activate"
        result = {"state": "connected" if self.remote_active[host.id] else "disconnected", "error": "",
                  "origin": "http://127.0.0.1:53111", "can_connect": True, "can_disconnect": True}
        if action == "reconnect":
            result["codex_reconnect"] = {"state": "reloaded", "error": ""}
        return result

    def settled(self):
        deadline = time.monotonic() + 2
        while time.monotonic() < deadline:
            result = self.manager.snapshot()
            if all(not row.get("busy") for row in result["targets"]):
                return {row["id"]: row for row in result["targets"]}
            time.sleep(.005)
        self.fail("Connection tasks did not settle")

    def test_only_chatgpt_servers_including_ssh_alias_for_wsl_are_discovered(self):
        (self.root / "included").write_text("Host server-c\nHost wsl-local\n", encoding="utf8")
        with self.ssh.open("a", encoding="utf8") as stream:
            stream.write("Include included\n")
        self.catalog(self.rows, **{"remote-projects": [{"hostId": "remote-ssh-discovered:server-c"}, {"hostId": "remote-ssh-discovered:wsl-local"}]})
        hosts = saved_hosts(self.home, self.ssh)
        self.assertEqual([host.destination for host in hosts], ["server-a", "192.0.2.2", "server-c", "wsl-local"])
        self.assertEqual(hosts[1].port, 2202)

    def test_only_referenced_aliases_count_towards_the_limit(self):
        self.ssh.write_text("".join(f"Host unrelated-{i}\n" for i in range(80)) + "Host wsl-local\n", encoding="utf8")
        self.catalog([])
        self.assertEqual(saved_hosts(self.home, self.ssh), [])
        identity = "remote-ssh-discovered:wsl-local"
        self.catalog([], **{"remote-projects": [{"hostId": identity}]})
        self.remote_active[identity] = False
        self.assertEqual(self.settled()[identity]["kind"], "ssh")
        for action in ("activate", "reconnect", "restore"):
            self.manager.apply([identity], action, revision=self.manager.revision)
            self.settled()
        self.assertEqual(self.remote_calls, [(identity, action) for action in (None, "activate", "reconnect", "restore")])

    def test_resume_only_uses_current_ssh_inventory(self):
        self.catalog(self.rows[:1])
        def transport(*args):
            return self.transport(*args)
        transport.needs_resume = lambda host=None: True
        self.manager.transport = transport
        self.manager.resume()
        self.settled()
        self.assertEqual(self.remote_calls, [(self.rows[0]["hostId"], None)])
        self.catalog([])
        self.manager.resume_after = 0
        self.manager.resume()
        self.assertEqual(list(self.settled()), ["local"])
        self.assertEqual(len(self.remote_calls), 1)

    def test_malformed_and_duplicate_native_entries_cannot_become_ssh_options(self):
        self.catalog([*self.rows, self.rows[0], {"hostId": "remote-ssh-codex-managed:x", "hostname": "-oProxyCommand=bad"},
                      {"hostId": "remote-ssh-codex-managed:y", "hostname": "host;bad"},
                      {"hostId": "remote-ssh-codex-managed:z", "hostname": "valid", "sshPort": True}])
        self.assertEqual(len(saved_hosts(self.home, self.ssh)), 2)

    def test_removed_hosts_cannot_be_used_for_any_action(self):
        key = self.rows[0]["hostId"]
        self.remote_active[key] = True
        self.settled()
        self.remote_calls.clear()
        self.catalog([])
        self.manager.refresh_settings()
        for action in ("activate", "restore", "reconnect"):
            with self.assertRaisesRegex(ValueError, "设备列表已变化"):
                self.manager.apply([key], action)
        self.assertEqual(list(self.settled()), ["local"])
        self.assertEqual(self.remote_calls, [])

    def test_settings_saves_coalesce_while_an_ssh_write_is_running(self):
        identity = self.rows[0]["hostId"]
        self.remote_active[identity] = True
        self.settled()
        entered, release = threading.Event(), threading.Event()
        self.addCleanup(release.set)
        revisions = []
        revision = 1

        def transport(host, action, origin):
            revisions.append((host.id, action, revision))
            if len(revisions) == 1:
                entered.set()
                release.wait(2)
            return self.transport(host, action, origin)

        self.manager.transport = transport
        self.manager.refresh_settings()
        self.assertTrue(entered.wait(1))
        for revision in (2, 3):
            self.manager.refresh_settings()
        busy = self.manager.snapshot()
        self.assertTrue(busy["watch"])
        self.assertNotIn("settings_queued", busy["targets"][1])
        self.assertEqual(revisions, [(identity, "settings", 1)])
        release.set()
        self.settled()
        self.assertEqual(revisions, [(identity, "settings", 1), (identity, "settings", 3)])
        self.assertNotIn("watch", self.manager.snapshot())

    def test_directory_changes_are_scoped_and_do_not_follow_a_disconnect(self):
        for row in self.rows:
            self.remote_active[row["hostId"]] = True
        self.settled()
        self.remote_calls.clear()
        identity = self.rows[0]["hostId"]
        self.manager.refresh_settings({identity})
        self.settled()
        self.assertEqual(self.remote_calls, [(identity, "settings")])
        entered, release = threading.Event(), threading.Event()
        self.addCleanup(release.set)

        def transport(*args):
            entered.set()
            release.wait(2)
            return self.transport(*args)

        self.manager.transport = transport
        self.manager.apply([identity], "restore")
        self.assertTrue(entered.wait(1))
        self.manager.refresh_settings({identity})
        release.set()
        self.assertEqual(self.settled()[identity]["state"], "disconnected")
        self.assertEqual(self.remote_calls, [(identity, "settings"), (identity, "restore")])

    def test_failed_settings_write_preserves_the_last_confirmed_notice(self):
        first, second = (row["hostId"] for row in self.rows)

        def transport(host, action, origin):
            if action == "settings" and host.id == first:
                raise ValueError("SSH unavailable")
            pending = (host.id == first) if action is None else True
            return {"state": "connected", "reload_required": pending,
                    "pending_settings": ["capacity_retry"] if pending else []}

        self.manager.transport = transport
        self.assertFalse(self.settled()[second]["reload_required"])
        self.manager.refresh_settings()
        result = self.settled()
        self.assertEqual(result[first]["error"], "SSH unavailable")
        self.assertEqual(result[first]["pending_settings"], ["capacity_retry"])
        self.assertTrue(result[first]["reload_required"])
        self.assertTrue(result[second]["reload_required"])

    def test_unreadable_catalog_blocks_old_routes_and_refresh_recovers(self):
        def transport(*args):
            return self.transport(*args)
        available = []
        transport.set_hosts = lambda hosts: available.append([host.id for host in hosts])
        self.manager.transport = transport
        self.settled()
        self.remote_calls.clear()
        (self.home / ".codex-global-state.json").write_text("{", encoding="utf8")
        broken = self.manager.snapshot(refresh=True)
        self.assertTrue(broken["error"])
        self.assertEqual([row["id"] for row in broken["targets"]], ["local"])
        self.assertEqual(available[-1], [])
        self.assertFalse(self.remote_calls)
        self.catalog(self.rows[:1])
        self.settled()
        self.assertEqual(available[-1], [self.rows[0]["hostId"]])

    def test_waiting_action_skips_host_changed_in_chatgpt(self):
        self.settled()
        key = self.rows[0]["hostId"]
        self.remote_calls.clear()
        self.manager.slots = threading.Semaphore(0)
        self.manager.apply([key], "activate")
        previous = self.manager.entries[key]
        self.catalog([{**self.rows[0], "alias": "moved"}])
        self.manager.slots.release()
        deadline = time.monotonic() + 2
        while previous.get("busy") and time.monotonic() < deadline:
            time.sleep(.005)
        self.assertFalse(previous.get("busy"))
        self.assertFalse(self.remote_calls)
        self.assertEqual(self.manager.entries[key]["host"].destination, "moved")

    def test_alias_options_and_explicit_identity_match_native_ssh_resolution(self):
        self.rows[0].update(sshPort=9999, identity="ignored-with-alias")
        self.rows[1]["identity"] = "~/.ssh/remote-key"
        self.catalog(self.rows)
        hosts = saved_hosts(self.home, self.ssh)
        self.assertEqual((hosts[0].port, hosts[0].identity), (None, None))
        self.assertEqual((hosts[1].port, hosts[1].identity), (2202, "~/.ssh/remote-key"))

    def test_probes_do_not_block_or_change_configs_and_are_cached(self):
        release, entered = threading.Event(), threading.Event()
        self.addCleanup(release.set)
        def blocked(*args):
            entered.set();release.wait(2)
            return self.transport(*args)
        self.manager.transport = blocked
        started = time.monotonic()
        result = self.manager.snapshot()
        self.assertLess(time.monotonic() - started, .2)
        self.assertTrue(entered.wait(.5))
        self.assertEqual(self.local_calls, [])
        self.assertTrue(any(row.get("busy") for row in result["targets"]))
        release.set();self.settled()
        count = len(self.remote_calls)
        self.settled();self.settled()
        self.assertEqual(len(self.remote_calls), count)
        self.assertTrue(all(action is None for _, action in self.remote_calls))

    def test_one_host_does_not_change_local_or_other_hosts(self):
        self.settled();self.remote_calls.clear()
        identity = self.rows[0]["hostId"]
        result = self.manager.apply([identity], "activate")
        values = self.settled()
        self.assertEqual(values[identity]["state"], "connected")
        self.assertEqual(values[self.rows[1]["hostId"]]["state"], "disconnected")
        self.assertEqual(self.local_calls, [])
        self.assertEqual(self.remote_calls, [(identity, "activate")])
        self.assertEqual(result["accepted"][identity], values[identity]["operation_id"])
        self.assertNotIn("origin", values[identity])

    def test_busy_host_blocks_only_its_own_scope(self):
        self.settled()
        release, entered = threading.Event(), threading.Event()
        self.addCleanup(release.set)
        original = self.transport
        def blocked(host, action, origin):
            if host.id == self.rows[0]["hostId"] and action:
                entered.set();release.wait(2)
            return original(host, action, origin)
        self.manager.transport = blocked
        self.manager.apply([self.rows[0]["hostId"]], "activate")
        self.assertTrue(entered.wait(.5))
        with self.assertRaises(ValueError):
            self.manager.apply(["local", self.rows[0]["hostId"]], "activate")
        self.assertEqual(self.local_calls, [])
        self.manager.apply(["local", self.rows[1]["hostId"]], "activate")
        release.set()
        values = self.settled()
        self.assertEqual(self.local_calls, [True])
        self.assertTrue(all(row["state"] == "connected" for row in values.values()))

    def test_bulk_partial_failure_keeps_successful_devices_and_allows_independent_restore(self):
        self.settled()
        original = self.transport
        def partly_fails(host, action, origin):
            if host.id == self.rows[1]["hostId"] and action:
                raise ValueError("SSH failed")
            return original(host, action, origin)
        self.manager.transport = partly_fails
        self.manager.apply(["local", *(row["hostId"] for row in self.rows)], "activate")
        values = self.settled()
        self.assertEqual([values[key]["state"] for key in values], ["connected", "connected", "error"])
        self.assertEqual(self.local_calls, [True])
        self.manager.apply([self.rows[0]["hostId"]], "restore")
        self.assertEqual(self.settled()[self.rows[0]["hostId"]]["state"], "disconnected")
        self.assertTrue(self.local_active)

    def test_stale_unknown_duplicate_or_busy_scope_is_rejected_before_any_write(self):
        self.settled()
        for identities in [["local", "gone"], ["local", "local"], [], [1]]:
            with self.subTest(identities=identities), self.assertRaises(ValueError):
                self.manager.apply(identities, "activate")
        self.assertEqual(self.local_calls, [])
        self.catalog([])
        with self.assertRaises(ValueError):
            self.manager.apply(["local", self.rows[0]["hostId"]], "activate")
        self.assertEqual(self.local_calls, [])

    def test_local_uses_existing_reconciliation_even_if_primary_config_already_matches(self):
        self.settled();self.manager.apply(["local"], "restore");self.settled()
        self.assertEqual(self.local_calls, [False])
        self.manager.close()
        with self.assertRaises(ValueError):
            self.manager.apply(["local"], "activate")

    def test_local_action_errors_survive_fresh_profile_reads(self):
        self.settled()
        def fail(_connected):
            raise ValueError("Local configuration is read-only")
        self.manager.local_apply = fail
        self.manager.apply(["local"], "activate")
        self.assertEqual(self.settled()["local"]["error"], "Local configuration is read-only")
        self.assertTrue(self.settled()["local"]["error"])

    def test_confirmation_revision_rejects_a_replaced_host_with_the_same_id(self):
        self.settled();revision = self.manager.snapshot()["revision"]
        self.rows[0]["alias"] = "replacement-server"
        self.catalog(self.rows)
        with self.assertRaisesRegex(ValueError, "影响范围"):
            self.manager.apply(["local", self.rows[0]["hostId"]], "activate", revision=revision)
        self.assertEqual(self.local_calls, [])

    def test_ssh_account_edit_refreshes_status_and_invalidates_old_confirmation(self):
        users = self.root / "users.conf"
        users.write_text("Host server-a\n User root\n", encoding="utf8")
        with self.ssh.open("a", encoding="utf8") as stream:
            stream.write("Include users.conf\n")
        self.settled()
        old_revision = self.manager.snapshot()["revision"]
        self.remote_calls.clear()
        users.write_text("Host server-a\n User codex-personal\n", encoding="utf8")
        identity = self.rows[0]["hostId"]
        with self.assertRaisesRegex(ValueError, "影响范围"):
            self.manager.apply([identity], "activate", revision=old_revision)
        self.settled()
        self.assertIn((identity, None), self.remote_calls)
        self.assertTrue(all(action is None for _, action in self.remote_calls))

    def test_port_hint_survives_restart_without_caching_relay_capabilities(self):
        cache = self.root / "cache" / "remote-connections.json"
        self.manager.cache_path = cache
        self.settled()
        self.assertIn("53111", cache.read_text())
        following = Connections(self.home, self.profile, self.apply_local, transport=self.transport,
                                ssh_config=self.ssh, cache_path=cache)
        self.addCleanup(following.close)
        with following.guard:
            following._discover()
            self.assertEqual(following.entries[self.rows[0]["hostId"]]["origin"], "http://127.0.0.1:53111")
        self.assertNotIn("/relay/", cache.read_text())

    def test_corrupt_catalog_remains_an_explicit_error(self):
        (self.home / ".codex-global-state.json").write_text("{", encoding="utf8")
        value = self.manager.snapshot()
        self.assertTrue(value["error"])
        self.assertEqual(value["targets"][0]["id"], "local")
        with self.assertRaises(ValueError):
            self.manager.apply(["local"], "activate")

    def test_ssh_uses_fixed_remote_command_batch_auth_and_no_shell(self):
        value = RESULT_PREFIX + json.dumps({"home": "/root/.codex", "uid": 0, "files": {"config.toml": None}})
        result = SimpleNamespace(returncode=0, stdout=("banner\n" + value).encode(), stderr=b"")
        with patch("packet_inspector.remote_connections.shutil.which", return_value="ssh"), \
             patch("packet_inspector.remote_connections.subprocess.run", return_value=result) as run:
            self.assertEqual(SshControl()(Host("id", "name", "root@host", 2202), "tunnel_snapshot")["home"], "/root/.codex")
        args, kwargs = run.call_args
        self.assertEqual(args[0][-3:], ["--", "root@host", "exec \"${SHELL:-/bin/sh}\" -lc 'cd / && exec python3 -I -'"])
        self.assertIn("BatchMode=yes", args[0])
        self.assertIn("StrictHostKeyChecking=yes", args[0])
        self.assertIn("ControlPath=none", args[0])
        self.assertNotIn("shell", kwargs)
        self.assertIn(b'"action": "tunnel_snapshot"', kwargs["input"])
        self.assertEqual(kwargs["timeout"], 90)

    def test_ssh_timeout_never_replays_uncertain_config_changes(self):
        with patch("packet_inspector.remote_connections.shutil.which", return_value="ssh"), \
             patch("packet_inspector.remote_connections.subprocess.run", side_effect=subprocess.TimeoutExpired("ssh", 90)) as run:
            with self.assertRaisesRegex(ValueError, "未确认"):
                SshControl()(Host("id", "name", "host"), "activate")
        self.assertEqual(run.call_count, 1)

    def test_reconnect_targets_one_remote_without_changing_provider_or_local_state(self):
        identity = self.rows[0]["hostId"]
        self.remote_active[identity] = True
        self.settled()
        self.remote_calls.clear()
        self.manager.apply([identity], "reconnect")
        result = self.settled()[identity]
        self.assertEqual(result["state"], "connected")
        self.assertEqual(result["codex_reconnect"]["state"], "reloaded")
        self.assertEqual(self.remote_calls, [(identity, "reconnect")])
        self.assertEqual(self.local_calls, [])
        self.assertTrue(self.remote_active[identity])

    def test_reconnect_rejects_local_and_bulk_operations(self):
        self.settled()
        self.remote_calls.clear()
        for identities in (["local"], [row["hostId"] for row in self.rows]):
            with self.assertRaisesRegex(ValueError, "一台服务器"):
                self.manager.apply(identities, "reconnect")
        self.assertEqual(self.remote_calls, [])
        self.assertEqual(self.local_calls, [])

    def test_reconnect_failure_is_only_retained_for_the_same_remote_account(self):
        identity = self.rows[0]["hostId"]
        account = "root"

        def transport(host, action, origin):
            result = self.transport(host, action, origin)
            result["account_key"] = account
            if action == "reconnect":
                result["codex_reconnect"] = {"state": "unconfirmed", "error": "Old account could not reload"}
            return result

        self.manager.transport = transport
        self.settled()
        self.manager.apply([identity], "reconnect")
        self.settled()
        self.manager.snapshot(refresh=True)
        self.assertEqual(self.settled()[identity]["codex_reconnect"]["state"], "unconfirmed")
        account = "codex-personal"
        self.manager.snapshot(refresh=True)
        result = self.settled()[identity]
        self.assertNotIn("codex_reconnect", result)
        self.assertNotIn("account_key", result)

    def test_reconnect_transport_failure_is_unconfirmed_and_keeps_provider_state(self):
        identity = self.rows[0]["hostId"]
        self.remote_active[identity] = True
        self.settled()
        self.manager.entries[identity]["reload_required"] = True
        self.manager.transport = lambda *_: (_ for _ in ()).throw(ValueError("SSH result unknown"))
        self.manager.apply([identity], "reconnect")
        result = self.settled()[identity]
        self.assertEqual(result["state"], "connected")
        self.assertTrue(result["reload_required"])
        self.assertEqual(result["codex_reconnect"]["state"], "unconfirmed")
        self.assertIn("SSH result unknown", result["codex_reconnect"]["error"])


class RemoteScriptTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory();self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        (self.root / "config.toml").write_text('openai_base_url="http://127.0.0.1:53111/relay/secret/p/one"\n', encoding="utf8")
        self.status = {"version": "test", "connection_policy": 1,
                       "profile": {"config_path": str(self.root / "config.toml"), "active": False, "can_restore": False}}
        self.calls = []
        self.native = False
        self.native_mode = "ready"
        self.native_calls = []
        self.native_cli = self.root / "native-codex"
        self.launcher = self.native_cli
        self.native_cli.write_text("fixture", encoding="utf8")
        self.socket = self.root / "app-server-control" / "control.sock"
        self.writer_before = lambda *_: False

    def execute(self, action=None, **options):
        test = self
        class Response(io.BytesIO):
            def __enter__(self): return self
            def __exit__(self, *args): self.close()
        class Opener:
            def open(self, request, **kwargs):
                test.calls.append((request.full_url, request.data))
                if request.data:
                    body = json.loads(request.data)
                    if request.full_url.endswith("/api/restart-notice"):
                        test.assertEqual(body, {"target": "chatgpt", "revision": test.status["restart_notice"]["revision"]})
                        test.status["restart_notice"]["revision"] += 1
                        test.status["restart_notice"]["items"] = [item for item in test.status["restart_notice"]["items"] if item["target"] != "chatgpt"]
                        return Response(json.dumps(test.status["restart_notice"]).encode())
                    test.status["profile"].update(active=body["action"] == "activate", can_restore=True)
                    return Response(json.dumps({"reload_required": True}).encode())
                return Response(json.dumps(test.status).encode())
        def native_run(args, **kwargs):
            self.native_calls.append((args, kwargs))
            action = args[-1]
            if action == "version" and self.native_mode == "status-error":
                return SimpleNamespace(returncode=2, stdout=b"", stderr=b"secret configuration detail")
            if action == "restart":
                if self.native_mode == "timeout":
                    raise subprocess.TimeoutExpired(args, 120)
                if self.native_mode == "failure":
                    return SimpleNamespace(returncode=1, stdout=b"", stderr=b"native restart denied")
                if self.native_mode in {"notice-changed", "changed"}:
                    self.status["restart_notice"]["revision"] += 1
                if self.native_mode in {"config-changed", "changed"}:
                    with (self.root / "config.toml").open("a") as stream:
                        stream.write('# changed while restarting\n')
                if self.native_mode == "dotenv-changed":
                    (self.root / ".env").write_bytes(b"NO_PROXY=changed.example\n")
            restart_started = any(call[0][-1] == "restart" for call in self.native_calls)
            ready = self.native_mode != "not-started" and not (self.native_mode == "not-ready" and restart_started)
            changed_socket = self.native_mode == "socket-changed" and len(self.native_calls) == 2
            socket = self.root.parent / "other-home.sock" if self.native_mode == "wrong-home" or changed_socket else self.socket
            value = {"status": "restarted" if action == "restart" else "running" if ready else "notRunning",
                     "managedCodexPath": str(self.native_cli), "socketPath": str(socket), "appServerVersion": "0.169.0"}
            if self.native_mode not in {"unmanaged", "socket-changed"} and not (
                    self.native_mode == "unmanaged-after-restart" and action == "version" and restart_started):
                value["backend"] = "pid"
            return SimpleNamespace(returncode=0, stdout=json.dumps(value).encode(), stderr=b"")
        original_resolve = Path.resolve
        original_stat = Path.stat
        def resolve_path(path, *args, **kwargs):
            if path == self.socket and self.native_mode == "linked-socket":
                return self.root.parent / "native-runtime.sock"
            return original_resolve(path, *args, **kwargs)
        def stat_path(path, *args, **kwargs):
            if path == self.socket:
                mode = stat.S_IFREG if self.native_mode == "regular-file" else stat.S_IFSOCK
                uid = 1001 if self.native_mode == "wrong-owner" else 1000
                return SimpleNamespace(st_mode=mode, st_uid=uid)
            return original_stat(path, *args, **kwargs)
        output = io.StringIO()
        def execute_worker(source, scope):
            exec(source, scope)
            scope["linux_writer_before"] = self.writer_before

        fixture_lock = SimpleNamespace(flock=lambda *_: None, LOCK_EX=1, LOCK_NB=2)
        with patch.dict(sys.modules, {"fcntl": fixture_lock}), patch("os.O_NOFOLLOW", 0, create=True), \
             patch.dict("os.environ", {"CODEX_HOME": str(self.root)}), \
             patch("os.getuid", return_value=1000, create=True), \
             patch("pathlib.Path.home", return_value=self.root), \
             patch("pathlib.Path.resolve", new=resolve_path), \
             patch("pathlib.Path.stat", new=stat_path), \
             patch("shutil.which", return_value=str(self.launcher) if self.native else None), \
             patch("subprocess.run", side_effect=native_run), \
             patch("urllib.request.build_opener", return_value=Opener()) as build, redirect_stdout(output):
            exec("INPUT = " + repr(json.dumps({"action": action, **options})) + "\n" + SCRIPT, {"exec": execute_worker})
        if action == "tunnel_reconnect":
            build.assert_not_called()
        else:
            self.assertEqual(build.call_args.args[0].proxies, {})
        self.assertNotIn("secret", output.getvalue())
        return json.loads(output.getvalue().split(RESULT_PREFIX)[-1])

    def test_read_only_probe_and_restore_reconcile_remote_saved_intent(self):
        self.assertEqual(self.execute()["state"], "disconnected")
        self.assertFalse(any(body for _, body in self.calls))
        self.calls.clear();self.execute("restore")
        self.assertTrue(any(body for _, body in self.calls))

    def test_action_reuses_remote_api_and_reports_reload(self):
        result = self.execute("activate")
        self.assertEqual(result["state"], "connected")
        self.assertTrue(result["reload_required"])
        writes = [(url, json.loads(body)) for url, body in self.calls if body]
        self.assertEqual(writes, [("http://127.0.0.1:53111/api/link", {"action": "activate"})])
        self.assertNotIn("/relay/", result["origin"])

    def test_wrong_codex_home_or_unrelated_service_is_never_modified(self):
        self.status["profile"]["config_path"] = str(self.root / "another.toml")
        self.assertEqual(self.execute("activate")["state"], "error")
        self.assertFalse(any(body for _, body in self.calls))

    def enable_native(self):
        self.native = True
        self.status["profile"]["active"] = True
        self.status["restart_notice"] = {"revision": 4, "error": "", "items": [
            {"key": "connection", "target": "chatgpt", "scope": ""},
            {"key": "wsl", "target": "wsl", "scope": "distribution"}]}

    @contextmanager
    def ssh_app_server(self, *, invalid=None, exits=True, replacement=True, signals_to_exit=1):
        self.enable_native()
        self.native_mode = "unmanaged"
        self.socket.parent.mkdir(exist_ok=True)
        self.socket.touch()
        old_pid, new_pid = 2100, 2200
        peer_pid = old_pid
        peer_checks = 0
        proc = Path("/proc")
        original_open = Path.open
        original_stat = Path.stat
        running_binary = self.root / "desktop-codex"
        replacement_binary = self.root / "updated-codex"
        running_binary.touch()
        replacement_binary.touch()
        home = self.root.parent if invalid == "home" else self.root
        cmdline = b"codex\0-c\0features.code_mode_host=true\0app-server\0--listen\0unix://\0"
        samples = {
            "cmdline": cmdline.replace(b"unix://", b"stdio://") if invalid == "transport" else cmdline,
            "environ": b"CODEX_HOME=" + str(home).encode("utf-8") + b"\0",
            "status": "SigCgt:\t1\n" if invalid == "signal" else f"SigCgt:\t{1 << (signal.SIGTERM - 1):x}\n",
        }

        def open_path(path, *args, **kwargs):
            if path.parent.parent == proc:
                value = samples[path.name]
                return io.StringIO(value) if isinstance(value, str) else io.BytesIO(value)
            return original_open(path, *args, **kwargs)

        def stat_path(path, *args, **kwargs):
            if path.name == "exe" and path.parent.parent == proc:
                image_changed = invalid == "image" and len(self.native_calls) == 2
                path = replacement_binary if path.parent.name == str(new_pid) or image_changed else running_binary
            return original_stat(path, *args, **kwargs)

        class Peer:
            def __enter__(self): return self
            def __exit__(self, *args): pass
            def settimeout(self, timeout): pass
            def connect(self, address):
                if peer_pid is None:
                    raise ConnectionRefusedError()
            def getsockopt(self, *args):
                nonlocal peer_checks
                peer_checks += 1
                pid = new_pid if invalid == "changed" and peer_checks > 1 else peer_pid
                return struct.pack("iII", pid, 1001 if invalid == "uid" else 1000, 1000)
            def sendall(self, data): pass
            def makefile(self, mode):
                return io.BytesIO(b"HTTP/1.1 101 Switching Protocols\r\n\r\n")
            def recv(self, size): return b"\x88\x00"

        signals = 0

        def stop_backend(*args):
            nonlocal peer_pid, signals
            signals += 1
            if exits and signals == signals_to_exit:
                peer_pid = new_pid if replacement else None

        send_signal = Mock(side_effect=stop_backend)
        closed_fds = Mock()
        poller = Mock()
        poller.poll.side_effect = lambda _: [(old_pid + 10000, 1)] if peer_pid != old_pid else []
        with (
            patch("pathlib.Path.open", new=open_path),
            patch("pathlib.Path.stat", new=stat_path),
            patch("os.pidfd_open", side_effect=lambda pid: pid + 10000, create=True),
            patch("os.close", closed_fds),
            patch("select.poll", return_value=poller, create=True),
            patch("select.POLLIN", 1, create=True),
            patch("signal.pidfd_send_signal", send_signal, create=True),
            patch("socket.socket", return_value=Peer()),
            patch("socket.AF_UNIX", 1, create=True),
            patch("socket.SO_PEERCRED", 17, create=True),
        ):
            yield send_signal, closed_fds

    def test_native_reconnect_verifies_ready_then_acknowledges_only_current_account(self):
        self.enable_native()
        result = self.execute("reconnect")
        self.assertEqual(result["state"], "connected")
        self.assertEqual(result["codex_reconnect"]["state"], "reloaded")
        self.assertFalse(result["reload_required"])
        self.assertEqual([args[-1] for args, _ in self.native_calls], ["version", "restart", "version"])
        for args, options in self.native_calls:
            self.assertEqual(args[:4], [str(self.native_cli), "app-server", "daemon", args[-1]])
            self.assertEqual(options["env"]["CODEX_HOME"], str(self.root))
        writes = [(url, json.loads(body)) for url, body in self.calls if body]
        self.assertEqual(writes, [("http://127.0.0.1:53111/api/restart-notice", {"target": "chatgpt", "revision": 4})])
        self.assertEqual(self.status["restart_notice"]["items"][0]["target"], "wsl")

    def reconnect_active(self, **options):
        expected = {"config.toml": hashlib.sha256((self.root / "config.toml").read_bytes()).hexdigest()}
        return self.execute("tunnel_reconnect", home=str(self.root.resolve()), uid=1000,
                            loopback=True, expected=expected, **options)

    def test_managed_daemon_restarts_through_ssh_launcher_with_its_existing_exclusions(self):
        self.enable_native()
        self.launcher = self.root / "user-bin" / "codex"
        with ssh_environment(http_proxy="http://secret@proxy.example:8080",
                             NO_PROXY="upper.example,10.0.0.0/8", no_proxy="127.0.0.1,lower.example"):
            result = self.reconnect_active()
            self.assertEqual(os.environ["NO_PROXY"], "upper.example,10.0.0.0/8")
        self.assertEqual(result["state"], "reloaded")
        self.assertTrue(result["loopback_changed"])
        self.assertEqual([args[-1] for args, _ in self.native_calls], ["version", "restart", "version"])
        for args, kwargs in self.native_calls:
            self.assertEqual(args[0], str(self.launcher))
            self.assertEqual(kwargs["env"]["NO_PROXY"], "upper.example,10.0.0.0/8,127.0.0.1")
            self.assertEqual(kwargs["env"]["no_proxy"], "127.0.0.1,lower.example")
            self.assertEqual(kwargs["env"]["http_proxy"], "http://secret@proxy.example:8080")
        guard = (self.root / ".env").read_bytes()
        self.assertNotIn(b"secret", guard)
        self.assertIn(b"NO_PROXY=", guard)
        self.assertNotIn(b"no_proxy=", guard)

    def test_ordinary_ssh_replacement_receives_persistent_lowercase_rule_before_exit(self):
        original = b"all_proxy=http://proxy.invalid\nno_proxy=corp.invalid\n"
        dotenv = self.root / ".env"
        dotenv.write_bytes(original)
        with ssh_environment(), self.ssh_app_server() as (signal_server, _):
            result = self.reconnect_active(provider_aliases=["openai"])
            signal_server.assert_called_once_with(12100, signal.SIGTERM)
        self.assertEqual(result["state"], "reloaded")
        self.assertTrue(dotenv.read_bytes().startswith(original))
        self.assertIn(b"127.0.0.1", dotenv.read_bytes())
        self.assertTrue(all("NO_PROXY" not in opts["env"] for _, opts in self.native_calls))

    def test_proxy_edit_during_restart_prevents_acknowledgement(self):
        self.enable_native()
        self.native_mode = "dotenv-changed"
        with ssh_environment(HTTPS_PROXY="http://proxy.invalid"):
            result = self.reconnect_active()
        self.assertTrue(result["warning"])
        self.assertEqual((self.root / ".env").read_bytes(), b"NO_PROXY=changed.example\n")

    def test_detects_native_socket_link_to_runtime_directory(self):
        self.enable_native()
        self.native_mode = "linked-socket"
        result = self.execute()
        self.assertTrue(result["codex_restart"]["supported"])
        self.assertTrue(result["reload_required"])
        self.assertEqual([args[-1] for args, _ in self.native_calls], ["version"])

    def test_unverified_app_server_never_offers_or_attempts_restart(self):
        self.enable_native()
        self.native_mode = "unmanaged"
        probe = self.execute()
        self.assertFalse(probe["codex_restart"]["supported"])
        self.assertTrue(probe["reload_required"])

        result = self.execute("reconnect")
        self.assertEqual(result["codex_reconnect"]["state"], "unconfirmed")
        self.assertTrue(result["reload_required"])
        self.assertEqual([args[-1] for args, _ in self.native_calls], ["version", "version"])
        self.assertFalse(any(body for _, body in self.calls))

    def test_ordinary_ssh_reconnect_uses_the_live_binary_and_waits_for_replacement(self):
        with self.ssh_app_server() as (send_signal, closed_fds):
            probe = self.execute()
            self.assertTrue(probe["codex_restart"]["supported"])
            self.assertTrue(probe["reload_required"])
            send_signal.assert_not_called()
            result = self.execute("reconnect")
            send_signal.assert_called_once_with(12100, signal.SIGTERM)
            self.assertEqual([call.args[0] for call in closed_fds.call_args_list], [12100, 12100, 12200, 12100])
        self.assertEqual(result["codex_reconnect"]["state"], "reloaded")
        self.assertFalse(result["reload_required"])
        self.assertEqual([args[-1] for args, _ in self.native_calls], ["version"] * 4)
        self.assertTrue(all(args[0] == str(self.native_cli) for args, _ in self.native_calls))
        self.assertEqual(self.status["restart_notice"]["items"][0]["target"], "wsl")

    def test_tunnel_reconnect_stops_a_busy_backend_with_a_second_sigterm(self):
        with self.ssh_app_server(signals_to_exit=2) as (send_signal, _):
            result = self.execute("tunnel_reconnect", home=str(self.root.resolve()), uid=1000)
            self.assertEqual(send_signal.call_args_list, [call(12100, signal.SIGTERM)] * 2)
        self.assertEqual(result["state"], "reloaded")

    def test_tunnel_reconnect_migrates_after_busy_backend_exits_before_confirming_replacement(self):
        database = self.root / "state_5.sqlite"
        with closing(sqlite3.connect(database)) as db, db:
            db.execute("CREATE TABLE threads(id TEXT PRIMARY KEY,model_provider TEXT)")
            db.execute("INSERT INTO threads VALUES ('finishing','openai')")
        expected = {"config.toml": hashlib.sha256((self.root / "config.toml").read_bytes()).hexdigest()}
        with self.ssh_app_server(signals_to_exit=2) as (send_signal, _):
            def check_writer(*_):
                self.assertEqual(send_signal.call_count, 2)
                self.assertEqual(len(self.native_calls), 2)
                return False

            self.writer_before = check_writer
            result = self.execute("tunnel_reconnect", home=str(self.root.resolve()), uid=1000,
                                  expected=expected, provider_aliases=["openai"])
        self.assertEqual(result["state"], "reloaded")
        self.assertEqual(result["session_migration"]["changed"], 1)
        with closing(sqlite3.connect(database)) as db:
            self.assertEqual(db.execute("SELECT model_provider FROM threads").fetchone(), (PROVIDER,))

    def test_reloaded_server_does_not_warn_when_a_separate_cli_delays_migration(self):
        with closing(sqlite3.connect(self.root / "state_5.sqlite")) as db, db:
            db.execute("CREATE TABLE threads(id TEXT PRIMARY KEY,model_provider TEXT)")
            db.execute("INSERT INTO threads VALUES ('existing','openai')")
        self.writer_before = lambda *_: True
        expected = {"config.toml": hashlib.sha256((self.root / "config.toml").read_bytes()).hexdigest()}
        with self.ssh_app_server(signals_to_exit=2):
            result = self.execute("tunnel_reconnect", home=str(self.root.resolve()), uid=1000,
                                  expected=expected, provider_aliases=["openai"])
        self.assertTrue(result["session_migration"]["waiting_for_reload"])
        self.assertEqual(result["state"], "reloaded")
        self.assertFalse(result["warning"])

    def test_ssh_reconnect_rejects_an_unrelated_or_unverifiable_listener(self):
        reasons = {
            "uid": "属于当前 SSH 账号",
            "home": "配置目录与当前连接不匹配",
            "transport": "启动参数检查",
            "signal": "SIGTERM",
        }
        for invalid, reason in reasons.items():
            with self.subTest(invalid=invalid), self.ssh_app_server(invalid=invalid) as (send_signal, _):
                self.calls.clear()
                result = self.execute("reconnect")
                send_signal.assert_not_called()
                self.assertFalse(result["codex_restart"]["supported"])
                self.assertEqual(result["codex_reconnect"]["state"], "unconfirmed")
                self.assertIn(reason, result["codex_reconnect"]["error"])
                self.assertEqual(result["codex_reconnect"]["error"], result["codex_restart"]["reason"])
                self.assertTrue(result["reload_required"])
                self.assertFalse(any(body for _, body in self.calls))

    def test_tunnel_reconnect_reports_a_changing_backend_without_signalling_it(self):
        with self.ssh_app_server(invalid="changed") as (send_signal, _):
            result = self.execute("tunnel_reconnect", home=str(self.root.resolve()), uid=1000)
            send_signal.assert_not_called()
        self.assertEqual(result["state"], "unconfirmed")
        self.assertFalse(result["codex_restart"]["supported"])
        self.assertIn("后台进程刚发生变化", result["error"])
        self.assertEqual(result["error"], result["codex_restart"]["reason"])
        self.assertEqual([args[-1] for args, _ in self.native_calls], ["version"])

    def test_tunnel_reconnect_refuses_a_socket_or_executable_change_during_native_probe(self):
        for changed in ("socket", "image"):
            with self.subTest(changed=changed), self.ssh_app_server(invalid=changed) as (send_signal, _):
                self.native_calls.clear()
                if changed == "socket":
                    self.native_mode = "socket-changed"
                result = self.execute("tunnel_reconnect", home=str(self.root.resolve()), uid=1000)
                send_signal.assert_not_called()
                self.assertEqual(result["state"], "unconfirmed")
                self.assertTrue(result["codex_restart"]["supported"])
                self.assertIn("后台进程刚发生变化", result["error"])
                self.assertEqual([args[-1] for args, _ in self.native_calls], ["version", "version"])

    def test_ssh_reconnect_timeout_preserves_pending_configuration(self):
        for exits in (False, True):
            with self.subTest(exits=exits), self.ssh_app_server(exits=exits, replacement=False) as (send_signal, _):
                self.calls.clear()
                with patch("time.monotonic", side_effect=(0, 99, 100, 101)), patch("time.sleep"):
                    result = self.execute("reconnect")
                self.assertEqual(send_signal.call_count, 1 if exits else 2)
                self.assertEqual(result["codex_reconnect"]["state"], "unconfirmed")
                self.assertIn("重连结果未确认" if exits else "旧后台退出超时", result["codex_reconnect"]["error"])
                self.assertTrue(result["reload_required"])
                self.assertFalse(any(body for _, body in self.calls))

    def test_unsupported_daemon_never_restarts_or_acknowledges(self):
        reasons = {
            "missing": "找不到 Codex 命令",
            "not-started": "后台尚未就绪",
            "status-error": "无法读取远程 Codex 后台状态",
            "wrong-home": "控制套接字属于",
            "wrong-owner": "控制套接字属于",
            "regular-file": "控制套接字属于",
        }
        for mode, reason in reasons.items():
            with self.subTest(mode=mode):
                self.enable_native()
                self.native = mode != "missing"
                self.native_mode = mode
                self.calls.clear();self.native_calls.clear()
                result = self.execute("reconnect")
                self.assertFalse(result["codex_restart"]["supported"])
                self.assertEqual(result["codex_reconnect"]["state"], "unconfirmed")
                self.assertIn(reason, result["codex_reconnect"]["error"])
                self.assertTrue(result["reload_required"])
                self.assertFalse(any(args[-1] == "restart" for args, _ in self.native_calls))
                self.assertFalse(any(body for _, body in self.calls))

    def test_failure_timeout_or_not_ready_does_not_clear_pending_configuration(self):
        for mode in ("failure", "timeout", "not-ready", "unmanaged-after-restart"):
            with self.subTest(mode=mode):
                self.enable_native();self.native_mode = mode
                self.calls.clear();self.native_calls.clear()
                result = self.execute("reconnect")
                self.assertEqual(result["state"], "connected")
                self.assertEqual(result["codex_reconnect"]["state"], "unconfirmed")
                self.assertTrue(result["reload_required"])
                self.assertEqual(sum(args[-1] == "restart" for args, _ in self.native_calls), 1)
                self.assertFalse(any(body for _, body in self.calls))

    def test_concurrent_configuration_change_retains_new_notice(self):
        for mode in ("notice-changed", "config-changed", "changed"):
            with self.subTest(mode=mode):
                self.enable_native();self.native_mode = mode
                self.calls.clear();self.native_calls.clear()
                result = self.execute("reconnect")
                self.assertEqual(result["codex_reconnect"]["state"], "reloaded")
                self.assertIn("配置又有变化", result["codex_reconnect"]["warning"])
                self.assertTrue(result["reload_required"])
                self.assertFalse(any(body for _, body in self.calls))


class ConnectionApiTests(unittest.TestCase):
    def test_real_api_connects_restores_and_keeps_relay_serving_with_origin_checks(self):
        from packet_inspector.server import InspectorServer
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            config = root / "config.toml"
            config.write_text('model="test"\n', encoding="utf8")
            server = InspectorServer(("127.0.0.1", 0), root / "data", config)
            server.connections.ssh_config = root / "unused-ssh-config"
            thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": .01}, daemon=True)
            thread.start()
            opener = build_opener(ProxyHandler({}))
            endpoint = "http://127.0.0.1:" + str(server.port)
            def request(path, data=None, origin=None):
                headers = {"Content-Type": "application/json"}
                if origin:
                    headers["Origin"] = origin
                req = Request(endpoint + path, data=json.dumps(data).encode() if data is not None else None, headers=headers)
                with opener.open(req, timeout=5) as response:
                    return response.status, json.load(response)
            try:
                with patch("packet_inspector.server.repair_loopback_proxy", return_value={"changed": False}), \
                     patch.object(server.network_diagnostics, "connection"):
                    code, snapshot = request("/api/connections")
                    self.assertEqual(code, 200)
                    self.assertEqual([row["id"] for row in snapshot["targets"]], ["local"])
                    with self.assertRaises(HTTPError) as denied:
                        request("/api/connections", {"targets": ["local"], "action": "activate", "revision": snapshot["revision"]}, "https://external.invalid")
                    self.assertEqual(denied.exception.code, 403)
                    denied.exception.close()
                    self.assertFalse(server.connection_profile()["active"])
                    for action, connected in [("activate", True), ("restore", False)]:
                        code, accepted = request("/api/connections", {"targets": ["local"], "action": action, "revision": snapshot["revision"]})
                        self.assertEqual(code, 202)
                        self.assertIn("local", accepted["accepted"])
                        deadline = time.monotonic() + 3
                        while time.monotonic() < deadline:
                            _, following = request("/api/connections")
                            if not following["targets"][0].get("busy"):
                                break
                            time.sleep(.01)
                        self.assertEqual(server.connection_profile()["active"], connected)
                        self.assertEqual(server.settings["auto_detect_providers"], connected)
                        self.assertEqual(request("/api/status")[0], 200)
                    with self.assertRaises(HTTPError) as stale:
                        request("/api/connections", {"targets": ["local"], "action": "activate", "revision": "stale"})
                    self.assertEqual(stale.exception.code, 400)
                    stale.exception.close()
                    self.assertFalse(server.connection_profile()["active"])
            finally:
                server.shutdown();thread.join(timeout=3);server.server_close()


class WindowsRemoteRelayTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.config = self.root / "config.toml"
        self.original = b'model_provider = "openai"\nmodel = "fixture"\n'
        self.config.write_bytes(self.original)
        self.host = Host("remote-ssh-test", "server", "server", 2222)
        self.remote_home, self.uid = self.root, 0
        self.ready = True
        self.old_writer = False
        self.calls, self.forwards = [], []
        self.relays = self.manager()

    def manager(self):
        server = RemoteRelays(self.root / "routes", lambda: "http://127.0.0.1:1/relay/main",
                              ssh=self.ssh, start=self.start)
        self.addCleanup(server.close)
        return server

    def assert_restored_provider(self, path, original):
        expected = tomllib.loads(original.decode("utf8"))
        expected["model_provider"] = PROVIDER
        expected["features"] = {"enable_request_compression": True}
        expected.setdefault("model_providers", {})[PROVIDER] = {
            "name": "OpenAI", "wire_api": "responses", "requires_openai_auth": True,
            "base_url": "https://chatgpt.com/backend-api/codex", "supports_websockets": False}
        self.assertEqual(tomllib.loads(path.read_text(encoding="utf8")), expected)

    def start(self, args, **kwargs):
        self.forwards.append(args[args.index("-R") + 1])
        self.assertIn("ExitOnForwardFailure=yes", args)
        self.assertIn("StrictHostKeyChecking=yes", args)
        self.assertEqual(args[-2], self.host.destination)
        process = SimpleNamespace(stdin=io.BytesIO(), stderr=io.BytesIO(), status=None)
        process.poll = lambda: process.status
        process.terminate = lambda: setattr(process, "status", 0)
        return process

    def ssh(self, host, action, **options):
        self.assertEqual(host, self.host)
        self.calls.append(action)
        if action == "tunnel_probe":
            if not self.ready:
                return {"ready": False}
            options["port"] = int(self.forwards[-1].rsplit(":", 1)[1])
        output = io.StringIO()
        fixture_lock = SimpleNamespace(flock=lambda *_: None, LOCK_EX=1, LOCK_NB=2)
        with patch.dict(sys.modules, {"fcntl": fixture_lock}), patch("os.O_NOFOLLOW", 0, create=True), \
             patch.dict("os.environ", {"CODEX_HOME": str(self.remote_home)}), \
             patch("os.getuid", return_value=self.uid, create=True), patch("pathlib.Path.home", return_value=self.remote_home), \
             patch("shutil.which", return_value=None), \
             redirect_stdout(output):
            def execute_worker(source, scope):
                exec(source, scope)
                scope["linux_writer_before"] = lambda *_: self.old_writer

            exec("INPUT = " + repr(json.dumps({"action": action, **options})) + "\n" + SCRIPT, {"exec": execute_worker})
        return json.loads(output.getvalue().split(RESULT_PREFIX)[-1])

    def test_session_sidebar_resolves_existing_history_and_scopes_new_captures_to_the_ssh_account(self):
        self.host = Host("remote-ssh-test", "server", "server")
        root_key = self.relays.key(self.host)
        self.relays._save(root_key, {"enabled": True, "home": str(self.root), "uid": 0, "token": "1" * 48})
        self.remote_home, self.uid = self.root / "personal", 1001
        self.remote_home.mkdir()
        config = self.remote_home / "config.toml"
        config.write_bytes(self.original)
        personal = self.relays(self.host, "activate")["account_key"]
        record = dict(self.relays.records())[personal]
        provider = next(iter(record["routes"]))
        self.assertEqual(self.relays.route(record["token"], provider), (record["routes"][provider], personal))

        thread, legacy, other_account, parent, local_thread, unknown = (
            f"00000000-0000-7000-8000-{n:012d}" for n in range(1, 7))
        database = self.remote_home / "state_12.sqlite"
        with closing(sqlite3.connect(database)) as db, db:
            db.execute("CREATE TABLE threads(id TEXT,name TEXT,source TEXT,updated_at_ms INTEGER)")
            spawn = json.dumps({"subagent": {"thread_spawn": {"parent_thread_id": parent}}})
            db.executemany("INSERT INTO threads VALUES(?,?,?,1000)", [
                (thread, "Remote child", spawn), (parent, "Remote parent", None), (other_account, "Wrong account", None)])
        index = self.remote_home / "session_index.jsonl"
        index.write_text(json.dumps({"id": legacy, "thread_name": "Saved remote chat"}) + "\n", encoding="utf8")
        before = {path: path.read_bytes() for path in (config, database, index)}

        capture = self.root / "capture"
        store = Store(capture)
        for session, owner in ((thread, personal), (legacy, None), (other_account, root_key),
                               (local_thread, None), (unknown, "f" * 64)):
            store.add({"method": "POST", "path": "/responses", "thread_id": session, "source": "live",
                       **({"ssh_connection_key": owner} if owner else {}),
                       **({"local_connection": True} if session == local_thread else {})})
        local = self.root / "local"
        local.mkdir()
        (local / ".codex-global-state.json").write_text(json.dumps({
            "thread-project-membership-host-ids": {legacy: self.host.id, other_account: "local", local_thread: "local"},
            "codex-managed-remote-connections": [{"hostId": self.host.id, "alias": self.host.destination,
                                                   "hostname": "198.51.100.176"}],
        }), encoding="utf8")
        labels = SshSessionLabels(self.relays, local, self.root / "ssh-config")
        sidebar = SessionSummaries(TokenWindows(local), ssh_labels=labels, ssh_origins=labels.route_origins)

        def rows():
            return {row["thread_id"]: row for row in sidebar.read(capture)["sessions"]}

        revision = labels.updates.revision()
        first = rows()
        origin = {"kind": "remote", "address": "198.51.100.176"}
        self.assertIsNone(first[thread]["title"])
        self.assertEqual(first[thread]["origin"], origin)
        self.assertEqual(first[other_account]["origin"], origin)
        self.assertEqual(first[local_thread]["origin"], {"kind": "local"})
        self.assertIsNone(first[unknown]["origin"])
        self.assertTrue(labels.updates.wait(revision, timeout=2)["changed"])
        parent_revision = labels.updates.revision()
        rows()  # The first lookup exposes the child-to-parent relationship.
        self.assertTrue(labels.updates.wait(parent_revision, timeout=2)["changed"])
        sessions = rows()
        self.assertEqual(sessions[legacy]["title"], "Saved remote chat")
        self.assertIsNone(sessions[legacy]["origin"])
        self.assertEqual(sessions[thread]["title"], "Remote child")
        self.assertEqual(sessions[thread]["parent_thread_id"], parent)
        self.assertEqual(sessions[parent]["title"], "Remote parent")
        self.assertIsNone(sessions[parent]["origin"])
        self.assertIsNone(sessions[other_account]["title"])
        self.assertEqual({path: path.read_bytes() for path in before}, before)

    def test_legacy_history_does_not_pick_a_name_when_two_ssh_hosts_match(self):
        second = Host("remote-ssh-second", "second", "second")
        thread = "00000000-0000-7000-8000-000000000001"
        for host, token in ((self.host, "1" * 48), (second, "2" * 48)):
            self.relays._save(self.relays.key(host), {"enabled": True, "token": token})
        labels = SshSessionLabels(self.relays, self.root, self.root / "ssh-config")
        def ssh(host, action, *, ids):
            self.assertEqual((action, ids), ("tunnel_labels", [thread]))
            return {"index": {thread: host.name}}
        with patch("packet_inspector.ssh_session_labels.saved_hosts", return_value=[self.host, second]), \
             patch.object(self.relays, "ssh", side_effect=ssh) as read:
            revision = labels.updates.revision()
            labels({thread: (None, None)})
            self.assertTrue(labels.updates.wait(revision, timeout=2)["changed"])
            self.assertEqual(read.call_count, 2)
            sidebar = SessionSummaries(TokenWindows(self.root), ssh_labels=labels)
            self.assertEqual(sidebar._labels([thread]), {})

            revision = labels.updates.revision()
            labels({thread: (None, self.host.id)})
            self.assertTrue(labels.updates.wait(revision, timeout=2)["changed"])
            self.assertEqual(read.call_count, 3)
            resolved = sidebar._labels([thread], native_origins={thread: (self.host.id, None)})
            self.assertEqual(resolved[thread]["title"], self.host.name)

    def test_failed_probe_does_not_modify_config(self):
        self.ready = False
        with self.assertRaisesRegex(ValueError, "无法建立 SSH"):
            self.relays(self.host, "activate")
        self.assertEqual(self.config.read_bytes(), self.original)
        self.assertNotIn("tunnel_write", self.calls)
        self.assertFalse(self.relays.needs_resume())
        self.assertFalse((self.root / ".env").exists())

    def test_first_connection_creates_account_local_proxy_guard_and_restores_it(self):
        dotenv = self.root / ".env"
        with ssh_environment(http_proxy="http://private-proxy.invalid:8080"):
            self.assertEqual(self.relays(self.host, None)["state"], "disconnected")
            self.assertFalse(dotenv.exists())
            linked = self.relays(self.host, "activate")
            self.assertIn("connection", linked["pending_settings"])
            guard = dotenv.read_bytes()
            self.assertEqual(guard.count(b"127.0.0.1"), 2)
            self.assertIn(b'NO_PROXY="${NO_PROXY},127.0.0.1"', guard)
            self.assertIn(b'no_proxy="${no_proxy},127.0.0.1"', guard)
            self.assertNotIn(b"private-proxy", guard)
            self.assertNotIn(".env", self.ssh(self.host, "tunnel_snapshot")["files"])
            self.relays(self.host, "activate")
            self.assertEqual(dotenv.read_bytes(), guard)
            self.relays(self.host, "restore")
            self.assertFalse(dotenv.exists())
            self.assert_restored_provider(self.config, self.original)

    def test_dotenv_only_proxy_retains_quotes_comments_multiline_and_later_user_edits(self):
        dotenv = self.root / ".env"
        original = (b"\xef\xbb\xbfexport ALL_PROXY='http://secret@proxy.invalid'\r\n"
                    b'NO_PROXY="internal.example,10.0.0.0/8" # keep\r\n'
                    b'NOTE="two lines\r\nNO_PROXY=127.0.0.1\r\n"\r\nno_proxy=*')
        dotenv.write_bytes(original)
        with ssh_environment():
            self.relays(self.host, "activate")
            edited = dotenv.read_bytes()
            self.assertTrue(edited.startswith(original))
            self.assertIn(b"NO_PROXY=", edited[len(original):])
            self.assertNotIn(b"no_proxy=", edited[len(original):])
            self.assertNotIn("secret", json.dumps(self.ssh(self.host, "tunnel_snapshot")))
            with dotenv.open("ab") as file:
                file.write(b"LATER=1\r\n")
            self.relays(self.host, "restore")
            self.assertEqual(dotenv.read_bytes(), original + b"\r\nLATER=1\r\n")

    def test_no_proxy_or_existing_bypass_needs_no_dotenv_change(self):
        dotenv = self.root / ".env"
        for env in ({}, {"ALL_PROXY": "http://proxy", "no_proxy": "*"},
                    {"https_proxy": "http://proxy", "NO_PROXY": "example, 127.0.0.1"}):
            with self.subTest(env=env), ssh_environment(**env):
                self.relays(self.host, "activate")
                self.assertFalse(dotenv.exists())
                self.relays(self.host, "restore")

    def test_disconnect_preserves_a_manually_edited_exclusion(self):
        dotenv = self.root / ".env"
        with ssh_environment(http_proxy="http://proxy"):
            self.relays(self.host, "activate")
            user_edit = dotenv.read_bytes().replace(b"127.0.0.1", b"127.0.0.1,my-new-rule.example")
            dotenv.write_bytes(user_edit)
            self.relays(self.host, "restore")
            self.assertEqual(dotenv.read_bytes(), user_edit)

    def test_oversized_proxy_edit_fails_before_touching_either_file(self):
        dotenv = self.root / ".env"
        original = b"#" * (512 * 1024)
        dotenv.write_bytes(original)
        with ssh_environment(http_proxy="http://proxy"):
            with self.assertRaisesRegex(ValueError, "配置过大"):
                self.relays(self.host, "activate")
        self.assertEqual(dotenv.read_bytes(), original)
        self.assertEqual(self.config.read_bytes(), self.original)

    def test_upgrade_checks_previous_policy_once_without_automatically_restarting_codex(self):
        with ssh_environment():
            key = self.relays(self.host, "activate")["account_key"]
        record = dict(self.relays.records())[key]
        record["provider_policy"]["version"] = 2
        record.update(reload_required=False, pending_settings=[])
        self.relays._save(key, record)
        self.relays.close()
        resumed = self.manager()
        config = self.config.read_bytes()
        with ssh_environment(HTTP_PROXY="http://proxy"):
            self.calls.clear()
            self.assertEqual(resumed(self.host, None)["pending_settings"], ["connection"])
            self.assertIn(b"127.0.0.1", (self.root / ".env").read_bytes())
            self.assertEqual(self.config.read_bytes(), config)
            resumed(self.host, None)
            self.assertEqual(self.calls.count("tunnel_write"), 1)
            self.assertNotIn("tunnel_reconnect", self.calls)

    def test_reconnect_repairs_a_missing_exclusion_even_if_reload_cannot_be_confirmed(self):
        with ssh_environment(ALL_PROXY="http://proxy"):
            key = self.relays(self.host, "activate")["account_key"]
            record = dict(self.relays.records())[key]
            record.update(reload_required=False, pending_settings=[])
            self.relays._save(key, record)
            dotenv = self.root / ".env"
            dotenv.write_bytes(b"no_proxy=example.org\n")
            result = self.relays(self.host, "reconnect")
            self.assertEqual(result["codex_reconnect"]["state"], "unconfirmed")
            self.assertEqual(result["pending_settings"], ["connection"])
            self.assertIn(b"127.0.0.1", dotenv.read_bytes())
            self.assertEqual(self.relays(self.host, None)["pending_settings"], ["connection"])

    def test_rebuilding_tunnel_checks_new_login_proxy_without_rewriting_provider(self):
        with ssh_environment():
            key = self.relays(self.host, "activate")["account_key"]
        config = self.config.read_bytes()
        self.relays.processes[key].terminate()
        self.calls.clear()
        with ssh_environment(https_proxy="http://proxy"):
            self.relays(self.host, None)
            self.assertIn(b"127.0.0.1", (self.root / ".env").read_bytes())
            self.assertEqual(self.config.read_bytes(), config)
            self.assertLess(self.calls.index("tunnel_probe"), self.calls.index("tunnel_write"))
            self.relays(self.host, None)
            self.assertEqual(self.calls.count("tunnel_write"), 1)
            self.assertNotIn("tunnel_reconnect", self.calls)

    def test_failed_provider_write_rolls_back_proxy_guard(self):
        original = b"NO_PROXY=corp.invalid\n"
        dotenv = self.root / ".env"
        dotenv.write_bytes(original)
        replace = os.replace
        def fail_config(source, target):
            if Path(target) == self.config.resolve():
                self.assertIn(b"127.0.0.1", dotenv.read_bytes())
                raise PermissionError()
            return replace(source, target)
        with ssh_environment(HTTP_PROXY="http://proxy"), patch("os.replace", side_effect=fail_config):
            with self.assertRaisesRegex(ValueError, "PermissionError"):
                self.relays(self.host, "activate")
        self.assertEqual(dotenv.read_bytes(), original)
        self.assertEqual(self.config.read_bytes(), self.original)

    def test_linux_history_preview_is_scoped_to_active_account_without_tool_management(self):
        self.relays.image_settings = lambda identity: "/home/test/custom-data"
        real_ssh = self.relays.ssh
        image_calls = []

        def ssh(host, action, **options):
            if action.startswith("tunnel_image_"):
                self.assertEqual(options["uid"], self.uid)
                self.assertEqual(Path(options["home"]), self.remote_home.resolve())
                image_calls.append(action)
                if action == "tunnel_image_probe":
                    return {"directory": options["data_dir"] + "/images"}
                self.fail("unexpected tool management action")
            return real_ssh(host, action, **options)

        self.relays.ssh = ssh
        connected = self.relays(self.host, "activate")
        self.assertEqual(image_calls, ["tunnel_image_probe"])
        key = connected["account_key"]
        self.assertEqual(self.relays.image_target(key).directory, "/home/test/custom-data/images")
        self.assertIsNotNone(self.relays.image_target(key, preview=True))
        record = dict(self.relays.records())[key]
        token, provider = record["token"], next(iter(record["routes"]))
        self.relays.set_hosts([])
        self.assertIsNone(self.relays.image_target(key, preview=True))
        self.assertIsNone(self.relays.find(token))
        self.assertEqual(self.relays.route(token, provider), (None, None))
        self.relays.set_hosts([self.host])
        self.assertIsNotNone(self.relays.find(token))
        self.assertEqual(self.relays.route(token, provider)[1], key)
        self.relays.retry_limit = lambda: 25
        result = self.relays(self.host, "settings")
        self.assertTrue(result["reload_required"])
        self.assertNotIn("image_analysis_mode", result["pending_settings"])
        self.assertIn("capacity_retry", result["pending_settings"])
        self.assertEqual(self.relays.image_target(key).directory, "/home/test/custom-data/images")
        current = tomllib.loads(self.config.read_text(encoding="utf8"))
        self.assertEqual(current["model_providers"][PROVIDER]["stream_max_retries"], 25)
        self.assertNotIn("isolated_vision", current.get("mcp_servers",{}))
        self.assertNotIn("view_image", current.get("features",{}))

    def test_optimizer_resume_restores_legacy_tool_and_keeps_reconnect_manual(self):
        images = []
        def ssh(host,action,**options):
            if action == "tunnel_image_probe":
                return {"directory": "/home/test/images"}
            if action == "tunnel_image_uninstall":
                images.append(action)
                return {}
            if action == "tunnel_reconnect":
                self.calls.append(action)
                return {"state":"reloaded","codex_restart":{"supported":True}}
            return self.ssh(host,action,**options)

        self.relays.ssh = ssh
        self.relays.image_settings = lambda _: ""
        key = self.relays(self.host,"activate")["account_key"]
        self.assertFalse(self.relays(self.host,"reconnect")["reload_required"])
        record = dict(self.relays.records())[key]
        record["image_fields"] = [
            {"keys":["features","view_image"],"present":False,"before":None,"applied":False},
            {"keys":["mcp_servers","isolated_vision"],"present":False,"before":None,"applied":{"command":"old"}}]
        self.relays._save(key,record)
        doc = tomlkit.parse(self.config.read_text(encoding="utf8"))
        doc.setdefault("features",{})["view_image"] = False
        doc["mcp_servers"] = {"isolated_vision":{"command":"old"}}
        self.config.write_text(tomlkit.dumps(doc),encoding="utf8")
        self.relays.close()
        self.calls.clear()
        resumed = self.manager()
        resumed.ssh = ssh
        resumed.image_settings = self.relays.image_settings
        pending = resumed(self.host,None)
        self.assertTrue(pending["reload_required"])
        self.assertIn("image_analysis_mode",pending["pending_settings"])
        self.assertEqual(images,["tunnel_image_uninstall"])
        self.assertNotIn("view_image",self.config.read_text(encoding="utf8"))
        self.assertNotIn("isolated_vision",self.config.read_text(encoding="utf8"))
        self.assertNotIn("tunnel_reconnect",self.calls)
        self.assertFalse(resumed(self.host,"reconnect")["reload_required"])
        self.assertFalse(resumed(self.host,"settings")["reload_required"])
        self.assertEqual(len(images),1)

    def test_migration_alone_never_requests_reconnect_even_after_upgrade(self):
        linked = self.relays(self.host, "activate")
        key = linked["account_key"]
        config = self.config.read_bytes()
        # Older builds merged the migration wait into the connection notice
        # and dropped the applied policy until the migration completed.
        record = dict(self.relays.records())[key]
        record.pop("provider_policy")
        record.update(provider_migration_waiting=True, reload_required=True, pending_settings=["connection"])
        self.relays._save(key, record)
        database = self.root / "state_5.sqlite"
        with closing(sqlite3.connect(database)) as db, db:
            db.execute("CREATE TABLE threads(id TEXT PRIMARY KEY, model_provider TEXT)")
            db.execute("INSERT INTO threads VALUES ('existing', 'openai')")
        for waiting in (True, True, False):
            self.old_writer = waiting
            self.relays.retry_at.clear()
            self.assertTrue(self.relays.needs_resume(self.host))
            row = self.relays(self.host, None)
            self.assertEqual(row["state"], "connected")
            self.assertFalse(row["reload_required"])
            self.assertEqual(row["pending_settings"], [])
            saved = dict(self.relays.records())[key]
            self.assertEqual(saved["provider_migration_waiting"], waiting)
            self.assertNotIn("pending_settings", saved)
            self.assertEqual(self.config.read_bytes(), config)
        self.assertNotIn("tunnel_reconnect", self.calls)
        self.relays.retry_at.clear()
        self.assertFalse(self.relays.needs_resume(self.host))
        with closing(sqlite3.connect(database)) as db:
            self.assertEqual(db.execute("SELECT model_provider FROM threads").fetchone(), (PROVIDER,))

    def test_migration_does_not_mask_real_settings_or_prevent_confirmed_reload(self):
        self.old_writer = True
        linked = self.relays(self.host, "activate")
        key = linked["account_key"]
        self.assertEqual(linked["pending_settings"], ["connection"])
        self.relays.close()
        resumed = self.manager()
        self.assertEqual(resumed(self.host, None)["pending_settings"], ["connection"])

        def ssh(host, action, **options):
            if action == "tunnel_reconnect":
                # A separate CLI is still open after the server has restarted.
                return {"state": "reloaded", "codex_restart": {"supported": True},
                        "session_migration": {"waiting_for_reload": True, "warnings": []}}
            return self.ssh(host, action, **options)

        resumed.ssh = ssh
        reloaded = resumed(self.host, "reconnect")
        self.assertFalse(reloaded["reload_required"])
        self.assertFalse(reloaded["codex_reconnect"].get("warning"))
        self.assertTrue(dict(resumed.records())[key]["provider_migration_waiting"])
        self.assertEqual(resumed(self.host, None)["pending_settings"], [])
        resumed.retry_limit = lambda: 30
        self.assertEqual(resumed(self.host, None)["pending_settings"], ["capacity_retry"])
        self.old_writer = False
        self.assertEqual(resumed(self.host, None)["pending_settings"], ["capacity_retry"])
        self.assertFalse(dict(resumed.records())[key]["provider_migration_waiting"])

    def test_legacy_migration_notice_keeps_independent_settings_and_disconnect(self):
        self.old_writer = True
        key = self.relays(self.host, "activate")["account_key"]
        record = dict(self.relays.records())[key]
        record.pop("provider_policy", None)
        record["pending_settings"] = ["connection", "image_analysis_mode"]
        self.relays._save(key, record)
        self.assertEqual(self.relays(self.host, None)["pending_settings"], ["image_analysis_mode"])
        restored = self.relays(self.host, "restore")
        self.assertEqual(restored["pending_settings"], ["connection", "image_analysis_mode"])
        self.assertEqual(self.relays(self.host, None)["pending_settings"], restored["pending_settings"])

    def test_reverting_remote_retry_limit_clears_pending_notice(self):
        limit = 30
        self.relays.retry_limit = lambda: limit
        original_ssh = self.relays.ssh

        def ssh(host, action, **options):
            if action == "tunnel_reconnect":
                return {"state": "reloaded", "codex_restart": {"supported": True}}
            return original_ssh(host, action, **options)

        self.relays.ssh = ssh
        linked = self.relays(self.host, "activate")
        self.assertEqual(linked["pending_settings"], ["capacity_retry", "connection"])
        self.assertEqual(self.relays(self.host, "reconnect")["pending_settings"], [])
        for limit in (40, 45):
            pending = self.relays(self.host, "settings")
            self.assertTrue(pending["reload_required"])
            self.assertEqual(pending["pending_settings"], ["capacity_retry"])
            config = tomllib.loads(self.config.read_text(encoding="utf8"))
            self.assertEqual(config["model_providers"][PROVIDER]["stream_max_retries"], limit)

        self.relays.close()
        resumed = self.manager()
        resumed.retry_limit = lambda: limit
        self.assertEqual(resumed(self.host, None)["pending_settings"], ["capacity_retry"])
        limit = 30
        reverted = resumed(self.host, "settings")
        self.assertFalse(reverted["reload_required"])
        self.assertEqual(reverted["pending_settings"], [])
        config = tomllib.loads(self.config.read_text(encoding="utf8"))
        self.assertEqual(config["model_providers"][PROVIDER]["stream_max_retries"], 30)
        stored = dict(resumed.records())[linked["account_key"]]
        self.assertNotIn("pending_settings", stored)
        self.assertNotIn("retry_reload_baseline", stored)

    def test_reverting_remote_retry_settings_keeps_connection_notice(self):
        limit = None
        self.relays.retry_limit = lambda: limit
        self.assertEqual(self.relays(self.host, "activate")["pending_settings"], ["connection"])
        limit = 40
        self.assertEqual(self.relays(self.host, None)["pending_settings"], ["capacity_retry", "connection"])
        limit = None
        reverted = self.relays(self.host, None)
        self.assertTrue(reverted["reload_required"])
        self.assertEqual(reverted["pending_settings"], ["connection"])

    def test_legacy_pending_retry_notice_without_baseline_requires_reconnect(self):
        limit = 30
        self.relays.retry_limit = lambda: limit

        def ssh(host, action, **options):
            if action == "tunnel_reconnect":
                return {"state": "reloaded", "codex_restart": {"supported": True}}
            return self.ssh(host, action, **options)

        self.relays.ssh = ssh
        key = self.relays(self.host, "activate")["account_key"]
        legacy = dict(self.relays.records())[key]
        legacy.pop("retry_reload_baseline")
        legacy["pending_settings"] = ["capacity_retry"]
        self.relays._save(key, legacy)
        for limit in (40, 30):
            self.assertEqual(self.relays(self.host, None)["pending_settings"], ["capacity_retry"])

        legacy = dict(self.relays.records())[key]
        legacy.pop("pending_settings")
        self.relays._save(key, legacy)
        self.assertEqual(self.relays(self.host, None)["pending_settings"], ["unrecorded"])
        self.assertEqual(self.relays(self.host, "reconnect")["pending_settings"], [])
        self.assertNotIn("pending_settings", dict(self.relays.records())[key])

    def test_config_connect_restore_and_reconnect_after_optimizer_restart(self):
        linked = self.relays(self.host, "activate")
        self.assertEqual(linked["state"], "connected")
        self.assertTrue(linked["reload_required"])
        self.assertLess(self.calls.index("tunnel_probe"), self.calls.index("tunnel_write"))
        connected = self.config.read_bytes()
        self.assertIn(b'openai_base_url = "http://127.0.0.1:', connected)
        self.assertEqual(tomllib.loads(connected.decode("utf8"))["model_provider"], PROVIDER)
        self.assertIn(b"enable_request_compression = false", connected)
        self.assertEqual(list(self.root.glob("config.toml.inspector-backup-ssh-*"))[0].read_bytes(), self.original)
        self.calls.clear()
        self.assertEqual(self.relays(self.host, "activate")["state"], "connected")
        self.assertEqual(self.config.read_bytes(), connected)
        self.assertEqual(len(list(self.root.glob("config.toml.inspector-backup-ssh-*"))), 1)
        self.relays.close()
        restarted = self.manager()
        self.assertTrue(restarted.needs_resume(self.host))
        self.assertEqual(restarted(self.host, None)["state"], "connected")
        self.assertEqual(self.forwards[0].split(":")[1], self.forwards[1].split(":")[1])
        self.assertEqual(self.config.read_bytes(), connected)
        self.config.write_bytes(connected.replace(b'model = "fixture"', b'model = "edited"'))
        self.assertEqual(restarted(self.host, "restore")["state"], "disconnected")
        self.assert_restored_provider(self.config, self.original.replace(b'"fixture"', b'"edited"'))
        self.assertFalse(restarted.needs_resume(self.host))

    def test_reconnect_finishes_pending_provider_migration_after_disconnect(self):
        self.old_writer = True
        key = self.relays(self.host, "activate")["account_key"]
        self.assertTrue(dict(self.relays.records())[key]["provider_migration_waiting"])
        self.assertTrue(self.relays(self.host, "restore")["reload_required"])
        self.assert_restored_provider(self.config, self.original)
        database = self.root / "state_5.sqlite"
        with closing(sqlite3.connect(database)) as db, db:
            db.execute("CREATE TABLE threads(id TEXT PRIMARY KEY, model_provider TEXT)")
            db.execute("INSERT INTO threads VALUES ('finishing', 'openai')")

        def reconnect(host, action, **options):
            if action != "tunnel_reconnect":
                return self.ssh(host, action, **options)
            self.assertEqual(options["provider_aliases"], ["openai"])
            self.old_writer = False
            migration = self.ssh(host, "tunnel_write", updates={}, **options)["session_migration"]
            return {"state": "reloaded", "codex_restart": {"supported": True}, "session_migration": migration}

        self.relays.ssh = reconnect
        result = self.relays(self.host, "reconnect")
        self.assertEqual(result["state"], "disconnected")
        self.assertFalse(result["reload_required"])
        self.assertNotIn(key, dict(self.relays.records()))
        self.assert_restored_provider(self.config, self.original)
        with closing(sqlite3.connect(database)) as db:
            self.assertEqual(db.execute("SELECT model_provider FROM threads").fetchone(), (PROVIDER,))

    def test_active_legacy_connection_migrates_equivalent_chats_and_tracks_retry_settings(self):
        token, route = "a" * 48, "b" * 24
        address = f"http://127.0.0.1:51123/relay/{token}/p/{route}"
        self.config.write_bytes(self.original + f'openai_base_url = "{address}"\n'
                                '[features]\nenable_request_compression = false\n'
                                '[model_providers.private]\nenv_key = "PRIVATE_API_KEY"\n'.encode("utf8"))
        key = self.relays.key(self.host)
        self.relays._save(key, {"home": str(self.root.resolve()), "uid": self.uid, "enabled": True,
            "token": token, "port": 51123, "proof": "c" * 48,
            "routes": {route: "https://chatgpt.com/backend-api/codex"},
            "fields": {"config.toml": [
                {"keys": ["openai_base_url"], "applied": address, "before": None, "present": False},
                {"keys": ["features", "enable_request_compression"], "applied": False, "before": None, "present": False}
            ]}})
        database = self.root / "state_5.sqlite"
        with closing(sqlite3.connect(database)) as db, db:
            db.execute("CREATE TABLE threads(id TEXT PRIMARY KEY, model_provider TEXT, title TEXT)")
            db.executemany("INSERT INTO threads VALUES (?, ?, ?)",
                           [("first", "openai", "Existing chat"), ("second", "private", "API-key chat")])

        limit = 30
        self.relays.retry_limit = lambda: limit
        self.assertTrue(self.relays.needs_resume(self.host))
        result = self.relays(self.host, None)
        self.assertTrue(result["reload_required"])
        data = tomllib.loads(self.config.read_text(encoding="utf8"))
        self.assertEqual(data["model_provider"], PROVIDER)
        self.assertEqual(data["openai_base_url"], address)
        provider = data["model_providers"][PROVIDER]
        self.assertEqual(provider["base_url"], address)
        self.assertEqual(provider["stream_max_retries"], 30)
        self.assertEqual(provider["request_max_retries"], 0)
        with closing(sqlite3.connect(database)) as db:
            self.assertEqual(db.execute("SELECT * FROM threads ORDER BY id").fetchall(),
                             [("first", PROVIDER, "Existing chat"), ("second", "private", "API-key chat")])
        backups = list((self.root / "provider-migration-backups").glob("provider-migration-*.json"))
        self.assertEqual(len(backups), 1)
        self.assertEqual(json.loads(backups[0].read_text(encoding="utf8"))["previous"], [["first", "openai"]])
        self.assertNotIn("tunnel_reconnect", self.calls)

        for limit in (12, None):
            self.relays.retry_at.clear()
            self.assertTrue(self.relays.needs_resume(self.host))
            self.assertTrue(self.relays(self.host, None)["reload_required"])
            self.assertFalse(self.relays.needs_resume(self.host))
            provider = tomllib.loads(self.config.read_text(encoding="utf8"))["model_providers"][PROVIDER]
            self.assertEqual(provider.get("stream_max_retries"), limit)
            self.assertEqual(provider["base_url"], address)
        self.assertEqual(len(self.forwards), 1)

    def test_legacy_route_recovers_upstream_after_remote_uninstall(self):
        endpoint = "http://127.0.0.1:50500/relay/new"
        existing = b'openai_base_url = "http://127.0.0.1:47844/relay/old/p/one"\n'
        legacy = {"legacy_token": "old", "legacy_routes": {"one": "https://example.invalid/v1"}}
        updated, routes, fields, _, _ = config_changes({"config.toml": existing}, legacy, {}, endpoint)
        self.assertEqual(set(routes.values()), {"https://example.invalid/v1"})
        restored, _, _, _, _ = config_changes(updated, legacy, {"fields": fields, "routes": routes}, "")
        self.assertIn(b'https://example.invalid/v1', restored["config.toml"])
        self.assertNotIn(b"127.0.0.1:47844", restored["config.toml"])
        with self.assertRaises(ValueError):
            config_changes({"config.toml": existing}, {}, {}, endpoint)

    def test_inactive_server_local_provider_does_not_block_builtin_connection(self):
        original = (self.original + b'\n[model_providers.private]\n'
                    b'base_url = "http://127.0.0.1:8000/v1"\nsupports_websockets = true\n')
        self.config.write_bytes(original)
        self.assertEqual(self.relays(self.host, "activate")["state"], "connected")
        self.assertIn(b'base_url = "http://127.0.0.1:8000/v1"', self.config.read_bytes())
        self.assertEqual(self.relays(self.host, "restore")["state"], "disconnected")
        self.assert_restored_provider(self.config, original)

    def test_switch_accounts_with_an_existing_legacy_relay(self):
        original_key = self.relays.key(self.host)
        legacy = {"home": str(self.root.resolve()), "token": "a" * 48, "proof": "b" * 48, "port": 51001, "enabled": True}
        updates, routes, fields, _, _ = config_changes({"config.toml": self.original}, {}, {},
            f"http://127.0.0.1:{legacy['port']}/relay/{legacy['token']}")
        self.config.write_bytes(updates["config.toml"])
        legacy.update(routes=routes, fields=fields)
        self.relays._save(original_key, legacy)
        personal_home = self.root / "personal"
        personal_home.mkdir()
        personal_config = personal_home / "config.toml"
        personal_original = self.original.replace(b'"fixture"', b'"personal"')
        personal_config.write_bytes(personal_original)

        self.remote_home, self.uid = personal_home, 1001
        self.assertTrue(self.relays.needs_resume(self.host))
        with patch.object(self.relays, "ssh", wraps=self.ssh) as check:
            self.assertEqual(self.relays(self.host, None)["state"], "disconnected")
        check.assert_called_once_with(self.host, "tunnel_snapshot", native=True)
        self.assertEqual(self.calls, ["tunnel_snapshot"])
        self.relays.retry_at.clear()
        self.assertFalse(self.relays.needs_resume(), "The old account must not keep scheduling background probes")

        def reconnect(host, action, **options):
            if action != "tunnel_reconnect":
                return self.ssh(host, action, **options)
            self.assertEqual(options, {"home": str(personal_home.resolve()), "uid": 1001})
            return {"state": "reloaded", "codex_restart": {"supported": True}}

        with patch.object(self.relays, "ssh", side_effect=reconnect):
            result = self.relays(self.host, "reconnect")
        self.assertEqual(result["codex_reconnect"]["state"], "reloaded")
        self.assertEqual(result["state"], "disconnected")
        self.assertEqual(personal_config.read_bytes(), personal_original)
        self.assertEqual(self.relays(self.host, "activate")["state"], "connected")
        records = dict(self.relays.records())
        self.assertEqual(len(records), 2)
        self.assertEqual(records[original_key], legacy)
        personal = next(record for record in records.values() if record.get("uid") == 1001)
        self.assertNotEqual(personal["token"], legacy["token"])
        self.assertIn(personal["token"].encode(), personal_config.read_bytes())
        self.assertEqual(self.config.read_bytes(), updates["config.toml"])

        self.remote_home, self.uid = self.root, 0
        self.assertEqual(self.relays(self.host, None)["state"], "connected")
        original_process = self.relays.processes[original_key]
        self.remote_home, self.uid = personal_home, 1001
        self.assertEqual(self.relays(self.host, "restore")["state"], "disconnected")
        self.assert_restored_provider(personal_config, personal_original)
        self.assertIsNone(original_process.poll())
        self.assertEqual(self.config.read_bytes(), updates["config.toml"])
        self.remote_home, self.uid = self.root, 0
        self.assertEqual(self.relays(self.host, "restore")["state"], "disconnected")
        self.assert_restored_provider(self.config, self.original)

    def test_account_change_after_snapshot_blocks_write_and_restart_even_with_same_config_directory(self):
        for operation, command in [("activate", "tunnel_write"), ("reconnect", "tunnel_reconnect")]:
            with self.subTest(operation=operation):
                self.uid = 0

                def switch_account(host, action, **options):
                    if action == command:
                        self.uid = 1001
                    return self.ssh(host, action, **options)

                with patch.object(self.relays, "ssh", side_effect=switch_account):
                    with self.assertRaisesRegex(ValueError, "SSH 登录账号或 Codex 配置目录已变化"):
                        self.relays(self.host, operation)
                self.assertEqual(self.config.read_bytes(), self.original)
                self.assertFalse(list(self.root.glob("config.toml.inspector-backup-ssh-*")))

    def test_remote_writer_rejects_a_concurrent_edit(self):
        encoded = base64.b64encode(b'model = "new"\n').decode("ascii")
        value = self.ssh(self.host, "tunnel_write", home=str(self.root.resolve()), uid=self.uid,
                         expected={"config.toml": "old"}, updates={"config.toml": encoded})
        self.assertIn("配置已变化", value["error"])
        self.assertEqual(self.config.read_bytes(), self.original)


if __name__ == "__main__":
    unittest.main()
