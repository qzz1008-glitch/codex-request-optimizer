import base64
import gzip
import json
from pathlib import Path
import random
import tempfile
import unittest
from unittest.mock import patch

import zstandard

from packet_inspector.analyzer import encode
from packet_inspector.overflow import encode_changed_info
from packet_inspector.server import InspectorServer
from packet_inspector.size_thresholds import thresholds_for
from packet_inspector.transport import prepare_request_info
from packet_inspector.compression_policy import recent_upload_steps
from packet_inspector.storage import Store
from tests import test_packet_inspector as fixtures


class ProtectionThresholdTests(unittest.TestCase):
    def test_image_prediction_and_prefix_targets_follow_the_budget(self):
        for budget, image, trigger, target in (
            (100_000, 80_000, 90_000, 90_000),
            (300_000, 250_000, 270_000, 273_334),
            (500_000, 450_000, 470_000, 461_112),
            (700_000, 650_000, 670_000, 653_334),
            (1_000_000, 950_000, 970_000, 950_000),
            (2_000_000, 1_950_000, 1_970_000, 1_900_000),
        ):
            with self.subTest(budget=budget):
                limits = thresholds_for(budget)
                self.assertEqual(limits.image_target, image)
                self.assertEqual(limits.prediction_default, trigger)
                self.assertEqual(limits.overflow_target, target)

    def test_forecast_bounds_preserve_small_budgets(self):
        for budget, floor, ceiling in (
            (50_001, 45_001, 45_001), (100_000, 90_000, 90_000),
            (200_000, 180_000, 180_000), (300_000, 270_000, 280_000),
            (500_000, 460_000, 480_000), (1_000_000, 960_000, 980_000),
            (2_000_000, 1_960_000, 1_980_000),
        ):
            with self.subTest(budget=budget):
                limits = thresholds_for(budget)
                self.assertEqual(limits.prediction_bounds, (floor, ceiling))
                self.assertEqual(limits.trigger(0), ceiling)
                self.assertEqual(limits.trigger(budget), floor)
                self.assertTrue(floor <= limits.prediction_default <= ceiling)

    def test_default_reserve_is_capped_after_taking_the_midpoint(self):
        for budget, expected in ((250_000, 225_000), (300_000, 270_000), (350_000, 320_000),
                                 (400_000, 370_000), (1_000_000, 970_000)):
            self.assertEqual(thresholds_for(budget).trigger(), expected)

    def test_only_the_two_turn_target_reserves_an_extra_percent(self):
        self.assertEqual(thresholds_for(500_000).prediction_target, 495_000)
        self.assertEqual(thresholds_for(1_000_000).prediction_target, 990_000)
        self.assertEqual(thresholds_for(2_000_000).prediction_target, 1_990_000)
        self.assertEqual(thresholds_for(500_000).trigger(25_000), 470_000)
        self.assertEqual(thresholds_for(1_000_000).trigger(20_000), 970_000)
        self.assertEqual(thresholds_for(1_000_000).prediction_default, 970_000)


class UploadHistoryTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.store = Store(Path(self.temp.name))
        self.key = ('upstream', 'session')

    def record(self, key, **fields):
        meta = {'method': 'POST', 'path': '/responses', 'thread_id': key[1],
                'relay_compression_scope': key[0], 'decoded_bytes': 1_200_000,
                'outbound_wire_bytes': 750_000, **fields}
        return self.store.add(meta, {'input': 'retained request details'})

    def upload(self, size, *, key=None, state='complete', **overrides):
        meta = dict(transport_wire_bytes=size, transport_content_encoding='zstd', transport_zstd_level=16)
        packet = self.record(key or self.key, **{**meta, **overrides})
        self.store.update(packet, state=state, status=200)
        return packet

    def test_growth_uses_only_successful_main_turns_before_the_current_packet(self):
        self.upload(890_000)
        self.upload(900_000)
        self.upload(940_000)
        self.upload(11, request_kind="prewarm")
        self.upload(12, request_kind="tool_search")
        self.upload(13, state="relay_error")
        self.upload(14, key=("elsewhere", self.key[1]))
        self.upload(15, key=(self.key[0], "unrelated"))
        current = self.upload(965_000, state="streaming")
        self.upload(987_000)
        self.assertEqual(recent_upload_steps(self.store, current, 1_000_000), (25_000, 40_000, 10_000))
        self.assertEqual(recent_upload_steps(self.store, "pruned", 1_000_000), ())

    def test_growth_restarts_at_changes_to_packet_history_or_transport(self):
        for marker in (dict(is_compaction=True), dict(overflow_compaction_calls=1),
                       dict(overflow_cache_hit=True), dict(transport_zstd_level=1),
                       dict(transport_content_encoding="identity"), dict(transport_wire_bytes=970_000),
                       dict(overflow_budget_bytes=800_000), dict(relay_auto_zstd_budget_bytes=800_000)):
            with self.subTest(marker=marker):
                self.upload(820_000)
                self.upload(885_000)
                self.upload(920_000, **marker)
                self.upload(947_000)
                current = self.upload(966_000)
                self.assertEqual(recent_upload_steps(self.store, current, 1_000_000), ())


class FixedTransportTests(unittest.TestCase):
    def test_manual_mode_still_compresses_small_originals(self):
        raw = encode({'input': 'small manual request ' * 20})
        for level in (9, 17, 22):
            with self.subTest(level=level), patch('zstandard.ZstdCompressor', wraps=zstandard.ZstdCompressor) as compressor:
                result = prepare_request_info(raw, {}, 'POST', '/responses', 'zstd', level)
                compressor.assert_called_once_with(level=level)
                self.assertEqual(result.zstd_level, level)
                self.assertEqual(zstandard.ZstdDecompressor().decompress(result.body), raw)

    def test_preserve_encoding_when_off_and_do_not_compress_unsupported_requests(self):
        raw = encode({'input': 'retained ' * 1000})
        native = zstandard.ZstdCompressor(level=1).compress(raw)
        with patch('zstandard.ZstdCompressor', side_effect=AssertionError("unexpected zstd")):
            for body, headers, path, mode in ((raw, {}, '/responses', 'off'),
                                              (native, {'Content-Encoding': 'zstd'}, '/responses', 'off'),
                                              (gzip.compress(raw), {'Content-Encoding': 'gzip'}, '/responses', 'zstd'),
                                              (raw, {}, '/responses/compact', 'zstd')):
                result = prepare_request_info(body, headers, 'POST', path, mode, 16)
                self.assertIs(result.body, body)
                self.assertIsNone(result.zstd_level)
            rebuilt = encode_changed_info(raw, {'Content-Encoding': 'zstd'}, '/responses', 'off')
            self.assertEqual((rebuilt.body, rebuilt.encoding), (raw, 'identity'))

    def test_rebuilt_bodies_use_only_the_selected_level(self):
        raw = encode({'input': 'retained ' * 8000})
        for level in (1, 9, 16, 22):
            expected = zstandard.ZstdCompressor(level=level).compress(raw)
            for headers in ({}, {'Content-Encoding': 'zstd'}):
                result = encode_changed_info(raw, headers, '/responses', 'zstd', level)
                self.assertEqual((result.body, result.zstd_level), (expected, level))

    def test_reload_migrates_auto_once_and_keeps_disabled_switch_and_manual_levels(self):
        for saved, enabled, level in (
            (None, True, 16),
            ({'auto_zstd_level_enabled': True, 'zstd_level': 3, 'packet_size_protection_enabled': True}, True, 16),
            ({'auto_zstd_level_enabled': False, 'zstd_level': 3}, True, 3),
            ({'image_zstd_level': 11, 'auto_image_zstd_level_enabled': True, 'zstd_level': 22}, True, 22),
            ({'zstd_enabled': False, 'zstd_level': 5}, False, 5),
        ):
            with self.subTest(saved=saved), tempfile.TemporaryDirectory() as folder:
                root = Path(folder)
                config = root / 'config.toml'
                config.write_text('model="test"', encoding='utf-8')
                data = root / 'data'
                data.mkdir()
                path = data / 'settings.json'
                if saved is not None:
                    path.write_text(json.dumps(saved), encoding='utf-8')
                for _ in range(2):
                    with InspectorServer(('127.0.0.1', 0), data, config, 'http://127.0.0.1:9/v1') as server:
                        for state in (server.status(), json.loads(path.read_text(encoding='utf-8'))):
                            self.assertEqual((state['zstd_enabled'], state['zstd_level']), (enabled, level))
                            for key in ('auto_zstd_level_enabled', 'auto_image_zstd_level_enabled', 'image_zstd_level'):
                                self.assertNotIn(key, state)
                        with server.store.connect() as c:
                            self.assertFalse(c.execute("SELECT 1 FROM sqlite_master WHERE name LIKE 'auto_zstd_%'").fetchone())


class FixedRelayTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        fixtures.RelayTests.setUpClass.__func__(cls)

    @classmethod
    def tearDownClass(cls):
        fixtures.RelayTests.tearDownClass.__func__(cls)

    api = fixtures.RelayTests.api
    relay = fixtures.RelayTests.relay
    latest = fixtures.RelayTests.latest

    def setUp(self):
        self.assertEqual(self.api('/api/settings', {'packet_size_protection_enabled': False,
                                                   'zstd_enabled': True, 'zstd_level': 9,
                                                   'budget_bytes': 300000})[0], 200)
        self.server.settings["auto_detect_providers"] = True

    def test_switch_validates_atomically_and_is_independent_of_size_protection(self):
        before = self.server.settings_path.read_bytes()
        for invalid in (0, 1, 'true', None):
            with self.subTest(invalid=invalid):
                self.assertEqual(self.api('/api/settings', {'zstd_enabled': invalid, 'zstd_level': 7})[0], 400)
                self.assertEqual(self.server.settings_path.read_bytes(), before)
        raw = encode({'input': 'retained ' * 1000})
        for toggle, protection in ((False, False), (False, True), (True, True), (True, False)):
            status, saved = self.api('/api/settings', {'zstd_enabled': toggle, 'packet_size_protection_enabled': protection})
            self.assertEqual(status, 200)
            self.assertEqual((saved['zstd_enabled'], saved['zstd_level']), (toggle, 9))
            self.assertEqual(json.loads(self.server.settings_path.read_text())['zstd_enabled'], toggle)
            self.assertEqual(self.relay(raw)[0], 200)
            self.assertEqual(self.latest()[0]['relay_zstd_level'], 9 if toggle else None)
            self.assertEqual(self.up.requests[-1]['body'], zstandard.ZstdCompressor(level=9).compress(raw) if toggle else raw)

    def test_all_json_requests_share_transport_settings_and_ignore_legacy_overrides(self):
        for enabled, expected in ((False, None), (True, 9)):
            with self.subTest(enabled=enabled):
                status, result = self.api('/api/settings', {
                    'packet_size_protection_enabled': True, 'zstd_enabled': enabled,
                    'auto_image_zstd_level_enabled': not enabled, 'image_zstd_level': 11,
                })
                self.assertEqual(status, 200, result)
                self.assertNotIn('auto_image_zstd_level_enabled', result)
                self.assertNotIn('image_zstd_level', result)
                for path in ('/responses', '/images/edits', '/images/generations'):
                    raw = encode({'input' if path == '/responses' else 'prompt': 'same payload ' * 1000})
                    self.assertEqual(self.relay(raw, path=path)[0], 200)
                    self.assertEqual(self.latest()[0]['transport_zstd_level'], expected)

    def test_repeat_requests_do_not_change_levels_across_sizes_or_budgets(self):
        for level in (1, 16, 22):
            for budget in (100_000, 300_000, 1_000_000):
                self.assertEqual(self.api('/api/settings', {'packet_size_protection_enabled': True,
                    'zstd_level': level, 'budget_bytes': budget})[0], 200)
                for size in (200, 1_800_000, 500):
                    raw = encode({'input': 'r' * size})
                    with self.subTest(level=level, budget=budget, size=size):
                        self.assertEqual(self.relay(raw, headers={'session_id': 'stable'})[0], 200)
                        self.assertEqual(self.up.requests[-1]['body'], zstandard.ZstdCompressor(level=level).compress(raw))
                        meta, _ = self.latest()
                        self.assertEqual(meta['transport_zstd_level'], level)
                        self.assertFalse(any(k.startswith('relay_auto_zstd') for k in meta))

    def test_oversized_request_checks_limit_without_reselecting_level(self):
        self.assertEqual(self.api('/api/settings', {'packet_size_protection_enabled': True, 'zstd_level': 1,
                                                     'budget_bytes': 600000})[0], 200)
        raw = encode({'input': base64.b64encode(random.Random(4).randbytes(625000)).decode()})
        before = len(self.up.requests)
        with patch('zstandard.ZstdCompressor', wraps=zstandard.ZstdCompressor) as compressor:
            status, _ = self.relay(raw, headers={'session_id': 'uncompressible-session'})
            compressor.assert_called_once_with(level=1)
        self.assertEqual(status, 413)
        self.assertEqual(len(self.up.requests), before)
        meta, _ = self.latest()
        self.assertEqual(meta['relay_error'], 'overflow_unsupported_input')
        self.assertEqual(meta['transport_zstd_level'], 1)
