"""Keep live images inline and retain attachments behind adopted compact checkpoints."""
from collections import Counter
from contextlib import contextmanager
from copy import deepcopy
from dataclasses import dataclass
import hashlib
from io import BytesIO
import json
from pathlib import PurePosixPath
import re
import sqlite3
import threading
import time

from .analyzer import classify_request, encode, thread_identity
from .compression_policy import is_main_request
from .image_cache import ATTACHMENT_TTL, MAX_IMAGE_BYTES, ImageCache, RetainedImage
from .image_names import compact_image_name
from .image_preview import comparison_fingerprint
from .image_upload import checked_format, image_payload
from .image_webp import WEBP_LEVELS
from .request_context import request_session_context


def _digest(value):
    return hashlib.sha256(encode(value)).hexdigest()


def _adopt_tool_keys(stored, aliases):
    """1.0.2 identified each tool picture by its content and occurrence alone."""
    if not aliases:
        return set()
    window = stored.get("webp", {})
    images = window.get("images", {})
    existing = aliases.keys() & images.keys()
    if existing:
        stored["webp"] = {**window, "images": {aliases.get(k, k): v for k, v in images.items()}}
    for field in ("paths", "pending"):
        if field in stored:
            stored[field] = [aliases.get(k, k) for k in stored[field]]
    return {aliases[k] for k in existing}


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
    slot: int
    path: str = ""
    size: int = 0
    fingerprint: bytes = b""
    uri_digest: bytes = b""

    def replacement(self):
        return {"type": "input_text", "text": f"[历史图片 {self.path}]"}

    def path_details(self, path_index):
        details = {key: self.info[key] for key in ("field", "original_format", "original_width", "original_height",
                                                   "comparison_source", "read_from_slot") if key in self.info}
        return {**details, "slot": self.slot, "path_index": path_index, "original_bytes": self.size,
                "bytes": len(self.replacement()["text"].encode("utf-8"))}


def _readbacks(items, photos):
    """Match a later paired tool result, never a user upload or a quoted tool call."""
    calls, paths, outputs = {}, {}, {}
    for photo in photos:
        if photo.path:
            paths.setdefault(photo.path, photo)
        # An earlier read can itself be a path after another compaction.
        if photo.field == "output":
            outputs.setdefault(photo.index, []).append(photo)
    if not outputs or not paths:
        return
    # Use the same source identity as the comparison viewer. Native tool
    # results may have a different MIME label for the same image.
    by_digest = {photo.fingerprint or comparison_fingerprint(photo.uri): photo for photo in paths.values()}
    for index, item in enumerate(items):
        if not isinstance(item, dict):
            continue
        cid, kind = item.get("call_id"), item.get("type")
        if not isinstance(cid, str) or not cid:
            continue
        if kind in ("function_call", "custom_tool_call"):
            calls[cid] = (index, item)
            continue
        if index not in outputs or cid not in calls:
            continue
        start, call = calls[cid]
        if kind != call["type"] + "_output":
            continue
        args = call.get("arguments", call.get("input", ""))
        args = args if isinstance(args, str) else ""
        view = call.get("name") == "view_image" or (
            call.get("name") == "exec" and re.search(r"\btools\.view_image\s*\(", args))
        for photo in outputs[index]:
            source = by_digest.get(photo.fingerprint or comparison_fingerprint(photo.uri))
            if source and source.index >= start:
                source = None
            evidence = "view_image" if view else "tool_output"
            if not source and view and len(outputs[index]) == 1:
                # Codex may resize/re-encode the result. Only attribute a single
                # returned image to an unambiguous reference to the saved path.
                mentioned = [p for p in paths if p in args or json.dumps(p, ensure_ascii=False)[1:-1] in args]
                if len(mentioned) == 1:
                    source, evidence = paths[mentioned[0]], "view_image_path"
            if source and source.index < start:
                yield cid, source, evidence, photo


class CompactImages:
    def __init__(self, windows, upstream, origin, path, target, *, capture=True):
        self.windows, self.scope, self.path = windows, (upstream, origin), path
        self.target = target
        self.capture = capture
        self.photos = []
        self.readbacks = []
        self.native = self.watching = False
        self.key = None
        self.before = self.epoch = None
        self.failed = self.reuse_checkpoint = False
        self.v102_paths = set()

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
        aliases = {}
        for slot, info in enumerate(parts):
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
            uri_digest = fingerprints[info["field"]]
            digest = field + uri_digest.hex()
            counts[digest] += 1
            key = f"{digest}:{counts[digest]}"
            # A fresh view_image result can be byte-identical to an earlier
            # tool result that the client has already removed from history.
            if field == "output" and item.get("call_id"):
                digest += _digest(item["call_id"])
                counts[digest] += 1
                aliases[key] = f"{digest}:{counts[digest]}"
                key = aliases[key]
            self.photos.append(Attachment(key, index, position, field, info, uri, slot, uri_digest=uri_digest))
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
            self.previous_outputs = _adopt_tool_keys(stored, aliases)
            self.state = {k: v for k, v in stored.items() if k not in ("webp", "reads")}
            settings = self._bind_settings(stored, items, level, limit) if thread else {}
        if self.target is None:
            self.release_sources()
            return settings
        # The newest encrypted checkpoint in a main request is authoritative,
        # even on first contact or after an upgrade. Never advance on a retry.
        same = self.state.get("marker") == marker
        prior = set(self.state.get("paths", ())) if same else set()
        self.reuse_checkpoint = bool(same and self.state.get("checkpoint"))
        if self.reuse_checkpoint and "image_limit" in self.state:
            self.v102_paths = prior
        if self.native:
            self.retained = [p for p in self.photos if p.key in prior and
                             (boundary is None or p.index < boundary or self.reuse_checkpoint)]
        elif boundary is not None:
            self.retained = [p for p in self.photos if p.index < boundary or
                             (self.reuse_checkpoint and p.key in prior)]
        else:
            # Older clients have no marker. Only a completed compact can
            # designate new occurrences as history in this account/session.
            prior.update(self.state.get("pending", ()))
            self.retained = [p for p in self.photos if p.key in prior]
        self.items = items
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
        self.items = None

    def finish(self, success):
        if not self.watching:
            return
        try:
            if success:
                with self.windows.edit(self.key) as stored:
                    if self.target is not None and self.marker is None:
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
        state = {"marker": self.marker, "checkpoint": self.reuse_checkpoint,
                 "paths": [p.key for p in self.photos if p.path]}
        if state != self.state:
            with self.windows.edit(self.key) as stored:
                for key in stored.keys() - {"webp", "reads"}:
                    del stored[key]
                stored.update(state)
            self.state = state

    def record_readbacks(self):
        if not self.capture or not self.key or not self.target or not self.retained or self.failed:
            return
        # Presentation follows the occurrences in this packet, including replayed
        # tool results. Only a new live read contributes to diagnostics.
        matches = []
        for cid, source, evidence, photo in _readbacks(self.items, self.photos):
            photo.info["read_from_slot"] = source.slot
            if not self.native and not photo.path:
                matches.append((cid, source.path, evidence, photo.info["field"]))
        # Replayed history includes the previous tool outputs on every turn.
        # Claim each call/file pair once in the existing account/session scope.
        if not matches:
            return
        # A tool result already present in 1.0.2 is history, even when this
        # is the first request with readback diagnostics.
        old_fields = {p.info["field"] for p in self.photos if p.key in self.previous_outputs}
        with self.windows.edit(self.key) as stored:
            seen = dict.fromkeys(stored.get("reads", ()))
            for cid, path, evidence, field in matches:
                name = path.replace("\\", "/").rsplit("/", 1)[-1]
                key = _digest([cid, name])
                if key not in seen:
                    seen[key] = None
                    if field not in old_fields:
                        self.readbacks.append({"file": name, "evidence": evidence, "call_id": cid, "field": field})
            stored["reads"] = list(seen)[-1024:]

    def _retain(self, photos):
        if not photos:
            return True
        from PIL import Image
        try:
            target = self.target()
            if not target or not target.directory:
                raise ValueError("图片目录不可用")
            local = isinstance(target, ImageCache)
            known = target.recall(p.uri_digest for p in photos) if local else {}
            directory = PurePosixPath(target.directory) if isinstance(target.directory, str) else target.directory
            files, paths, new = {}, [], {}
            for photo in photos:
                cached = known.get(photo.uri_digest) or new.get(photo.uri_digest)
                if cached:
                    photo.size = cached.size
                    photo.fingerprint = cached.fingerprint
                    photo.info.update(original_format=cached.format, original_width=cached.width,
                                      original_height=cached.height)
                    paths.append(str(directory / cached.name))
                    continue
                data = image_payload(photo.uri, allow_generic=True)
                fmt = photo.info.get("original_format")
                if not fmt:
                    with Image.open(BytesIO(data)) as source:
                        # History references must retain the complete original animation.
                        fmt = checked_format(source, allow_animation=True)
                        photo.info.update(original_format=fmt, original_width=source.width, original_height=source.height)
                        source.verify()
                suffix = fmt.lower().replace("jpeg", "jpg")
                name = compact_image_name(data, suffix)
                files[name] = data
                photo.size = len(data)
                paths.append(str(directory / name))
                if local:
                    photo.fingerprint = comparison_fingerprint(photo.uri)
                    new[photo.uri_digest] = RetainedImage(name, photo.size, fmt, photo.info["original_width"],
                                                         photo.info["original_height"], photo.fingerprint)
            if local and files:
                target.retain(files, history=new)
            elif files:
                target.retain(files)
        except (OSError, ValueError, SyntaxError, Image.DecompressionBombError):
            self.failed = True
            return False
        for photo, path in zip(photos, paths):
            photo.path = path
        return True

    def apply(self, replacements, comparisons=None):
        if not self.key or self.target is None:
            return
        if not self._retain(self.retained):
            return
        for photo in self.retained:
            field = photo.info["field"]
            if comparisons is not None:
                # Keep the same display ID as WebP, without persisting a fake comparison pair.
                photo.fingerprint = photo.fingerprint or comparison_fingerprint(photo.uri)
                photo.info["comparison_source"] = comparisons.source_id(photo.fingerprint)
            replacements.pop(field)
            replacements[field.rsplit("/", 1)[0]] = photo.replacement()
        self.reuse_checkpoint = bool(self.retained and self.reuse_checkpoint)
        if self.retained or self.state:
            self._save()

    def checkpoint_input(self, items):
        """Reproduce the 1.0.2 prefix for exact verification, never for forwarding."""
        if not self.v102_paths or self.failed:
            return items
        lookup = items.copy()
        for p in self.photos:
            if p.path and p.key in self.v102_paths:
                if lookup[p.index] is items[p.index]:
                    lookup[p.index] = deepcopy(items[p.index])
                lookup[p.index][p.field][p.position] = {
                    "type": "input_text", "text": "[历史图片 · view_image] " + p.path}
        return lookup

    def adopt_checkpoint(self, items, lookup, covered, retained):
        """Rebind verified 1.0.2 messages and move any remaining inline attachments."""
        if self.native or not self.key or self.target is None or self.failed:
            return False
        if lookup is not items:
            changed = {_digest(lookup[i]): items[i] for i in range(covered) if lookup[i] is not items[i]}
            for index, item in enumerate(retained):
                if item.get("role") == "user":
                    retained[index] = changed.get(_digest(item), item)
        moved = self.after_checkpoint(items, retained)
        return moved or lookup is not items

    def after_checkpoint(self, items, retained):
        """Replace only items carried into a completed relay checkpoint, never the live tail."""
        if not self.key or self.target is None or self.failed:
            return False
        kept = {id(item) for item in retained}
        selected = [p for p in self.photos if not p.path and id(items[p.index]) in kept]
        if not selected or not self._retain(selected):
            return False
        for photo in selected:
            # The checkpoint and verified input share these message objects.
            # Keep the saved prefix fingerprint consistent with the next turn.
            items[photo.index][photo.field][photo.position] = photo.replacement()
        self.reuse_checkpoint = True
        self._save()
        return True

    def fields(self, parts):
        moved = [p for p in self.photos if p.path]
        result = {"image_history_unavailable": True} if self.failed else {}
        if self.readbacks:
            result["image_history_readbacks"] = self.readbacks
        if moved:
            removed = {p.info["field"] for p in moved}
            inline = [p for p in parts if p["field"] not in removed]
            paths = {path: i for i, path in enumerate(dict.fromkeys(p.path for p in moved))}
            result.update(image_history_count=len(moved), image_history_original_bytes=sum(p.size for p in moved),
                          image_history_images=[p.path_details(paths[p.path]) for p in moved],
                          image_upload_images=inline, image_direct_count=len(inline),
                          image_direct_bytes=sum(p["bytes"] for p in inline),
                          image_paths=list(paths))
        return result
