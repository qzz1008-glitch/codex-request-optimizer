"""The desktop streams only the requested record's image, through its own connection."""
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from http.client import HTTPConnection
from http.server import ThreadingHTTPServer
from io import BytesIO
import json
from pathlib import Path
import base64
import shutil
import sqlite3
import subprocess
import tempfile
import threading
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch
from urllib.parse import urlencode

from PIL import Image

from packet_inspector.desktop_ui import DesktopUI
from packet_inspector.image_cache import ImageCache
from packet_inspector.image_names import compact_image_name
from packet_inspector.image_preview import ImageComparisons
from packet_inspector.image_routing import DirectImages
from packet_inspector.image_webp import compress
from packet_inspector.linux_images import LinuxImageTarget
from packet_inspector.server import Handler
from packet_inspector.storage import Store
from tests.storage_fixtures import evict_oldest, legacy_summary


class ImageComparisonBrowserTests(unittest.TestCase):
    @unittest.skipUnless(shutil.which("node"), "Node.js is needed for browser checks")
    def test_aligned_rows_synced_zoom_and_legacy_previews(self):
        result = subprocess.run([shutil.which("node"), "tests/image_comparison.cjs"],
            cwd=Path(__file__).resolve().parents[1], capture_output=True, text=True, encoding="utf8", timeout=55)
        self.assertEqual(result.returncode, 0, result.stderr)
        summary = json.loads(result.stdout)
        if "skipped" in summary:
            self.skipTest(summary["skipped"])
        self.assertEqual(summary["comparison"], "passed")


class ImagePreviewTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        with Image.new("RGB", (4, 3)) as image:
            output = BytesIO()
            image.save(output, "JPEG")
            self.image = output.getvalue()
        backend = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        backend.port = backend.public_port = backend.server_port
        backend.settings = {"relay_token": "test"}
        backend.store = self.store = Store(self.root)
        backend.retry_journal = None
        backend.image_preview_slots = threading.BoundedSemaphore(2)
        backend.image_comparisons = ImageComparisons(b"installation", self.store)
        backend.remote_relays = SimpleNamespace(image_target=Mock(return_value=None))
        self.backend = backend
        backend_thread = threading.Thread(target=backend.serve_forever, args=(.02,), daemon=True)
        backend_thread.start()
        self.addCleanup(backend.server_close)
        self.addCleanup(backend_thread.join, 2)
        self.addCleanup(backend.shutdown)
        self.ui = DesktopUI(backend.port).start()
        self.addCleanup(self.ui.close)

    def request_preview(self, packet, path, headers=None):
        return self.request_image(packet, {"path": path}, headers)

    def test_old_paths_recover_webp_source_ids_without_changing_history(self):
        cache = self.backend.image_cache = ImageCache(self.root)
        batch = self.backend.image_comparisons.capture()
        images = [self.image + bytes([n]) for n in (3, 1, 2)]
        files = {compact_image_name(data, "jpg"):data for data in images}
        cache.retain(files)
        # Original file sizes match, so matching by length or order would be ambiguous.
        refs = [batch.remember(self.uri(data), self.uri(b"webp")) for data in images]
        paths = [str(cache.directory / name) for name in files]
        packet = self.store.add({"image_history_count":3, "image_paths": paths})
        with closing(HTTPConnection("127.0.0.1", self.ui.port, timeout=4)) as connection:
            connection.request("GET", f"/api/packets/{packet}")
            response = connection.getresponse()
            self.assertEqual(response.status, 200)
            sources = json.load(response)["image_path_sources"]
        self.assertEqual([r["comparison_source"] for r in sources], [r["comparison_source"] for r in refs])
        self.assertTrue(all(r["original_format"] == "JPEG" and r["original_bytes"] == len(images[0]) for r in sources))
        meta, _ = self.store.get(packet)
        self.assertNotIn("image_path_sources", meta)
        with patch("packet_inspector.image_preview.read_local_image", side_effect=AssertionError):
            self.assertEqual(self.backend.image_comparisons.path_sources(meta, cache), sources)
            self.assertIsNone(self.backend.image_comparisons.path_sources({**meta,"image_history_images":[{}]}, cache))

    def test_reference_lookup_matches_retained_content_only_and_never_connects_to_remote(self):
        cache = self.backend.image_cache = ImageCache(self.root)
        pairs = self.backend.image_comparisons
        _, ref = self.record(self.image, b"processed")
        name = compact_image_name(self.image, "jpg")
        other = compact_image_name(self.image + b"x", "jpg")
        paths = ["/home/test/images/"+other, "/home/test/images/"+name]
        meta = {"ssh_connection_key":"test", "image_paths":paths, "image_history_count":2}
        with patch("packet_inspector.image_preview.read_local_image", side_effect=AssertionError):
            sources = pairs.path_sources(meta, cache)
            self.assertIsNone(sources[0])
            self.assertEqual(sources[1]["comparison_source"], ref["image_upload_images"][0]["comparison_source"])
            self.assertIsNone(ImageComparisons(b"other", self.store).path_sources(meta, cache))
        self.backend.remote_relays.image_target.assert_not_called()
        cache.directory.mkdir(exist_ok=True)
        (cache.directory / other).write_bytes(self.image)
        self.assertIsNone(pairs.path_sources({"image_paths":[str(cache.directory / other)],"image_history_count":1},cache))

    def request_image(self, packet, query, headers=None):
        with closing(HTTPConnection("127.0.0.1", self.ui.port, timeout=4)) as connection:
            connection.request("GET", f"/api/packets/{packet}/image-preview?" + urlencode(query),
                               headers=headers or {})
            response = connection.getresponse()
            return response.status, response.read(), response.headers

    def test_comparison_serves_only_the_recorded_pair_and_never_rereads_a_path(self):
        uri = "data:application/octet-stream;base64," + base64.b64encode(self.image).decode()
        raw = json.dumps({"input":[{"type":"input_image", "image_url":uri}]}).encode()
        direct = DirectImages()
        pairs = self.backend.image_comparisons.capture()
        _, unrecorded = direct.rewrite(raw, {})
        self.assertFalse(pairs.pairs)
        self.assertNotIn("comparison_id", unrecorded["image_upload_images"][0])
        output, meta = direct.rewrite(raw, {}, comparisons=pairs)
        packet = self.store.add(meta)
        pairs.persist(meta["image_upload_images"])
        other = self.store.add({})
        part = meta["image_upload_images"][0]
        self.assertTrue(part["cached"] and part["lossless"])
        self.assertEqual(part["original_format"], "JPEG")
        self.assertNotIn("base64", json.dumps(self.store.get(packet)))
        result = base64.b64decode(json.loads(output)["input"][0]["image_url"].split(",")[1])
        with patch("packet_inspector.server.read_local_image") as local:
            for side, expected, kind in (("before", self.image, "image/jpeg"), ("after", result, "image/webp")):
                query = {"index":0, "side":side}
                code, data, headers = self.request_image(packet, query)
                self.assertEqual(code, 200)
                self.assertTrue(data == expected)
                self.assertEqual(headers["Content-Type"], kind)
                self.assertEqual(headers["Cache-Control"], "no-store")
                self.assertEqual(headers["Cross-Origin-Resource-Policy"], "same-origin")
                self.assertEqual(self.request_image(packet, {**query, "thumbnail": 1})[1], expected)
                self.assertEqual(self.request_image(other, query)[0], 404)
                self.assertEqual(self.request_image(packet, query, {"Sec-Fetch-Site":"cross-site"})[0], 403)
            for bad in ({"index":-1}, {"index":1}, {"side":"invalid"}, {"path":"unrelated"}):
                self.assertEqual(self.request_image(packet, {**query, **bad})[0], 404)
            legacy_summary(self.store, packet)
            self.backend.store = Store(self.root)
            fresh = self.backend.image_comparisons = ImageComparisons(b"installation", self.backend.store)
            with patch("packet_inspector.preview_cache.time.monotonic", return_value=10**10):
                fresh.maintenance()
            self.assertTrue(self.backend.store.get(packet)[0]["details_evicted"])
            for side, expected in (("before", self.image), ("after", result)):
                status, data, _ = self.request_image(packet, {"index": 0, "side": side})
                self.assertEqual(status, 200)
                self.assertTrue(data == expected)
            local.assert_not_called()

    def cache_counts(self):
        with closing(sqlite3.connect(self.backend.image_comparisons.disk.path)) as db:
            return db.execute("""SELECT (SELECT count(*) FROM pairs),
                               count(*),coalesce(sum(length(data)),0) FROM images""").fetchone()

    @staticmethod
    def uri(content):
        return "data:image/jpeg;base64," + base64.b64encode(content).decode()

    def record(self, before, after):
        batch = self.backend.image_comparisons.capture()
        meta = {"image_upload_images": [batch.remember(self.uri(before), self.uri(after))]}
        packet = self.store.add(meta)
        batch.persist(meta["image_upload_images"])
        return packet, meta

    def record_webp(self, direct, *, thread="thread", limit=50000, level=3):
        batch = direct.comparisons.capture()
        raw = json.dumps({"input": [{"type": "input_image", "image_url": self.uri(self.image)}]}).encode()
        output, meta = direct.rewrite(raw, {}, limit, level=level, comparisons=batch)
        packet = self.store.add({**meta, "thread_id": thread})
        batch.persist(meta["image_upload_images"])
        return packet, output, meta["image_upload_images"][0]

    def test_webp_follows_last_request_across_threads_restart_and_detail_pruning(self):
        pairs = self.backend.image_comparisons
        direct = DirectImages(pairs)
        direct.MAX_BYTES = 1
        with patch("packet_inspector.image_routing.compress", wraps=compress) as encoder:
            first, output, original = self.record_webp(direct, thread="other")
            self.assertFalse(direct.cache)
            second, again, from_disk = self.record_webp(direct)
            self.assertTrue(output == again)
            self.assertEqual(from_disk, {**original, "cached": True})
            self.assertEqual(self.cache_counts()[:2], (1, 2))
            self.store.add({"thread_id": "thread"})
            evict_oldest(self.store)
            legacy_summary(self.store, second)
            with self.assertRaises(KeyError):
                self.store.get(first)
            self.assertTrue(self.store.get(second)[0]["details_evicted"])
            fresh = ImageComparisons(b"installation", Store(self.root))
            fresh.disk.CLEANUP_INTERVAL = 0
            direct = DirectImages(fresh)
            direct.maintenance()
            third, replay, after_restart = self.record_webp(direct)
            evict_oldest(self.store)  # Drop the previous reference to the same image.
            self.assertTrue(replay == output)
            self.assertEqual(after_restart, from_disk)
            direct.maintenance()
            self.assertTrue(direct.cache)
            with patch("packet_inspector.preview_cache.time.monotonic", return_value=10**10):
                direct.maintenance()
            self.assertTrue(direct.cache)
            self.assertEqual(encoder.call_count, 1)
            # A plain-text request in the very same thread must not pin the image.
            self.store.update(third, image_upload_images=[])
            with patch("packet_inspector.preview_cache.time.monotonic", return_value=10**10 + 60):
                direct.maintenance()
            self.assertEqual(self.cache_counts(), (0, 0, 0))
            with closing(sqlite3.connect(pairs.disk.path)) as db:
                self.assertEqual(db.execute("SELECT count(*) FROM encodings").fetchone()[0], 0)
            self.assertFalse(direct.cache)
            self.assertEqual(direct.size, 0)
            _, _, new = self.record_webp(direct)
            self.assertFalse(new.get("cached"))
            self.assertEqual(encoder.call_count, 2)

    def test_full_hot_set_keeps_recent_entries_and_checks_all_batches_on_cleanup(self):
        pairs = self.backend.image_comparisons
        direct = DirectImages(pairs)
        keys = [(i.to_bytes(4, "big"), 50000, 3) for i in range(1024)]
        # One shared placeholder exercises size accounting without allocating 128 MiB.
        with patch.object(direct, "_compress", return_value=(" " * (128 * 1024), {}, None)):
            for key in keys:
                direct._encode("", key, None)
            self.assertEqual(len(direct.cache), 1024)
            self.assertEqual(direct.size, 128 * 1024 * 1024)
            self.assertTrue(direct._encode("", keys[0], None)[1])
        self.record_webp(direct)
        self.assertEqual(len(direct.cache), 1024)
        self.assertIn(keys[0], direct.cache)
        self.assertNotIn(keys[1], direct.cache)

        connect = sqlite3.connect

        def limited(*args, **kwargs):
            db = connect(*args, **kwargs)
            db.setlimit(sqlite3.SQLITE_LIMIT_VARIABLE_NUMBER, 999)
            return db

        # The only recorded result is at the end, beyond the first query.
        with patch("packet_inspector.preview_cache.sqlite3.connect", side_effect=limited):
            direct.maintenance()
        self.assertEqual(len(direct.cache), 1)
        with patch.object(pairs.disk, "encoding", side_effect=AssertionError("expected memory hit")):
            _, _, hit = self.record_webp(direct)
        self.assertTrue(hit["cached"])

    def test_unrecorded_webp_expires_on_next_sweep_without_creating_files(self):
        pairs = self.backend.image_comparisons
        raw = json.dumps({"input": [{"type": "input_image", "image_url": self.uri(self.image)}]}).encode()
        direct = DirectImages(pairs)
        batch = pairs.capture()
        direct.rewrite(raw, {}, comparisons=batch)
        batch.persist([])
        self.assertFalse(batch.encodings)
        self.assertTrue(direct.cache)
        direct.maintenance()
        self.assertFalse(direct.cache)
        self.assertFalse(pairs.disk.path.exists())

    def test_webp_lookup_requires_same_settings_and_installation(self):
        pairs = self.backend.image_comparisons
        with patch("packet_inspector.image_routing.compress", wraps=compress) as encoder:
            for limit, level in ((50000, 3), (None, 3), (100000, 3), (50000, 4)):
                _, _, first = self.record_webp(DirectImages(pairs), limit=limit, level=level)
                self.assertFalse(first.get("cached"))
                _, _, repeat = self.record_webp(DirectImages(pairs), limit=limit, level=level)
                self.assertEqual(repeat, {**first, "cached": True})
            self.assertEqual(encoder.call_count, 4)
            private = ImageComparisons(b"other", self.store)
            _, _, separate = self.record_webp(DirectImages(private))
            self.assertFalse(separate.get("cached"))
            self.assertEqual(encoder.call_count, 5)

    def test_wrong_bytes_in_preview_cache_cannot_replace_forwarded_webp(self):
        pairs = self.backend.image_comparisons
        _, expected, _ = self.record_webp(DirectImages(pairs))
        read = pairs.disk.encoding

        def corrupted(key):
            pair, info, data = read(key)
            return pair, info, bytes(len(data))

        with patch.object(pairs.disk, "encoding", side_effect=corrupted):
            _, output, part = self.record_webp(DirectImages(pairs))
        self.assertFalse(part.get("cached"))
        self.assertTrue(output == expected)

    def test_preview_upgrade_keeps_old_pairs_and_learns_webp_settings_on_first_use(self):
        pairs = self.backend.image_comparisons
        _, meta = self.record(b"source", b"output")
        with closing(sqlite3.connect(pairs.disk.path)) as db:
            db.execute("DROP TABLE encodings")
            db.execute("PRAGMA user_version=1")
        _, _, part = self.record_webp(DirectImages(pairs))
        self.assertFalse(part.get("cached"))
        self.assertTrue(pairs.read(meta, 0, "after") == b"output")
        with patch.object(pairs.disk, "encoding", side_effect=sqlite3.OperationalError):
            _, _, fallback = self.record_webp(DirectImages(pairs))
            self.assertFalse(fallback.get("cached"))
        _, _, hit = self.record_webp(DirectImages(pairs))
        self.assertTrue(hit["cached"])

    def test_deduplicates_both_sides_and_prunes_only_after_last_reference(self):
        pairs = self.backend.image_comparisons
        pairs.disk.CLEANUP_INTERVAL = 0
        first, _ = self.record(b"source", b"output")
        with closing(sqlite3.connect(pairs.disk.path)) as db:
            version = db.execute("PRAGMA data_version").fetchone()[0]
            with patch("packet_inspector.preview_cache.base64.b64decode", side_effect=AssertionError):
                second, same = self.record(b"source", b"output")
            self.assertEqual(db.execute("PRAGMA data_version").fetchone()[0], version)
        third, variant = self.record(b"source", b"other")
        self.assertEqual(self.cache_counts(), (2, 3, 17))
        evict_oldest(self.store)
        pairs.maintenance()
        with self.assertRaises(KeyError):
            self.store.get(first)
        self.assertEqual(self.cache_counts(), (2, 3, 17))
        self.assertTrue(pairs.read(same, 0, "after") == b"output")
        self.store.update(second, image_upload_images=[])
        pairs.maintenance()
        self.assertEqual(self.cache_counts(), (1, 2, 11))
        self.assertTrue(pairs.read(variant, 0, "before") == b"source")
        self.assertTrue(pairs.read(variant, 0, "after") == b"other")
        self.store.add({})
        evict_oldest(self.store)
        evict_oldest(self.store)
        pairs.maintenance()
        with self.assertRaises(KeyError):
            self.store.get(third)
        self.assertEqual(self.cache_counts(), (0, 0, 0))

    def test_no_independent_eviction_and_shared_content_can_move_between_sides(self):
        pairs = self.backend.image_comparisons
        batch = pairs.capture()
        source = self.uri(b"source")
        parts = [batch.remember(source, self.uri(str(n).encode())) for n in range(300)]
        parts.append(batch.remember(self.uri(b"0"), source))
        meta = {"image_upload_images": parts}
        self.store.add(meta)
        batch.persist(parts)
        pairs.maintenance()
        self.assertEqual(self.cache_counts()[:2], (301, 301))
        self.assertTrue(pairs.read(meta, 0, "before") == b"source")
        self.assertTrue(pairs.read(meta, 0, "after") == b"0")
        self.assertTrue(pairs.read(meta, 300, "after") == b"source")

    def test_cleanup_rechecks_references_added_by_another_worker_during_scan(self):
        pairs = self.backend.image_comparisons
        pairs.disk.CLEANUP_INTERVAL = 0
        packet, meta = self.record(b"source", b"result")
        self.store.update(packet, image_upload_images=[])
        other = Store(self.root)
        write = pairs.disk._write

        def concurrent_write():
            other.add(meta)
            return write()

        with patch.object(pairs.disk, "_write", side_effect=concurrent_write):
            pairs.maintenance()
        pairs.maintenance()
        self.assertTrue(pairs.read(meta, 0, "after") == b"result")

    def test_old_packet_recovers_only_when_the_same_pair_returns(self):
        uri = self.uri(self.image)
        raw = json.dumps({"input": [{"type": "input_image", "image_url": uri}]}).encode()
        fresh, direct = self.backend.image_comparisons, DirectImages()
        with patch("packet_inspector.image_routing.compress", wraps=compress) as encoder:
            # A packet from the memory-only implementation has IDs, no disk entry.
            output, meta = direct.rewrite(raw, {}, comparisons=fresh.capture())
            recorded = meta["image_upload_images"][0]
            packet = self.store.add(meta)
            query = {"index": 0, "side": "after"}
            self.assertEqual(self.request_image(packet, query)[0], 404)
            self.assertFalse(fresh.disk.path.exists())
            _, other = self.record(self.image, self.image)
            different = other["image_upload_images"][0]
            self.assertEqual(different["comparison_source"], recorded["comparison_source"])
            self.assertNotEqual(different["comparison_id"], recorded["comparison_id"])
            self.assertEqual(self.request_image(packet, query)[0], 404)
            batch = fresh.capture()
            cached, repeat = direct.rewrite(raw, {}, comparisons=batch)
            self.store.add(repeat)
            batch.persist(repeat["image_upload_images"])
            self.assertTrue(output == cached)
            self.assertTrue(repeat["image_upload_images"][0]["cached"])
            self.assertEqual(repeat["image_upload_images"][0]["comparison_id"], recorded["comparison_id"])
            expected = base64.b64decode(json.loads(output)["input"][0]["image_url"].split(",")[1])
            for side, value in (("before", self.image), ("after", expected)):
                status, data, _ = self.request_image(packet, {**query, "side": side})
                self.assertEqual(status, 200)
                self.assertTrue(data == value)
            self.assertEqual(encoder.call_count, 1)
        private = ImageComparisons(b"separate installation", self.store)
        _, separate = direct.rewrite(raw, {}, comparisons=private.capture())
        for name in ("comparison_source", "comparison_id"):
            self.assertNotEqual(separate["image_upload_images"][0][name], recorded[name])
        with self.assertRaises(KeyError):
            private.read(meta, 0, "before")

    def test_only_final_inline_images_are_persisted_across_parallel_requests(self):
        pairs = self.backend.image_comparisons
        a, b = pairs.capture(), pairs.capture()
        uri = self.uri(self.image)
        hidden = a.remember(self.uri(b"moved-to-path"), uri)
        part = a.remember(uri, uri)
        other = b.remember(uri, uri)
        a.persist([part, part])
        self.assertFalse(a.pairs)
        self.assertEqual(self.cache_counts(), (1, 1, len(self.image)))
        pairs.maintenance()
        self.assertEqual(self.cache_counts(), (0, 0, 0))
        self.store.add({"image_upload_images": [other]})
        b.persist([other])
        self.assertEqual(self.cache_counts(), (1, 1, len(self.image)))
        with self.assertRaises(KeyError):
            pairs.read({"image_upload_images": [hidden]}, 0, "before")

    def test_simultaneous_first_captures_share_one_cache(self):
        start = threading.Barrier(4)

        def save(n):
            worker = ImageComparisons(b"installation", self.store)
            batch = worker.capture()
            output = str(n).encode()
            part = batch.remember(self.uri(b"source"), self.uri(output))
            meta = {"image_upload_images": [part]}
            self.store.add(meta)
            start.wait(timeout=5)
            batch.persist([part])
            self.assertTrue(worker.read(meta, 0, "after") == output)

        with ThreadPoolExecutor(max_workers=4) as pool:
            list(pool.map(save, range(4)))
        self.assertEqual(self.cache_counts(), (4, 5, 10))

    def test_packet_details_never_look_up_legacy_files(self):
        packet = self.store.add({"image_isolation_applied": True, "image_paths": [str(self.root / "old.png")]})
        with closing(HTTPConnection("127.0.0.1", self.ui.port, timeout=4)) as connection:
            connection.request("GET", f"/api/packets/{packet}")
            response = connection.getresponse()
            self.assertEqual(response.status, 200)
            self.assertNotIn("image_path_bytes", json.load(response))

    def test_streams_recorded_local_image_and_rejects_unrelated_and_cross_site_reads(self):
        source = self.root / "clipboard.jpg"
        path = self.root / "图 & 73k3.jpg"
        path.write_bytes(self.image)
        old = self.store.add({"image_paths": [str(source)], "image_path_rewrites": {str(source): str(path)}})
        self.assertEqual(self.request_preview(old, str(source))[0], 404)
        self.assertEqual(self.request_preview(old, str(path))[0], 404)
        packet = self.store.add({"request_kind": "image_analysis", "image_paths": [str(path)]})
        status, body, headers = self.request_preview(packet, str(path), {"Sec-Fetch-Site": "same-origin"})
        self.assertEqual(status, 200)
        self.assertTrue(body == self.image)
        self.assertEqual(headers["Content-Type"], "image/jpeg")
        self.assertEqual(headers["Cache-Control"], "no-store")
        self.assertEqual(headers["Cross-Origin-Resource-Policy"], "same-origin")
        self.assertEqual(self.request_preview(packet, str(source))[0], 404)
        self.assertEqual(self.request_preview(packet, str(path), {"Sec-Fetch-Site": "cross-site"})[0], 403)

    def test_hover_reduces_only_large_still_previews_and_preserves_originals(self):
        path = self.root / "screenshot.png"
        packet = self.store.add({"image_paths": [str(path)]})
        query = {"path": str(path), "thumbnail": 1}
        for rotation, size in ((1, (480, 320)), (6, (240, 360))):
            with self.subTest(rotation=rotation):
                with Image.new("RGBA", (1200, 800), (55, 80, 88, 127)) as image:
                    exif = image.getexif()
                    exif[274] = rotation
                    image.save(path, "PNG", compress_level=0, exif=exif)
                original = path.read_bytes()
                code, data, headers = self.request_image(packet, query)
                self.assertEqual(code, 200)
                self.assertEqual(headers["Content-Type"], "image/png")
                self.assertEqual(headers["Cache-Control"], "no-store")
                self.assertLess(len(data), len(original))
                with Image.open(BytesIO(data)) as preview:
                    self.assertEqual(preview.size, size)
                    self.assertEqual(preview.getpixel((0, 0))[3], 127)
                self.assertTrue(self.request_preview(packet, str(path))[1] == original)
        self.assertEqual(self.request_image(packet, query, {"Sec-Fetch-Site": "cross-site"})[0], 403)
        self.assertEqual(self.request_image(self.store.add({}), query)[0], 404)

    def test_remote_preview_uses_only_the_recorded_ssh_account(self):
        path = "/home/test/.cache/codex-request-optimizer/images/73k3.jpg"
        files_before = set(self.root.iterdir())
        key, connections = "ssh_connection_key", self.backend.remote_relays
        send = Mock(return_value={"data": base64.b64encode(self.image).decode("ascii")})
        connections.image_target.return_value = LinuxImageTarget("", send)
        packet = self.store.add({key: "connected-account", "request_kind": "image_analysis", "image_paths": [path]})
        self.assertEqual(self.request_preview(packet, "/tmp/unrelated.jpg")[0], 404)
        connections.image_target.assert_not_called()
        with patch("packet_inspector.server.read_local_image") as local:
            status, data, _ = self.request_preview(packet, path)
            self.assertEqual(status, 200)
            self.assertTrue(data == self.image)
            local.assert_not_called()
        connections.image_target.assert_called_once_with("connected-account", preview=True)
        send.assert_called_once_with("image_preview", path=path)
        connections.image_target.return_value = None
        self.assertEqual(self.request_preview(packet, path)[0], 400)
        connections.image_target.reset_mock()
        legacy = self.store.add({"wsl_connection_key": "legacy", "image_isolation_applied": True, "image_paths": [path]})
        with patch("packet_inspector.server.read_local_image") as local:
            self.assertEqual(self.request_preview(legacy, path)[0], 400)
            local.assert_not_called()
        connections.image_target.assert_not_called()
        self.assertEqual(set(self.root.iterdir()), files_before)

    def test_legacy_analysis_source_is_read_from_record_and_non_image_is_rejected(self):
        source = self.root / "source.jpg"
        temp = self.root / "tool-upload.jpg"
        packet = self.store.add({"request_kind": "image_analysis", "image_paths": [str(temp)]}, {"body": {"metadata": {
            "codex_inspector_request_kind": "image_analysis", "codex_inspector_image_source_path": str(source)
        }}})
        source.write_bytes(self.image)
        self.assertEqual(self.request_preview(packet, str(source))[0], 200)
        source.write_bytes(b"<html>not an image</html>")
        self.assertEqual(self.request_preview(packet, str(source))[0], 400)
