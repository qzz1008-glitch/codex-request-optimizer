"""Local bounded storage. Only sanitized viewing copies are written to disk."""
from __future__ import annotations

from contextlib import contextmanager
from datetime import datetime, timezone
import json
from pathlib import Path
import re
import sqlite3
import threading
import time
import uuid
import zlib

from . import packet_chunks
from .analyzer import CLASSIFICATION_VERSION, classify_request, compare_packets, reasoning_ciphertext_bytes
from .maintenance import SQLiteReclaimer
from .request_context import (AUTOMATED_REQUEST_KINDS, comparison_group, input_title_from_labels,
                              is_conversation_generation,
                              packet_metadata, request_input_title, request_session_context,
                              temporary_request_kind, trend_packet_metadata)
from .response_usage import compact_packet_usage, packet_usage
from .token_estimate import SOURCE, request_basis, calibrate, overflow_applied, unavailable
from .token_window import is_token_request
from .request_types import image_request_kind

SUMMARY_COLUMNS = "id,created,thread,status,method,kind,status_key,state,capture_owner,wire_bytes,stored_bytes,meta"
COMPRESSED_SIZE_SQL = "coalesce(json_extract(meta,'$.overflow_original_wire_bytes'),json_extract(meta,'$.usage_override_request_bytes'),json_extract(meta,'$.outbound_wire_bytes'),-1)"
PENDING_CLASSIFICATION = f"coalesce(json_extract(meta,'$.classification_version'),0)<{CLASSIFICATION_VERSION}"
LEGACY_USAGE = """instr(meta,'"attribution"')>0 AND (
    json_type(meta,'$.upstream_usage.attribution') IS NOT NULL OR
    json_type(meta,'$.reported_usage.attribution') IS NOT NULL)"""
DETAIL_META_FIELDS = {"headers", "input_items", "response_detail"}
DEFAULT_STORAGE_BYTES = 500_000_000


def summary_values(row):
    return f"""{row}.id,{row}.created,{row}.thread,{row}.status,
        upper(coalesce(json_extract({row}.meta,'$.method'),'')),
        CASE WHEN json_extract({row}.meta,'$.is_compaction') THEN 'compaction'
             WHEN json_extract({row}.meta,'$.request_kind') IN ('image_generation','image_edit') THEN json_extract({row}.meta,'$.request_kind')
             WHEN json_extract({row}.meta,'$.request_kind')='tool_search' THEN 'other'
             WHEN upper(coalesce(json_extract({row}.meta,'$.method'),''))='POST' THEN 'generation' ELSE 'other' END,
        CASE WHEN coalesce({row}.status,0)>0 THEN 'http:'||{row}.status
             ELSE 'state:'||coalesce(json_extract({row}.meta,'$.state'),'unknown') END,
        coalesce(json_extract({row}.meta,'$.state'),'unknown'),
        coalesce(json_extract({row}.meta,'$.capture_owner'),'relay'),
        coalesce(json_extract({row}.meta,'$.wire_bytes'),-1),
        coalesce(length({row}.content),0)+length(cast({row}.meta AS BLOB)),
        json_remove({row}.meta,'$.input_items','$.headers','$.top_fields','$.input_groups','$.response_detail')"""


class Store:
    def __init__(self, directory: Path, max_bytes=DEFAULT_STORAGE_BYTES, capture_owner="relay", timeout=10,
                 *, reuse_writer=False):
        directory.mkdir(parents=True, exist_ok=True)
        self.directory = directory
        self.path = directory / "packets.sqlite"
        self.max_bytes = max_bytes
        self._migration_cursor = (time.time(), "")
        self.capture_owner = capture_owner
        self.timeout = timeout
        self.lock = threading.RLock()
        self._reuse_writer = reuse_writer
        self._writer = None
        self._writes = threading.Condition()
        self._write_sequence = 0
        self._revision_waits_enabled = True
        self._tray_lock = threading.Lock()
        self._tray_cache = None
        self.reclaimer = SQLiteReclaimer(self.path, self.lock)
        with self.connect() as c:
            c.execute("PRAGMA journal_mode=WAL")
            c.execute("""CREATE TABLE IF NOT EXISTS packets (
                id TEXT PRIMARY KEY, created REAL NOT NULL, thread TEXT NOT NULL,
                status INTEGER, fingerprint TEXT, meta TEXT NOT NULL, content BLOB)""")
            c.execute("CREATE INDEX IF NOT EXISTS packets_created ON packets(created DESC)")
            c.execute("CREATE INDEX IF NOT EXISTS packets_thread ON packets(thread, created DESC)")
            self._init_summaries(c)
            c.execute("DROP INDEX IF EXISTS packets_retained_details")
            packet_chunks.initialize(c)
            self._compact_usage(c, limit=64)
            # Other relay workers may still be streaming during an upgrade.
            self._recover_owner(c, self.capture_owner)
            # The retired observer has no writer left to finish its records.
            if self.capture_owner != "existing_exit":
                self._recover_owner(c, "existing_exit")
            self._prune(c)

    @staticmethod
    def _recover_owner(c, owner):
        for row in c.execute("SELECT p.id,p.meta FROM packet_summaries s JOIN packets p ON p.id=s.id "
                             "WHERE s.state IN ('captured','streaming') AND s.capture_owner=?", (owner,)).fetchall():
            meta = json.loads(row["meta"])
            meta["state"] = "interrupted"
            meta.pop("live_timing", None)
            c.execute("UPDATE packets SET meta=? WHERE id=?", (json.dumps(meta, ensure_ascii=False), row["id"]))

    def recover_owner(self, owner):
        with self.lock, self.connect() as c:
            self._recover_owner(c, owner)

    def _init_summaries(self, c):
        # Keep the seven-column packets table compatible with already-running
        # observers. Database triggers also index writes made by older binaries.
        c.execute("BEGIN IMMEDIATE")
        c.execute("""CREATE TABLE IF NOT EXISTS packet_summaries (
            id TEXT PRIMARY KEY, created REAL NOT NULL, thread TEXT NOT NULL,
            status INTEGER, method TEXT NOT NULL, kind TEXT NOT NULL,
            status_key TEXT NOT NULL, state TEXT NOT NULL, capture_owner TEXT NOT NULL,
            wire_bytes INTEGER NOT NULL, stored_bytes INTEGER NOT NULL, meta TEXT NOT NULL)""")
        c.execute("CREATE TABLE IF NOT EXISTS packet_index_state (singleton INTEGER PRIMARY KEY CHECK(singleton=1), revision INTEGER NOT NULL)")
        c.execute("INSERT OR IGNORE INTO packet_index_state VALUES(1,0)")
        for event in ("INSERT", "UPDATE"):
            remove_old = "DELETE FROM packet_summaries WHERE id=OLD.id;" if event == "UPDATE" else ""
            c.execute(f"DROP TRIGGER IF EXISTS packet_summary_{event.lower()}")
            c.execute(f"""CREATE TRIGGER packet_summary_{event.lower()} AFTER {event} ON packets BEGIN
                {remove_old}
                INSERT OR REPLACE INTO packet_summaries ({SUMMARY_COLUMNS}) VALUES({summary_values('NEW')});
                UPDATE packet_index_state SET revision=revision+1 WHERE singleton=1;
                END""")
        c.execute("""CREATE TRIGGER IF NOT EXISTS packet_summary_delete AFTER DELETE ON packets BEGIN
            DELETE FROM packet_summaries WHERE id=OLD.id;
            UPDATE packet_index_state SET revision=revision+1 WHERE singleton=1;
            END""")
        for name, columns in {
            "created": "created DESC,id DESC",
            "size": "wire_bytes DESC,created DESC,id DESC",
            "upload_size": "coalesce(json_extract(meta,'$.outbound_wire_bytes'),-1) DESC,created DESC,id DESC",
            "compressed_size": f"{COMPRESSED_SIZE_SQL} DESC,created DESC,id DESC",
            "thread": "thread,created DESC,id DESC",
            "kind": "kind,created DESC,id DESC",
            "status": "status_key,created DESC,id DESC",
        }.items():
            c.execute(f"CREATE INDEX IF NOT EXISTS packet_summary_{name} ON packet_summaries({columns})")
        c.execute(f"CREATE INDEX IF NOT EXISTS packet_summary_classification_v{CLASSIFICATION_VERSION} "
                  f"ON packet_summaries(created DESC,id DESC) WHERE {PENDING_CLASSIFICATION}")
        added = c.execute(f"""INSERT INTO packet_summaries ({SUMMARY_COLUMNS})
            SELECT {summary_values('p')} FROM packets p
            WHERE NOT EXISTS (SELECT 1 FROM packet_summaries s WHERE s.id=p.id)""").rowcount
        if added:
            c.execute("UPDATE packet_index_state SET revision=revision+1 WHERE singleton=1")
        # The summary already retains usage metadata. Index only rows that
        # actually need cleanup, without loading the retained request details.
        c.execute(f"CREATE INDEX IF NOT EXISTS packet_summary_legacy_usage "
                  f"ON packet_summaries(created,id) WHERE {LEGACY_USAGE}")

    @contextmanager
    def connect(self, *, writer=False):
        # Only add/update borrow the relay's writer, always under self.lock.
        # Readers and maintenance retain their own short-lived transactions.
        shared = writer and self._reuse_writer
        c = self._writer if shared else None
        if c is None:
            c = sqlite3.connect(self.path, timeout=self.timeout, check_same_thread=not shared)
            c.row_factory = sqlite3.Row
            c.execute("PRAGMA foreign_keys=ON")
            if shared:
                self._writer = c
        before = c.total_changes
        try:
            yield c
            c.commit()
            if c.total_changes != before:
                with self._writes:
                    self._write_sequence += 1
                    self._writes.notify_all()
        except BaseException:
            if shared:
                self._writer = None
            # Close also rolls back any failed or incomplete transaction.
            c.close()
            raise
        if not shared:
            c.close()

    def close(self):
        with self.lock:
            self._reuse_writer = False
            if self._writer is not None:
                self._writer.close()
                self._writer = None

    def enable_revision_waits(self, enabled):
        """Release UI requests during a handover, leaving in-flight writes alone."""
        with self._writes:
            self._revision_waits_enabled = enabled
            if not enabled:
                self._writes.notify_all()

    def packet_revision(self):
        with self.connect() as c:
            return c.execute("SELECT revision FROM packet_index_state WHERE singleton=1").fetchone()[0]

    def wait_for_revision(self, after, timeout=12):
        """Wait for committed packet changes without holding a DB handle or the writer lock."""
        deadline = time.monotonic() + timeout
        while True:
            # The sequence covers commits between reading SQLite and starting the wait.
            # Only the persistent revision is meaningful across worker replacements.
            with self._writes:
                if not self._revision_waits_enabled:
                    return after
                sequence = self._write_sequence
            revision = self.packet_revision()
            remaining = deadline - time.monotonic()
            if revision != after or remaining <= 0:
                return revision
            with self._writes:
                self._writes.wait_for(lambda: not self._revision_waits_enabled or self._write_sequence != sequence, remaining)

    def add(self, meta, content=None, *, packet_id=None, created=None):
        # A background capture reserves its identity and order before forwarding.
        packet_id = packet_id or uuid.uuid4().hex
        created = time.time() if created is None else created
        meta = {**meta, "id": packet_id, "created": created,
                "time": datetime.fromtimestamp(created, timezone.utc).isoformat(),
                "state": "captured", "source": meta.get("source", "live"),
                "capture_owner": self.capture_owner}
        meta = compact_packet_usage(packet_metadata(meta))
        body = content.get("body") if isinstance(content, dict) else None
        if meta.get("method") == "POST" and isinstance(body, dict):
            if (meta.get("thread_id") and is_token_request(meta) and not meta.get("title")
                    and meta.get("request_purpose") not in AUTOMATED_REQUEST_KINDS):
                title = request_input_title(body)
                if title:
                    meta["title"] = title
            if meta.get("source") == "live" and is_token_request(meta, include_compaction=True):
                # Store only the basis needed to anchor a future overflow. Normal
                # requests use real upstream usage and never need a history lookup.
                try:
                    meta["request_token_estimate"] = (self._input_estimate(meta, body)
                                                      if overflow_applied(meta) else request_basis(body))
                except (ValueError, TypeError, KeyError):
                    meta["request_token_estimate"] = unavailable("estimation_failed")
        snapshot = packet_chunks.prepare(meta, content)
        with self.lock, self.connect(writer=True) as c:
            c.execute("INSERT INTO packets VALUES(?,?,?,?,?,?,?)",
                      (packet_id, created, meta.get("thread_id", ""), meta.get("status"),
                       meta.get("sha256", ""), snapshot.meta, snapshot.content))
            snapshot.link(c, packet_id)
            self._prune(c, changed=packet_id)
        return packet_id

    @staticmethod
    def _compact_usage(c, limit):
        # Compatible with draining older writers; do not touch request bodies.
        return c.execute(f"""UPDATE packets SET meta=json_remove(meta,
            '$.upstream_usage.attribution','$.reported_usage.attribution') WHERE id IN (
            SELECT id FROM packet_summaries WHERE {LEGACY_USAGE} ORDER BY created,id LIMIT ?)""", (limit,)).rowcount

    def compact_usage_records(self, limit=16):
        with self.lock, self.connect() as c:
            return self._compact_usage(c, limit)

    def configure_limits(self, max_bytes):
        with self.lock:
            with self.connect() as c:
                c.execute("BEGIN IMMEDIATE")
                self._prune(c, max_bytes)
            self.max_bytes = max_bytes

    def _prune(self, c, limit=None, changed=None):
        limit = self.max_bytes if limit is None else limit
        if changed and packet_chunks.stored_bytes(c) > limit:
            # A snapshot that cannot fit by itself must not flush the whole archive.
            cost = c.execute("""SELECT stored_bytes + coalesce((
                SELECT sum(length(b.digest)+length(b.body)+length(b.labels)+?)
                FROM packet_blocks r JOIN input_blocks b ON b.id=r.block WHERE r.packet=s.id),0)
                FROM packet_summaries s WHERE s.id=?""", (packet_chunks.LINK_BYTES, changed)).fetchone()
            if cost and cost[0] > limit:
                c.execute("DELETE FROM packets WHERE id=?", (changed,))
                self.reclaimer.request()
        while packet_chunks.stored_bytes(c) > limit:
            row = c.execute("""SELECT id FROM packet_summaries
                WHERE state NOT IN ('captured','streaming') ORDER BY created,id LIMIT 1""").fetchone()
            if row is None:
                # All remaining copies are in flight. Evicting a copy never cancels forwarding.
                row = c.execute("SELECT id FROM packet_summaries ORDER BY created,id LIMIT 1").fetchone()
                if row is None:
                    break
            c.execute("DELETE FROM packets WHERE id=?", (row[0],))
            self.reclaimer.request()

    def migrate_snapshot(self):
        """Convert one old, complete copy per maintenance step without rewriting active traffic."""
        if not self._migration_cursor:
            return 0
        with self.connect() as c:
            row = c.execute("""SELECT s.id,s.created,p.meta,p.content FROM packet_summaries s
                JOIN packets p ON p.id=s.id WHERE (s.created,s.id)<(?,?) AND s.method='POST'
                AND s.state NOT IN ('captured','streaming') AND p.content IS NOT NULL
                AND NOT EXISTS (SELECT 1 FROM packet_blocks WHERE packet=s.id)
                ORDER BY s.created DESC,s.id DESC LIMIT 1""", self._migration_cursor).fetchone()
        if not row:
            self._migration_cursor = None
            # Check the freelist once after the batch, not after every row.
            self.reclaimer.request()
            return 0
        self._migration_cursor = (row["created"], row["id"])
        meta = json.loads(row["meta"])
        if not meta.get("input_items") or not meta.get("thread_id"):
            return 1
        content = json.loads(zlib.decompress(row["content"]))
        meta = packet_metadata(meta)
        if not meta.get("title") and is_conversation_generation(meta):
            title = input_title_from_labels(meta["input_items"])
            if title:
                meta["title"] = title
        snapshot = packet_chunks.prepare(meta, content)
        if not snapshot.blocks:
            return 1
        with self.lock, self.connect() as c:
            c.execute("BEGIN IMMEDIATE")
            # Another worker may have updated or deleted the copy during compression.
            before = packet_chunks.stored_bytes(c)
            changed = c.execute("UPDATE packets SET meta=?,content=? WHERE id=? AND meta=? AND content=?",
                                (snapshot.meta, snapshot.content, row["id"], row["meta"], row["content"]))
            if changed.rowcount:
                snapshot.link(c, row["id"])
                if packet_chunks.stored_bytes(c) > before:
                    c.rollback()  # A conversion must never evict a neighbouring record.
        return 1

    def update(self, packet_id, *, estimate_body=None, **fields):
        """Report whether the record survived retention before saving related data."""
        if overflow_applied(fields) and "request_token_estimate" not in fields:
            # Calibrate only on the first replacement. Do the history read and
            # prefix hashing outside the write lock. The relay still has the
            # redacted input while the response is in progress.
            try:
                current, retained = self.get(packet_id, content=estimate_body is None)
                if estimate_body is None and retained:
                    estimate_body = retained.get("body")
                if not overflow_applied(current) and isinstance(estimate_body, dict):
                    fields["request_token_estimate"] = self._input_estimate(current, estimate_body)
            except (KeyError, ValueError, TypeError, OSError, sqlite3.Error, zlib.error):
                # A missing or unreadable copy must not prevent the relay status update.
                pass
        with self.lock, self.connect(writer=True) as c:
            # Both the relay and the existing exit can update this record.
            # Lock before reading so neither writer overwrites the other's fields.
            c.execute("BEGIN IMMEDIATE")
            row = c.execute("SELECT meta FROM packets WHERE id=?", (packet_id,)).fetchone()
            if row:
                meta = json.loads(row["meta"])
                if meta.get("details_evicted"):
                    fields = {key: value for key, value in fields.items()
                              if key not in DETAIL_META_FIELDS | {"details_evicted"}}
                meta.update(fields)
                if meta.get("state") not in ("captured", "streaming"):
                    meta.pop("live_timing", None)
                meta = compact_packet_usage(meta)
                c.execute("UPDATE packets SET status=?,meta=? WHERE id=?",
                          (meta.get("status"), json.dumps(meta, ensure_ascii=False), packet_id))
                before_prune = c.total_changes
                self._prune(c, changed=packet_id)
                return (c.total_changes == before_prune or
                        c.execute("SELECT 1 FROM packets WHERE id=?", (packet_id,)).fetchone() is not None)
            return False

    def get(self, packet_id, content=False, *, include_input_items=True):
        with self.connect() as c:
            c.execute("BEGIN")
            row = c.execute("SELECT meta" + (",content" if content else "") + " FROM packets WHERE id=?", (packet_id,)).fetchone()
            if row is None:
                raise KeyError("packet_not_found")
            meta = json.loads(row["meta"])
            if include_input_items:
                packet_chunks.restore_labels(c, packet_id, meta)
            # Legacy inline labels may still be needed to classify the request.
            meta = packet_metadata(meta)
            if not include_input_items:
                meta.pop("input_items", None)
            body = packet_chunks.restore(c, packet_id, row["content"]) if content else None
        if overflow_applied(meta) and "request_token_estimate" not in meta:
            try:
                if not content:
                    with self.connect() as c:
                        c.execute("BEGIN")
                        saved = c.execute("SELECT content FROM packets WHERE id=?", (packet_id,)).fetchone()
                        retained = packet_chunks.restore(c, packet_id, saved[0]) if saved else None
                else:
                    retained = body
                estimate = (self._input_estimate(meta, retained["body"])
                            if isinstance(retained, dict) and isinstance(retained.get("body"), dict)
                            else unavailable("request_details_unavailable"))
            except (ValueError, TypeError, OSError, sqlite3.Error, zlib.error):
                estimate = unavailable("request_details_unavailable")
            meta["request_token_estimate"] = estimate
            self.update(packet_id, request_token_estimate=estimate)
        return meta, body

    def _input_estimate(self, meta, body):
        """Keep the native coarse basis, calibrated only against an exact prefix.

        Authentic usage from an unreplaced request is the anchor. Both detail
        and summary records retain the small basis; old browsing copies are
        consulted only when a historical record has no basis yet.
        """
        try:
            basis = meta.get("request_token_estimate") or request_basis(body)
            if basis["state"] != "available" or not meta.get("thread_id"):
                return basis
            with self.connect() as c:
                c.execute("BEGIN")
                rows = c.execute("""SELECT id,meta FROM packet_summaries
                    WHERE thread=? AND created<? AND method='POST' AND kind='generation'
                    AND status=200 AND state='complete'
                    AND json_extract(meta,'$.source')='live' AND json_extract(meta,'$.model')=?
                    AND coalesce(json_extract(meta,'$.overflow_compaction_calls'),0)=0
                    AND coalesce(json_extract(meta,'$.overflow_cache_hit'),0)=0
                    ORDER BY created DESC,id DESC LIMIT 16""",
                    (meta["thread_id"], meta["created"], meta.get("model"))).fetchall()
                read_legacy = False
                for row in rows:
                    previous_meta = json.loads(row["meta"])
                    usage = packet_usage(previous_meta)
                    if (not is_token_request(previous_meta) or usage is None
                            or previous_meta.get("source") != "live"
                            or previous_meta.get("model") != meta.get("model")):
                        continue
                    previous = previous_meta.get("request_token_estimate")
                    if not isinstance(previous, dict):
                        if read_legacy:
                            continue
                        read_legacy = True
                        saved = c.execute("SELECT content FROM packets WHERE id=?", (row["id"],)).fetchone()
                        if not saved or not saved[0]:
                            continue
                        retained = packet_chunks.restore(c, row["id"], saved[0])
                        previous = request_basis(retained.get("body"))
                    result = calibrate(basis, body, previous, usage["input_tokens"], row["id"])
                    if "basis_packet_id" in result:
                        return result
            return basis
        except (ValueError, TypeError, OSError, KeyError, sqlite3.Error, zlib.error):
            return unavailable("estimation_failed")

    def reclassify_pending(self, limit=8):
        with self.connect() as c:
            rows = c.execute(f"""SELECT p.id,p.meta,p.content IS NOT NULL AS has_content FROM
                (SELECT id FROM packet_summaries WHERE {PENDING_CLASSIFICATION}
                 ORDER BY created DESC,id DESC LIMIT ?) s JOIN packets p ON p.id=s.id""", (limit,)).fetchall()
        for row in rows:
            meta = json.loads(row["meta"])
            fields = {"classification_version": CLASSIFICATION_VERSION}
            if image_request_kind(meta.get("path", "")):
                fields.update(classify_request(None, path=meta["path"]))
            elif row["has_content"]:
                try:
                    _, view = self.get(row["id"], content=True)
                    body = view.get("body")
                    fields.update(classify_request(body, meta.get("headers"), meta.get("path", "")))
                    fields.update(request_session_context(body, meta.get("headers")))
                    kind = temporary_request_kind(body)
                    if kind:
                        fields["request_kind"] = kind
                except KeyError:
                    continue
                except (ValueError, zlib.error, AttributeError) as exc:
                    fields["classification_error"] = type(exc).__name__
            elif meta.get("path", "").split("?", 1)[0].rstrip("/").endswith(("/compact", "/alpha/search")):
                fields.update(classify_request(None, path=meta["path"]))
            # update() merges under a write lock, retaining concurrent response
            # sizes, statuses and progress written by the old exit process.
            self.update(row["id"], **fields)
        return len(rows)

    def list(self, limit=200, thread="", query="", before=None, include_get=False,
             sort="created", direction="desc", after=None, kind="", status="",
             thread_unknown=False, since=None, trend=False):
        sort_fields = {
            "created": "created",
            "wire_bytes": "wire_bytes",
            "upload_bytes": "coalesce(json_extract(meta,'$.outbound_wire_bytes'),-1)",
            "compressed_bytes": COMPRESSED_SIZE_SQL,
            "decoded_bytes": "coalesce(json_extract(meta,'$.decoded_bytes'),-1)",
            "kind": "CASE WHEN json_extract(meta,'$.is_compaction') THEN '上下文压缩' WHEN json_extract(meta,'$.request_kind')='image_generation' THEN '图片生成' WHEN json_extract(meta,'$.request_kind')='image_edit' THEN '图片编辑' WHEN json_extract(meta,'$.request_kind')='tool_search' THEN '工具搜索' WHEN json_extract(meta,'$.method')='POST' THEN '对话生成' ELSE coalesce(json_extract(meta,'$.method'),'未知') END",
            "status": "coalesce(status,-1)",
            "thread": "thread",
        }
        if sort not in sort_fields or direction not in {"asc", "desc"}:
            raise ValueError("invalid packet sort")
        if kind and kind not in {"generation", "compaction", "image_generation", "image_edit", "other"}:
            raise ValueError("invalid packet type filter")
        if status and not re.fullmatch(r"http:[1-5]\d{2}|state:[a-z_]{1,40}", status):
            raise ValueError("invalid packet status filter")
        if thread and thread_unknown:
            raise ValueError("conflicting thread filters")
        field = sort_fields[sort]
        order = "ASC" if direction == "asc" else "DESC"
        where, args = [], []
        if not include_get:
            where.append("method!='GET'")
        if thread:
            where.append("thread=?")
            args.append(thread)
        if thread_unknown:
            where.append("coalesce(thread,'')=''")
        if kind:
            where.append("kind=?")
            args.append(kind)
        if status:
            where.append("status_key=?")
            args.append(status)
        if query:
            where.append("(thread LIKE ? OR id IN (SELECT id FROM packets WHERE meta LIKE ?))")
            args.extend(["%" + query + "%"] * 2)
        if before is not None:
            where.append("created<?")
            args.append(before)
        if since is not None:
            where.append("created>=?")
            args.append(since)
        with self.connect() as c:
            if after:
                anchor = c.execute(f"SELECT {field} AS sort_value,created,id FROM packet_summaries WHERE id=?", (after,)).fetchone()
                if anchor is None:
                    raise ValueError("分页位置已过期，请刷新请求列表")
                comparison = ">" if direction == "asc" else "<"
                where.append(f"({field},created,id){comparison}(?,?,?)")
                args.extend([anchor["sort_value"], anchor["created"], anchor["id"]])
            sql = "SELECT meta FROM packet_summaries" + (" WHERE " + " AND ".join(where) if where else "")
            ordering = f"created {order},id {order}" if sort == "created" else f"{field} {order},created {order},id {order}"
            rows = c.execute(sql + f" ORDER BY {ordering} LIMIT ?", [*args, limit]).fetchall()
        project = trend_packet_metadata if trend else packet_metadata
        return [project(json.loads(r["meta"])) for r in rows]

    def filter_options(self):
        kinds, statuses, threads = set(), set(), {}
        with self.connect() as c:
            rows = c.execute("SELECT thread,kind,status_key FROM packet_summaries WHERE method!='GET' ORDER BY created DESC,id DESC")
            for row in rows:
                kinds.add(row["kind"])
                statuses.add(row["status_key"])
                threads.setdefault(row["thread"] or "", None)
        return {"kinds": sorted(kinds), "statuses": sorted(statuses), "threads": list(threads)}

    def stats(self):
        with self.connect() as c:
            c.execute("BEGIN")
            row = c.execute("SELECT count(*) AS count,coalesce(sum(CASE WHEN capture_owner='existing_exit' AND state IN ('captured','streaming') THEN 1 ELSE 0 END),0) AS observed_active,(SELECT revision FROM packet_index_state WHERE singleton=1) AS revision FROM packet_summaries").fetchone()
            oldest_created = c.execute("SELECT min(created) FROM packet_summaries WHERE method!='GET'").fetchone()[0]
            stored = packet_chunks.stored_bytes(c)
            threads = c.execute("SELECT thread,count(*) AS count FROM packet_summaries GROUP BY thread ORDER BY max(created) DESC LIMIT 120").fetchall()
        disk_bytes = 0
        for path in self.directory.glob("packets.sqlite*"):
            try:
                if path.is_file():
                    disk_bytes += path.stat().st_size
            except FileNotFoundError:
                pass  # A concurrent SQLite close can checkpoint and unlink WAL files.
        return {**dict(row), "oldest_created": oldest_created, "disk_bytes": disk_bytes,
                "max_bytes": self.max_bytes, "stored": stored,
                "threads": [dict(r) for r in threads]}

    def tray_statistics(self):
        """Aggregate retained metadata, never reading bodies or reported token overrides."""
        with self._tray_lock, self.connect() as c:
            c.execute("BEGIN")
            revision = c.execute("SELECT revision FROM packet_index_state WHERE singleton=1").fetchone()[0]
            if self._tray_cache is not None and self._tray_cache[0] == revision:
                return dict(self._tray_cache[1])
            usage_valid = " AND ".join(
                f"json_type(meta,'$.upstream_usage.{key}')='integer' AND json_extract(meta,'$.upstream_usage.{key}')>=0"
                for key in ("input_tokens", "output_tokens", "total_tokens"))
            replaced = """(json_type(meta,'$.overflow_compaction_calls')='integer'
                AND json_extract(meta,'$.overflow_compaction_calls')>0)
                OR json_type(meta,'$.overflow_cache_hit')='true'"""
            # Use the original context estimate when a summary replaced the input.
            estimate_valid = """json_extract(meta,'$.request_token_estimate.state')='available'
                AND json_extract(meta,'$.request_token_estimate.source')=?
                AND json_type(meta,'$.request_token_estimate.estimated')='true'
                AND json_type(meta,'$.request_token_estimate.input_tokens')='integer'
                AND json_extract(meta,'$.request_token_estimate.input_tokens')>=0"""
            row = c.execute(f"""WITH counters AS (
                SELECT thread,created,CASE WHEN json_type(meta,'$.usage_override_applied')='true'
                    OR (json_type(meta,'$.overflow_compaction_calls')='integer' AND json_extract(meta,'$.overflow_compaction_calls')>0)
                    OR json_type(meta,'$.overflow_cache_hit')='true'
                    OR substr(json_extract(meta,'$.relay_error'),1,9)='overflow_'
                    OR json_type(meta,'$.native_retry_advised')='true'
                    OR (json_type(meta,'$.capacity_retry_count')='integer' AND json_extract(meta,'$.capacity_retry_count')>0)
                    THEN 1 ELSE 0 END AS protected,
                CASE WHEN kind='compaction' AND method='POST' AND status=200
                    AND state IN ('streaming','complete') THEN
                    CASE WHEN {replaced} THEN
                        CASE WHEN {estimate_valid} THEN json_extract(meta,'$.request_token_estimate.input_tokens') END
                    WHEN {usage_valid} THEN json_extract(meta,'$.upstream_usage.input_tokens') END
                END AS compact_tokens
                FROM packet_summaries),
                session_compactions AS (
                    SELECT avg(compact_tokens) AS average_tokens FROM counters
                    WHERE compact_tokens IS NOT NULL AND nullif(trim(thread),'') IS NOT NULL
                    GROUP BY trim(thread))
                SELECT count(*) AS recorded_requests,coalesce(sum(protected),0) AS protected_requests,
                    count(DISTINCT nullif(trim(thread),'')) AS recorded_sessions,
                    min(created) AS first_recorded_at,max(created) AS last_recorded_at,
                    count(compact_tokens) AS compaction_samples,
                    (SELECT avg(average_tokens) FROM session_compactions) AS average_compact_input_tokens
                FROM counters""", (SOURCE,)).fetchone()
            result = dict(row)
            self._tray_cache = revision, result
            return dict(result)

    @staticmethod
    def _restore_reasoning_sizes(c, meta):
        """Recover per-item byte counts from an older retained viewing copy."""
        missing = [item for item in meta.get("input_items", []) if item.get("kind") == "reasoning"
                   and "reasoning_encrypted_bytes" not in item]
        if not missing:
            return
        row = c.execute("SELECT content FROM packets WHERE id=?", (meta["id"],)).fetchone()
        if row is None or not row["content"]:
            return
        try:
            view = packet_chunks.restore(c, meta["id"], row["content"])
        except (ValueError, zlib.error):
            return
        if not isinstance(view, dict) or not isinstance(view.get("body"), dict):
            return
        items, sizes = view["body"].get("input"), view.get("source_sizes")
        if not isinstance(items, list) or not isinstance(sizes, dict):
            return
        for item in missing:
            index, total = item.get("index"), item.get("bytes")
            if type(index) is not int or not 0 <= index < len(items) or type(total) is not int:
                continue
            value, path = items[index], f"/input/{index}"
            if not isinstance(value, dict) or value.get("type") != "reasoning" or sizes.get(path) != total:
                continue
            size = reasoning_ciphertext_bytes(value, path, sizes)
            if size is not None and size <= total:
                item["reasoning_encrypted_bytes"] = size

    @staticmethod
    def _previous_for_comparison(c, current):
        group = comparison_group(current)
        if not current.get("thread_id") or not current.get("source") or group is None:
            return None
        # Walk the thread index lazily. Skip auxiliary traffic without loading
        # its full input list, even when several searches interrupt one turn.
        candidates = c.execute("""SELECT id,meta FROM packet_summaries
            WHERE thread=? AND created<? AND json_extract(meta,'$.source')=?
            ORDER BY created DESC,id DESC""", (current["thread_id"], current["created"], current["source"]))
        for summary in candidates:
            if comparison_group(json.loads(summary["meta"])) != group:
                continue
            row = c.execute("SELECT meta FROM packets WHERE id=?", (summary["id"],)).fetchone()
            if row is None:
                continue
            previous = json.loads(row["meta"])
            packet_chunks.restore_labels(c, summary["id"], previous)
            # Older records may identify an automated request only by its input.
            if comparison_group(previous) != group:
                continue
            if current.get("input_items") and not previous.get("input_items") and not previous.get("details_evicted"):
                continue
            return previous
        return None

    def compare(self, packet_id):
        current, _ = self.get(packet_id)
        with self.connect() as c:
            c.execute("BEGIN")
            previous = self._previous_for_comparison(c, current)
            if previous is None:
                return None
            if not (previous.get("details_evicted") or current.get("details_evicted")):
                self._restore_reasoning_sizes(c, previous)
                self._restore_reasoning_sizes(c, current)
        return {"previous_id": previous["id"], **compare_packets(previous, current)}
