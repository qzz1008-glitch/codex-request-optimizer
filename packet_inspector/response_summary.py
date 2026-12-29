"""Bounded, passive capture of visible Responses text and its short excerpt."""
from __future__ import annotations

import json
import re

from .analyzer import KEY_PATTERN, clean_text, encode
from .response_events import SSEBuffer, decode_sse, response_media_type, TERMINAL_STATUSES

MAX_EVENT_BYTES = 4 * 1024 * 1024
MAX_TEXT = 500
MAX_DETAIL_TEXT = 64 * 1024
MAX_TOOLS = 8
MAX_SUMMARY_BYTES = 4096
CREDENTIALS = re.compile(KEY_PATTERN.pattern, re.I | re.ASCII)
TERMINALS = TERMINAL_STATUSES


def safe_text(value):
    # ASCII token boundaries also catch a key adjacent to Chinese text.
    return clean_text(CREDENTIALS.sub("[credential redacted]", value))


class ResponseSummary:
    def __init__(self, response, *, keep_detail=False, on_error=None, errors_only=False):
        self.on_error = on_error
        self.errors_only = errors_only
        self.mode = response_media_type(response.headers)
        self.enabled = response.headers.get("Content-Encoding", "identity").lower() in {"", "identity"} and self.mode in {
            "", "text/event-stream", "application/json"}
        self.sse = SSEBuffer(MAX_EVENT_BYTES)
        self.pending = self.sse.buffer
        self.text = ""
        self.text_truncated = False
        self.text_limit = MAX_DETAIL_TEXT if keep_detail else MAX_TEXT
        self.detail = None
        self.tools = []
        self.tools_truncated = False
        self.response_id = ""
        self.status = ""
        self.have_delta = False
        self.hidden_output = set()
        self.suppress_deltas = False
        self.observation_limited = not self.enabled

    def _text(self, text):
        if not isinstance(text, str) or not text:
            return
        # Redact before persisting; media, tool arguments and reasoning are never extracted.
        # Join deltas before redaction so a split credential or media URI stays hidden.
        remaining = self.text_limit - len(self.text)
        if remaining:
            self.text += text[:remaining]
        self.text_truncated |= len(text) > remaining

    def _item(self, item, *, text=True):
        if not isinstance(item, dict) or item.get("channel") == "analysis":
            return
        kind = item.get("type", "")
        if isinstance(kind, str) and kind.endswith("_call"):
            name = item.get("name") or kind
            if isinstance(name, str):
                name = safe_text(name)[:64]
                if name and name not in self.tools:
                    if len(self.tools) < MAX_TOOLS:
                        self.tools.append(name)
                    else:
                        self.tools_truncated = True
        if text and kind == "message" and item.get("role", "assistant") == "assistant":
            content = item.get("content")
            for part in content if isinstance(content, list) else []:
                if isinstance(part, dict) and part.get("type") in {"output_text", "refusal"}:
                    value = part.get("text") if part.get("type") == "output_text" else part.get("refusal")
                    if isinstance(value, str) and value:
                        if self.text and not self.text.endswith("\n"):
                            self._text("\n")
                        self._text(value)

    def _consume(self, value, *, event=True):
        if not isinstance(value, dict):
            return
        kind = value.get("type", "") if event else ""
        response = value.get("response") if event else value
        # Error logs use the existing response parser, independent of the optional retry journal.
        # A tool or metadata event can carry its own error while the response succeeds.
        event_type = value.get("type")
        if self.on_error and (event_type in ("error", "response.failed", "response.incomplete")
                              or not event_type and (value.get("status") in ("failed", "incomplete")
                                                     or isinstance(value.get("error"), dict))):
            try:
                self.on_error(value)
            except Exception:
                pass  # Logging must never interrupt forwarding.
        if self.errors_only:
            return
        if isinstance(response, dict):
            identity = response.get("id")
            if isinstance(identity, str):
                self.response_id = safe_text(identity)[:128]
            status = response.get("status")
            if status in {"completed", "failed", "incomplete", "cancelled", "in_progress", "queued"}:
                self.status = status
            output = response.get("output")
            if isinstance(output, list) and (not event or kind in TERMINALS):
                # The final output is authoritative and must not duplicate streamed deltas.
                previous = self.text, self.text_truncated
                self.text = ""; self.text_truncated = False
                for item in output:
                    self._item(item)
                if not self.text and not output:
                    self.text, self.text_truncated = previous
            if not event and not self.status:
                if isinstance(response.get("error"), dict):
                    self.status = "failed"
                elif isinstance(response.get("usage"), dict) or isinstance(output, list):
                    self.status = "completed"
        if kind in TERMINALS:
            self.status = TERMINALS[kind]
        elif kind == "error":
            self.status = "failed"
        elif kind in {"response.output_text.delta", "response.refusal.delta"} and not self.suppress_deltas and value.get("channel") != "analysis" and value.get("output_index") not in self.hidden_output:
            self.have_delta = True
            self._text(value.get("delta"))
        elif kind in {"response.output_text.done", "response.refusal.done"} and not self.have_delta and not self.suppress_deltas and value.get("channel") != "analysis" and value.get("output_index") not in self.hidden_output:
            self._text(value.get("text") or value.get("refusal"))
        elif kind in {"response.output_item.added", "response.output_item.done"}:
            item = value.get("item")
            index = value.get("output_index")
            if isinstance(item, dict) and (item.get("type") == "reasoning" or item.get("channel") == "analysis"):
                if type(index) is int and len(self.hidden_output) < 128:
                    self.hidden_output.add(index)
                elif index not in self.hidden_output:
                    self.suppress_deltas = True; self.observation_limited = True
            self._item(item, text=not self.have_delta and kind.endswith(".done"))

    def _frame(self, data):
        try:
            self._consume(decode_sse(data))
        except (ValueError, UnicodeError):
            self.observation_limited = True

    def feed(self, chunk):
        if not self.enabled:
            return
        try:
            self.pending.extend(chunk)
            if not self.mode:
                if len(self.pending) > MAX_EVENT_BYTES:
                    self.pending.clear(); self.enabled = False; self.observation_limited = True
                    return
                prefix = bytes(self.pending).removeprefix(b"\xef\xbb\xbf").lstrip()
                if len(self.pending) < 3 or not prefix:
                    return
                self.mode = "application/json" if prefix.startswith(b"{") else "text/event-stream"
            if self.mode == "application/json":
                if len(self.pending) > MAX_EVENT_BYTES:
                    self.pending.clear(); self.enabled = False; self.observation_limited = True
                return
            for frame, _separator, skipped in self.sse.frames():
                if not skipped:
                    self._frame(frame)
                else:
                    self.observation_limited = True
            if self.sse.discard_excess():
                self.observation_limited = True
        except (ValueError, TypeError, UnicodeError):
            self.pending.clear(); self.enabled = False; self.observation_limited = True

    def finish(self, relay_state):
        if self.enabled and self.pending and not self.sse.dropping:
            try:
                if self.mode == "application/json":
                    self._consume(json.loads(self.pending), event=False)
                else:
                    self._frame(bytes(self.pending))
            except (ValueError, TypeError, UnicodeError):
                self.observation_limited = True
        self.pending.clear()
        if self.errors_only:
            return None
        if self.status not in {"completed", "failed", "incomplete", "cancelled"}:
            self.status = "interrupted" if relay_state != "complete" else "unknown"
        text = safe_text(self.text)
        result = {"version": 1, "status": self.status, "text": text[:MAX_TEXT],
                  "text_truncated": self.text_truncated or len(text) > MAX_TEXT, "tools": list(self.tools),
                  "tools_truncated": self.tools_truncated}
        if self.response_id:
            result["response_id"] = self.response_id
        if self.observation_limited:
            result["observation_limited"] = True
        while len(encode(result)) > MAX_SUMMARY_BYTES:
            if result["tools"]:
                result["tools"].pop(); result["tools_truncated"] = True
            else:
                result["text"] = result["text"][:-100]; result["text_truncated"] = True
        # Short replies already fit in the summary. Only longer text needs detail storage.
        if self.text_limit > MAX_TEXT and len(text) > len(result["text"]):
            self.detail = {"text": text[:self.text_limit],
                           "text_truncated": self.text_truncated or len(text) > self.text_limit}
        return result
