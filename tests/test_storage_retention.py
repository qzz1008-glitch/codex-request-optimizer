"""Retain whole request snapshots under a shared byte budget."""
import json
from pathlib import Path
import random
import tempfile
import unittest
import zlib
from unittest.mock import patch

from packet_inspector import packet_chunks
from packet_inspector.analyzer import encode, inspect_request
from packet_inspector.storage import Store
from tests.storage_fixtures import evict_oldest, legacy_summary


class CapacityRetentionTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.clock = 1000

    def add(self, store, index, state="complete"):
        text = "private-body-" + str(index) + ":" + random.Random(index).randbytes(2048).hex()
        raw = encode({"model": "test", "input": [{"role": "user", "content": text}]})
        meta, content = inspect_request(raw, {"session_id": "retained-session", "Content-Type": "application/json"}, "/responses")
        meta.update(method="POST", path="/responses", request_purpose="generation",
                    parent_thread_id="parent", usage_override_applied=True, relay_zstd_level=3)
        self.clock += 1
        with patch("packet_inspector.storage.time.time", return_value=self.clock):
            packet = store.add(meta, content)
        store.update(packet, state=state, status=200, outbound_wire_bytes=1234,
                     upstream_usage={"input_tokens": index + 100, "output_tokens": 7, "total_tokens": index + 107})
        return packet, content

    def test_chart_range_tracks_retained_requests_without_loading_details(self):
        store = Store(self.root)
        self.assertIsNone(store.stats()["oldest_created"])
        with patch("packet_inspector.storage.time.time", return_value=900):
            store.add({"method": "GET", "path": "/models"})
        self.assertIsNone(store.stats()["oldest_created"])
        for index in range(3):
            self.add(store, index)
        with patch("packet_inspector.storage.json.loads", side_effect=AssertionError("loaded request JSON")):
            self.assertEqual(store.stats()["oldest_created"], 1001)
        evict_oldest(store)
        self.assertEqual(store.stats()["oldest_created"], 1002)
        store.configure_limits(1)
        self.assertIsNone(store.stats()["oldest_created"])

    def snapshot(self, store, items, thread="shared", **extra):
        raw = encode({"model": "demo", "input": items, "stream": True})
        meta, view = inspect_request(raw, {"session_id": thread}, "/responses")
        self.clock += 1
        with patch("packet_inspector.storage.time.time", return_value=self.clock):
            packet = store.add(dict(meta, method="POST", path="/responses", **extra), view)
        store.update(packet, status=200, state="complete")
        restored, body = store.get(packet, content=True)
        self.assertEqual(encode(body), encode(view))
        self.assertEqual(restored["input_items"], meta["input_items"])
        return packet, view

    @staticmethod
    def items(n):
        return [{"role": "user", "content": f"消息{i} " + random.Random(i).randbytes(512).hex()}
                for i in range(n)]

    def test_shared_prefix_and_edited_history_survive_deletion_of_earlier_requests(self):
        store = Store(self.root)
        items = self.items(34)
        first, _ = self.snapshot(store, items[:32])
        initial = store.stats()["stored"]
        second, original = self.snapshot(store, items)
        self.assertLess(store.stats()["stored"], 2 * initial)
        changed = [*items]
        changed[20] = {"role": "user", "content": "edited"}
        third, edited = self.snapshot(store, changed)
        with store.connect() as db:
            self.assertEqual(db.execute("SELECT count(*) FROM input_blocks").fetchone()[0], 4)
            self.assertEqual(db.execute("SELECT count(*) FROM packet_blocks").fetchone()[0], 8)
        with self.assertRaises(RuntimeError), store.connect() as db:
            db.execute("DELETE FROM packets")
            raise RuntimeError("rollback")
        before = store.stats()["stored"]
        evict_oldest(store)
        with self.assertRaises(KeyError):
            store.get(first)
        self.assertEqual(store.get(second, True)[1], original)
        self.assertEqual(store.compare(third)["previous_id"], second)
        evict_oldest(store)
        retained = store.stats()["stored"]
        self.assertLess(retained, before)
        reopened = Store(self.root)
        self.assertEqual(reopened.stats()["stored"], retained)
        self.assertEqual(reopened.get(third, True)[1], edited)
        self.assertIsNone(reopened.compare(third))
        with reopened.connect() as db:
            self.assertEqual(db.execute("SELECT count(*) FROM input_blocks").fetchone()[0], 3)
            self.assertFalse(db.execute("PRAGMA foreign_key_check").fetchall())
        reopened.configure_limits(1)
        self.assertEqual(reopened.stats()["stored"], 0)
        with reopened.connect() as db:
            for table in ("packets", "packet_summaries", "packet_blocks", "input_blocks"):
                self.assertEqual(db.execute(f"SELECT count(*) FROM {table}").fetchone()[0], 0)

    def test_scope_is_per_thread_and_host(self):
        store = Store(self.root)
        for thread, host in (("one", "abc"), ("one", "abc"), ("one", "def"), ("two", "abc")):
            self.snapshot(store, self.items(16), thread, ssh_connection_key=host)
        with store.connect() as db:
            self.assertEqual(db.execute("SELECT count(*) FROM input_blocks").fetchone()[0], 3)

    def test_time_and_previous_default_record_count_do_not_limit_retention(self):
        store = Store(self.root)
        first, view = self.add(store, 1)
        with store.connect() as db:
            db.executemany("INSERT INTO packets VALUES(?,?,'',200,'',?,NULL)",
                           ((str(i), 2000 + i, '{"method":"GET","state":"complete"}') for i in range(2001)))
        reopened = Store(self.root, max_bytes=store.stats()["stored"])
        self.assertEqual(reopened.stats()["count"], 2002)
        self.assertEqual(reopened.get(first, True)[1], view)

    def test_reader_keeps_a_consistent_snapshot_during_eviction(self):
        store = Store(self.root)
        first, view = self.snapshot(store, self.items(32))
        with store.connect() as reader:
            reader.execute("BEGIN")
            meta, blob = reader.execute("SELECT meta,content FROM packets WHERE id=?", (first,)).fetchone()
            store.configure_limits(1)
            self.assertEqual(store.stats()["stored"], 0)
            saved = json.loads(meta)
            packet_chunks.restore_labels(reader, first, saved)
            self.assertEqual(len(saved["input_items"]), 32)
            self.assertEqual(packet_chunks.restore(reader, first, blob), view)
        with self.assertRaises(KeyError):
            store.get(first)

    def test_incomplete_block_list_never_returns_a_shortened_view(self):
        store = Store(self.root)
        first, _ = self.snapshot(store, self.items(20))
        with store.connect() as db:
            db.execute("DELETE FROM packet_blocks WHERE packet=? AND position=0", (first,))
        with self.assertRaisesRegex(ValueError, "incomplete packet item index"):
            store.get(first)
        with store.connect() as db:
            blob = db.execute("SELECT content FROM packets WHERE id=?", (first,)).fetchone()[0]
            with self.assertRaisesRegex(ValueError, "incomplete packet snapshot"):
                packet_chunks.restore(db, first, blob)

    def test_oversized_copy_does_not_flush_other_records(self):
        store = Store(self.root)
        retained, view = self.add(store, 2)
        store.configure_limits(store.stats()["stored"] + 10)
        huge = store.add({"thread_id": "other"}, {"data": random.Random(12).randbytes(32000).hex()})
        self.assertFalse(store.update(huge, state="complete"))
        self.assertEqual(store.get(retained, True)[1], view)
        self.assertEqual(store.stats()["count"], 1)

    def test_response_growth_and_limits_remove_only_complete_records(self):
        store = Store(self.root)
        live, live_body = self.add(store, 1, "streaming")
        first, _ = self.add(store, 2)
        last, last_body = self.add(store, 3)
        store.configure_limits(store.stats()["stored"])
        self.assertTrue(store.update(last, response_detail={"text": "later" * 16}))
        with self.assertRaises(KeyError):
            store.get(first)
        for key, body in ((live, live_body), (last, last_body)):
            meta, saved = store.get(key, True)
            self.assertEqual(saved, body)
            self.assertIn("input_items", meta)
            self.assertNotIn("details_evicted", meta)
        self.assertLessEqual(store.stats()["stored"], store.max_bytes)
        store.configure_limits(1)
        self.assertEqual(store.stats()["count"], 0)

    def test_legacy_migration_converts_full_requests_in_place_and_preserves_summaries(self):
        store = Store(self.root)
        first, view = self.snapshot(store, self.items(48))
        second, _ = self.snapshot(store, self.items(49))
        summary, _ = self.add(store, 5)
        legacy_summary(store, summary)
        meta = store.get(first)[0]
        with store.connect() as db:
            db.execute("DELETE FROM packet_blocks WHERE packet=?", (first,))
            db.execute("UPDATE packets SET meta=?,content=? WHERE id=?",
                       (json.dumps(meta), zlib.compress(encode(view), 3), first))
        before = store.stats()["stored"]
        reopened = Store(self.root)
        self.assertEqual(reopened.get(first, True)[1], view)
        self.assertEqual(reopened.migrate_snapshot(), 1)
        self.assertEqual(reopened.migrate_snapshot(), 0)
        self.assertLess(reopened.stats()["stored"], before)
        self.assertEqual(reopened.get(first, True), (meta, view))
        self.assertEqual(encode(reopened.get(first)[0]), encode(meta))
        self.assertEqual(reopened.compare(second)["previous_id"], first)
        self.assertTrue(reopened.get(summary)[0]["details_evicted"])
        self.assertEqual(reopened.stats()["count"], 3)

    def test_unsupported_input_remains_a_complete_independent_copy(self):
        store = Store(self.root)
        for data in ({"input": "保留原文"}, {"input": []}, {"model": "demo"}):
            meta, view = inspect_request(encode(data), {"session_id": "test"}, "/responses")
            packet = store.add(dict(meta, method="POST"), view)
            self.assertEqual(store.get(packet, True)[1], view)
        with store.connect() as db:
            self.assertEqual(db.execute("SELECT count(*) FROM packet_blocks").fetchone()[0], 0)

    def test_basic_records_compare_statistics_without_inventing_item_changes(self):
        store = Store(self.root)
        first, _ = self.add(store, 1)
        second, _ = self.add(store, 22)
        legacy_summary(store, first)
        self.assertIsNone(store.compare(first))
        stored = store.stats()["stored"]
        diff = store.compare(second)
        self.assertEqual(diff["state"], "summary_only")
        self.assertEqual(diff["previous_id"], first)
        self.assertEqual(diff["decoded_delta"], 1)
        before = next(field["bytes"] for field in store.get(first)[0]["top_fields"] if field["name"] == "input")
        self.assertEqual(diff["fields"], [{"name": "input", "before": before, "after": before + 1}])
        self.assertEqual(store.stats()["stored"], stored)
        self.assertNotIn("added", diff)
        self.assertNotIn("removed", diff)
        legacy_summary(store, second)
        reopened = Store(self.root)
        self.assertEqual(reopened.compare(second), diff)

    def record(self, store, items, path="/responses", **fields):
        meta, _ = inspect_request(encode({"input": items}), {"session_id": "history"}, path)
        meta.update(method="POST", path=path)
        meta.update(fields)
        self.clock += 1
        with patch("packet_inspector.storage.time.time", return_value=self.clock):
            return store.add(meta)

    def test_tool_search_never_replaces_or_creates_a_history_baseline(self):
        store = Store(self.root)
        search = [{"type": "tool_search_call"}, {"type": "tool_search_output"}]
        history = [{"type": "custom_tool_call", "name": "exec", "call_id": "old", "input": "old command"},
                   {"type": "custom_tool_call_output", "call_id": "old", "output": "old result"}]
        self.record(store, search, "/alpha/search")
        first = self.record(store, history, request_kind="turn")
        self.assertIsNone(store.compare(first))
        self.record(store, search, "/v1/alpha/search/?q=test", request_kind=None)
        self.record(store, search, request_kind="tool_search")
        last_search = self.record(store, search, "/alpha/search")
        self.assertIsNone(store.compare(last_search))
        new = {"type": "custom_tool_call", "name": "exec", "call_id": "new", "input": "new command"}
        current = self.record(store, history + [new], request_kind="turn")
        diff = store.compare(current)
        self.assertEqual(diff["previous_id"], first)
        self.assertEqual([(item["path"], item["name"]) for item in diff["added"]], [("/input/2", "exec")])
        self.assertEqual(diff["removed"], [])
        self.assertEqual(diff["decoded_delta"], len(encode(new)) + 1)

    def test_first_real_tool_batch_is_not_suppressed_after_search(self):
        store = Store(self.root)
        history = [{"role": "user", "content": "start"}]
        first = self.record(store, history)
        self.record(store, [{"type": "tool_search_call"}], "/alpha/search")
        calls = [{"type": "function_call", "name": "read", "call_id": str(i)} for i in range(2)]
        current = self.record(store, history + calls)
        diff = store.compare(current)
        self.assertEqual(diff["previous_id"], first)
        self.assertEqual([item["index"] for item in diff["added"]], [1, 2])

    def test_only_compatible_history_is_used_across_native_compaction(self):
        store = Store(self.root)
        history = [{"role": "user", "content": "original"}]
        first = self.record(store, history, "/v1/responses", request_kind="turn")
        auxiliary = [{"role": "user", "content": "separate task"}]
        for metadata in ({"path": "/models", "method": "GET"}, {"path": "/images/generations"},
                         {"path": "/responses/input_tokens"}, {"request_kind": "prewarm"},
                         {"request_kind": "memory"}, {"request_kind": "next_message_suggestion"},
                         {"request_purpose": "title_generation"}, {"session_kind": "image_analysis"},
                         {"source": "elsewhere"}, {"thread_id": "another"}, {"inspection": "unavailable"}):
            self.record(store, auxiliary, **metadata)
        self.record(store, [])
        compact = self.record(store, history + [{"type": "compaction_trigger"}], "/responses/compact")
        self.assertEqual(store.compare(compact)["previous_id"], first)
        current = self.record(store, history + [{"type": "function_call", "name": "read"}])
        diff = store.compare(current)
        self.assertEqual(diff["previous_id"], compact)
        self.assertEqual([item["kind"] for item in diff["added"]], ["function_call"])

    def test_interleaved_auxiliary_sessions_keep_their_own_comparison(self):
        store = Store(self.root)
        items = [{"role": "user", "content": "test"}]
        first = self.record(store, items, session_kind="image_analysis")
        turn = self.record(store, items, request_kind="turn")
        self.assertIsNone(store.compare(turn))
        image = self.record(store, items, request_purpose="image_analysis", request_kind="turn")
        self.assertEqual(store.compare(image)["previous_id"], first)
        store.update(turn, details_evicted=True, input_items=[])
        after = self.record(store, items)
        diff = store.compare(after)
        self.assertEqual(diff["previous_id"], turn)
        self.assertEqual(diff["state"], "summary_only")
        self.assertNotIn("added", diff)

    def test_diff_uses_original_reasoning_bytes_for_an_existing_record(self):
        store = Store(self.root)
        before = br'{"input":[{"type":"reasoning","encrypted_content":"a\u0062", "summary":[]}]}'
        after = b'{"input":[{"type":"reasoning","encrypted_content":"ab","summary":[]}]}'
        ids = []
        for created, raw in enumerate((before, after), 1):
            meta, view = inspect_request(raw, {"session_id": "retained-reasoning"}, "/responses")
            if created == 1:
                meta["input_items"][0].pop("reasoning_encrypted_bytes")
            with patch("packet_inspector.storage.time.time", return_value=created):
                ids.append(store.add(meta, view))

        diff = store.compare(ids[1])
        self.assertEqual(diff["previous_id"], ids[0])
        removed, added = diff["removed"][0], diff["added"][0]
        self.assertEqual((removed["reasoning_encrypted_bytes"], added["reasoning_encrypted_bytes"]), (7, 2))
        self.assertEqual((added["bytes"] - 2) - (removed["bytes"] - 7), -1)
        previous, _ = store.get(ids[0])
        self.assertNotIn("reasoning_encrypted_bytes", previous["input_items"][0])


if __name__ == "__main__":
    unittest.main()
