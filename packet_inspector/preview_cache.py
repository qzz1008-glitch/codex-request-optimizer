"""Local comparison images, separate from the redacted packet database."""
import base64
from contextlib import closing, contextmanager
import sqlite3
import threading
import time

from .image_names import compact_image_stem
from .locking import file_lock


class PreviewCache:
    CLEANUP_INTERVAL = 60
    SCHEMA = 2

    def __init__(self, store, owner):
        self.store = store
        self.owner = owner
        self.path = store.directory / "image-previews.sqlite"
        self.next_cleanup = 0
        self.last_revision = None
        self._originals = {}
        self._originals_lock = threading.Lock()

    def _initialize(self, db):
        # auto_vacuum must be enabled before the first write transaction.
        # Other workers can be capturing their first picture at the same time.
        with file_lock(self.path.with_suffix(".lock")):
            version = db.execute("PRAGMA user_version").fetchone()[0]
            if version >= self.SCHEMA:
                return
            if not version:
                db.execute("PRAGMA auto_vacuum=FULL")
            db.execute("BEGIN IMMEDIATE")
            if not version:
                db.execute("CREATE TABLE images (id TEXT PRIMARY KEY, data BLOB NOT NULL)")
                db.execute("""CREATE TABLE pairs (id TEXT PRIMARY KEY, owner BLOB NOT NULL,
                            original TEXT NOT NULL, processed TEXT NOT NULL)""")
                db.execute("CREATE INDEX pairs_original ON pairs(original)")
                db.execute("CREATE INDEX pairs_processed ON pairs(processed)")
            # Multiple settings can produce the same WebP. Keep only an index
            # into the recorded pair, with its lifetime enforced by SQLite.
            db.execute("""CREATE TABLE encodings (key BLOB PRIMARY KEY,
                        pair TEXT NOT NULL REFERENCES pairs(id) ON DELETE CASCADE,
                        info TEXT NOT NULL)""")
            db.execute("CREATE INDEX encodings_pair ON encodings(pair)")
            db.execute(f"PRAGMA user_version={self.SCHEMA}")
            db.commit()

    @contextmanager
    def _write(self):
        with closing(sqlite3.connect(self.path, timeout=0.1)) as db, db:
            db.execute("PRAGMA foreign_keys=ON")
            if db.execute("PRAGMA user_version").fetchone()[0] < self.SCHEMA:
                self._initialize(db)
            db.execute("BEGIN IMMEDIATE")
            yield db

    @staticmethod
    def _remove(db, pairs):
        keys = set()
        for pair in pairs:
            row = db.execute("SELECT original,processed FROM pairs WHERE id=?", (pair,)).fetchone()
            if row:
                keys.update(row)
        db.executemany("DELETE FROM pairs WHERE id=?", ((key,) for key in pairs))
        db.executemany("""DELETE FROM images WHERE id=? AND NOT EXISTS
                          (SELECT 1 FROM pairs WHERE original=? OR processed=?)""",
                       ((key, key, key) for key in keys))

    def save(self, pairs, encodings=()):
        if not pairs:
            return
        with self._write() as db:
            for pair, (original, processed, before, after) in pairs.items():
                if db.execute("SELECT 1 FROM pairs WHERE id=?", (pair,)).fetchone():
                    continue
                for key, uri in ((original, before), (processed, after)):
                    if not db.execute("SELECT 1 FROM images WHERE id=?", (key,)).fetchone():
                        data = base64.b64decode(uri.partition(",")[2])
                        db.execute("INSERT INTO images VALUES (?,?)", (key, data))
                db.execute("INSERT INTO pairs VALUES (?,?,?,?)", (pair, self.owner, original, processed))
                self.last_revision = None
            db.executemany("""INSERT INTO encodings VALUES (?,?,?)
                            ON CONFLICT(key) DO UPDATE SET pair=excluded.pair,info=excluded.info
                            WHERE pair!=excluded.pair OR info!=excluded.info""",
                           (row for row in encodings if row[1] in pairs))

    def encoding(self, key):
        if self.path.is_file():
            with closing(sqlite3.connect(self.path, timeout=0.1)) as db:
                return db.execute("""SELECT p.id,e.info,i.data FROM encodings e
                                    JOIN pairs p ON p.id=e.pair JOIN images i ON i.id=p.processed
                                    WHERE e.key=? AND p.owner=?""", (key, self.owner)).fetchone()

    def retained(self, keys):
        if not keys or not self.path.is_file():
            return set()
        # Only check the bounded hot set, including after another worker's sweep.
        with closing(sqlite3.connect(self.path, timeout=0.1)) as db:
            if db.execute("PRAGMA user_version").fetchone()[0] < self.SCHEMA:
                return set()
            # Some SQLite builds allow fewer parameters than a full hot set.
            batch_size = db.getlimit(sqlite3.SQLITE_LIMIT_VARIABLE_NUMBER) - 1  # reserve owner
            keys = tuple(keys)
            retained = set()
            for start in range(0, len(keys), batch_size):
                batch = keys[start:start + batch_size]
                params = ",".join("?" for _ in batch)
                retained.update(row[0] for row in db.execute(
                    f"""SELECT e.key FROM encodings e JOIN pairs p ON e.pair=p.id
                        WHERE e.key IN ({params}) AND p.owner=?""", (*batch, self.owner)))
            return retained

    def original_sources(self, stems):
        """Match older path references to originals retained by this installation."""
        if not stems or not self.path.is_file():
            return {}
        with self._originals_lock, closing(sqlite3.connect(self.path, timeout=0.1)) as db:
            ids = dict.fromkeys(row[0] for row in db.execute(
                "SELECT original FROM pairs WHERE owner=? ORDER BY rowid DESC", (self.owner,)))
            # Index only the content name and byte count. Never hold the blobs or
            # repeatedly hash the same original when browsing older requests.
            self._originals = {key: value for key, value in self._originals.items() if key in ids}
            found = {}
            for key in ids:
                if key not in self._originals:
                    row = db.execute("SELECT data FROM images WHERE id=?", (key,)).fetchone()
                    if not row:
                        continue
                    self._originals[key] = compact_image_stem(row[0]), len(row[0])
                stem, size = self._originals[key]
                if stem in stems:
                    found[stem] = key, size
                    if len(found) == len(stems):
                        break
            return found

    def read(self, pair, side):
        field = {"before": "original", "after": "processed"}[side]
        if self.path.is_file():
            with closing(sqlite3.connect(self.path, timeout=0.1)) as db:
                row = db.execute(f"""SELECT i.data FROM pairs p JOIN images i ON i.id=p.{field}
                                    WHERE p.id=? AND p.owner=?""", (pair, self.owner)).fetchone()
                if row:
                    return row[0]
        raise KeyError("image_not_recorded")

    def maintenance(self):
        """Return True when the in-memory cache should reconcile with disk."""
        now = time.monotonic()
        if now < self.next_cleanup:
            return False
        self.next_cleanup = now + self.CLEANUP_INTERVAL
        if not self.path.is_file():
            return True
        # A capture commits its packet before saving a pair. Scan summaries
        # outside the preview write lock and recheck the revision under it.
        revision_sql = "SELECT revision FROM packet_index_state WHERE singleton=1"
        with self.store.connect() as packets:
            packets.execute("BEGIN")
            revision = packets.execute(revision_sql).fetchone()[0]
            if self.last_revision == revision:
                return True
            with closing(sqlite3.connect(self.path, timeout=0.1)) as db:
                unused = {row[0] for row in db.execute("SELECT id FROM pairs")}
            if not unused:
                return True
            for row in packets.execute("""
                    SELECT json_extract(i.value, '$.comparison_id')
                    FROM packet_summaries s, json_each(s.meta,'$.image_upload_images') i
                    WHERE i.type='object'"""):
                unused.discard(row[0])
                if not unused:
                    self.last_revision = revision
                    return True
        with self._write() as db, self.store.connect() as packets:
            if packets.execute(revision_sql).fetchone()[0] != revision:
                return False
            self._remove(db, unused)
        self.last_revision = revision
        return True
