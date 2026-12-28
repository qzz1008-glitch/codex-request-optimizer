"""GitHub Releases delivery. Credentials stay in memory and never enter the bundle."""
from __future__ import annotations

import hashlib
from http.client import HTTPException
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import threading
import time
import uuid
from urllib.error import HTTPError
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener

from . import VERSION
from .locking import file_lock
from .managed_runtime import retry_windows_replace
from .proxy_settings import SelectedProxyHandler, system_proxies
from .router import atomic_json

ASSET = "CodexPacketInspector.exe"
LEGACY_ASSET = "CodexRequestOptimizer-Upgrade.exe"
REPOSITORY = re.compile(r"[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+")
VERSION_CHECK_INTERVAL = 6 * 3600
RELEASE_JSON_LIMIT = 2 * 1024 * 1024
RECENT_RELEASE_COUNT = 5
RELEASE_LANGUAGE_HEADING = re.compile(r"^#{1,6}[ \t]+(简体中文|中文|English)[ \t]*#*[ \t]*$", re.I | re.M)


def version_tuple(value):
    match = re.fullmatch(r"v?(\d+)\.(\d+)\.(\d+)", str(value))
    if not match:
        raise ValueError("版本号格式无效。")
    return tuple(int(part) for part in match.groups())


def read_release_json(response):
    raw = response.read(RELEASE_JSON_LIMIT + 1)
    if len(raw) > RELEASE_JSON_LIMIT:
        raise ValueError("版本信息过大。")
    return json.loads(raw)


def localized_release_notes(release):
    notes = {"version": str(release["tag_name"]).removeprefix("v")}
    body = release.get("body")
    if not isinstance(body, str):
        return notes
    body = body.replace("\r\n", "\n").replace("\r", "\n")
    headings = list(RELEASE_LANGUAGE_HEADING.finditer(body))
    for index, heading in enumerate(headings):
        end = headings[index + 1].start() if index + 1 < len(headings) else len(body)
        content = body[heading.end():end].strip()
        if content:
            language = "en" if heading.group(1).lower() == "english" else "zh"
            notes[language] = content
    return notes


def github_credential():
    token = os.environ.get("GH_TOKEN") or os.environ.get("GITHUB_TOKEN")
    if token:
        return token.strip()
    paths = [shutil.which("gh")]
    for root in (os.environ.get("LOCALAPPDATA"), os.environ.get("ProgramFiles")):
        if root:
            paths.extend([str(Path(root) / "Programs/GitHub CLI/bin/gh.exe"), str(Path(root) / "GitHub CLI/gh.exe")])
    executable = next((path for path in paths if path and Path(path).is_file()), None)
    if executable:
        try:
            result = subprocess.run([executable, "auth", "token", "--hostname", "github.com"],
                                    stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=8,
                                    creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
            if result.returncode == 0:
                return result.stdout.decode().strip()
        except (OSError, subprocess.TimeoutExpired):
            pass
    return ""


class GitHubRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        target = urlsplit(newurl)
        if (target.scheme != "https" or target.username or target.password or target.port not in {None, 443}
                or target.hostname not in {"api.github.com", "github.com", "release-assets.githubusercontent.com",
                                           "objects.githubusercontent.com", "github-releases.githubusercontent.com"}):
            raise ValueError("更新下载跳转到了不受支持的地址。")
        redirected = super().redirect_request(req, fp, code, msg, headers, newurl)
        if redirected is not None and target.hostname != urlsplit(req.full_url).hostname:
            redirected.remove_header("Authorization")
        return redirected


def github_opener():
    return build_opener(SelectedProxyHandler(system_proxies()), GitHubRedirect())


def _read_update_state(path):
    try:
        state = json.loads(path.read_text(encoding="utf8"))
        if isinstance(state, dict):
            return state
    except (OSError, ValueError):
        pass
    return {"state": "idle"}


class InstallTicket:
    """The settings worker and the detached installer race to claim one file."""

    def __init__(self, directory, key):
        self.key = key
        self.pending = directory / "updates" / (key + ".pending")
        self.cancelled = self.pending.with_suffix(".cancelled")

    @classmethod
    def from_state(cls, directory, state):
        key = state.get("install_id")
        if state.get("state") == "upgrading" and isinstance(key, str) and re.fullmatch("[0-9a-f]{32}", key):
            return cls(directory, key)
        return None

    @classmethod
    def current(cls, directory):
        return cls.from_state(directory, _read_update_state(directory / "update-state.json"))

    def cancel(self):
        try:
            self.pending.replace(self.cancelled)
        except FileNotFoundError:
            pass  # The installer has already closed the cancellation window.

    def seal(self):
        self.pending.unlink(missing_ok=True)
        return self.cancelled.exists()

    def discard(self):
        self.pending.unlink(missing_ok=True)
        self.cancelled.unlink(missing_ok=True)


class _Download:
    def __init__(self):
        self.key = uuid.uuid4().hex
        self.cancelled = False
        self.done = threading.Event()
        self.error = None


def clear_update_after_install(directory, launcher=None):
    """Forget the previous settings job under upgrade.lock after a verified install."""
    path = directory / "update-state.json"
    cached = _read_update_state(path)
    if not path.exists():
        return
    # Invalidate the job first. Only the periodic check cooldown survives.
    atomic_json(path, {"state": "idle", "attempted": time.time()})
    ticket = InstallTicket.from_state(directory, cached)
    if ticket:
        ticket.discard()
    target = cached.get("latest_version")
    if not target:
        return
    version_tuple(target)
    folder = directory.resolve() / "updates" / target
    if not folder.is_dir() or folder.resolve() != folder:
        return
    asset = cached.get("asset")
    name = asset.get("name", ASSET) if isinstance(asset, dict) else ASSET
    if name not in {ASSET, LEGACY_ASSET}:
        return
    package = folder / name
    retry_windows_replace(package.with_suffix(".download").unlink, True)
    if package != launcher:
        retry_windows_replace(package.unlink, True)


class Updates:
    def __init__(self, directory, config, port, current_version=VERSION, *, opener=None, periodic_checks=False):
        self.supported = os.name == "nt"
        self.directory, self.config = Path(directory), Path(config)
        self.port, self.current_version = port, current_version
        self.directory.mkdir(parents=True, exist_ok=True)
        self.settings_path, self.state_path = self.directory / "updates.json", self.directory / "update-state.json"
        channel = json.loads(Path(__file__).with_name("update_channel.json").read_text(encoding="utf8"))
        self.defaults = {"repository": channel["repository"], "automatic": False, "seen_version": ""}
        self.opener = opener or github_opener()
        self.guard, self.task = threading.Lock(), None
        self.pending = None
        self._download = None
        self._download_percent = None
        self.periodic_checks = periodic_checks
        self.next_poll = 0

    def settings(self):
        saved = json.loads(self.settings_path.read_text(encoding="utf8")) if self.settings_path.exists() else {}
        return {**self.defaults, **saved}

    def cached(self):
        return _read_update_state(self.state_path)

    def _replace_state(self, previous, updated, *, blocking=True):
        # A manual upgrade runs independently of update-check.lock. Serialize
        # only local state transitions with handover, never the network I/O.
        try:
            with file_lock(self.directory / "upgrade.lock", blocking=blocking):
                if self.cached() != previous:
                    return False
                atomic_json(self.state_path, updated)
                return True
        except BlockingIOError:
            return False

    def status(self):
        cached = self.cached()
        # Recover a stale download left by a previous version of the updater.
        if (cached.get("state") in {"downloading", "upgrading"} and cached.get("latest_version")
                and version_tuple(cached["latest_version"]) <= version_tuple(self.current_version)):
            try:
                with file_lock(self.directory / "upgrade.lock", blocking=False):
                    if self.cached() == cached:
                        clear_update_after_install(self.directory)
                    cached = self.cached()
            except OSError:
                cached = self.cached()
        if cached.get("state") == "available":
            installed = version_tuple(self.current_version)
            if version_tuple(cached["latest_version"]) <= installed:
                settled = {"state": "current", "checked": cached.get("checked", 0)}
                if self._replace_state(cached, settled, blocking=False):
                    cached = settled
            elif cached.get("release_notes"):
                cached["release_notes"] = [note for note in cached["release_notes"] if version_tuple(note["version"]) > installed]
        result_path = self.directory / "upgrade-result.json"
        if cached.get("state") == "upgrading" and result_path.exists():
            result = json.loads(result_path.read_text(encoding="utf8"))
            if result.get("finished", 0) >= cached.get("upgrade_started", 0):
                cancelled = result.get("state") == "cancelled"
                settled = {**cached, "state": "available" if cancelled else "complete" if result.get("state") == "complete" else "error",
                           "error": "" if cancelled else result.get("error", ""), "finished": result.get("finished")}
                settled.pop("install_id", None)
                if self._replace_state(cached, settled, blocking=False):
                    ticket = InstallTicket.from_state(self.directory, cached)
                    if ticket:
                        ticket.discard()
                    cached = settled
        pending = self.pending
        if pending and self.task and self.task.is_alive() and pending[1] == cached:
            # A queued thread may not have written its first state yet. Report
            # it as busy so the UI cannot drop feedback or submit it twice.
            cached = {**cached, "state": "checking" if pending[0] == "check" else "downloading", "error": ""}
        # Live progress belongs to this worker. Don't rewrite the release
        # cache (including the release notes) for every chunk.
        percent = self._download_percent
        if cached.get("state") == "downloading" and percent is not None:
            cached["download_percent"] = percent
        download = self._download
        ticket = InstallTicket.from_state(self.directory, cached)
        if cached.get("state") == "downloading" and download:
            if download.cancelled:
                cached["cancelling"] = True
            else:
                cached["cancel_id"] = download.key
        elif ticket:
            if ticket.pending.exists():
                cached["cancel_id"] = ticket.key
            elif ticket.cancelled.exists():
                cached["cancelling"] = True
        return {**self.settings(), **{key: value for key, value in cached.items() if key not in {"asset", "install_id"}},
                "current_version": self.current_version, "supported": self.supported}

    def cancel(self, key):
        if not self.supported or not isinstance(key, str) or not key:
            raise ValueError("无效的更新操作。")
        with self.guard:
            ticket = InstallTicket.current(self.directory)
            if ticket and ticket.key == key:
                ticket.cancel()
            elif self._download and self._download.key == key:
                self._download.cancelled = True
                self._download.done.set()
        return self.status()

    def configure(self, data):
        if not self.supported:
            raise ValueError("Linux 服务器版请通过替换 Linux 安装包更新。")
        current = self.settings()
        repository = data.get("repository", current["repository"])
        if not isinstance(repository, str):
            raise ValueError("仓库格式应为 owner/repository。")
        repository = repository.strip()
        if not REPOSITORY.fullmatch(repository) or repository.count("/") != 1 or ".." in repository:
            raise ValueError("仓库格式应为 owner/repository。")
        automatic = data.get("automatic", current["automatic"])
        if not isinstance(automatic, bool):
            raise ValueError("自动升级设置必须为布尔值。")
        seen = current["seen_version"] if repository == current["repository"] else ""
        atomic_json(self.settings_path, {"repository": repository, "automatic": automatic, "seen_version": seen})
        if repository != current["repository"]:
            atomic_json(self.state_path, {"state": "idle"})
        self.next_poll = 0
        return self.status()

    def acknowledge(self, data):
        """Remember only the release shown on the settings button, never a newer result."""
        current = self.settings()
        cached = self.cached()
        version = data.get("version")
        if (self.supported and cached.get("state") in {"available", "checking"} and cached.get("asset")
                and data.get("repository") == current["repository"] == cached.get("repository")
                and version and version == cached.get("latest_version") and version != current["seen_version"]):
            atomic_json(self.settings_path, {**current, "seen_version": version})
        return self.status()

    def _request(self, url, token="", binary=False):
        if not url.startswith("https://api.github.com/"):
            raise ValueError("无效的 GitHub API 地址。")
        headers = {"User-Agent": "CodexRequestOptimizer/" + self.current_version,
                   "Accept": "application/octet-stream" if binary else "application/vnd.github+json",
                   "X-GitHub-Api-Version": "2026-03-10"}
        if token:
            headers["Authorization"] = "Bearer " + token
        return self.opener.open(Request(url, headers=headers), timeout=30)

    def _open_release(self, url):
        try:
            return self._request(url), ""
        except HTTPError as exc:
            if exc.code not in {401, 403, 404}:
                raise
            token = github_credential()
            if not token:
                raise ValueError("仓库尚无正式版本，或私有仓库需要先登录 GitHub CLI。") from None
            return self._request(url, token), token

    def _published_releases(self, api, token=None):
        page = 1
        while True:
            url = f"{api}?per_page=30&page={page}"
            if token is None:
                response, token = self._open_release(url)
            else:
                response = self._request(url, token)
            with response:
                releases = read_release_json(response)
                pagination = response.headers.get("Link", "")
            if not isinstance(releases, list):
                raise ValueError("版本列表格式无效。")
            published = {}
            for release in releases:
                if not isinstance(release, dict) or release.get("draft") or release.get("prerelease"):
                    continue
                try:
                    version = version_tuple(release.get("tag_name"))
                except ValueError:
                    continue
                published.setdefault(version, release)
            yield from sorted(published.items(), reverse=True)
            if not releases or not re.search(r';\s*rel="next"', pagination):
                return
            page += 1

    def recent_release_notes(self):
        """Read the installed release and its predecessors without running an update check."""
        installed = version_tuple(self.current_version)
        api = "https://api.github.com/repos/" + self.settings()["repository"] + "/releases"
        notes = {}
        for version, release in self._published_releases(api):
            if version <= installed and version not in notes:
                notes[version] = localized_release_notes(release)
                if len(notes) == RECENT_RELEASE_COUNT:
                    break
        return [notes[version] for version in sorted(notes, reverse=True)]

    def _release_notes(self, api, token, latest_release, installed, latest):
        notes = {latest: localized_release_notes(latest_release)}
        # Within one minor version, this is the largest possible number of matches.
        expected = latest[2] - installed[2] if latest[:2] == installed[:2] else None
        if len(notes) == expected:
            return list(notes.values()), True

        complete = True
        try:
            for version, release in self._published_releases(api, token):
                if installed < version < latest and version not in notes:
                    notes[version] = localized_release_notes(release)
                    if len(notes) == expected:
                        break
        except (OSError, ValueError, HTTPException):
            complete = False
        return [notes[version] for version in sorted(notes, reverse=True)], complete

    def check(self, *, manual=False, previous=None):
        if not self.supported:
            raise ValueError("Linux 服务器版不使用 Windows EXE 更新源。")
        if previous is None:
            previous = self.cached()
        repository = self.settings()["repository"]
        api = "https://api.github.com/repos/" + repository + "/releases"
        response, token = self._open_release(api + "/latest")
        with response:
            release = read_release_json(response)
        latest = str(release["tag_name"]).removeprefix("v")
        installed, offered = version_tuple(self.current_version), version_tuple(latest)
        newer = offered > installed
        if release.get("draft") or release.get("prerelease"):
            raise ValueError("更新源返回了非正式版本。")
        result = {"state": "available" if newer else "current", "latest_version": latest,
                  "checked": time.time(), "repository": repository, "error": "",
                  "release_url": "https://github.com/" + repository + "/releases/tag/v" + latest}
        if manual and not newer:
            result["manually_confirmed_version"] = self.current_version
        if newer:
            asset = next((item for item in release.get("assets", []) if item.get("name") == ASSET), None)
            if asset is None:
                asset = next((item for item in release.get("assets", []) if item.get("name") == LEGACY_ASSET), None)
            if not asset or not isinstance(asset.get("digest"), str) or not re.fullmatch(r"sha256:[0-9a-f]{64}", asset["digest"]):
                raise ValueError("新版缺少带 SHA-256 校验的正式版 EXE。")
            if not isinstance(asset.get("id"), int) or not isinstance(asset.get("size"), int) or not 0 < asset["size"] <= 300 * 1024 * 1024:
                raise ValueError("正式版文件信息无效。")
            result["asset"] = {"id": asset["id"], "name": asset["name"], "size": asset["size"], "sha256": asset["digest"][7:]}
            result["release_notes"], result["release_notes_complete"] = self._release_notes(api, token, release, installed, offered)
        return result if self._replace_state(previous, result) else None

    def _receive(self, job, temporary, release):
        # Opening a connection or reading a chunk can block. A cancelled reader
        # may finish later, but cannot write into another attempt's file.
        try:
            asset = release["asset"]
            token = github_credential()
            if job.cancelled:
                return
            url = "https://api.github.com/repos/" + release["repository"] + "/releases/assets/" + str(asset["id"])
            received = 0
            with self._request(url, token, binary=True) as response:
                while not job.cancelled and (chunk := response.read(64 * 1024)):
                    if received + len(chunk) > asset["size"]:
                        raise ValueError("正式版文件大小与版本信息不符。")
                    with self.guard:
                        if job.cancelled:
                            return
                        # Close the handle during network reads so a manual
                        # install can unlink it. r+b never recreates a file.
                        with temporary.open("r+b") as stream:
                            stream.seek(received)
                            stream.write(chunk)
                        received += len(chunk)
                        self._download_percent = received * 100 // asset["size"]
            if received != asset["size"]:
                raise ValueError("正式版文件 SHA-256 校验失败。")
        except Exception as exc:
            job.error = exc
        finally:
            job.done.set()

    def install(self):
        if not self.supported:
            raise ValueError("Linux 服务器版请通过替换 Linux 安装包更新。")
        cached = self.cached()
        if cached.get("repository") != self.settings()["repository"] or cached.get("state") not in {"available", "downloading"}:
            raise ValueError("请先检查更新。")
        if version_tuple(cached["latest_version"]) <= version_tuple(self.current_version):
            raise ValueError("当前版本无需升级，请重新检查。")
        asset = cached["asset"]
        folder = self.directory / "updates" / cached["latest_version"]
        folder.mkdir(parents=True, exist_ok=True)
        asset_name = asset.get("name", ASSET)
        if asset_name not in {ASSET, LEGACY_ASSET}:
            raise ValueError("更新文件名无效。")
        executable = folder / asset_name
        job = self._download or _Download()
        self._download_percent = 0
        downloading = {**cached, "state": "downloading"}
        if job.cancelled or not self._replace_state(cached, downloading):
            return self.status()
        temporary = executable.with_suffix(".download")
        ticket = InstallTicket(self.directory, job.key) if asset_name == ASSET else None
        try:
            if not executable.exists() or self._hash(executable) != asset["sha256"]:
                temporary.write_bytes(b"")
                if self.cached() != downloading or job.cancelled:
                    return self.status()
                threading.Thread(target=self._receive, args=(job, temporary, cached), daemon=True).start()
                job.done.wait()
                if job.cancelled:
                    return self.status()
                if job.error:
                    raise job.error
                if self._hash(temporary) != asset["sha256"]:
                    raise ValueError("正式版文件 SHA-256 校验失败。")
                with file_lock(self.directory / "upgrade.lock"):
                    if self.cached() != downloading or job.cancelled:
                        return self.status()
                    temporary.replace(executable)
            upgrading = {**cached, "state": "upgrading", "upgrade_started": time.time()}
            with self.guard:
                if job.cancelled:
                    return self.status()
                if ticket:
                    ticket.pending.touch(exist_ok=False)
                    upgrading["install_id"] = ticket.key
                if not self._replace_state(downloading, upgrading):
                    if ticket:
                        ticket.discard()
                    return self.status()
                self._download = None
            subprocess.Popen([str(executable), *(["--upgrade"] if asset_name == ASSET else ["--quiet"]), "--data-dir", str(self.directory.resolve()),
                              "--config", str(self.config.resolve()), "--port", str(self.port)],
                             env={**os.environ, "PYINSTALLER_RESET_ENVIRONMENT": "1"},
                             creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        except Exception:
            if ticket:
                ticket.discard()
            if not job.cancelled:
                raise
        finally:
            temporary.unlink(missing_ok=True)
            if job.cancelled:
                self._replace_state(downloading, {**cached, "state": "available", "error": ""})
        return self.status()

    @staticmethod
    def _hash(path):
        with Path(path).open("rb") as stream:
            return hashlib.file_digest(stream, "sha256").hexdigest()

    def _check_with_status(self, previous, periodic, *, manual):
        attempted = time.time()
        checking = {**previous, "state": "checking", "error": "",
                    "attempted": attempted, "periodic_check": periodic}
        if not self._replace_state(previous, checking):
            return None
        try:
            return self.check(manual=manual, previous=checking)
        except Exception:
            state = previous.get("state")
            if state not in {"available", "current", "complete"}:
                state = "idle"
                if previous.get("latest_version"):
                    state = "available" if previous.get("asset") else "current"
            cached = {**previous, "state": state, "attempted": attempted, "error": ""}
            cached.pop("periodic_check", None)
            self._replace_state(checking, cached)
            return None

    def start(self, action, *, periodic=False, manual=False):
        if not self.supported:
            raise ValueError("Linux 服务器版请通过替换 Linux 安装包更新。")
        if action not in {"check", "install"}:
            raise ValueError("无效的更新操作。")
        with self.guard:
            if self.task and self.task.is_alive():
                return self.status()
            previous = self.cached()
            if previous.get("state") == "upgrading":
                return self.status()
            self.pending = (action, previous)
            self._download = _Download() if action == "install" else None
            self._download_percent = 0 if action == "install" else None
            def run():
                try:
                    with file_lock(self.directory / "update-check.lock", blocking=False):
                        if self.cached() != previous:
                            return
                        try:
                            if action == "check":
                                checked = self._check_with_status(previous, periodic, manual=manual)
                                if (periodic or checked is None or checked["state"] != "available"
                                        or not self.settings()["automatic"]):
                                    return
                                self._download = _Download()
                            self.install()
                        except Exception as exc:
                            cached = self.cached()
                            if cached != previous and cached.get("state") not in {"downloading", "upgrading"}:
                                return
                            # Keep the diagnostic short and avoid persisting request details.
                            error = str(exc)[:300] if isinstance(exc, ValueError) else "检查或升级失败：" + type(exc).__name__
                            self._replace_state(cached, {**cached, "state": "error", "error": error})
                except BlockingIOError:
                    pass
                finally:
                    self.pending = None
                    self._download_percent = None
                    self._download = None
            self.task = threading.Thread(target=run, daemon=True)
            self.task.start()
        return self.status()

    def poll(self):
        now = time.monotonic()
        if not self.supported or now < self.next_poll:
            return
        self.next_poll = now + 60
        automatic = self.settings()["automatic"]
        if not automatic and not self.periodic_checks:
            return
        cached = self.status()
        if cached.get("state") == "upgrading":
            return
        checked, attempted = cached.get("checked", 0), cached.get("attempted", 0)
        if time.time() - max(checked, attempted) >= VERSION_CHECK_INTERVAL:
            self.start("check", periodic=not automatic)
