"""Read and expire the clipboard aliases left by the former path cache."""
import json
import os
from pathlib import Path
import re
import tempfile
import threading
import time
import uuid
import weakref

from .locking import file_lock
from .image_names import SHORT_IMAGE_NAME, SHORT_IMAGE_STEM, registered_image_names
from .request_context import local_image_path

CLIPBOARD_NAME = re.compile(r"codex-clipboard-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.(?:png|jpe?g|webp|gif)", re.I)
ATTACHMENT_NAME = re.compile(
    rf"(?:{SHORT_IMAGE_STEM}|[a-f0-9]{{64}}|[a-f0-9]{{32}}|i-[a-f0-9]{{30}}|i-[a-f0-9]{{1,28}}-[1-9][0-9]*)"
    r"\.(?:png|jpe?g|webp|gif)", re.I)
STAGING_NAME = re.compile(r"(?:\.clipboard-)?[0-9a-f]{32}\.new")
MAX_ALIASES = 4096
MAX_ALIAS_BYTES = 4 * 1024 * 1024
_LOCKS = weakref.WeakValueDictionary()
_LOCKS_GUARD = threading.Lock()


class ClipboardImageCache:
    def __init__(self, directory, *, root=None, legacy_directories=(), ttl=7 * 24 * 3600):
        self.root = Path(root or tempfile.gettempdir()).resolve()
        self.directory = Path(directory).resolve()
        self.previous_directories = {Path(path).resolve() for path in legacy_directories}
        self.aliases_path = self.directory / ".clipboard-paths.json"
        with _LOCKS_GUARD:
            self.lock = _LOCKS.setdefault(os.path.normcase(str(self.directory)), threading.RLock())
        self.ttl = ttl

    @staticmethod
    def _regular(path):
        return not path.is_symlink() and not getattr(path, "is_junction", lambda: False)() and path.is_file()

    def _eligible(self, path):
        parent = path.parent.resolve()
        if parent == self.directory or parent in self.previous_directories:
            if SHORT_IMAGE_NAME.fullmatch(path.name):
                return bool(registered_image_names(parent, path.name.casefold()))
            return bool(ATTACHMENT_NAME.fullmatch(path.name))
        return self.is_clipboard_source(path)

    def is_clipboard_source(self, path):
        return path.parent.resolve() == self.root and bool(CLIPBOARD_NAME.fullmatch(path.name))

    def _retained(self, path):
        parent = path.parent.resolve()
        if parent in {self.directory, *self.previous_directories}:
            return path if self._regular(path) else None
        return None

    def _cached(self, record):
        name = record.get("name", "")
        if not isinstance(name, str) or not (ATTACHMENT_NAME.fullmatch(name) or CLIPBOARD_NAME.fullmatch(name)):
            return None
        path = Path(record["path"]) if isinstance(record.get("path"), str) else self.directory / name
        parents = {self.directory, *self.previous_directories}
        return path if path.name == name and path.parent.resolve() in parents else None

    def _load(self):
        try:
            if self.aliases_path.stat().st_size <= MAX_ALIAS_BYTES:
                result = json.loads(self.aliases_path.read_text(encoding="utf8"))
                if isinstance(result, dict):
                    return {key: value for key, value in result.items()
                            if isinstance(value, dict) and isinstance(value.get("used"), (int, float))
                            and self._cached(value) is not None}
        except (OSError, ValueError):
            pass
        return {}

    def _save(self, aliases):
        now = time.time()
        ordered = sorted(((key, value) for key, value in aliases.items()
                          if now - value["used"] <= self.ttl), key=lambda row: row[1]["used"], reverse=True)
        retained, size = {}, 2
        for key, value in ordered[:MAX_ALIASES]:
            size += len(json.dumps({key: value}, ensure_ascii=False).encode("utf8")) + 2
            if size > MAX_ALIAS_BYTES:
                break
            retained[key] = value
        staging = self.directory / (uuid.uuid4().hex + ".new")
        try:
            staging.write_text(json.dumps(retained, ensure_ascii=False), encoding="utf8")
            staging.replace(self.aliases_path)
        finally:
            staging.unlink(missing_ok=True)

    def retained_paths(self, paths):
        """Protect existing context paths before an inline image can trigger pruning."""
        if not paths:
            return set()
        aliases, retained = self._load(), set()
        for value in paths[:32]:
            value = local_image_path(value)
            if not value:
                continue
            try:
                path = Path(value)
                if not self._eligible(path):
                    continue
                key = os.path.normcase(str(path.resolve()))
                for target in (self._retained(path), self._cached(aliases.get(key, {}))):
                    if target is not None and self._regular(target):
                        retained.add(target)
            except OSError:
                continue
        return retained

    def prune(self):
        if not self.aliases_path.is_file() or not self.lock.acquire(blocking=False):
            return
        try:
            with file_lock(self.directory / ".clipboard-paths.lock", blocking=False):
                aliases = {key: value for key, value in self._load().items()
                           if (path := self._cached(value)) is not None and self._regular(path)}
                self._save(aliases)
        except OSError:
            pass
        finally:
            self.lock.release()
