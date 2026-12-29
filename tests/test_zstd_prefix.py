"""Wire compatibility and all-or-nothing reuse of a worker's Zstd prefix."""
import hashlib
import json
import random
import sys
import threading
import unittest
from unittest.mock import patch

import zstandard as zstd

from packet_inspector import zstd_prefix as zp
from packet_inspector.analyzer import encode
from packet_inspector.overflow import encode_changed_info, session_key
from packet_inspector.transport import prepare_zstd
from tests import test_packet_inspector as fixtures


def full(data, level=16):
    return zstd.ZstdCompressor(level=level).compress(data)


def wire(cache, data, level=16, budget=1_000_000, key="a"):
    return cache.compress(key, data, level, budget)


class PrefixTests(unittest.TestCase):
    def setUp(self):
        self.cache = zp.PrefixCache()
        self.base = random.Random(42).randbytes(12_400) + b"abc" * 2600

    def check(self, frame, data):
        self.assertIsNotNone(frame)
        params = zstd.get_frame_parameters(frame)
        self.assertEqual((params.content_size, params.dict_id), (len(data), 0))
        self.assertEqual(zstd.ZstdDecompressor().decompress(frame, allow_extra_data=False), data)

    def test_all_levels_emit_independent_frames_with_history_matches(self):
        for level in range(1, 23):
            with self.subTest(level=level):
                self.assertIsNone(wire(self.cache, self.base, level))
                newer = self.base[:-530] + self.base[:4096]
                self.check(wire(self.cache, newer, level), newer)
                # Same-length edit in the tail must not replay old bytes.
                newer = newer[:-4096] + random.Random(level).randbytes(4096)
                self.check(wire(self.cache, newer, level), newer)
                newest = newer + self.base[1200:9200]
                self.check(wire(self.cache, newest, level), newest)

    def test_boundary_sizes_multiblock_and_repeated_tiny_appends(self):
        for size in (0, 4095, 4096, zp._MAX_INPUT + 1):
            self.assertIsNone(wire(self.cache, b"a" * size))
        data = b"a" * 4097
        self.assertIsNone(wire(self.cache, data))
        for target in (4098, 8192, 131071, 131072, 131073, 262145, 2**21 + 4099, zp._MAX_INPUT):
            data += b"b" * (target - len(data))
            self.check(wire(self.cache, data), data)
        self.assertIsNone(wire(self.cache, self.base))
        data = self.base
        for _ in range(60):
            data += b"!"
            self.check(wire(self.cache, data), data)

    def test_scope_level_rewrite_and_compaction_reset(self):
        self.assertIsNone(wire(self.cache, self.base, key=None))
        self.assertIsNone(wire(self.cache, self.base))
        self.assertIsNone(wire(self.cache, self.base + b"1", key="b"))
        self.assertIsNone(wire(self.cache, self.base + b"2", level=1))
        self.check(wire(self.cache, self.base + b"3"), self.base + b"3")
        changed = b"Z" + self.base + b"4"
        self.assertIsNone(wire(self.cache, changed))
        self.check(wire(self.cache, changed + b"5"), changed + b"5")
        self.assertIsNone(wire(self.cache, changed[:9000]))
        self.check(wire(self.cache, changed[:10000]), changed[:10000])

    def test_prior_checkpoint_identity_is_unchanged(self):
        headers = {"authorization": "Bearer test", "openai-project": "test", "x-foo": "id"}
        previous = ["http://localhost", "/responses", "session",
                    {"authorization": "Bearer test", "openai-project": "test"}]
        expected = hashlib.sha256(json.dumps(previous, separators=(",", ":")).encode()).hexdigest()
        self.assertEqual(session_key(*previous[:3], headers), expected)

    def test_wrong_content_trailing_data_and_missing_sequence_api_use_full_encoder(self):
        newer = self.base + b"new"
        def incremental(data, level, limit):
            return wire(self.cache, data, level, limit)
        for failure in (
            patch.object(zp, "_tail_block", return_value=b"bad"),
            patch.object(zp._Prefix, "append", return_value=full(newer[:-1] + b"!")),
            patch.object(zp._Prefix, "append", return_value=full(newer) + b"extra"),
            patch.dict(sys.modules, {"zstandard._cffi": None}),
            patch.object(zp, "_verified", side_effect=MemoryError),
        ):
            self.cache.clear()
            self.assertIsNone(wire(self.cache, self.base))
            with failure:
                result = prepare_zstd(newer, "identity", incremental=incremental)
                self.assertEqual(result.body, full(newer))
            self.assertIsNone(wire(self.cache, newer + b"1"))
            self.check(wire(self.cache, newer + b"12"), newer + b"12")

    def test_over_budget_candidate_and_recompression_preserve_the_original_path(self):
        newer = self.base + b"new"
        self.assertIsNone(wire(self.cache, self.base))
        candidate = wire(self.cache, newer)
        self.assertGreater(len(candidate), len(full(newer)))
        limit = len(full(newer))
        self.cache.clear()
        self.assertIsNone(wire(self.cache, self.base))
        self.assertIsNone(wire(self.cache, newer, budget=limit))
        self.assertIsNone(wire(self.cache, self.base))
        incoming = full(newer)
        result = prepare_zstd(incoming, "zstd", incremental=lambda b, l, size: wire(self.cache, b, l, size - 1))
        self.assertIs(result.body, incoming)
        self.assertIsNone(result.zstd_level)

    def test_post_image_bytes_are_the_bytes_verified(self):
        headers = {"Content-Encoding": "zstd"}
        for suffix in (b"0", b"12", b"345"):
            data = self.base + suffix
            result = encode_changed_info(data, headers, "/responses", "zstd",
                                         incremental=lambda b, l, size: wire(self.cache, b, l, size - 1))
            self.check(result.body, data)
        self.assertNotEqual(result.body, full(data))

    def test_lru_idle_expiry_and_busy_session_bypass(self):
        with patch.object(zp.time, "monotonic", return_value=20):
            for i in range(zp._MAX_STREAMS + 1):
                self.assertIsNone(wire(self.cache, self.base, key=str(i)))
            self.assertIsNone(wire(self.cache, self.base + b"1", key="0"))
            self.assertEqual(len(self.cache._idle), zp._MAX_STREAMS)
        with patch.object(zp.time, "monotonic", return_value=20 + zp._IDLE_SECONDS):
            self.cache.expire()
            self.assertFalse(self.cache._idle)

        entered, release = threading.Event(), threading.Event()
        results = []
        original = zp._tail_block

        def slow(data, level):
            entered.set()
            release.wait(5)
            return original(data, level)

        self.assertIsNone(wire(self.cache, self.base))
        with patch.object(zp, "_tail_block", side_effect=slow):
            worker = threading.Thread(target=lambda: results.append(wire(self.cache, self.base + b"1")))
            worker.start()
            try:
                self.assertTrue(entered.wait(5))
                self.assertIsNone(wire(self.cache, self.base + b"2"))
                self.cache.clear()
            finally:
                release.set()
                worker.join(5)
        self.check(results[0], self.base + b"1")
        self.assertFalse(self.cache._idle)


class PrefixRelayTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        fixtures.RelayTests.setUpClass.__func__(cls)

    @classmethod
    def tearDownClass(cls):
        fixtures.RelayTests.tearDownClass.__func__(cls)

    relay = fixtures.RelayTests.relay
    latest = fixtures.RelayTests.latest
    api = fixtures.RelayTests.api

    def setUp(self):
        self.server.zstd_prefixes.clear()
        self.server.settings.update(auto_detect_providers=True, zstd_enabled=True, zstd_level=16,
                                    capture_enabled=True, packet_size_protection_enabled=False)
        self.prefix = "retained conversation " * 6800

    def send(self, tail, **headers):
        body = encode({"input": self.prefix + tail})
        before = len(self.up.requests)
        self.assertEqual(self.relay(body, headers=headers)[0], 200)
        self.assertEqual(len(self.up.requests), before + 1)
        sent = self.up.requests[-1]["body"]
        self.assertEqual(zstd.ZstdDecompressor().decompress(sent, allow_extra_data=False), body)
        return body, sent

    def test_reuse_and_account_isolation_without_changing_capture_or_replaying(self):
        for suffix, token, reuse in (("1", "a", False), ("12", "a", True), ("123", "b", False),
                                     ("1234", "a", True)):
            body, sent = self.send(suffix, Authorization="Bearer " + token)
            self.assertEqual(sent != full(body), reuse)
            meta, _ = self.latest()
            self.assertEqual(meta["transport_wire_bytes"], len(sent))
            self.assertEqual(meta["transport_zstd_level"], 16)
            self.assertGreater(meta["transport_compression_ms"], 0)
        with patch.object(zp, "_verified", return_value=False) as check:
            body, sent = self.send("12345", Authorization="Bearer a")
            check.assert_called_once()
            self.assertEqual(sent, full(body))
        self.assertEqual(self.api("/api/settings", {"zstd_enabled": False})[0], 200)
        self.assertFalse(self.server.zstd_prefixes._idle)

    def test_same_level_recheck_precedes_overflow_and_sends_once(self):
        self.prefix = random.Random(1).randbytes(50_000).hex()
        data = encode({"input": self.prefix + "12"})
        self.server.settings.update(budget_bytes=len(full(data)), packet_size_protection_enabled=True)
        self.send("1")
        # A valid but larger frame would otherwise trigger the overflow guard.
        oversized = zstd.ZstdCompressor(level=16, write_checksum=True).compress(data)
        with patch.object(zp._Prefix, "append", return_value=oversized) as append:
            body, sent = self.send("12")
        append.assert_called_once()
        self.assertEqual(sent, full(body))
        self.assertFalse(self.latest()[0].get("overflow_compaction_calls"))
