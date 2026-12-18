import base64
import hashlib
from io import BytesIO
import json
import os
from pathlib import Path
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

from PIL import Image

from packet_inspector.compact_images import CompactImages, ImageWindows
from packet_inspector.image_cache import ATTACHMENT_TTL, ImageCache
from packet_inspector.image_names import compact_image_name
from packet_inspector.image_routing import DirectImages
from packet_inspector.linux_image_control import linux_image_control
from packet_inspector.linux_images import LinuxImageTarget
from packet_inspector.storage import Store
from tests import test_overflow_compaction as overflow
from tests.test_overflow_compaction import checkpoint_item, make_body


def photo(n):
    buf = BytesIO()
    with Image.new("RGB", (8, 8), (n, 30, 100)) as image:
        image.save(buf, "PNG")
    uri = "data:image/png;base64," + base64.b64encode(buf.getvalue()).decode()
    return {"type": "input_image", "image_url": uri, "detail": "high"}


def turn(n):
    return {"role": "user", "content": [{"type": "input_text", "text": f"图{n}"}, photo(n)]}


def original(item):
    return base64.b64decode(item["content"][1]["image_url"].split(",")[1])


class CompactImageTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        root = Path(temp.name)
        self.store = Store(root)
        self.windows = ImageWindows(self.store)
        self.cache = ImageCache(root)
        self.direct = DirectImages()
        self.target = self.cache
        # Isolate the cumulative budget from encoder changes. All original images are real PNGs.
        encoder = patch("packet_inspector.image_routing.compress", return_value=(bytes(40000), (8, 8), 1))
        encoder.start()
        self.addCleanup(encoder.stop)

    def run_turn(self, items, *, budget=1_000_000, session="s", origin="local", path="/responses",
                 measure=len, **kwargs):
        plan = CompactImages(self.windows, "test", origin, path, budget, lambda: self.target)
        raw, meta = self.direct.rewrite(make_body(items, **kwargs), {"session_id": session},
                                        history=plan, measure=measure)
        return json.loads(raw)["input"], meta, plan

    def test_twenty_images_retain_latest_twelve_and_protect_live_tail_and_text(self):
        prior = [turn(i) for i in range(20)]
        current = [turn(0), {"type": "function_call_output", "call_id": "view", "output": [photo(1)]}]
        items = prior + [checkpoint_item()] + current
        sent, meta, _ = self.run_turn(items)
        self.assertEqual(meta["image_history_count"], 8)
        self.assertEqual(meta["image_direct_count"], 14)
        self.assertEqual(meta["image_direct_bytes"], 14 * 40000)
        self.assertEqual(len(meta["image_upload_images"]), 14)
        for i, item in enumerate(prior):
            text, part = sent[i]["content"]
            self.assertEqual(text, item["content"][0])
            if i < 8:
                path = Path(meta["image_paths"][i])
                self.assertEqual(path.parent, self.cache.directory)
                self.assertIn(str(path), part["text"])
                self.assertEqual(path.read_bytes(), original(item))
            else:
                self.assertEqual(part["type"], "input_image")
                self.assertEqual(part["detail"], "high")
        self.assertEqual(sent[21]["content"][1]["type"], "input_image")
        self.assertEqual(sent[22]["output"][0]["type"], "input_image")
        # Later turns and process restarts must not shrink the same prefix again.
        self.windows = ImageWindows(self.store)
        next_items = items + [turn(i) for i in range(21, 30)]
        following, again, _ = self.run_turn(next_items, measure=lambda _: self.fail("duplicate window"))
        self.assertEqual(again["image_paths"], meta["image_paths"])
        self.assertTrue(following[:len(items)] == sent)
        _, next_meta, _ = self.run_turn(next_items + [checkpoint_item("next")])
        self.assertEqual(next_meta["image_direct_count"], 12)
        with self.store.connect() as db:
            stored = db.execute("SELECT state FROM compact_image_windows").fetchone()[0]
        self.assertNotIn("image_url", stored)
        self.assertNotIn(str(self.cache.directory), stored)

    def test_budget_and_wire_headroom_are_independent(self):
        for limit, count in ((1_000_000, 12), (500_000, 6), (100_000, 1)):
            _, meta, _ = self.run_turn([turn(i) for i in range(13)] + [checkpoint_item()],
                                       budget=limit, session=str(limit))
            self.assertEqual(meta["image_direct_count"], count)
        items = [turn(i) for i in range(4)] + [checkpoint_item()]
        def measure(body):
            return 760_000 + body.count(b'"input_image"') * 40_000
        _, meta, _ = self.run_turn(items, measure=measure)
        self.assertEqual(meta["image_history_count"], 2)
        self.assertEqual(meta["image_direct_bytes"], 80_000)

    def test_markerless_history_requires_success_and_matches_session(self):
        items = [turn(i) for i in range(3)]
        for success in (False, True):
            _, _, native = self.run_turn(items, budget=100000, path="/responses/compact")
            self.assertTrue(native.observe())
            native.finish(success)
            _, meta, _ = self.run_turn(items, budget=100000, session="other")
            self.assertNotIn("image_paths", meta)
            _, meta, _ = self.run_turn(items, budget=100000, origin="remote")
            self.assertNotIn("image_paths", meta)
            _, meta, _ = self.run_turn(items + [turn(4)], budget=100000, measure=lambda _: 20000)
            self.assertEqual(meta.get("image_history_count", 0), 2 if success else 0)
            self.assertEqual(meta["image_direct_count"], 2 if success else 4)

    def test_normal_turn_compact_prewarm_and_stateful_input_have_no_new_paths(self):
        images = [turn(i) for i in range(20)]
        items = images + [checkpoint_item()]
        for data, options in ((images, {}), (items, {"previous_response_id": "r"}),
                              (items, {"client_metadata": {"request_kind": "prewarm"}}),
                              (items + [{"type": "compaction_trigger"}], {})):
            _, meta, _ = self.run_turn(data, **options)
            self.assertEqual(meta["image_direct_count"], 20)
        self.assertFalse(self.cache.directory.exists())

    def test_failed_or_unavailable_remote_never_exposes_local_paths(self):
        items = [turn(1), turn(2), checkpoint_item()]
        self.target = None
        _, meta, _ = self.run_turn(items, budget=100000, origin="ssh")
        self.assertTrue(meta["image_history_unavailable"])
        calls = []
        def send(action, **params):
            calls.append(action)
            self.assertEqual(params["directory"], "/home/test/images")
            self.assertEqual(len(params["files"]), 1)
            return {"retained": [] if len(calls) == 1 else list(params["files"])}
        self.target = LinuxImageTarget("/home/test/images", send)
        for expected in (0, 1, 1):
            sent, meta, _ = self.run_turn(items, budget=100000, origin="ssh")
            self.assertEqual(meta.get("image_history_count", 0), expected)
            if expected:
                self.assertIn("/home/test/images/", sent[0]["content"][1]["text"])
            else:
                self.assertEqual(sent[0]["content"][1]["type"], "input_image")
        self.assertEqual(calls, ["image_retain", "image_retain"])
        self.assertFalse(self.cache.directory.exists())

    def test_remote_command_checks_digest_preserves_original_and_rejects_bad_path(self):
        directory = self.cache.directory
        data = original(turn(1))
        name = compact_image_name(data, "png")
        payload = base64.b64encode(data).decode()
        args = {"action": "tunnel_image_retain", "directory": str(directory), "files": {name: payload}}
        self.assertEqual(linux_image_control(directory.parent, args), {"retained": [name]})
        self.assertEqual((directory / name).read_bytes(), data)
        for bad in ("../escape.png", "i-" + "a" * 30 + ".png"):
            with self.assertRaises(ValueError):
                linux_image_control(directory.parent, {**args, "files": {bad: payload}})

    def test_active_files_refresh_then_expire_and_recreate_on_demand(self):
        items = [turn(1), turn(2), checkpoint_item()]
        _, meta, _ = self.run_turn(items, budget=100000)
        path = Path(meta["image_paths"][0])
        expired = time.time() - ATTACHMENT_TTL - 1
        os.utime(path, (expired, expired))
        self.run_turn(items, budget=100000)
        self.cache.maintenance(threading.Event(), force=True)
        self.assertTrue(path.is_file())
        os.utime(path, (expired, expired))
        self.cache.maintenance(threading.Event(), force=True)
        self.assertFalse(path.exists())
        self.run_turn(items, budget=100000)
        self.assertEqual(path.read_bytes(), original(items[0]))


class CompactImageRelayTests(unittest.TestCase):
    post = overflow.OverflowRelayTests.post
    cleanup = overflow.OverflowRelayTests.cleanup

    def setUp(self):
        overflow.OverflowRelayTests.setUp(self)
        self.server.settings.update(auto_detect_providers=True, budget_bytes=100_000)
        self.images = [turn(i) for i in range(10)]
        # Simulate 10 distinct 7 kB encoder outputs with realistic zstd entropy.
        def compress(item, target, **kwargs):
            return hashlib.shake_256(item.image.tobytes()).digest(7000), (8, 8), 1
        encoder = patch("packet_inspector.image_routing.compress", side_effect=compress)
        encoder.start()
        self.addCleanup(encoder.stop)

    def count_paths(self):
        sent = self.up.requests[-1][2]["input"]
        return sum(item["content"][1]["type"] == "input_text" for item in sent[:10])

    def test_native_success_without_capture_and_switch_off(self):
        self.server.settings["capture_enabled"] = False
        native = json.loads(overflow.native_body(self.images))
        self.assertEqual(self.post(native["input"], client_metadata=native["client_metadata"])[0], 200)
        self.assertEqual(self.count_paths(), 0)
        self.assertEqual(self.post(self.images + [turn(11)])[0], 200)
        self.assertEqual(self.count_paths(), 3)
        self.assertEqual(self.up.requests[-1][2]["input"][-1]["content"][1]["type"], "input_image")
        self.server.settings["packet_size_protection_enabled"] = False
        self.assertEqual(self.post(self.images + [checkpoint_item()])[0], 200)
        self.assertEqual(self.count_paths(), 0)

    def test_relay_checkpoint_reused_with_paths_and_live_tail_untouched(self):
        items = self.images + [overflow.message(i, 9000) for i in range(16)] + [turn(11)]
        self.assertEqual(self.post(items)[0], 200)
        self.assertTrue(self.up.requests[0][1])
        self.assertGreaterEqual(self.count_paths(), 3)
        self.assertLessEqual(self.up.requests[-1][0], 100_000)
        self.assertEqual(self.up.requests[-1][2]["input"][-1]["content"][1]["type"], "input_image")
        sent = self.up.requests[-1][2]["input"]
        count = len(self.up.requests)
        self.assertEqual(self.post(items + [overflow.message("next", 35)])[0], 200)
        self.assertEqual(len(self.up.requests), count + 1)
        self.assertTrue(sent == self.up.requests[-1][2]["input"][:-1])
        self.assertTrue(all(size <= 100_000 for size, _, _ in self.up.requests))
