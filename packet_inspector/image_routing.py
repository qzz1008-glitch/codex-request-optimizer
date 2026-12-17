"""Per-attachment routing. Only digests and occurrence counts survive a request."""
from collections import Counter
from contextlib import closing
import hashlib
import json
import sqlite3
import threading
import time

from .analyzer import classify_request, thread_identity
from .compression_policy import is_main_request
from .request_context import request_session_context


DEFAULT_DIRECT_BYTES = 100_000
ROUTE_TTL = 7 * 86400
MAX_SESSIONS = 256


class ImageRouting:
    """One original request, potentially encoded several times before sending."""

    _condition = threading.Condition()
    _responses = Counter()

    def __init__(self, directory, upstream, origin, path, limit, budget):
        self.db = directory / "image-routing.sqlite"
        self.scope = (upstream, origin)
        self.path = path
        self.limit = limit
        self.retained_limit = budget * 3 // 10
        self.key = None
        self.observing = False
        self.native = self.main = self.started = False
        self.forced = {}
        self.pending = None
        self.counts = Counter()
        self.direct = []

    def begin(self, request, headers):
        self.direct.clear()
        self.counts.clear()
        if self.started:
            return
        self.started = True
        meta = classify_request(request, headers, self.path)
        self.native = meta["is_compaction"]
        self.main = is_main_request({**meta, **request_session_context(request, headers)})
        thread = thread_identity(headers, request)
        if not thread or not (self.native or self.main):
            return
        # The two native compact endpoints and the generation endpoint share a history.
        self.key = hashlib.sha256(json.dumps([*self.scope, thread]).encode()).hexdigest()
        if self.main:
            # The client may start a new turn as soon as it reads the last
            # compact response byte, before the relay finalizes its summary.
            with self._condition:
                self._condition.wait_for(lambda: (self.db, self.key) not in self._responses, timeout=2)
        if not self.db.exists():
            return
        try:
            with closing(sqlite3.connect(self.db, timeout=0.25)) as db:
                row = db.execute("SELECT state FROM routes WHERE session=? AND updated>?",
                                 (self.key, time.time() - ROUTE_TTL)).fetchone()
            if row:
                state = json.loads(row[0])
                paths, pending = state["paths"], state["pending"]
                if all(isinstance(counts, dict) and all(type(n) is int and n >= 0 for n in counts.values())
                       for counts in (paths, pending) if counts is not None):
                    self.forced, self.pending = paths or {}, pending
        except (sqlite3.Error, ValueError, KeyError, TypeError):
            # A cache outage must not stop unrelated text requests.
            return

    @staticmethod
    def _schema(db):
        db.execute("CREATE TABLE IF NOT EXISTS routes(session TEXT PRIMARY KEY, state TEXT, updated REAL)")

    def _save(self):
        if not self.key:
            return
        try:
            self._write()
        except sqlite3.Error:
            # Routing is still correct for this request. Never fail a completed response.
            return

    def _write(self):
        now = time.time()
        with closing(sqlite3.connect(self.db, timeout=2)) as db, db:
            self._schema(db)
            db.execute("DELETE FROM routes WHERE updated<=?", (now - ROUTE_TTL,))
            if self.forced or self.pending is not None:
                state = json.dumps({"paths": self.forced, "pending": self.pending}, separators=(",", ":"))
                db.execute("INSERT OR REPLACE INTO routes VALUES(?,?,?)", (self.key, state, now))
                db.execute("DELETE FROM routes WHERE session IN "
                           "(SELECT session FROM routes ORDER BY updated DESC LIMIT -1 OFFSET ?)", (MAX_SESSIONS,))
            else:
                db.execute("DELETE FROM routes WHERE session=?", (self.key,))

    def allow(self, payload, item_index):
        """Only user attachments are eligible, never tool outputs."""
        if len(payload) > self.limit:
            return False
        key = hashlib.sha256(payload).hexdigest()
        self.counts[key] += 1
        occurrence = self.counts[key]
        if occurrence <= self.forced.get(key, 0):
            return False
        self.direct.append((key, occurrence, len(payload), item_index))
        return True

    def observe_response(self):
        if self.native and self.key and (self.counts or self.forced or self.pending is not None):
            with self._condition:
                self._responses[self.db, self.key] += 1
                self.observing = True
        return self.observing

    def finish_response(self, success):
        # Wait for the actual rebuilt input. A successful compact does not
        # imply that all its input images survived, or that all new ones are old.
        if not self.observing:
            return
        try:
            if success:
                self.pending = dict(self.counts)
                self._save()
        finally:
            with self._condition:
                self.observing = False
                self._responses[self.db, self.key] -= 1
                if not self._responses[self.db, self.key]:
                    del self._responses[self.db, self.key]
                    self._condition.notify_all()

    def _oldest(self, limit, previous=None, retained=None):
        eligible = [row for row in self.direct
                    if (previous is None or row[1] <= previous.get(row[0], 0))
                    and (retained is None or row[3] in retained)]
        remaining = sum(row[2] for row in eligible)
        changed = set()
        for key, occurrence, size, index in eligible:
            if remaining <= limit:
                break
            self.forced[key] = occurrence
            changed.add(index)
            remaining -= size
        return changed

    def apply(self, rewrite):
        result = rewrite()
        if not self.main or self.pending is None:
            return result
        self.forced = {key: min(count, self.counts[key]) for key, count in self.forced.items()
                       if self.counts[key]}
        if self._oldest(self.retained_limit, self.pending):
            result = rewrite()
        self.pending = None
        self._save()
        return result

    def reduce(self, rewrite, *, items=None, candidate=None, all_images=False):
        # rebuild_prefix keeps the original protected user messages. Update
        # those same objects so the cached prefix fingerprint matches later turns.
        retained = None
        if candidate is not None:
            kept = {id(item) for item in candidate}
            retained = {i for i, item in enumerate(items) if id(item) in kept}
        changed = self._oldest(0 if all_images else self.retained_limit, retained=retained)
        if not changed:
            return None
        result = rewrite()
        if items is not None:
            revised = json.loads(result[0])["input"]
            for index in changed:
                items[index]["content"] = revised[index]["content"]
        # An oversized native compact may still fail. Its staged path choices
        # belong to this attempt only, until the response confirms success.
        if not self.native:
            self._save()
        return result

    def fields(self):
        return {"image_direct_count": len(self.direct), "image_direct_bytes": sum(r[2] for r in self.direct)}
