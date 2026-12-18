"""An explicit relay option to prompt native compaction through response usage."""
from __future__ import annotations

from itertools import chain
import json
from urllib.parse import urlsplit

from .analyzer import classify_request, decode_body, encode
from .compression_policy import is_main_request
from .request_context import request_session_context
from .response_usage import compact_usage, token_values
from .response_events import SSEBuffer, response_media_type, sse_fields, sse_payload
from .size_thresholds import (DEFAULT_BUDGET_BYTES, prediction_bounds, prediction_target,
                              tool_return_reserve, trigger_threshold)

TRIGGER_BYTES = trigger_threshold(DEFAULT_BUDGET_BYTES)
# Client-only compaction signal, independent of the upload budget and real usage.
REPORTED_INPUT_TOKENS = 9_999_999
MAX_EVENT_BYTES = 4 * 1024 * 1024


class UploadPrediction:
    """One response's byte counters. Never retain model output or re-encode the history."""

    def __init__(self, wire_bytes, budget, zstd_level=None, recent_steps=None):
        self.current = wire_bytes
        self.budget = budget
        self.threshold = trigger_threshold(budget)
        self.recent_steps = recent_steps
        self.lower, self.upper = (prediction_bounds(budget) if recent_steps is not None
                                  else (self.threshold, self.threshold))
        self.direct = wire_bytes >= self.upper
        if self.direct:
            self.threshold = self.upper
        self.zstd_level = zstd_level
        self.items = self.output_bytes = self.calls = 0

    def can_reach_threshold(self, headers):
        # Keep fixed-length responses byte-for-byte when even the entire
        # envelope plus the maximum tool allowance cannot put us near the limit.
        if self.direct or headers.get("Transfer-Encoding"):
            return True
        try:
            size = int(headers.get("Content-Length"))
        except (TypeError, ValueError):
            return True
        return size < 0 or self.current + size + self.budget // 20 >= self.lower

    def observe(self, item):
        if self.direct or not isinstance(item, dict):
            return
        self.items += 1
        kind = item.get("type")
        if isinstance(kind, str) and kind.endswith("_call"):
            self.calls += 1
        try:
            data = encode(item)
        except (ValueError, TypeError, RecursionError):
            return
        size = len(data)
        if self.zstd_level is not None and size >= 256:
            # Match this request's level even if settings change while it streams.
            try:
                import zstandard
                size = min(size, len(zstandard.ZstdCompressor(level=self.zstd_level).compress(data)))
            except Exception:
                # An optional measurement must never interrupt a live response.
                pass
        self.output_bytes += size + 1

    def _forecast_growth(self, projected, fields):
        """Read history only in the interval where a second forecast can change the decision."""
        steps = self.recent_steps() if self.recent_steps is not None else ()
        if len(steps) != 3:
            return "current" if self.current >= self.threshold else "next"
        # Compare the three-turn average with a two-turn average including the current estimate.
        average = (sum(steps) + 2) // 3
        recent = (steps[0] + projected - self.current + 1) // 2
        growth = max(average, recent)
        self.threshold = trigger_threshold(self.budget, growth)
        fields.update(predicted_growth_bytes=growth, predicted_following_wire_bytes=projected + growth,
                      prediction_target_bytes=prediction_target(self.budget))
        return "trend"

    def finish(self, response):
        fields = {}
        reason = "current"
        if not self.direct:
            # SSE may omit output on completion or repeat every item.done.
            # JSON and streams with only a partial set of events use the full list.
            output = response.get("output")
            if isinstance(output, list) and len(output) > self.items:
                self.items = self.output_bytes = self.calls = 0
                for item in output:
                    self.observe(item)
            reserve = tool_return_reserve(self.budget, self.calls)
            projected = self.current + self.output_bytes + reserve
            fields.update(predicted_wire_bytes=projected, predicted_tool_reserve_bytes=reserve)
            if projected < self.lower:
                return False, fields
            if projected >= self.upper:
                reason = "next"
                self.threshold = self.upper
            else:
                reason = self._forecast_growth(projected, fields)
                fields["prediction_threshold_bytes"] = self.threshold
                if projected < self.threshold:
                    return False, fields
        fields.update(usage_override_request_bytes=self.current, usage_override_trigger_bytes=self.threshold,
                      usage_override_reason=reason)
        return True, fields


def request_prediction(body, headers, method, path, wire_bytes, budget_bytes=DEFAULT_BUDGET_BYTES,
                       *, zstd_level=None, meta=None, recent_steps=None):
    """Only ordinary Responses turns are eligible, including when capture is disabled."""
    if method != "POST" or not urlsplit(path).path.rstrip("/").endswith("/responses"):
        return None
    if meta and meta.get("inspection") == "json":
        if not any(field["name"] == "input" for field in meta.get("top_fields", ())):
            return None
    else:
        try:
            source = next((v for k, v in headers.items() if k.lower() == "content-encoding"), "identity")
            value = json.loads(decode_body(body, source))
            if not isinstance(value, dict) or "input" not in value:
                return None
            meta = {**classify_request(value, headers, path), **request_session_context(value, headers)}
        except Exception:
            return None
    if not is_main_request(meta):
        return None
    return UploadPrediction(wire_bytes, budget_bytes, zstd_level, recent_steps)


def raw_chunks(response):
    reader = getattr(response, "read1", response.read)
    while True:
        chunk = reader(65536)
        if not chunk:
            return
        yield chunk


class UsageStream:
    """Keep output streaming and retain authentic usage before rewriting it.

    This does not manufacture native history events. The user-enabled option
    changes only the successful Responses usage reported to its client.
    """
    def __init__(self, response, record, *, rewrite=True, prediction=None):
        self.response, self.record = response, record
        if prediction and not prediction.can_reach_threshold(response.headers):
            prediction, rewrite = None, False
        self.prediction = prediction
        self.rewrite_usage = rewrite
        self.rewrite_response = rewrite
        self.mode = response_media_type(response.headers)
        encoding = response.headers.get("Content-Encoding", "identity").strip().lower()
        self.enabled = response.status == 200 and encoding in {"", "identity"} and self.mode in {
            "", "text/event-stream", "application/json"}

    def _rewrite(self, value, event=False):
        if not isinstance(value, dict):
            return False
        if event and value.get("type") != "response.completed":
            if self.prediction and value.get("type") == "response.output_item.done":
                self.prediction.observe(value.get("item"))
            return False
        response = value.get("response") if event else value
        if not isinstance(response, dict) or response.get("status") not in (None, "completed"):
            return False
        usage = response.get("usage")
        if token_values(usage) is None:
            return False
        original = compact_usage(usage)
        rewrite, fields = self.rewrite_usage, {}
        if rewrite and self.prediction:
            rewrite, fields = self.prediction.finish(response)
        if not rewrite:
            self.record(upstream_usage=original, **fields)
            return False
        changed = usage["input_tokens"] < REPORTED_INPUT_TOKENS
        if changed:
            usage["input_tokens"] = REPORTED_INPUT_TOKENS
            usage["total_tokens"] = REPORTED_INPUT_TOKENS + usage["output_tokens"]
        # Commit before the client can observe the rewritten completion.
        self.record(upstream_usage=original, reported_usage=compact_usage(usage),
                    usage_override_applied=changed, **fields)
        return changed

    def _frame(self, frame):
        bom = b"\xef\xbb\xbf" if frame.startswith(b"\xef\xbb\xbf") else b""
        lines = frame[len(bom):].splitlines(keepends=True)
        try:
            data, event_name = sse_fields(frame)
            value = sse_payload(data, event_name)
            original_type = value.get("type") if isinstance(value, dict) else None
        except (ValueError, UnicodeError):
            return frame
        if not self._rewrite(value, event=True):
            return frame
        encoded = json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode("utf8")
        result, inserted = [], False
        event_index = next((i for i in range(len(lines) - 1, -1, -1)
                            if lines[i].startswith(b"event:")), None)
        for index, line in enumerate(lines):
            ending = b"\r\n" if line.endswith(b"\r\n") else b"\n" if line.endswith(b"\n") else b""
            if index == event_index and event_name == original_type and value.get("type") != original_type:
                result.append(b"event: " + value["type"].encode("utf8") + ending)
            elif not line.startswith(b"data:") and line.rstrip(b"\r\n") != b"data":
                result.append(line)
            elif not inserted:
                result.append(b"data: " + encoded + ending)
                inserted = True
        return bom + b"".join(result)

    def _sniff_mode(self, prefix):
        if len(prefix) < 3 and b"\xef\xbb\xbf".startswith(prefix):
            return False
        stripped = prefix.removeprefix(b"\xef\xbb\xbf").lstrip()
        if not stripped and len(prefix) < 4096:
            return False
        self.mode = "application/json" if stripped.startswith(b"{") else "text/event-stream"
        return True

    def _observe(self):
        """Inspect bounded copies; forward each original chunk without buffering it."""
        sse = SSEBuffer(MAX_EVENT_BYTES)
        pending = sse.buffer
        json_oversized = False
        for chunk in raw_chunks(self.response):
            pending.extend(chunk)
            if not self.mode:
                self._sniff_mode(pending)
            if self.mode == "application/json":
                if len(pending) > MAX_EVENT_BYTES:
                    json_oversized = True
                    pending.clear()
            elif self.mode:
                for frame, _separator, skipped in sse.frames():
                    if not skipped:
                        self._frame(frame)
                sse.discard_excess()
            yield chunk
        if pending and not json_oversized and not sse.dropping:
            if self.mode == "application/json":
                try:
                    self._rewrite(json.loads(pending))
                except (ValueError, UnicodeError):
                    pass
            else:
                self._frame(bytes(pending))

    def chunks(self):
        if not self.enabled:
            yield from raw_chunks(self.response)
            return
        if not self.rewrite_response:
            yield from self._observe()
            return
        sse = SSEBuffer(MAX_EVENT_BYTES)
        pending = sse.buffer
        chunks = raw_chunks(self.response)
        if not self.mode:
            # Some compatible upstreams omit Content-Type even for native SSE.
            prefix = bytearray()
            for chunk in chunks:
                prefix.extend(chunk)
                if self._sniff_mode(prefix):
                    break
            chunks = chain((bytes(prefix),), chunks)
        if self.mode == "application/json":
            for chunk in chunks:
                pending.extend(chunk)
                if len(pending) > MAX_EVENT_BYTES:
                    yield bytes(pending)
                    yield from chunks
                    return
            try:
                value = json.loads(pending)
            except (ValueError, UnicodeError):
                yield bytes(pending)
                return
            if self._rewrite(value):
                yield json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode("utf8")
            else:
                yield bytes(pending)
            return
        for chunk in chunks:
            pending.extend(chunk)
            for frame, separator, skipped in sse.frames():
                yield (frame if skipped else self._frame(frame)) + separator
            if excess := sse.release_excess():
                yield excess
        if pending:
            yield bytes(pending) if sse.dropping else self._frame(bytes(pending))
