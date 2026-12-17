"""Exercise the legacy storage transaction only in temporary profiles."""
from contextlib import closing
import json
import os
from pathlib import Path
import sqlite3
import tempfile
import unittest
from unittest.mock import patch

from packet_inspector.locking import file_lock
from packet_inspector.router import atomic_json
from packet_inspector.startup_diagnostics import StartupTrace
from packet_inspector.storage_migration import migrate_legacy_storage


class StorageMigrationTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.settings = self.root / "settings.json"
        self.settings.write_text('{"image_save_dir":"","max_packets":1234}', encoding="utf8")
        self.original = self.settings.read_bytes()
        self.journal = self.root / "storage-migration.json"
        self.db = self.root / "packets.sqlite"
        self.target = self.root / "cache" / self.db.name
        with closing(sqlite3.connect(self.db)) as db, db:
            db.execute("CREATE TABLE records AS SELECT 1 AS value")

    def assert_preserved(self):
        self.assertEqual(self.settings.read_bytes(), self.original)
        self.assertTrue(self.db.exists())
        self.assertFalse(self.target.exists())
        self.assertFalse(self.journal.exists())

    def test_standby_upgrade_draining_and_running_entry_defer_migration(self):
        worker = "b" * 32
        router = self.root / "router-state.json"
        atomic_json(router, {"active": "a" * 32, "draining": []})
        migrate_legacy_storage(self.root, worker)
        self.assert_preserved()
        atomic_json(router, {"active": worker, "draining": [{"id": "a" * 32}]})
        migrate_legacy_storage(self.root, worker)
        self.assert_preserved()
        atomic_json(router, {"active": worker, "draining": []})
        with file_lock(self.root / "upgrade.lock"):
            migrate_legacy_storage(self.root, worker)
        self.assert_preserved()
        for path in (self.root / "runtime.json", self.root / "router-workers" / (worker + ".runtime.json")):
            atomic_json(path, {"pid": os.getpid()})
            migrate_legacy_storage(self.root, worker)
            self.assert_preserved()
            path.unlink()
        migrate_legacy_storage(self.root, worker)
        self.assertTrue(self.target.is_file())

    def test_explicit_paths_remain_authoritative(self):
        custom = {key: str(self.root / key) for key in ("cache_dir", "log_dir", "image_save_dir")}
        atomic_json(self.settings, custom)
        migrate_legacy_storage(self.root, "")
        self.assertEqual(json.loads(self.settings.read_text(encoding="utf8")), custom)
        self.assertFalse(self.target.exists())
        atomic_json(self.settings, {"log_dir": custom["log_dir"]})
        migrate_legacy_storage(self.root, "")
        updated = json.loads(self.settings.read_text(encoding="utf8"))
        self.assertEqual(updated["log_dir"], custom["log_dir"])
        self.assertEqual(updated["cache_dir"], str(self.target.parent))
        self.assertTrue(self.target.is_file())
        self.assertNotIn("storage_dir", updated)

    def test_existing_destination_or_sidecar_is_never_replaced(self):
        self.target.parent.mkdir()
        for path in (self.target, self.target.with_suffix(".sqlite-wal"), self.target.with_suffix(".sqlite-journal")):
            path.write_bytes(b"independent")
            migrate_legacy_storage(self.root, "")
            self.assertEqual(path.read_bytes(), b"independent")
            self.assertEqual(self.settings.read_bytes(), self.original)
            self.assertTrue(self.db.is_file())
            path.unlink()

    def test_destination_created_mid_move_is_preserved_and_earlier_moves_undo(self):
        source = self.root / "remote-connections.json"
        target = self.target.parent / source.name
        source.write_text("original", encoding="utf8")
        trace = StartupTrace(self.root, "worker")

        def create_conflict(path, value):
            atomic_json(path, value)
            if path == self.journal:
                target.write_text("independent", encoding="utf8")

        with patch("packet_inspector.storage_migration.atomic_json", side_effect=create_conflict):
            migrate_legacy_storage(self.root, "", startup=trace)
        self.assert_preserved()
        self.assertEqual(source.read_text(encoding="utf8"), "original")
        self.assertEqual(target.read_text(encoding="utf8"), "independent")
        self.assertEqual(trace.record["storage_migration"]["state"], "deferred")

    def test_busy_database_defers_then_retries(self):
        with closing(sqlite3.connect(self.db)) as db:
            db.execute("PRAGMA journal_mode=WAL")
            db.execute("INSERT INTO records VALUES (2)")
            migrate_legacy_storage(self.root, "")
            self.assert_preserved()
            db.commit()
        migrate_legacy_storage(self.root, "")
        self.assertTrue(self.target.is_file())
        with closing(sqlite3.connect(self.target)) as db:
            self.assertEqual(db.execute("SELECT sum(value) FROM records").fetchone(), (3,))

    def test_committed_wal_is_recovered_before_rename(self):
        # Recreate the database and WAL left behind by a process exit.
        with closing(sqlite3.connect(self.db)) as db:
            db.execute("PRAGMA journal_mode=WAL")
            db.execute("INSERT INTO records VALUES (2)")
            db.commit()
            wal = self.db.with_suffix(".sqlite-wal")
            main_bytes, wal_bytes = self.db.read_bytes(), wal.read_bytes()
        self.db.write_bytes(main_bytes)
        wal.write_bytes(wal_bytes)
        migrate_legacy_storage(self.root, "")
        self.assertTrue(self.target.is_file())
        self.assertFalse(wal.exists())
        with closing(sqlite3.connect(self.target)) as db:
            self.assertEqual(db.execute("SELECT sum(value) FROM records").fetchone(), (3,))

    def test_settings_write_failure_restores_all_files(self):
        logs = self.root / "network-diagnostics.sqlite"
        with closing(sqlite3.connect(logs)) as db:
            db.execute("CREATE TABLE history (id)")

        def fail_commit(path, value):
            if path == self.settings:
                self.assertTrue(self.target.exists())
                self.assertTrue((self.root / "logs" / logs.name).exists())
                raise PermissionError("settings locked")
            atomic_json(path, value)

        with patch("packet_inspector.storage_migration.atomic_json", side_effect=fail_commit):
            migrate_legacy_storage(self.root, "")
        self.assert_preserved()
        self.assertTrue(logs.exists())
        self.assertFalse((self.root / "logs" / logs.name).exists())
        migrate_legacy_storage(self.root, "")
        self.assertTrue(self.target.is_file())

    def test_interrupted_move_rolls_back_before_retry_and_committed_move_stays_put(self):
        self.target.parent.mkdir()
        self.db.rename(self.target)
        atomic_json(self.journal, [self.db.name])
        with patch("packet_inspector.storage_migration._prepare", side_effect=PermissionError):
            migrate_legacy_storage(self.root, "")
        self.assert_preserved()
        migrate_legacy_storage(self.root, "")
        committed = self.settings.read_bytes()
        atomic_json(self.journal, [self.db.name])
        migrate_legacy_storage(self.root, "")
        self.assertFalse(self.journal.exists())
        self.assertTrue(self.target.exists())
        self.assertFalse(self.db.exists())
        self.assertEqual(self.settings.read_bytes(), committed)
