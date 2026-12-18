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
from packet_inspector.compression_policy import CompressionPolicy, select_phase
from packet_inspector.storage import Store
from tests import test_packet_inspector as fixtures


class PhaseSelectionTests(unittest.TestCase):
    def test_adaptive_thresholds_round_up_and_bound_the_reserved_space(self):
        for budget, compression, target in (
            (50_001, 0, 40_001), (100_000, 0, 80_000),
            (200_000, 144_445, 163_334), (300_000, 223_334, 250_000),
            (450_000, 350_000, 400_000), (500_000, 400_000, 450_000),
            (700_000, 600_000, 650_000), (1_000_000, 900_000, 950_000),
            (1_000_001, 900_001, 950_001), (2_000_000, 1_800_000, 1_950_000),
        ):
            with self.subTest(budget=budget):
                limits = thresholds_for(budget)
                self.assertEqual(limits.zstd_start, compression)
                self.assertEqual(limits.image_target, target)
                self.assertEqual(limits.retry_high_at, budget - 50_000 if budget > 500_000 else None)
                if compression:
                    self.assertEqual(select_phase(17, compression - 1, budget), 0)
                self.assertEqual(select_phase(0, compression, budget), 17 if budget <= 500_000 else 1)

    def test_budget_selects_one_two_or_three_modes_even_with_prior_history(self):
        for previous in (None, 0, 1, 17):
            for budget in (100_000, 150_000):
                self.assertEqual(select_phase(previous, 1024, budget), 17)
            for budget in (150_001, 300_000, 500_000):
                start = thresholds_for(budget).zstd_start
                self.assertEqual(select_phase(previous, start - 1, budget), 0)
                self.assertEqual(select_phase(previous, start, budget), 17)
            self.assertEqual(select_phase(previous, 450_000, 500_001), 17 if previous == 17 else 1)

    def test_transport_baseline_prediction_and_prefix_targets_follow_the_budget(self):
        for budget, start, trigger, target in (
            (100_000, 0, 90_000, 90_000),
            (300_000, 223_334, 270_000, 273_334),
            (500_000, 400_000, 470_000, 461_112),
            (700_000, 600_000, 670_000, 653_334),
            (1_000_000, 900_000, 970_000, 950_000),
            (2_000_000, 1_800_000, 1_970_000, 1_900_000),
        ):
            with self.subTest(budget=budget):
                limits = thresholds_for(budget)
                self.assertEqual(limits.zstd_start, start)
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

    def test_unseen_and_known_sessions_use_the_same_start_and_fast_phase(self):
        for budget in (500_001, 600_000, 1_000_000, 2_000_000):
            start = thresholds_for(budget).zstd_start
            for raw in (start - 1, start, 1_499_999, 1_500_000, 2_000_000):
                with self.subTest(budget=budget, raw=raw):
                    for previous in (None, 0, 1):
                        self.assertEqual(select_phase(previous, raw, budget), 0 if raw < start else 1)
                    self.assertEqual(select_phase(17, raw, budget), 0 if raw < start else 17)


class CompressionPolicyTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.store = Store(Path(self.temp.name))
        self.policy = CompressionPolicy(self.store)
        self.key = ('upstream', 'session')
        self.policy.begin(self.key, self.policy.reserve(), 500, 800_000)

    def begin(self, raw=1_200_000, budget=800_000, key=None):
        return self.policy.begin(key or self.key, self.policy.reserve(), raw, budget)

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
        self.assertEqual(self.policy.recent_upload_steps(current, 1_000_000), (25_000, 40_000, 10_000))
        self.assertEqual(self.policy.recent_upload_steps("pruned", 1_000_000), ())

    def test_growth_restarts_at_changes_to_packet_history_or_transport(self):
        for marker in (dict(is_compaction=True), dict(overflow_compaction_calls=1),
                       dict(overflow_cache_hit=True), dict(transport_zstd_level=1),
                       dict(transport_content_encoding="identity"), dict(transport_wire_bytes=970_000),
                       dict(relay_auto_zstd_budget_bytes=800_000)):
            with self.subTest(marker=marker):
                self.upload(820_000)
                self.upload(885_000)
                self.upload(920_000, **marker)
                self.upload(947_000)
                current = self.upload(966_000)
                self.assertEqual(self.policy.recent_upload_steps(current, 1_000_000), ())

    def test_high_phase_does_not_drop_when_high_compression_reduces_wire_size(self):
        fast = self.begin()
        self.assertEqual(fast.phase, 1)
        self.assertEqual(self.policy.finish(self.key, fast, 700_000, 800_000), 17)
        for wire in (750_000, 720_000, 700_000, 100):
            high = self.begin()
            self.assertEqual(high.phase, 17)
            self.assertEqual(self.policy.finish(self.key, high, wire, 800_000), 17)
        # A larger budget alone does not release a still-large raw context.
        self.assertEqual(self.begin(raw=2_000_000, budget=1_200_000).phase, 17)
        self.assertEqual(self.begin(raw=699_999).phase, 0)
        self.assertEqual(self.begin(raw=700_000).phase, 1)
        for key in (('upstream', 'child'), ('other-upstream', 'session')):
            self.assertEqual(self.begin(key=key).phase, 1)
            self.assertEqual(self.begin(raw=500, key=key).phase, 0)
            self.assertEqual(self.begin(key=key).phase, 1)

    def test_restart_and_packet_cleanup_keep_the_recorded_phase_not_actual_grade(self):
        high = self.begin()
        self.policy.finish(self.key, high, 780_000, 800_000)
        packet = self.store.add({'thread_id': 'session', 'relay_zstd_level': 1}, None)
        with self.store.connect() as c:
            c.execute('DELETE FROM packets WHERE id=?', (packet,))
        self.policy = CompressionPolicy(Store(Path(self.temp.name)))
        with patch('packet_inspector.compression_policy.time.time', return_value=10**12):
            self.assertEqual(self.begin().phase, 17)

    def test_existing_high_phase_uses_sixteen_after_upgrade_without_releasing_the_lock(self):
        # Emulate the durable state written by the previous level-17 worker.
        with self.store.connect() as c:
            c.execute('UPDATE auto_zstd_sessions SET phase=17 WHERE scope=? AND thread=?', self.key)
        self.policy = CompressionPolicy(Store(Path(self.temp.name)))
        self.assertEqual(self.policy.level(self.key, 1_200_000, 800_000), 16)
        decision = self.begin()
        self.assertEqual((decision.previous_phase, decision.phase, decision.level), (17, 17, 16))
        self.assertEqual(self.policy.finish(self.key, decision, 100, 800_000), 17)
        self.assertEqual(self.begin().level, 16)
        self.assertEqual(self.begin(raw=699_999).phase, 0)
        self.assertEqual(self.begin().level, 1)

    def test_late_old_requests_cannot_relock_or_release_a_newer_phase(self):
        old = self.begin()
        self.policy.finish(self.key, old, 780_000, 800_000)
        old_high = self.begin()
        delayed = self.policy.reserve()  # Inspected after the new compacted request.
        other_worker = CompressionPolicy(Store(Path(self.temp.name)))
        newer = other_worker.begin(self.key, other_worker.reserve(), 500, 800_000)
        self.assertEqual(newer.phase, 0)
        self.assertIsNone(self.policy.finish(self.key, old_high, 780_000, 800_000))
        stale = self.policy.begin(self.key, delayed, 1_200_000, 800_000)
        self.assertIsNone(self.policy.finish(self.key, stale, 780_000, 800_000))
        self.assertEqual(self.begin().phase, 1)
        newer_high = self.begin()
        self.policy.finish(self.key, newer_high, 780_000, 800_000)
        self.assertIsNone(self.policy.finish(self.key, newer, 100, 800_000))
        self.assertEqual(self.begin().phase, 17)

    def test_clear_invalidates_reserved_and_started_requests(self):
        old = self.begin()
        delayed = self.policy.reserve()
        self.policy.clear()
        self.assertIsNone(self.policy.finish(self.key, old, 780_000, 800_000))
        stale = self.policy.begin(self.key, delayed, 1_200_000, 800_000)
        self.assertIsNone(self.policy.finish(self.key, stale, 780_000, 800_000))
        self.assertEqual(self.begin().phase, 1)

    def test_all_phases_survive_elapsed_time_and_restart(self):
        with patch('packet_inspector.compression_policy.time.time', return_value=0):
            self.begin(raw=500, key=('upstream', 'original'))
            self.begin(raw=1_200_000, key=('upstream', 'fast'))
            key = ('upstream', 'high')
            self.assertEqual(self.policy.finish(key, self.begin(key=key), 700_000, 800_000), 17)
        self.policy = CompressionPolicy(Store(Path(self.temp.name)))
        with patch('packet_inspector.compression_policy.time.time', return_value=10**12):
            self.begin(key=('upstream', 'new'))
            for name, expected in (('original', 1), ('fast', 1), ('high', 17)):
                with self.subTest(name=name):
                    decision = self.begin(raw=1500000, key=('upstream', name))
                    self.assertEqual(decision.phase, expected)
                    self.assertIsNotNone(decision.previous_phase)

    def test_full_and_summary_only_records_restore_the_same_next_phase(self):
        for details in (True, False):
            with self.subTest(details=details):
                key = ('upstream', 'retained-' + str(details))
                self.store.configure_limits(512 * 1024**2, 2000, 1)
                packet = self.record(key, relay_auto_zstd_next_phase=17,
                                     overflow_compaction_calls=1, overflow_original_wire_bytes=780_000,
                                     outbound_wire_bytes=100, relay_zstd_level=None,
                                     relay_content_encoding='identity')
                if not details:
                    # A newer unrelated request removes the old body, keeping
                    # its summary and all decision metadata under the real quota.
                    self.record(('upstream', 'unrelated'))
                meta, body = self.store.get(packet, content=True)
                self.assertEqual(body is not None, details)
                self.assertEqual(meta.get('details_evicted', False), not details)
                self.policy = CompressionPolicy(Store(Path(self.temp.name)))
                # Auxiliary selection reads the same metadata without creating
                # a main-session phase; the next main request then persists it.
                self.assertEqual(self.policy.level(key, 1_200_000, 800_000), 16)
                decision = self.begin(key=key)
                self.assertEqual((decision.previous_phase, decision.phase), (17, 17))
                self.assertEqual(decision.level, 16)

    def test_old_image_path_metadata_cannot_override_recorded_phase(self):
        for details in (True, False):
            self.store.configure_limits(512 * 1024**2, 2000, int(details))
            for active in (True, False):
                with self.subTest(details=details, active=active):
                    key = ('upstream', f'old-image-phase-{details}-{active}')
                    ticket = self.policy.reserve()
                    if active:
                        decision = self.policy.begin(key, ticket, 1_500_000, 800_000)
                        self.assertEqual(self.policy.finish(key, decision, 700_000, 800_000), 17)
                    packet = self.record(key, relay_auto_zstd_ticket=ticket, relay_auto_zstd_next_phase=17,
                                         relay_auto_zstd_budget_bytes=800_000, image_isolation_decoded_after=699_999,
                                         transport_content_encoding='identity', outbound_wire_bytes=699_999)
                    self.assertEqual(self.store.get(packet, content=True)[1] is not None, details)
                    self.assertEqual(self.policy.level(key, 1500000, 800_000), 16)
                    decision = self.begin(raw=1500000, key=key)
                    self.assertEqual((decision.previous_phase, decision.phase), (17, 17))

    def test_history_uses_transport_input_without_a_saved_next_phase(self):
        for rewritten, wire, level, expected in ((699_999, 699_999, None, 0), (700_000, 400, 16, 17)):
            with self.subTest(rewritten=rewritten):
                key = ('upstream', f'legacy-image-{rewritten}')
                self.record(key, transport_input_bytes=rewritten, outbound_wire_bytes=wire,
                            transport_content_encoding='zstd' if level else 'identity', transport_zstd_level=level)
                decision = self.begin(raw=1500000, key=key)
                self.assertEqual(decision.previous_phase, expected)
                self.assertEqual(decision.level, level or 1)

    def test_legacy_summary_sizes_and_high_grade_recover_without_details_or_age_limit(self):
        self.store.configure_limits(512 * 1024**2, 2000, 0)
        cases = [
            ({'relay_zstd_level': 17, 'outbound_wire_bytes': 650_000}, 17),
            ({'relay_zstd_level': 16, 'outbound_wire_bytes': 650_000}, 17),
            ({'relay_zstd_level': 1, 'outbound_wire_bytes': 700_000}, 17),
            ({'transport_content_encoding': 'zstd', 'transport_zstd_level': 17,
              'overflow_compaction_calls': 1, 'overflow_original_wire_bytes': 750_000,
              'outbound_wire_bytes': 100, 'relay_zstd_level': None}, 17),
            ({'transport_content_encoding': 'zstd', 'transport_zstd_level': 16,
              'overflow_compaction_calls': 1, 'overflow_original_wire_bytes': 750_000,
              'outbound_wire_bytes': 100, 'relay_zstd_level': None}, 17),
            ({'overflow_compaction_calls': 1, 'overflow_original_wire_bytes': 780_000,
              'outbound_wire_bytes': 100, 'relay_zstd_level': None}, 17),
            ({'usage_override_request_bytes': 780_000, 'outbound_wire_bytes': 100}, 17),
            ({'outbound_wire_bytes': 699_999}, 1),
        ]
        for index, (fields, expected) in enumerate(cases):
            with self.subTest(fields=fields):
                key = ('upstream', 'legacy-' + str(index))
                with patch('packet_inspector.storage.time.time', return_value=1000):
                    packet = self.record(key, **fields)
                self.assertIsNone(self.store.get(packet, content=True)[1])
                with patch('packet_inspector.compression_policy.time.time', return_value=10**12):
                    decision = self.begin(raw=1500000, key=key)
                self.assertEqual(decision.phase, expected)
                self.assertEqual(decision.level, 16 if expected == 17 else 1)
                self.assertIsNotNone(decision.previous_phase)

    def test_recovery_uses_latest_main_record_in_the_same_upstream(self):
        key = ('upstream', 'filtered-history')
        self.record(key, relay_auto_zstd_next_phase=17)
        excluded = [
            {'relay_compression_scope': 'other-upstream'},
            {'source': 'imported'}, {'method': 'GET'},
            {'is_compaction': True}, {'path': '/responses/compact'},
            {'request_kind': 'prewarm'}, {'request_kind': 'tool_search'},
            {'request_purpose': 'image_analysis'},
            {'request_kind': 'memory'}, {'path': '/alpha/search'},
            {'request_purpose': 'title_generation'},
            {'request_purpose': 'next_message_suggestion'},
            {'request_purpose': 'session_index'},
        ]
        for fields in excluded:
            self.record(key, relay_auto_zstd_next_phase=0, **fields)
        # An unfinished newest capture has no usable size/phase yet.
        self.record(key, outbound_wire_bytes=None)
        self.assertEqual(self.begin(key=key).phase, 17)
        self.policy.clear()
        self.record(key, decoded_bytes=500, outbound_wire_bytes=500)
        decision = self.begin(raw=1500000, key=key)
        self.assertEqual((decision.previous_phase, decision.phase), (0, 1))

    def test_current_small_original_releases_a_recovered_high_phase(self):
        key = ('upstream', 'compacted-history')
        self.record(key, relay_auto_zstd_next_phase=17)
        decision = self.begin(raw=699_999, key=key)
        self.assertEqual((decision.previous_phase, decision.phase), (17, 0))
        self.assertEqual(self.begin(key=key).phase, 1)

    def test_recovery_excludes_records_from_a_later_request_ticket(self):
        key = ('upstream', 'ordered-history')
        self.record(key, relay_auto_zstd_next_phase=17)
        old_ticket = self.policy.reserve()
        new_ticket = self.policy.reserve()
        self.record(key, relay_auto_zstd_ticket=new_ticket, relay_auto_zstd_next_phase=0)
        decision = self.policy.begin(key, old_ticket, 1_200_000, 800_000)
        self.assertEqual((decision.previous_phase, decision.phase), (17, 17))

    def test_large_wire_size_promotes_only_the_next_request(self):
        selected = self.begin()
        self.assertEqual(selected.level, 1)
        self.assertEqual(self.policy.finish(self.key, selected, 800_001, 800_000), 17)
        self.assertEqual(selected.level, 1)
        self.assertEqual(self.begin().level, 16)


class AutomaticTransportTests(unittest.TestCase):
    def test_selected_mode_compresses_once_and_preserves_all_bytes(self):
        raw = encode({'input': 'retained text ' * 50000})
        for level, actual in ((1, 1), (16, 16), (17, 16), (22, 16)):
            with self.subTest(level=level), patch('zstandard.ZstdCompressor', wraps=zstandard.ZstdCompressor) as compressor:
                prepared = prepare_request_info(raw, {}, 'POST', '/responses', 'zstd', level,
                                                auto_zstd_level=True, budget_bytes=700000)
                compressor.assert_called_once_with(level=actual)
                self.assertEqual(prepared.zstd_level, actual)
                self.assertEqual(zstandard.ZstdDecompressor().decompress(prepared.body), raw)

    def test_current_original_size_takes_priority_at_the_strict_configured_boundary(self):
        empty_size = len(encode({'input': ''}))
        for budget, boundary in ((200_000, 144_445), (300_000, 223_334), (700_000, 600_000)):
            for size in (boundary - 1, boundary):
                raw = encode({'input': 'x' * (size - empty_size)})
                for level in (1, 16):
                    with self.subTest(budget=budget, size=size, level=level), patch(
                            'zstandard.ZstdCompressor', wraps=zstandard.ZstdCompressor) as compressor:
                        started = []
                        result = prepare_request_info(raw, {}, 'POST', '/responses', 'zstd', level,
                                                      auto_zstd_level=True, budget_bytes=budget,
                                                      on_compress=lambda: started.append(compressor.call_count))
                        self.assertEqual(started, [] if size < boundary else [0])
                        if size < boundary:
                            compressor.assert_not_called()
                            self.assertTrue(result.body is raw, 'small original must pass through unchanged')
                            self.assertEqual(result.encoding, 'identity')
                            self.assertIsNone(result.zstd_level)
                        else:
                            expected = 16 if budget <= 500_000 else level
                            compressor.assert_called_once_with(level=expected)
                            self.assertEqual(result.zstd_level, expected)
                            self.assertEqual(zstandard.ZstdDecompressor().decompress(result.body), raw)

    def test_small_native_zstd_is_preserved_even_in_high_mode(self):
        raw = encode({'input': 'small original ' * 20})
        incoming = zstandard.ZstdCompressor(level=1).compress(raw)
        for level in (1, 16):
            with self.subTest(level=level), patch('zstandard.ZstdCompressor', wraps=zstandard.ZstdCompressor) as compressor:
                result = prepare_request_info(incoming, {'Content-Encoding': 'zstd'}, 'POST', '/responses', 'zstd', level,
                                              auto_zstd_level=True, budget_bytes=700000)
                compressor.assert_not_called()
                self.assertIs(result.body, incoming)
                self.assertEqual(result.encoding, 'zstd')
                self.assertIsNone(result.zstd_level)

    def test_small_native_wire_with_large_original_still_tries_high_mode(self):
        raw = encode({'input': 'large original ' * 10000})
        incoming = zstandard.ZstdCompressor(level=1).compress(raw)
        self.assertLess(len(incoming), 9000)
        self.assertGreater(len(raw), 9000)
        with patch('zstandard.ZstdCompressor', wraps=zstandard.ZstdCompressor) as compressor:
            result = prepare_request_info(incoming, {'Content-Encoding': 'zstd'}, 'POST', '/responses', 'zstd', 16,
                                          auto_zstd_level=True, budget_bytes=10000)
            compressor.assert_called_once_with(level=16)
            self.assertLessEqual(len(result.body), len(incoming))
            self.assertEqual(zstandard.ZstdDecompressor().decompress(result.body), raw)

    def test_manual_mode_still_compresses_small_originals(self):
        raw = encode({'input': 'small manual request ' * 20})
        for level in (9, 17, 22):
            with self.subTest(level=level), patch('zstandard.ZstdCompressor', wraps=zstandard.ZstdCompressor) as compressor:
                result = prepare_request_info(raw, {}, 'POST', '/responses', 'zstd', level,
                                              auto_zstd_level=False, budget_bytes=1000000)
                compressor.assert_called_once_with(level=level)
                self.assertEqual(result.zstd_level, level)
                self.assertEqual(zstandard.ZstdDecompressor().decompress(result.body), raw)

    def test_native_zstd_obeys_the_selected_level_even_when_already_oversized(self):
        raw = encode({'input': base64.b64encode(random.Random(3).randbytes(750000)).decode()})
        incoming = zstandard.ZstdCompressor(level=1).compress(raw)
        for budget in (600000, 700000):
            for level in (1, 16):
                with self.subTest(budget=budget, level=level), patch(
                        'zstandard.ZstdCompressor', wraps=zstandard.ZstdCompressor) as compressor:
                    result = prepare_request_info(incoming, {'Content-Encoding': 'zstd'}, 'POST', '/responses', 'zstd', level,
                                                  auto_zstd_level=True, budget_bytes=budget)
                    if level == 1:
                        compressor.assert_not_called()
                        self.assertIs(result.body, incoming)
                        self.assertIsNone(result.attempted_zstd_level)
                    else:
                        compressor.assert_called_once_with(level=16)
                        self.assertEqual(result.attempted_zstd_level, 16)
                        self.assertLessEqual(len(result.body), len(incoming))
                    self.assertEqual(zstandard.ZstdDecompressor().decompress(result.body), raw)

    def test_off_gzip_and_unverified_endpoints_remain_untouched(self):
        raw = encode({'input': 'retained ' * 1000})
        for body, headers, path, mode in ((raw, {}, '/responses', 'off'),
                                          (gzip.compress(raw), {'Content-Encoding': 'gzip'}, '/responses', 'zstd'),
                                          (raw, {}, '/responses/compact', 'zstd')):
            result = prepare_request_info(body, headers, 'POST', path, mode, 16,
                                          auto_zstd_level=True, budget_bytes=100)
            self.assertIs(result.body, body)
            self.assertIsNone(result.zstd_level)

    def test_rebuilt_bodies_use_the_selected_mode_and_report_the_actual_level(self):
        raw = encode({'input': 'retained ' * 8000})
        for budget in (100000, 300000):
            for level in (1, 16):
                with self.subTest(budget=budget, level=level):
                    result = encode_changed_info(raw, {'Content-Encoding': 'zstd'}, '/responses', 'zstd', level,
                                                 auto_zstd_level=True, budget_bytes=budget)
                    if budget == 300000:
                        self.assertTrue(result.body is raw, 'small rebuilt original must pass through unchanged')
                        self.assertEqual(result.encoding, 'identity')
                        self.assertIsNone(result.zstd_level)
                    else:
                        self.assertEqual(result.zstd_level, 16)
                        self.assertEqual(zstandard.ZstdDecompressor().decompress(result.body), raw)

    def test_rebuilt_bodies_follow_the_same_auto_threshold_as_original_requests(self):
        for size, expected in ((180_000, None), (223_333, None), (223_334, 16)):
            raw = encode({'input': 'a'}).ljust(size)
            for headers in ({}, {'Content-Encoding': 'zstd'}):
                prepared = encode_changed_info(raw, headers, '/responses', 'zstd', 16,
                                               auto_zstd_level=True, budget_bytes=300_000)
                self.assertEqual(prepared.attempted_zstd_level, expected)

    def test_saved_settings_preserve_manual_level_and_require_size_protection(self):
        protected = {'packet_size_protection_enabled': True}
        for saved, automatic in (
            ({}, False),
            ({'auto_zstd_level_enabled': True, 'auto_image_zstd_level_enabled': True}, False),
            ({**protected, 'auto_zstd_level_enabled': True}, True),
            ({**protected, 'auto_zstd_level_enabled': True, 'auto_image_zstd_level_enabled': False}, True),
            ({**protected, 'auto_zstd_level_enabled': False, 'auto_image_zstd_level_enabled': True}, False),
        ):
            with self.subTest(saved=saved), tempfile.TemporaryDirectory() as folder:
                root = Path(folder)
                config = root / 'config.toml'
                config.write_text('model="test"', encoding='utf-8')
                data = root / 'data'
                data.mkdir()
                (data / 'settings.json').write_text(json.dumps({'zstd_level': 9, 'image_zstd_level': 11, **saved}), encoding='utf-8')
                with InspectorServer(('127.0.0.1', 0), data, config, 'http://127.0.0.1:9/v1') as server:
                    status = server.status()
                    self.assertEqual(status['auto_zstd_level_enabled'], automatic)
                    self.assertEqual(server.settings['zstd_level'], 9)
                    self.assertTrue(status['image_lossy_compression_enabled'])
                    for key in ('auto_image_zstd_level_enabled', 'image_zstd_level', 'auto_image_zstd_level'):
                        self.assertNotIn(key, status)
                        self.assertNotIn(key, server.settings)

    def test_image_rewrite_skips_zstd_for_small_inline_webp(self):
        from packet_inspector.image_routing import DirectImages
        from packet_inspector.overflow import encode_changed_info
        from tests.test_image_isolation import request_body
        changed, _ = DirectImages().rewrite(encode(request_body()), {}, 100000)
        with patch('zstandard.ZstdCompressor', wraps=zstandard.ZstdCompressor) as compressor:
            result = encode_changed_info(changed, {}, '/responses', 'zstd', 16,
                                         auto_zstd_level=True, budget_bytes=300000)
            compressor.assert_not_called()
        self.assertIn(b'data:image/webp', result.body)


class AutomaticRelayTests(unittest.TestCase):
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
                                                   'auto_zstd_level_enabled': False, 'zstd_level': 9,
                                                   'budget_bytes': 300000})[0], 200)
        self.server.settings["auto_detect_providers"] = True
        self.server.compression_policy.clear()

    def enable(self):
        status, result = self.api('/api/settings', {'packet_size_protection_enabled': True,
                                                   'auto_zstd_level_enabled': True})
        self.assertEqual(status, 200, result)

    def test_settings_validate_atomically_and_parent_disable_restores_manual_mode(self):
        before = self.server.settings_path.read_bytes()
        for invalid in (True, 1, 'true', None):
            with self.subTest(invalid=invalid):
                self.assertEqual(self.api('/api/settings', {'auto_zstd_level_enabled': invalid, 'zstd_level': 7})[0], 400)
                self.assertEqual(self.server.settings_path.read_bytes(), before)
        self.enable()
        saved = json.loads(self.server.settings_path.read_text())
        self.assertTrue(saved['auto_zstd_level_enabled'])
        status, result = self.api('/api/settings', {'packet_size_protection_enabled': False})
        self.assertEqual(status, 200)
        self.assertFalse(result['auto_zstd_level_enabled'])
        self.assertEqual(result['zstd_level'], 9)
        raw = encode({'input': 'retained ' * 1000})
        self.assertEqual(self.relay(raw)[0], 200)
        self.assertEqual(self.latest()[0]['relay_zstd_level'], 9)

    def test_all_json_requests_share_transport_settings_and_ignore_legacy_overrides(self):
        for automatic, expected in ((True, None), (False, 9)):
            with self.subTest(automatic=automatic):
                status, result = self.api('/api/settings', {
                    'packet_size_protection_enabled': True, 'auto_zstd_level_enabled': automatic,
                    'auto_image_zstd_level_enabled': not automatic, 'image_zstd_level': 11,
                })
                self.assertEqual(status, 200, result)
                self.assertNotIn('auto_image_zstd_level_enabled', result)
                self.assertNotIn('image_zstd_level', result)
                for path in ('/responses', '/images/edits', '/images/generations'):
                    raw = encode({'input' if path == '/responses' else 'prompt': 'same payload ' * 1000})
                    self.assertEqual(self.relay(raw, path=path)[0], 200)
                    self.assertEqual(self.latest()[0]['transport_zstd_level'], expected)

    def test_small_budget_uses_the_same_high_level_on_json_image_requests(self):
        self.enable()
        self.assertEqual(self.api('/api/settings', {'budget_bytes': 100_000})[0], 200)
        for size in (69_999, 70_000):
            image = encode({'prompt': 'hello'}).ljust(size)
            self.assertEqual(self.relay(image, path='/images/edits')[0], 200)
            self.assertEqual(self.latest()[0]['transport_zstd_level'], 16)

    def test_fast_packet_schedules_high_next_and_small_main_body_releases_the_lock(self):
        self.enable()
        budget = 700000
        self.assertEqual(self.api('/api/settings', {'budget_bytes': budget})[0], 200)
        random_text = base64.b64encode(random.Random(7).randbytes(635000)).decode()
        big = encode({'input': random_text})
        small = encode({'input': 'small retained request ' * 20})
        headers = {'session_id': 'adaptive-session'}
        for raw, expected in ((big, [1]), (big, [16]), (small, []), (small, []), (big, [1]), (big, [16])):
            with self.subTest(expected=expected, size=len(raw)), patch('zstandard.ZstdCompressor', wraps=zstandard.ZstdCompressor) as compressor:
                self.assertEqual(self.relay(raw, headers=headers)[0], 200)
                self.assertEqual([call.kwargs['level'] for call in compressor.call_args_list], expected)
                meta, _ = self.latest()
                self.assertEqual(meta['relay_zstd_level'], expected[-1] if expected else None)
                uploaded = self.up.requests[-1]['body']
                self.assertEqual(zstandard.ZstdDecompressor().decompress(uploaded) if expected else uploaded, raw)
                self.assertLessEqual(len(uploaded), budget)
        self.assertEqual(self.relay(big, headers={'session_id': 'separate-session'})[0], 200)
        self.assertEqual(self.latest()[0]['relay_auto_zstd_phase'], 1)
        self.assertEqual(self.latest()[0]['relay_auto_zstd_next_phase'], 17)
        self.assertEqual(self.server.settings['zstd_level'], 9)

    def test_captured_small_manual_request_recovers_original_phase(self):
        self.assertEqual(self.api('/api/settings', {'budget_bytes': 700000})[0], 200)
        raw = encode({'input': base64.b64encode(random.Random(8).randbytes(635000)).decode()})
        headers = {'session_id': 'prior-record-session'}
        self.assertEqual(self.relay(encode({'input': 'old manual request'}), headers=headers)[0], 200)
        self.enable()
        self.assertEqual(self.relay(raw, headers=headers)[0], 200)
        self.assertEqual(self.latest()[0]['relay_auto_zstd_phase'], 1)
        self.assertEqual(self.latest()[0]['relay_auto_zstd_previous_phase'], 0)
        self.assertEqual(self.latest()[0]['relay_auto_zstd_next_phase'], 17)
        auxiliary = encode({'input': 'tiny', 'client_metadata': {'request_kind': 'prewarm'}})
        self.assertEqual(self.relay(auxiliary, headers=headers)[0], 200)
        self.assertEqual(self.relay(raw, headers=headers)[0], 200)
        self.assertEqual(self.latest()[0]['relay_zstd_level'], 16)

    def test_fast_phase_does_not_bypass_the_final_upload_limit(self):
        self.enable()
        self.assertEqual(self.api('/api/settings', {'budget_bytes': 600000})[0], 200)
        raw = encode({'input': base64.b64encode(random.Random(4).randbytes(625000)).decode()})
        fast, high = [len(zstandard.ZstdCompressor(level=level).compress(raw)) for level in (1, 16)]
        before = len(self.up.requests)
        with patch('zstandard.ZstdCompressor', wraps=zstandard.ZstdCompressor) as compressor:
            status, _ = self.relay(raw, headers={'session_id': 'uncompressible-session'})
            self.assertEqual([call.kwargs['level'] for call in compressor.call_args_list], [1, 16])
        self.assertEqual(status, 413)
        self.assertEqual(len(self.up.requests), before)
        meta, _ = self.latest()
        self.assertEqual(meta['relay_error'], 'overflow_unsupported_input')
        self.assertEqual(meta['relay_auto_zstd_fast_wire_bytes'], fast)
        self.assertEqual(meta['transport_wire_bytes'], min(fast, high))
        self.assertEqual(meta['transport_zstd_level'], 16 if high < fast else 1)

    def test_fast_phase_recompresses_once_before_size_protection_and_keeps_high_phase(self):
        self.enable()
        budget = 750000
        self.assertEqual(self.api('/api/settings', {'budget_bytes': budget})[0], 200)
        # Repeat data beyond the fast compressor's window but within level 16's.
        text = base64.b64encode(random.Random(23).randbytes(500000)).decode()
        raw = encode({'input': text * 3})
        self.assertGreater(len(raw), 1_500_000)
        headers = {'session_id': 'same-request-high-compression'}
        before = len(self.up.requests)
        with patch('zstandard.ZstdCompressor', wraps=zstandard.ZstdCompressor) as compressor:
            self.assertEqual(self.relay(raw, headers=headers)[0], 200)
            self.assertEqual([call.kwargs['level'] for call in compressor.call_args_list], [1, 16])
        self.assertEqual(len(self.up.requests), before + 1)
        uploaded = self.up.requests[-1]['body']
        self.assertLess(len(uploaded), thresholds_for(budget).zstd_start)
        self.assertEqual(zstandard.ZstdDecompressor().decompress(uploaded), raw)
        meta, _ = self.latest()
        self.assertGreater(meta['relay_auto_zstd_fast_wire_bytes'], budget)
        self.assertEqual(meta['transport_zstd_level'], 16)
        self.assertEqual(meta['transport_wire_bytes'], len(uploaded))
        self.assertIsNone(meta.get('usage_override_request_bytes'))
        self.assertEqual(meta['relay_auto_zstd_next_phase'], 17)
        with patch('zstandard.ZstdCompressor', wraps=zstandard.ZstdCompressor) as compressor:
            self.assertEqual(self.relay(raw, headers=headers)[0], 200)
            compressor.assert_called_once_with(level=16)

    def test_medium_budget_skips_fast_on_each_crossing_of_the_threshold(self):
        self.enable()
        headers = {'session_id': 'medium-session'}
        for size, expected in ((223_333, []), (223_334, [16]), (225_000, [16]), (223_333, [])):
            raw = encode({'input': 'abc'}).ljust(size)
            with patch('zstandard.ZstdCompressor', wraps=zstandard.ZstdCompressor) as compressor:
                self.assertEqual(self.relay(raw, headers=headers)[0], 200)
                self.assertEqual([call.kwargs['level'] for call in compressor.call_args_list], expected)
            meta, _ = self.latest()
            self.assertEqual(meta['relay_auto_zstd_start_bytes'], 223_334)
            self.assertIsNone(meta.get('relay_auto_zstd_fast_wire_bytes'))

    def test_large_first_packet_stays_fast_when_the_wire_is_small(self):
        self.enable()
        self.assertEqual(self.api('/api/settings', {'budget_bytes': 700_000})[0], 200)
        raw = encode({'input': 'retained history ' * 100_000})
        self.assertGreater(len(raw), 1_500_000)
        for previous in (None, 1):
            with patch('zstandard.ZstdCompressor', wraps=zstandard.ZstdCompressor) as compressor:
                self.assertEqual(self.relay(raw, headers={'session_id': 'unseen-large-session'})[0], 200)
                compressor.assert_called_once_with(level=1)
            meta, _ = self.latest()
            self.assertEqual(meta['relay_auto_zstd_phase'], 1)
            self.assertEqual(meta['relay_auto_zstd_previous_phase'], previous)
            self.assertEqual(meta['relay_auto_zstd_next_phase'], 1)
            self.assertEqual(meta['relay_auto_zstd_start_bytes'], 600_000)
            self.assertNotIn('relay_auto_zstd_initial_threshold_bytes', meta)
            self.assertEqual(meta['relay_auto_zstd_budget_bytes'], 700_000)
            self.assertEqual(zstandard.ZstdDecompressor().decompress(self.up.requests[-1]['body']), raw)

    def test_large_first_packet_obeys_both_exact_wire_boundaries(self):
        self.enable()
        raw = encode({'input': random.Random(87).randbytes(550_000).hex()}).ljust(1_600_000)
        fast_bytes = len(zstandard.ZstdCompressor(level=1).compress(raw))
        for remaining, attempts, next_phase in (
            (100_001, [1], 1), (100_000, [1], 17), (50_001, [1], 17), (50_000, [1, 16], 17),
        ):
            with self.subTest(remaining=remaining):
                budget = fast_bytes + remaining
                self.assertTrue(500_000 < budget <= 1_000_000)
                self.assertEqual(self.api('/api/settings', {'budget_bytes': budget})[0], 200)
                headers = {'session_id': f'first-large-{remaining}'}
                with patch('zstandard.ZstdCompressor', wraps=zstandard.ZstdCompressor) as compressor:
                    self.assertEqual(self.relay(raw, headers=headers)[0], 200)
                    self.assertEqual([c.kwargs['level'] for c in compressor.call_args_list], attempts)
                meta, _ = self.latest()
                self.assertIsNone(meta['relay_auto_zstd_previous_phase'])
                self.assertEqual(meta['relay_auto_zstd_next_phase'], next_phase)
                self.assertLessEqual(meta['transport_wire_bytes'], fast_bytes)

    def test_reenabling_auto_uses_the_newer_small_manual_record(self):
        self.enable()
        headers = {'session_id': 'reenabled-session'}
        self.assertEqual(self.api('/api/settings', {'budget_bytes': 700000})[0], 200)
        raw = encode({'input': base64.b64encode(random.Random(12).randbytes(635000)).decode()})
        self.assertEqual(self.relay(raw, headers=headers)[0], 200)
        self.assertEqual(self.api('/api/settings', {'auto_zstd_level_enabled': False})[0], 200)
        small = encode({'input': 'small manual request ' * 100})
        self.assertEqual(self.relay(small, headers=headers)[0], 200)
        self.enable()
        self.assertEqual(self.relay(raw, headers=headers)[0], 200)
        self.assertEqual(self.latest()[0]['relay_auto_zstd_phase'], 1)
        self.assertEqual(self.latest()[0]['relay_auto_zstd_previous_phase'], 0)
        self.assertEqual(self.latest()[0]['relay_auto_zstd_next_phase'], 17)

    def test_auxiliary_and_native_compaction_dispatches_cannot_release_high_phase(self):
        from packet_inspector.request_context import NEXT_MESSAGE_PREFIX, TITLE_REQUEST_PREFIX
        self.enable()
        raw = encode({'input': base64.b64encode(random.Random(22).randbytes(280000)).decode()})
        headers = {'session_id': 'auxiliary-phase-session'}
        self.assertEqual(self.relay(raw, headers=headers)[0], 200)
        auxiliary = [
            ({'input': 'tiny', 'client_metadata': {'request_kind': kind}}, '/responses')
            for kind in ('prewarm', 'memory', 'compaction')
        ] + [
            ({'input': [{'role': 'user', 'content': prefix}]}, '/responses')
            for prefix in (NEXT_MESSAGE_PREFIX, TITLE_REQUEST_PREFIX)
        ] + [
            ({'input': json.loads(raw)['input'], 'client_metadata': {'request_kind': 'compaction'}}, '/responses'),
            ({'input': 'tiny', 'client_metadata': {'thread_source': 'session_index'}}, '/responses'),
            ({'input': 'tiny', 'client_metadata': {'codex_inspector_request_kind': 'image_analysis'}}, '/responses'),
            ({'input': 'tiny'}, '/alpha/search'),
            ({'input': 'tiny'}, '/responses/compact'),
            ({'input': 'tiny', 'client_metadata': {'request_kind': 'compaction'}}, '/reject/responses'),
        ]
        for value, path in auxiliary:
            with self.subTest(path=path, kind=value.get('client_metadata')):
                self.assertEqual(self.relay(encode(value), path=path, headers=headers)[0], 403 if 'reject' in path else 200)
                auxiliary_meta = self.latest()[0]
                self.assertNotIn('relay_auto_zstd_phase', auxiliary_meta)
                if len(encode(value)) > 300000:
                    self.assertEqual(auxiliary_meta['relay_zstd_level'], 16)
                with patch('zstandard.ZstdCompressor', wraps=zstandard.ZstdCompressor) as compressor:
                    self.assertEqual(self.relay(raw, headers=headers)[0], 200)
                    compressor.assert_called_once_with(level=16)

    def test_capture_disabled_and_policy_restart_do_not_lose_or_contaminate_phase(self):
        self.enable()
        raw = encode({'input': base64.b64encode(random.Random(23).randbytes(280000)).decode()})
        headers = {'session_id': 'uncaptured-session'}
        self.assertEqual(self.relay(raw, headers=headers)[0], 200)
        try:
            self.assertEqual(self.api('/api/settings', {'capture_enabled': False})[0], 200)
            self.server.compression_policy = CompressionPolicy(self.server.store)
            auxiliary = encode({'input': 'tiny', 'client_metadata': {'thread_source': 'session_index'}})
            self.assertEqual(self.relay(auxiliary, headers=headers)[0], 200)
            with patch('zstandard.ZstdCompressor', wraps=zstandard.ZstdCompressor) as compressor:
                self.assertEqual(self.relay(raw, headers=headers)[0], 200)
                compressor.assert_called_once_with(level=16)
        finally:
            self.assertEqual(self.api('/api/settings', {'capture_enabled': True})[0], 200)


if __name__ == '__main__':
    unittest.main()
