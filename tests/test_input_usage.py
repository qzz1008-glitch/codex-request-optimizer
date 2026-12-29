"""Final upstream usage across current and legacy overflow captures."""
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from packet_inspector.session_summary import SessionSummaries
from packet_inspector.storage import Store
from packet_inspector.token_window import TokenWindows


class OverflowUsageTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.store = Store(self.root / "cache")
        self.reader = TokenWindows(self.root / "missing-native-home")

    def record(self, **fields):
        packet = self.store.add({
            "thread_id": "00000000-0000-4000-8000-000000000001", "model": "m",
            "method": "POST", "path": "/responses",
        }, {"body": {"input": [{"role": "user", "content": "hello"}]}})
        self.store.update(packet, state="complete", status=200, **fields)
        return packet

    def test_old_estimate_ignored_everywhere_even_when_only_summary_remains(self):
        actual = {"input_tokens": 81292, "output_tokens": 5, "total_tokens": 81297}
        packet = self.record(overflow_cache_hit=True, usage_override_applied=True, upstream_usage=actual,
                             reported_usage={"input_tokens": 500000, "output_tokens": 5, "total_tokens": 500005})
        with self.store.connect() as db:
            db.execute("""UPDATE packets SET content=NULL,meta=json_set(meta,'$.request_token_estimate',
                json('{"state":"available","source":"codex_estimate","estimated":true,"input_tokens":147378}'))
                WHERE id=?""", (packet,))
            before = db.execute("SELECT meta FROM packets WHERE id=?", (packet,)).fetchone()[0]
        detail, _ = self.store.get(packet)
        for row in (detail, self.store.list()[0], self.store.list(trend=True)[0]):
            self.assertNotIn("request_token_estimate", row)
            self.assertEqual(row["upstream_usage"]["input_tokens"], 81292)
        session = SessionSummaries(self.reader).read(self.root / "cache")["sessions"][0]
        for window in (self.reader.lookup_ready(detail), session["token_window"]):
            self.assertEqual((window["input_tokens"], window["source"]), (81292, "upstream_response"))
            self.assertNotIn("estimated", window)
        with self.store.connect() as db:
            self.assertEqual(db.execute("SELECT meta FROM packets WHERE id=?", (packet,)).fetchone()[0], before)

    def test_overflow_without_usage_never_reads_a_body_or_native_signal(self):
        for protection in ({"overflow_compaction_calls": 1}, {"overflow_cache_hit": True}):
            with self.subTest(protection=protection):
                packet = self.record(**protection)
                with patch("packet_inspector.packet_chunks.restore", side_effect=AssertionError("body read")), \
                        patch.object(self.reader, "lookup", side_effect=AssertionError("native read")):
                    detail, _ = self.store.get(packet)
                    self.assertNotIn("request_token_estimate", detail)
                    self.assertEqual(self.reader.lookup_ready(detail), {"state": "unavailable"})
                    self.assertNotIn("upstream_usage", self.store.list(trend=True)[0])

    def test_native_compaction_only_uses_its_own_response(self):
        packet = {"path": "/responses/compact", "method": "POST", "is_compaction": True,
                  "status": 200, "state": "complete", "overflow_compaction_calls": 1}
        self.assertEqual(self.reader.lookup_ready(packet), {"state": "unavailable"})
        packet["upstream_usage"] = {"input_tokens": 42, "output_tokens": 7, "total_tokens": 49}
        self.assertEqual(self.reader.lookup_ready(packet)["input_tokens"], 42)
