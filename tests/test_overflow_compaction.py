"""Overflow behavior tests; no real model requests or user chat mutations."""
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from copy import deepcopy
import hashlib
import http.client
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import sqlite3
import sys
import tempfile
import threading
import time
from types import SimpleNamespace
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / ".local" / "builddeps"))

from packet_inspector.analyzer import JsonBytes, decode_body, encode
from packet_inspector.overflow import (CheckpointStream, OverflowCompactor, OverflowFailure, OverflowProgress,
                                       COMPACTION_TIMEOUT_SECONDS,
                                       MAX_DIAGNOSTIC_ROUNDS, MAX_HISTORY_CHECKPOINTS, REPLACEMENT_FORMAT, digest,
                                       encode_changed, rebuild_prefix, safe_cuts, truncate_user_parts)
from packet_inspector.native_tail import NativeTail
from packet_inspector.server import InspectorServer
from packet_inspector.transport import prepare_request


def message(seed, size=550, role="assistant"):
    return {"type": "message", "role": role,
            "content": [{"type": "input_text" if role != "assistant" else "output_text",
                         "text": hashlib.shake_256(str(seed).encode()).hexdigest(size // 2)}]}


def delegation_notice(number=1):
    return {"type": "function_call_output", "id": f"fco_00000000-0000-0000-0000-{number:012d}",
            "output": "<codex_delegation>\n  <source_thread_id>00000000-0000-0000-0000-000000000099</source_thread_id>\n"
                      f"  <input>Notice {number}: preserve <context>原文 & unknown fields</context>.</input>\n</codex_delegation>",
            "future_metadata": {"preserved": number}}


def native_context(number=1, name="future_agent_context"):
    return {"type": "function_call_output", "id": f"opaque-context-{number}", "name": name,
            "namespace": "agent", "output": '{"page_id":null}',
            "internal_chat_message_metadata_passthrough": {"turn_id": f"turn-{number}", "create_time": number},
            "future_metadata": {"preserved": number}}


def make_body(items, **extra):
    value = {"model": "test", "stream": True, "input": items, "store": False, **extra}
    return json.dumps(value, ensure_ascii=True, indent=1).encode()


def native_body(items, **extra):
    prompt = {"type": "compaction_trigger"}
    return make_body([*items, prompt], client_metadata={"x-codex-turn-metadata": json.dumps({
        "request_kind": "compaction", "compaction": {"trigger": "auto"}})}, **extra)


def checkpoint_item(ciphertext="opaque-checkpoint", **extra):
    return {"type": "compaction", "encrypted_content": ciphertext, **extra}


def ciphertext(items):
    (item,) = [item for item in items if item.get("type") == "compaction"]
    return item["encrypted_content"]


def event_bytes(event):
    return b"data: " + encode(event) + b"\n\n"


def compact_complete(item=None):
    item = checkpoint_item() if item is None else item
    return event_bytes({"type": "response.output_item.done", "item": item}) + event_bytes({
        "type": "response.completed", "response": {"status": "completed", "output": [item]}})


def complete(summary="Checkpoint: preserve reference 7319."):
    return b"data: " + encode({"type": "response.completed", "response": {
        "status": "completed", "output": [{"type": "message", "role": "assistant",
        "content": [{"type": "output_text", "text": summary}]}]}}) + b"\n\n"


class OverflowTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.compactor = OverflowCompactor(self.root)
        self.calls = []
        self.items = [message(i) for i in range(14)]
        self.headers = {"session_id": "chat-one", "Authorization": "Bearer test-never-cache"}

    def compact(self, body, encoding):
        self.assertLessEqual(len(body), self.budget)
        value = json.loads(decode_body(body, encoding))
        self.assertEqual(value["input"][-1], {"type": "compaction_trigger"})
        self.assertEqual(sum(i.get("type") == "compaction_trigger" for i in value["input"]), 1)
        self.assertFalse(value["store"])
        self.calls.append(value)
        return checkpoint_item(f"opaque-{len(self.calls)}")


    def run_prepare(self, body=None, headers=None, budget=4000, mode="off", compactor=None, compact=None,
                    upstream="https://example.invalid/v1", progress=None):
        self.budget = budget
        headers = self.headers if headers is None else headers
        body = make_body(self.items) if body is None else body
        original, encoding = prepare_request(body, headers, "POST", "/responses", mode)
        return (compactor or self.compactor).prepare(original, encoding, body, headers,
            "/responses", upstream, mode, budget, lambda wire, coding, _: (compact or self.compact)(wire, coding),
            progress=progress)

    def rows(self):
        with closing(sqlite3.connect(self.compactor.path)) as db:
            return db.execute("SELECT key,scope,covered,fingerprint,output FROM mappings ORDER BY key").fetchall()

    def checkpoints(self):
        with closing(sqlite3.connect(self.compactor.path)) as db:
            return db.execute("SELECT covered,output FROM overflow_checkpoints ORDER BY covered").fetchall()

    def stop_at_deadline(self, raw, *, rounds):
        def monotonic():
            return COMPACTION_TIMEOUT_SECONDS if len(self.calls) >= rounds else 0.0

        with patch("packet_inspector.overflow.time", SimpleNamespace(monotonic=monotonic, time=time.time)):
            progress = OverflowProgress(len(raw), "identity", 4000)
            with self.assertRaises(OverflowFailure) as failure:
                self.run_prepare(raw, progress=progress)
            diagnostic = progress.snapshot()
        self.assertEqual(failure.exception.code, "overflow_compaction_limit")
        self.assertEqual(failure.exception.status, 413)
        self.assertEqual(len(self.calls), rounds)
        self.assertEqual(diagnostic["stage"], "time_budget")
        self.assertEqual(diagnostic["elapsed_ms"], COMPACTION_TIMEOUT_SECONDS * 1000)
        self.assertEqual(len(diagnostic["rounds"]), rounds)
        # A deadline reached between rounds must not invent a pending round.
        self.assertEqual(progress.packet_fields()["overflow_round_sizes"],
                         [diagnostic["rounds"][0]["wire_bytes_before"]] +
                         [attempt["wire_bytes_after"] for attempt in diagnostic["rounds"]])
        self.assertEqual(len(progress.packet_fields()["overflow_round_durations_ms"]), rounds)
        self.assertIsNone(progress.packet_fields()["overflow_round_started_ms"])
        self.assertEqual(diagnostic["resumable_covered_items"], self.checkpoints()[-1][0])
        return diagnostic

    def test_round_clock_records_each_duration_even_when_the_last_round_fails(self):
        ticks = iter([1.0, 1.125, 11.0, 13.75])
        wall = iter([1000.0, 999.0])
        progress = OverflowProgress(10_000, "identity", 4000)
        with patch("packet_inspector.overflow.time", SimpleNamespace(monotonic=ticks.__next__, time=wall.__next__)):
            with progress.measure_round(10_000):
                pending = progress.packet_fields()
                progress.round_sizes[-1] = 6000
            with self.assertRaises(TimeoutError), progress.measure_round(6000):
                second = progress.packet_fields()
                raise TimeoutError()
        self.assertEqual(pending["overflow_round_started_ms"], 1_000_000)
        self.assertEqual(pending["overflow_round_durations_ms"], [])
        self.assertEqual(second["overflow_round_started_ms"], 999_000)
        self.assertEqual(second["overflow_round_durations_ms"], [125.0])
        self.assertEqual(progress.packet_fields()["overflow_round_durations_ms"], [125.0, 2750.0])
        self.assertIsNone(progress.packet_fields()["overflow_round_started_ms"])

    def test_diagnostics_keep_only_the_most_recent_rounds(self):
        progress = OverflowProgress(10_000, "identity", 4000)
        for index in range(1, MAX_DIAGNOSTIC_ROUNDS + 4):
            progress.rounds.append({"round": index})
        diagnostic = progress.snapshot()
        self.assertEqual(diagnostic["omitted_rounds"], 3)
        self.assertEqual(diagnostic["rounds"], [{"round": i} for i in range(4, MAX_DIAGNOSTIC_ROUNDS + 4)])

    def test_under_budget_preserves_wire_and_creates_no_cache(self):
        raw = make_body([message(1, 30)])
        wire, encoding, meta = self.run_prepare(raw)
        self.assertIs(wire, raw)
        self.assertEqual(encoding, "identity")
        self.assertFalse(self.calls)
        self.assertFalse(self.compactor.path.exists())
        self.assertFalse(meta["overflow_cache_reset"])

    def test_native_slight_overflow_keeps_most_original_history_in_both_encodings(self):
        history = [message(i, 700) for i in range(140)]
        for mode in ("off", "zstd"):
            with self.subTest(mode=mode):
                compactor = OverflowCompactor(self.root / mode)
                raw = native_body(history, future_protocol={"preserve": True})
                original, _ = prepare_request(raw, self.headers, "POST", "/responses", mode)
                budget = len(original) * 99 // 100
                self.calls.clear()
                wire, encoding, meta = self.run_prepare(raw, budget=budget, mode=mode, compactor=compactor)
                self.assertEqual(meta["overflow_strategy"], "native_minimal_prefix")
                self.assertEqual(meta["overflow_compaction_calls"], 1)
                self.assertLess(meta["overflow_covered_items"], len(history) // 4)
                self.assertLessEqual(len(wire), budget)
                self.assertLessEqual(len(wire), meta["overflow_target_wire_bytes"])
                decoded = decode_body(wire, encoding)
                original_span, changed_span = JsonBytes(raw).spans["/input"], JsonBytes(decoded).spans["/input"]
                self.assertEqual(raw[:original_span[0]], decoded[:changed_span[0]])
                self.assertEqual(raw[original_span[1]:], decoded[changed_span[1]:])
                tail = json.loads(raw)["input"][meta["overflow_covered_items"]:]
                self.assertEqual(json.loads(decoded)["input"][-len(tail):], tail)

    def test_native_under_budget_is_forwarded_byte_for_byte(self):
        raw = native_body([message(1, 30)])
        wire, _, meta = self.run_prepare(raw)
        self.assertIs(wire, raw)
        self.assertFalse(self.calls)
        self.assertEqual(meta["overflow_compaction_calls"], 0)
        self.assertFalse(self.compactor.path.exists())

    def test_native_chunks_consume_prior_checkpoint_and_keep_protected_context(self):
        instruction = message("protected", 80, "developer")
        history = [instruction, *self.items]
        wire, encoding, meta = self.run_prepare(native_body(history))
        self.assertGreater(meta["overflow_compaction_calls"], 1)
        self.assertLessEqual(len(wire), self.budget)
        seen = []
        for index, request in enumerate(self.calls):
            self.assertIn(instruction, request["input"])
            if index:
                self.assertEqual(ciphertext(request["input"]), f"opaque-{index}")
            originals = [item for item in request["input"] if item in self.items]
            seen.extend(json.dumps(item, sort_keys=True) for item in originals)
        self.assertEqual(len(seen), len(set(seen)))
        final = json.loads(decode_body(wire, encoding))["input"]
        self.assertEqual(ciphertext(final), f"opaque-{len(self.calls)}")
        self.assertEqual(final[-1], {"type": "compaction_trigger"})

    def test_native_unexpected_large_item_is_measured_and_replaced_in_next_round(self):
        history = [message(i, 700) for i in range(140)]
        raw = native_body(history)
        budget = len(raw) * 99 // 100
        responses = []
        large = "Unexpected first fragment " + message("long-summary", budget // 3)["content"][0]["text"]

        def compact(body, encoding):
            self.compact(body, encoding)
            summary = large if not responses else "Additional original fragment."
            responses.append(summary)
            return checkpoint_item(summary)

        wire, encoding, meta = self.run_prepare(raw, budget=budget, compact=compact)
        self.assertEqual(meta["overflow_compaction_calls"], 2)
        self.assertLessEqual(len(wire), budget)
        self.assertGreater(meta["overflow_summary_estimate_bytes"], budget // 4)
        self.assertEqual(ciphertext(self.calls[1]["input"]), large)
        self.assertEqual(ciphertext(json.loads(decode_body(wire, encoding))["input"]), responses[1])

    def test_native_fitting_result_does_not_repeat_only_to_meet_soft_margin(self):
        history = [message(i, 700) for i in range(140)]
        raw = native_body(history)
        budget = len(raw) * 99 // 100
        span = JsonBytes(raw).spans["/input"]
        _, headroom = self.compactor._native_allowance("cold-scope", budget)
        wanted = budget - headroom // 2

        def compact(body, encoding):
            self.compact(body, encoding)
            cut = len(self.calls[-1]["input"]) - 1
            items = json.loads(raw)["input"]
            candidate = items[cut:]
            empty = raw[:span[0]] + encode(candidate) + raw[span[1]:]
            return checkpoint_item("s" * (wanted - len(empty) - len(encode(checkpoint_item(""))) - 1))

        wire, _, meta = self.run_prepare(raw, budget=budget, compact=compact)
        self.assertEqual(len(wire), wanted)
        self.assertGreater(len(wire), meta["overflow_target_wire_bytes"])
        self.assertLess(len(wire), budget)
        self.assertEqual(len(self.calls), 1)

    def test_native_cache_growth_chains_checkpoint_with_only_new_original_chunks(self):
        history = [message(i, 700) for i in range(140)]
        raw = native_body(history)
        budget = len(raw) * 99 // 100
        self.run_prepare(raw, budget=budget)
        previous_summary = "opaque-1"
        covered = self.checkpoints()[-1][0]
        larger = native_body([*history, message("growth", 12_000)])
        wire, encoding, meta = self.run_prepare(larger, budget=budget)
        self.assertTrue(meta["overflow_cache_hit"])
        self.assertEqual(len(self.calls), 2)
        self.assertEqual(ciphertext(self.calls[1]["input"]), previous_summary)
        self.assertEqual(self.calls[1]["input"][1], history[covered])
        self.assertEqual(ciphertext(json.loads(decode_body(wire, encoding))["input"]), "opaque-2")
        self.assertLessEqual(len(wire), budget)
        self.calls.clear()
        _, _, reused = self.run_prepare(larger, budget=budget, compactor=OverflowCompactor(self.root))
        self.assertTrue(reused["overflow_cache_hit"])
        self.assertFalse(self.calls)

    def test_native_safe_cuts_never_separate_a_tool_call_and_its_result(self):
        call = {"type": "custom_tool_call", "call_id": "paired", "name": "exec", "input": "synthetic"}
        output = {"type": "custom_tool_call_output", "call_id": "paired", "output": "x" * 1000}
        history = [call, *[message(i, 700) for i in range(12)], output,
                   *[message(i, 700) for i in range(12, 140)]]
        raw = native_body(history)
        wire, _, meta = self.run_prepare(raw, budget=len(raw) * 99 // 100)
        self.assertGreaterEqual(meta["overflow_covered_items"], history.index(output) + 1)
        self.assertLess(meta["overflow_covered_items"], len(history) // 2)
        self.assertIn(call, self.calls[0]["input"])
        self.assertIn(output, self.calls[0]["input"])
        self.assertLessEqual(len(wire), self.budget)

    def test_native_resumes_last_checkpoint_without_repeating_covered_history(self):
        history = [message(i) for i in range(32)]
        raw = native_body(history)
        diagnostic = self.stop_at_deadline(raw, rounds=2)
        self.assertEqual(diagnostic["strategy"], "native_minimal_prefix")
        first, second = diagnostic["rounds"]
        self.assertGreater(second["covered_before"], 0)
        self.assertEqual(second["covered_before"], first["planned_covered_items"])
        self.assertTrue(second["includes_prior_summary"])
        self.assertEqual(self.rows(), [])
        covered, saved = self.checkpoints()[-1]
        summary = ciphertext(json.loads(saved))
        self.calls.clear()
        wire, _, meta = self.run_prepare(raw, compactor=OverflowCompactor(self.root))
        self.assertTrue(meta["overflow_cache_hit"])
        self.assertEqual(ciphertext(self.calls[0]["input"]), summary)
        self.assertEqual(self.calls[0]["input"][1], history[covered])
        self.assertEqual(ciphertext(json.loads(wire)["input"]), f"opaque-{len(self.calls)}")
        self.assertLessEqual(len(wire), self.budget)

    def test_native_size_experience_is_small_bounded_and_does_not_reserve_15_percent(self):
        estimate, headroom = self.compactor._native_allowance("cold", 1_000_000)
        self.assertLess(estimate + headroom, 50_000)
        for scope in range(70):
            for size in range(12):
                self.compactor._remember_native_size(str(scope), size * 100)
        self.assertEqual(len(self.compactor.native_summary_sizes), 64)
        self.assertTrue(all(len(samples) == 8 for samples in self.compactor.native_summary_sizes.values()))
        learned, headroom = self.compactor._native_allowance("69", 1_000_000)
        self.assertEqual(learned, 1100)
        self.assertLess(headroom, 20_000)

    def test_lite_reasoning_context_survives_every_checkpoint(self):
        reasoning = {"effort": "max", "summary": "detailed", "context": "all_turns"}
        _, _, meta = self.run_prepare(make_body(self.items, reasoning=reasoning))
        self.assertGreater(meta["overflow_compaction_calls"], 0)
        self.assertTrue(self.calls)
        self.assertTrue(all(call["reasoning"] == reasoning for call in self.calls))

    def test_checkpoint_follows_native_extensions_without_mutating_original(self):
        original = {"model": "test", "input": [message(1)],
                    "reasoning": {"effort": "max", "context": "future-native-mode", "future_option": {"enabled": True}},
                    "include": ["reasoning.encrypted_content", "future.output"],
                    "future_protocol": {"mode": "native"}, "service_tier": "auto",
                    "text": {"verbosity": "low", "format": {"type": "json_object"}},
                    "previous_response_id": "old-response", "conversation": "old-conversation",
                    "max_output_tokens": 1, "background": True,
                    "client_metadata": {"future_client": "native", "x-codex-turn-metadata": json.dumps({
                        "request_kind": "turn", "future_turn": {"enabled": True},
                        "compaction": {"future_compaction": "native"}})}}
        before = deepcopy(original)
        value = self.compactor._checkpoint_request(original, original["input"])
        for name in ("reasoning", "include", "future_protocol", "service_tier"):
            self.assertEqual(value[name], original[name])
        self.assertEqual(value["text"], {"verbosity": "low"})
        for name in ("previous_response_id", "conversation", "max_output_tokens"):
            self.assertNotIn(name, value)
        self.assertFalse(value["background"])
        self.assertEqual(value["client_metadata"]["future_client"], "native")
        turn = json.loads(value["client_metadata"]["x-codex-turn-metadata"])
        self.assertEqual(value["input"], original["input"] + [{"type": "compaction_trigger"}])
        self.assertEqual(turn["request_kind"], "compaction")
        self.assertEqual(turn["compaction"]["implementation"], "responses_compaction_v2")
        self.assertEqual(turn["compaction"]["strategy"], "memento")
        self.assertEqual(turn["future_turn"], {"enabled": True})
        self.assertEqual(turn["compaction"]["future_compaction"], "native")
        value["reasoning"]["future_option"]["enabled"] = False
        value["input"][0]["content"][0]["text"] = "changed only in checkpoint"
        self.assertEqual(original, before)

    def test_v2_lite_request_retains_catalog_and_header_metadata(self):
        catalog = {"type": "additional_tools", "role": "developer", "tools": [{"name": "example"}]}
        value = {"model": "test", "input": [catalog, message(1)], "parallel_tool_calls": False,
                 "prompt_cache_key": "session-1", "include": ["output.encrypted_content"]}
        header = json.dumps({"request_kind": "turn", "thread_id": "thread-1"})
        compact = self.compactor._checkpoint_request(value, value["input"], header)
        turn = json.loads(compact["client_metadata"]["x-codex-turn-metadata"])
        self.assertEqual(turn["thread_id"], "thread-1")
        self.assertEqual(turn["request_kind"], "compaction")
        self.assertEqual(compact["input"], [*value["input"], {"type": "compaction_trigger"}])
        self.assertNotIn("tools", compact)
        for field in ("parallel_tool_calls", "prompt_cache_key", "include"):
            self.assertEqual(compact[field], value[field])

    def test_existing_native_item_is_consumed_once_and_cached_result_preserves_id_and_metadata(self):
        old = checkpoint_item("old", id="cp_old")
        fresh = checkpoint_item("fresh", id="cp_new", metadata={"future": "x"},
                                internal_chat_message_metadata_passthrough={"turn_id": "new"})
        raw = make_body([message("first", 120, "user"), old, *self.items])

        def compact(body, encoding):
            self.compact(body, encoding)
            return fresh

        wire, _, _ = self.run_prepare(raw, compact=compact)
        self.assertEqual(ciphertext(self.calls[0]["input"]), "old")
        self.assertTrue(all(ciphertext(call["input"]) == "fresh" for call in self.calls[1:]))
        final = json.loads(wire)["input"]
        self.assertEqual([i for i in final if i.get("type") == "compaction"], [fresh])
        self.assertFalse(any(i.get("type") == "compaction_trigger" for i in final))
        again, _, meta = self.run_prepare(raw, compactor=OverflowCompactor(self.root))
        self.assertEqual(again, wire)
        self.assertTrue(meta["overflow_cache_hit"])
        self.assertEqual(meta["overflow_compaction_calls"], 0)

    def test_first_overflow_fits_each_request_and_preserves_non_input_bytes(self):
        raw = make_body(self.items, tools=[{"type": "function", "name": "business_tool", "parameters": {"type": "object"}}],
                        instructions="Keep this exact instruction.", tool_choice="auto", text={"format": {"type": "json_object"}})
        wire, encoding, meta = self.run_prepare(raw)
        self.assertLessEqual(len(wire), 4000)
        self.assertGreater(meta["overflow_compaction_calls"], 0)
        self.assertTrue(all(call["tools"] == json.loads(raw)["tools"] for call in self.calls))
        before, after = JsonBytes(raw).spans["/input"], JsonBytes(wire).spans["/input"]
        self.assertEqual(raw[:before[0]], wire[:after[0]])
        self.assertEqual(raw[before[1]:], wire[after[1]:])
        self.assertEqual(json.loads(wire)["input"][-1], self.items[-1])
        self.assertNotIn(b"test-never-cache", self.compactor.path.read_bytes())

    def test_cache_reuses_prefix_and_retains_new_tail_without_recompacting(self):
        _, _, first = self.run_prepare()
        self.assertGreater(first["overflow_compaction_calls"], 1)
        self.assertEqual(first["overflow_pending_count"], 1)
        self.calls.clear()
        added = message("new", 80)
        wire, _, meta = self.run_prepare(make_body(self.items + [added]))
        self.assertTrue(meta["overflow_cache_hit"])
        self.assertEqual(meta["overflow_compaction_calls"], 0)
        self.assertEqual(meta["overflow_pending_count"], 1)
        self.assertFalse(self.calls)
        self.assertEqual(json.loads(wire)["input"][-1], added)
        self.assertEqual(len(self.rows()), 1)

    def test_client_compaction_reuses_generation_checkpoint_and_keeps_the_uncovered_turn(self):
        prefix = [message(letter, 450) for letter in "ABCDEF"]
        question, answer = message("G", 1200, "user"), message("H", 220)
        wire, _, first = self.run_prepare(make_body([*prefix, question]))
        self.assertEqual(first["overflow_covered_items"], len(prefix))
        self.assertEqual(first["overflow_compaction_calls"], 1)
        item = checkpoint_item("opaque-1")
        self.assertEqual(json.loads(wire)["input"], [item, question])

        self.calls.clear()
        original = native_body([*prefix, question, answer])
        wire, _, meta = self.run_prepare(original, compactor=OverflowCompactor(self.root))
        self.assertTrue(meta["overflow_cache_hit"])
        self.assertEqual(meta["overflow_compaction_calls"], 0)
        self.assertFalse(self.calls)
        self.assertEqual(json.loads(wire)["input"], [item, question, answer, {"type": "compaction_trigger"}])
        self.assertEqual(json.loads(wire)["client_metadata"], json.loads(original)["client_metadata"])

    def test_regrowth_updates_mapping_and_restart_reuses_it(self):
        self.run_prepare()
        original_covered = self.rows()[0][2]
        bigger = make_body(self.items + [message(i) for i in range(100, 117)])
        wire, _, meta = self.run_prepare(bigger)
        self.assertTrue(meta["overflow_cache_hit"])
        self.assertGreater(meta["overflow_compaction_calls"], 0)
        self.assertGreater(self.rows()[0][2], original_covered)
        self.assertEqual(meta["overflow_pending_count"], 2)
        new_instance = OverflowCompactor(self.root)
        _, _, again = self.run_prepare(bigger, compactor=new_instance)
        self.assertTrue(again["overflow_cache_hit"])
        self.assertEqual(again["overflow_compaction_calls"], 0)
        self.assertEqual(again["overflow_pending_count"], 2)

    def test_native_attempt_or_auxiliary_does_not_reset_pending_history(self):
        self.run_prepare()
        for body in (native_body([message("native", 50)]),
                     make_body([message("warm", 50)], client_metadata={"request_kind": "prewarm"})):
            wire, _, meta = self.run_prepare(body)
            self.assertIs(wire, body)
            self.assertFalse(meta["overflow_cache_reset"])
        _, _, hit = self.run_prepare()
        self.assertTrue(hit["overflow_cache_hit"])
        self.assertEqual(hit["overflow_pending_count"], 1)
        self.assertEqual(hit["overflow_compaction_calls"], 0)

    def test_existing_fitting_checkpoint_works_without_a_saved_counter(self):
        self.run_prepare()
        with self.compactor._connect() as db:
            db.execute("DELETE FROM overflow_counts")
        _, _, hit = self.run_prepare(compactor=OverflowCompactor(self.root))
        self.assertTrue(hit["overflow_cache_hit"])
        self.assertEqual(hit["overflow_pending_count"], 1)
        self.assertEqual(hit["overflow_compaction_calls"], 0)

    def test_generation_resumes_shrinking_rounds_after_deadline_and_restart(self):
        history = [message(i) for i in range(36)]
        raw = make_body(history)
        self.stop_at_deadline(raw, rounds=2)
        self.assertEqual(self.rows(), [])
        self.assertEqual(len(self.checkpoints()), 2)
        covered, saved = self.checkpoints()[-1]
        self.calls.clear()
        wire, _, meta = self.run_prepare(raw, compactor=OverflowCompactor(self.root))
        self.assertTrue(meta["overflow_cache_hit"])
        self.assertEqual(ciphertext(self.calls[0]["input"]), ciphertext(json.loads(saved)))
        self.assertEqual(self.calls[0]["input"][1], history[covered])
        self.assertGreater(meta["overflow_covered_items"], covered)
        self.assertEqual(json.loads(wire)["input"][-1], history[-1])
        self.assertLessEqual(len(wire), self.budget)

    def test_changed_middle_reuses_the_deepest_verified_checkpoint(self):
        history = [item for i in range(22) for item in (
            {"type": "reasoning", "summary": [], "encrypted_content": hashlib.shake_256(str(i).encode()).hexdigest(275)},
            message(i))]
        self.run_prepare(make_body(history))
        checkpoints = self.checkpoints()
        self.assertGreaterEqual(len(checkpoints), 3)
        covered, saved = checkpoints[-2]
        original_summary = ciphertext(json.loads(checkpoints[-1][1]))
        edited = {**history[covered], "encrypted_content": "revised-" + history[covered]["encrypted_content"]}
        history[covered] = edited
        self.calls.clear()
        raw = make_body(history)
        progress = OverflowProgress(len(raw), "identity", 4000)
        wire, _, meta = self.run_prepare(raw, compactor=OverflowCompactor(self.root), progress=progress)
        self.assertTrue(meta["overflow_cache_hit"])
        self.assertFalse(meta["overflow_cache_reset"])
        diagnostic = progress.snapshot()
        self.assertEqual(diagnostic["resumed_covered_items"], covered)
        self.assertEqual(
            [(candidate["covered_items"], candidate["result"]) for candidate in diagnostic["cache_candidates"]],
            [(checkpoints[-1][0], "prefix_mismatch"), (covered, "matched")])
        self.assertEqual(diagnostic["rounds"][0]["covered_before"], covered)
        first = self.calls[0]["input"]
        self.assertEqual(ciphertext(first), ciphertext(json.loads(saved)))
        self.assertNotEqual(ciphertext(first), original_summary)
        self.assertIn(edited, first)
        self.assertLessEqual(len(wire), self.budget)

    def test_more_than_eight_rounds_preserve_earliest_checkpoint_with_bounded_history(self):
        history = [message(i) for i in range(64)]
        wire, _, meta = self.run_prepare(make_body(history))
        self.assertGreater(meta["overflow_compaction_calls"], 8)
        self.assertLessEqual(len(wire), self.budget)
        rows = self.checkpoints()
        self.assertEqual(len(rows), MAX_HISTORY_CHECKPOINTS + 1)
        earliest = len(self.calls[0]["input"]) - 1
        self.assertEqual(rows[0][0], earliest)
        self.assertEqual(rows[-1][0], meta["overflow_covered_items"])
        history[earliest] = message("edited after first checkpoint")
        self.calls.clear()
        _, _, meta = self.run_prepare(make_body(history))
        self.assertTrue(meta["overflow_cache_hit"])
        self.assertEqual(ciphertext(self.calls[0]["input"]), ciphertext(json.loads(rows[0][1])))

    def test_existing_fitting_mapping_survives_schema_upgrade(self):
        key = digest(["https://example.invalid/v1", "/responses", "chat-one",
                      {"authorization": self.headers["Authorization"]}])
        scope = digest({"model": "test", "instructions": None, "tools": None,
                        "replacement_format": REPLACEMENT_FORMAT})
        covered = len(self.items) - 1
        replacement = rebuild_prefix(self.items[:covered], checkpoint_item("opaque-prior"))
        with closing(sqlite3.connect(self.compactor.path)) as db, db:
            db.execute("CREATE TABLE mappings (key TEXT PRIMARY KEY, scope TEXT NOT NULL, "
                       "covered INTEGER NOT NULL, fingerprint TEXT NOT NULL, output BLOB NOT NULL, updated REAL NOT NULL)")
            db.execute("INSERT INTO mappings VALUES(?,?,?,?,?,?)",
                       (key, scope, covered, digest(self.items[:covered]), encode(replacement), time.time()))
        wire, _, meta = self.run_prepare()
        self.assertTrue(meta["overflow_cache_hit"])
        self.assertFalse(self.calls)
        self.assertEqual(json.loads(wire)["input"], replacement + self.items[covered:])

    def test_original_below_budget_clears_cache_and_keeps_body_identical(self):
        self.run_prepare(make_body([message(i) for i in range(30)]))
        self.assertGreater(len(self.checkpoints()), 1)
        small = make_body([message("native-compaction", 60)])
        wire, _, meta = self.run_prepare(small)
        self.assertIs(wire, small)
        self.assertTrue(meta["overflow_cache_reset"])
        self.assertEqual(self.rows(), [])
        self.assertEqual(self.checkpoints(), [])
        with self.compactor._connect() as db:
            self.assertEqual(db.execute("SELECT count(*) FROM overflow_counts").fetchone()[0], 0)
        self.assertEqual(self.run_prepare()[2]["overflow_pending_count"], 1)

    def test_changed_history_with_no_valid_prefix_starts_from_original(self):
        self.run_prepare()
        changed = [message("changed")] + self.items[1:]
        _, _, meta = self.run_prepare(make_body(changed))
        self.assertFalse(meta["overflow_cache_hit"])
        self.assertTrue(meta["overflow_cache_reset"])
        self.assertGreater(meta["overflow_compaction_calls"], 0)
        self.assertEqual(meta["overflow_pending_count"], 1)

    def test_chat_account_model_and_upstream_are_isolated(self):
        self.run_prepare()
        for kwargs in [dict(headers={**self.headers, "session_id": "chat-two"}),
                       dict(headers={**self.headers, "Authorization": "Bearer other-account"}),
                       dict(body=make_body(self.items, model="other-model")),
                       dict(upstream="https://another.invalid/v1")]:
            _, _, meta = self.run_prepare(**kwargs)
            self.assertFalse(meta["overflow_cache_hit"])
            self.assertEqual(meta["overflow_pending_count"], 1)
            self.assertGreater(meta["overflow_compaction_calls"], 0)

    def test_catalog_and_developer_instructions_are_preserved(self):
        pinned = [{"type": "additional_tools", "role": "developer", "tools": [{"name": "keep_catalog"}]},
                  {"role": "developer", "content": "Preserve every byte of this instruction."}]
        wire, _, _ = self.run_prepare(make_body(pinned + self.items))
        self.assertEqual(json.loads(wire)["input"][:2], pinned)
        self.assertTrue(all(request["input"][:2] == pinned for request in self.calls))

    def test_parallel_tool_pairs_are_never_split(self):
        pairs = [message(1), {"type": "function_call", "call_id": "a", "name": "one", "arguments": "{}"},
                 {"type": "custom_tool_call", "call_id": "b", "name": "two", "input": "x"},
                 {"type": "function_call_output", "call_id": "a", "output": "done"},
                 {"type": "custom_tool_call_output", "call_id": "b", "output": "done"}, message(2)]
        self.assertEqual(safe_cuts(pairs), [1, 5])
        self.run_prepare(make_body(pairs + self.items))
        for request in self.calls:
            calls = [i.get("call_id") for i in request["input"] if i.get("type") in {"function_call", "custom_tool_call"}]
            outputs = [i.get("call_id") for i in request["input"] if i.get("type") in {"function_call_output", "custom_tool_call_output"}]
            self.assertEqual(sorted(calls), sorted(outputs))

    def test_native_context_items_do_not_split_pending_tool_groups(self):
        for notice in (delegation_notice(), native_context()):
            with self.subTest(notice=notice["id"]):
                items = [message("before", 30),
                         {"type": "function_call", "call_id": "a", "name": "one", "arguments": "{}"},
                         notice, {"type": "function_call_output", "call_id": "a", "output": "done"},
                         delegation_notice(2), message("latest", 30)]
                self.assertEqual(safe_cuts(items), [1, 4, 5])
                # A context item never closes a real call, even if IDs coincide.
                items[1]["call_id"] = notice["id"]
                del items[3]
                self.assertEqual(safe_cuts(items), [1])

    def test_native_context_survives_compaction_restart_reuse_and_regrowth_verbatim(self):
        notices = [delegation_notice(n) for n in range(1, 6)]
        notices += [native_context(n, name) for n, name in enumerate(("codex_apps_open_page",
                    "codex_apps_selected_page_part_1_of_1", "future_agent_context_v9"), 1)]
        notices[-1]["output"] = {"future_payload": ["opaque", 17]}
        notice_ids = {i["id"] for i in notices}
        items = self.items[:7] + notices + self.items[7:]
        unchanged = deepcopy(items)
        body = make_body(items)
        wire, _, meta = self.run_prepare(body, budget=6000)
        self.assertGreater(meta["overflow_compaction_calls"], 0)
        self.assertLessEqual(len(wire), self.budget)
        self.assertEqual(items, unchanged)
        source = json.loads(wire)["input"]
        self.assertEqual([i for i in source if i.get("id") in notice_ids], notices)
        self.assertEqual(source[-1], items[-1])
        restarted = OverflowCompactor(self.root)
        wire, _, meta = self.run_prepare(body, compactor=restarted, budget=6000)
        self.assertTrue(meta["overflow_cache_hit"])
        self.assertEqual(meta["overflow_compaction_calls"], 0)
        self.assertEqual([i for i in json.loads(wire)["input"] if i.get("id") in notice_ids], notices)
        larger = make_body(items + [message(i) for i in range(100, 116)])
        wire, _, meta = self.run_prepare(larger, compactor=restarted, budget=6000)
        self.assertTrue(meta["overflow_cache_hit"])
        self.assertGreater(meta["overflow_compaction_calls"], 0)
        self.assertEqual([i for i in json.loads(wire)["input"] if i.get("id") in notice_ids], notices)
        self.assertLessEqual(len(wire), self.budget)

    def test_under_budget_delegation_request_is_not_rewritten(self):
        body = make_body([delegation_notice(), message("latest", 30)])
        wire, _, meta = self.run_prepare(body)
        self.assertIs(wire, body)
        self.assertEqual(meta["overflow_compaction_calls"], 0)

    def test_orphan_tool_results_cannot_use_notification_text_to_bypass_pairing(self):
        notice = delegation_notice()
        for item in ({**notice, "call_id": "missing"}, {**notice, "call_id": None},
                     {**notice, "output": "ordinary result"},
                      {**notice, "output": notice["output"].replace("</codex_delegation>", "")},
                      {**native_context(), "call_id": "missing-real-call"},
                      {**native_context(), "namespace": "functions"}):
            with self.subTest(item=item), self.assertRaises(OverflowFailure) as error:
                safe_cuts([message("before", 30), item, message("latest", 30)])
            self.assertEqual(error.exception.code, "overflow_tool_pairing")

    def test_delayed_notifications_stay_with_their_original_call(self):
        items = [message("before", 30),
                 {"type": "custom_tool_call", "call_id": "a", "name": "exec", "input": "notify('progress')"},
                 {"type": "custom_tool_call_output", "call_id": "a", "output": "primary result"}]
        for index in range(15):
            items.extend([message(index, 30), {"type": "custom_tool_call_output", "call_id": "a",
                "id": f"notice-{index}", "name": "exec", "output": f"progress {index}"}])
        items.append(message("latest", 30))
        self.assertEqual(safe_cuts(items), [1, len(items) - 1])

    def test_parallel_calls_with_multiple_outputs_are_not_split(self):
        items = [message("before", 30),
                 {"type": "function_call", "call_id": "a", "name": "one", "arguments": "{}"},
                 {"type": "custom_tool_call", "call_id": "b", "name": "exec", "input": "notify('x')"},
                 {"type": "function_call_output", "call_id": "a", "output": "one"},
                 {"type": "custom_tool_call_output", "call_id": "b", "output": "two"},
                 message("between", 30),
                 {"type": "function_call_output", "call_id": "a", "output": "more one"},
                 {"type": "custom_tool_call_output", "call_id": "b", "output": "more two"},
                 message("latest", 30)]
        self.assertEqual(safe_cuts(items), [1, 8])

    def test_latest_notification_group_is_retained(self):
        items = [message("before", 30),
                 {"type": "custom_tool_call", "call_id": "a", "name": "exec", "input": "x"},
                 {"type": "custom_tool_call_output", "call_id": "a", "output": "primary"},
                 message("between", 30),
                 {"type": "custom_tool_call_output", "call_id": "a", "name": "exec", "output": "later"}]
        self.assertEqual(safe_cuts(items), [1])

    def test_notifications_do_not_close_an_unfinished_parallel_call(self):
        items = [message("before", 30),
                 {"type": "custom_tool_call", "call_id": "a", "name": "exec", "input": "x"},
                 {"type": "custom_tool_call_output", "call_id": "a", "output": "primary"},
                 {"type": "function_call", "call_id": "b", "name": "pending", "arguments": "{}"},
                 {"type": "custom_tool_call_output", "call_id": "a", "name": "exec", "output": "later"},
                 message("latest", 30)]
        self.assertEqual(safe_cuts(items), [1])

    def test_results_before_their_call_and_missing_identifiers_are_rejected(self):
        cases = [[{"type": "custom_tool_call_output", "call_id": "a", "output": "out of order"},
                  {"type": "custom_tool_call", "call_id": "a", "name": "exec", "input": "x"}],
                 [{"type": "custom_tool_call", "name": "exec", "input": "x"}],
                 [{"type": "custom_tool_call_output", "output": "missing id"}]]
        for items in cases:
            with self.subTest(items=items), self.assertRaises(OverflowFailure) as error:
                safe_cuts(items + [message("latest", 30)])
            self.assertEqual(error.exception.code, "overflow_tool_pairing")

    def test_compaction_keeps_all_sixteen_results_with_the_call(self):
        group = [{"type": "custom_tool_call", "call_id": "a", "name": "exec", "input": "notify('progress')"}]
        group.extend({"type": "custom_tool_call_output", "call_id": "a", "id": f"result-{index}",
                      "name": "exec", "output": f"result {index}"} for index in range(16))
        wire, _, _ = self.run_prepare(make_body([message("before", 30)] + group + self.items))
        self.assertTrue(any(any(item.get("call_id") == "a" for item in request["input"]) for request in self.calls))
        for items in [request["input"] for request in self.calls] + [json.loads(wire)["input"]]:
            matching = [item for item in items if item.get("call_id") == "a"]
            self.assertIn(matching, [[], group])
        self.assertEqual(json.loads(wire)["input"][-1], self.items[-1])

    def test_new_notification_invalidates_an_old_cached_cut(self):
        original = [message("before", 30),
                    {"type": "custom_tool_call", "call_id": "a", "name": "exec", "input": "x"},
                    {"type": "custom_tool_call_output", "call_id": "a", "output": "primary"},
                    message("large-one", 2000), message("large-two", 2000), message("tail", 600)]
        self.run_prepare(make_body(original))
        covered = self.rows()[0][2]
        self.assertGreater(covered, 2)
        self.assertLess(covered, len(original))
        notification = {"type": "custom_tool_call_output", "call_id": "a", "name": "exec", "output": "later"}
        extended = original[:covered] + [notification] + original[covered:]
        self.calls.clear()
        wire, _, meta = self.run_prepare(make_body(extended))
        self.assertFalse(meta["overflow_cache_hit"])
        self.assertTrue(meta["overflow_cache_reset"])
        expected = [original[1], original[2], notification]
        for items in [request["input"] for request in self.calls] + [json.loads(wire)["input"]]:
            matching = [item for item in items if item.get("call_id") == "a"]
            self.assertIn(matching, [[], expected])

    def test_invalid_pair_or_single_huge_item_fails_without_committing(self):
        bad = [{"type": "function_call_output", "call_id": "missing", "output": "done"}] + self.items
        for items in (bad, [message("huge", 12000)]):
            with self.assertRaises(OverflowFailure):
                self.run_prepare(make_body(items))
        self.assertFalse(self.compactor.path.exists())

    def test_failure_preserves_previously_working_mapping(self):
        self.run_prepare()
        saved = self.rows()
        def fail(*_):
            raise OverflowFailure("synthetic_failure", "synthetic")
        bigger = make_body(self.items + [message(i) for i in range(200, 220)])
        with self.assertRaises(OverflowFailure):
            self.run_prepare(bigger, compact=fail)
        self.assertEqual(self.rows(), saved)

    def test_no_progress_preserves_the_previous_round_without_caching_the_expansion(self):
        def compact(body, encoding):
            summary = self.compact(body, encoding)
            return summary if len(self.calls) == 1 else checkpoint_item("Too large " * 10000)

        raw = make_body([message(i) for i in range(35)])
        progress = OverflowProgress(len(raw), "identity", 4000)
        with self.assertRaises(OverflowFailure) as failure:
            self.run_prepare(raw, compact=compact, progress=progress)
        self.assertEqual(failure.exception.code, "overflow_compaction_no_progress")
        self.assertEqual(len(self.calls), 2)
        self.assertEqual(len(self.checkpoints()), 1)
        self.assertEqual(self.rows(), [])
        diagnostic = progress.snapshot()
        self.assertEqual(diagnostic["stage"], "reassemble")
        shrinking, growing = diagnostic["rounds"]
        self.assertEqual(diagnostic["resumable_covered_items"], shrinking["planned_covered_items"])
        self.assertEqual(growing["covered_before"], shrinking["planned_covered_items"])
        self.assertEqual(growing["wire_bytes_before"], shrinking["wire_bytes_after"])
        self.assertGreater(growing["wire_bytes_after"], growing["wire_bytes_before"])
        self.assertIsNone(growing["saved_as"])
        self.calls.clear()
        _, _, meta = self.run_prepare(raw)
        self.assertTrue(meta["overflow_cache_hit"])
        self.assertEqual(ciphertext(self.calls[0]["input"]), "opaque-1")

    def test_global_cache_limits_and_expiry_include_history(self):
        self.compactor = OverflowCompactor(self.root, max_entries=3, max_cache_bytes=1050)
        self.run_prepare(make_body([message(i) for i in range(44)]))
        self.assertGreater(len(self.checkpoints()), 3)
        stats = self.compactor.maintenance(force=True)
        self.assertLessEqual(stats["entries"], 3)
        self.assertLessEqual(stats["bytes"], 1050)
        self.assertEqual(stats["entries"], len(self.checkpoints()))
        self.assertGreater(stats["entries"], 0)
        with self.compactor._connect() as db:
            db.execute("UPDATE mappings SET updated=0")
            db.execute("UPDATE checkpoint_history SET updated=0")
        stats = self.compactor.maintenance(force=True)
        self.assertGreater(stats["expired"], 0)
        self.assertEqual(self.checkpoints(), [])
        with self.compactor._connect() as db:
            self.assertEqual(db.execute("SELECT count(*) FROM overflow_counts").fetchone()[0], 0)

    def test_existing_gzip_and_zstd_encodings_are_rebuilt_correctly(self):
        for encoding in ("gzip", "zstd"):
            with self.subTest(encoding=encoding):
                headers = {**self.headers, "Content-Encoding": encoding, "session_id": encoding}
                raw, _ = encode_changed(make_body(self.items), headers, "/responses", "off")
                wire, final_encoding, meta = self.run_prepare(raw, headers=headers, budget=2400)
                self.assertEqual(final_encoding, encoding)
                self.assertLessEqual(len(wire), 2400)
                self.assertEqual(json.loads(decode_body(wire, encoding))["input"][-1], self.items[-1])

    def test_real_one_million_limit_uses_final_zstd_bytes(self):
        items = [message(i, 140000) for i in range(18)]
        raw = make_body(items)
        before, _ = prepare_request(raw, self.headers, "POST", "/responses", "zstd")
        self.assertGreater(len(before), 1_000_000)
        wire, encoding, meta = self.run_prepare(raw, budget=1_000_000, mode="zstd")
        self.assertLessEqual(len(wire), 1_000_000)
        self.assertEqual(encoding, "zstd")
        self.assertGreater(meta["overflow_compaction_calls"], 0)

    def test_same_chat_concurrent_requests_share_the_new_mapping(self):
        with ThreadPoolExecutor(max_workers=2) as pool:
            results = list(pool.map(lambda compactor: self.run_prepare(compactor=compactor),
                                    [self.compactor, OverflowCompactor(self.root)]))
        self.assertEqual(sum(bool(r[2]["overflow_cache_hit"]) for r in results), 1)
        self.assertEqual(len(self.rows()), 1)

    def test_original_user_constraints_survive_overflow_and_reuse(self):
        user = {"type": "message", "role": "user", "content": [
            {"type": "input_text", "text": "Do not send messages. Keep port 47844 and reference 7319 unchanged."}]}
        items = [user] + self.items
        wire, _, meta = self.run_prepare(make_body(items))
        current = json.loads(wire)["input"]
        self.assertIn(user, current)
        self.assertEqual(current[0], user)
        self.assertEqual(ciphertext(current), f"opaque-{len(self.calls)}")
        self.assertEqual([item for item in current if item.get("role") == "user"], [user])
        self.assertGreater(meta["overflow_compaction_calls"], 0)
        added = {"role": "user", "content": "Only inspect, do not execute."}
        reused, _, meta = self.run_prepare(make_body(items + [added]))
        self.assertTrue(meta["overflow_cache_hit"])
        self.assertIn(user, json.loads(reused)["input"])
        self.assertEqual(json.loads(reused)["input"][-1], added)

    def test_old_assistant_replacement_format_is_invalidated(self):
        self.run_prepare()
        old_scope = digest({"model": "test", "instructions": None, "tools": None})
        with self.compactor._connect() as db:
            db.execute("UPDATE mappings SET scope=?", (old_scope,))
            db.execute("UPDATE checkpoint_history SET scope=?", (old_scope,))
        _, _, meta = self.run_prepare()
        self.assertFalse(meta["overflow_cache_hit"])
        self.assertTrue(meta["overflow_cache_reset"])
        self.assertGreater(meta["overflow_compaction_calls"], 0)

    def test_legacy_text_checkpoint_is_never_replayed_even_if_scope_matches(self):
        self.run_prepare()
        legacy = encode([message("legacy", 80, "user")])
        with self.compactor._connect() as db:
            for table in ("mappings", "checkpoint_history"):
                db.execute(f"UPDATE {table} SET output=?", (legacy,))
        self.calls.clear()
        wire, _, meta = self.run_prepare()
        self.assertFalse(meta["overflow_cache_hit"])
        self.assertTrue(meta["overflow_cache_reset"])
        self.assertEqual(self.calls[0]["input"][0], self.items[0])
        self.assertEqual(ciphertext(json.loads(wire)["input"]), f"opaque-{len(self.calls)}")

    def test_preserving_user_text_can_safely_prevent_fitting_a_small_budget(self):
        raw = encode(json.loads(make_body([message(i, role="user") for i in range(14)])))
        with self.assertRaises(OverflowFailure) as failure:
            self.run_prepare(raw)
        self.assertEqual(failure.exception.code, "overflow_compaction_no_progress")
        self.assertFalse(self.compactor.path.exists())


class NativeReassemblyTests(unittest.TestCase):
    @staticmethod
    def user(text, **extra):
        return {"type": "message", "role": "user", "content": [
            {"type": "input_text", "text": text}], **extra}

    def test_compacted_history_retains_instructions_and_user_messages_in_original_order(self):
        dev = {"type": "message", "role": "developer", "content": "Session constraints remain authoritative."}
        first, recent = self.user("First requirement."), self.user("Most recent correction.")
        agents = self.user("# AGENTS.md instructions\n<INSTRUCTIONS>Preserve exact ids.</INSTRUCTIONS>")
        items = [dev, first, message("discarded assistant"), agents, recent]
        opaque = checkpoint_item(id="cp_1", extra_metadata={"preserve": True})
        result = rebuild_prefix(items, opaque)
        self.assertEqual(result, [dev, first, agents, recent, opaque])
        self.assertIs(result[1], first)
        self.assertIs(result[-1], opaque)

    def test_native_budget_keeps_recent_users_and_head_tail_of_boundary_user(self):
        old, boundary, recent = self.user("discard oldest"), self.user("ABCDEFGHIJKL"), self.user("new!")
        result = rebuild_prefix([old, boundary, recent], checkpoint_item(), max_user_tokens=3)
        self.assertEqual(result[:-1], [
            {**boundary, "content": [{"type": "input_text", "text": "ABCD…1 tokens truncated…IJKL"}]}, recent])

    def test_utf8_and_multiple_text_parts_spend_budget_in_content_order(self):
        parts = [{"type": "input_text", "text": "中文abc"}, {"type": "input_text", "text": "def汉字"}]
        self.assertEqual(truncate_user_parts(parts, 2), [
            {"type": "input_text", "text": "中…1 tokens truncated…abc"}])

    def test_v2_default_retains_sixty_four_thousand_approximate_tokens(self):
        boundary, recent = self.user("a" * 300_000), self.user("b" * 20_000)
        result = rebuild_prefix([boundary, recent], checkpoint_item())
        expected = "a" * 118_000
        self.assertEqual(result[0]["content"][0]["text"], expected + "…16000 tokens truncated…" + expected)
        self.assertEqual(result[1], recent)

    def test_annotated_user_text_preserves_matching_metadata_at_budget_boundary(self):
        annotated = self.user("abcdefghijkl", internal_chat_message_metadata_passthrough={
            "content_item_kinds": ["user.text", "user.text"], "content_item_metadata": [{"n": 1}, {"n": 2}]})
        annotated["content"].append({"type": "input_text", "text": "next"})
        before = deepcopy(annotated)
        user, _ = rebuild_prefix([annotated], checkpoint_item(), max_user_tokens=2)
        self.assertEqual(user["content"], [{"type": "input_text", "text": "abcd…1 tokens truncated…ijkl"}])
        self.assertEqual(user["internal_chat_message_metadata_passthrough"],
                         {"content_item_kinds": ["user.text"], "content_item_metadata": [{"n": 1}]})
        self.assertEqual(annotated, before)

    def test_repeated_compaction_replaces_old_item_without_duplicating_it(self):
        user = self.user("Original user request.")
        first = rebuild_prefix([user, message(1)], checkpoint_item("old"))
        second = rebuild_prefix(first + [message(2)], checkpoint_item("new"))
        self.assertEqual(second, [user, checkpoint_item("new")])

    def test_v2_agent_retention_skips_descendant_progress_completion_and_oversized_messages(self):
        def agent(author, text):
            return {"type": "agent_message", "author": author, "recipient": "/root",
                    "content": [{"type": "input_text", "text": text}]}
        direct = agent("/other", "Message Type: MESSAGE\nRetain")
        history = [direct, agent("/root/child", "Message Type: CHANNEL_POST\nProgress"),
                   agent("/root/child", "Message Type: MESSAGE\nProgress"),
                   agent("/peer", "Message Type: FINAL_ANSWER\nDone"), agent("/peer", "x" * 41_000)]
        self.assertEqual(rebuild_prefix(history, checkpoint_item()), [direct, checkpoint_item()])

    def test_rich_annotated_and_environment_user_context_is_kept_verbatim(self):
        media = {"role": "user", "content": [{"type": "input_image", "image_url": "https://example.invalid/attachment"}]}
        annotated = self.user("Annotated authorization", internal_chat_message_metadata_passthrough={
            "content_item_kinds": ["future.native.context"]})
        environment = self.user("<environment_context>Current workspace</environment_context>")
        items = [media, annotated, environment]
        self.assertEqual(rebuild_prefix(items, checkpoint_item(), max_user_tokens=0)[:-1], items)


class CheckpointTests(unittest.TestCase):
    def test_chunk_boundaries_and_crlf(self):
        parser = CheckpointStream()
        item = checkpoint_item(id="cp_1", future_metadata={"id": 2})
        for byte in compact_complete(item).replace(b"\n", b"\r\n"):
            parser.feed(bytes([byte]))
        self.assertEqual(parser.finish(), item)

    def test_done_and_completed_representations(self):
        item = checkpoint_item("opaque", id="cp_1")
        done = event_bytes({"type": "response.output_item.done", "item": item})
        for initial, response in [(done, {}), (done, {"output": []}), (b"", {"output": [item]}),
                                  (done, {"output": [{"type": "reasoning"}, item]})]:
            parser = CheckpointStream()
            parser.feed(initial + event_bytes({"type": "response.completed", "response": {
                "status": "completed", **response}}))
            self.assertEqual(parser.finish(), item)

    def test_missing_invalid_conflicting_or_unfinished_compactions_are_rejected(self):
        item = checkpoint_item()
        done = event_bytes({"type": "response.output_item.done", "item": item})
        samples = [done, b"response protection is unavailable", complete(),
                   event_bytes({"type": "response.failed"}), compact_complete(checkpoint_item(" ")),
                   compact_complete({"type": "compaction"}), done + compact_complete(),
                   done + event_bytes({"type": "response.completed", "response": {
                       "status": "completed", "output": [checkpoint_item("different")]}})]
        for output in ([], [item, item], [item, {"type": "function_call", "call_id": "never-execute"}]):
            samples.append(event_bytes({"type": "response.completed", "response": {
                "status": "completed", "output": output}}))
        for raw in samples:
            with self.subTest(raw=raw[:40]), self.assertRaises(OverflowFailure):
                parser = CheckpointStream()
                parser.feed(raw)
                parser.finish()


class FakeModel(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_POST(self):
        raw = self.rfile.read(int(self.headers["Content-Length"]))
        value = json.loads(decode_body(raw, self.headers.get("Content-Encoding", "identity")))
        metadata = value.get("client_metadata", {})
        compact = "compaction" in metadata.get("x-codex-turn-metadata", "")
        self.server.requests.append((len(raw), compact, value))
        if hasattr(self.server, "before_headers"):
            self.server.before_headers(compact)
        kind = "compaction" if compact else "generation"
        if getattr(self.server, "reject_request_kind", None) == kind:
            body = encode({"error": {"message": "Upload rejected by test gateway", "code": "gateway_expectation_failed"}})
            self.send_response(417)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        if (self.headers.get("X-OpenAI-Internal-Codex-Responses-Lite")
                and value.get("reasoning", {}).get("context") != "all_turns"):
            body = encode({"error": {"message": "Lite requires reasoning.context=all_turns",
                                     "param": "reasoning.context", "code": "unsupported_value"}})
            self.send_response(400)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        fail_after = getattr(self.server, "fail_after", None)
        fail = compact and (self.server.fail or (fail_after is not None and len(self.server.requests) > fail_after))
        body = b"data: {\"type\":\"response.created\"}\n\n" if fail else (compact_complete() if compact else complete())
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


class OverflowRelayTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        root = Path(self.temp.name)
        self.config = root / "config.toml"
        self.config.write_text('model="test"\nmodel_auto_compact_token_limit=220000\n', encoding="utf8")
        self.original_config = self.config.read_bytes()
        self.up = ThreadingHTTPServer(("127.0.0.1", 0), FakeModel)
        self.up.requests, self.up.fail = [], False
        self.up.fail_after = None
        self.server = InspectorServer(("127.0.0.1", 0), root / "data", self.config,
                                      "http://127.0.0.1:" + str(self.up.server_port) + "/v1")
        self.server.settings.update(packet_size_protection_enabled=True, budget_bytes=4000, auto_detect_providers=False)
        for server in (self.up, self.server):
            # server_close must finish SQLite writes before fixture cleanup.
            server.daemon_threads = False
            threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(self.cleanup)

    def cleanup(self):
        for server in (self.server, self.up):
            server.shutdown()
            server.server_close()
        self.temp.cleanup()

    def post(self, items, session="relay-test", headers=None, **fields):
        client = http.client.HTTPConnection("127.0.0.1", self.server.port, timeout=10)
        path = self.server.endpoint.split(str(self.server.port), 1)[1] + "/responses"
        client.request("POST", path, make_body(items, **fields),
                       {"Content-Type": "application/json", "session_id": session, **(headers or {})})
        response = client.getresponse()
        status, body = response.status, response.read()
        client.close()
        return status, body

    def diagnostics(self):
        end = time.monotonic() + 2
        while self.server.active_requests and time.monotonic() < end:
            time.sleep(.01)
        self.assertFalse(self.server.active_requests, "Relay diagnostics did not finish")
        return self.server.network_diagnostics.export()["records"]

    def test_small_cap_uses_high_level_even_on_rebuilt_summaries_and_keeps_uploads_bounded(self):
        self.server.settings.update(auto_detect_providers=True, auto_zstd_level_enabled=True, zstd_level=9)
        items = [message(i) for i in range(14)]
        for current in (items, items + [message("tail", 30)]):
            status, body = self.post(current, session="auto-overflow")
            self.assertEqual((status, body), (200, complete()))
            for _ in range(100):
                meta = self.server.store.list(limit=1)[0]
                if meta.get("state") == "complete":
                    break
                time.sleep(.005)
            self.assertEqual(meta["relay_zstd_level"], 16)
            self.assertEqual(meta["relay_content_encoding"], "zstd")
            self.assertEqual(meta["transport_content_encoding"], "zstd")
            self.assertEqual(meta["transport_zstd_level"], 16)
            self.assertLess(meta["relay_wire_bytes"], 3600)
        self.assertTrue(any(compact for _, compact, _ in self.up.requests))
        self.assertTrue(all(size <= 4000 for size, _, _ in self.up.requests))

    def test_live_budget_change_and_progress_until_the_original_request_is_written(self):
        self.server.settings.update(auto_detect_providers=True, auto_zstd_level_enabled=True, budget_bytes=1_000_000)
        history = [message(i, 13_000) for i in range(38)]
        self.assertEqual(self.post(history)[0], 200)
        self.assertGreater(self.up.requests[0][0], 100_000)
        self.up.requests.clear()
        client = http.client.HTTPConnection("127.0.0.1", self.server.port, timeout=10)
        try:
            client.request("POST", "/api/settings", '{"budget_bytes":100000}', {"Content-Type": "application/json"})
            self.assertEqual(json.loads(client.getresponse().read())["budget_bytes"], 100_000)
        finally:
            client.close()

        summary_seen, second_seen, original_seen = threading.Event(), threading.Event(), threading.Event()
        release_summary, release_second, release_original = threading.Event(), threading.Event(), threading.Event()

        def pause(compact):
            if not compact:
                original_seen.set()
                release_original.wait(10)
            elif not summary_seen.is_set():
                summary_seen.set()
                release_summary.wait(10)
            elif not second_seen.is_set():
                second_seen.set()
                release_second.wait(10)

        self.up.before_headers = pause
        with ThreadPoolExecutor(max_workers=1) as pool:
            result = pool.submit(self.post, history + [message("tail", 50, "user")])
            try:
                self.assertTrue(summary_seen.wait(6))
                pending = self.server.store.list(limit=1)[0]
                self.assertEqual((pending["state"], pending["request_stage"]), ("captured", "compacting"))
                self.assertEqual(pending["overflow_round"], 1)
                self.assertEqual(pending["overflow_budget_bytes"], 100_000)
                self.assertGreater(pending["overflow_original_wire_bytes"], 100_000)
                first = pending["overflow_original_wire_bytes"]
                self.assertEqual(pending["overflow_round_sizes"], [first, None])
                self.assertEqual(pending["overflow_round_durations_ms"], [])
                self.assertGreater(pending["overflow_round_started_ms"], 0)
                self.assertNotIn("relay_wire_bytes", pending)
                release_summary.set()
                self.assertTrue(second_seen.wait(6))
                second, _ = self.server.store.get(pending["id"])
                self.assertEqual(second["overflow_round_sizes"], [first, second["overflow_current_wire_bytes"], None])
                self.assertEqual(len(second["overflow_round_durations_ms"]), 1)
                self.assertGreater(second["overflow_round_started_ms"], pending["overflow_round_started_ms"])
                self.assertLess(second["overflow_current_wire_bytes"], first)
                self.assertGreater(second["overflow_current_wire_bytes"], 100_000)
                self.assertEqual(second["request_stage"], "compacting")
                release_second.set()
                self.assertTrue(original_seen.wait(6))
                end = time.monotonic() + 2
                while True:
                    sent = self.server.store.list(limit=1)[0]
                    if sent.get("request_stage") == "sent" or time.monotonic() >= end:
                        break
                    time.sleep(.01)
                self.assertEqual(sent["id"], pending["id"])
                self.assertEqual((sent["state"], sent["request_stage"]), ("captured", "sent"))
                self.assertGreater(sent["overflow_round"], 1)
                self.assertEqual(sent["overflow_round"], sent["overflow_compaction_calls"])
                self.assertEqual(len(sent["overflow_round_sizes"]), sent["overflow_round"] + 1)
                self.assertEqual(sent["overflow_round_sizes"][:2], second["overflow_round_sizes"][:2])
                self.assertEqual(sent["overflow_round_sizes"][-1], sent["relay_wire_bytes"])
                self.assertNotIn(None, sent["overflow_round_sizes"])
                self.assertEqual(len(sent["overflow_round_durations_ms"]), sent["overflow_round"])
                self.assertEqual(sent["overflow_round_durations_ms"][:1], second["overflow_round_durations_ms"])
                self.assertIsNone(sent["overflow_round_started_ms"])
                trend = self.server.store.list(limit=1, trend=True)[0]
                for field in ("overflow_round_sizes", "overflow_round_started_ms", "overflow_round_durations_ms"):
                    self.assertNotIn(field, trend)
                self.assertEqual(sent["relay_wire_bytes"], self.up.requests[-1][0])
                self.assertTrue(all(size <= 100_000 for size, _, _ in self.up.requests))
            finally:
                release_summary.set()
                release_second.set()
                release_original.set()
            self.assertEqual(result.result(), (200, complete()))

    def test_http_first_reuse_clear_and_native_threshold_unchanged(self):
        items = [message(i) for i in range(14)]
        for sample in (items, items + [message("new", 80)], [message("native-compact", 30)]):
            status, body = self.post(sample)
            self.assertEqual(status, 200)
            self.assertEqual(body, complete())
        self.assertTrue(any(compact for _, compact, _ in self.up.requests))
        self.assertEqual(sum(not compact for _, compact, _ in self.up.requests), 3)
        self.assertTrue(all(size <= 4000 for size, _, _ in self.up.requests))
        self.assertEqual(self.config.read_bytes(), self.original_config)
        with closing(sqlite3.connect(self.server.overflow.path)) as db:
            self.assertEqual(db.execute("SELECT count(*) FROM mappings").fetchone()[0], 0)

    def test_http_native_overflow_uses_one_original_compaction_and_restores_uncovered_suffix(self):
        contexts = [native_context(1, "codex_apps_open_page"), native_context(2, "future_agent_context_v9")]
        history = [message(i, 700) for i in range(70)] + contexts + [message(i, 700) for i in range(70, 140)]
        value = json.loads(native_body(history))
        raw = make_body(value["input"], client_metadata=value["client_metadata"])
        original, _ = prepare_request(raw, {}, "POST", "/responses", "zstd")
        budget = len(original) * 99 // 100
        self.server.settings.update(budget_bytes=budget, auto_detect_providers=True)
        status, body = self.post(value["input"], client_metadata=value["client_metadata"])
        self.assertEqual((status, body), (200, compact_complete()))
        self.assertEqual(len(self.up.requests), 1)
        size, compact, request = self.up.requests[0]
        self.assertTrue(compact)
        self.assertLessEqual(size, budget)
        cut = len(request["input"]) - 1
        self.assertGreater(cut, len(history) * 3 // 4)
        self.assertLess(cut, len(history))
        self.assertEqual(request, {**value, "input": history[:cut] + [value["input"][-1]]})
        followup = message("next", 90, "user")
        self.assertEqual(self.post([checkpoint_item(), followup]), (200, complete()))
        self.assertEqual(self.up.requests[-1][2]["input"], [checkpoint_item(), *history[cut:], followup])

    def native_tool_history(self):
        prefix = [message(i, 400) for i in range(6)]
        suffix = [{"type": "reasoning", "encrypted_content": "reasoning-opaque"},
                  {"type": "custom_tool_call", "name": "exec", "call_id": "test-group", "input": "inspect"},
                  {"type": "custom_tool_call_output", "call_id": "test-group", "output": "answer" * 260}]
        return prefix, suffix

    def post_native(self, history, **options):
        value = json.loads(native_body(history))
        return self.post(value["input"], client_metadata=value["client_metadata"], **options)

    def test_native_tool_group_survives_small_requests_restart_and_next_native_compaction(self):
        prefix, suffix = self.native_tool_history()
        self.assertEqual(self.post_native(prefix + suffix), (200, compact_complete()))
        self.assertEqual(len(self.up.requests), 1)
        self.assertEqual(self.up.requests[0][2]["input"], [*prefix, {"type": "compaction_trigger"}])
        self.server.overflow = OverflowCompactor(self.server.cache_dir)
        retained, next_user = message("retained", 40, "user"), message("H", 90, "user")
        checkpoint = checkpoint_item(id="server-id")
        expected = [retained, checkpoint, *suffix, next_user]
        self.server.settings.update(packet_size_protection_enabled=False)
        for request in ([retained, checkpoint, next_user], expected, [retained, checkpoint, next_user]):
            self.assertEqual(self.post(request), (200, complete()))
            self.assertEqual(self.up.requests[-1][2]["input"], expected)
        self.server.settings.update(packet_size_protection_enabled=True)
        updated = checkpoint_item("S2")
        response = compact_complete(updated)
        with patch(__name__ + ".compact_complete", return_value=response):
            self.assertEqual(self.post_native([retained, checkpoint, next_user]), (200, response))
        self.assertEqual(self.up.requests[-1][2]["input"], [*expected, {"type": "compaction_trigger"}])
        self.assertEqual(self.post([updated, next_user]), (200, complete()))
        self.assertEqual(self.up.requests[-1][2]["input"], [updated, next_user])
        self.diagnostics()
        with closing(sqlite3.connect(self.server.data_dir / "native-compaction.sqlite")) as db:
            self.assertIsNotNone(db.execute("SELECT retired FROM tails").fetchone()[0])

    def test_retirement_waits_for_delivery_and_only_reclaims_superseded_history(self):
        def exchange():
            return NativeTail(self.server.data_dir, "local", {"session_id": "same"})

        def save(tag):
            from packet_inspector.sharing_credentials import protect
            state = exchange()
            state.pending = digest("same"), protect(encode([message(tag, 40)]))
            state._commit(checkpoint_item(tag))

        def active():
            with closing(sqlite3.connect(self.server.data_dir / "native-compaction.sqlite")) as db:
                return dict(db.execute("SELECT tag,retired IS NULL FROM tails"))

        save("first")
        old = digest("first")
        state = exchange()
        headers = {"session_id": "same"}
        state.restore(native_body([checkpoint_item("first")]), headers)
        reply = compact_complete(checkpoint_item("full"))
        stream = state.prepare_response([reply[:10], reply[10:]])
        self.assertEqual(next(stream), reply[:10])
        stream.close()
        self.assertEqual(active(), {old: True})
        self.assertEqual(b"".join(state.prepare_response([reply])), reply)
        self.assertEqual(active(), {old: False})
        exchange().restore(make_body([checkpoint_item("first")]), headers)
        self.assertEqual(active(), {old: True})
        self.assertEqual(b"".join(state.prepare_response([reply])), reply)
        save("live")
        with patch("packet_inspector.native_tail.time.time", return_value=time.time() + 8 * 86400):
            save("later")
        self.assertEqual(active(), {digest("live"): True, digest("later"): True})

    def test_restoration_keeps_prior_body_rewrites_and_rechecks_the_combined_size(self):
        prefix, suffix = self.native_tool_history()
        self.assertEqual(self.post_native(prefix + suffix), (200, compact_complete()))
        supplied = [checkpoint_item(), message("original", 80, "user")]
        revised = [checkpoint_item(), message("rewritten", 100, "user")]
        with patch.object(self.server.direct_images, "rewrite",
                          return_value=(make_body(revised), {"image_direct_count": 1})):
            self.assertEqual(self.post(supplied), (200, complete()))
        self.assertEqual(self.up.requests[-1][2]["input"], [revised[0], *suffix, revised[1]])
        self.assertGreater(self.up.requests[-1][0], len(make_body(revised)))
        # The original request fits. Its restored history pushes it over budget.
        larger = [checkpoint_item(), message("larger", 2600, "user")]
        self.assertLess(len(make_body(larger)), 4000)
        self.up.requests.clear()
        with patch(__name__ + ".compact_complete", return_value=compact_complete(checkpoint_item("auxiliary"))):
            self.assertEqual(self.post(larger), (200, complete()))
        self.assertEqual([compact for _, compact, _ in self.up.requests], [True, False])
        self.assertEqual(self.up.requests[0][2]["input"][:-1], [checkpoint_item(), *suffix])
        self.assertTrue(all(size <= 4000 for size, _, _ in self.up.requests))

    def test_native_exact_limit_and_disabled_protection_leave_the_original_request_untouched(self):
        prefix, suffix = self.native_tool_history()
        request = json.loads(native_body(prefix + suffix))
        exact = len(make_body(request["input"], client_metadata=request["client_metadata"]))
        for enabled, budget in [(True, exact), (False, exact - 1)]:
            self.server.settings.update(packet_size_protection_enabled=enabled, budget_bytes=budget)
            self.assertEqual(self.post_native(prefix + suffix), (200, compact_complete()))
            self.assertEqual(self.up.requests[-1], (exact, True, request))
        self.assertEqual(len(self.up.requests), 2)
        self.assertFalse((self.server.data_dir / "native-compaction.sqlite").exists())

    def test_native_user_suffix_or_storage_pressure_keeps_full_compaction(self):
        prefix, suffix = self.native_tool_history()
        user = message("must-be-retained", 1900, "user")
        cases = [([*prefix, user], 64 * 1024 * 1024), ([*prefix, *suffix], 1)]
        for i, (history, capacity) in enumerate(cases):
            self.up.requests.clear()
            with patch("packet_inspector.native_tail.MAX_TAIL_BYTES", capacity):
                self.assertEqual(self.post_native(history, session=f"full-{i}"), (200, compact_complete()))
            self.assertEqual(len(self.up.requests), 2)
            self.assertTrue(all(compact and size <= 4000 for size, compact, _ in self.up.requests))
            final = self.up.requests[-1][2]["input"]
            self.assertEqual(final[-2:], [history[-1], {"type": "compaction_trigger"}])
            self.assertEqual(ciphertext(final), "opaque-checkpoint")
        self.assertEqual(self.post([checkpoint_item()]), (200, complete()))
        self.assertEqual(self.up.requests[-1][2]["input"], [checkpoint_item()])

    def test_incomplete_or_unsaved_partial_checkpoint_is_never_published(self):
        prefix, suffix = self.native_tool_history()
        self.up.fail = True
        status, error = self.post_native(prefix + suffix)
        self.assertEqual(status, 502)
        self.assertEqual(json.loads(error)["error"]["code"], "overflow_compaction_incomplete")
        self.up.fail = False
        with patch.object(NativeTail, "_commit", side_effect=sqlite3.OperationalError("disk unavailable")):
            status, error = self.post_native(prefix + suffix)
        self.assertEqual(status, 503)
        self.assertEqual(json.loads(error)["error"]["code"], "native_tail_write")
        self.assertNotIn(b"opaque-checkpoint", error)
        failure = event_bytes({"type": "response.failed", "response": {"status": "failed"}})
        with patch(__name__ + ".compact_complete", return_value=failure):
            self.assertEqual(self.post_native(prefix + suffix), (200, failure))
        self.assertEqual(self.post([checkpoint_item()]), (200, complete()))
        self.assertEqual(self.up.requests[-1][2]["input"], [checkpoint_item()])
        with closing(sqlite3.connect(self.server.data_dir / "native-compaction.sqlite")) as db:
            self.assertEqual(db.execute("SELECT count(*) FROM tails").fetchone()[0], 0)

    def test_native_tail_is_scoped_and_rejects_conflicting_tool_results(self):
        prefix, suffix = self.native_tool_history()
        headers = {"ChatGPT-Account-Id": "fixture", "Authorization": "Bearer first"}
        for _ in range(2):
            self.assertEqual(self.post_native(prefix + suffix, headers=headers), (200, compact_complete()))
        for opts in ({"session": "other", "headers": headers}, {"headers": {"ChatGPT-Account-Id": "other"}}):
            status, error = self.post([checkpoint_item()], **opts)
            self.assertEqual(status, 409)
            self.assertEqual(json.loads(error)["error"]["code"], "native_tail_scope")
        status, error = self.post([checkpoint_item(), {**suffix[-1], "output": "changed"}], headers=headers)
        self.assertEqual(status, 409)
        self.assertEqual(json.loads(error)["error"]["code"], "native_tail_conflict")
        self.assertEqual(len(self.up.requests), 2)
        headers["Authorization"] = "Bearer refreshed"
        self.assertEqual(self.post([checkpoint_item(), suffix[-1]], headers=headers), (200, complete()))
        self.assertEqual(self.up.requests[-1][2]["input"], [checkpoint_item(), *suffix])

    def test_next_partial_compaction_replaces_tail_only_after_a_valid_response(self):
        prefix, first = self.native_tool_history()
        self.assertEqual(self.post_native(prefix + first), (200, compact_complete()))
        checkpoint = checkpoint_item()
        second = [{**i, "call_id": "second"} if "call_id" in i else i for i in first]
        question = message("later", 400, "user")
        next_input = [checkpoint, question, *second]
        status, error = self.post_native(next_input)
        self.assertEqual(status, 502)
        self.assertEqual(json.loads(error)["error"]["code"], "native_tail_collision")
        new_checkpoint = checkpoint_item("different")
        reply = compact_complete(new_checkpoint)
        with patch(__name__ + ".compact_complete", return_value=reply):
            self.assertEqual(self.post_native(next_input), (200, reply))
        self.assertEqual(len(self.up.requests), 3)
        self.assertEqual(self.up.requests[-1][2]["input"],
                         [checkpoint, *first, question, {"type": "compaction_trigger"}])
        for item, expected in ((checkpoint, first), (new_checkpoint, second)):
            self.assertEqual(self.post([item]), (200, complete()))
            self.assertEqual(self.up.requests[-1][2]["input"], [item, *expected])

    def test_rebuilt_image_history_stays_inline_and_reuses_the_same_checkpoint(self):
        from tests.test_image_isolation import image_part
        self.server.settings.update(budget_bytes=10000)
        photos = [{"role":"user", "content":[image_part(1024)]} for _ in range(4)]
        items = photos + [message(i, 700) for i in range(14)]
        self.assertEqual(self.post(items)[0], 200)
        def kinds(value):
            return [row["content"][0]["type"] for row in value["input"][:4]]
        self.assertTrue(self.up.requests[0][1])
        self.assertEqual(kinds(self.up.requests[0][2]), ["input_image"] * 4)
        sent = self.up.requests[-1][2]
        self.assertEqual(kinds(sent), ["input_image"] * 4)
        first_count = len(self.up.requests)
        self.assertEqual(self.post(items + [message("next", 25)])[0], 200)
        self.assertEqual(len(self.up.requests), first_count + 1)
        self.assertTrue(self.up.requests[-1][2]["input"][:-1] == sent["input"])
        self.assertTrue(all(size <= 10000 for size, _, _ in self.up.requests))
        with self.server.overflow._connect() as db:
            saved = db.execute("SELECT output FROM mappings").fetchone()[0]
            self.assertNotIn("image_url", saved.decode())

    def test_http_overflow_and_cache_reuse_preserve_standalone_delegations(self):
        self.server.settings["budget_bytes"] = 6000
        notices = [delegation_notice(n) for n in range(1, 6)]
        notices += [native_context(1, "codex_apps_open_page"), native_context(2, "future_agent_context_v9")]
        notice_ids = {i["id"] for i in notices}
        items = [message(i) for i in range(7)] + notices + [message(i) for i in range(7, 14)]
        for current in (items, items + [message("new", 30)]):
            status, body = self.post(current, session="delegation-test")
            self.assertEqual((status, body), (200, complete()))
        requests = self.up.requests
        self.assertTrue(any(compact for _, compact, _ in requests))
        final = [body for _, compact, body in requests if not compact]
        self.assertEqual(len(final), 2)
        self.assertTrue(all(size <= 6000 for size, _, _ in requests))
        for body in final:
            self.assertEqual([i for i in body["input"] if i.get("id") in notice_ids], notices)
        self.assertEqual(self.config.read_bytes(), self.original_config)

    def test_http_true_orphan_still_returns_pairing_error_without_upstream_calls(self):
        for item in (delegation_notice(), native_context()):
            with self.subTest(item=item["id"]):
                orphan = {**item, "call_id": "missing-real-call"}
                status, body = self.post([message(i) for i in range(14)] + [orphan, message("latest", 30)])
                self.assertEqual(status, 413)
                self.assertEqual(json.loads(body)["error"]["code"], "overflow_tool_pairing")
                self.assertEqual(self.up.requests, [])

    def test_failed_compaction_never_sends_original_turn(self):
        self.up.fail = True
        status, body = self.post([message(i) for i in range(14)])
        self.assertEqual(status, 502)
        self.assertEqual(json.loads(body)["error"]["code"], "overflow_compaction_incomplete")
        self.assertTrue(self.up.requests)
        self.assertTrue(all(compact for _, compact, _ in self.up.requests))

    def test_http_plain_text_instead_of_v2_does_not_reach_client_or_send_generation(self):
        with patch(__name__ + ".compact_complete", return_value=complete("private text handoff")):
            status, body = self.post([message(i) for i in range(14)])
        self.assertEqual(status, 502)
        self.assertEqual(json.loads(body)["error"]["code"], "overflow_compaction_missing_item")
        self.assertNotIn(b"private text handoff", body)
        self.assertEqual([compact for _, compact, _ in self.up.requests], [True])
        self.assertEqual(self.server.overflow.cache_status()["entries"], 0)

    def test_http_resumes_a_large_chat_with_a_100_kb_upload_limit(self):
        budget = 100_000
        self.server.settings.update(budget_bytes=budget, zstd_level=1, auto_detect_providers=True)
        items = [message(i, 22_000) for i in range(112)]
        self.up.fail_after = 3
        status, body = self.post(items)
        self.assertEqual(status, 502)
        self.assertEqual(json.loads(body)["error"]["code"], "overflow_compaction_incomplete")
        first_attempt = list(self.up.requests)
        self.assertEqual(len(first_attempt), 4)
        self.assertTrue(all(compact for _, compact, _ in first_attempt))
        local, upstream = self.diagnostics()
        self.assertEqual(local["kind"], "local_request_error")
        self.assertEqual(local["session_id"], "relay-test")
        self.assertEqual(local["error_code"], "overflow_compaction_incomplete")
        self.assertEqual(local["status"], 502)
        self.assertFalse(local["request_sent"])
        progress = local["overflow"]
        self.assertEqual(progress["stage"], "request_summary")
        self.assertEqual(progress["budget_bytes"], budget)
        failed = self.server.store.list(limit=1)[0]
        self.assertEqual(failed["state"], "relay_error")
        self.assertEqual(failed["request_stage"], "compacting")
        self.assertEqual(failed["overflow_budget_bytes"], budget)
        self.assertEqual(failed["overflow_round"], 4)
        self.assertEqual(failed["overflow_covered_items"], progress["resumable_covered_items"])
        self.assertEqual(failed["overflow_current_wire_bytes"], progress["rounds"][-1]["wire_bytes_before"])
        self.assertNotIn("relay_wire_bytes", failed)
        self.assertEqual(progress["input_items"], len(items))
        self.assertGreater(progress["initial_wire_bytes"], budget)
        self.assertEqual(progress["resumed_covered_items"], 0)
        rounds = progress["rounds"]
        self.assertEqual(failed["overflow_round_sizes"],
                         [attempt["wire_bytes_before"] for attempt in rounds] + [None])
        self.assertEqual(len(failed["overflow_round_durations_ms"]), len(rounds))
        self.assertIsNone(failed["overflow_round_started_ms"])
        for duration, attempt in zip(failed["overflow_round_durations_ms"], rounds):
            self.assertGreaterEqual(duration, attempt["summary_wait_ms"])
        self.assertFalse(rounds[0]["includes_prior_summary"])
        self.assertEqual([attempt["summary_request_bytes"] for attempt in rounds],
                         [size for size, _, _ in first_attempt])
        for previous, attempt in zip(rounds, rounds[1:]):
            self.assertEqual(previous["saved_as"], "progress")
            self.assertLess(previous["wire_bytes_after"], previous["wire_bytes_before"])
            self.assertLess(previous["rebuilt_input_items"], len(items))
            self.assertTrue(attempt["includes_prior_summary"])
            self.assertEqual(attempt["covered_before"], previous["planned_covered_items"])
            self.assertGreater(attempt["planned_covered_items"], attempt["covered_before"])
            self.assertEqual(attempt["wire_bytes_before"], previous["wire_bytes_after"])
        failed_round = rounds[-1]
        self.assertEqual(progress["resumable_covered_items"], failed_round["covered_before"])
        self.assertEqual(failed_round["summary_http_status"], 200)
        self.assertNotIn("wire_bytes_after", failed_round)
        self.assertEqual(failed_round["upstream_diagnostic_id"], upstream["id"])
        self.assertEqual(upstream["summary_round"], 4)
        self.assertEqual(upstream["error_code"], "overflow_compaction_incomplete")
        serialized = json.dumps(progress)
        self.assertNotIn(items[0]["content"][0]["text"][:80], serialized)
        self.assertNotIn("Checkpoint: preserve reference 7319.", serialized)

        self.server.settings["capture_enabled"] = False
        self.up.requests.clear()
        self.up.fail_after = 0
        self.assertEqual(self.post(items)[0], 502)
        records = self.diagnostics()
        resumed = records[0]
        self.assertEqual(resumed["session_id"], "relay-test")
        self.assertIsNone(resumed["packet_id"])
        self.assertEqual(resumed["overflow"]["resumed_covered_items"], progress["resumable_covered_items"])
        self.assertEqual(resumed["overflow"]["cache_candidates"][0]["result"], "matched")
        self.assertTrue(resumed["overflow"]["rounds"][0]["includes_prior_summary"])
        self.assertEqual(self.up.requests, [first_attempt[-1]])

        self.up.requests.clear()
        self.up.fail_after = None
        self.server.settings["capture_enabled"] = True
        self.assertEqual(self.post(items), (200, complete()))
        self.assertEqual(self.diagnostics(), records)
        summaries, final = self.up.requests[:-1], self.up.requests[-1]
        recovered = self.server.store.list(limit=1)[0]
        self.assertTrue(recovered["overflow_cache_hit"])
        self.assertEqual(recovered["overflow_round_sizes"][0], failed["overflow_round_sizes"][-2])
        self.assertEqual(recovered["overflow_round_sizes"][-1], final[0])
        self.assertEqual(len(recovered["overflow_round_sizes"]), len(summaries) + 1)
        self.assertEqual(len(recovered["overflow_round_durations_ms"]), len(summaries))
        self.assertGreater(len(summaries), 8)
        self.assertEqual(summaries[0][2]["input"], first_attempt[-1][2]["input"])
        self.assertEqual(ciphertext(summaries[0][2]["input"]), "opaque-checkpoint")
        self.assertTrue(all(size <= budget for size, _, _ in first_attempt + self.up.requests))
        self.assertTrue(all(compact for _, compact, _ in summaries))
        self.assertFalse(final[1])
        self.assertEqual(final[2]["input"][-1], items[-1])
        self.assertEqual(self.config.read_bytes(), self.original_config)

    def test_http_417_during_compaction_is_linked_to_the_local_502(self):
        self.up.reject_request_kind = "compaction"
        status, body = self.post([message(i) for i in range(14)])
        self.assertEqual(status, 502)
        self.assertEqual(json.loads(body)["error"]["code"], "overflow_compaction_upstream_error")
        local, upstream = self.diagnostics()
        self.assertEqual(local["status"], 502)
        self.assertFalse(local["request_sent"])
        self.assertEqual(local["overflow"]["stage"], "request_summary")
        failed_round, = local["overflow"]["rounds"]
        self.assertEqual(failed_round["summary_http_status"], 417)
        self.assertEqual(failed_round["upstream_diagnostic_id"], upstream["id"])
        self.assertEqual(upstream["status"], 417)
        self.assertIn("gateway_expectation_failed", upstream["error_body"]["text"])
        self.assertTrue(all(compact for _, compact, _ in self.up.requests))

    def test_http_417_after_compaction_records_upstream_status_and_final_upload(self):
        self.up.reject_request_kind = "generation"
        status, body = self.post([message(i) for i in range(14)])
        self.assertEqual(status, 417)
        self.assertEqual(json.loads(body)["error"]["code"], "gateway_expectation_failed")
        diagnostic, = self.diagnostics()
        self.assertEqual(diagnostic["kind"], "request_error")
        self.assertEqual(diagnostic["request_kind"], "responses")
        self.assertEqual(diagnostic["session_id"], "relay-test")
        self.assertEqual(diagnostic["status"], 417)
        self.assertTrue(diagnostic["downstream_headers_sent"])
        self.assertIn("gateway_expectation_failed", diagnostic["error_body"]["text"])
        wire_bytes, compact, _ = self.up.requests[-1]
        self.assertFalse(compact)
        progress = diagnostic["overflow"]
        self.assertEqual(progress["stage"], "ready_to_forward")
        self.assertEqual(progress["final_wire_bytes"], wire_bytes)
        self.assertEqual(diagnostic["flow"]["uploaded_body_bytes"], wire_bytes)
        self.assertLessEqual(wire_bytes, progress["budget_bytes"])
        self.assertEqual(progress["rounds"][-1]["saved_as"], "fitting")

    def test_lite_http_compaction_keeps_required_context_and_fits_budget(self):
        reasoning = {"effort": "max", "summary": "detailed", "context": "all_turns"}
        status, body = self.post([message(i) for i in range(14)], session="lite-test",
                                 headers={"X-OpenAI-Internal-Codex-Responses-Lite": "1"}, reasoning=reasoning)
        self.assertEqual(status, 200)
        self.assertEqual(body, complete())
        self.assertTrue(any(compact for _, compact, _ in self.up.requests))
        self.assertEqual(sum(not compact for _, compact, _ in self.up.requests), 1)
        self.assertTrue(all(size <= 4000 for size, _, _ in self.up.requests))
        self.assertTrue(all(value["reasoning"] == reasoning for _, _, value in self.up.requests))

    def test_upstream_parameter_error_is_visible_and_original_is_not_sent(self):
        status, body = self.post([message(i) for i in range(14)],
                                 headers={"X-OpenAI-Internal-Codex-Responses-Lite": "1"})
        self.assertEqual(status, 502)
        error = json.loads(body)["error"]
        self.assertEqual(error["code"], "overflow_compaction_upstream_error")
        self.assertIn("reasoning.context=all_turns", error["message"])
        self.assertTrue(self.up.requests)
        self.assertTrue(all(compact for _, compact, _ in self.up.requests))

    def test_disabled_feature_is_existing_passthrough(self):
        self.server.settings["packet_size_protection_enabled"] = False
        self.assertEqual(self.post([message(i) for i in range(14)])[0], 200)
        self.assertEqual(len(self.up.requests), 1)
        self.assertGreater(self.up.requests[0][0], 4000)
        self.assertFalse(self.server.overflow.path.exists())


if __name__ == "__main__":
    unittest.main()
