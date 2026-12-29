"""Byte accounting over the actual JSON, plus a separately redacted viewing copy."""
from __future__ import annotations

from collections import Counter
from functools import cached_property
import gzip
import hashlib
import json
import re
import threading
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

from .request_context import is_native_context_item, request_image_paths, request_session_context, temporary_request_kind
from .request_types import image_request_kind

MAX_BODY = 128 * 1024 * 1024
MAX_JSON_DEPTH = 180
CLASSIFICATION_VERSION = 4
SECRET_KEYS = {"authorization", "proxy-authorization", "cookie", "set-cookie",
               "x-api-key", "api-key", "api_key", "apikey", "access_token",
               "refresh_token", "id_token", "client_secret", "password",
               "api_token", "bearer_token", "experimental_bearer_token"}
SAFE_HEADERS = {"content-type", "content-encoding", "content-length", "accept",
                "accept-encoding", "user-agent", "originator", "session_id",
                "x-codex-thread-id", "x-codex-session-id", "x-request-id",
                "x-openai-request-id", "x-openai-conversation-id"}
KEY_PATTERN = re.compile(r"\bsk-[A-Za-z0-9_-]{20,}\b|\bBearer\s+[A-Za-z0-9._~+/-]{12,}=*", re.I)
DATA_PATTERN = re.compile(r"data:(?:image|audio|video)/[^\s\"'<>]+", re.I)


def encode(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode("utf-8")


def clean_text(text: str) -> str:
    # Most large values are opaque ASCII. All matches require one of these
    # markers. Leave Unicode case folding to the original regular expressions.
    if text.isascii():
        lowered = text.lower()
        if "sk-" not in lowered and "bearer" not in lowered and "data:" not in lowered:
            return text
    text = KEY_PATTERN.sub("[credential redacted]", text)
    return DATA_PATTERN.sub(lambda m: f"[media data URI: {len(m[0].encode())} bytes, omitted]", text)


def redact(value, key="", counts=None):
    counts = counts if counts is not None else Counter()
    if key.lower() in SECRET_KEYS:
        counts["credentials"] += 1
        return "[credential redacted]"
    if isinstance(value, dict):
        return {k: redact(v, k, counts) for k, v in value.items()}
    if isinstance(value, list):
        return [redact(v, "", counts) for v in value]
    if isinstance(value, str):
        if value[:11].lower() == "data:image/" and "," in value:
            counts["inline_image_bytes"] += len(value) if value.isascii() else len(value.encode("utf-8"))
        if key in {"image_url", "image_data", "b64_json", "audio_data"}:
            counts["media"] += 1
            return f"[media value: {len(value.encode())} bytes, omitted]"
        result = clean_text(value)
        counts["strings"] += result != value
        return result
    return value


def safe_headers(headers):
    # Unknown header values may be credentials. Names remain visible.
    return {k: clean_text(v) if k.lower() in SAFE_HEADERS else "[value not stored]"
            for k, v in headers.items()}


def safe_path(path):
    p = urlsplit(path)
    return urlunsplit(("", "", p.path, urlencode([(k, "[redacted]") for k, _ in parse_qsl(p.query)]), ""))


def classify_request(value, headers=None, path=""):
    """Classify this dispatch, without treating historical summaries as requests."""
    result = {"is_compaction": False, "classification_version": CLASSIFICATION_VERSION}
    image_kind = image_request_kind(path)
    if image_kind:
        return {**result, "request_kind": image_kind}
    if urlsplit(path).path.rstrip("/").endswith("/alpha/search"):
        return {**result, "request_kind": "tool_search"}
    lower = {k.lower(): v for k, v in (headers or {}).items()}
    client = value.get("client_metadata", {}) if isinstance(value, dict) else {}
    client = client if isinstance(client, dict) else {}
    candidates = (lower.get("x-codex-turn-metadata"), client.get("x-codex-turn-metadata"), client)
    current = None
    for candidate in candidates:
        if isinstance(candidate, str):
            try:
                candidate = json.loads(candidate)
            except ValueError:
                continue
        if isinstance(candidate, dict) and isinstance(candidate.get("request_kind"), str) and candidate["request_kind"] in {"compaction", "turn", "prewarm", "memory"}:
            current = candidate
            break
    if path.split("?", 1)[0].rstrip("/").endswith("/compact"):
        result.update(is_compaction=True, compaction_reason="compact_endpoint")
    elif current is not None:
        result["request_kind"] = current["request_kind"]
        if current["request_kind"] == "compaction":
            result.update(is_compaction=True, compaction_reason="request_metadata")
    else:
        inputs = value.get("input") if isinstance(value, dict) else None
        # Dispatch appends an active trigger; earlier items may be old history.
        if isinstance(inputs, list) and inputs and isinstance(inputs[-1], dict):
            if inputs[-1].get("type") in ("compaction_trigger", "context_compaction"):
                result.update(is_compaction=True, compaction_reason="input_trigger")
    if result["is_compaction"] and current is not None and isinstance(current.get("compaction"), dict):
        result["compaction_details"] = {
            k: clean_text(v)[:80] for k, v in current["compaction"].items()
            if k in {"trigger", "reason", "implementation", "phase", "strategy"} and isinstance(v, str)
        }
    return result


def decode_body(raw: bytes, encoding: str) -> bytes:
    import io
    encoding = encoding.strip().lower()
    if encoding in {"", "identity"}:
        if len(raw) > MAX_BODY:
            raise ValueError("inspection_limit")
        return raw
    if encoding == "gzip":
        reader = gzip.GzipFile(fileobj=io.BytesIO(raw))
    elif encoding == "zstd":
        import zstandard
        reader = zstandard.ZstdDecompressor().stream_reader(io.BytesIO(raw))
    else:
        raise ValueError("unsupported_content_encoding")
    with reader:
        result = reader.read(MAX_BODY + 1)
    if len(result) > MAX_BODY:
        raise ValueError("inspection_limit")
    return result


def pointer(parent, key):
    return parent + "/" + str(key).replace("~", "~0").replace("/", "~1")


def resolve(value, path):
    if path == "":
        return value
    if not path.startswith("/"):
        raise ValueError("invalid_json_pointer")
    for part in path[1:].split("/"):
        part = part.replace("~1", "/").replace("~0", "~")
        value = value[int(part)] if isinstance(value, list) else value[part]
    return value


def check_json_depth(value, depth=0):
    """Apply the indexer's nesting limit when reusing only a prefix of its spans."""
    if depth > MAX_JSON_DEPTH:
        raise ValueError("json_depth_limit")
    if isinstance(value, dict):
        value = value.values()
    elif not isinstance(value, list):
        return
    for child in value:
        check_json_depth(child, depth + 1)


class JsonBytes:
    """Index original value spans, without canonical reserialization estimates.

    Container/key punctuation is accounted for separately. The JSON has already
    passed json.loads. Bytes within quoted strings are never interpreted here.
    """
    def __init__(self, raw: bytes):
        self.raw = raw
        self.pos = 0
        self.sizes = {}
        self.spans = {}
        self._value("", 0)

    def _ws(self):
        while self.pos < len(self.raw) and self.raw[self.pos] in b" \r\n\t":
            self.pos += 1

    def _string(self):
        # JSON has already been validated. Search in native code and only
        # inspect the run of backslashes immediately before each quote.
        raw, start = self.raw, self.pos
        end = raw.find(b'"', start + 1)
        while end >= 0:
            pos = end
            while raw[pos - 1] == 92:
                pos -= 1
            if (end - pos) % 2 == 0:
                self.pos = end + 1
                return start, self.pos
            end = raw.find(b'"', end + 1)
        raise ValueError("unterminated_json_string")

    def _value(self, path, depth):
        if depth > MAX_JSON_DEPTH:
            raise ValueError("json_depth_limit")
        self._ws()
        start = self.pos
        first = self.raw[self.pos]
        if first == 34:
            self._string()
        elif first in (123, 91):
            self.pos += 1
            self._ws()
            close = 125 if first == 123 else 93
            index = 0
            while self.raw[self.pos] != close:
                if first == 123:
                    a, b = self._string()
                    # The complete document was already decoded and validated.
                    # Only escaped keys require another JSON decode.
                    key_bytes = self.raw[a + 1:b - 1]
                    key = (json.loads(self.raw[a:b]) if b"\\" in key_bytes
                           else key_bytes.decode("utf-8"))
                    self._ws()
                    self.pos += 1  # colon
                else:
                    key = index
                self._value(pointer(path, key), depth + 1)
                index += 1
                self._ws()
                if self.raw[self.pos] == 44:
                    self.pos += 1
                    self._ws()
                else:
                    break
            self.pos += 1
        else:
            while self.pos < len(self.raw) and self.raw[self.pos] not in b",]} \r\n\t":
                self.pos += 1
        self.sizes[path] = self.pos - start
        self.spans[path] = (start, self.pos)


class RequestJson:
    """Lazy, read-only parsing shared within one upload. Never persist this object."""

    _UNREAD = object()

    def __init__(self, raw, encoding):
        self.raw = raw
        self.encoding = encoding
        self._value = self._UNREAD
        self.unique_keys_verified = False
        self._index = None
        self._index_lock = threading.Lock()

    @classmethod
    def for_body(cls, raw, headers, previous=None):
        encoding = next((v for k, v in headers.items() if k.lower() == "content-encoding"), "")
        coding = encoding.strip().lower() or "identity"
        if previous is not None and raw is previous.raw and coding == previous.encoding:
            return previous
        return cls(raw, coding)

    @cached_property
    def decoded(self):
        return decode_body(self.raw, self.encoding)

    @property
    def value(self):
        if self._value is self._UNREAD:
            self._value = json.loads(self.decoded)
        return self._value

    def read_for_rewrite(self):
        # Only check keys when editing is the first reader. An earlier capture
        # already has the full index, so it doesn't need a second parse or a hint.
        if self._value is not self._UNREAD:
            return self._value
        # A later duplicate key can shadow an image in an otherwise identical
        # prefix. Keep json.loads' last-key-wins semantics but disallow span reuse.
        unique = True

        def collect(pairs):
            nonlocal unique
            obj = dict(pairs)
            if len(obj) != len(pairs):
                unique = False
            return obj

        self._value = json.loads(self.decoded, object_pairs_hook=collect)
        self.unique_keys_verified = unique
        return self._value

    @property
    def index(self):
        # Ordinary uploads only need spans in the capture worker. Overflow or
        # image rewriting can also request them. Build once per body on either thread.
        with self._index_lock:
            if self._index is None:
                self._index = JsonBytes(self.decoded)
            return self._index


def item_kind(item):
    if not isinstance(item, dict):
        return "other"
    kind = str(item.get("type") or ("message" if "role" in item else "other"))
    return kind + ":" + str(item.get("role", "unknown")) if kind == "message" else kind


def item_label(item):
    if not isinstance(item, dict):
        return str(item)[:100]
    if item.get("type") == "reasoning":
        return "推理密文" if item.get("encrypted_content") else "推理"
    label = item.get("name", "")
    if not label:
        content = item.get("content", item.get("output", item.get("arguments", "")))
        if isinstance(content, list):
            label = " ".join(str(p.get("text") or "") for p in content if isinstance(p, dict))
        elif isinstance(content, str):
            label = content
    return clean_text(str(label))[:140]


def reasoning_ciphertext_bytes(item, path, source_sizes):
    if not isinstance(item.get("encrypted_content"), str):
        return 0
    size = source_sizes.get(pointer(path, "encrypted_content"))
    # Use the source JSON's byte count inside the string quotes.
    return size - 2 if type(size) is int and size >= 2 else None


def summarize(decoded: bytes, value, index: JsonBytes):
    top = []
    if isinstance(value, dict):
        top = [{"name": key, "bytes": index.sizes[pointer("", key)]} for key in value]
    accounted = sum(row["bytes"] for row in top)
    groups = Counter()
    items = []
    calls = Counter()
    outputs = Counter()
    encrypted = 0
    reasoning_encrypted = 0
    catalog_count = 0
    catalog_hashes = Counter()
    input_value = value.get("input") if isinstance(value, dict) else None
    for i, item in enumerate(input_value if isinstance(input_value, list) else []):
        if not isinstance(item, dict):
            continue
        path = pointer("/input", i)
        size = index.sizes[path]
        kind = item_kind(item)
        groups[kind] += size
        ciphertext = item.get("encrypted_content")
        if isinstance(ciphertext, str):
            encrypted += len(ciphertext.encode())
        if kind in {"additional_tools", "tool_definition"}:
            catalog_count += 1
            catalog_hashes[hashlib.sha256(encode(item.get("tools"))).hexdigest()] += 1
        if kind in {"function_call", "custom_tool_call"}:
            calls[item.get("call_id")] += 1
        if kind in {"function_call_output", "custom_tool_call_output"} and not is_native_context_item(item):
            outputs[item.get("call_id")] += 1
        detail = {"index": i, "path": path, "kind": kind, "bytes": size,
                  "name": clean_text(str(item.get("name", ""))), "label": item_label(item),
                  "fingerprint": hashlib.sha256(encode(item)).hexdigest()}
        if kind == "reasoning":
            cipher_size = reasoning_ciphertext_bytes(item, path, index.sizes)
            detail["reasoning_encrypted_bytes"] = cipher_size
            reasoning_encrypted += cipher_size
        items.append(detail)
    pairing = {"calls": sum(calls.values()), "outputs": sum(outputs.values()),
               "missing_outputs": sum((calls - outputs).values()),
               "orphan_outputs": sum((outputs - calls).values())}
    stats = {"decoded_bytes": len(decoded), "top_fields": top,
             "json_envelope_bytes": len(decoded) - accounted,
             "input_groups": dict(groups), "input_items": items, "pairing": pairing,
             "encrypted_content_bytes": encrypted, "catalog_count": catalog_count,
             "duplicate_catalogs": sum(n - 1 for n in catalog_hashes.values())}
    if "reasoning" in groups:
        stats["reasoning_encrypted_bytes"] = reasoning_encrypted
    return stats


def thread_identity(headers, value):
    lower = {k.lower(): v for k, v in headers.items()}
    for name in ("session_id", "x-codex-thread-id", "x-codex-session-id", "x-openai-conversation-id"):
        if lower.get(name):
            return clean_text(lower[name])[:160]
    for key in ("x-codex-turn-metadata", "x-codex-client-metadata"):
        try:
            meta = json.loads(lower.get(key, "{}"))
            for name in ("conversation_id", "conversation.id", "thread_id", "thread.id", "session_id"):
                if isinstance(meta, dict) and meta.get(name):
                    return clean_text(str(meta[name]))[:160]
        except ValueError:
            pass
    meta = value.get("metadata", {}) if isinstance(value, dict) else {}
    if isinstance(meta, dict):
        for name in ("thread_id", "conversation_id", "session_id"):
            if meta.get(name):
                return clean_text(str(meta[name]))[:160]
    return ""


def inspect_request(raw, headers, path="", *, parsed=None):
    lowered = {k.lower(): v for k, v in headers.items()}
    meta = {"wire_bytes": len(raw), "content_encoding": lowered.get("content-encoding", "identity"),
            "headers": safe_headers(headers), "sha256": hashlib.sha256(raw).hexdigest(),
            **classify_request(None, headers, path)}
    if not raw:
        return {**meta, "decoded_bytes": 0, "thread_id": "", "inspection": "empty"}, None
    try:
        parsed = RequestJson.for_body(raw, headers, parsed)
        decoded, value, index = parsed.decoded, parsed.value, parsed.index
        stats = summarize(decoded, value, index)
        meta.update(classify_request(value, headers, path))
        counts = Counter()
        view = redact(value, counts=counts)
        image_bytes = counts.pop("inline_image_bytes", 0)
        thread = thread_identity(headers, value)
        model = value.get("model", "") if isinstance(value, dict) else ""
        meta.update(stats)
        meta.update(request_session_context(value, headers))
        kind = temporary_request_kind(value)
        if kind:
            meta["request_kind"] = kind
        if kind == "image_analysis" or meta.get("session_kind") == "image_analysis":
            meta["image_paths"] = request_image_paths(value)
        meta.update(thread_id=thread, model=clean_text(str(model))[:120], inline_image_bytes=image_bytes,
                    inspection="json", redactions=dict(counts))
        return meta, {"body": view, "source_sizes": index.sizes}
    except Exception as exc:
        # Capture must not change relay behavior when an inspector cannot decode a body.
        return {**meta, "inspection": "unavailable", "inspection_error": type(exc).__name__,
                "thread_id": ""}, None


def describe_node(value, path, sizes, offset=0, limit=100):
    node = resolve(value, path)
    def brief(child, child_path, label):
        kind = "object" if isinstance(child, dict) else "array" if isinstance(child, list) else type(child).__name__
        count = len(child) if isinstance(child, (dict, list, str)) else None
        preview = child[:180] if isinstance(child, str) else child if not isinstance(child, (dict, list)) else None
        return {"path": child_path, "label": str(label), "kind": kind, "count": count,
                "bytes": sizes.get(child_path), "preview": preview}
    result = brief(node, path, "根节点" if not path else path.rsplit("/", 1)[-1])
    if isinstance(node, (dict, list)):
        pairs = list(node.items()) if isinstance(node, dict) else list(enumerate(node))
        result["children"] = [brief(v, pointer(path, k), k) for k, v in pairs[offset:offset + limit]]
        result["next_offset"] = offset + limit if offset + limit < len(pairs) else None
    return result


def search_body(value, needle, limit=60):
    needle = needle.casefold()
    found = []
    def visit(node, path):
        if len(found) >= limit:
            return
        if isinstance(node, dict):
            for key, child in node.items():
                child_path = pointer(path, key)
                if needle in key.casefold() and len(found) < limit:
                    found.append({"path": child_path, "preview": key})
                visit(child, child_path)
        elif isinstance(node, list):
            for i, child in enumerate(node):
                visit(child, pointer(path, i))
        elif isinstance(node, str):
            at = node.casefold().find(needle)
            if at >= 0:
                found.append({"path": path, "preview": node[max(0, at - 45):at + 150]})
    if needle:
        visit(value, "")
    return found


def compressed_packet_size(meta):
    """Transport-encoded request size before any summary replacement."""
    for key in ("overflow_original_wire_bytes", "usage_override_request_bytes", "outbound_wire_bytes"):
        value = meta.get(key)
        if isinstance(value, int) and not isinstance(value, bool) and value >= 0:
            return value
    return None


def compare_packets(previous, current):
    summary_only = bool(previous.get("details_evicted") or current.get("details_evicted"))
    old = [] if summary_only else previous.get("input_items", [])
    new = [] if summary_only else current.get("input_items", [])
    def match_key(item):
        fingerprint = item["fingerprint"]
        if item.get("kind") != "reasoning":
            return fingerprint
        # Canonical JSON can match even when whitespace or escaping changes the source size.
        return fingerprint, item.get("bytes"), item.get("reasoning_encrypted_bytes")
    def unmatched(left, right):
        counts = Counter(map(match_key, right))
        result = []
        for item in left:
            key = match_key(item)
            if counts[key]:
                counts[key] -= 1
            else:
                result.append({k: v for k, v in item.items() if k != "fingerprint"})
        return result
    def difference(key, default=None):
        before, after = previous.get(key, default), current.get(key, default)
        return after - before if type(before) is int and type(after) is int else None
    previous_fields, current_fields = previous.get("top_fields"), current.get("top_fields")
    fields_available = isinstance(previous_fields, list) and isinstance(current_fields, list)
    left = {r["name"]: r["bytes"] for r in previous_fields} if isinstance(previous_fields, list) else {}
    right = {r["name"]: r["bytes"] for r in current_fields} if isinstance(current_fields, list) else {}
    old_compressed = compressed_packet_size(previous)
    new_compressed = compressed_packet_size(current)
    result = {"upload_delta": difference("outbound_wire_bytes"),
            "compressed_delta": new_compressed - old_compressed if old_compressed is not None and new_compressed is not None else None,
            "wire_delta": difference("wire_bytes", None if summary_only else 0),
            "decoded_delta": difference("decoded_bytes", None if summary_only else 0),
            "fields": [{"name": k, "before": left.get(k, 0), "after": right.get(k, 0)}
                       for k in sorted(left.keys() | right.keys()) if left.get(k) != right.get(k)]}
    if summary_only:
        result.update(state="summary_only", fields_available=fields_available)
        if not fields_available:
            result["fields"] = []
    else:
        result.update(added=unmatched(new, old), removed=unmatched(old, new))
    return result
