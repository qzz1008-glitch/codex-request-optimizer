"""Image cache retention uses only synthetic files and no model calls."""
from contextlib import closing
import os
from pathlib import Path
import sqlite3
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

from packet_inspector.analyzer import encode
from packet_inspector.image_cache import ATTACHMENT_TTL, CLEANUP_INTERVAL, ImageCache
from packet_inspector.locking import file_lock


class ImageCacheTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name).resolve()
        self.cache = ImageCache(self.root / "data")
        self.busy = threading.Event()

    def owned(self, number=1, *, old=False, payload=b"synthetic cache"):
        directory = self.cache.previous_directory if old else self.cache.directory
        directory.mkdir(parents=True, exist_ok=True)
        path = directory / ("i-" + f"{number:030x}" + ".png")
        path.write_bytes(payload)
        return path

    @staticmethod
    def age(path, seconds=ATTACHMENT_TTL + 1):
        stamp = time.time() - seconds
        os.utime(path, (stamp, stamp))

    def test_empty_maintenance_does_not_create_cache_files(self):
        self.assertEqual(self.cache.maintenance(self.busy)["state"], "absent")
        self.assertFalse((self.root / "data").exists())

    def test_new_and_old_directories_expire_together_without_new_requests(self):
        expired = [self.owned(1), self.owned(2, old=True)]
        recent = [self.owned(3), self.owned(4, old=True)]
        for path in expired:
            self.age(path)
        result = self.cache.maintenance(self.busy)
        self.assertEqual(result["expired"], 2)
        self.assertEqual(result["reclaimed_bytes"], sum(len(b"synthetic cache") for _ in expired))
        self.assertTrue(all(not path.exists() for path in expired))
        self.assertTrue(all(path.exists() for path in recent))

    def test_periodic_cleanup_does_not_scan_on_every_maintenance_tick(self):
        self.owned()
        with patch("packet_inspector.image_cache.time.monotonic", return_value=1000):
            self.cache.maintenance(self.busy)
        stale = self.owned(2)
        self.age(stale)
        with patch("packet_inspector.image_cache.time.monotonic", return_value=1001):
            self.cache.maintenance(self.busy)
        self.assertTrue(stale.exists())
        with patch("packet_inspector.image_cache.time.monotonic", return_value=1000 + CLEANUP_INTERVAL):
            self.cache.maintenance(self.busy)
        self.assertFalse(stale.exists())

    def test_busy_requests_defer_even_forced_cleanup(self):
        path = self.owned(old=True)
        self.age(path)
        self.busy.set()
        self.cache.maintenance(self.busy, force=True)
        self.assertTrue(path.exists())
        self.assertEqual(self.cache.next_cleanup, 0)
        self.busy.clear()
        self.cache.maintenance(self.busy)
        self.assertFalse(path.exists())

    def test_arriving_request_interrupts_cleanup_between_files(self):
        paths = [self.owned(1), self.owned(2)]
        for path in paths:
            self.age(path)
        unlink = Path.unlink
        def remove(path, *args, **kwargs):
            unlink(path, *args, **kwargs)
            self.busy.set()
        with patch.object(Path, "unlink", remove):
            result = self.cache.maintenance(self.busy)
        self.assertEqual(result["state"], "deferred")
        self.assertEqual(sum(path.exists() for path in paths), 1)
        self.busy.clear()
        self.cache.maintenance(self.busy, force=True)
        self.assertTrue(all(not path.exists() for path in paths))

    def test_storage_lock_contention_defers_instead_of_waiting(self):
        path = self.owned()
        self.age(path)
        with file_lock(self.cache.lock_path):
            self.cache.maintenance(self.busy)
        self.assertTrue(path.exists())
        self.cache.maintenance(self.busy, force=True)
        self.assertFalse(path.exists())

    def test_only_owned_files_are_removed_and_staging_uses_one_hour(self):
        self.owned()
        stale = self.cache.directory / ("a" * 32 + ".new")
        fresh = self.cache.directory / ("b" * 32 + ".new")
        foreign = self.cache.directory / "keep-my-photo.png"
        unregistered = [self.cache.directory / name for name in ("i-001.png", "q001.png")]
        nested = self.cache.directory / "nested" / ("c" * 32 + ".png")
        nested.parent.mkdir()
        for path in (stale, fresh, foreign, *unregistered, nested):
            path.write_bytes(b"synthetic")
        for path in (stale, foreign, *unregistered, nested):
            self.age(path, 4000 if path == stale else ATTACHMENT_TTL + 1)
        self.cache.maintenance(self.busy)
        self.assertFalse(stale.exists())
        self.assertTrue(all(path.exists() for path in (fresh, foreign, *unregistered, nested)))

    def test_cleanup_reads_existing_short_name_registry_without_allocating_names(self):
        self.cache.directory.mkdir(parents=True)
        registry = self.cache.directory / ".image-names.sqlite"
        names = ["q112.png", "i-103.png"]
        with closing(sqlite3.connect(registry)) as db, db:
            db.execute("CREATE TABLE image_names (name TEXT)")
            db.executemany("INSERT INTO image_names VALUES (?)", [(name,) for name in names])
        for name in names:
            path = self.cache.directory / name
            path.write_bytes(b"synthetic")
            self.age(path)
        modified = registry.stat().st_mtime_ns
        self.assertEqual(self.cache.maintenance(self.busy)["expired"], len(names))
        self.assertEqual(registry.stat().st_mtime_ns, modified)
        self.assertTrue(all(not (self.cache.directory / name).exists() for name in names))

    def test_expired_clipboard_index_is_not_rebuilt(self):
        self.owned()
        index = self.cache.directory / ".clipboard-paths.json"
        index.write_text("{}", encoding="utf8")
        self.cache.maintenance(self.busy)
        self.assertTrue(index.is_file())
        self.age(index)
        self.cache.maintenance(self.busy, force=True)
        self.assertFalse(index.exists())
        self.cache.maintenance(self.busy, force=True)
        self.assertFalse(index.exists())

    def test_referenced_legacy_path_is_left_untouched_and_expires(self):
        from packet_inspector.image_routing import DirectImages
        path = self.owned(old=True)
        self.age(path)
        original_time = path.stat().st_mtime_ns
        body = {"input":[{"role":"user", "content":f'<image path="{path}">'}]}
        self.assertIsNone(DirectImages().rewrite(encode(body), {}))
        self.assertEqual(path.stat().st_mtime_ns, original_time)
        self.cache.maintenance(self.busy)
        self.assertFalse(path.exists())

    def test_unlink_failure_is_reported_without_removing_files(self):
        path = self.owned(old=True)
        self.age(path)
        unlink = Path.unlink
        def remove(target, *args, **kwargs):
            if target == path:
                raise PermissionError("synthetic locked file")
            return unlink(target, *args, **kwargs)
        with patch.object(Path, "unlink", remove):
            result = self.cache.maintenance(self.busy)
        self.assertEqual(result["errors"], 1)
        self.assertTrue(path.exists())


if __name__ == "__main__":
    unittest.main()
