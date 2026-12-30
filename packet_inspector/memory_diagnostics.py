"""Bounded desktop resource samples. Never persist page content or raw WebView replies."""
from __future__ import annotations

from collections import deque
from datetime import datetime
import json
import os
from pathlib import Path
import re
import threading
import time

from . import VERSION
from .memory_trace import capture
from .startup_diagnostics import log_directory

INTERVAL = 30
WINDOW = 300
FOLLOW_UP = 120
GROWTH_MIB = 48
HIGH_MIB = 640
HIGH_STEP_MIB = 64
HIGH_CPU_PERCENT = 5
EVENT_FILES = 8
MIB = 1024 * 1024
# Collect page counts without reading text, taking heap snapshots or forcing GC.
PAGE = Path(__file__).with_name("memory_probe.js").read_text(encoding="utf8")
COUNTERS = ("animations", "dialogs", "elements", "images", "packet_rows", "session_rows", "list_reads", "detail_reads",
            "token_cache", "body_nodes", "active_requests", "timers", "input_labels",
            "interval_ms", "page_age_ms", "ring_transitions", "bar_transitions")
ROUTES = ("status", "sessions", "packets", "details", "other", "tray", "filters")
COUNTERS += tuple(f"{name}_decoded_bytes_total" for name in ROUTES)
COUNTERS += tuple(f"{name}_{field}" for name in (*ROUTES, "long_tasks")
                  for field in ("count", "ms", "max_ms"))
HEAP = {"usedSize": "js_used_mib", "totalSize": "js_capacity_mib",
        "embedderHeapUsedSize": "blink_mib", "backingStorageSize": "backing_mib"}


def _metrics(page, heap, dom):
    result = {}
    for key, allowed in (("view", ("records", "trends", "sharing")), ("tab", ("headers", "overview", "tree"))):
        if page.get(key) in allowed:
            result[key] = page[key]
    if isinstance(page.get("hidden"), bool):
        result["hidden"] = page["hidden"]
    for source, keys in ((page, COUNTERS), (dom, ("nodes", "documents", "jsEventListeners"))):
        for key in keys:
            if type(source.get(key)) is int and 0 <= source[key] < 2**53:
                result[key] = source[key]
    for key, label in HEAP.items():
        size = heap.get(key)
        if type(size) in (int, float) and 0 <= size < 2**53:
            result[label] = round(size / MIB, 2)
    return result


def _process(pid, role):
    import win32api
    import win32process
    # Query only the known PIDs of this installation and its WebView environment.
    handle = win32api.OpenProcess(0x1000 | 0x0010, False, pid)
    try:
        memory = win32process.GetProcessMemoryInfo(handle)
        # CPU time is optional. A failure converting the process timestamps must
        # not discard the memory counters that were already read successfully.
        try:
            times = win32process.GetProcessTimes(handle)
            cpu_seconds = round((times["KernelTime"] + times["UserTime"]) / 10**7, 2)
        except Exception:
            cpu_seconds = None
        return {"pid": pid, "role": role,
                "private_mib": round(memory["PagefileUsage"] / MIB, 1),
                "working_set_mib": round(memory["WorkingSetSize"] / MIB, 1),
                "cpu_seconds": cpu_seconds}
    finally:
        handle.Close()


def _runtime(path):
    try:
        if path.stat().st_size < 16384:
            value = json.loads(path.read_text(encoding="utf8"))
            if isinstance(value, dict) and type(value.get("pid")) is int and 0 < value["pid"] < 2**32:
                return value
    except (OSError, ValueError):
        pass
    return {}


def _service_pids(root):
    entry = _runtime(root / "runtime.json")
    if not entry:
        return {}
    worker = entry.get("worker_id")
    if not isinstance(worker, str) or not re.fullmatch("[0-9a-f]{32}", worker):
        return {entry["pid"]: "relay"}
    active = _runtime(root / "router-workers" / (worker + ".runtime.json"))
    result = {entry["pid"]: "router"}
    if active:
        result[active["pid"]] = "relay"
    return result


def _invoke(form, callback):
    # WebView2 objects belong to the WinForms thread. Never wait for a task there.
    from System import Action
    box = []

    def run():
        try:
            box.append(callback())
        except Exception:
            box.append(None)

    form.Invoke(Action(run))
    return box[0]


def _view(window, browsers):
    form = window.native

    def begin():
        core = form.browser.webview.CoreWebView2
        browser = core.BrowserProcessId
        requests = {}
        if browser not in browsers:
            try:
                requests["processes"] = core.Environment.GetProcessExtendedInfosAsync()
            except Exception:
                pass
        for key, method in (("heap", "Runtime.getHeapUsage"), ("dom", "Memory.getDOMCounters")):
            try:
                requests[key] = core.CallDevToolsProtocolMethodAsync(method, "{}")
            except Exception:
                pass
        try:
            requests["page"] = core.ExecuteScriptAsync(PAGE)
        except Exception:
            pass
        return core, browser, requests

    pending = _invoke(form, begin)
    if not pending:
        return None
    core, browser, requests = pending
    deadline = time.monotonic() + 2
    while any(not task.IsCompleted for task in requests.values()) and time.monotonic() < deadline:
        time.sleep(.025)

    def finish():
        values = {}
        for key, task in requests.items():
            try:
                if not task.IsCompleted or task.IsFaulted or task.IsCanceled:
                    continue
                if key == "processes":
                    values[key] = [(x.ProcessInfo.ProcessId, str(x.ProcessInfo.Kind),
                                    {frame.FrameId for frame in x.AssociatedFrameInfos}) for x in task.Result]
                else:
                    data = json.loads(str(task.Result))
                    if isinstance(data, dict):
                        values[key] = data
            except Exception:
                # One missing field during a navigation shouldn't discard the OS counters.
                continue
        if browser not in browsers:
            browsers[browser] = values.get("processes") or [
                (x.ProcessId, str(x.Kind), set()) for x in core.Environment.GetProcessInfos()]
        try:
            frame = core.FrameId
        except Exception:
            frame = None
        pid = next((pid for pid, kind, frames in browsers[browser] if kind == "Renderer" and frame in frames), None)
        return {"renderer_pid": pid, "visible": bool(form.Visible and str(form.WindowState) != "Minimized"),
                **_metrics(values.get("page", {}), values.get("heap", {}), values.get("dom", {}))}

    return _invoke(form, finish)


def snapshot(root, windows):
    browsers, views = {}, {}
    for name, window in windows.items():
        if window is not None:
            try:
                views[name] = _view(window, browsers) or {"unavailable": True}
            except Exception:
                views[name] = {"unavailable": True}
    roles = _service_pids(root)
    roles[os.getpid()] = "desktop"
    for processes in browsers.values():
        for pid, kind, _ in processes:
            roles[pid] = {"Renderer": "renderer", "Gpu": "gpu", "Browser": "browser",
                          "Utility": "utility"}.get(kind, "webview_other")
    # A single Chromium process can host more than one view. Count its memory once.
    for pid, role in roles.items():
        if role == "renderer":
            owners = [name for name, data in views.items() if data.get("renderer_pid") == pid]
            if owners:
                roles[pid] = "_".join(owners) + "_renderer"
    processes = []
    for pid, role in roles.items():
        try:
            processes.append(_process(pid, role))
        except Exception:
            # A process can exit between enumeration and sampling.
            continue
    return {"time": datetime.now().astimezone().isoformat(timespec="seconds"), "version": VERSION,
            "private_mib": round(sum(p["private_mib"] for p in processes), 1) if processes else None,
            "processes": processes, "windows": views}


class MemoryJournal:
    """Replace one live snapshot. Retain bounded timelines on memory or CPU spikes."""

    def __init__(self, directory):
        self.directory = Path(directory) / "memory"
        self.recent = deque(maxlen=WINDOW // INTERVAL + 1)
        self.next_event = 0
        self.high_water = 0
        self.pending = None

    def _slot(self):
        slots = [self.directory / f"event-{n}.json" for n in range(1, EVENT_FILES + 1)]
        return min(slots, key=lambda path: path.stat().st_mtime_ns if path.exists() else 0)

    def record(self, sample, now):
        from .router import atomic_json

        total = sample["private_mib"]
        if total is None:
            # Keep the last valid baseline and avoid treating missing data as a drop to zero.
            atomic_json(self.directory / "latest.json", sample)
            return
        while self.recent and now - self.recent[0][0] > WINDOW + 1:
            self.recent.popleft()
        if self.recent:
            last_time, last = self.recent[-1]
            elapsed = now - last_time
            previous = {(p["pid"], p["role"]): p.get("cpu_seconds") for p in last["processes"]}
            capacity = elapsed * (os.cpu_count() or 1)
            sample["cpu_interval_seconds"] = round(elapsed, 1)
            for proc in sample["processes"]:
                old = previous.get((proc["pid"], proc["role"]))
                cpu = proc.get("cpu_seconds")
                if capacity > 0 and old is not None and cpu is not None and cpu >= old:
                    proc["cpu_percent"] = round(100 * (cpu - old) / capacity, 2)
            rates = [p["cpu_percent"] for p in sample["processes"] if "cpu_percent" in p]
            if rates:
                sample["cpu_percent"] = round(sum(rates), 2)
        start, before = self.recent[0] if self.recent else (now, sample)
        baseline = {p["pid"]: p for p in before["processes"]}
        sample["delta_seconds"] = round(now - start, 1)
        growing = []
        for proc in sample["processes"]:
            old = baseline.get(proc["pid"])
            if not old or old["role"] != proc["role"]:
                continue
            if (old.get("cpu_seconds") is not None and proc.get("cpu_seconds") is not None
                    and old["cpu_seconds"] > proc["cpu_seconds"]):
                continue
            delta = round(proc["private_mib"] - old["private_mib"], 1)
            proc["delta_mib"] = delta
            if delta >= GROWTH_MIB:
                growing.append(proc["pid"])

        if total < HIGH_MIB - HIGH_STEP_MIB:
            self.high_water = 0
        high = total >= max(HIGH_MIB, self.high_water + HIGH_STEP_MIB)
        busy = sample.get("cpu_percent", 0) >= HIGH_CPU_PERCENT
        self.recent.append((now, sample))
        atomic_json(self.directory / "latest.json", sample)
        if self.pending:
            path, event, until = self.pending
            event["samples"].append(sample)
            if now >= until:
                self.pending = None
            atomic_json(path, event)
        elif now >= self.next_event and (growing or high or busy):
            path = self._slot()
            event = {"triggered_at": sample["time"], "growing_pids": growing, "high_total": high, "high_cpu": busy,
                     "samples": [s for _, s in self.recent]}
            atomic_json(path, event)
            self.pending = path, event, now + FOLLOW_UP
            self.next_event = now + WINDOW
            self.high_water = max(self.high_water, total)


class RendererJournal:
    """Compare the main renderer with its last successful allocator snapshot."""

    def __init__(self, directory):
        self.path = Path(directory) / "renderer.json"
        self.recent = deque(maxlen=16)
        self.last = None
        self.next_probe = 0
        self.worker = None

    def sample(self, window, sample, now):
        if self.worker is not None and self.worker.is_alive():
            return
        view = sample["windows"].get("main", {})
        pid = view.get("renderer_pid")
        if not pid or not view.get("visible") or view.get("hidden") or "js_used_mib" not in view:
            return
        proc = next((p for p in sample["processes"] if p["pid"] == pid), None)
        if not proc or now < self.next_probe:
            return
        previous = self.last if self.last and self.last["pid"] == pid else None
        reason = "baseline"
        if previous:
            change = proc["private_mib"] - previous["private_mib"]
            if abs(change) < GROWTH_MIB:
                return
            reason = "growth" if change > 0 else "drop"
        row = {"time": sample["time"], "version": sample["version"], "pid": pid, "reason": reason,
               "private_mib": proc["private_mib"], "working_set_mib": proc.get("working_set_mib"), "page": view}
        self.next_probe = now + FOLLOW_UP
        self.worker = threading.Thread(target=self._record, args=(window.native, row, previous, now),
                                       name="renderer-memory", daemon=True)
        self.worker.start()

    def _record(self, form, row, previous, now):
        from .router import atomic_json
        started = time.monotonic()
        row.update(capture(form, row["pid"], _invoke))
        row["elapsed_ms"] = round((time.monotonic() - started) * 1000)
        if row["status"] == "ok":
            if previous:
                row["since"] = previous["time"]
                row["private_delta_mib"] = round(row["private_mib"] - previous["private_mib"], 1)
                before = previous["effective_mib"]
                row["effective_delta_mib"] = {k: round(v - before[k], 3)
                                              for k, v in row["effective_mib"].items() if k in before}
            self.last = row
        else:
            self.next_probe = now + WINDOW
        self.recent.append(row)
        try:
            # Preserve the incident if the desktop was restarted to release memory.
            if len(self.recent) == 1 and self.path.is_file():
                self.path.replace(self.path.with_name("renderer-previous.json"))
            atomic_json(self.path, {"samples": list(self.recent)})
        except OSError:
            pass  # A locked log must not affect the UI.


def monitor(data_dir, window, panel, closed):
    """Independent of forwarding and idle release, including on shutdown."""
    root = Path(data_dir)
    journal = MemoryJournal(log_directory(root))
    renderer = RendererJournal(journal.directory)
    while not closed.wait(INTERVAL):
        try:
            sample = snapshot(root, {"main": window, "tray": panel.window})
            if not closed.is_set():
                now = time.monotonic()
                journal.record(sample, now)
                renderer.sample(window, sample, now)
        except Exception:
            # Diagnostics must not affect startup or shutdown on a locked log directory.
            continue
