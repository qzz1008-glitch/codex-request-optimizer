"""Retain compacted user attachments and expire unused image files."""
from dataclasses import dataclass
import os
import re
from pathlib import Path
import tempfile
import threading
import time

from .image_names import (MAX_IMAGE_DIRECTORY_BYTES, SHORT_IMAGE_NAME, SHORT_IMAGE_STEM,
                          check_image_path_length, registered_image_names, retain_image_file, verified_image_file)
from .locking import file_lock

MAX_IMAGE_BYTES = 50 * 1024 * 1024
MAX_ATTACHMENTS_BYTES = 256 * 1024 * 1024
ATTACHMENT_TTL = 7 * 24 * 3600
CLEANUP_INTERVAL = 600
ATTACHMENT_NAME = re.compile(
    rf"(?:{SHORT_IMAGE_STEM}|[a-f0-9]{{64}}|[a-f0-9]{{32}}|i-[a-f0-9]{{30}}|i-[a-f0-9]{{1,28}}-[1-9][0-9]*)"
    r"\.(?:png|jpe?g|webp|gif)", re.I)
STAGING_NAME = re.compile(r"(?:\.clipboard-)?[0-9a-f]{32}\.new")


def resolve_image_directory(data_dir, value=""):
    if not isinstance(value, str) or "\x00" in value:
        raise ValueError("图片保存路径必须是绝对文件夹路径。")
    if not value.strip():
        return (Path(data_dir) / "images").resolve()
    try:
        directory = Path(os.path.expandvars(value.strip())).expanduser()
        if not directory.is_absolute():
            raise ValueError("图片保存路径必须是绝对文件夹路径。")
        return directory.resolve()
    except (OSError, RuntimeError):
        raise ValueError("无法访问图片保存路径，请检查文件夹路径。") from None


def check_image_directory(directory):
    check_image_path_length(directory, MAX_IMAGE_DIRECTORY_BYTES)
    try:
        directory.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryFile(prefix=".codex-image-check-", dir=directory):
            pass
    except OSError:
        raise ValueError("图片保存路径必须是可写的文件夹。") from None


class ImagePreparationError(Exception):
    def __init__(self, code, message, status=422):
        self.code, self.message, self.status = code, message, status
        super().__init__(message)


@dataclass(frozen=True)
class RetainedImage:
    name: str
    size: int
    format: str
    width: int
    height: int
    fingerprint: bytes


class ImageCache:
    def __init__(self, directory, attachment_dir=""):
        self.directory = resolve_image_directory(directory, attachment_dir)
        self.previous_directory = (Path(directory) / "image-attachments").resolve()
        self.lock_path = Path(directory) / "image-attachments.lock"
        self.lock = threading.RLock()
        self.verified = {}
        self.history = {}
        self.next_cleanup = 0.0
        self.last_cleanup = {"state": "not_run", "expired": 0, "reclaimed_bytes": 0}

    def recall(self, digests):
        """Only local files can be checked here. Never cache a request or image bytes."""
        with self.lock, file_lock(self.lock_path):
            return {key: image for key in set(digests)
                    if (image := self.history.get(key)) is not None
                    and verified_image_file(self.directory, image.name, image.size, self.verified)}

    def retain(self, files, *, history=None):
        with self.lock, file_lock(self.lock_path):
            for name, data in files.items():
                retain_image_file(self.directory, name, data, self.verified)
            if history:
                for key, image in history.items():
                    if len(self.history) >= 512 and key not in self.history:
                        del self.history[next(iter(self.history))]
                    self.history[key] = image

    def _prune(self, *, stop=None):
        """Caller holds the storage locks; only owned files in the two cache roots qualify."""
        result = {"state": "checked", "expired": 0, "reclaimed_bytes": 0, "bytes": 0, "errors": 0}
        now = time.time()
        for directory in dict.fromkeys((self.directory, self.previous_directory)):
            if directory.is_symlink() or getattr(directory, "is_junction", lambda: False)() or not directory.is_dir():
                continue
            try:
                entries = os.scandir(directory)
            except OSError:
                result["errors"] += 1
                continue
            registered = registered_image_names(directory)
            with entries:
                for entry in entries:
                    if stop and stop():
                        return {**result, "state": "deferred"}
                    path = Path(entry.path)
                    staging = STAGING_NAME.fullmatch(path.name)
                    old_index = directory == self.directory and path.name == ".clipboard-paths.json"
                    if not (staging or old_index or ATTACHMENT_NAME.fullmatch(path.name)):
                        continue
                    if SHORT_IMAGE_NAME.fullmatch(path.name) and path.name.casefold() not in registered:
                        continue
                    try:
                        if not entry.is_file(follow_symlinks=False) or path.is_symlink():
                            continue
                        info = entry.stat(follow_symlinks=False)
                        if now - info.st_mtime > (3600 if staging else ATTACHMENT_TTL):
                            if stop and stop():
                                return {**result, "state": "deferred"}
                            try:
                                path.unlink()
                            except FileNotFoundError:
                                continue
                            except OSError:
                                result["errors"] += 1
                                result["bytes"] += info.st_size
                            else:
                                result["expired"] += 1
                                result["reclaimed_bytes"] += info.st_size
                        else:
                            result["bytes"] += info.st_size
                    except OSError:
                        result["errors"] += 1
        return result

    def maintenance(self, busy, *, force=False):
        now = time.monotonic()
        if not force and now < self.next_cleanup:
            return self.last_cleanup
        if busy.is_set() or not self.lock.acquire(blocking=False):
            return self.last_cleanup
        try:
            if busy.is_set():
                return self.last_cleanup
            if not any(path.is_dir() for path in (self.directory, self.previous_directory)):
                self.last_cleanup = {"state": "absent", "expired": 0, "reclaimed_bytes": 0, "bytes": 0}
                self.next_cleanup = now + CLEANUP_INTERVAL
                return self.last_cleanup
            with file_lock(self.lock_path, blocking=False):
                self.last_cleanup = self._prune(stop=busy.is_set)
            self.next_cleanup = now + (5 if self.last_cleanup["state"] == "deferred" else CLEANUP_INTERVAL)
        except BlockingIOError:
            self.next_cleanup = now + 5
        except OSError as error:
            self.last_cleanup = {"state": "error", "expired": 0, "reclaimed_bytes": 0,
                                 "error": type(error).__name__, "errno": error.errno}
            self.next_cleanup = now + 60
        finally:
            self.lock.release()
        return self.last_cleanup

    def cache_status(self):
        return {"ttl_seconds": ATTACHMENT_TTL, "max_bytes": MAX_ATTACHMENTS_BYTES,
                "cleanup_interval_seconds": CLEANUP_INTERVAL, **self.last_cleanup}
