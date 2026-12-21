"""Keep image encoding stable within a conversation window and bound retained attachments."""
import base64
from collections import Counter
from contextlib import contextmanager
from dataclasses import dataclass
import hashlib
import json
from pathlib import PurePosixPath
import re
import sqlite3
import threading
import time

from .analyzer import classify_request, encode, thread_identity
from .compression_policy import is_main_request
from .image_cache import ATTACHMENT_TTL, MAX_IMAGE_BYTES
from .image_names import compact_image_name
from .image_webp import WEBP_LEVELS
from .request_context import request_session_context
from .size_thresholds import thresholds_for


def _digest(value):
    return hashlib.sha256(encode(value)).hexdigest()


class ImageWindows:
    """Bounded fingerprints and settings, never the picture, request, account or path."""

    def __init__(self, store):
        self.store = store
        self.condition = threading.Condition()
        self.inflight = Counter()
        with store.lock, store.connect() as db:
            db.execute("""CREATE TABLE IF NOT EXISTS compact_image_windows (
                scope TEXT PRIMARY KEY, state TEXT NOT NULL, touched REAL NOT NULL)""")

    @contextmanager
    def edit(self, key, *, wait=False):
        # Serialize first use without blocking unrelated packet writes or
        # holding a lock across image encoding or network I/O.
        with self.condition:
            if wait:
                # A new turn can arrive while the relay finishes the last SSE event.
                self.condition.wait_for(lambda: not self.inflight[key], timeout=2)
            previous, touched = self.load(key)
            state = previous.copy()
            yield state
            if state != previous or (state and time.time() - touched >= 3600):
                self.save(key, state)

    def load(self, key):
        try:
            with self.store.connect() as db:
                row = db.execute("SELECT state,touched FROM compact_image_windows WHERE scope=? AND touched>?",
                                 (key, time.time() - ATTACHMENT_TTL)).fetchone()
            if row:
                return json.loads(row[0]), row[1]
        except (sqlite3.Error, ValueError):
            pass
        return {}, 0

    def save(self, key, state):
        try:
            with self.store.lock, self.store.connect() as db:
                now = time.time()
                db.execute("INSERT OR REPLACE INTO compact_image_windows VALUES(?,?,?)",
                           (key, json.dumps(state, separators=(",", ":")), now))
                db.execute("DELETE FROM compact_image_windows WHERE touched<?", (now - ATTACHMENT_TTL,))
                db.execute("""DELETE FROM compact_image_windows WHERE scope IN
                            (SELECT scope FROM compact_image_windows ORDER BY touched DESC LIMIT -1 OFFSET 512)""")
        except sqlite3.Error:
            # Losing a routing hint must not invalidate a successfully forwarded response.
            pass


@dataclass
class Attachment:
    key: str
    index: int
    position: int
    field: str
    info: dict
    uri: str
    path: str = ""

    def replacement(self):
        return {"type": "input_text", "text": "[历史图片 · view_image] " + self.path}


class CompactImages:
    def __init__(self, windows, upstream, origin, path, budget, target):
        self.windows, self.scope, self.path = windows, (upstream, origin), path
        self.target = target
        self.image_limit = thresholds_for(budget).compact_image_limit
        self.photos = []
        self.native = self.watching = False
        self.key = None
        self.before = self.epoch = None
        self.failed = self.reuse_checkpoint = False

    def begin(self, body, headers, parts, fingerprints, level, limit):
        items = body.get("input")
        if not isinstance(items, list) or body.get("previous_response_id") or body.get("conversation"):
            return
        dispatch = classify_request(body, headers, self.path)
        self.native = dispatch["is_compaction"]
        if not self.native and not is_main_request({**dispatch, **request_session_context(body, headers)}):
            return
        thread = thread_identity(headers, body)
        if not thread and self.target is None:
            return
        counts = Counter()
        for info in parts:
            match = re.fullmatch(r"/input/(\d+)/(content|output)/(\d+)/image_url", info["field"])
            if not match:
                continue
            index, field, position = int(match[1]), match[2], int(match[3])
            item = items[index]
            if field == "content" and (item.get("role") != "user" or item.get("type", "message") != "message"):
                continue
            if field == "output" and item.get("type") not in ("function_call_output", "custom_tool_call_output"):
                continue
            uri = item[field][position]["image_url"]
            digest = field + fingerprints[info["field"]].hex()
            counts[digest] += 1
            self.photos.append(Attachment(f"{digest}:{counts[digest]}", index, position, field, info, uri))
        if not self.photos:
            return
        boundary = next((i for i in range(len(items) - 1, -1, -1) if isinstance(items[i], dict)
                         and items[i].get("type") == "compaction"
                         and isinstance(items[i].get("encrypted_content"), str)
                         and items[i]["encrypted_content"].strip()), None)
        marker = _digest(items[boundary]["encrypted_content"]) if boundary is not None else None
        if not thread and not marker:
            return
        account = next((v for k, v in headers.items() if k.lower() == "chatgpt-account-id"), "")
        self.key = _digest([*self.scope, account, thread or marker])
        self.marker = marker
        if thread and self.native and marker is None:
            # A legacy compact may rebuild the input without an encrypted
            # checkpoint. Exclude the active trigger from the replay check.
            end = len(items)
            if isinstance(items[-1], dict) and items[-1].get("type") in ("compaction_trigger", "context_compaction"):
                end -= 1
            self.before = [end, _digest(items[:end])]
        with self.windows.edit(self.key, wait=True) as stored:
            self.state = {k: v for k, v in stored.items() if k != "webp"}
            settings = self._bind_settings(stored, items, level, limit) if thread else {}
        if self.target is None:
            self.release_sources()
            return settings
        # Earlier decisions also depended on text and transport sizes.
        same_limit = self.state.get("image_limit") == self.image_limit
        self.forced = set(self.state.get("paths", [])) if same_limit else set()
        previous = set(self.state.get("pending", []))
        # The V2 checkpoint is the exact boundary. Older clients may send a
        # rebuilt history without one, so intersect it with a successful compact.
        self.retained = [p for p in self.photos if (p.index < boundary if boundary is not None
                                                   else p.key in previous)]
        changed = self.state.get("marker") != marker or not same_limit
        self.fresh = not self.native and (bool(previous) or (marker is not None and changed))
        if marker and not self.state.get("checkpoint"):
            self.forced.intersection_update(p.key for p in self.retained)
        elif self.state.get("marker") and not marker:
            self.forced.clear()
        return settings

    def _bind_settings(self, stored, items, level, limit):
        """Pin the effective level and target (None means lossless) for each occurrence."""
        window = stored.get("webp", {})
        previous = window.get("images", {})
        pending = window.get("pending")
        self.epoch = window.get("marker", self.marker)
        # A new encrypted checkpoint in a normal turn proves the client adopted
        # a compacted window. A compact request, retry or budget edit does not.
        if not self.native:
            changed = self.marker is not None and self.marker != self.epoch
            if self.marker is None and pending:
                count, digest = pending
                changed = len(items) < count or _digest(items[:count]) != digest
            if changed:
                self.epoch, previous, pending = self.marker, {}, None
        # A compact may only cover part of the window. Do not drop bindings for
        # the live tail if that request fails or is retried.
        bindings = previous.copy() if self.native else {}
        settings = {}
        for photo in self.photos:
            pair = previous.get(photo.key)
            if not (isinstance(pair, list) and len(pair) == 2 and type(pair[0]) is int
                    and pair[0] in WEBP_LEVELS and
                    (pair[1] is None or type(pair[1]) is int and 0 < pair[1] <= MAX_IMAGE_BYTES)):
                pair = [level, limit]
            bindings[photo.key] = settings[photo.info["field"]] = pair
        stored["webp"] = {"marker": self.epoch, "images": bindings, "pending": pending}
        return settings

    def observe(self):
        if self.key and self.native:
            with self.windows.condition:
                self.windows.inflight[self.key] += 1
                self.watching = True
        return self.watching

    def release_sources(self):
        # Streams can stay open for minutes. Only identifiers are needed after preparation.
        for photo in self.photos:
            photo.uri = ""

    def finish(self, success):
        if not self.watching:
            return
        try:
            if success:
                with self.windows.edit(self.key) as stored:
                    if self.target is not None:
                        stored["pending"] = [p.key for p in self.photos]
                    if self.before and "webp" in stored and stored["webp"]["marker"] == self.epoch:
                        stored["webp"] = {**stored["webp"], "pending": self.before}
        finally:
            with self.windows.condition:
                self.watching = False
                self.windows.inflight[self.key] -= 1
                if not self.windows.inflight[self.key]:
                    del self.windows.inflight[self.key]
                self.windows.condition.notify_all()

    def _save(self):
        if self.native:
            return
        state = {"marker": self.marker, "image_limit": self.image_limit, "checkpoint": self.reuse_checkpoint,
                 "paths": [p.key for p in self.photos if p.path]}
        if state != self.state:
            with self.windows.edit(self.key) as stored:
                for key in stored.keys() - {"webp"}:
                    del stored[key]
                stored.update(state)
            self.state = state

    def _retain(self, photos):
        if not photos:
            return True
        try:
            target = self.target()
            if not target or not target.directory:
                raise ValueError("图片目录不可用")
            files, paths = {}, []
            for photo in photos:
                data = base64.b64decode(photo.uri.partition(",")[2])
                suffix = photo.info["original_format"].lower().replace("jpeg", "jpg")
                name = compact_image_name(data, suffix)
                files[name] = data
                directory = target.directory
                paths.append(str((PurePosixPath(directory) if isinstance(directory, str) else directory) / name))
            target.retain(files)
        except (OSError, ValueError):
            self.failed = True
            return False
        for photo, path in zip(photos, paths):
            photo.path = path
        return True

    def _oldest_over_limit(self, photos):
        """Keep the largest recent suffix that fits the WebP byte allowance."""
        remaining = self.image_limit
        for index in range(len(photos) - 1, -1, -1):
            remaining -= photos[index].info["bytes"]
            if remaining < 0:
                return photos[:index + 1]
        return []

    def apply(self, replacements):
        if not self.key or self.target is None:
            return
        selected = (self._oldest_over_limit(self.retained) if self.fresh
                    else [p for p in self.photos if p.key in self.forced])
        if not self._retain(selected):
            return
        for photo in selected:
            field = photo.info["field"]
            replacements.pop(field)
            replacements[field.rsplit("/", 1)[0]] = photo.replacement()
        self.reuse_checkpoint = bool(selected and not self.fresh and self.state.get("checkpoint"))
        if self.fresh or self.state:
            self._save()

    def after_checkpoint(self, items, retained):
        """Only charge items carried into a completed relay checkpoint, never the live tail."""
        if not self.key or self.target is None or self.failed:
            return
        kept = {id(item) for item in retained}
        eligible = [p for p in self.photos if not p.path and id(items[p.index]) in kept]
        selected = self._oldest_over_limit(eligible)
        if not selected or not self._retain(selected):
            return
        for photo in selected:
            # The checkpoint and verified input share these message objects.
            # Keep the saved prefix fingerprint consistent with the next turn.
            items[photo.index][photo.field][photo.position] = photo.replacement()
        self.reuse_checkpoint = True
        self._save()

    def fields(self, parts):
        moved = [p for p in self.photos if p.path]
        result = {"image_history_unavailable": True} if self.failed else {}
        if moved:
            removed = {p.info["field"] for p in moved}
            inline = [p for p in parts if p["field"] not in removed]
            result.update(image_history_count=len(moved), image_history_bytes=sum(p.info["bytes"] for p in moved),
                          image_upload_images=inline, image_direct_count=len(inline),
                          image_direct_bytes=sum(p["bytes"] for p in inline),
                          image_paths=list(dict.fromkeys(p.path for p in moved)))
        return result
