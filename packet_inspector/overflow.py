"""Bounded Responses V2 prefix compaction. Never edit Codex history or replay a turn."""
from __future__ import annotations

from collections import Counter, OrderedDict, deque
from copy import deepcopy
from contextlib import contextmanager
import gzip
import hashlib
import json
from pathlib import Path
import sqlite3
import threading
import time

from .analyzer import JsonBytes, MAX_BODY, classify_request, decode_body, encode, thread_identity
from .compression_policy import is_main_request
from .transport import AUTO_ZSTD_HIGH_LEVEL, DEFAULT_ZSTD_LEVEL, PreparedRequest, prepare_request_info, prepare_zstd
from .maintenance import SQLiteReclaimer
from .locking import file_lock
from .request_context import is_native_context_item, request_session_context
from .response_events import decode_sse, EVENT_BOUNDARY
from .token_estimate import item_bytes


# Codex compact_remote_v2::RETAINED_MESSAGE_TOKEN_BUDGET. A relay must also
# keep instructions and tool catalogs that only the client could regenerate.
RETAINED_USER_TOKENS = 64_000
MAX_RETAINED_AGENT_MESSAGE_TOKENS = 10_000
REPLACEMENT_FORMAT = 3  # V2 compaction items cannot be mixed with cached text handoffs.
CALL_TYPES = {"function_call", "custom_tool_call", "computer_call", "local_shell_call", "tool_search_call"}
OUTPUT_TYPES = {kind + "_output" for kind in CALL_TYPES}
CATALOG_TYPES = {"additional_tools", "tool_definition"}
COMPACTION_TIMEOUT_SECONDS = 240
MAX_HISTORY_CHECKPOINTS = 5
MAX_SUMMARY_BYTES = 2 * 1024 * 1024
MAX_DIAGNOSTIC_ROUNDS = 32


class OverflowFailure(Exception):
    def __init__(self, code, message, status=413):
        super().__init__(message)
        self.code, self.message, self.status = code, message, status


class OverflowProgress:
    """Round measurements and a bounded, metadata-only failure diagnostic."""

    def __init__(self, wire_bytes, encoding, budget):
        self.started = time.monotonic()
        self.session_id = ""
        self.fields = {"stage": "validate_input", "initial_wire_bytes": wire_bytes,
                       "initial_encoding": encoding if encoding in {"identity", "gzip", "zstd", "deflate"} else "other",
                       "budget_bytes": budget, "time_budget_ms": COMPACTION_TIMEOUT_SECONDS * 1000,
                       "cache_candidates": [], "expired_checkpoints": 0, "resumed_covered_items": 0,
                       "resumable_covered_items": 0}
        self.rounds = deque(maxlen=MAX_DIAGNOSTIC_ROUNDS)
        # One initial size after cache reuse, then one size per summary.
        # None means that the current round has no accepted result yet.
        self.round_sizes: list[int | None] = []
        self.round_durations_ms: list[float] = []
        self.round_started_ms: int | None = None

    @contextmanager
    def measure_round(self, before):
        if not self.round_sizes:
            self.round_sizes.append(before)
        self.round_sizes.append(None)
        # Only the live display needs a wall clock. Final timings include
        # reassembly and are independent of clock adjustments and UI refreshes.
        self.round_started_ms = round(time.time() * 1000)
        started = time.monotonic()
        try:
            yield started
        finally:
            self.round_durations_ms.append(round((time.monotonic() - started) * 1000, 1))
            self.round_started_ms = None

    def snapshot(self):
        total_rounds = self.rounds[-1]["round"] if self.rounds else 0
        return {"elapsed_ms": round((time.monotonic() - self.started) * 1000, 1), **self.fields,
                "rounds": list(self.rounds), "omitted_rounds": total_rounds - len(self.rounds)}

    def packet_fields(self):
        """Publish only measurements, never the diagnostic trace or request content."""
        fields = self.fields
        sizes = self.round_sizes
        current_size = next((n for n in reversed(sizes) if n is not None), None)
        return {"overflow_budget_bytes": fields["budget_bytes"],
                "overflow_original_wire_bytes": fields["initial_wire_bytes"],
                "overflow_round": max(0, len(sizes) - 1),
                "overflow_round_sizes": sizes.copy(),
                "overflow_round_durations_ms": self.round_durations_ms.copy(),
                "overflow_round_started_ms": self.round_started_ms,
                "overflow_input_items": fields.get("input_items"),
                "overflow_covered_items": fields["resumable_covered_items"],
                "overflow_current_wire_bytes": current_size}


def remaining_compaction_time(deadline):
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        raise OverflowFailure("overflow_compaction_limit", "本次超限兜底达到处理时间上限。原请求未发送。")
    return remaining


def digest(value):
    return hashlib.sha256(json.dumps(value, ensure_ascii=False, sort_keys=True,
                                     separators=(",", ":")).encode("utf8")).hexdigest()


def user_text_parts(item):
    """Only truncate ordinary text with an unambiguous content/annotation mapping."""
    if item.get("role") != "user" or item.get("type", "message") != "message":
        return None
    content = item.get("content")
    metadata = item.get("internal_chat_message_metadata_passthrough")
    if metadata:
        if not isinstance(metadata, dict) or not isinstance(content, list):
            return None
        kinds = metadata.get("content_item_kinds")
        if kinds != ["user.text"] * len(content):
            return None
        annotations = metadata.get("content_item_metadata")
        if annotations is not None and (not isinstance(annotations, list) or len(annotations) != len(content)):
            return None
    if isinstance(content, str):
        return [{"type": "input_text", "text": content}]
    if isinstance(content, list) and all(isinstance(p, dict) and p.get("type") == "input_text"
            and isinstance(p.get("text"), str) and not (p.keys() - {"type", "text"}) for p in content):
        return content
    return None


def _has_attachment(item):
    return (isinstance(item, dict) and item.get("role") == "user" and isinstance(item.get("content"), list)
            and any(isinstance(part, dict) and part.get("type") == "input_image" for part in item["content"]))


def protected(item):
    if is_native_context_item(item):
        return True
    if item.get("role") in {"system", "developer"} or item.get("type") in CATALOG_TYPES | {"context_compaction"}:
        return True
    if item.get("role") != "user":
        return False
    parts = user_text_parts(item)
    if parts is None:
        # The relay lacks native annotation/media preparation and world state.
        # Keep these original objects rather than inventing their replacement.
        return True
    return any(p["text"].lstrip().startswith(("# AGENTS.md instructions", "<environment_context>")) for p in parts)


def _text_tokens(text):
    return (len(text.encode("utf8")) + 3) // 4


def _retained_agent_tokens(item):
    """V2 keeps direct agent messages but omits descendant progress and final reports."""
    author, recipient = item.get("author"), item.get("recipient")
    content = item.get("content")
    if not isinstance(author, str) or not isinstance(recipient, str) or not isinstance(content, list):
        return 0
    first = content[0] if content and isinstance(content[0], dict) else {}
    text = first.get("text") if first.get("type") == "input_text" else None
    if isinstance(text, str):
        if text.startswith("Message Type: FINAL_ANSWER\n"):
            return 0
        if author.startswith(recipient + "/") and text.startswith(("Message Type: MESSAGE\n",
                                                                  "Message Type: CHANNEL_POST\n")):
            return 0
    try:
        tokens = max(1, (item_bytes(item) + 3) // 4)
    except ValueError:
        return 0
    return tokens if tokens <= MAX_RETAINED_AGENT_MESSAGE_TOKENS else 0


def truncate_user_parts(parts, tokens):
    """Spend the V2 text budget in content order, truncating only the boundary part."""
    result = []
    for part in parts:
        if tokens <= 0:
            break
        text = part["text"]
        size = _text_tokens(text)
        if size <= tokens:
            result.append(part)
        else:
            raw = text.encode("utf8")
            half = 2 * tokens
            marker = f"…{size - tokens} tokens truncated…"
            result.append({**part, "text": raw[:half].decode("utf8", "ignore") + marker
                           + raw[-half:].decode("utf8", "ignore")})
        tokens -= size
    return result


def _retained_prefix(items, max_user_tokens=RETAINED_USER_TOKENS):
    """Retain recent user messages, keeping relay-only context in its original order."""
    selected = {i: item for i, item in enumerate(items) if protected(item)}
    remaining = max_user_tokens
    for index in range(len(items) - 1, -1, -1):
        if not remaining:
            break
        item = items[index]
        if index in selected:
            continue
        if item.get("type") == "agent_message":
            tokens = _retained_agent_tokens(item)
            if 0 < tokens <= remaining:
                selected[index] = item
                remaining -= tokens
            continue
        parts = user_text_parts(item)
        if parts is None:
            continue
        tokens = max(1, sum(_text_tokens(p["text"]) for p in parts))
        if tokens > remaining:
            content = truncate_user_parts(parts, remaining)
            item = {**item, "content": content}
            metadata = item.get("internal_chat_message_metadata_passthrough")
            if metadata and len(content) < len(parts):
                metadata = dict(metadata)
                for name in ("content_item_kinds", "content_item_metadata"):
                    if isinstance(metadata.get(name), list):
                        metadata[name] = metadata[name][:len(content)]
                item["internal_chat_message_metadata_passthrough"] = metadata
        selected[index] = item
        remaining = max(0, remaining - tokens)
    return [selected[i] for i in sorted(selected)]


def _valid_compaction(item):
    return (isinstance(item, dict) and item.get("type") == "compaction"
            and isinstance(item.get("encrypted_content"), str) and bool(item["encrypted_content"].strip()))


def rebuild_prefix(items, compaction, max_user_tokens=RETAINED_USER_TOKENS):
    if not _valid_compaction(compaction):
        raise OverflowFailure("overflow_compaction_invalid_item", "上游未返回有效的 V2 压缩项；原请求未发送。", 502)
    # The server has already consumed any prior checkpoint in this prefix.
    return [*_retained_prefix(items, max_user_tokens), compaction]


def safe_cuts(items):
    """Only compact closed tool groups; always leave the last item/group intact."""
    seen_calls, last_items = set(), {}
    notices = {index for index, item in enumerate(items) if is_native_context_item(item)}
    for index, item in enumerate(items):
        kind = item.get("type", "message")
        if kind in CALL_TYPES | OUTPUT_TYPES and index not in notices:
            call_id = item.get("call_id") or item.get("id")
            if not isinstance(call_id, str) or not call_id:
                raise OverflowFailure("overflow_tool_pairing", "工具调用缺少标识，无法安全切分压缩上下文。")
            if kind in CALL_TYPES:
                seen_calls.add(call_id)
            elif call_id not in seen_calls:
                raise OverflowFailure("overflow_tool_pairing", "发现没有对应调用的工具结果，未修改该请求。")
            last_items[call_id] = index
    pending, cuts = set(), []
    for index, item in enumerate(items):
        kind = item.get("type", "message")
        if kind in CALL_TYPES:
            pending.add(item.get("call_id") or item.get("id"))
        elif kind in OUTPUT_TYPES and index not in notices:
            call_id = item.get("call_id") or item.get("id")
            # notify can append results after the primary result and other turns.
            # Close the whole group only at its last result in this request.
            if index == last_items[call_id]:
                pending.remove(call_id)
        if not pending and index + 1 < len(items) and kind != "reasoning":
            cuts.append(index + 1)
    return cuts


def encode_changed_info(decoded, headers, path, compression, zstd_level=DEFAULT_ZSTD_LEVEL, *,
                        auto_zstd_level=False, budget_bytes=None, on_compress=None, overflow_count=0):
    original_encoding = next((v for k, v in headers.items() if k.lower() == "content-encoding"), "identity").strip().lower()
    if original_encoding == "gzip":
        if on_compress:
            on_compress()
        return PreparedRequest(gzip.compress(decoded, mtime=0), "gzip")
    if original_encoding == "zstd":
        if auto_zstd_level and compression == "zstd":
            return prepare_zstd(decoded, "identity", zstd_level, auto_zstd_level=True, budget_bytes=budget_bytes,
                                on_compress=on_compress, overflow_count=overflow_count)
        import zstandard
        if on_compress:
            on_compress()
        return PreparedRequest(zstandard.ZstdCompressor(level=zstd_level).compress(decoded), "zstd", zstd_level)
    return prepare_request_info(decoded, {}, "POST", path, compression, zstd_level,
                                auto_zstd_level=auto_zstd_level, budget_bytes=budget_bytes, on_compress=on_compress,
                                overflow_count=overflow_count)


def encode_changed(decoded, headers, path, compression, zstd_level=DEFAULT_ZSTD_LEVEL, *,
                   auto_zstd_level=False, budget_bytes=None, overflow_count=0):
    prepared = encode_changed_info(decoded, headers, path, compression, zstd_level,
                                   auto_zstd_level=auto_zstd_level, budget_bytes=budget_bytes,
                                   overflow_count=overflow_count)
    return prepared.body, prepared.encoding


class CheckpointStream:
    """A bounded SSE consumer; a 200 without response.completed is a failure."""
    def __init__(self, on_error=None):
        self.pending = b""
        self.received = 0
        self.completed = None
        self.compaction = None
        self.on_error = on_error

    def feed(self, chunk):
        self.received += len(chunk)
        if self.received > MAX_SUMMARY_BYTES:
            raise OverflowFailure("overflow_compaction_response_limit", "压缩响应超过本地大小限制。", 502)
        self.pending += chunk
        while boundary := EVENT_BOUNDARY.search(self.pending):
            frame, self.pending = self.pending[:boundary.start()], self.pending[boundary.end():]
            self._frame(frame)

    def _frame(self, frame):
        try:
            event = decode_sse(frame)
        except (ValueError, UnicodeError):
            raise OverflowFailure("overflow_compaction_invalid_response", "压缩响应不是有效的 Responses 事件。", 502) from None
        kind = event.get("type") if isinstance(event, dict) else None
        if not isinstance(kind, str):
            return
        if kind in {"error", "response.failed", "response.incomplete", "response.cancelled"}:
            if self.on_error:
                try:
                    self.on_error(event)
                except Exception:
                    pass
            raise OverflowFailure("overflow_compaction_failed", "上游未完成上下文压缩；原请求未发送。", 502)
        if kind == "response.output_item.done":
            self.compaction = self._collect(self.compaction, event.get("item"))
        elif kind == "response.completed":
            self.completed = event.get("response")

    @staticmethod
    def _collect(previous, item):
        if not isinstance(item, dict) or item.get("type") in CALL_TYPES:
            raise OverflowFailure("overflow_compaction_invalid_response", "压缩返回了无效条目或工具调用；原请求未发送。", 502)
        if item.get("type") != "compaction":
            return previous
        if previous is not None or not _valid_compaction(item):
            raise OverflowFailure("overflow_compaction_invalid_item", "上游返回重复或无效的 V2 压缩项；原请求未发送。", 502)
        return item

    def finish(self):
        if self.pending:
            self._frame(self.pending)
        value = self.completed
        if not isinstance(value, dict) or value.get("status") != "completed" or not isinstance(value.get("output", []), list):
            raise OverflowFailure("overflow_compaction_incomplete", "上游没有返回完整压缩结果；原请求未发送。", 502)
        # The same item can be emitted at output_item.done and echoed again
        # in response.completed. Some streams only populate one of the two.
        final = None
        for item in value.get("output", []):
            final = self._collect(final, item)
        if self.compaction and final:
            for field in ("id", "encrypted_content"):
                if field in self.compaction and field in final and self.compaction[field] != final[field]:
                    raise OverflowFailure("overflow_compaction_conflict", "上游返回的 V2 压缩项不一致；原请求未发送。", 502)
            return {**self.compaction, **final}
        item = self.compaction or final
        if item is None:
            raise OverflowFailure("overflow_compaction_missing_item", "上游未返回 V2 压缩项；原请求未发送。", 502)
        return item


class OverflowCompactor:
    def __init__(self, directory: Path, *, ttl_seconds=7 * 86400, max_entries=256,
                 max_cache_bytes=64 * 1024 * 1024, cleanup_interval=600):
        self.path = Path(directory) / "overflow-context.sqlite"
        self.locks = [threading.Lock() for _ in range(64)]
        self.db_lock = threading.Lock()
        self.activity_lock = threading.Lock()
        self.active_keys, self.request_count = Counter(), 0
        self.busy = threading.Event()
        self.ttl_seconds, self.max_entries = ttl_seconds, max_entries
        self.max_cache_bytes, self.cleanup_interval = max_cache_bytes, cleanup_interval
        self.next_cleanup = 0.0
        self.last_cleanup = {"expired": 0, "evicted": 0, "entries": 0, "bytes": 0}
        self.reclaimer = SQLiteReclaimer(self.path, self.db_lock, interval=cleanup_interval)
        self.native_summary_sizes = OrderedDict()

    def _native_allowance(self, scope, budget):
        """Bounded, size-only experience; request bodies still decide the actual cut."""
        with self.db_lock:
            samples = self.native_summary_sizes.get(scope, ())
            estimate = max(samples) if samples else min(16_384, max(1, budget // 50))
        headroom = min(max(1, budget // 20), max(1, budget // 100 + estimate // 4))
        return estimate, headroom

    def _remember_native_size(self, scope, size):
        with self.db_lock:
            samples = self.native_summary_sizes.pop(scope, ())
            self.native_summary_sizes[scope] = [*samples[-7:], max(0, size)]
            while len(self.native_summary_sizes) > 64:
                self.native_summary_sizes.popitem(last=False)

    @contextmanager
    def request_scope(self):
        keys = set()
        with self.activity_lock:
            self.request_count += 1
            self.busy.set()
        try:
            yield keys
        finally:
            with self.activity_lock:
                for key in keys:
                    self.active_keys[key] -= 1
                    if not self.active_keys[key]:
                        del self.active_keys[key]
                self.request_count -= 1
                if not self.request_count:
                    self.busy.clear()

    def _protect(self, key, scope):
        with self.activity_lock:
            if key not in scope:
                scope.add(key)
                self.active_keys[key] += 1

    @staticmethod
    def _delete_rows(db, rows):
        for historical, table in ((0, "mappings"), (1, "checkpoint_history")):
            db.executemany(f"DELETE FROM {table} WHERE rowid=?",
                           [(slot,) for source, slot in rows if source == historical])

    def _prune(self, db):
        # Caller holds db_lock. Keep the activity lock through commit so a
        # newly-starting request cannot race eviction after registering its key.
        with self.activity_lock:
            keys = tuple(self.active_keys)
            if len(keys) > 800:  # Stay below conservative SQLite parameter limits.
                self.next_cleanup = 0.0
                return
            if not db.in_transaction:
                db.execute("BEGIN IMMEDIATE")
            exclude = " AND key NOT IN (" + ",".join("?" for _ in keys) + ")" if keys else ""
            expired = db.execute("SELECT historical,slot FROM overflow_checkpoints WHERE updated<?" + exclude +
                                 " ORDER BY updated,key,historical,slot LIMIT 256",
                                 (time.time() - self.ttl_seconds, *keys)).fetchall()
            self._delete_rows(db, expired)
            count, total = db.execute("SELECT count(*),coalesce(sum(length(output)),0) FROM overflow_checkpoints").fetchone()
            evicted = []
            if count > self.max_entries or total > self.max_cache_bytes:
                oldest = db.execute("SELECT historical,slot,length(output) FROM overflow_checkpoints WHERE 1" + exclude +
                                    " ORDER BY updated,key,historical,slot LIMIT 256", keys)
                for historical, slot, size in oldest:
                    evicted.append((historical, slot))
                    count, total = count - 1, total - size
                    if count <= self.max_entries and total <= self.max_cache_bytes:
                        break
                self._delete_rows(db, evicted)
            db.commit()
            self.last_cleanup = {"expired": len(expired), "evicted": len(evicted), "entries": count, "bytes": total}
            self.next_cleanup = time.monotonic() + (5 if len(expired) == 256 or count > self.max_entries or
                                                    total > self.max_cache_bytes else self.cleanup_interval)
            if expired or evicted:
                self.reclaimer.request()

    def maintenance(self, *, force=False):
        if self.path.exists() and (force or time.monotonic() >= self.next_cleanup):
            if self.db_lock.acquire(blocking=False):
                try:
                    with self._connect() as db:
                        self._prune(db)
                finally:
                    self.db_lock.release()
        self.reclaimer.run(self.busy, force=force)
        return {**self.last_cleanup, "disk": dict(self.reclaimer.last)}

    def cache_status(self):
        return {"ttl_seconds": self.ttl_seconds, "max_entries": self.max_entries,
                "max_bytes": self.max_cache_bytes, "cleanup_interval_seconds": self.cleanup_interval,
                **self.last_cleanup, "disk": dict(self.reclaimer.last)}

    @contextmanager
    def _connect(self):
        db = sqlite3.connect(self.path, timeout=10)
        try:
            with db:
                db.execute("PRAGMA secure_delete=ON")
                db.execute("CREATE TABLE IF NOT EXISTS mappings (key TEXT PRIMARY KEY, scope TEXT NOT NULL, "
                           "covered INTEGER NOT NULL, fingerprint TEXT NOT NULL, output BLOB NOT NULL, updated REAL NOT NULL)")
                db.execute("CREATE INDEX IF NOT EXISTS mappings_updated ON mappings(updated,key)")
                db.execute("CREATE TABLE IF NOT EXISTS checkpoint_history (key TEXT NOT NULL, scope TEXT NOT NULL, "
                           "covered INTEGER NOT NULL, fingerprint TEXT NOT NULL, output BLOB NOT NULL, updated REAL NOT NULL, "
                           "PRIMARY KEY (key,scope,covered,fingerprint))")
                db.execute("CREATE INDEX IF NOT EXISTS checkpoint_history_updated ON checkpoint_history(updated,key)")
                db.execute("CREATE VIEW IF NOT EXISTS overflow_checkpoints AS "
                           "SELECT 0 AS historical,rowid AS slot,key,scope,covered,fingerprint,output,updated FROM mappings "
                           "UNION ALL SELECT 1,rowid,key,scope,covered,fingerprint,output,updated FROM checkpoint_history")
                # Older relay workers insert six positional columns. Keep the checkpoint
                # layout intact and tie the counter to the exact verified prefix.
                db.execute("CREATE TABLE IF NOT EXISTS overflow_counts (key TEXT, scope TEXT, covered INTEGER, "
                           "fingerprint TEXT, count INTEGER NOT NULL, PRIMARY KEY(key,scope,covered,fingerprint))")
                for table, other in (("mappings", "checkpoint_history"), ("checkpoint_history", "mappings")):
                    match = "key=OLD.key AND scope=OLD.scope AND covered=OLD.covered AND fingerprint=OLD.fingerprint"
                    db.execute(f"CREATE TRIGGER IF NOT EXISTS clear_count_{table} AFTER DELETE ON {table} "
                               f"WHEN NOT EXISTS (SELECT 1 FROM {other} WHERE {match}) "
                               f"BEGIN DELETE FROM overflow_counts WHERE {match}; END")
                yield db
        finally:
            db.close()

    def _read(self, key, scope, items, progress=None):
        if not self.path.exists():
            return None, False
        with self.db_lock, self._connect() as db:
            now = time.time()
            active_since = now - self.ttl_seconds
            entries = db.execute("SELECT historical,scope,covered,fingerprint,updated FROM overflow_checkpoints "
                                 "WHERE key=? ORDER BY covered DESC, historical, updated DESC", (key,)).fetchall()
            rows = [entry for entry in entries if entry[-1] >= active_since]
            if progress is not None:
                progress.fields["expired_checkpoints"] = len(entries) - len(rows)
            if len(rows) < len(entries):
                for table in ("mappings", "checkpoint_history"):
                    db.execute(f"DELETE FROM {table} WHERE key=? AND updated<?", (key, active_since))
                self.reclaimer.request()
                self.next_cleanup = 0.0
            cuts = None
            for historical, saved_scope, covered, fingerprint, _ in rows:
                candidate = {"covered_items": covered, "source": "history" if historical else "last_fitting"}
                if progress is not None:
                    progress.fields["cache_candidates"].append(candidate)
                if saved_scope != scope:
                    candidate["result"] = "scope_mismatch"
                    continue
                if not 0 < covered < len(items):
                    candidate["result"] = "outside_input"
                    continue
                if cuts is None:
                    cuts = set(safe_cuts(items))
                if covered not in cuts:
                    candidate["result"] = "unsafe_boundary"
                    continue
                if digest(items[:covered]) != fingerprint:
                    candidate["result"] = "prefix_mismatch"
                    continue
                table = "checkpoint_history" if historical else "mappings"
                identity = (key, scope, covered, fingerprint)
                row = db.execute(f"SELECT output FROM {table} WHERE key=? AND scope=? AND covered=? AND fingerprint=? "
                                 "AND updated>=?", (*identity, active_since)).fetchone()
                if row is None:
                    candidate["result"] = "unavailable"
                    continue
                try:
                    output = json.loads(row[0])
                except (ValueError, TypeError):
                    output = None
                # Inline user pictures are available in the verified input.
                # Resolve references only after matching the prefix fingerprint.
                if isinstance(output, list):
                    output = [items[i] if type(i) is int and 0 <= i < covered and _has_attachment(items[i])
                              else i for i in output]
                if not isinstance(output, list) or not output or not all(isinstance(i, dict) for i in output):
                    candidate["result"] = "invalid_output"
                    continue
                if not _valid_compaction(output[-1]) or any(i.get("type") == "compaction" for i in output[:-1]):
                    candidate["result"] = "invalid_output"
                    continue
                db.execute(f"UPDATE {table} SET updated=? WHERE key=? AND scope=? AND covered=? AND fingerprint=?",
                           (now, *identity))
                candidate["result"] = "matched"
                count = db.execute("SELECT count FROM overflow_counts WHERE key=? AND scope=? AND covered=? "
                                   "AND fingerprint=?", identity).fetchone()
                # A fitting checkpoint from a previous version proves at least one overflow.
                return (covered, output, count[0] if count else int(not historical)), True
            return None, bool(rows)

    def _clear(self, key):
        if not self.path.exists():
            return False
        with self.db_lock, self._connect() as db:
            removed = db.execute("DELETE FROM mappings WHERE key=?", (key,)).rowcount
            removed += db.execute("DELETE FROM checkpoint_history WHERE key=?", (key,)).rowcount
            if removed:
                self.reclaimer.request()
                self.next_cleanup = 0.0
            return bool(removed)

    def _save(self, key, scope, covered, items, output, *, fits, overflow_count):
        now = time.time()
        identity = (key, scope, covered, digest(items[:covered]))
        # Do not duplicate image bodies in the checkpoint database.
        source = {id(item): i for i, item in enumerate(items[:covered]) if _has_attachment(item)}
        if source:
            output = [source.get(id(item), item) for item in output]
        row = (*identity, encode(output), now)
        with self.db_lock, self._connect() as db:
            if fits:
                # Preserve the latest fitting mapping for workers from older releases.
                db.execute("INSERT OR IGNORE INTO checkpoint_history "
                           "SELECT key,scope,covered,fingerprint,output,updated FROM mappings WHERE key=?", (key,))
                db.execute("INSERT OR REPLACE INTO mappings VALUES(?,?,?,?,?,?)", row)
                db.execute("DELETE FROM checkpoint_history WHERE key=? AND scope=? AND covered=? AND fingerprint=?",
                           identity)
            else:
                db.execute("INSERT OR REPLACE INTO checkpoint_history VALUES(?,?,?,?,?,?)", row)
            db.execute("INSERT OR REPLACE INTO overflow_counts VALUES(?,?,?,?,?)", (*identity, overflow_count))
            db.execute("DELETE FROM checkpoint_history WHERE key=? AND updated<?", (key, now - self.ttl_seconds))
            # Retain the shortest prefix for earlier edits, plus recent checkpoints.
            db.execute("DELETE FROM checkpoint_history WHERE rowid IN ("
                       "SELECT rowid FROM checkpoint_history WHERE key=? AND rowid != ("
                       "SELECT rowid FROM checkpoint_history WHERE key=? ORDER BY covered,updated DESC,rowid DESC LIMIT 1) "
                       "ORDER BY updated DESC,rowid DESC LIMIT -1 OFFSET ?)",
                       (key, key, MAX_HISTORY_CHECKPOINTS - 1))
            self._prune(db)
            self.reclaimer.request()

    def prepare(self, original, original_encoding, body, headers, path, upstream,
                compression, budget, compact, *, request_scope=None, zstd_level=DEFAULT_ZSTD_LEVEL,
                auto_zstd_level=False, progress=None, native_tail=None):
        if request_scope is None:
            with self.request_scope() as scope:
                return self._prepare(original, original_encoding, body, headers, path, upstream,
                                      compression, budget, compact, scope, zstd_level, auto_zstd_level, progress,
                                      native_tail)
        return self._prepare(original, original_encoding, body, headers, path, upstream,
                             compression, budget, compact, request_scope, zstd_level, auto_zstd_level, progress,
                             native_tail)

    def _prepare(self, original, original_encoding, body, headers, path, upstream,
                 compression, budget, compact, scope, zstd_level, auto_zstd_level, progress, native_tail):
        """Return wire bytes/encoding/metrics; compact accepts the shared deadline.

        The original turn has NOT been sent. No inference retries occur here.
        A shrinking checkpoint is reusable even if the current turn cannot fit.
        """
        metrics = {"overflow_original_wire_bytes": len(original), "overflow_compaction_calls": 0,
                   "overflow_cache_hit": False, "overflow_cache_reset": False}
        try:
            decoded = decode_body(body, next((v for k, v in headers.items() if k.lower() == "content-encoding"), "identity"))
            value = json.loads(decoded)
            thread = thread_identity(headers, value)
        except Exception:
            if len(original) <= budget:
                return original, original_encoding, metrics
            raise OverflowFailure("overflow_invalid_json", "超限请求无法解析为 JSON；未发送上游。") from None
        if not thread:
            if len(original) <= budget:
                return original, original_encoding, metrics
            raise OverflowFailure("overflow_unknown_thread", "超限请求没有可识别的会话标识，未建立上下文替换。")
        if len(original) <= budget and not self.path.exists():
            return original, original_encoding, metrics
        dispatch = classify_request(value, headers, path)
        native = dispatch["is_compaction"]
        main = is_main_request({**dispatch, **request_session_context(value, headers)})
        if progress is not None:
            progress.session_id = thread
            progress.fields["stage"] = "session_lock"
        lower = {k.lower(): v for k, v in headers.items()}
        auth_scope = {k: lower[k] for k in ("authorization", "chatgpt-account-id", "openai-organization", "openai-project", "x-api-key", "api-key") if k in lower}
        key = digest([upstream, path, thread, auth_scope])
        self._protect(key, scope)
        lock = self.locks[int(key[:8], 16) % len(self.locks)]
        with lock, file_lock(self.path.parent / "overflow-locks" / (str(int(key[:8], 16) % len(self.locks)) + ".lock")):
            if len(original) <= budget:
                # A native compact request can fail. Only a subsequent short main
                # history should release the temporary prefix and its thresholds.
                if main:
                    metrics["overflow_cache_reset"] = self._clear(key)
                return original, original_encoding, metrics
            if progress is None:
                progress = OverflowProgress(len(original), original_encoding, budget)
                progress.session_id = thread
            detail = progress.fields
            detail["stage"] = "validate_history"
            if not isinstance(value, dict) or not isinstance(value.get("input"), list) or not value["input"] or not all(isinstance(i, dict) for i in value["input"]):
                raise OverflowFailure("overflow_unsupported_input", "超限兜底仅支持 Responses 的完整 input 数组。")
            if value.get("previous_response_id") or value.get("conversation"):
                raise OverflowFailure("overflow_stateful_input", "超限兜底不改写服务端会话引用。")
            items = value["input"]
            detail.update(input_items=len(items), strategy="native_minimal_prefix" if native else "generation_prefix",
                          stage="checkpoint_lookup")
            scope = digest({"model": value.get("model"), "instructions": value.get("instructions"),
                            "tools": value.get("tools"), "replacement_format": REPLACEMENT_FORMAT})
            started = time.monotonic()
            deadline = started + COMPACTION_TIMEOUT_SECONDS
            mapping, has_mapping = self._read(key, scope, items, progress)
            covered, replacement, overflow_count = 0, [], 0
            if mapping:
                covered, replacement, overflow_count = mapping
                metrics["overflow_cache_hit"] = True
            elif has_mapping:
                metrics["overflow_cache_reset"] = True
            detail.update(resumed_covered_items=covered, resumable_covered_items=covered, stage="reassemble")
            current = replacement + items[covered:]
            span = JsonBytes(decoded).spans["/input"]
            # The full request already reached the hard limit. On the rebuilt
            # window use the high level above its adjusted compression threshold.
            if auto_zstd_level:
                zstd_level = AUTO_ZSTD_HIGH_LEVEL

            def prepare_candidate(candidate):
                changed = decoded[:span[0]] + encode(candidate) + decoded[span[1]:]
                if len(changed) > MAX_BODY:
                    raise OverflowFailure("overflow_body_limit", "替换后的上下文超过本地解析限制。")
                return encode_changed_info(changed, headers, path, compression, zstd_level,
                                           auto_zstd_level=auto_zstd_level, budget_bytes=budget,
                                           overflow_count=overflow_count)

            def measured(prepared):
                metrics["relay_zstd_level"] = prepared.zstd_level
                metrics["overflow_attempted_zstd_level"] = prepared.attempted_zstd_level
                return prepared.body, prepared.encoding

            def wire(candidate):
                return measured(prepare_candidate(candidate))

            def checkpoint(prefix, attempt):
                request_body = self._checkpoint_request(value, prefix, lower.get("x-codex-turn-metadata"))
                body, encoding = encode_changed(encode(request_body), headers, path, compression, zstd_level,
                                                auto_zstd_level=auto_zstd_level, budget_bytes=budget,
                                                overflow_count=overflow_count)
                attempt["smallest_measured_summary_request_bytes"] = min(
                    attempt.get("smallest_measured_summary_request_bytes", len(body)), len(body))
                return body, encoding

            plan_scope = digest([scope, value.get("reasoning"), compression, zstd_level, auto_zstd_level])

            def plan_checkpoint(attempt):
                # V2 ciphertext is indivisible. Every new request must include
                # the previous checkpoint and advance beyond the reused prefix.
                last_compaction = max((i + 1 for i, item in enumerate(current)
                                       if item.get("type") == "compaction"), default=0)
                first_new = next((i + 1 for i in range(len(replacement), len(current))
                                  if not protected(current[i])), len(current))
                minimum = max(last_compaction, first_new)
                cuts = [cut for cut in safe_cuts(current) if cut >= minimum]
                attempt["safe_cut_count"] = len(cuts)
                if native:
                    estimate, headroom = self._native_allowance(plan_scope, budget)
                    metrics.update(overflow_strategy="native_minimal_prefix", overflow_summary_estimate_bytes=estimate,
                                   overflow_target_wire_bytes=budget - headroom)
                lo, hi, smallest, largest = 0, len(cuts) - 1, None, None
                while lo <= hi:
                    mid = (lo + hi) // 2
                    cut = cuts[mid]
                    request_wire, request_encoding = checkpoint(current[:cut], attempt)
                    if len(request_wire) > budget:
                        hi = mid - 1
                        continue
                    if not native:
                        # For a generation, cover as much history as possible.
                        largest = (cut, request_wire, request_encoding)
                        lo = mid + 1
                        continue
                    # For an already pending native compaction, change only as
                    # much history as needed to fit the client's own request.
                    empty_wire, _ = wire(_retained_prefix(current[:cut]) + current[cut:])
                    plan = cut, request_wire, request_encoding, len(empty_wire)
                    if largest is None or cut > largest[0]:
                        largest = plan
                    if len(empty_wire) + estimate + headroom <= budget:
                        smallest = plan
                        hi = mid - 1
                    else:
                        lo = mid + 1
                return smallest or largest

            result, encoding = wire(current) if mapping else (original, original_encoding)
            detail["wire_bytes_after_cache_lookup"] = len(result)
            # The actual V2 request (including tool results and any cached
            # replacement) is now known. Send that request once with its own
            # trigger, deferring only a suffix that can safely be reinserted.
            if native and native_tail is not None and value.get("stream") is True and len(result) > budget:
                plan = native_tail.plan(current, len(replacement), thread, prepare_candidate, budget)
                if plan:
                    cut, prepared = plan
                    progress.round_sizes = [len(result), len(prepared.body)]
                    result, encoding = measured(prepared)
                    covered += cut - len(replacement)
                    deferred = len(current) - cut - 1
                    detail.update(strategy="native_deferred_tail", stage="ready_to_forward",
                                  resumable_covered_items=covered, native_tail_items=deferred,
                                  final_wire_bytes=len(result), final_encoding=encoding)
                    metrics.update(overflow_strategy=detail["strategy"], overflow_covered_items=covered,
                                   overflow_compaction_calls=1, overflow_final_wire_bytes=len(result),
                                   overflow_pending_count=overflow_count, native_tail_items=deferred)
                    return result, encoding, metrics
            smallest_wire_bytes = len(result)
            calls = 0
            while len(result) > budget:
                detail["stage"] = "time_budget"
                remaining_compaction_time(deadline)
                detail["stage"] = "plan_summary"
                attempt = {"round": calls + 1, "covered_before": covered, "wire_bytes_before": len(result)}
                progress.rounds.append(attempt)
                plan = plan_checkpoint(attempt)
                if plan is None:
                    if not attempt["safe_cut_count"]:
                        raise OverflowFailure("overflow_no_safe_prefix", "没有可安全压缩的旧上下文；最新内容或工具定义可能过大。")
                    raise OverflowFailure("overflow_compaction_too_large", "最小安全压缩请求仍超过上传限制；原请求未发送。")
                cut, request_wire, request_encoding = plan[:3]
                next_covered = covered + cut - len(replacement)
                attempt.update(planned_covered_items=next_covered, summary_request_bytes=len(request_wire),
                               summary_request_encoding=request_encoding, includes_prior_summary=bool(replacement))
                detail["stage"] = "time_budget"
                attempt["remaining_ms_before_summary"] = round(remaining_compaction_time(deadline) * 1000, 1)
                detail["stage"] = "request_summary"
                with progress.measure_round(len(result)) as summary_started:
                    try:
                        compaction = compact(request_wire, request_encoding, deadline)
                    finally:
                        attempt["summary_wait_ms"] = round((time.monotonic() - summary_started) * 1000, 1)
                    detail["stage"] = "reassemble"
                    next_replacement = rebuild_prefix(current[:cut], compaction)
                    candidate = next_replacement + current[cut:]
                    candidate_wire, candidate_encoding = wire(candidate)
                    attempt.update(wire_bytes_after=len(candidate_wire), rebuilt_input_items=len(candidate), saved_as=None)
                    if native:
                        self._remember_native_size(plan_scope, len(candidate_wire) - plan[3])
                    elif len(candidate_wire) >= len(result):
                        raise OverflowFailure("overflow_compaction_no_progress", "压缩未缩小上传包；原请求未发送。")
                    covered = next_covered
                    replacement = next_replacement
                    current, result, encoding = candidate, candidate_wire, candidate_encoding
                    if len(result) < smallest_wire_bytes:
                        detail["stage"] = "save_checkpoint"
                        fits = len(result) <= budget
                        # Count one successful overflow per growing history, not
                        # individual chunks, native compactions or cache hits.
                        if fits and main:
                            overflow_count += 1
                        self._save(key, scope, covered, items, replacement, fits=fits, overflow_count=overflow_count)
                        attempt["saved_as"] = "fitting" if fits else "progress"
                        detail["resumable_covered_items"] = covered
                        smallest_wire_bytes = len(result)
                    progress.round_sizes[-1] = len(result)
                calls += 1
                metrics["overflow_compaction_calls"] = calls
                metrics["overflow_compaction_max_wire_bytes"] = max(metrics.get("overflow_compaction_max_wire_bytes", 0), len(request_wire))
            if calls:
                detail["stage"] = "time_budget"
                remaining_compaction_time(deadline)
            detail.update(stage="ready_to_forward", final_wire_bytes=len(result), final_encoding=encoding,
                          elapsed_ms=round((time.monotonic() - progress.started) * 1000, 1))
            metrics.update(overflow_covered_items=covered, overflow_final_wire_bytes=len(result),
                           overflow_pending_count=overflow_count,
                           overflow_compaction_ms=round((time.monotonic() - started) * 1000, 1))
            return result, encoding, metrics

    @staticmethod
    def _checkpoint_request(original, prefix, header_metadata=None):
        # Mirror the active model's Responses dialect (including inline tools
        # for Lite). Only the client can execute tools; this call consumes one
        # opaque compaction item and never dispatches a tool or a follow-up.
        value = deepcopy({k: v for k, v in original.items()
                          if k not in ("input", "previous_response_id", "conversation", "max_output_tokens")})
        value.update(stream=True, store=False, input=[*deepcopy(prefix), {"type": "compaction_trigger"}],
                     tool_choice="auto")
        value.setdefault("parallel_tool_calls", True)
        if "background" in value:
            value["background"] = False
        if isinstance(value.get("text"), dict):
            value["text"].pop("format", None)
        metadata = value.get("client_metadata")
        metadata = metadata if isinstance(metadata, dict) else {}
        turn = metadata.get("x-codex-turn-metadata") or header_metadata
        if isinstance(turn, str):
            try:
                turn = json.loads(turn)
            except ValueError:
                turn = None
        turn = turn if isinstance(turn, dict) else {}
        compaction = turn.get("compaction")
        compaction = compaction if isinstance(compaction, dict) else {}
        compaction.update(trigger="auto", reason="context_limit", implementation="responses_compaction_v2",
                          strategy="memento")
        compaction.setdefault("phase", "mid_turn")
        turn.update(request_kind="compaction", compaction=compaction)
        metadata["x-codex-turn-metadata"] = json.dumps(turn, separators=(",", ":"))
        value["client_metadata"] = metadata
        return value
