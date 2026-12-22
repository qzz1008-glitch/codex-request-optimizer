"""Local comparison images, separate from the redacted packet database."""
import base64
from contextlib import closing, contextmanager
import sqlite3
import time

from .locking import file_lock


class PreviewCache:
    CLEANUP_INTERVAL = 60

    def __init__(self, store, owner):
        self.store = store
        self.owner = owner
        self.path = store.directory / "image-previews.sqlite"
        self.next_cleanup = 0
        self.last_revision = None

    def _initialize(self, db):
        # auto_vacuum must be enabled before the first write transaction.
        # Other workers can be capturing their first picture at the same time.
        with file_lock(self.path.with_suffix(".lock")):
            if db.execute("PRAGMA user_version").fetchone()[0]:
                return
            db.execute("PRAGMA auto_vacuum=FULL")
            db.execute("BEGIN IMMEDIATE")
            db.execute("CREATE TABLE images (id TEXT PRIMARY KEY, data BLOB NOT NULL)")
            db.execute("""CREATE TABLE pairs (id TEXT PRIMARY KEY, owner BLOB NOT NULL,
                        original TEXT NOT NULL, processed TEXT NOT NULL)""")
            db.execute("CREATE INDEX pairs_original ON pairs(original)")
            db.execute("CREATE INDEX pairs_processed ON pairs(processed)")
            db.execute("PRAGMA user_version=1")
            db.commit()

    @contextmanager
    def _write(self):
        with closing(sqlite3.connect(self.path, timeout=0.1)) as db, db:
            if not db.execute("PRAGMA user_version").fetchone()[0]:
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

    def save(self, pairs):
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
        now = time.monotonic()
        if now < self.next_cleanup:
            return
        self.next_cleanup = now + self.CLEANUP_INTERVAL
        if not self.path.is_file():
            return
        # A capture commits its packet before saving a pair. Scan summaries
        # outside the preview write lock and recheck the revision under it.
        revision_sql = "SELECT revision FROM packet_index_state WHERE singleton=1"
        with self.store.connect() as packets:
            packets.execute("BEGIN")
            revision = packets.execute(revision_sql).fetchone()[0]
            if self.last_revision == revision:
                return
            with closing(sqlite3.connect(self.path, timeout=0.1)) as db:
                unused = {row[0] for row in db.execute("SELECT id FROM pairs")}
            if not unused:
                return
            for row in packets.execute("""
                    SELECT json_extract(i.value, '$.comparison_id')
                    FROM packet_summaries s, json_each(s.meta,'$.image_upload_images') i
                    WHERE i.type='object'"""):
                unused.discard(row[0])
                if not unused:
                    self.last_revision = revision
                    return
        with self._write() as db, self.store.connect() as packets:
            if packets.execute(revision_sql).fetchone()[0] != revision:
                return
            self._remove(db, unused)
        self.last_revision = revision
