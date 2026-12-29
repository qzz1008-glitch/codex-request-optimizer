import base64
from concurrent.futures import ThreadPoolExecutor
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

from packet_inspector.analyzer import MAX_JSON_DEPTH, JsonBytes, RequestJson
from packet_inspector.compact_images import CompactImages, ImageWindows
from packet_inspector.image_cache import ATTACHMENT_TTL, ImageCache
from packet_inspector.image_names import compact_image_name
from packet_inspector.image_routing import DirectImages
from packet_inspector.image_webp import DEFAULT_WEBP_LEVEL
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
        # Use a stable WebP size for live images. All original images are real PNGs.
        encoder = patch("packet_inspector.image_routing.compress", return_value=(bytes(40000), (8, 8), 1))
        self.encoder = encoder.start()
        self.addCleanup(encoder.stop)

    def run_turn(self, items, *, budget=1_000_000, session="s", origin="local", path="/responses",
                 level=DEFAULT_WEBP_LEVEL, limit=None, headers=None, **kwargs):
        plan = CompactImages(self.windows, "test", origin, path, lambda: self.target)
        raw, meta = self.direct.rewrite(make_body(items, **kwargs), {"session_id": session, **(headers or {})},
                                        limit, level=level, history=plan)
        return json.loads(raw)["input"], meta, plan

    def test_user_and_tool_settings_survive_eviction_restart_and_budget_edits(self):
        tool = {"type": "function_call_output", "call_id": "call", "output": [photo(2)]}
        items = [turn(1), tool]
        self.run_turn(items, level=0, limit=50_000)
        items.append(turn(3))
        self.run_turn(items, level=0, limit=20_000)
        # With no in-memory WebP results, each occurrence still has its original parameters.
        self.direct, self.windows = DirectImages(), ImageWindows(self.store)
        self.encoder.reset_mock()
        items.append({**tool, "call_id": "next"})
        _, meta, _ = self.run_turn(items, budget=200_000, level=5, limit=None)
        self.assertEqual([i["webp_level"] for i in meta["image_upload_images"]], [0, 0, 0, 5])
        self.assertEqual([c.args[1] for c in self.encoder.call_args_list], [50_000, 50_000, 20_000, None])
        _, meta, _ = self.run_turn(items, level=6, limit=90_000)
        self.assertTrue(all(i.get("cached") for i in meta["image_upload_images"]))
        self.assertEqual(self.encoder.call_count, 4)

    def test_compact_retries_keep_live_tail_and_wait_for_adopted_checkpoint(self):
        items = [checkpoint_item("old"), turn(1), turn(2)]
        self.run_turn(items, level=1)
        for success in (False, True):
            _, meta, compact = self.run_turn(items[:-1], level=4, path="/responses/compact")
            self.assertEqual(meta["image_upload_images"][0]["webp_level"], 1)
            self.assertTrue(compact.observe())
            compact.finish(success)
            _, meta, _ = self.run_turn(items, level=4)
            self.assertEqual([i["webp_level"] for i in meta["image_upload_images"]], [1, 1])
        # Use the latest setting at adoption, even if it changed during compact.
        self.target = None  # Test WebP rebinding when a path cannot be retained.
        _, meta, _ = self.run_turn([*items, checkpoint_item("new")], level=6)
        self.assertEqual([i["webp_level"] for i in meta["image_upload_images"]], [6, 6])

    def test_scope_isolated_by_session_origin_and_account_and_skips_unidentified_requests(self):
        def level_for(setting, **scope):
            _, meta, _ = self.run_turn([turn(1)], level=setting, **scope)
            return meta["image_upload_images"][0]["webp_level"]

        self.assertEqual(level_for(1), 1)
        self.assertEqual(level_for(2, session="another"), 2)
        self.assertEqual(level_for(3, origin="wsl"), 3)
        self.assertEqual(level_for(4, headers={"ChatGPT-Account-ID": "elsewhere"}), 4)
        self.assertEqual(level_for(2, session=""), 2)
        self.assertEqual(level_for(5, session=""), 5)
        self.assertEqual(level_for(6, client_metadata={"request_kind": "prewarm"}), 6)
        self.assertEqual(level_for(6), 1)
        self.assertEqual(level_for(6, session="another"), 2)

    def test_concurrent_first_use_selects_one_profile_per_session(self):
        barrier = threading.Barrier(4)

        def send(level):
            barrier.wait(timeout=5)
            _, meta, _ = self.run_turn([turn(1)], session=str(level % 2), level=level)
            return meta["image_upload_images"][0]["webp_level"]

        with ThreadPoolExecutor(max_workers=4) as pool:
            levels = list(pool.map(send, range(4)))
        self.assertEqual(levels[:2], levels[2:])
        self.assertIn(levels[0], (0, 2))
        self.assertIn(levels[1], (1, 3))
        self.assertEqual(self.encoder.call_count, 2)

    def test_all_retained_images_become_paths_and_protect_live_tail_and_text(self):
        prior = [turn(i) for i in range(20)]
        current = [turn(0), {"type": "function_call_output", "call_id": "view", "output": [photo(1)]}]
        items = prior + [checkpoint_item()] + current
        sent, meta, _ = self.run_turn(items)
        self.assertEqual(meta["image_history_count"], 20)
        self.assertEqual(meta["image_direct_count"], 2)
        self.assertEqual(meta["image_direct_bytes"], 2 * 40000)
        self.assertEqual(len(meta["image_upload_images"]), 2)
        for i, item in enumerate(prior):
            text, part = sent[i]["content"]
            self.assertEqual(text, item["content"][0])
            path = Path(meta["image_paths"][i])
            self.assertEqual(path.parent, self.cache.directory)
            self.assertEqual(part, {"type": "input_text", "text": f"[历史图片 {path}]"})
            self.assertEqual(path.read_bytes(), original(item))
        self.assertEqual(self.encoder.call_count, 2)
        self.assertEqual(sent[21]["content"][1]["type"], "input_image")
        self.assertEqual(sent[22]["output"][0]["type"], "input_image")
        # Later turns and process restarts must not shrink the same prefix again.
        self.windows = ImageWindows(self.store)
        next_items = items + [turn(i) for i in range(21, 30)]
        following, again, _ = self.run_turn(next_items)
        self.assertEqual(again["image_paths"], meta["image_paths"])
        self.assertTrue(following[:len(items)] == sent)
        _, next_meta, _ = self.run_turn(next_items + [checkpoint_item("next")])
        self.assertEqual(next_meta["image_direct_count"], 0)
        with self.store.connect() as db:
            stored = db.execute("SELECT state FROM compact_image_windows").fetchone()[0]
        self.assertNotIn("image_url", stored)
        self.assertNotIn(str(self.cache.directory), stored)

    def test_tiny_image_moves_at_first_checkpoint_without_encoding(self):
        for budget in (100_000, 1_000_000, 2_000_000):
            _, meta, _ = self.run_turn([turn(1), checkpoint_item()], budget=budget)
            self.assertEqual(meta["image_history_count"], 1)
            self.assertEqual(meta["image_history_original_bytes"], len(original(turn(1))))
            self.assertEqual(meta["image_direct_bytes"], 0)
            self.assertEqual(meta["image_upload_images"], [])
        self.encoder.assert_not_called()

    def test_path_rows_use_utf8_placeholder_sizes_and_preserve_duplicate_positions(self):
        item = turn(1)
        item["content"].append(photo(1))
        sent, meta, _ = self.run_turn([item, checkpoint_item(), turn(2)])
        self.assertEqual(len(meta["image_paths"]), 1)
        rows = meta["image_history_images"]
        self.assertEqual([p["slot"] for p in rows], [0, 1])
        self.assertEqual([p["path_index"] for p in rows], [0, 0])
        for i, row in enumerate(rows):
            self.assertEqual(row["original_format"], "PNG")
            self.assertEqual((row["original_width"], row["original_height"]), (8, 8))
            self.assertEqual(row["original_bytes"], len(original(item)))
            self.assertEqual(row["bytes"], len(sent[0]["content"][i+1]["text"].encode("utf-8")))
            self.assertNotIn("comparison_id", row)
        self.assertEqual(len(meta["image_upload_images"]), 1)
        self.assertEqual(self.encoder.call_count, 1)

    def test_readback_evidence_mime_replay_retries_and_new_boundary(self):
        items = [turn(1), checkpoint_item()]
        _, meta, _ = self.run_turn(items)
        path = meta["image_paths"][0]
        result = photo(1)
        result["image_url"] = result["image_url"].replace("image/png", "application/octet-stream")
        items.extend([turn(1), {"type": "function_call", "name": "view_image", "call_id": "a",
                                "arguments": json.dumps({"path": path})},
                      {"type": "function_call_output", "call_id": "a", "output": [result]}])
        sent, meta, _ = self.run_turn(items)
        self.assertEqual(meta["image_history_readbacks"],
                         [{"file": Path(path).name, "evidence": "view_image", "call_id": "a",
                           "field": "/input/4/output/0/image_url"}])
        self.assertEqual(sent[-1]["output"][0]["type"], "input_image")
        self.assertEqual(meta["image_direct_count"], 2)
        self.windows = ImageWindows(self.store)
        _, replay, _ = self.run_turn(items + [turn(2)])
        self.assertNotIn("image_history_readbacks", replay)
        self.assertNotIn("read_from_slot", replay["image_upload_images"][0])  # identical user upload
        self.assertEqual(replay["image_upload_images"][1]["read_from_slot"], 0)
        _, other, _ = self.run_turn(items, session="elsewhere")
        self.assertIn("image_history_readbacks", other)
        items.extend([{"type": "custom_tool_call", "call_id": "b", "name": "exec", "input": "show()"},
                      {"type": "custom_tool_call_output", "call_id": "b", "output": [result]}])
        _, match, _ = self.run_turn(items)
        self.assertEqual([r["evidence"] for r in match["image_history_readbacks"]], ["tool_output"])
        _, compact, _ = self.run_turn(items + [checkpoint_item("second")])
        self.assertEqual(compact["image_direct_count"], 0)
        self.assertNotIn("image_history_readbacks", compact)
        self.assertEqual([r.get("read_from_slot") for r in compact["image_history_images"]], [None, None, 0, 0])

    def test_path_match_for_resized_image_and_no_false_positives(self):
        items = [turn(3), checkpoint_item()]
        _, meta, _ = self.run_turn(items)
        path = meta["image_paths"][0]
        call = {"type": "custom_tool_call", "call_id": "a", "name": "exec",
                "input": "image(await tools.view_image(" + json.dumps({"path": path}) + "))"}
        reply = {"type": "custom_tool_call_output", "call_id": "a", "output": [photo(5)]}
        for tail in ([turn(3)], [reply], [call], [call, {**reply, "call_id": "b"}],
                     [call, {**reply, "output": "failed"}], [call, {**reply, "output": [photo(4), photo(5)]}]):
            _, meta, _ = self.run_turn(items + tail)
            self.assertNotIn("image_history_readbacks", meta)
            self.assertFalse(any("read_from_slot" in i for i in meta["image_upload_images"]))
        _, meta, _ = self.run_turn(items + [call, reply])
        self.assertEqual(meta["image_history_readbacks"][0]["evidence"], "view_image_path")

    def test_resized_read_chain_keeps_slot_links_on_replay_and_compact(self):
        items = [turn(1), turn(2), checkpoint_item()]
        for n in (3, 4):
            _, history, _ = self.run_turn(items)
            source = history["image_paths"][-1]
            items.extend([{"type": "function_call", "name": "view_image", "call_id": str(n),
                           "arguments": json.dumps({"path": source})},
                          {"type": "function_call_output", "call_id": str(n), "output": [photo(n)]}])
            for first in (True, False):
                sent, meta, _ = self.run_turn(items)
                self.assertEqual(meta["image_upload_images"][0]["read_from_slot"], n - 2)
                self.assertEqual("image_history_readbacks" in meta, first)
                self.assertNotIn("read_from_slot", json.dumps(sent))
            items.append(checkpoint_item("compact-" + str(n)))
        _, final, _ = self.run_turn(items)
        self.assertEqual([p.get("read_from_slot") for p in final["image_history_images"]], [None, None, 1, 2])
        self.assertNotIn("image_history_readbacks", final)

    def test_animation_retains_every_frame_when_replaced_with_a_history_path(self):
        from tests.test_image_isolation import animation
        data = animation(poster=True)
        part = {"type": "input_image", "image_url": "data:image/png;base64," + base64.b64encode(data).decode()}
        old = {"type": "custom_tool_call_output", "call_id": "first", "output": [part]}
        sent, meta, _ = self.run_turn([old, checkpoint_item()])
        self.assertEqual(sent[0]["output"][0]["type"], "input_text")
        self.assertEqual(Path(meta["image_paths"][0]).read_bytes(), data)
        self.encoder.assert_not_called()

    def test_historical_tool_image_and_repeated_new_image_do_not_share_fate(self):
        old = {"type": "function_call_output", "call_id": "first", "output": [photo(1)]}
        new = {**old, "call_id": "second"}
        sent, _, _ = self.run_turn([old, turn(2), checkpoint_item(), new], budget=100000)
        self.assertEqual(sent[0]["output"][0]["type"], "input_text")
        self.assertEqual(sent[3]["output"][0]["type"], "input_image")
        # Even if the client discards the old tool result, its new copy stays inline.
        sent, _, _ = self.run_turn([checkpoint_item(), new], budget=100000)
        self.assertEqual(sent[1]["output"][0]["type"], "input_image")

    def test_same_name_with_different_content_cannot_be_overwritten_or_used(self):
        old = turn(1)
        data = original(old)
        self.cache.directory.mkdir(mode=0o700)
        path = self.cache.directory / compact_image_name(data, "png")
        path.write_bytes(bytes(len(data)))
        sent, meta, _ = self.run_turn([old, turn(2), checkpoint_item()], budget=100000)
        self.assertTrue(meta["image_history_unavailable"])
        self.assertEqual(sent[0]["content"][1]["type"], "input_image")
        self.assertEqual(path.read_bytes(), bytes(len(data)))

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
            _, meta, _ = self.run_turn(items + [turn(4)], budget=100000)
            self.assertEqual(meta.get("image_history_count", 0), 3 if success else 0)
            self.assertEqual(meta["image_direct_count"], 1 if success else 4)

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
            self.assertEqual(len(params["files"]), 2)
            return {"retained": [] if len(calls) == 1 else list(params["files"])}
        self.target = LinuxImageTarget("/home/test/images", send)
        for expected in (0, 2, 2):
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

    def test_ssh_batches_require_acknowledgement_before_substitution(self):
        calls = []

        def send(action, **params):
            calls.append(list(params["files"]))
            if len(calls) == 2:
                raise TimeoutError()
            return {"retained": calls[-1]}

        items = [turn(i) for i in range(3)] + [checkpoint_item()]
        self.target = LinuxImageTarget("/home/test/images", send)
        with patch("packet_inspector.linux_images.UPLOAD_BATCH_BYTES", 1):
            _, meta, _ = self.run_turn(items, origin="wsl-local", budget=100000)
            self.assertEqual(meta["image_direct_count"], 3)
            self.assertNotIn("image_paths", meta)
            _, retry, _ = self.run_turn(items, origin="wsl-local", budget=100000)
        self.assertEqual(retry["image_history_count"], 3)
        self.assertEqual(len(calls), 4)
        self.assertEqual(calls[1], calls[2])

    def test_v102_tool_bindings_follow_the_original_calls_after_upgrade(self):
        tool = {"type": "function_call_output", "call_id": "a", "output": [photo(8)]}
        second = {**tool, "call_id": "b"}
        _, _, plan = self.run_turn([tool, second])
        name = "output" + hashlib.sha256(photo(8)["image_url"].encode()).hexdigest()
        self.windows.save(plan.key, {"webp": {"marker": None, "pending": None, "images": {
            name + ":1": [1, 20_000], name + ":2": [2, 30_000]}}})
        _, meta, _ = self.run_turn([tool, second], level=5)
        self.assertEqual([p["webp_level"] for p in meta["image_upload_images"]], [1, 2])
        self.windows = ImageWindows(self.store)
        _, meta, _ = self.run_turn([second, {**tool, "call_id": "c"}], level=6)
        self.assertEqual([p["webp_level"] for p in meta["image_upload_images"]], [2, 6])

    def test_v102_pending_compact_does_not_capture_a_new_tool_read(self):
        tool = {"type": "function_call_output", "call_id": "a", "output": [photo(8)]}
        _, _, plan = self.run_turn([tool])
        name = "output" + hashlib.sha256(photo(8)["image_url"].encode()).hexdigest() + ":1"
        self.windows.save(plan.key, {"pending": [name]})
        sent, _, _ = self.run_turn([tool, {**tool, "call_id": "b"}])
        self.assertEqual([i["output"][0]["type"] for i in sent], ["input_text", "input_image"])
        sent, _, _ = self.run_turn([{**tool, "call_id": "b"}])
        self.assertEqual(sent[0]["output"][0]["type"], "input_image")

    def test_v102_existing_tool_result_is_not_a_new_readback(self):
        items = [turn(1), checkpoint_item()]
        _, _, plan = self.run_turn(items)
        name = "output" + hashlib.sha256(photo(1)["image_url"].encode()).hexdigest() + ":1"
        self.windows.save(plan.key, {"marker": plan.marker, "image_limit": 500_000, "paths": [],
                                     "checkpoint": False, "webp": {"marker": plan.marker,
                                     "images": {name: [1, None]}, "pending": None}})
        for cid in ("old", "new"):
            items.extend([{"type": "function_call", "name": "view_image", "call_id": cid},
                          {"type": "function_call_output", "call_id": cid, "output": [photo(1)]}])
            _, meta, _ = self.run_turn(items)
            reads = meta.get("image_history_readbacks", [])
            self.assertEqual([r["call_id"] for r in reads], [] if cid == "old" else ["new"])
            self.windows = ImageWindows(self.store)
        _, meta, _ = self.run_turn(items)
        self.assertNotIn("image_history_readbacks", meta)

    def test_v102_upgrade_replaces_old_partial_decision_at_existing_checkpoint(self):
        items = [turn(i) for i in range(3)] + [checkpoint_item(), overflow.message(15, 733000)]
        _, meta, plan = self.run_turn(items)
        self.assertEqual(meta["image_direct_count"], 0)
        self.windows.save(plan.key, {"marker": plan.marker, "image_limit": 500_000,
                                     "paths": [plan.photos[0].key], "checkpoint": False})
        _, current, _ = self.run_turn(items)
        self.assertEqual(current["image_history_count"], 3)
        self.assertEqual(current["image_direct_count"], 0)

    def test_v102_relay_checkpoint_requires_exact_prefix_and_is_upgraded_once(self):
        items = [turn(1), turn(2), overflow.message(0), turn(3)]
        old, _, plan = self.run_turn(items)
        path = self.cache.directory / compact_image_name(original(items[0]), "png")
        old[0]["content"][1] = {"type": "input_text", "text": "[历史图片 · view_image] " + str(path)}
        compactor = overflow.OverflowCompactor(self.cache.directory.parent)
        key = overflow.digest(["test", "/responses", "s", {}])
        scope = overflow.digest({"model": "test", "instructions": None, "tools": None,
                                 "replacement_format": overflow.REPLACEMENT_FORMAT})
        state = {"marker": None, "image_limit": 50000, "checkpoint": True, "paths": [plan.photos[0].key]}

        def seed():
            self.windows.save(plan.key, state)
            compactor._save(key, scope, 3, old, old[:2] + [checkpoint_item("v102")], fits=True)

        def forward(turns):
            sent, _, history = self.run_turn(turns)
            body = make_body(sent)
            wire, _, meta = compactor.prepare(body, "identity", body, {"session_id": "s"},
                                               "/responses", "test", "off", 200_000,
                                               lambda *_: self.fail("unexpected summary"), image_history=history)
            return json.loads(wire)["input"], meta["overflow_cache_hit"]

        seed()
        edited = [turn(1), *items[1:]]
        edited[0]["content"][0]["text"] = "edited"
        sent, hit = forward(edited)
        self.assertFalse(hit)
        self.assertEqual(sent[0]["content"][0]["text"], "edited")
        seed()
        for _ in range(2):
            sent, hit = forward(items)
            self.assertTrue(hit)
            self.assertEqual(sent[2], checkpoint_item("v102"))
            self.assertEqual(sent[0]["content"][1]["text"], f"[历史图片 {path}]")
            self.assertEqual(sent[1]["content"][1]["type"], "input_text")
            self.assertEqual(sent[-1]["content"][1]["type"], "input_image")
            self.assertNotIn("image_limit", self.windows.load(plan.key)[0])
            self.windows = ImageWindows(self.store)

    def test_verified_local_images_do_not_repeat_decoding_or_lose_comparison_details(self):
        items = [turn(1), turn(1), turn(2), checkpoint_item()]
        expected, meta, _ = self.run_turn(items)
        with patch("packet_inspector.compact_images.image_payload", side_effect=AssertionError("decoded again")), \
             patch("packet_inspector.compact_images.comparison_fingerprint", side_effect=AssertionError("rehashed")):
            replay, again, _ = self.run_turn(items)
        self.assertEqual(expected, replay)
        self.assertEqual(again["image_history_images"], meta["image_history_images"])
        self.assertEqual(len(self.cache.history), 2)
        path = Path(meta["image_paths"][0])
        path.unlink()
        from packet_inspector.image_upload import image_payload
        with patch("packet_inspector.compact_images.image_payload", wraps=image_payload) as decode:
            restored, _, _ = self.run_turn(items)
        self.assertEqual(restored, expected)
        self.assertEqual(decode.call_count, 1)
        self.assertEqual(path.read_bytes(), original(items[0]))

    def test_image_spans_skip_only_the_forwarding_index_for_unchanged_history(self):
        items = [turn(1), checkpoint_item(), turn(2)]
        expected, _, _ = self.run_turn(items)
        tail = overflow.message("next", 30)
        raw = make_body([*items, tail])
        doc = RequestJson(raw, "identity")
        plan = CompactImages(self.windows, "test", "local", "/responses", lambda: self.target)
        with patch("packet_inspector.analyzer.JsonBytes", wraps=JsonBytes) as index:
            changed, _ = self.direct.rewrite(raw, {"session_id": "s"}, history=plan, parsed=doc)
            index.assert_not_called()
            self.assertEqual(json.loads(changed)["input"], [*expected, tail])
            # Capture still needs the complete, current index of the original document.
            self.assertIn("/input/3/content", doc.index.spans)
            self.assertEqual(doc.value["input"], [*items, tail])
            index.assert_called_once()

    def test_appended_json_depth_limit_matches_a_fresh_index_on_image_span_hits(self):
        items = [turn(1), checkpoint_item()]
        self.run_turn(items)
        # Top-level field starts at depth one. Exercise both arrays and objects.
        value = 0
        for i in range(MAX_JSON_DEPTH - 1):
            value = [value] if i % 2 else {"key": value}
        with patch("packet_inspector.analyzer.JsonBytes", side_effect=AssertionError("unexpected cache miss")):
            self.run_turn(items, extension=value)
            with self.assertRaisesRegex(ValueError, "json_depth_limit"):
                self.run_turn(items, extension=[value])
        with self.assertRaisesRegex(ValueError, "json_depth_limit"):
            self.run_turn(items, session="uncached", extension=[value])

    def test_image_span_misses_on_prefix_pointer_or_scope_change_and_is_bounded(self):
        self.direct.MAX_SPAN_SESSIONS = 2
        items = [turn(1), checkpoint_item()]
        self.run_turn(items)
        items[0]["content"][0]["text"] = "图9"  # Same length, different prefix.
        with patch("packet_inspector.analyzer.JsonBytes", wraps=JsonBytes) as index:
            result, _, _ = self.run_turn(items)
            self.assertEqual(result[0]["content"][0]["text"], "图9")
            result, _, _ = self.run_turn([*items, turn(2)])
            self.assertTrue(result[-1]["content"][1]["image_url"].startswith("data:image/webp;"))
            for other in ("other", "third", "s"):
                self.run_turn([*items, turn(2)], session=other)
            self.assertEqual(index.call_count, 5)
        self.assertEqual(len(self.direct._image_spans), 2)

    def test_later_duplicate_input_key_cannot_shadow_cached_image_offsets(self):
        items = [turn(1)]
        self.run_turn(items)
        prefix = make_body(items)[:-1]
        raw = prefix + b', "inpu\\u0074":' + json.dumps([turn(2)]).encode() + b'}'
        plan = CompactImages(self.windows, "test", "local", "/responses", lambda: self.target)
        changed, _ = self.direct.rewrite(raw, {"session_id": "s"}, history=plan)
        self.assertTrue(changed.startswith(prefix))
        self.assertTrue(json.loads(changed)["input"][0]["content"][1]["image_url"].startswith("data:image/webp;"))

    def test_cached_image_cannot_hide_changed_file_or_cross_directories(self):
        items = [turn(1), checkpoint_item()]
        _, meta, _ = self.run_turn(items)
        path = Path(meta["image_paths"][0])
        damaged = bytes(path.stat().st_size)
        path.write_bytes(damaged)
        changed = time.time() - 5
        os.utime(path, (changed, changed))
        replay, again, _ = self.run_turn(items)
        self.assertTrue(again["image_history_unavailable"])
        self.assertNotIn("image_paths", again)
        self.assertEqual(replay[0]["content"][1]["type"], "input_image")
        self.assertEqual(path.read_bytes(), damaged)
        self.target = ImageCache(self.cache.directory.parent, str(self.cache.directory.parent / "other"))
        _, moved, _ = self.run_turn(items)
        new_path = Path(moved["image_paths"][0])
        self.assertEqual(new_path.parent, self.target.directory)
        self.assertEqual(new_path.read_bytes(), original(items[0]))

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
        self.encoder = patch("packet_inspector.image_routing.compress", side_effect=compress)
        self.encoder_mock = self.encoder.start()
        self.addCleanup(self.encoder.stop)

    def count_paths(self):
        sent = self.up.requests[-1][2]["input"]
        return sum(item["content"][1]["type"] == "input_text" for item in sent[:10])

    def test_relay_records_new_reads_once_and_does_not_modify_captured_input(self):
        items = [turn(1), turn(2), checkpoint_item(), turn(3)]
        self.assertEqual(self.post(items)[0], 200)
        packet = self.server.store.list(limit=1)[0]
        self.assertEqual(packet["image_history_count"], 2)
        self.assertEqual(packet["image_direct_count"], 1)
        paths = packet["image_paths"]
        _, saved = self.server.store.get(packet["id"], content=True)
        self.assertEqual(saved["body"]["input"][0]["content"][1]["type"], "input_image")
        self.assertEqual(self.up.requests[-1][2]["input"][0]["content"][1]["text"],
                         f"[历史图片 {paths[0]}]")
        items.extend([{"type": "custom_tool_call", "name": "exec", "call_id": "view-both",
                       "input": "for(const path of " + json.dumps(paths) + ")image(await tools.view_image({path}))"},
                      {"type": "custom_tool_call_output", "call_id": "view-both", "output": [photo(2), photo(1)]}])
        self.assertEqual(self.post(items)[0], 200)
        packet = self.server.store.list(limit=1)[0]
        self.assertEqual([r["file"] for r in packet["image_history_readbacks"]],
                         [Path(p).name for p in reversed(paths)])
        self.assertEqual([r["field"] for r in packet["image_history_readbacks"]],
                         [p["field"] for p in packet["image_upload_images"][1:]])
        self.assertEqual([p["comparison_source"] for p in reversed(packet["image_history_images"])],
                         [p["comparison_source"] for p in packet["image_upload_images"][1:]])
        self.assertEqual([p.get("read_from_slot") for p in packet["image_upload_images"]], [None, 1, 0])
        self.assertTrue(all("comparison_id" not in p for p in packet["image_history_images"]))
        self.assertEqual(packet["image_direct_count"], 3)
        self.assertTrue(all(p["type"] == "input_image" for p in self.up.requests[-1][2]["input"][-1]["output"]))
        self.assertEqual(self.post(items + [turn(4)])[0], 200)
        replay = self.server.store.list(limit=1)[0]
        self.assertNotIn("image_history_readbacks", replay)
        self.assertEqual([p.get("read_from_slot") for p in replay["image_upload_images"]], [None, 1, 0, None])
        self.assertEqual(self.server.capture_errors, 0)

    def test_failed_compact_does_not_convert_old_images(self):
        self.up.fail = True
        native = json.loads(overflow.native_body(self.images))
        self.assertEqual(self.post(native["input"], client_metadata=native["client_metadata"])[0], 200)
        self.up.fail = False
        self.assertEqual(self.post(self.images + [turn(11)])[0], 200)
        self.assertEqual(self.count_paths(), 0)

    def test_native_success_without_capture_and_switch_off(self):
        self.server.settings["capture_enabled"] = False
        native = json.loads(overflow.native_body(self.images))
        self.assertEqual(self.post(native["input"], client_metadata=native["client_metadata"])[0], 200)
        self.assertEqual(self.count_paths(), 0)
        self.assertEqual(self.post(self.images + [turn(11)])[0], 200)
        self.assertEqual(self.count_paths(), 10)
        self.assertEqual(self.up.requests[-1][2]["input"][-1]["content"][1]["type"], "input_image")
        self.server.settings["packet_size_protection_enabled"] = False
        self.assertEqual(self.post(self.images + [checkpoint_item()])[0], 200)
        self.assertEqual(self.count_paths(), 0)

    def test_markerless_compact_needs_completed_stream_and_rebuilt_history_without_protection(self):
        self.server.settings.update(capture_enabled=False, packet_size_protection_enabled=False, webp_level=2)
        items = [overflow.message(1, 100), turn(1)]
        self.assertEqual(self.post(items)[0], 200)
        self.server.settings.update(webp_level=5)
        # With capture paused there is no recorded reference. Run the sweep
        # deterministically between requests, then check that the original
        # setting still applies even when the WebP must be encoded again.
        with self.server.maintenance_guard:
            self.server.image_comparisons.disk.next_cleanup = 0
            self.server.direct_images.maintenance()
            self.assertFalse(self.server.direct_images.cache)
        self.assertEqual(self.post(items)[0], 200)
        self.assertEqual(self.encoder_mock.call_args.kwargs["level"], 2)
        native = json.loads(overflow.native_body(items))
        for failed in (True, False):
            self.up.fail = failed
            self.assertEqual(self.post(native["input"], client_metadata=native["client_metadata"])[0], 200)
            self.assertEqual(self.post(items)[0], 200)
            self.assertEqual(self.post([*items, overflow.message(2, 100)])[0], 200)
            self.assertEqual(self.encoder_mock.call_count, 2)
            self.assertEqual(self.post([turn(1)])[0], 200)
            self.assertEqual(self.encoder_mock.call_count, 2 if failed else 3)
        self.assertEqual([call.kwargs["level"] for call in self.encoder_mock.call_args_list], [2, 2, 5])

    def test_replacing_history_reduces_upload_across_fixed_zstd_levels(self):
        for level in (3, 16):
            self.server.settings.update(zstd_level=level)
            items = [turn(0), checkpoint_item(), overflow.message(1, 147000)]
            self.assertEqual(self.post([items[1], items[0], items[2]], session=str(level))[0], 200)
            inline_size, _, inline = self.up.requests[-1]
            self.assertEqual(inline["input"][1]["content"][1]["type"], "input_image")
            self.assertEqual(self.post(items, session=str(level))[0], 200)
            size, compact, data = self.up.requests[-1]
            self.assertFalse(compact)
            self.assertLess(size, inline_size)
            self.assertLessEqual(size, 100000)
            self.assertEqual(data["input"][0]["content"][1]["type"], "input_text")
            self.assertTrue(data["input"][-1] == items[-1])

    def test_real_transport_replaces_all_checkpoint_images(self):
        self.encoder.stop()
        self.server.settings.update(image_lossy_compression_enabled=False, budget_bytes=1_000_000,
                                    zstd_enabled=True)
        items = []
        for n in range(20):
            buf = BytesIO()
            pixels = hashlib.shake_256(str(n).encode()).digest(96 * 96 * 3)
            with Image.frombytes("RGB", (96, 96), pixels) as image:
                image.save(buf, "PNG")
            item = turn(n)
            item["content"][1]["image_url"] = "data:image/png;base64," + base64.b64encode(buf.getvalue()).decode()
            items.append(item)
        self.assertEqual(self.post(items + [checkpoint_item()])[0], 200)
        size, _, data = self.up.requests[-1]
        self.assertTrue(all(i["content"][1]["type"] == "input_text" for i in data["input"][:-1]))
        self.assertEqual(len(data["input"]), 21)
        self.assertLessEqual(size, 1_000_000)

    def test_relay_checkpoint_reused_with_paths_and_live_tail_untouched(self):
        items = self.images + [overflow.message(i, 9000) for i in range(16)] + [turn(11)]
        self.assertEqual(self.post(items)[0], 200)
        self.assertTrue(self.up.requests[0][1])
        self.assertEqual(self.count_paths(), 10)
        self.assertLessEqual(self.up.requests[-1][0], 100_000)
        packet = self.server.store.list(limit=1)[0]
        self.assertEqual([p["slot"] for p in packet["image_history_images"]], list(range(10)))
        self.assertEqual(len(packet["image_upload_images"]), 1)
        self.assertTrue(all("comparison_id" not in p for p in packet["image_history_images"]))
        self.assertEqual(self.up.requests[-1][2]["input"][-1]["content"][1]["type"], "input_image")
        sent = self.up.requests[-1][2]["input"]
        count = len(self.up.requests)
        self.assertEqual(self.post(items + [overflow.message("next", 35)])[0], 200)
        self.assertEqual(len(self.up.requests), count + 1)
        self.assertTrue(sent == self.up.requests[-1][2]["input"][:-1])
        self.assertTrue(all(size <= 100_000 for size, _, _ in self.up.requests))
        # A change to the verified prefix invalidates the summary, even with identical images.
        items[0]["content"][0]["text"] = "更新历史中的文字"
        self.assertEqual(self.post(items)[0], 200)
        self.assertEqual(self.up.requests[-1][2]["input"][0]["content"][0]["text"], "更新历史中的文字")
