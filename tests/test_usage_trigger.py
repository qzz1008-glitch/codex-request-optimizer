"""Verify usage triggering without native patches, history writes or real models."""
from copy import deepcopy
from email.message import Message
import hashlib
import http.client
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import io
import json
from pathlib import Path
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / ".local" / "builddeps"))
from packet_inspector.analyzer import decode_body, encode
from packet_inspector.server import InspectorServer
from packet_inspector.token_window import TokenWindows
from packet_inspector.transport import prepare_request
from packet_inspector.usage_trigger import REPORTED_INPUT_TOKENS, TRIGGER_BYTES, UploadPrediction, UsageStream, request_prediction

USAGE = {"input_tokens": 123456, "output_tokens": 73, "total_tokens": 123529,
         "input_tokens_details": {"cached_tokens": 120000}, "future_usage": 17}
DELTA = b'data: {"type":"response.output_text.delta","delta":"unchanged"}\n\n'


def completed(usage=None):
    return {"type": "response.completed", "response": {"status": "completed", "id": "test-response",
            "output": [{"type": "message", "content": [{"type": "output_text", "text": "unchanged"}]}],
            "usage": deepcopy(USAGE if usage is None else usage)}}


def sse(value, newline=b"\n"):
    return b"data: " + json.dumps(value).encode() + newline + newline


def request_body(compressible=False, kind="turn", text_bytes=1_850_000):
    text = "x" * text_bytes if compressible else hashlib.shake_256(b"native-trigger").hexdigest(text_bytes // 2)
    return json.dumps({"model": "test", "stream": True, "input": [{"role": "user", "content": text}],
                       "client_metadata": {"x-codex-turn-metadata": json.dumps({"request_kind": kind})}}).encode()


class Response:
    def __init__(self, body, mode="text/event-stream", status=200, chunk=65536, encoding=None):
        self.body, self.chunk, self.status = io.BytesIO(body), chunk, status
        self.headers = Message()
        if mode is not None:
            self.headers["Content-Type"] = mode
        if encoding:
            self.headers["Content-Encoding"] = encoding

    def read(self, count=-1):
        return self.body.read(min(count, self.chunk) if count >= 0 else self.chunk)

    read1 = read


class UsageStreamTests(unittest.TestCase):
    def test_split_bom_and_json_media_types_work_without_version_specific_handling(self):
        bom = b"\xef\xbb\xbf"
        for rewrite in (False, True):
            for mode, payload in ((None, bom + sse(completed())),
                                  (None, bom + json.dumps(completed()["response"]).encode()),
                                  ("application/response+json", json.dumps(completed()["response"]).encode())):
                with self.subTest(rewrite=rewrite, mode=mode):
                    records = []
                    stream = UsageStream(Response(payload, mode=mode, chunk=1), lambda **v: records.append(v), rewrite=rewrite)
                    output = b"".join(stream.chunks())
                    if not rewrite:
                        self.assertEqual(output, payload)
                    self.assertEqual(len(records), 1)
                    self.assertEqual(records[0]["upstream_usage"], USAGE)

    def test_observation_preserves_every_chunk_and_does_not_delay_json_or_sse(self):
        for mode, payload in (("text/event-stream", DELTA + sse(completed())),
                              ("application/json", json.dumps(completed()["response"]).encode()),
                              (None, DELTA + sse(completed()))):
            with self.subTest(mode=mode):
                records = []
                response = Response(payload, mode=mode, chunk=7)
                stream = UsageStream(response, lambda **v: records.append(v), rewrite=False)
                chunks = stream.chunks()
                self.assertEqual(next(chunks), payload[:7])
                self.assertEqual(response.body.tell(), 7)
                self.assertEqual(payload[:7] + b"".join(chunks), payload)
                self.assertEqual(records, [{"upstream_usage": USAGE}])

    def test_observation_recovers_after_oversized_frames_and_ignores_unknown_events(self):
        payload = sse({"type": "future.event", "value": "x" * 5000}) + sse(completed())
        records = []
        with patch("packet_inspector.usage_trigger.MAX_EVENT_BYTES", 1000):
            stream = UsageStream(Response(payload, chunk=71), lambda **v: records.append(v), rewrite=False)
            self.assertEqual(b"".join(stream.chunks()), payload)
        self.assertEqual(records, [{"upstream_usage": USAGE}])

    def transform(self, body, **fields):
        records = []
        stream = UsageStream(Response(body, **fields), lambda **v: records.append(v))
        return b"".join(stream.chunks()), records

    def test_sse_changes_only_terminal_usage_across_read_and_crlf_boundaries(self):
        for chunk in (1, 2, 3, 7, 65536):
            for newline in (b"\n", b"\r\n"):
                terminal = b"id: keep" + newline + sse(completed(), newline)
                output, records = self.transform(DELTA + terminal, chunk=chunk)
                self.assertTrue(output.startswith(DELTA + b"id: keep" + newline))
                data = output[len(DELTA):].split(b"data: ", 1)[1].strip()
                result = json.loads(data)
                expected = completed()
                expected["response"]["usage"].update(input_tokens=REPORTED_INPUT_TOKENS,
                                                      total_tokens=REPORTED_INPUT_TOKENS + USAGE["output_tokens"])
                self.assertEqual(result, expected)
                self.assertEqual(records[0]["upstream_usage"], USAGE)
                self.assertTrue(records[0]["usage_override_applied"])

    def test_json_preserves_outputs_and_records_original(self):
        value = completed()["response"]
        output, records = self.transform(json.dumps(value).encode(), mode="application/json")
        result = json.loads(output)
        self.assertEqual(result["output"], value["output"])
        self.assertEqual(result["usage"]["input_tokens"], REPORTED_INPUT_TOKENS)
        self.assertEqual(records[0]["upstream_usage"], USAGE)

    def test_missing_content_type_still_rewrites_native_sse_and_json(self):
        for chunk in (1, 7, 65536):
            output, records = self.transform(DELTA + sse(completed()), mode=None, chunk=chunk)
            self.assertTrue(output.startswith(DELTA))
            result = json.loads(output[len(DELTA):].split(b"data: ", 1)[1].strip())
            self.assertEqual(result["response"]["usage"]["input_tokens"], REPORTED_INPUT_TOKENS)
            self.assertEqual(records[0]["upstream_usage"], USAGE)
            output, records = self.transform(json.dumps(completed()["response"]).encode(), mode=None, chunk=chunk)
            self.assertEqual(json.loads(output)["usage"]["input_tokens"], REPORTED_INPUT_TOKENS)
            self.assertEqual(records[0]["upstream_usage"], USAGE)

    def test_invalid_missing_or_failed_usage_is_not_invented(self):
        for usage in ({}, {"input_tokens": True, "output_tokens": 2, "total_tokens": 3}):
            raw = sse(completed(usage))
            self.assertEqual(self.transform(raw), (raw, []))
        value = completed(); value["response"]["status"] = "incomplete"
        raw = sse(value)
        self.assertEqual(self.transform(raw), (raw, []))
        for raw in (b"data: invalid\n\n", b"data: [DONE]\n\n", b": heartbeat\n\n"):
            self.assertEqual(self.transform(raw), (raw, []))

    def test_large_events_pass_through_without_disabling_later_completion(self):
        large = sse({"type": "response.output_text.delta", "delta": "x" * 4096})
        with patch("packet_inspector.usage_trigger.MAX_EVENT_BYTES", 768):
            result, records = self.transform(large + sse(completed()), chunk=101)
        self.assertTrue(result.startswith(large))
        self.assertTrue(records[0]["usage_override_applied"])

    def test_large_window_signal_also_applies_above_the_old_500k_floor(self):
        usage = {**USAGE, "input_tokens": 600_000, "total_tokens": 600_073}
        result, records = self.transform(sse(completed(usage)))
        reported = json.loads(result.split(b"data: ", 1)[1])["response"]["usage"]
        self.assertEqual(reported, {**usage, "input_tokens": 9_999_999, "total_tokens": 10_000_072})
        self.assertEqual(records[0]["upstream_usage"], usage)
        self.assertEqual(records[0]["reported_usage"], reported)
        self.assertTrue(records[0]["usage_override_applied"])

    def test_high_usage_is_never_lowered(self):
        for inputs in (REPORTED_INPUT_TOKENS, REPORTED_INPUT_TOKENS + 1):
            usage = {**USAGE, "input_tokens": inputs, "total_tokens": inputs + USAGE["output_tokens"]}
            raw = sse(completed(usage))
            result, records = self.transform(raw)
            self.assertEqual(result, raw)
            self.assertFalse(records[0]["usage_override_applied"])

    def test_encoded_or_error_responses_remain_byte_exact(self):
        raw = sse(completed())
        for fields in ({"encoding": "gzip"}, {"status": 400}, {"mode": "text/plain"}):
            self.assertEqual(self.transform(raw, **fields), (raw, []))

    def test_threshold_uses_encoded_wire_size_and_excludes_native_compaction(self):
        body = request_body(compressible=True)
        wire, _ = prepare_request(body, {}, "POST", "/responses", "zstd")
        self.assertGreater(len(body), 1000000)
        self.assertLess(len(wire), TRIGGER_BYTES)
        self.assertFalse(request_prediction(body, {}, "POST", "/responses", len(wire)).direct)
        self.assertEqual(TRIGGER_BYTES, 970_000)
        self.assertTrue(request_prediction(body, {}, "POST", "/responses", 1000000).direct)
        self.assertIsNone(request_prediction(request_body(kind="compaction"), {}, "POST", "/responses", 1000000))
        self.assertIsNone(request_prediction(body, {}, "POST", "/responses/compact", 1000000))

    def test_prediction_boundaries_use_the_configured_budget(self):
        args = (request_body(text_bytes=32), {}, "POST", "/responses")
        for budget, threshold in (
                (50_001, 45_001), (100_000, 90_000), (150_000, 135_000),
                (200_000, 180_000), (300_000, 270_000), (400_000, 370_000),
                (500_000, 470_000), (500_001, 470_001), (700_000, 670_000),
                (1_000_000, 970_000), (2_000_000, 1_970_000)):
            with self.subTest(budget=budget):
                self.assertFalse(request_prediction(*args, threshold - 1, budget).direct)
                self.assertTrue(request_prediction(*args, threshold, budget).direct)

    def test_trend_reserves_one_percent_only_inside_the_window(self):
        for projected, step, signal, threshold in (
            (959_999, 90_000, False, None),
            (960_000, 90_000, True, 960_000),
            (960_000, 29_999, False, 960_001),
            (968_999, 21_000, False, 969_000),
            (969_000, 21_000, True, 969_000),
            (970_000, 19_999, False, 970_001),
            (979_999, 0, False, 980_000),
            (980_000, 0, True, 980_000),
        ):
            with self.subTest(projected=projected, step=step):
                calls = []
                def history():
                    calls.append(True)
                    return (step,) * 3
                prediction = UploadPrediction(projected - 100, 1_000_000, recent_steps=history)
                prediction.output_bytes = 100
                triggered, fields = prediction.finish({})
                self.assertEqual(triggered, signal)
                self.assertEqual(bool(calls), 960_000 <= projected < 980_000)
                if threshold is not None:
                    self.assertEqual(prediction.threshold, threshold)
                if signal:
                    self.assertEqual(fields["usage_override_trigger_bytes"], threshold)

    def test_accelerating_outputs_and_insufficient_history(self):
        # Recent growth jumped after two small turns. The three-turn average alone misses it.
        p = UploadPrediction(949_529, 1_000_000, recent_steps=lambda: (31_932, 5_355, 9_790))
        p.output_bytes = 26_279
        signal, fields = p.finish({})
        self.assertTrue(signal)
        self.assertEqual(fields["predicted_wire_bytes"], 975_808)
        self.assertEqual(fields["predicted_growth_bytes"], 29_106)
        self.assertEqual(fields["predicted_following_wire_bytes"], 1_004_914)
        self.assertEqual(fields["prediction_target_bytes"], 990_000)
        self.assertEqual(fields["usage_override_trigger_bytes"], 960_894)
        self.assertEqual(fields["usage_override_reason"], "trend")
        for projected in (969_999, 970_000):
            p = UploadPrediction(projected, 1_000_000, recent_steps=lambda: ())
            signal, fields = p.finish({})
            self.assertEqual(signal, projected >= 970_000)
            self.assertNotIn("predicted_growth_bytes", fields)
            self.assertEqual(fields["prediction_threshold_bytes"], 970_000)

    def test_small_budget_and_upper_bound_never_need_a_history_lookup(self):
        for budget, bound in ((100_000, 90_000), (200_000, 180_000), (1_000_000, 980_000)):
            p = UploadPrediction(bound, budget, recent_steps=lambda: self.fail("unneeded history"))
            self.assertTrue(p.direct)
            with patch("packet_inspector.usage_trigger.encode", side_effect=AssertionError):
                p.observe({"type": "message"})
                signal, fields = p.finish(completed()["response"])
            self.assertTrue(signal)
            self.assertEqual(fields["usage_override_trigger_bytes"], bound)

    def test_step_from_response_and_tool_allowance_counts_once(self):
        item = {"type": "function_call", "name": "probe", "arguments": "{}"}
        current = 965_000 - len(encode(item)) - 1 - 800
        prediction = UploadPrediction(current, 1_000_000, recent_steps=lambda: (25_000,) * 3)
        prediction.observe(item)
        signal, fields = prediction.finish({"output": [item]})
        self.assertTrue(signal)
        self.assertEqual(fields["predicted_wire_bytes"], 965_000)
        self.assertEqual(fields["predicted_following_wire_bytes"], 990_000)
        self.assertEqual(fields["prediction_threshold_bytes"], 965_000)
        self.assertEqual(fields["usage_override_reason"], "trend")

    def test_oversized_auxiliary_requests_never_signal_compaction(self):
        for kind in ("prewarm", "memory", "compaction"):
            with self.subTest(kind=kind):
                self.assertIsNone(request_prediction(request_body(kind=kind, text_bytes=32), {},
                                               "POST", "/responses", 100_001, 100_000))
        body = request_body(text_bytes=32)
        self.assertIsNone(request_prediction(body, {}, "POST", "/alpha/search", 100_001, 100_000))
        headers = {"x-codex-turn-metadata": '{"thread_source":"thread_title"}'}
        self.assertIsNone(request_prediction(body, headers, "POST", "/responses", 100_001, 100_000))

    def test_prediction_counts_completed_items_once_with_or_without_terminal_output(self):
        items = [{"type": "reasoning", "encrypted_content": "test" * 500},
                 {"type": "custom_tool_call", "call_id": "a", "input": "run"},
                 {"type": "function_call", "call_id": "b", "arguments": "{}"}]
        growth = len(json.dumps(items, separators=(",", ":")).encode()) - 1
        for done, terminal in ((3, False), (3, True), (1, True), (0, True)):
            with self.subTest(done=done, terminal=terminal):
                end = completed()
                end["response"]["output"] = items if terminal else []
                prefix = b"".join(sse({"type": "response.output_item.done", "output_index": i, "item": item})
                                  for i, item in enumerate(items[:done]))
                for gap in (0, 1):
                    current = 90_000 - growth - 1600 - gap
                    fields = {}
                    stream = UsageStream(Response(prefix + sse(end), chunk=7), fields.update,
                                         prediction=UploadPrediction(current, 100_000))
                    data = b"".join(stream.chunks())
                    self.assertEqual(fields["upstream_usage"], USAGE)
                    self.assertEqual(fields["predicted_wire_bytes"], 90_000 - gap)
                    self.assertEqual(fields["predicted_tool_reserve_bytes"], 1600)
                    self.assertTrue(data.startswith(prefix))
                    if gap:
                        self.assertEqual(data, prefix + sse(end))
                        self.assertNotIn("usage_override_request_bytes", fields)
                    else:
                        self.assertTrue(fields["usage_override_applied"])
                        self.assertEqual(fields["usage_override_reason"], "next")
                        self.assertEqual(fields["usage_override_request_bytes"], current)

    def test_json_output_can_trigger_from_a_small_request_but_never_on_failure(self):
        for status in ("completed", "failed", "incomplete"):
            response = completed()["response"]
            response.update(status=status, output=[{"type": "message", "content": "x" * 90_000}])
            raw = json.dumps(response).encode()
            fields = {}
            stream = UsageStream(Response(raw, mode="application/json"), fields.update,
                                 prediction=UploadPrediction(900, 100_000))
            data = b"".join(stream.chunks())
            if status == "completed":
                self.assertEqual(json.loads(data)["usage"]["input_tokens"], REPORTED_INPUT_TOKENS)
                self.assertEqual(fields["usage_override_reason"], "next")
            else:
                self.assertEqual(data, raw)
                self.assertFalse(fields)

    def test_direct_trigger_skips_estimation_and_tool_allowance_is_capped(self):
        high = UploadPrediction(970_000, 1_000_000, zstd_level=16)
        with patch("packet_inspector.usage_trigger.encode", side_effect=AssertionError):
            high.observe({"type": "function_call"})
            signal, fields = high.finish(completed()["response"])
        self.assertTrue(signal)
        self.assertEqual(fields["usage_override_reason"], "current")
        small = UploadPrediction(50_000, 100_000)
        signal, fields = small.finish({"output": [{"type": "function_call"}] * 30})
        self.assertFalse(signal)
        self.assertEqual(fields["predicted_tool_reserve_bytes"], 5000)

    def test_prediction_uses_same_level_at_small_budget_boundary(self):
        import zstandard
        item = {"type": "reasoning", "encrypted_content": hashlib.shake_256(b"estimate").hexdigest(5000)}
        for level in range(1, 23):
            growth = 1 + len(zstandard.ZstdCompressor(level=level).compress(encode(item)))
            for gap in (0, 1):
                with self.subTest(level=level, gap=gap):
                    prediction = UploadPrediction(90_000 - growth - gap, 100_000, zstd_level=level)
                    prediction.observe(item)
                    signal, fields = prediction.finish({"output": [item]})
                    self.assertEqual(fields["predicted_wire_bytes"], 90_000 - gap)
                    self.assertEqual(signal, gap == 0)

    def test_missing_original_usage_never_displays_client_override(self):
        reader = TokenWindows()
        packet = {"usage_override_applied": True, "upstream_usage": {"input_tokens": "invalid"}}
        with patch.object(reader, "lookup", return_value={"state": "available", "input_tokens": REPORTED_INPUT_TOKENS}):
            self.assertEqual(reader.lookup_ready(packet), {"state": "unavailable"})


class Upstream(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_POST(self):
        raw = self.rfile.read(int(self.headers["Content-Length"]))
        body = decode_body(raw, self.headers.get("Content-Encoding", "identity"))
        self.server.requests.append((body, self.headers.get("Accept-Encoding")))
        response = completed()
        if hasattr(self.server, "output_items"):
            response["response"]["output"] = self.server.output_items
        if b'"compaction_trigger"' in body:
            response["response"]["output"] = [{"type": "compaction", "encrypted_content": "opaque"}]
        output = DELTA + sse(response)
        self.send_response(200)
        if self.headers.get("X-Test-Missing-Type") != "1":
            self.send_header("Content-Type", "text/event-stream")
        self.send_header("Content-Length", str(len(output)))
        self.send_header("ETag", '"old-body"')
        self.end_headers()
        self.wfile.write(DELTA); self.wfile.flush()
        if self.headers.get("X-Test-Hold") == "1":
            self.server.release.wait(10)
        self.wfile.write(output[len(DELTA):]); self.wfile.flush()


class UsageRelayTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        config = self.root / "config.toml"; config.write_text('model="test"', encoding="utf8")
        self.up = ThreadingHTTPServer(("127.0.0.1", 0), Upstream)
        self.up.requests, self.up.release = [], threading.Event()
        self.server = InspectorServer(("127.0.0.1", 0), self.root / "data", config,
                                      "http://127.0.0.1:" + str(self.up.server_port))
        self.server.settings["packet_size_protection_enabled"] = True
        self.original_config = config.read_bytes()
        for server in (self.server, self.up):
            # Join handlers before deleting SQLite fixture files on Windows.
            server.daemon_threads = False
            threading.Thread(target=server.serve_forever, daemon=True).start()

    def tearDown(self):
        self.up.release.set()
        for server in (self.server, self.up):
            server.shutdown(); server.server_close()
        self.assertEqual((self.root / "config.toml").read_bytes(), self.original_config)
        self.temp.cleanup()

    def post(self, body, headers=None):
        # High compression on shared Windows runners can exceed 15 seconds.
        # These fixtures verify usage semantics rather than request latency.
        client = http.client.HTTPConnection("127.0.0.1", self.server.port, timeout=60)
        client.request("POST", "/relay/" + self.server.settings["relay_token"] + "/responses", body,
                       {"Content-Type": "application/json", "session_id": "usage-test", **(headers or {})})
        return client, client.getresponse()

    def api(self, value=None):
        client = http.client.HTTPConnection("127.0.0.1", self.server.port, timeout=15)
        try:
            client.request("GET" if value is None else "POST", "/api/status" if value is None else "/api/settings",
                           None if value is None else json.dumps(value), {"Content-Type": "application/json"})
            response = client.getresponse()
            return response.status, json.loads(response.read())
        finally:
            client.close()

    def test_one_switch_persists_both_protections_and_derives_the_threshold(self):
        for enabled, budget, threshold in ((False, 1_000_000, 970_000), (True, 700_000, 670_000),
                                           (True, 200_000, 180_000), (True, 950_000, 920_000)):
            status, result = self.api({"packet_size_protection_enabled": enabled, "budget_bytes": budget})
            self.assertEqual(status, 200)
            for key in ("packet_size_protection_enabled", "overflow_compaction_enabled", "native_compact_trigger_enabled"):
                self.assertEqual(result[key], enabled)
            self.assertEqual(result["native_compact_trigger_bytes"], threshold)
            saved = json.loads(self.server.settings_path.read_text(encoding="utf8"))
            self.assertEqual(saved["packet_size_protection_enabled"], enabled)
            self.assertEqual(saved["budget_bytes"], budget)
            self.assertNotIn("overflow_compaction_enabled", saved)
            self.assertNotIn("native_compact_trigger_enabled", saved)

    def test_custom_budget_takes_effect_on_next_request_and_disable_stops_both(self):
        body = request_body(text_bytes=1_324_000)
        for budget, enabled, expected_input in ((700000, True, REPORTED_INPUT_TOKENS), (800000, True, USAGE["input_tokens"]),
                                               (600000, False, USAGE["input_tokens"])):
            self.assertEqual(self.api({"packet_size_protection_enabled": enabled, "budget_bytes": budget})[0], 200)
            client, response = self.post(body)
            try:
                payload = response.read()
                value = json.loads(payload[len(DELTA):].split(b"data: ", 1)[1].strip())
                self.assertEqual(value["response"]["usage"]["input_tokens"], expected_input)
            finally:
                client.close()
            self.assertEqual(self.up.requests[-1][0], body)

    def test_small_budget_prediction_respects_automatic_and_fixed_modes(self):
        import zstandard
        self.server.settings["auto_detect_providers"] = True
        small = request_body(text_bytes=69_000).ljust(69_999)
        original_80k = request_body(text_bytes=79_000).ljust(80_000)
        # These compress to about 85 KB and 93 KB, on opposite sides of prediction.
        medium = request_body(text_bytes=168_000)
        large = request_body(text_bytes=182_000)
        samples = ((True, small, [16], False), (True, original_80k, [16], False),
                   (True, medium, [16], False), (True, large, [16], True),
                   (True, small, [16], False), (True, large, [16], True),
                   (False, large, [1], True), (False, medium, [1], False))
        for auto, raw, attempts, predicted in samples:
            with self.subTest(auto=auto, size=len(raw)), patch(
                    "zstandard.ZstdCompressor", wraps=zstandard.ZstdCompressor) as compressor:
                status, settings = self.api({"auto_zstd_level_enabled": auto, "budget_bytes": 100_000, "zstd_level": 1})
                self.assertEqual(status, 200)
                self.assertEqual(settings["native_compact_trigger_bytes"], 90_000)
                client, response = self.post(raw)
                try:
                    self.assertEqual(response.status, 200)
                    result = json.loads(response.read()[len(DELTA):].split(b"data: ", 1)[1].strip())
                finally:
                    client.close()
                self.assertEqual([call.kwargs["level"] for call in compressor.call_args_list], attempts)
                self.assertEqual(self.up.requests[-1][0], raw)
                meta = self.server.store.list(limit=1)[0]
                if auto:
                    self.assertEqual(meta["transport_zstd_level"], 16)
                    self.assertIsNone(meta.get("relay_auto_zstd_fast_wire_bytes"))
                if not predicted:
                    self.assertIsNone(meta.get("usage_override_request_bytes"))
                self.assertEqual(meta.get("usage_override_applied", False), predicted)
                self.assertEqual(meta["transport_wire_bytes"] >= 90_000, predicted)
                expected = REPORTED_INPUT_TOKENS if predicted else USAGE["input_tokens"]
                self.assertEqual(result["response"]["usage"]["input_tokens"], expected)

    def test_prediction_uses_smaller_same_request_encoding_and_preserves_high_phase(self):
        import base64
        import random
        import zstandard
        rng = random.Random(19)
        a, b = (base64.b64encode(rng.randbytes(300000)).decode() for _ in range(2))
        body = json.dumps({'input': a + b + a}).encode()
        fast_size = len(zstandard.ZstdCompressor(level=1).compress(body))
        high_size = len(zstandard.ZstdCompressor(level=16).compress(body))
        budget = fast_size + 50000  # The fast pass is at the high-level retry threshold.
        self.assertLess(high_size, fast_size)
        self.assertEqual(self.api({'auto_zstd_level_enabled': True, 'budget_bytes': budget})[0], 200)
        self.server.settings['auto_detect_providers'] = True
        below_prediction = json.dumps({'input': base64.b64encode(rng.randbytes(880000)).decode()}).encode()
        still_large = json.dumps({'input': base64.b64encode(rng.randbytes(940000)).decode()}).encode()
        large_sizes = {level: len(zstandard.ZstdCompressor(level=level).compress(still_large)) for level in (1, 16)}
        self.assertGreaterEqual(min(large_sizes.values()), fast_size)
        self.assertLessEqual(max(large_sizes.values()), budget)
        selected_level = min(large_sizes, key=large_sizes.__getitem__)
        real_tokens = USAGE['input_tokens']
        samples = ((b'{"input":"initial small context"}', 0, [], None, real_tokens),
                   (body, 1, [1, 16], 16, real_tokens),
                   (body, 17, [16], 16, real_tokens),
                   (below_prediction, 17, [16], 16, real_tokens),
                   (still_large, 17, [16], 16, REPORTED_INPUT_TOKENS),
                   (b'{"input":"native compacted context"}', 0, [], None, real_tokens),
                   (still_large, 1, [1, 16], selected_level,
                    REPORTED_INPUT_TOKENS if selected_level == 16 else real_tokens))
        for raw, phase, attempts, level, tokens in samples:
            with self.subTest(phase=phase, tokens=tokens), patch('zstandard.ZstdCompressor', wraps=zstandard.ZstdCompressor) as compressor:
                client, response = self.post(raw)
                try:
                    self.assertEqual(response.status, 200)
                    value = json.loads(response.read()[len(DELTA):].split(b'data: ', 1)[1].strip())
                    self.assertEqual(value['response']['usage']['input_tokens'], tokens)
                finally:
                    client.close()
                self.assertEqual([call.kwargs['level'] for call in compressor.call_args_list], attempts)
                meta = self.server.store.list(limit=1)[0]
                self.assertEqual(meta['relay_auto_zstd_phase'], phase)
                self.assertEqual(meta['relay_auto_zstd_next_phase'], 17 if phase else 0)
                self.assertEqual(meta['transport_zstd_level'], level)
                self.assertEqual(meta['relay_zstd_level'], level)
                if tokens != real_tokens:
                    self.assertTrue(meta['usage_override_applied'])
                    self.assertEqual(meta['upstream_usage'], USAGE)
                    self.assertEqual(meta['usage_override_request_bytes'], large_sizes[level])
                else:
                    self.assertNotIn('usage_override_request_bytes', meta)
                self.assertFalse(meta.get('overflow_compaction_calls'))
                self.assertEqual(self.up.requests[-1][0], raw)

    def test_predicts_with_actual_output_compressibility_in_manual_and_auto_high_modes(self):
        import zstandard
        raw = request_body(text_bytes=100_000)
        dense = hashlib.shake_256(b"test-output").hexdigest(50_000)
        for auto, setting in ((False, 1), (False, 7), (False, 22), (True, 3)):
            level = 16 if auto else setting
            for output, expected in ((dense, True), ("x" * len(dense), False)):
                with self.subTest(auto=auto, level=level, should_signal=expected):
                    self.server.settings.update(auto_detect_providers=True, budget_bytes=100_000,
                                                auto_zstd_level_enabled=auto, zstd_level=setting)
                    self.up.output_items = [{"type": "reasoning", "encrypted_content": output}]
                    client, reply = self.post(raw)
                    try:
                        data = json.loads(reply.read()[len(DELTA):].split(b"data: ", 1)[1].strip())["response"]
                    finally:
                        client.close()
                    packet = self.server.store.list(limit=1)[0]
                    self.assertLess(packet["transport_wire_bytes"], 90_000)
                    self.assertEqual(packet["transport_zstd_level"], level)
                    growth = len(zstandard.ZstdCompressor(level=level).compress(encode(self.up.output_items[0]))) + 1
                    self.assertEqual(packet["predicted_wire_bytes"], packet["transport_wire_bytes"] + growth)
                    self.assertEqual(packet["predicted_wire_bytes"] >= 90_000, expected)
                    self.assertEqual(packet["upstream_usage"], USAGE)
                    self.assertEqual(data["output"], self.up.output_items)
                    self.assertEqual(data["usage"]["input_tokens"],
                                     REPORTED_INPUT_TOKENS if expected else USAGE["input_tokens"])
                    self.assertEqual(packet.get("usage_override_reason"), "next" if expected else None)

    def test_small_request_large_output_uses_request_level_even_if_settings_change(self):
        import zstandard
        self.server.settings.update(auto_detect_providers=True, budget_bytes=100_000,
                                    auto_zstd_level_enabled=True, zstd_level=3)
        item = {"type": "reasoning", "encrypted_content": hashlib.shake_256(b"long-output").hexdigest(90_000)}
        self.up.output_items = [item]
        client, reply = self.post(request_body(text_bytes=8_000), {"X-Test-Hold": "1"})
        try:
            self.server.settings.update(auto_zstd_level_enabled=False, zstd_level=1)
            self.up.release.set()
            response = json.loads(reply.read()[len(DELTA):].split(b"data: ", 1)[1].strip())["response"]
        finally:
            client.close()
        packet = self.server.store.list(limit=1)[0]
        self.assertLess(packet["transport_wire_bytes"], 5_000)
        self.assertEqual(packet["transport_zstd_level"], 16)
        growth = 1 + len(zstandard.ZstdCompressor(level=16).compress(encode(item)))
        self.assertEqual(packet["predicted_wire_bytes"], packet["transport_wire_bytes"] + growth)
        self.assertEqual(packet["usage_override_reason"], "next")
        self.assertEqual(response["usage"]["input_tokens"], REPORTED_INPUT_TOKENS)

    def test_manual_prediction_for_preserved_native_zstd_uses_configured_level(self):
        import zstandard
        self.server.settings.update(auto_detect_providers=True, budget_bytes=100_000,
                                    auto_zstd_level_enabled=False, zstd_level=8)
        compressor = zstandard.ZstdCompressor(level=8)
        body = compressor.compress(request_body(text_bytes=100_000))
        item = {"type": "reasoning", "encrypted_content": hashlib.shake_256(b"native").hexdigest(50_000)}
        self.up.output_items = [item]
        client, reply = self.post(body, {"Content-Encoding": "zstd"})
        try:
            self.assertEqual(reply.status, 200)
            reply.read()
        finally:
            client.close()
        packet = self.server.store.list(limit=1)[0]
        self.assertIsNone(packet["transport_zstd_level"])
        self.assertEqual(packet["predicted_wire_bytes"], len(body) + 1 + len(compressor.compress(encode(item))))

    def test_auto_uncompressed_and_fast_pass_ignore_large_outputs(self):
        self.server.settings.update(auto_detect_providers=True, auto_zstd_level_enabled=True)
        self.up.output_items = [{"type": "reasoning",
                                 "encrypted_content": hashlib.shake_256(b"large").hexdigest(950_000)}]
        for length, level in ((100_000, None), (1_200_000, 1)):
            client, reply = self.post(request_body(text_bytes=length))
            try:
                response = json.loads(reply.read()[len(DELTA):].split(b"data: ", 1)[1].strip())["response"]
            finally:
                client.close()
            packet = self.server.store.list(limit=1)[0]
            self.assertEqual(packet["transport_zstd_level"], level)
            self.assertEqual(response["usage"], USAGE)
            self.assertNotIn("predicted_wire_bytes", packet)

    def test_relay_uses_recent_wire_sizes_with_or_without_request_details(self):
        self.server.settings.update(auto_detect_providers=True, auto_zstd_level_enabled=False,
                                    zstd_level=1, budget_bytes=1_000_000)
        self.up.output_items = []
        for thread, details, lengths, signal in (
            ("fast-growth", 0, (1_640_000, 1_740_000, 1_840_000, 1_925_000), True),
            ("slow-growth", 20, (1_910_000, 1_920_000, 1_930_000, 1_940_000), False),
        ):
            self.server.store.max_detail_count = details
            for size in lengths:
                client, reply = self.post(request_body(text_bytes=size), {"session_id": thread})
                try:
                    self.assertEqual(reply.status, 200)
                    response = json.loads(reply.read()[len(DELTA):].split(b"data: ", 1)[1].strip())["response"]
                finally:
                    client.close()
            packet = self.server.store.list(limit=1)[0]
            self.assertEqual(packet["prediction_threshold_bytes"], 960_000 if signal else 980_000)
            self.assertEqual(packet["predicted_following_wire_bytes"] >= 1_000_000, signal)
            self.assertEqual(packet["predicted_wire_bytes"] < 970_000, signal)
            self.assertEqual(packet["upstream_usage"], USAGE)
            self.assertEqual(response["usage"]["input_tokens"],
                             REPORTED_INPUT_TOKENS if signal else USAGE["input_tokens"])

    def test_fixed_mode_signals_on_first_overflow_and_on_reuse(self):
        from tests.test_overflow_compaction import message
        self.assertEqual(self.api({"packet_size_protection_enabled": True, "budget_bytes": 700000})[0], 200)
        items = [message(i, 134000) for i in range(18)]
        for cached in (False, True):
            body = json.dumps({"model": "test", "stream": True, "input": items,
                               "client_metadata": {"x-codex-turn-metadata": '{"request_kind":"turn"}'}}).encode()
            client, response = self.post(body, {"X-Test-Missing-Type": "1"})
            try:
                self.assertEqual(response.status, 200)
                value = json.loads(response.read()[len(DELTA):].split(b"data: ", 1)[1].strip())
                self.assertEqual(value["response"]["usage"]["input_tokens"], REPORTED_INPUT_TOKENS)
            finally:
                client.close()
            packet = self.server.store.list(limit=1)[0]
            self.assertGreater(packet["overflow_original_wire_bytes"], 700000)
            final = packet["overflow_final_wire_bytes"]
            self.assertLessEqual(final, 700000)
            self.assertLess(final, 650000)
            self.assertEqual(packet["overflow_cache_hit"], cached)
            self.assertEqual(packet["overflow_compaction_calls"] > 0, not cached)
            self.assertEqual(packet["usage_override_request_bytes"], packet["overflow_original_wire_bytes"])
            self.assertEqual(packet["usage_override_trigger_bytes"], 680000)
            self.assertTrue(packet["usage_override_applied"])
            self.assertEqual(packet["upstream_usage"], USAGE)
            items.append(message("next", 100))

    def test_auto_overflow_signals_immediately_then_native_compacts_the_whole_rebuilt_input(self):
        from tests.test_overflow_compaction import make_body, message, native_body
        self.server.settings["auto_detect_providers"] = True
        self.assertEqual(self.api({"auto_zstd_level_enabled": True, "budget_bytes": 100_000})[0], 200)
        history = [message(i, 30_000) for i in range(8)]
        answer = message("answer", 200)
        for native, body in ((False, make_body(history)), (True, native_body([*history, answer]))):
            client, response = self.post(body)
            try:
                self.assertEqual(response.status, 200)
                value = json.loads(response.read()[len(DELTA):].split(b"data: ", 1)[1].strip())
            finally:
                client.close()
            packet = self.server.store.list(limit=1)[0]
            self.assertGreater(packet["overflow_original_wire_bytes"], 100_000)
            self.assertLessEqual(packet["overflow_final_wire_bytes"], 100_000)
            self.assertEqual(packet["overflow_cache_hit"], native)
            self.assertEqual(bool(packet["overflow_compaction_calls"]), not native)
            self.assertEqual(bool(packet.get("usage_override_applied")), not native)
            forwarded = json.loads(self.up.requests[-1][0])["input"]
            tokens = value["response"]["usage"]["input_tokens"]
            if not native:
                self.assertEqual(tokens, REPORTED_INPUT_TOKENS)
                self.assertEqual(packet["usage_override_trigger_bytes"], 90_000)
                self.assertEqual(packet["usage_override_request_bytes"], packet["overflow_original_wire_bytes"])
                self.assertLess(packet["overflow_final_wire_bytes"], 90_000)
                self.assertEqual(packet["upstream_usage"], USAGE)
                rebuilt = forwarded
            else:
                self.assertEqual(tokens, USAGE["input_tokens"])
                self.assertNotIn("usage_override_request_bytes", packet)
                self.assertEqual(forwarded, [*rebuilt, answer, {"type": "compaction_trigger"}])

    def test_native_overflow_without_cache_does_not_signal_itself(self):
        from tests.test_overflow_compaction import message, native_body
        self.server.settings.update(budget_bytes=100_000, auto_detect_providers=False)
        history = [message(i, 9000) for i in range(12)]
        client, response = self.post(native_body(history))
        try:
            self.assertEqual(response.status, 200)
            value = json.loads(response.read()[len(DELTA):].split(b"data: ", 1)[1].strip())
        finally:
            client.close()
        packet = self.server.store.list(limit=1)[0]
        self.assertEqual(packet["overflow_compaction_calls"], 1)
        self.assertLessEqual(packet["overflow_final_wire_bytes"], 100_000)
        self.assertNotIn("usage_override_request_bytes", packet)
        self.assertEqual(value["response"]["usage"], USAGE)
        self.assertEqual(len(self.up.requests), 2)
        prefix, final = [json.loads(body)["input"] for body, _ in self.up.requests]
        self.assertEqual(prefix[:-1] + final[1:-1], history)
        self.assertEqual(final[0]["type"], "compaction")
        self.assertEqual(final[-1]["type"], "compaction_trigger")

    def test_invalid_combined_settings_are_atomic(self):
        before = dict(self.server.settings)
        saved = self.server.settings_path.read_bytes()
        for data in ({"packet_size_protection_enabled": "true"},
                     {"packet_size_protection_enabled": False, "budget_bytes": 50000},
                     {"packet_size_protection_enabled": False, "budget_bytes": True},
                     {"budget_bytes": 700000.5}, {"budget_bytes": 134217729},
                     {"packet_size_protection_enabled": False, "native_compact_trigger_enabled": True}):
            self.assertEqual(self.api(data)[0], 400)
            self.assertEqual(self.server.settings, before)
            self.assertEqual(self.server.settings_path.read_bytes(), saved)

    def test_activation_reloads_latest_legacy_settings_and_persists_one_switch(self):
        self.api({"packet_size_protection_enabled": False})
        saved = json.loads(self.server.settings_path.read_text(encoding="utf8"))
        saved.pop("packet_size_protection_enabled")
        saved.update(overflow_compaction_enabled=False, native_compact_trigger_enabled=True, budget_bytes=720000)
        self.server.settings_path.write_text(json.dumps(saved), encoding="utf8")
        with patch.object(self.server, "sync_providers"):
            self.server.worker_control({"action": "activate", "maintenance": False})
        self.assertTrue(self.server.settings["packet_size_protection_enabled"])
        self.assertEqual(self.server.status()["native_compact_trigger_bytes"], 690000)
        saved = json.loads(self.server.settings_path.read_text(encoding="utf8"))
        self.assertNotIn("overflow_compaction_enabled", saved)
        self.assertNotIn("native_compact_trigger_enabled", saved)

    def test_live_stream_keeps_delta_and_right_panel_uses_original_usage(self):
        body = request_body(text_bytes=1_910_000)
        client, response = self.post(body, {"X-Test-Hold": "1", "X-Test-Missing-Type": "1"})
        try:
            self.assertEqual(response.read(len(DELTA)), DELTA)
            self.assertIsNone(response.getheader("Content-Length"))
            self.assertIsNone(response.getheader("ETag"))
            self.up.release.set()
            result = json.loads(response.read().split(b"data: ", 1)[1].strip())
            self.assertEqual(result["response"]["usage"]["input_tokens"], REPORTED_INPUT_TOKENS)
        finally:
            self.up.release.set(); client.close()
        self.assertEqual(self.up.requests[0], (body, "identity"))
        packet = self.server.store.list(limit=1)[0]
        self.assertGreaterEqual(packet["usage_override_request_bytes"], TRIGGER_BYTES)
        self.assertEqual(len(self.up.requests), 1)
        self.assertEqual(packet["upstream_usage"], USAGE)
        with patch.object(self.server.token_windows, "lookup", side_effect=AssertionError("History must not be read")):
            actual = self.server.token_windows.lookup_ready(packet)
        self.assertEqual(actual["input_tokens"], USAGE["input_tokens"])
        self.assertNotIn("window_tokens", actual)
        self.assertEqual(actual["source"], "upstream_response")

    def test_small_encoded_packets_disabled_setting_and_native_compaction_are_unchanged(self):
        for body, enabled in ((request_body(compressible=True), True),
                              (request_body(kind="compaction"), True), (request_body(), False)):
            self.server.settings["packet_size_protection_enabled"] = enabled
            client, response = self.post(body)
            try:
                self.assertEqual(response.read(), DELTA + sse(completed()))
                self.assertIsNotNone(response.getheader("Content-Length"))
            finally:
                client.close()

    def test_unprotected_response_records_real_usage_without_changing_stream_or_headers(self):
        self.server.settings["packet_size_protection_enabled"] = False
        client, response = self.post(request_body(compressible=True), {"X-Test-Hold": "1"})
        try:
            self.assertEqual(response.read(len(DELTA)), DELTA)
            self.assertEqual(response.getheader("ETag"), '"old-body"')
            self.assertEqual(int(response.getheader("Content-Length")), len(DELTA + sse(completed())))
            self.up.release.set()
            self.assertEqual(response.read(), sse(completed()))
        finally:
            self.up.release.set()
            client.close()
        packet = self.server.store.list(limit=1)[0]
        self.assertEqual(packet["upstream_usage"], USAGE)
        self.assertFalse(packet.get("usage_override_applied", False))
        self.assertNotIn("reported_usage", packet)


class ProtectionMigrationTests(unittest.TestCase):
    def test_fresh_install_default_and_saved_choices_survive_restart(self):
        cases = (
            (None, False),
            ({}, False),
            ({"packet_size_protection_enabled": False}, False),
            ({"packet_size_protection_enabled": True}, True),
            ({"packet_size_protection_enabled": False, "overflow_compaction_enabled": True}, False),
        )
        for settings, expected in cases:
            with self.subTest(settings=settings), tempfile.TemporaryDirectory() as folder:
                root = Path(folder)
                config = root / "config.toml"; config.write_text('model="test"', encoding="utf8")
                original = config.read_bytes()
                data = root / "data"; data.mkdir()
                if settings is not None:
                    (data / "settings.json").write_text(json.dumps(settings), encoding="utf8")
                for _ in range(2):
                    server = InspectorServer(("127.0.0.1", 0), data, config, "https://example.invalid/v1")
                    try:
                        self.assertIs(server.settings["packet_size_protection_enabled"], expected)
                        saved = json.loads(server.settings_path.read_text(encoding="utf8"))
                        self.assertIs(saved["packet_size_protection_enabled"], expected)
                        self.assertNotIn("overflow_compaction_enabled", saved)
                        self.assertNotIn("native_compact_trigger_enabled", saved)
                        self.assertEqual(config.read_bytes(), original)
                    finally:
                        server.server_close()

    def test_legacy_settings_migrate_to_one_persisted_switch(self):
        for overflow, native, expected in ((False, False, False), (True, False, True),
                                           (False, True, True), (True, True, True)):
            with self.subTest(overflow=overflow, native=native), tempfile.TemporaryDirectory() as folder:
                root = Path(folder)
                config = root / "config.toml"; config.write_text('model="test"', encoding="utf8")
                data = root / "data"; data.mkdir()
                (data / "settings.json").write_text(json.dumps({"overflow_compaction_enabled": overflow,
                    "native_compact_trigger_enabled": native, "budget_bytes": 750000}), encoding="utf8")
                server = InspectorServer(("127.0.0.1", 0), data, config, "https://example.invalid/v1")
                try:
                    self.assertEqual(server.settings["packet_size_protection_enabled"], expected)
                    saved = json.loads(server.settings_path.read_text(encoding="utf8"))
                    self.assertNotIn("overflow_compaction_enabled", saved)
                    self.assertNotIn("native_compact_trigger_enabled", saved)
                    self.assertEqual(server.status()["native_compact_trigger_bytes"], 720000)
                finally:
                    server.server_close()


if __name__ == "__main__":
    unittest.main()
