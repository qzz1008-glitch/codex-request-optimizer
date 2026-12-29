"""Read-only Responses event classification shared by rewriting and diagnostics."""

import json
import re

MAX_OBSERVATION_BYTES = 1024 * 1024

CAPACITY_MESSAGE = "Selected model is at capacity. Please try a different model."

CAPACITY_CODES = {"server_is_overloaded", "server_overloaded", "model_overloaded", "model_at_capacity"}

TERMINAL_STATUSES = {"response.completed": "completed", "response.failed": "failed",
                     "response.incomplete": "incomplete", "response.cancelled": "cancelled"}

EVENT_BOUNDARY = re.compile(br"\r?\n\r?\n")


class SSEBuffer:
    """Incremental SSE framing shared by observers and byte-preserving rewriting.

    Keep delimiters verbatim and retain three suffix bytes when dropping an
    oversized frame, so a CRLF delimiter split across reads is still found.
    Consumers keep their own media sniffing, limits and end-of-stream policy.
    """
    def __init__(self, limit):
        self.limit = limit
        self.buffer = bytearray()
        self.dropping = False

    def frames(self):
        while match := EVENT_BOUNDARY.search(self.buffer):
            frame = bytes(self.buffer[:match.start()])
            separator = bytes(self.buffer[match.start():match.end()])
            del self.buffer[:match.end()]
            skipped = self.dropping or len(frame) > self.limit
            self.dropping = False
            yield frame, separator, skipped

    def discard_excess(self):
        if len(self.buffer) <= self.limit:
            return False
        del self.buffer[:-3]
        self.dropping = True
        return True

    def release_excess(self):
        if len(self.buffer) <= self.limit:
            return b""
        prefix = bytes(self.buffer[:-3])
        self.discard_excess()
        return prefix


def response_media_type(headers):
    kind = headers.get("Content-Type", "").split(";", 1)[0].strip().lower()
    return "application/json" if kind.startswith("application/") and kind.endswith("+json") else kind


def sse_fields(frame):
    """Read standard SSE fields, including multiline data and the last event name.

    Callers bound the frame before parsing. Unknown fields remain untouched in
    the original stream; this function only supplies an inspection copy.
    """
    data, name = [], ""
    for line in frame.removeprefix(b"\xef\xbb\xbf").splitlines():
        field, _, value = line.partition(b":")
        value = value.removeprefix(b" ")
        if field == b"data":
            data.append(value)
        elif field == b"event":
            name = value.decode("utf8")
    return b"\n".join(data), name


def sse_payload(data, name=""):
    if not data or data.strip() == b"[DONE]":
        return None
    value = json.loads(data)
    if isinstance(value, dict) and "type" not in value and name:
        value["type"] = name
    return value


def decode_sse(frame):
    return sse_payload(*sse_fields(frame))


def capacity_error(payload, *, include_output=False):
    if not isinstance(payload, dict):
        return False
    response = payload.get("response")
    if not include_output and (payload.get("output") or isinstance(response, dict) and response.get("output")):
        return False
    error = payload.get("error")
    if payload.get("type") == "response.failed":
        error = response.get("error") if isinstance(response, dict) else None
    elif payload.get("type") == "error" and error is None:
        error = payload
    if not isinstance(error, dict):
        return False
    code = error.get("code")
    return isinstance(code, str) and code in CAPACITY_CODES or (
        isinstance(error.get("message"), str)
        and error["message"].strip().casefold() == CAPACITY_MESSAGE.casefold()
    )

def notify(callback, event, **fields):
    """Diagnostics cannot change forwarding or retry decisions."""
    if callback:
        try:
            callback(event, **fields)
        except Exception:
            pass
