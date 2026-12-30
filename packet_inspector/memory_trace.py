"""One-shot WebView2 allocator measurements for the Windows development build."""
from __future__ import annotations

import json
import threading
import time

_MIB = 1024 ** 2
_MAX_CHARS = 4 * _MIB
_TIMEOUT = 15
_START = {
    "transferMode": "ReportEvents",
    "traceConfig": {
        "recordMode": "recordUntilFull",
        "includedCategories": ["disabled-by-default-memory-infra"],
        "excludedCategories": ["*"],
        "memoryDumpConfig": {"triggers": []},
    },
}
_ROOTS = ("malloc", "partition_alloc", "blink_gc", "v8", "skia", "cc", "gpu", "canvas",
          "discardable", "font_caches", "shared_memory", "mojo", "parkable_images", "parkable_strings")
_PARTITIONS = {
    "malloc": "malloc/partitions/allocator",
    "original": "malloc/partitions/original",
    "array_buffer": "partition_alloc/partitions/array_buffer",
    "buffer": "partition_alloc/partitions/buffer",
    "blink": "blink_gc/main/heap",
    "v8": "v8/main/heap",
}
_FIELDS = ("size", "allocated_objects_size", "virtual_committed_size", "committed_size", "pooled_size",
           "decommittable_size", "discardable_size", "wasted", "brp_quarantined_size")


def _mib(raw):
    # MemoryInfra encodes byte counts as hexadecimal strings.
    if isinstance(raw, str) and 1 <= len(raw) <= 16 and all(c in "0123456789abcdefABCDEF" for c in raw):
        return round(int(raw, 16) / _MIB, 3)


def _bytes(allocator, field):
    attr = allocator.get("attrs", {}).get(field, {})
    if attr.get("units") == "bytes":
        return _mib(attr.get("value"))


def summarize(batches, pid):
    """Only fixed labels and numbers leave this function. Never retain trace events."""
    roots, details, totals = {}, {}, {}
    for batch in batches:
        for event in json.loads(batch).get("value", []):
            if event.get("ph") != "v" or event.get("pid") != pid:
                continue
            dump = event.get("args", {}).get("dumps", {})
            private = _mib(dump.get("process_totals", {}).get("private_footprint_bytes"))
            if private is not None:
                totals["private_footprint_mib"] = private
            allocators = dump.get("allocators", {})
            # Root effective sizes account for shared ownership. The breakdowns
            # below overlap them and must never be added to the root totals.
            for name in _ROOTS:
                if name in allocators:
                    value = _bytes(allocators[name], "effective_size")
                    if value is not None:
                        roots[name] = value
            for name, path in _PARTITIONS.items():
                if path in allocators:
                    fields = {k: v for k in _FIELDS if (v := _bytes(allocators[path], k)) is not None}
                    if fields:
                        details[name] = fields
    if not roots:
        return {"status": "missing_allocators"}
    return {"status": "ok", **totals, "effective_mib": roots, "breakdown_mib": details}


class _ProtocolFailure(Exception):
    """Only fixed operation names can become diagnostic status codes."""


def capture(form, pid, invoke):
    """Run from a dedicated worker. Only WebView calls and event delivery use the UI thread."""
    complete = threading.Event()
    batches, subscriptions = [], []
    received = 0
    lost = True

    def on_data(_, event):
        nonlocal received
        if len(batches) >= 64:
            received = _MAX_CHARS + 1
        if received <= _MAX_CHARS and not complete.is_set():
            try:
                chunk = str(event.ParameterObjectAsJson)
            except Exception:
                received = _MAX_CHARS + 1
                return
            received += len(chunk)
            if received <= _MAX_CHARS:
                batches.append(chunk)

    def on_complete(_, event):
        nonlocal lost
        try:
            lost = json.loads(str(event.ParameterObjectAsJson)).get("dataLossOccurred", False)
        except Exception:
            lost = True
        complete.set()

    def attach():
        core = form.browser.webview.CoreWebView2
        for name, handler in (("dataCollected", on_data), ("tracingComplete", on_complete)):
            receiver = core.GetDevToolsProtocolEventReceiver("Tracing." + name)
            receiver.DevToolsProtocolEventReceived += handler
            subscriptions.append((receiver, handler))
        return core

    def detach():
        for receiver, handler in subscriptions:
            try:
                receiver.DevToolsProtocolEventReceived -= handler
            except Exception:
                pass

    def stop_if_started_late(task):
        # Pair late success with end without polling indefinitely. A rejected
        # start (e.g. an existing DevTools recording) must never issue end.
        from System import Action

        def stop():
            try:
                if not task.IsFaulted and not task.IsCanceled:
                    invoke(form, lambda: core.CallDevToolsProtocolMethodAsync("Tracing.end", "{}"))
            except Exception:
                pass  # Window closed.

        task.GetAwaiter().OnCompleted(Action(stop))

    def call(method, params):
        label = "dump" if method == "requestMemoryDump" else method
        task = invoke(form, lambda: core.CallDevToolsProtocolMethodAsync("Tracing." + method, json.dumps(params)))
        if task is None:
            raise _ProtocolFailure(label + "_failed")
        deadline = time.monotonic() + _TIMEOUT
        while not task.IsCompleted:
            if time.monotonic() >= deadline:
                if method == "start":
                    stop_if_started_late(task)
                raise _ProtocolFailure(label + "_timeout")
            time.sleep(.02)
        if task.IsFaulted or task.IsCanceled:
            raise _ProtocolFailure(label + "_failed")
        if method == "requestMemoryDump":
            return json.loads(str(task.Result))

    stage = "attach"
    try:
        core = invoke(form, attach)
        if core is None:
            return {"status": "attach_failed"}
        stage = "protocol"
        call("start", _START)
        try:
            result = call("requestMemoryDump", {"levelOfDetail": "light", "deterministic": False})
        finally:
            call("end", {})
        if not complete.wait(_TIMEOUT):
            return {"status": "events_timeout"}
        if not result or result.get("success") is not True:
            return {"status": "dump_failed"}
        if received > _MAX_CHARS or lost:
            return {"status": "incomplete"}
        stage = "parse"
        return summarize(batches, pid)
    except _ProtocolFailure as error:
        return {"status": str(error)}
    except Exception:
        return {"status": stage + "_failed"}
    finally:
        complete.set()
        batches.clear()
        if subscriptions:
            try:
                invoke(form, detach)
            except Exception:
                pass  # Window closed.
