import json
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import Mock, patch

from packet_inspector import memory_diagnostics as memory


def sample(now, mib, pid=12):
    return {"time": str(now), "private_mib": mib, "windows": {},
            "processes": [{"pid": pid, "role": "main_renderer", "private_mib": mib, "cpu_seconds": now / 2}]}


class MemoryDiagnosticsTests(unittest.TestCase):
    def setUp(self):
        logical_cpus = patch.object(memory.os, "cpu_count", return_value=20)
        logical_cpus.start()
        self.addCleanup(logical_cpus.stop)
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.journal = memory.MemoryJournal(self.root)
        self.path = self.journal.directory

    def test_normal_operation_keeps_one_snapshot_and_a_bounded_window(self):
        for i in range(20):
            self.journal.record(sample(i * 30, 180 + i), i * 30)
        self.assertEqual([p.name for p in self.path.iterdir()], ["latest.json"])
        latest = json.loads((self.path / "latest.json").read_text())
        self.assertEqual(latest["delta_seconds"], 300)
        self.assertEqual(latest["processes"][0]["delta_mib"], 10)
        self.assertEqual(len(self.journal.recent), 11)

    def test_cpu_events_use_last_interval_and_only_continuing_processes(self):
        self.journal.record(sample(0, 210), 0)
        self.journal.record(sample(30, 210), 30)
        current = sample(60, 210)
        current["processes"][0]["cpu_seconds"] = 60
        current["processes"].append({"pid": 13, "role": "gpu", "private_mib": 5, "cpu_seconds": 100})
        self.journal.record(current, 60)
        self.assertEqual(current["cpu_percent"], 7.5)
        self.assertEqual(current["cpu_interval_seconds"], 30)
        self.assertEqual(current["processes"][0]["cpu_percent"], 7.5)
        self.assertNotIn("cpu_percent", current["processes"][1])
        event = json.loads(next(self.path.glob("event-*.json")).read_text())
        self.assertTrue(event["high_cpu"])
        self.assertFalse(event["high_total"])
        self.assertEqual(event["triggered_at"], "60")
        self.assertEqual(event["growing_pids"], [])
        restarted = sample(90, 210)
        self.journal.record(restarted, 90)
        self.assertNotIn("cpu_percent", restarted)

    def test_cpu_conversion_failure_preserves_memory_and_growth_events(self):
        api, process = Mock(), Mock()
        process.GetProcessMemoryInfo.return_value = {"PagefileUsage": 281 * memory.MIB,
                                                    "WorkingSetSize": 224 * memory.MIB}
        process.GetProcessTimes.side_effect = ModuleNotFoundError("win32timezone")
        with patch.dict(sys.modules, {"win32api": api, "win32process": process}):
            row = memory._process(12, "main_renderer")
        api.OpenProcess.return_value.Close.assert_called_once()
        self.assertIsNone(row["cpu_seconds"])
        self.assertEqual((row["private_mib"], row["working_set_mib"]), (281, 224))
        self.journal.record(sample(0, 200), 0)
        current = sample(30, 281)
        current["processes"] = [row]
        self.journal.record(current, 30)
        self.assertEqual(row["delta_mib"], 81)
        event = json.loads(next(self.path.glob("event-*.json")).read_text())
        self.assertEqual(event["growing_pids"], [12])

    def test_missing_counters_do_not_report_zero_or_reset_the_baseline(self):
        self.journal.record(sample(0, 300), 0)
        with patch.object(memory, "_process", side_effect=OSError("exited")):
            self.journal.record(memory.snapshot(self.root, {}), 30)
        self.assertIsNone(json.loads((self.path / "latest.json").read_text())["private_mib"])
        current = sample(60, 315)
        self.journal.record(current, 60)
        self.assertEqual(current["processes"][0]["delta_mib"], 15)

    def test_growth_in_one_process_keeps_before_and_after_even_if_total_is_flat(self):
        for i in range(18):
            row = sample(i * 30, 200 if i < 10 else 251)
            row["processes"].append({"pid": 14, "role": "gpu", "private_mib": 400 - row["private_mib"],
                                     "cpu_seconds": 0})
            row["private_mib"] = 400
            self.journal.record(row, i * 30)
        events = list(self.path.glob("event-*.json"))
        self.assertEqual(len(events), 1)
        event = json.loads(events[0].read_text())
        self.assertEqual(event["growing_pids"], [12])
        self.assertEqual(event["triggered_at"], "300")
        self.assertEqual([s["time"] for s in event["samples"]], [str(i) for i in range(0, 421, 30)])
        self.assertTrue(all(s["private_mib"] == 400 for s in event["samples"]))

    def test_new_renderer_and_sleep_gap_are_not_counted_as_growth(self):
        for now, mib, pid in ((0, 100, 100), (30, 180, 120), (720, 270, 120)):
            self.journal.record(sample(now, mib, pid), now)
        self.assertFalse(list(self.path.glob("event-*.json")))
        self.assertEqual(len(self.journal.recent), 1)

    def test_high_starting_memory_and_fixed_event_slots_across_restarts(self):
        for count in range(memory.EVENT_FILES + 3):
            journal = memory.MemoryJournal(self.root)
            journal.record(sample(count, 720), 0)
        self.assertEqual(len(list(self.path.glob("event-*.json"))), memory.EVENT_FILES)
        events = [json.loads(p.read_text()) for p in self.path.glob("event-*.json")]
        self.assertTrue(all(e["high_total"] for e in events))
        self.assertIn(str(count), [e["triggered_at"] for e in events])

    def test_untrusted_fields_never_enter_logs(self):
        self.assertEqual(memory._metrics({"page_age_ms": 125, "packets_decoded_bytes_total": 12345,
                                          "details_decoded_bytes_total": "secret", "other_decoded_bytes_total": -1,
                                          "details_count": 4, "secret_decoded_bytes_total": 10}, {}, {}),
                         {"page_age_ms": 125, "packets_decoded_bytes_total": 12345, "details_count": 4})
        result = memory._metrics({"view": "records", "tab": "sensitive", "title": "sensitive",
                                  "list_reads": "sensitive", "dialogs": {}, "hidden": False, "timers": 2,
                                  "sessions_count": 12, "status_ms": 234, "status_max_ms": 42, "packets_ms": -1,
                                  "ring_transitions": 13, "bar_transitions": 0, "long_tasks_ms": 88, "url": "sensitive"},
                                 {"usedSize": memory.MIB, "other": "sensitive", "totalSize": float("inf")},
                                 {"jsEventListeners": 42, "source": "sensitive", "nodes": False})
        self.assertEqual(result, {"view": "records", "hidden": False, "timers": 2,
                                  "sessions_count": 12, "status_ms": 234, "status_max_ms": 42,
                                  "ring_transitions": 13, "bar_transitions": 0, "long_tasks_ms": 88,
                                  "js_used_mib": 1.0, "jsEventListeners": 42})

    def test_only_current_runtime_and_valid_worker_paths_are_used(self):
        runtime = self.root / "runtime.json"
        runtime.write_text('{"pid": 42}')
        self.assertEqual(memory._service_pids(self.root), {42: "relay"})
        runtime.write_text('{"pid": 42, "worker_id":"../invalid"}')
        self.assertEqual(memory._service_pids(self.root), {42: "relay"})
        worker_id = "a" * 32
        runtime.write_text(json.dumps({"pid": 42, "worker_id": worker_id}))
        self.assertEqual(memory._service_pids(self.root), {42: "router"})
        folder = self.root / "router-workers"
        folder.mkdir()
        (folder / (worker_id + ".runtime.json")).write_text('{"pid": 43}')
        self.assertEqual(memory._service_pids(self.root), {42: "router", 43: "relay"})

    def test_shared_renderer_is_counted_once_and_closed_process_is_skipped(self):
        def page(_, browsers):
            browsers[10] = [(10, "Browser", set()), (11, "Renderer", {1, 2}), (12, "Utility", set())]
            return {"renderer_pid": 11}

        def process(pid, role):
            if pid == 12:
                raise OSError("exited")
            return {"pid": pid, "role": role, "private_mib": 20}

        with patch.object(memory, "_view", page), patch.object(memory, "_process", process), \
                patch.object(memory.os, "getpid", return_value=12345):
            row = memory.snapshot(self.root, {"main": 1, "tray": 2})
        self.assertEqual(row["private_mib"], 60)
        self.assertCountEqual([p["role"] for p in row["processes"]], ["browser", "desktop", "main_tray_renderer"])

    def test_sampling_errors_do_not_stop_monitor_or_delay_shutdown(self):
        closed = Mock()
        closed.wait.side_effect = [False, False, False, True]
        closed.is_set.return_value = False
        with patch.object(memory, "snapshot", side_effect=[OSError(), sample(1, 1), sample(2, 2)]), \
                patch.object(memory.MemoryJournal, "record", side_effect=[PermissionError(), None]) as record:
            memory.monitor(self.root, None, Mock(), closed)
        self.assertEqual(record.call_count, 2)
