"""The desktop streams only the requested record's image, through its own connection."""
from contextlib import closing
from http.client import HTTPConnection
from http.server import ThreadingHTTPServer
from io import BytesIO
import json
from pathlib import Path
import base64
import shutil
import subprocess
import tempfile
import threading
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch
from urllib.parse import urlencode

from PIL import Image

from packet_inspector.desktop_ui import DesktopUI
from packet_inspector.image_preview import ImageComparisons
from packet_inspector.image_routing import DirectImages
from packet_inspector.image_webp import compress
from packet_inspector.linux_images import LinuxImageTarget
from packet_inspector.server import Handler
from packet_inspector.storage import Store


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
        backend.image_preview_slots = threading.BoundedSemaphore(2)
        backend.image_comparisons = ImageComparisons()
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
        pairs = self.backend.image_comparisons
        _, unrecorded = direct.rewrite(raw, {})
        self.assertFalse(pairs.pairs)
        self.assertNotIn("comparison_id", unrecorded["image_upload_images"][0])
        output, meta = direct.rewrite(raw, {}, comparisons=pairs)
        packet = self.store.add(meta)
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
                self.assertEqual(self.request_image(other, query)[0], 404)
                self.assertEqual(self.request_image(packet, query, {"Sec-Fetch-Site":"cross-site"})[0], 403)
            for bad in ({"index":-1}, {"index":1}, {"side":"invalid"}, {"path":"unrelated"}):
                self.assertEqual(self.request_image(packet, {**query, **bad})[0], 404)
            with patch("packet_inspector.image_preview.time.monotonic", return_value=float("inf")):
                pairs.maintenance()
            self.assertEqual(pairs.size, 0)
            self.assertEqual(self.request_image(packet, query)[0], 404)
            local.assert_not_called()

    def test_pairs_reuse_cached_results_and_evict_independently_of_compression(self):
        uri = "data:image/jpeg;base64," + base64.b64encode(self.image).decode()
        raw = json.dumps({"input":[{"type":"input_image", "image_url":uri}]}).encode()
        direct, pairs = DirectImages(), self.backend.image_comparisons
        output, meta = direct.rewrite(raw, {}, comparisons=pairs)
        size = pairs.size
        _, repeat = direct.rewrite(raw, {}, comparisons=pairs)
        self.assertEqual(pairs.size, size)
        self.assertEqual(len(pairs.pairs), 1)
        self.assertTrue(pairs.read(repeat, 0, "before") == self.image)
        pairs.MAX_ENTRIES = 1
        # Evict with a genuinely different pair, not a different target that
        # can yield identical output on a tiny image.
        pairs.remember(uri, uri)
        with self.assertRaises(KeyError):
            pairs.read(meta, 0, "after")
        pairs.MAX_BYTES = size - 1
        pairs.maintenance()
        self.assertEqual(pairs.size, 0)
        cached, skipped = direct.rewrite(raw, {}, comparisons=pairs)
        self.assertTrue(output == cached)
        self.assertTrue(skipped["image_upload_images"][0]["cached"])
        self.assertIsNone(skipped["image_upload_images"][0]["comparison_id"])
        source_id = meta["image_upload_images"][0]["comparison_source"]
        self.assertRegex(source_id, r"^[0-9a-f]{32}$")
        self.assertEqual(skipped["image_upload_images"][0]["comparison_source"], source_id)
        # The resize path supplies no precomputed fingerprints.
        pairs.MAX_BYTES = 0
        self.assertEqual(pairs.remember(uri, uri), {"comparison_id": None, "comparison_source": source_id})
        self.assertEqual(pairs.size, 0)
        self.assertFalse(pairs.pairs)
        with self.assertRaises(KeyError):
            pairs.read(skipped, 0, "after")

    def test_old_packet_recovers_only_when_the_same_pair_returns(self):
        uri = "data:image/jpeg;base64," + base64.b64encode(self.image).decode()
        raw = json.dumps({"input": [{"type": "input_image", "image_url": uri}]}).encode()
        original = ImageComparisons(b"installation")
        _, meta = DirectImages().rewrite(raw, {}, comparisons=original)
        recorded = meta["image_upload_images"][0]
        packet = self.store.add(meta)
        query = {"index": 0, "side": "after"}
        # A fresh service has only the recorded metadata, no image data.
        fresh = self.backend.image_comparisons = ImageComparisons(b"installation")
        self.assertEqual(self.request_image(packet, query)[0], 404)
        different = fresh.remember(uri, uri)
        self.assertEqual(different["comparison_source"], recorded["comparison_source"])
        self.assertNotEqual(different["comparison_id"], recorded["comparison_id"])
        self.assertEqual(self.request_image(packet, query)[0], 404)
        with patch("packet_inspector.image_routing.compress", wraps=compress) as encoder:
            direct = DirectImages()
            _, other = direct.rewrite(raw, {}, comparisons=fresh)
            self.assertEqual(other["image_upload_images"][0]["comparison_id"], recorded["comparison_id"])
            with patch("packet_inspector.image_preview.time.monotonic", return_value=float("inf")):
                fresh.maintenance()
            self.assertEqual(self.request_image(packet, query)[0], 404)
            _, repeat = direct.rewrite(raw, {}, comparisons=fresh)
            self.assertTrue(repeat["image_upload_images"][0]["cached"])
            for side in ("before", "after"):
                status, data, _ = self.request_image(packet, {**query, "side": side})
                self.assertEqual(status, 200)
                self.assertTrue(data == original.read(meta, 0, side))
            self.assertEqual(encoder.call_count, 1)
        private = ImageComparisons(b"separate installation")
        _, separate = direct.rewrite(raw, {}, comparisons=private)
        for name in ("comparison_source", "comparison_id"):
            self.assertNotEqual(separate["image_upload_images"][0][name], recorded[name])
        with self.assertRaises(KeyError):
            private.read(meta, 0, "before")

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
