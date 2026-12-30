import json
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

from packet_inspector import memory_diagnostics as memory, memory_trace as trace


def event(pid, **dump):
    return {"ph": "v", "pid": pid, "args": {"dumps": dump}}


def size(value):
    return {"units": "bytes", "value": value}


BATCH = json.dumps({"value": [
    event(11, process_totals={"private_footprint_bytes": "3000000"}),
    event(11, allocators={
        "malloc": {"attrs": {"size": size("a00000"), "effective_size": size("800000")}},
        "partition_alloc/partitions/array_buffer": {"attrs": {"size": size("400000"),
                                                             "allocated_objects_size": size("300000"),
                                                             "virtual_size": size("feed")}},
        "skia": {"attrs": {"effective_size": size("0")}},
        "gpu": {"attrs": {"effective_size": {"units": "objects", "value": "400000"}}},
        "v8": {"attrs": {"effective_size": size("-ab")}},
        "canvas": {"attrs": {"effective_size": size("secret")}},
        "https://secret": {"attrs": {"effective_size": size("1000")}},
    }),
    event(12, process_totals={"private_footprint_bytes": "BAD"}, allocators={
        "malloc": {"attrs": {"effective_size": size("F00000")}}}),
    {"pid": 11, "ph": "M", "name": "secret"},
]})


class Receiver:
    def __init__(self):
        self.DevToolsProtocolEventReceived = self
        self.handler = None

    def __iadd__(self, callback):
        self.handler = callback
        return self

    def __isub__(self, callback):
        if self.handler == callback:
            self.handler = None
        return self

    def emit(self, payload):
        if self.handler:
            self.handler(None, SimpleNamespace(ParameterObjectAsJson=payload))


class TraceTests(unittest.TestCase):
    def setUp(self):
        self.core = Mock()
        self.form = Mock()
        self.form.browser.webview.CoreWebView2 = self.core
        self.events = {"Tracing.dataCollected": Receiver(), "Tracing.tracingComplete": Receiver()}
        self.core.GetDevToolsProtocolEventReceiver.side_effect = self.events.__getitem__
        self.core.CallDevToolsProtocolMethodAsync.side_effect = self.call
        self.calls = []
        self.fault = None
        self.data = BATCH

    def call(self, method, raw):
        self.calls.append(method)
        params = json.loads(raw)
        if method == "Tracing.start":
            self.assertEqual(params["traceConfig"]["includedCategories"], ["disabled-by-default-memory-infra"])
            self.assertEqual(params["traceConfig"]["memoryDumpConfig"]["triggers"], [])
        if method == "Tracing.requestMemoryDump":
            self.assertEqual(params, {"levelOfDetail": "light", "deterministic": False})
        if method == "Tracing.end":
            self.events["Tracing.dataCollected"].emit(self.data)
            self.events["Tracing.tracingComplete"].emit('{"dataLossOccurred": false}')
        return SimpleNamespace(IsCompleted=True, IsFaulted=self.fault == method, IsCanceled=False,
                               Result='{"success": true}')

    def capture(self):
        result = trace.capture(self.form, 11, lambda form, fn: fn())
        self.assertTrue(all(r.handler is None for r in self.events.values()))
        return result

    def test_only_target_and_known_byte_counters_survive(self):
        self.assertEqual(self.capture(), {"status": "ok", "private_footprint_mib": 48,
                                          "effective_mib": {"malloc": 8, "skia": 0},
                                          "breakdown_mib": {"array_buffer": {"size": 4, "allocated_objects_size": 3}}})
        self.assertEqual(trace.summarize([BATCH], 99), {"status": "missing_allocators"})

    def test_external_recording_never_stopped(self):
        self.fault = "Tracing.start"
        self.assertEqual(self.capture(), {"status": "start_failed"})
        self.assertEqual(self.calls, ["Tracing.start"])

    def test_timeout_pairs_only_late_success_with_end(self):
        for failed in (False, True):
            with self.subTest(failed=failed):
                task = Mock(IsCompleted=False, IsFaulted=failed, IsCanceled=False)
                self.core.CallDevToolsProtocolMethodAsync.side_effect = [task, None]
                self.core.CallDevToolsProtocolMethodAsync.reset_mock()
                with patch.dict(sys.modules, {"System": SimpleNamespace(Action=lambda fn: fn)}), \
                        patch.object(trace, "_TIMEOUT", 0):
                    self.assertEqual(self.capture(), {"status": "start_timeout"})
                task.GetAwaiter.return_value.OnCompleted.call_args.args[0]()
                methods = [call.args[0] for call in self.core.CallDevToolsProtocolMethodAsync.call_args_list]
                self.assertEqual(methods, ["Tracing.start"] if failed else ["Tracing.start", "Tracing.end"])

    def test_end_and_detach_even_on_failure(self):
        self.fault = "Tracing.requestMemoryDump"
        self.assertEqual(self.capture(), {"status": "dump_failed"})
        self.assertEqual(self.calls, ["Tracing.start", "Tracing.requestMemoryDump", "Tracing.end"])

    def test_bounded_trace_and_parse_errors_discarded(self):
        with patch.object(trace, "_MAX_CHARS", 30):
            self.assertEqual(self.capture(), {"status": "incomplete"})
        self.data = "secret"
        self.assertEqual(self.capture(), {"status": "parse_failed"})


class RendererJournalTests(unittest.TestCase):
    def setUp(self):
        directory = TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.journal = memory.RendererJournal(Path(directory.name))
        self.window = Mock()
        probe = patch.object(memory, "capture")
        self.capture = probe.start()
        self.addCleanup(probe.stop)
        self.capture.return_value = {"status": "ok", "effective_mib": {"malloc": 20}}

    def feed(self, now, private, pid=11, **page):
        view = {"renderer_pid": pid, "visible": True, "js_used_mib": 5, **page}
        self.journal.sample(self.window, {"time": str(now), "version": "dev", "windows": {"main": view},
                                         "processes": [{"pid": pid, "private_mib": private}]}, now)
        if self.journal.worker:
            self.journal.worker.join(2)
            self.assertFalse(self.journal.worker.is_alive())

    def samples(self):
        return json.loads(self.journal.path.read_text())["samples"]

    def test_cumulative_growth_and_drop_and_new_process(self):
        self.feed(0, 100)
        self.feed(30, 160)  # cooldown
        self.feed(120, 130)
        self.capture.return_value = {"status": "ok", "effective_mib": {"malloc": 32, "v8": 4}}
        self.feed(150, 149)
        self.feed(270, 101)
        self.feed(390, 104, pid=54)
        rows = self.samples()
        self.assertEqual([row["reason"] for row in rows], ["baseline", "growth", "drop", "baseline"])
        self.assertEqual(rows[1]["effective_delta_mib"], {"malloc": 12})
        self.assertEqual(rows[2]["private_delta_mib"], -48)
        self.assertNotIn("since", rows[3])

    def test_skips_hidden_unavailable_and_inflight(self):
        self.feed(0, 100, visible=False)
        self.feed(120, 200, hidden=True)
        self.feed(240, 300, pid=None)
        self.journal.worker = Mock()
        self.journal.worker.is_alive.return_value = True
        self.journal.sample(self.window, {}, 400)
        self.capture.assert_not_called()

    def test_failure_keeps_baseline_and_history_is_bounded(self):
        self.feed(0, 100)
        self.capture.return_value = {"status": "dump_failed"}
        self.feed(120, 160)
        self.feed(270, 170)
        self.capture.return_value = {"status": "ok", "effective_mib": {"malloc": 32}}
        self.feed(420, 165)
        self.assertEqual(len(self.samples()), 3)
        self.assertEqual(self.samples()[-1]["private_delta_mib"], 65)
        for i in range(18):
            self.feed(540 + i * 120, 230 + i * 60)
        self.assertEqual(len(self.samples()), 16)

    def test_restart_keeps_one_previous_run(self):
        self.feed(0, 90)
        directory = self.journal.path.parent
        for stamp in (300, 600):
            self.journal = memory.RendererJournal(directory)
            self.feed(stamp, 80)
        old = json.loads((directory / "renderer-previous.json").read_text())
        self.assertEqual(old["samples"][0]["time"], "300")
        self.assertEqual(self.samples()[0]["time"], "600")
        self.assertEqual(len(list(directory.iterdir())), 2)
