"""Storage grouping must preserve history and never relocate a live database."""
import json
from contextlib import closing
import os
from pathlib import Path
import sqlite3
import tempfile
import unittest
from unittest.mock import patch

from packet_inspector.image_names import MAX_IMAGE_PATH_BYTES, MAX_STORAGE_DIRECTORY_BYTES
from packet_inspector.server import InspectorServer
from packet_inspector.startup_diagnostics import StartupTrace, log_directory
from packet_inspector.storage import Store
from packet_inspector.storage_paths import grouped_paths, path_settings


class StoragePathTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name).resolve()
        self.data = self.root / "data"
        self.data.mkdir()

    def test_one_root_creates_only_grouped_directories(self):
        target = self.root / "new data"
        result = path_settings(self.data, {"storage_dir": str(target)})
        self.assertEqual(result["storage_dir"], str(target))
        for key, child in (("log_dir", "logs"), ("cache_dir", "cache"), ("image_save_dir", "images")):
            self.assertEqual(Path(result[key]), target / child)
            self.assertTrue((target / child).is_dir())
        self.assertEqual(grouped_paths(self.data)["storage_dir"], "")

    def test_invalid_and_conflicting_roots_are_rejected(self):
        for value in ("relative", 42, None, "bad\x00path"):
            with self.subTest(value=repr(value)), self.assertRaises(ValueError):
                path_settings(self.data, {"storage_dir": value})
        for key in ("log_dir", "cache_dir", "image_save_dir"):
            with self.subTest(key=key), self.assertRaises(ValueError):
                path_settings(self.data, {"storage_dir": "", key: ""})

    def test_grouped_directory_limit_reserves_the_full_filename_and_checks_expansion(self):
        remaining = MAX_STORAGE_DIRECTORY_BYTES - len(str(self.root).encode("utf-8")) - 1
        unicode_count, ascii_count = divmod(remaining, 3)
        target = self.root / ("图" * unicode_count + "a" * ascii_count)
        result = path_settings(self.data, {"storage_dir": str(target)})
        image = Path(result["image_save_dir"]) / "a9z8.webp"
        self.assertEqual(len(str(image).encode("utf-8")), MAX_IMAGE_PATH_BYTES)
        too_long = target.with_name(target.name + "a")
        with self.assertRaisesRegex(ValueError, "数据目录路径过长"):
            path_settings(self.data, {"storage_dir": str(too_long)})
        with patch.dict(os.environ, {"CODEX_IMAGE_TEST_DIRECTORY": str(too_long)}):
            with self.assertRaisesRegex(ValueError, "数据目录路径过长"):
                path_settings(self.data, {"storage_dir": "$CODEX_IMAGE_TEST_DIRECTORY"})
        self.assertFalse(too_long.exists())

    def test_legacy_directory_api_stays_supported(self):
        result = path_settings(self.data, {"log_dir": str(self.root / "old logs")})
        self.assertEqual(result, {"log_dir": str(self.root / "old logs"), "storage_dir": None})

    def test_startup_logs_follow_new_and_legacy_layouts(self):
        self.assertEqual(log_directory(self.data), self.data / "logs")
        settings = self.data / "settings.json"
        settings.write_text(json.dumps({"log_dir": ""}), encoding="utf8")
        self.assertEqual(log_directory(self.data), self.data)
        settings.write_text(json.dumps({"log_dir": "old logs"}), encoding="utf8")
        self.assertEqual(log_directory(self.data), self.data / "old logs")
        settings.write_text(json.dumps({"storage_dir": str(self.root / "custom"), "log_dir": "old logs"}), encoding="utf8")
        self.assertEqual(log_directory(self.data), self.root / "custom" / "logs")

    def test_previously_saved_root_remains_authoritative_above_the_new_limit(self):
        target = self.root / ("a" * MAX_STORAGE_DIRECTORY_BYTES)
        (self.data / "settings.json").write_text(json.dumps({"storage_dir": str(target),
                                                            "cache_dir": "", "log_dir": ""}), encoding="utf8")
        config = self.root / "config.toml"
        config.write_text('model_provider="test"\n[model_providers.test]\nname="Test"\n'
                          'wire_api="responses"\nbase_url="http://127.0.0.1:1"\n', encoding="utf8")
        with InspectorServer(("127.0.0.1", 0), self.data, config, "http://127.0.0.1:1") as server:
            self.assertEqual(server.cache_dir, target / "cache")
            self.assertEqual(server.log_dir, target / "logs")
            self.assertEqual(server.image_cache.directory, target / "images")
            self.assertFalse(server.status()["storage_paths_pending"])

    def test_cold_worker_preserves_requests_and_diagnostics_across_upgrade(self):
        identity = "b" * 32
        settings = self.data / "settings.json"
        settings.write_text(json.dumps({"log_dir": "", "cache_dir": "", "image_save_dir": "",
                                        "max_packets": 7890}), encoding="utf8")
        router = self.data / "router-state.json"
        router.write_text(json.dumps({"active": identity, "draining": []}), encoding="utf8")
        store = Store(self.data)
        packet = store.add({"thread_id": "previous"}, {"body": {"value": "history"}})
        original = store.path.stat().st_ino
        diagnostics = {"retry-diagnostics.sqlite": "logs", "network-diagnostics.sqlite": "logs",
                       "overflow-context.sqlite": "cache", "image-previews.sqlite": "cache"}
        for name in diagnostics:
            with closing(sqlite3.connect(self.data / name)) as db, db:
                db.execute("CREATE TABLE history AS SELECT 123 AS value")
        (self.data / "remote-connections.json").write_text("[]", encoding="utf8")
        trace = StartupTrace(self.data, "worker", worker_id=identity)
        config = self.root / "config.toml"
        config.write_text('model="test-only"\n', encoding="utf8")
        with InspectorServer(("127.0.0.1", 0), self.data, config, worker_id=identity, startup=trace) as server:
            self.assertEqual(server.status()["storage_layout"], "grouped")
            self.assertEqual(server.store.path, self.data / "cache" / "packets.sqlite")
            self.assertEqual(server.store.path.stat().st_ino, original)
            self.assertFalse(store.path.exists())
            self.assertEqual(server.store.get(packet, content=True)[1]["body"]["value"], "history")
            self.assertFalse(server.status()["storage_paths_pending"])
            self.assertEqual(server.image_cache.directory, self.data / "images")
            self.assertNotIn("max_packets", server.settings)
            self.assertEqual(server.log_dir, self.data / "logs")
        self.assertEqual(trace.path.parent, self.data / "logs" / "startup")
        self.assertTrue(trace.path.exists())
        trace.ready()
        self.assertFalse(trace.path.exists())
        self.assertFalse((self.data / "startup").exists())
        self.assertTrue((self.data / "cache" / "remote-connections.json").exists())
        for name, folder in diagnostics.items():
            if name == "retry-diagnostics.sqlite":
                self.assertTrue((self.data / name).exists())
                self.assertFalse((self.data / folder / name).exists())
                continue
            self.assertFalse((self.data / name).exists())
            with closing(sqlite3.connect(self.data / folder / name)) as db:
                self.assertEqual(db.execute("SELECT value FROM history").fetchone(), (123,))
        self.assertEqual(json.loads(settings.read_text(encoding="utf8"))["storage_dir"], "")

    def test_upgrade_moves_default_stores_but_preserves_custom_image_directory(self):
        images = self.root / "old images"
        images.mkdir()
        marker = images / "retained.txt"
        marker.write_text("historical image location", encoding="utf8")
        (self.data / "settings.json").write_text(json.dumps({"image_save_dir": str(images)}), encoding="utf8")
        config = self.root / "config.toml"
        config.write_text('model_provider="test"\n[model_providers.test]\nname="Test"\n'
                          'wire_api="responses"\nbase_url="http://127.0.0.1:1"\n', encoding="utf8")
        with InspectorServer(("127.0.0.1", 0), self.data, config, "http://127.0.0.1:1", worker_id="a" * 32) as old:
            self.assertEqual(old.store.path.parent, self.data)
            with closing(sqlite3.connect(old.store.path)) as db, db:
                db.execute("CREATE TABLE legacy_marker (value TEXT)")
                db.execute("INSERT INTO legacy_marker VALUES ('retained')")
        with InspectorServer(("127.0.0.1", 0), self.data, config, "http://127.0.0.1:1") as upgraded:
            self.assertEqual(upgraded.store.path.parent, self.data / "cache")
            self.assertEqual(upgraded.log_dir, self.data / "logs")
            self.assertEqual(upgraded.image_cache.directory, images)
            self.assertEqual(upgraded.status()["storage_layout"], "legacy")
            self.assertFalse(upgraded.status()["storage_paths_pending"])
            with closing(sqlite3.connect(upgraded.store.path)) as db:
                self.assertEqual(db.execute("SELECT value FROM legacy_marker").fetchone()[0], "retained")
        self.assertTrue(marker.is_file())
        self.assertFalse((self.data / "packets.sqlite").exists())

    def test_fresh_standby_upgrade_prepares_without_writing_settings(self):
        config = self.root / "config.toml"
        config.write_text('model="test-only"\n', encoding="utf8")
        settings = self.data / "settings.json"
        with InspectorServer(("127.0.0.1", 0), self.data, config, "http://127.0.0.1:1",
                             worker_id="a" * 32) as server:
            self.assertFalse(settings.exists())
            server.worker_control({"action": "upgrade_prepare"})
            self.assertEqual(server.worker_state, "standby")
            self.assertTrue(server.configuration_prepared)
            self.assertEqual(server.image_cache.directory, self.data / "images")
            self.assertFalse(settings.exists())
        self.assertEqual(config.read_text(encoding="utf8"), 'model="test-only"\n')

    def test_standby_upgrade_reads_latest_legacy_settings_without_writing_them(self):
        config = self.root / "config.toml"
        config.write_text('model="test-only"\n', encoding="utf8")
        settings = self.data / "settings.json"
        settings.write_text(json.dumps({"image_analysis_mode": "native"}), encoding="utf8")
        with InspectorServer(("127.0.0.1", 0), self.data, config, "http://127.0.0.1:1",
                             worker_id="a" * 32) as server:
            updated = json.dumps({"image_analysis_mode": "disabled", "image_direct_limit_bytes": 200_000,
                                  "capacity_retry_enabled": True}).encode()
            settings.write_bytes(updated)
            server.worker_control({"action": "upgrade_prepare"})
            self.assertNotIn("image_analysis_mode", server.settings)
            self.assertEqual(server.settings["image_direct_limit_bytes"], 200_000)
            self.assertTrue(server.settings["capacity_retry_enabled"])
            self.assertEqual(server.worker_state, "standby")
            self.assertEqual(server.log_dir, self.data)
            self.assertEqual(settings.read_bytes(), updated)
        self.assertEqual(config.read_text(encoding="utf8"), 'model="test-only"\n')


if __name__ == "__main__":
    unittest.main()
