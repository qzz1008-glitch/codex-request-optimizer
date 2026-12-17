"""Keep the uncovered part of a size-limited native V2 compaction bound to its result."""
from __future__ import annotations

from contextlib import closing, contextmanager
from itertools import chain
import json
from pathlib import Path
import sqlite3
import time

from .analyzer import JsonBytes, MAX_BODY, decode_body, encode, thread_identity
from .overflow import (CALL_TYPES, OUTPUT_TYPES, CheckpointStream, OverflowFailure, _retained_prefix,
                       _valid_compaction, digest, protected, safe_cuts)
from .sharing_credentials import protect


MAX_TAIL_BYTES = 64 * 1024 * 1024
RETIRE_SECONDS = 7 * 86400


def _can_defer(item):
    # Codex may retain users, client context, tools or attachments independently
    # before the compaction item. Only move non-retained text and closed calls.
    kind = item.get("type", "message")
    if protected(item):
        return False
    if kind == "reasoning" or kind in CALL_TYPES:
        return True
    if kind in OUTPUT_TYPES:
        content = item.get("output")
    elif kind == "message" and item.get("role") == "assistant":
        content = item.get("content")
    else:
        return False
    return isinstance(content, str) or (isinstance(content, list) and all(
        isinstance(p, dict) and p.get("type") in {"input_text", "output_text", "text"} for p in content))


def _item_key(item):
    identifier = item.get("call_id") or item.get("id")
    return (item.get("type"), identifier) if isinstance(identifier, str) and identifier else None


def _insert(items, index, tail):
    if items[index + 1:index + 1 + len(tail)] == tail:
        return items
    # A native client may have retained some outputs. Never append an orphan
    # or silently replace an edited item with an older version.
    saved = {key for item in tail if (key := _item_key(item))}
    before, after = [], []
    for i, item in enumerate(items):
        if _item_key(item) in saved:
            if item not in tail:
                raise OverflowFailure("native_tail_conflict", "工具历史已变化，无法安全补回压缩后的上下文。", 409)
            continue
        (before if i <= index else after).append(item)
    return before + tail + after


class NativeTail:
    """One relay exchange. Persist the tail before publishing a successful stream."""

    def __init__(self, data_dir: Path, upstream, headers):
        # This is live session state. Changing the disposable packet cache
        # directory or clearing ordinary prefix checkpoints must not erase it.
        self.path = data_dir / "native-compaction.sqlite"
        lower = {k.lower(): v for k, v in headers.items()}
        account = lower.get("chatgpt-account-id") or lower.get("authorization") or lower.get("x-api-key") or lower.get("api-key")
        self.owner = digest([upstream, account, lower.get("openai-organization"), lower.get("openai-project")])
        self.previous = None
        self.retiring = False
        self.pending = None
        self.started = None

    @contextmanager
    def _database(self, write=False):
        with closing(sqlite3.connect(self.path, timeout=10)) as db, db:
            if write:
                db.execute("BEGIN IMMEDIATE")
                db.execute("CREATE TABLE IF NOT EXISTS tails (tag TEXT PRIMARY KEY, owner TEXT NOT NULL, "
                           "session TEXT NOT NULL, payload BLOB NOT NULL, retired REAL)")
                db.execute("DELETE FROM tails WHERE retired IS NOT NULL AND retired < ?", (time.time() - RETIRE_SECONDS,))
            yield db

    def restore(self, raw, headers, decoded=None):
        if not self.path.exists():
            return None
        encoding = next((v for k, v in headers.items() if k.lower() == "content-encoding"), "identity")
        try:
            if decoded is None:
                decoded = decode_body(raw, encoding)
            if b'"compaction"' not in decoded:
                return None
            value = json.loads(decoded)
        except (ValueError, TypeError):
            return None
        items = value.get("input") if isinstance(value, dict) else None
        if not isinstance(items, list) or not all(isinstance(i, dict) for i in items):
            return None
        index = next((i for i in reversed(range(len(items))) if _valid_compaction(items[i])), None)
        if index is None:
            return None
        tag = digest(items[index]["encrypted_content"])
        session = digest(thread_identity(headers, value))
        try:
            with self._database() as db:
                row = db.execute("SELECT owner,session,payload,retired FROM tails WHERE tag=?", (tag,)).fetchone()
                if not row:
                    return None
                if row[:2] != (self.owner, session):
                    raise OverflowFailure("native_tail_scope", "压缩项的原会话或上游账号不匹配，已停止转发。", 409)
                if row[3] is not None:
                    # The client resumed an older checkpoint. It is live again.
                    db.execute("UPDATE tails SET retired=NULL WHERE tag=?", (tag,))
            tail = json.loads(protect(row[2], decrypt=True))
            if not isinstance(tail, list) or not tail or not all(isinstance(i, dict) and _can_defer(i) for i in tail):
                raise ValueError("invalid_tail")
        except (sqlite3.Error, OSError, ValueError) as exc:
            raise OverflowFailure("native_tail_read", "无法读取本机暂存的压缩后上下文，已停止转发。", 503) from exc
        self.previous = tag
        self.retiring = items[-1].get("type") == "compaction_trigger" and value.get("stream") is True
        restored = _insert(items, index, tail)
        if restored is items:
            return None
        start, end = JsonBytes(decoded).spans["/input"]
        body = decoded[:start] + encode(restored) + decoded[end:]
        if len(body) > MAX_BODY:
            raise OverflowFailure("native_tail_size", "补回上下文后超过本机处理上限，已停止转发。")
        return body, {"native_tail_restored_items": len(tail)}

    def plan(self, items, reused, thread, prepare, budget):
        """Find the largest complete prefix that fits with the original trigger."""
        if not items or items[-1].get("type") != "compaction_trigger":
            return None
        end = len(items) - 1
        first = end
        while first > reused and _can_defer(items[first - 1]):
            first -= 1
        if first == end:
            return None
        cuts = safe_cuts(items)
        if not cuts or cuts[-1] != end:
            return None
        advance = next((i + 1 for i in range(reused, end) if not protected(items[i])
                        and items[i].get("type") != "compaction"), end)
        cuts = [pos for pos in cuts if max(first, advance) <= pos < end]
        lo, hi, best = 0, len(cuts) - 1, None
        while lo <= hi:
            mid = (lo + hi) // 2
            cut = cuts[mid]
            prepared = prepare(items[:cut] + [items[-1]])
            if len(prepared.body) <= budget:
                best = cut, prepared
                lo = mid + 1
            else:
                hi = mid - 1
        if not best:
            return None
        cut, prepared = best
        tail = items[cut:end]
        # An indivisible tool group that cannot fit even without the new
        # checkpoint must be handled by the ordinary multi-request path.
        if len(prepare(_retained_prefix(items[:cut]) + tail).body) >= budget:
            return None
        try:
            payload = protect(encode(tail))
            with self._database(write=True) as db:
                if not self._fits(db, payload):
                    return None
        except (OSError, sqlite3.Error):
            return None
        self.pending = digest(thread), payload
        self.started = time.monotonic()
        return cut, prepared

    @staticmethod
    def _fits(db, payload):
        used = db.execute("SELECT coalesce(sum(length(payload)),0) FROM tails").fetchone()[0]
        return used + len(payload) <= MAX_TAIL_BYTES

    def _commit(self, item):
        tag = digest(item["encrypted_content"])
        session, payload = self.pending
        with self._database(write=True) as db:
            row = db.execute("SELECT owner,session,payload FROM tails WHERE tag=?", (tag,)).fetchone()
            if row:
                if row[:2] != (self.owner, session) or protect(row[2], True) != protect(payload, True):
                    raise OverflowFailure("native_tail_collision", "原生压缩项对应的上下文不一致，已停止转发。", 502)
                db.execute("UPDATE tails SET retired=NULL WHERE tag=?", (tag,))
            else:
                if not self._fits(db, payload):
                    raise OverflowFailure("native_tail_storage", "本机暂存空间不足，未返回不完整的压缩结果。", 503)
                db.execute("INSERT INTO tails VALUES(?,?,?,?,NULL)", (tag, self.owner, session, payload))

    def _retire_after_delivery(self, chunks, item=None):
        # Full compactions can stream immediately. Only retire the old record
        # after the downstream writer has consumed the entire successful reply.
        parser = CheckpointStream() if item is None else None
        chunks = iter(chunks)
        for chunk in chunks:
            yield chunk
            if parser is not None:
                try:
                    parser.feed(chunk)
                except OverflowFailure:
                    yield from chunks
                    return
        try:
            if parser is not None:
                item = parser.finish()
            if self.previous != digest(item["encrypted_content"]):
                with self._database(write=True) as db:
                    db.execute("UPDATE tails SET retired=? WHERE tag=?", (time.time(), self.previous))
        except (OverflowFailure, OSError, sqlite3.Error):
            # Retaining an old entry is safe if the new checkpoint is unconfirmed.
            return

    def prepare_response(self, chunks):
        if not self.pending:
            return self._retire_after_delivery(chunks)
        # Hold the small V2 event stream until the database transaction commits.
        # Return the upstream's original bytes, including its usage and metadata.
        parser = CheckpointStream()
        buffered = []
        chunks = iter(chunks)
        try:
            for chunk in chunks:
                buffered.append(chunk)
                parser.feed(chunk)
                if parser.completed is not None:
                    break
            item = parser.finish()
        except OverflowFailure as exc:
            if exc.code == "overflow_compaction_failed":
                return chain(buffered, chunks)
            raise OverflowFailure(exc.code, "上游没有返回有效、完整的原生压缩结果，请重试。", exc.status) from exc
        try:
            self._commit(item)
        except (OSError, sqlite3.Error) as exc:
            raise OverflowFailure("native_tail_write", "无法保存未压缩的历史，未返回不完整的压缩结果。", 503) from exc
        reply = chain(buffered, chunks)
        return self._retire_after_delivery(reply, item) if self.previous else reply
