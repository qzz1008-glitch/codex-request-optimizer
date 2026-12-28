import hashlib
import io
import json
import os
from pathlib import Path
import tempfile
import threading
import unittest
from contextlib import contextmanager
from unittest.mock import Mock, patch
from urllib.request import Request

from packet_inspector.router import atomic_json
from packet_inspector.locking import file_lock
from packet_inspector.updates import ASSET, LEGACY_ASSET, GitHubRedirect, InstallTicket, Updates, clear_update_after_install, version_tuple


class Reply(io.BytesIO):
    def __init__(self, body, link=""):
        super().__init__(body)
        self.headers = {"Link": link}

    def __enter__(self):
        return self
    def __exit__(self, *_args):
        self.close()


class UpdateTests(unittest.TestCase):
    def test_cancelled_upgrade_remains_available_for_a_later_attempt(self):
        self.opener.open.return_value = self.release_reply()
        self.updates.check()
        cached = self.updates.cached()
        atomic_json(self.updates.state_path, {**cached, "state": "upgrading", "upgrade_started": 10})
        atomic_json(self.updates.directory / "upgrade-result.json", {"state": "cancelled", "finished": 11,
                   "error": "已暂不升级，现有服务保持运行。"})
        result = self.updates.status()
        self.assertEqual(result["state"], "available")
        self.assertEqual(result["error"], "")
        self.assertEqual(self.updates.cached()["asset"], cached["asset"])

    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.directory = Path(self.temporary.name)
        self.package = b"verified-upgrade-fixture"
        self.sha = hashlib.sha256(self.package).hexdigest()
        self.release = {"tag_name": "v9.1.1", "prerelease": False, "draft": False,
                        "assets": [{"id": 123, "name": ASSET, "size": len(self.package), "digest": "sha256:" + self.sha}]}
        self.opener = Mock()
        self.updates = Updates(self.directory, self.directory / "config.toml", 47844, "9.1.0", opener=self.opener)

    def release_reply(self):
        return Reply(json.dumps(self.release).encode())

    def test_check_uses_numeric_versions_and_requires_verified_upgrade_asset(self):
        self.opener.open.return_value = self.release_reply()
        result = self.updates.check()
        self.assertEqual(result["state"], "available")
        self.assertEqual(result["latest_version"], "9.1.1")
        self.assertGreater(version_tuple("v0.10.0"), version_tuple("0.9.0"))
        self.assertNotIn("Authorization", dict(self.opener.open.call_args.args[0].header_items()))
        self.release["assets"][0]["digest"] = None
        self.opener.open.return_value = self.release_reply()
        with self.assertRaises(ValueError):
            self.updates.check()

    def test_adjacent_patch_uses_latest_release_notes_without_a_history_request(self):
        self.release["body"] = "## English\r\n\r\nNew fixes\r\n\r\n## 简体中文\r\n\r\n这次修复"
        self.opener.open.return_value = self.release_reply()
        result = self.updates.check()
        self.opener.open.assert_called_once()
        self.assertEqual(result["release_notes"], [{"version": "9.1.1", "zh": "这次修复", "en": "New fixes"}])
        self.assertTrue(result["release_notes_complete"])

    def test_recent_notes_start_at_installed_version_and_leave_pending_update_untouched(self):
        self.opener.open.return_value = self.release_reply()
        self.updates.check()
        before = self.updates.state_path.read_bytes()
        next_page = '<https://api.github.com/repositories/123/releases?page=2>; rel="next"'
        self.opener.open.reset_mock()
        self.opener.open.side_effect = [
            Reply(json.dumps([
                self.release, {"tag_name": "v9.0.9"}, {"tag_name": "v9.0.12", "draft": True},
                {"tag_name": "v9.0.11", "prerelease": True}, {"tag_name": "v9.0.9-beta"},
                {"tag_name": "v9.1.0", "body": "## 简体中文\n当前版本\n\n## English\nInstalled"},
                {"tag_name": "v9.0.10"},
            ]).encode(), next_page),
            Reply(json.dumps([{"tag_name": f"v9.0.{i}"} for i in (9, 8, 7, 6)]).encode(), next_page),
        ]
        notes = self.updates.recent_release_notes()
        self.assertEqual([entry["version"] for entry in notes], ["9.1.0", "9.0.10", "9.0.9", "9.0.8", "9.0.7"])
        self.assertEqual(notes[0], {"version": "9.1.0", "zh": "当前版本", "en": "Installed"})
        self.assertEqual(self.opener.open.call_count, 2)
        self.assertEqual(self.updates.state_path.read_bytes(), before)

    def test_caches_localized_notes_for_the_full_offered_version_range(self):
        self.updates.current_version = "9.0.7"
        self.release["body"] = "## 简体中文\n新版本\n\n## English\nLatest"
        next_page = '<https://api.github.com/repositories/123/releases?per_page=30&page=2>; rel="next"'
        self.opener.open.side_effect = [
            self.release_reply(),
            Reply(json.dumps([
                {"tag_name": "v9.1.1", "body": "## English\nDuplicate"},
                {"tag_name": "v9.0.8", "body": "## English\nEarlier"},
                {"tag_name": "v9.0.9", "draft": True},
                {"tag_name": "v9.0.10", "prerelease": True},
                {"tag_name": "v9.1.1-beta"},
                {"tag_name": "v9.1.2"},
            ]).encode(), next_page),
            Reply(json.dumps([
                {"tag_name": "v9.1.0", "body": "## 简体中文\n中间版本"},
                {"tag_name": "v9.0.7"}, {"tag_name": "v9.0.6"},
            ]).encode()),
        ]
        result = self.updates.check()
        notes = [
            {"version": "9.1.1", "zh": "新版本", "en": "Latest"},
            {"version": "9.1.0", "zh": "中间版本"},
            {"version": "9.0.8", "en": "Earlier"},
        ]
        self.assertTrue(result["release_notes_complete"])
        self.assertEqual(result["release_notes"], notes)
        calls = self.opener.open.call_args_list
        self.assertEqual(len(calls), 3)
        self.assertTrue(calls[-1].args[0].full_url.endswith("/releases?per_page=30&page=2"))
        self.assertEqual(self.updates.status()["release_notes"], notes)
        self.updates.current_version = "9.1.0"
        self.assertEqual(self.updates.status()["release_notes"], notes[:1])

    def test_history_error_does_not_hide_the_available_upgrade(self):
        self.updates.current_version = "9.0.0"
        self.release["body"] = "## English\nStill available"
        self.opener.open.side_effect = [self.release_reply(), OSError("offline")]
        result = self.updates.check()
        self.assertEqual(result["state"], "available")
        self.assertEqual(result["asset"]["name"], ASSET)
        self.assertFalse(result["release_notes_complete"])
        self.assertEqual(result["release_notes"], [{"version": "9.1.1", "en": "Still available"}])

    def test_download_verifies_checksum_then_launches_same_upgrade_engine_with_local_profile(self):
        self.opener.open.side_effect = [self.release_reply(), Reply(self.package)]
        self.updates.check()
        with patch("packet_inspector.updates.github_credential", return_value="fixture-credential"), \
                patch("packet_inspector.updates.subprocess.Popen") as launch:
            state = self.updates.install()
        self.assertEqual(state["state"], "upgrading")
        arguments = launch.call_args.args[0]
        self.assertEqual(Path(arguments[0]).name, ASSET)
        self.assertNotIn("--quiet", arguments)
        self.assertIn("--upgrade", arguments)
        self.assertEqual(arguments[arguments.index("--port") + 1], "47844")
        self.assertEqual(arguments[arguments.index("--data-dir") + 1], str(self.directory.resolve()))
        self.assertNotIn("fixture-credential", self.updates.state_path.read_text())

    def test_download_progress_follows_bytes_even_while_the_network_pauses(self):
        paused, resume = threading.Event(), threading.Event()
        updates, observed = self.updates, []
        first_chunk = len(self.package) * 3 // 8
        expected = first_chunk * 100 // len(self.package)

        class PausedReply(Reply):
            def read(self, size=-1):
                observed.append(updates.status().get("download_percent"))
                if self.tell() == 0:
                    return super().read(first_chunk)
                if self.tell() == first_chunk:
                    paused.set()
                    resume.wait(5)
                return super().read(size)

        self.opener.open.side_effect = [self.release_reply(), PausedReply(self.package)]
        updates.check()
        with patch("packet_inspector.updates.github_credential", return_value=""), \
                patch("packet_inspector.updates.subprocess.Popen") as launch:
            updates.start("install")
            try:
                self.assertTrue(paused.wait(3))
                status = updates.status()
                self.assertEqual(status["state"], "downloading")
                self.assertEqual(status["download_percent"], expected)
                self.assertNotIn("asset", status)
                self.assertNotIn("download_percent", updates.cached())
                self.assertEqual(updates.start("install")["download_percent"], expected)
                launch.assert_not_called()
            finally:
                resume.set()
                updates.task.join(3)
            self.assertEqual(observed, [0, expected, 100])
            self.assertEqual(updates.status()["state"], "upgrading")
            self.assertNotIn("download_percent", updates.status())
            launch.assert_called_once()

    def test_stalled_download_cancels_and_retries_before_the_old_read_returns(self):
        entered, resume, closed = threading.Event(), threading.Event(), threading.Event()

        class Stalled(Reply):
            def read(self, size=-1):
                if not self.tell():
                    return super().read(4)
                entered.set()
                resume.wait(10)
                return super().read(size)

            def close(self):
                super().close()
                closed.set()

        self.opener.open.side_effect = [self.release_reply(), Stalled(self.package), Reply(self.package)]
        updates = self.updates
        updates.check()
        offered = updates.cached()
        with patch("packet_inspector.updates.github_credential", return_value=""), \
                patch("packet_inspector.updates.subprocess.Popen") as launch:
            try:
                updates.start("install")
                self.assertTrue(entered.wait(3))
                status = updates.status()
                self.assertGreater(status["download_percent"], 0)
                old = status["cancel_id"]
                self.assertEqual(updates.cancel("unrelated")["cancel_id"], old)
                updates.cancel(old)
                updates.task.join(2)
                self.assertFalse(updates.task.is_alive())
                self.assertEqual(updates.status()["state"], "available")
                self.assertEqual(updates.cached()["asset"], offered["asset"])
                self.assertNotIn("download_percent", updates.status())
                self.assertFalse(list(self.directory.rglob("*.download")))
                launch.assert_not_called()
                updates.start("install")
                updates.task.join(3)
                retry = updates.status()
                self.assertEqual(retry["state"], "upgrading")
                self.assertNotEqual(old, retry["cancel_id"])
                self.assertEqual(updates.cancel(old)["cancel_id"], retry["cancel_id"])
            finally:
                resume.set()
            self.assertTrue(closed.wait(3))
            self.assertEqual(next(self.directory.rglob(ASSET)).read_bytes(), self.package)
            self.assertNotIn("download_percent", updates.status())
            launch.assert_called_once()

    def test_cancel_during_package_verification_cannot_launch_the_installer(self):
        self.opener.open.side_effect = [self.release_reply(), Reply(self.package)]
        updates = self.updates
        updates.check()

        def verify(_path):
            updates.cancel(updates.status()["cancel_id"])
            return self.sha

        with patch("packet_inspector.updates.github_credential", return_value=""), \
                patch.object(updates, "_hash", side_effect=verify), \
                patch("packet_inspector.updates.subprocess.Popen") as launch:
            updates.start("install")
            updates.task.join(3)
            self.assertEqual(updates.status()["state"], "available")
            self.assertFalse(list(self.directory.rglob("*.download")))
            launch.assert_not_called()

    def test_install_ticket_accepts_only_the_current_job_before_sealing(self):
        self.opener.open.side_effect = [self.release_reply(), Reply(self.package)]
        updates = self.updates
        updates.check()
        with patch("packet_inspector.updates.github_credential", return_value=""), \
                patch("packet_inspector.updates.subprocess.Popen"):
            status = updates.install()
            ticket = InstallTicket.current(self.directory)
            self.assertEqual(status["cancel_id"], ticket.key)
            stopping = updates.cancel(ticket.key)
            self.assertTrue(stopping["cancelling"])
            self.assertNotIn("cancel_id", stopping)
            self.assertTrue(ticket.seal())
            atomic_json(self.directory / "upgrade-result.json", {"state":"cancelled", "finished":status["upgrade_started"]+1})
            self.assertEqual(updates.status()["state"], "available")
            self.assertFalse(ticket.cancelled.exists())
            (self.directory / "upgrade-result.json").unlink()
            status = updates.install()
            retry = InstallTicket.current(self.directory)
            self.assertFalse(retry.seal())
            too_late = updates.cancel(status["cancel_id"])
            self.assertNotIn("cancel_id", too_late)
            self.assertNotIn("cancelling", too_late)
            self.assertEqual(too_late["state"], "upgrading")

    def test_failed_download_removes_progress_and_retry_starts_at_zero(self):
        starts = []

        def download(*_args, **_kwargs):
            starts.append(self.updates.status()["download_percent"])
            return Reply(self.package[:5] if len(starts) == 1 else self.package)

        with patch("packet_inspector.updates.github_credential", return_value=""), \
                patch("packet_inspector.updates.subprocess.Popen") as launch:
            for state in ("error", "upgrading"):
                self.opener.open.return_value = self.release_reply()
                self.updates.check()
                with patch.object(self.updates, "_request", side_effect=download):
                    self.updates.start("install")
                    self.updates.task.join(3)
                self.assertEqual(self.updates.status()["state"], state)
                self.assertNotIn("download_percent", self.updates.status())
            self.assertEqual(starts, [0, 0])
            launch.assert_called_once()

    def test_selects_formal_exe_among_documents_and_legacy_assets(self):
        formal = self.release["assets"][0]
        self.release["assets"] = [
            {**formal, "name":"README.md", "id":121},
            {**formal, "name":LEGACY_ASSET, "id":122},
            formal,
            {**formal, "name":"LICENSE", "id":124},
        ]
        self.opener.open.return_value = self.release_reply()
        selected = self.updates.check()["asset"]
        self.assertEqual((selected["name"], selected["id"]), (ASSET, 123))

    def test_can_still_read_previously_published_legacy_asset(self):
        self.release["assets"][0]["name"] = LEGACY_ASSET
        self.opener.open.return_value = self.release_reply()
        self.assertEqual(self.updates.check()["asset"]["name"], LEGACY_ASSET)

    def test_legacy_asset_retains_its_quiet_launch_protocol(self):
        self.release["assets"][0]["name"] = LEGACY_ASSET
        self.opener.open.side_effect = [self.release_reply(), Reply(self.package)]
        self.updates.check()
        with patch("packet_inspector.updates.github_credential", return_value=""), \
                patch("packet_inspector.updates.subprocess.Popen") as launch:
            self.updates.install()
        arguments = launch.call_args.args[0]
        self.assertIn("--quiet", arguments)
        self.assertNotIn("--upgrade", arguments)

    def test_tampered_download_does_not_execute_or_leave_partial_package(self):
        self.opener.open.side_effect = [self.release_reply(), Reply(b"bad")]
        self.updates.check()
        with patch("packet_inspector.updates.github_credential", return_value=""), \
                patch("packet_inspector.updates.subprocess.Popen") as launch:
            with self.assertRaises(ValueError):
                self.updates.install()
        launch.assert_not_called()
        self.assertEqual(list(self.directory.rglob("*.download")), [])

    def test_repository_change_cannot_install_cached_package_from_previous_repository(self):
        self.opener.open.return_value = self.release_reply()
        self.updates.check()
        self.updates.configure({"repository": "owner/other", "automatic": False})
        with self.assertRaises(ValueError):
            self.updates.install()
        for data in [{"repository": "https://malicious.invalid/repo"}, {"repository": None}, {"automatic": "true"}]:
            with self.assertRaises(ValueError):
                self.updates.configure(data)

    def test_seen_release_survives_rechecks_and_restart_without_hiding_the_upgrade(self):
        self.updates.supported = True
        self.opener.open.return_value = self.release_reply()
        self.updates.check()
        result = self.updates.status()
        self.assertEqual(result["seen_version"], "")
        cached = self.updates.cached()
        seen = self.updates.acknowledge({"repository": result["repository"], "version": "9.1.1"})
        self.assertEqual(seen["seen_version"], "9.1.1")
        self.assertEqual(seen["state"], "available")
        self.assertEqual(self.updates.cached(), cached)
        self.updates.configure({"automatic": False})
        reopened = Updates(self.directory, self.updates.config, 47844, "9.1.0", opener=self.opener)
        reopened.supported = True
        self.opener.open.return_value = self.release_reply()
        reopened.check()
        self.assertEqual(reopened.status()["seen_version"], "9.1.1")
        reopened.configure({"repository": "owner/other"})
        self.assertEqual(reopened.status()["seen_version"], "")

    def test_late_acknowledgement_does_not_clear_another_release_or_source(self):
        self.updates.supported = True
        self.opener.open.return_value = self.release_reply()
        self.updates.check()
        repo = self.updates.settings()["repository"]
        for repository, version in [(repo, "9.1.0"), ("other/source", "9.1.1")]:
            self.assertEqual(self.updates.acknowledge({"repository": repository, "version": version})["seen_version"], "")
        self.assertFalse(self.updates.settings_path.exists())

    def test_local_upgrade_cannot_be_downgraded_by_old_available_state(self):
        self.opener.open.return_value = self.release_reply()
        self.updates.check()
        self.updates.current_version = "9.2.0"
        with patch("packet_inspector.updates.subprocess.Popen") as launch:
            with self.assertRaises(ValueError):
                self.updates.install()
        launch.assert_not_called()
        self.assertEqual(self.updates.status()["state"], "current")

    def test_new_worker_retires_old_busy_state_only_after_verified_handover(self):
        self.opener.open.return_value = self.release_reply()
        offer = self.updates.check()
        for state, version in (("downloading", "9.1.1"), ("upgrading", "9.1.10")):
            with self.subTest(state=state):
                atomic_json(self.updates.state_path, {**offer, "state": state, "upgrade_started": 1, "error": "old"})
                worker = Updates(self.directory, self.updates.config, 47844, version, opener=self.opener)
                with file_lock(self.directory / "upgrade.lock"):
                    self.assertEqual(worker.status()["state"], state)
                    self.assertEqual(worker.cached()["state"], state)
                status = worker.status()
                self.assertEqual(status["state"], "idle")
                self.assertEqual(status["current_version"], version)
                self.assertEqual(set(worker.cached()), {"state", "attempted"})

    def test_successful_install_clears_the_previous_job_and_only_its_files(self):
        self.opener.open.return_value = self.release_reply()
        offer = self.updates.check()
        folder = self.directory / "updates" / offer["latest_version"]
        folder.mkdir(parents=True)
        (folder / ASSET).write_bytes(self.package)
        (folder / ASSET).with_suffix(".download").write_bytes(b"partial")
        (folder / "other.exe").write_bytes(b"unrelated")
        manual = self.directory / ASSET
        manual.write_bytes(b"manual")
        with file_lock(self.directory / "upgrade.lock"):
            clear_update_after_install(self.directory, manual)
        self.assertEqual([item.name for item in folder.iterdir()], ["other.exe"])
        self.assertEqual(manual.read_bytes(), b"manual")
        self.assertEqual(self.updates.status()["state"], "idle")
        self.updates.periodic_checks = True
        with patch.object(self.updates, "start") as start:
            self.updates.poll()
            start.assert_not_called()

    def test_manual_upgrade_during_slow_download_discards_late_bytes_and_errors(self):
        for failure in (False, True):
            with self.subTest(failure=failure):
                entered, resume = threading.Event(), threading.Event()
                class SlowReply(Reply):
                    def read(self, size=-1):
                        if not self.tell():
                            return super().read(5)
                        entered.set()
                        resume.wait(3)
                        if failure:
                            raise TimeoutError()
                        return super().read(size)

                response = SlowReply(self.package)
                self.opener.open.side_effect = [self.release_reply(), response]
                self.updates.check()
                with patch("packet_inspector.updates.github_credential", return_value=""), \
                        patch("packet_inspector.updates.subprocess.Popen") as launch:
                    self.updates.start("install")
                    try:
                        self.assertTrue(entered.wait(2))
                        self.assertEqual(self.updates.status()["download_percent"], 500 // len(self.package))
                        partial = next(self.directory.rglob("*.download"))
                        self.assertEqual(partial.read_bytes(), self.package[:5])
                        with file_lock(self.directory / "upgrade.lock", blocking=False):
                            clear_update_after_install(self.directory)
                        self.assertFalse(partial.exists())
                        status = self.updates.status()
                        self.assertEqual(status["state"], "idle")
                        self.assertNotIn("download_percent", status)
                    finally:
                        resume.set()
                        self.updates.task.join(timeout=3)
                    self.assertFalse(self.updates.task.is_alive())
                    launch.assert_not_called()
                self.assertTrue(response.closed)
                self.assertFalse(list(self.directory.rglob("*.download")))
                self.assertFalse(list(self.directory.rglob(ASSET)))
                self.assertEqual(self.updates.cached()["state"], "idle")

    def test_manual_upgrade_during_cached_package_verification_cannot_launch_again(self):
        self.opener.open.return_value = self.release_reply()
        offer = self.updates.check()
        package = self.directory / "updates" / offer["latest_version"] / ASSET
        package.parent.mkdir(parents=True)
        package.write_bytes(self.package)
        def verify(_path):
            with file_lock(self.directory / "upgrade.lock"):
                clear_update_after_install(self.directory)
            return self.sha
        with patch.object(self.updates, "_hash", side_effect=verify), \
                patch("packet_inspector.updates.subprocess.Popen") as launch:
            self.assertEqual(self.updates.install()["state"], "idle")
            self.assertFalse(package.exists())
            launch.assert_not_called()

    def test_superseded_check_cannot_start_automatic_install_or_restore_stale_offer(self):
        self.updates.configure({"automatic": True})
        for failure in (False, True):
            def handover(*args, **kwargs):
                with file_lock(self.directory / "upgrade.lock"):
                    clear_update_after_install(self.directory)
                if failure:
                    raise TimeoutError()
                return self.release_reply()
            with self.subTest(failure=failure), patch.object(self.updates, "install") as install:
                self.opener.open.side_effect = [self.release_reply()]
                self.updates.check()
                self.opener.open.side_effect = handover
                self.updates.start("check")
                self.updates.task.join(timeout=3)
                install.assert_not_called()
                self.assertEqual(self.updates.cached()["state"], "idle")
                self.assertTrue(self.updates.settings()["automatic"])

    def test_redirect_rejects_non_github_host_and_removes_credential_for_download_host(self):
        handler = GitHubRedirect()
        request = Request("https://api.github.com/repos/owner/repo/releases/assets/1", headers={"Authorization": "Bearer fixture"})
        target = handler.redirect_request(request, None, 302, "redirect", {}, "https://release-assets.githubusercontent.com/asset.exe")
        self.assertIsNone(target.get_header("Authorization"))
        for address in ["http://github.com/file", "https://malicious.invalid/file", "https://github.com.malicious.invalid/file"]:
            with self.assertRaises(ValueError):
                handler.redirect_request(request, None, 302, "redirect", {}, address)

    def test_automatic_check_is_opt_in_and_reads_persisted_preferences(self):
        with patch.object(self.updates, "start") as start:
            self.updates.poll()
            start.assert_not_called()
            self.updates.configure({"automatic": True})
            self.updates.poll()
            start.assert_called_once_with("check", periodic=False)

    def test_only_a_manual_check_confirms_the_installed_version(self):
        self.release["tag_name"] = "v9.1.0"
        for options, confirmation in (({"periodic": True}, None), ({"manual": True}, "9.1.0"), ({}, None)):
            with self.subTest(options=options):
                self.opener.open.return_value = self.release_reply()
                self.updates.start("check", **options)
                self.updates.task.join(timeout=3)
                status = self.updates.status()
                self.assertEqual(status["state"], "current")
                self.assertEqual(status.get("manually_confirmed_version"), confirmation)

    def test_periodic_check_fetches_release_at_startup_then_every_six_hours(self):
        self.updates.periodic_checks = True
        first = self.release_reply()
        self.release["tag_name"] = "v9.1.2"
        self.opener.open.side_effect = [first, self.release_reply(), Reply(b"[]")]
        start, interval = 100_000, 6 * 3600
        with patch("packet_inspector.updates.time.time", return_value=start) as wall_time, \
                patch("packet_inspector.updates.time.monotonic", return_value=start) as clock, \
                patch.object(self.updates, "install") as install:
            self.updates.poll()
            self.updates.task.join(timeout=3)
            self.assertEqual(self.updates.status()["latest_version"], "9.1.1")

            wall_time.return_value = clock.return_value = start + interval - 60
            self.updates.poll()
            self.assertEqual(self.opener.open.call_count, 1)

            wall_time.return_value = clock.return_value = start + interval
            self.updates.poll()
            self.updates.task.join(timeout=3)
            self.assertEqual(self.updates.status()["latest_version"], "9.1.2")
            install.assert_not_called()

    def test_failed_periodic_check_keeps_available_release(self):
        self.opener.open.return_value = self.release_reply()
        self.updates.check()
        self.opener.open.side_effect = OSError("offline")
        self.updates.start("check", periodic=True)
        self.updates.task.join(timeout=3)
        status = self.updates.status()
        self.assertEqual((status["state"], status["latest_version"], status["error"]), ("available", "9.1.1", ""))

    def test_first_failed_check_leaves_version_status_idle(self):
        self.opener.open.side_effect = OSError("offline")
        for periodic in (True, False):
            with self.subTest(periodic=periodic):
                self.updates.start("check", periodic=periodic)
                self.updates.task.join(timeout=3)
                status = self.updates.status()
                self.assertEqual((status["state"], status["error"]), ("idle", ""))
                self.assertNotIn("latest_version", status)
                self.assertGreater(status["attempted"], 0)
        self.updates.periodic_checks = True
        with patch.object(self.updates, "start") as start:
            self.updates.poll()
            start.assert_not_called()

    @unittest.skipUnless(os.name == "nt", "Windows file replacement sharing")
    def test_offline_check_resets_status_while_a_reader_closes(self):
        def offline(*args, **kwargs):
            reader = self.updates.state_path.open("rb")
            timer = threading.Timer(.1, reader.close)
            timer.start()
            self.addCleanup(timer.join)
            raise OSError("offline")

        self.opener.open.side_effect = offline
        self.updates.start("check")
        self.updates.task.join(timeout=3)
        self.assertFalse(self.updates.task.is_alive())
        status = self.updates.status()
        self.assertEqual((status["state"], status["error"]), ("idle", ""))
        self.opener.open.assert_called_once()
        self.assertFalse(list(self.updates.state_path.parent.glob("update-state.json.*.tmp")))

    def test_periodic_check_skips_running_upgrade(self):
        self.updates.periodic_checks = True
        atomic_json(self.updates.state_path, {"state": "upgrading", "upgrade_started": 10})
        with patch.object(self.updates, "start") as start:
            self.updates.poll()
            start.assert_not_called()

    def test_queued_install_reports_busy_before_first_state_write(self):
        self.opener.open.return_value = self.release_reply()
        self.updates.check()
        entered, release = threading.Event(), threading.Event()

        def install():
            entered.set()
            release.wait(3)
            atomic_json(self.updates.state_path, {**self.updates.cached(), "state": "upgrading"})

        with patch.object(self.updates, "install", side_effect=install) as work:
            try:
                result = self.updates.start("install")
                self.assertTrue(entered.wait(1))
                self.assertEqual(self.updates.cached()["state"], "available")
                self.assertEqual(result["state"], "downloading")
                self.assertEqual(result["download_percent"], 0)
                self.assertEqual(self.updates.status()["state"], "downloading")
                task = self.updates.task
                self.assertEqual(self.updates.start("install")["state"], "downloading")
                self.assertIs(self.updates.task, task)
            finally:
                release.set()
                self.updates.task.join(timeout=3)
            self.assertEqual(work.call_count, 1)
        self.assertEqual(self.updates.status()["state"], "upgrading")

    def test_pending_check_reports_busy_and_returns_to_terminal_state(self):
        self.opener.open.return_value = self.release_reply()
        entered, release = threading.Event(), threading.Event()

        @contextmanager
        def lock(*_args, **_kwargs):
            entered.set()
            release.wait(3)
            yield

        with patch("packet_inspector.updates.file_lock", side_effect=lock):
            try:
                result = self.updates.start("check")
                self.assertTrue(entered.wait(1))
                self.assertEqual(self.updates.cached()["state"], "idle")
                self.assertEqual(result["state"], "checking")
                self.assertEqual(self.updates.status()["state"], "checking")
                self.assertEqual(self.updates.start("install")["state"], "checking")
            finally:
                release.set()
                self.updates.task.join(timeout=3)
        self.assertEqual(self.updates.status()["state"], "available")

    def test_success_and_failure_from_detached_executable_are_visible_in_settings(self):
        atomic_json(self.updates.state_path, {"state": "upgrading", "upgrade_started": 10})
        atomic_json(self.directory / "upgrade-result.json", {"state": "complete", "finished": 11})
        self.assertEqual(self.updates.status()["state"], "complete")
        atomic_json(self.updates.state_path, {"state": "upgrading", "upgrade_started": 12})
        atomic_json(self.directory / "upgrade-result.json", {"state": "failed", "error": "fixture", "finished": 13})
        self.assertEqual(self.updates.status()["error"], "fixture")


if __name__ == "__main__":
    unittest.main()
