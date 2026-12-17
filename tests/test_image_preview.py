"""The desktop streams only the requested record's image, through its own connection."""
from contextlib import closing
from http.client import HTTPConnection
from http.server import ThreadingHTTPServer
from io import BytesIO
import json
from pathlib import Path
import base64
import tempfile
import threading
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch
from urllib.parse import urlencode

from PIL import Image

from packet_inspector.desktop_ui import DesktopUI
from packet_inspector.image_isolation import ImageIsolation
from packet_inspector.linux_images import LinuxImageTarget
from packet_inspector.server import Handler
from packet_inspector.storage import Store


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
        with closing(HTTPConnection("127.0.0.1", self.ui.port, timeout=4)) as connection:
            connection.request("GET", f"/api/packets/{packet}/image-preview?" + urlencode({"path": path}),
                               headers=headers or {})
            response = connection.getresponse()
            return response.status, response.read(), response.headers

    def test_detail_preserves_recorded_sizes_and_only_backfills_local_cache_files(self):
        cache = self.backend.image_isolation = ImageIsolation(self.root)
        cache.directory.mkdir(exist_ok=True)
        source = cache.directory / "su92.png"
        source.write_text("fixture")
        outside = self.root / source.name
        outside.write_text("unrelated")
        paths = [str(source), str(outside), str(cache.directory / "gone.png")]

        def detail(**metadata):
            packet = self.store.add({"image_isolation_applied": True, "image_paths": paths, **metadata})
            with closing(HTTPConnection("127.0.0.1", self.ui.port, timeout=4)) as connection:
                connection.request("GET", f"/api/packets/{packet}")
                response = connection.getresponse()
                self.assertEqual(response.status, 200)
                return json.load(response)

        self.assertEqual(detail()["image_path_bytes"], [7, None, None])
        for key in ("ssh_connection_key", "wsl_connection_key"):
            self.assertNotIn("image_path_bytes", detail(**{key: "remote"}))
        source.unlink()
        self.assertEqual(detail(image_path_bytes=[123, None, None])["image_path_bytes"], [123, None, None])
        self.assertEqual(detail()["image_path_bytes"], [None, None, None])

    def test_streams_recorded_local_image_and_rejects_unrelated_and_cross_site_reads(self):
        source = self.root / "clipboard.jpg"
        path = self.root / "图 & 73k3.jpg"
        path.write_bytes(self.image)
        packet = self.store.add({"image_isolation_applied": True, "image_paths": [str(source)],
                                 "image_path_rewrites": {str(source): str(path)}})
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
        packet = self.store.add({key: "connected-account", "image_isolation_applied": True, "image_paths": [path]})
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
