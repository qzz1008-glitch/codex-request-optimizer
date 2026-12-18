"""Keep a stable, bounded set of inline user attachments after compaction."""
import base64
from collections import Counter, deque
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
from .image_cache import ATTACHMENT_TTL
from .image_names import compact_image_name
from .request_context import request_session_context
from .size_thresholds import thresholds_for


def _digest(value):
    return hashlib.sha256(encode(value)).hexdigest()


class ImageWindows:
    """Persist only fingerprints, never the picture, request, account or path."""

    def __init__(self, store):
        self.store = store
        self.condition = threading.Condition()
        self.inflight = Counter()
        with store.lock, store.connect() as db:
            db.execute("""CREATE TABLE IF NOT EXISTS compact_image_windows (
                scope TEXT PRIMARY KEY, state TEXT NOT NULL, touched REAL NOT NULL)""")

    def load(self, key):
        # A new turn can arrive while the relay is finishing the last SSE event.
        with self.condition:
            self.condition.wait_for(lambda: not self.inflight[key], timeout=2)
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
        limits = thresholds_for(budget)
        self.image_limit = limits.compact_image_limit
        self.wire_target = limits.compact_request_target
        self.photos = []
        self.native = self.watching = False
        self.key = None
        self.failed = self.reuse_checkpoint = False

    def begin(self, body, headers, parts, fingerprints):
        items = body.get("input")
        if not isinstance(items, list) or body.get("previous_response_id") or body.get("conversation"):
            return
        dispatch = classify_request(body, headers, self.path)
        self.native = dispatch["is_compaction"]
        if not self.native and not is_main_request({**dispatch, **request_session_context(body, headers)}):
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
        self.thread = thread_identity(headers, body)
        if not self.thread and not marker:
            return
        account = next((v for k, v in headers.items() if k.lower() == "chatgpt-account-id"), "")
        self.key = _digest([*self.scope, account, self.thread or marker])
        self.state, self.touched = self.windows.load(self.key)
        self.forced = set(self.state.get("paths", []))
        previous = set(self.state.get("pending", []))
        self.marker = marker
        # The V2 checkpoint is the exact boundary. Older clients may send a
        # rebuilt history without one, so intersect it with a successful compact.
        self.retained = [p for p in self.photos if (p.index < boundary if boundary is not None
                                                   else p.key in previous)]
        changed = self.state.get("marker") != marker or self.state.get("limit") != self.image_limit
        self.fresh = not self.native and (bool(previous) or (marker is not None and changed))
        if self.fresh or (marker and not self.state.get("checkpoint")):
            self.forced.intersection_update(p.key for p in self.retained)
        elif self.state.get("marker") and not marker:
            self.forced.clear()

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
                self.windows.save(self.key, {**self.state, "pending": [p.key for p in self.photos]})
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
        state = {"marker": self.marker, "limit": self.image_limit, "checkpoint": self.reuse_checkpoint,
                 "paths": [p.key for p in self.photos if p.path]}
        if state != self.state or time.time() - self.touched >= 3600:
            self.windows.save(self.key, state)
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

    def _trim(self, eligible, render, measure):
        remaining = sum(p.info["bytes"] for p in eligible if not p.path)
        inline = deque(p for p in eligible if not p.path)
        # Work in batches. WebP bytes and the final HTTP body have different
        # units of account (base64, JSON and transport compression).
        excess = remaining - self.image_limit
        while inline:
            if excess <= 0:
                wire_excess = measure() - self.wire_target
                if wire_excess <= 0:
                    break
                # With identity transport the base64 alone costs four bytes
                # per three source bytes. Verify the actual saving after each batch.
                excess = (wire_excess * 3 + 3) // 4
            batch = []
            while inline and excess > 0:
                photo = inline.popleft()
                excess -= photo.info["bytes"]
                batch.append(photo)
            if not self._retain(batch):
                break
            render(batch)

    def apply(self, replacements, render, measure):
        if not self.key:
            return
        def replace(photos):
            for photo in photos:
                field = photo.info["field"]
                replacements.pop(field)
                replacements[field.rsplit("/", 1)[0]] = photo.replacement()
        reused = [p for p in self.photos if p.key in self.forced]
        if not self._retain(reused):
            return
        replace(reused)
        self.reuse_checkpoint = bool(reused and not self.fresh and self.state.get("checkpoint")
                                     and self.state.get("limit") == self.image_limit)
        if self.fresh:
            self._trim(self.retained, replace, lambda: measure(render()))
        if not self.failed and (self.fresh or self.state):
            self._save()

    def after_checkpoint(self, items, retained, candidate, wire, prepared):
        """Only charge items carried into a completed relay checkpoint, never the live tail."""
        if not self.key or self.failed:
            return prepared
        kept = {id(item) for item in retained}
        eligible = [p for p in self.photos if not p.path and id(items[p.index]) in kept]
        if not eligible:
            return prepared

        def render(batch):
            nonlocal prepared
            for photo in batch:
                # The checkpoint and verified input share these message objects.
                # Keep the saved prefix fingerprint consistent with the next turn.
                items[photo.index][photo.field][photo.position] = photo.replacement()
            prepared = wire(candidate)

        self._trim(eligible, render, lambda: len(prepared.body))
        if any(p.path for p in eligible):
            self.reuse_checkpoint = True
            self._save()
        return prepared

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
