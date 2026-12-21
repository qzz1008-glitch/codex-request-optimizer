"""Read request purpose and local image paths without opening any attachments."""
import json
import re
from .token_estimate import overflow_applied
from urllib.parse import unquote, urlsplit
from .token_window import is_token_request

NEXT_MESSAGE_PREFIX = (
    "This is an app-generated request for a suggested next user message. "
    "The user did not write this message."
)
TITLE_REQUEST_PREFIX = (
    "You are a helpful assistant. You will be presented with a user prompt, "
    "and your job is to provide a short title for a task"
)
INDEX_TASK_PREFIX = "You are in a fork of an existing Codex thread.\nFill the structured description field"
INPUT_TITLE_LENGTH = 48
INPUT_CONTEXT_WRAPPERS = (
    ("# AGENTS.md instructions", "</INSTRUCTIONS>"),
    ("<environment_context>", "</environment_context>"),
    ("<image name=", "</image>"),
)
AUTOMATED_REQUEST_KINDS = {"image_analysis", "next_message_suggestion", "title_generation",
                           "session_index", "ambient_suggestions"}
AUXILIARY_KINDS = AUTOMATED_REQUEST_KINDS | {"subagent"}
SESSION_ID = re.compile(r"[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}")
DELEGATION_NOTICE = re.compile(
    r"<codex_delegation>\s*<source_thread_id>" + SESSION_ID.pattern +
    r"</source_thread_id>\s*<input>.*</input>\s*</codex_delegation>", re.DOTALL)
IMAGE_PATH_ATTRIBUTE = re.compile(r'''<image\b[^>]*\bpath=["']([^"'\r\n]+)["'][^>]*>''')
IMAGE_EXTENSION = re.compile(r"\.(?:png|jpe?g|webp|gif|bmp|tiff?|heic|heif|avif)$", re.I)


def is_delegation_notice(item):
    """A standalone native notification has an item ID, not a tool call ID."""
    if not isinstance(item, dict) or item.get("type") != "function_call_output" or "call_id" in item:
        return False
    identifier, output = item.get("id"), item.get("output")
    return (isinstance(identifier, str) and identifier.startswith("fco_") and len(identifier) > 4
            and isinstance(output, str) and DELEGATION_NOTICE.fullmatch(output.strip()) is not None)


def is_native_context_item(item):
    """Native agent envelopes are standalone context, not tool results.

    Names, payloads, opaque IDs and metadata contents can evolve. Keep the
    origin envelope as the discriminator, and always honor an actual call ID.
    Older delegation notices lacked this envelope and retain their strict check.
    """
    if is_delegation_notice(item):
        return True
    if (not isinstance(item, dict) or item.get("type") != "function_call_output"
            or item.get("call_id") is not None):
        return False
    return (item.get("namespace") == "agent"
            and isinstance(item.get("id"), str) and bool(item["id"])
            and isinstance(item.get("name"), str) and bool(item["name"])
            and "output" in item
            and isinstance(item.get("internal_chat_message_metadata_passthrough"), dict))


def _message_text(item):
    content = item.get("content")
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return "\n".join(part["text"] for part in content
                         if isinstance(part, dict) and isinstance(part.get("text"), str))
    return ""


def last_user_text(body):
    inputs = body.get("input") if isinstance(body, dict) else None
    if not isinstance(inputs, list):
        return None
    for item in reversed(inputs):
        if isinstance(item, dict) and item.get("role") == "user":
            return _message_text(item)
    return None


def input_title(text):
    if not isinstance(text, str):
        return None
    text = text.lstrip()
    while text:
        end = next((end for start, end in INPUT_CONTEXT_WRAPPERS if text.startswith(start)), None)
        if end is None:
            break
        text = text.partition(end)[2].lstrip()
    if not text or text.startswith((INDEX_TASK_PREFIX, NEXT_MESSAGE_PREFIX, TITLE_REQUEST_PREFIX)):
        return None
    title = " ".join(text.split())
    return title if len(title) <= INPUT_TITLE_LENGTH else title[:INPUT_TITLE_LENGTH].rstrip() + "…"


def input_title_from_labels(items):
    if isinstance(items, list):
        for item in items:
            if isinstance(item, dict) and item.get("kind") == "message:user":
                title = input_title(item.get("label"))
                if title:
                    return title
    return None


def request_input_title(body):
    """Take a short title from the first meaningful, already redacted user message."""
    inputs = body.get("input") if isinstance(body, dict) else None
    if isinstance(inputs, str):
        return input_title(inputs)
    if isinstance(inputs, list):
        for item in inputs:
            if isinstance(item, dict) and item.get("role") == "user":
                title = input_title(_message_text(item))
                if title:
                    return title
    return None


def temporary_request_kind(body):
    text = (last_user_text(body) or "").lstrip()
    if text.startswith(NEXT_MESSAGE_PREFIX):
        return "next_message_suggestion"
    if text.startswith(TITLE_REQUEST_PREFIX):
        return "title_generation"
    return None


def temporary_kind_from_metadata(meta):
    if meta.get("image_isolation_worker") is True:
        return "image_analysis"
    kinds = [meta.get(key) for key in ("request_purpose", "request_kind", "session_kind")]
    for kind in kinds:
        if isinstance(kind, str) and kind in AUTOMATED_REQUEST_KINDS:
            return kind
    items = meta.get("input_items")
    if isinstance(items, list):
        for item in reversed(items):
            if isinstance(item, dict) and item.get("kind") == "message:user":
                # These complete app-generated prefixes fit in the saved 140-character label.
                kind = temporary_request_kind({"input": [{"role": "user", "content": item.get("label")}]})
                if kind:
                    return kind
                break
    return "subagent" if "subagent" in kinds else None


def packet_metadata(meta):
    """Expose a canonical purpose without rewriting stored or native history."""
    kind = temporary_kind_from_metadata(meta)
    return {**meta, "request_purpose": kind} if kind else meta


def is_conversation_generation(meta):
    kind = meta.get("request_kind")
    return (is_token_request(meta) and (bool(meta.get("path")) or kind in ("turn", "generation"))
            and kind in (None, "", "turn", "generation")
            and temporary_kind_from_metadata(meta) is None)


def comparison_group(meta):
    """Identify requests that carry the same kind of history within a thread."""
    if meta.get("method", "POST") != "POST" or meta.get("inspection") not in (None, "json"):
        return None
    path = meta.get("path") or ""
    if not isinstance(path, str):
        return None
    endpoint = path.partition("?")[0].rstrip("/")
    kind = meta.get("request_kind")
    if kind == "tool_search" or endpoint.endswith("/alpha/search"):
        return None
    purpose = temporary_kind_from_metadata(meta)
    if is_token_request(meta, include_compaction=True):
        # Native compaction carries the turn history. Prewarm, memory and
        # automated requests can share both its thread and its endpoint.
        if kind in ("", "turn", "generation", "compaction") or kind == purpose:
            kind = None
        return "responses", purpose, kind
    return endpoint, purpose, kind


TREND_METADATA_FIELDS = (
    "id", "created", "thread_id", "method", "path", "state", "status", "duration_ms",
    "is_compaction", "request_kind", "request_purpose", "session_kind", "image_isolation_worker",
    "usage_override_applied", "usage_override_request_bytes", "overflow_compaction_calls",
    "overflow_cache_hit", "overflow_original_wire_bytes", "relay_error", "capacity_retry_count",
    "native_retry_advised", "bad_request_retry_count", "outbound_wire_bytes",
    "request_stage", "overflow_budget_bytes", "relay_auto_zstd_budget_bytes", "relay_wire_bytes",
    "overflow_current_wire_bytes", "overflow_covered_items", "overflow_input_items",
)


def trend_packet_metadata(meta):
    """Charts need real input usage and markers, without full response metadata."""
    meta = packet_metadata(meta)
    result = {key: meta[key] for key in TREND_METADATA_FIELDS if key in meta}
    usage = meta.get("upstream_usage")
    if isinstance(usage, dict) and "input_tokens" in usage:
        result["upstream_usage"] = {"input_tokens": usage["input_tokens"]}
    estimate = meta.get("request_token_estimate")
    if overflow_applied(meta) and isinstance(estimate, dict):
        result["request_token_estimate"] = {key: estimate[key] for key in
            ("state", "source", "estimated", "input_tokens") if key in estimate}
    return result


def session_id(value):
    return value.lower() if isinstance(value, str) and SESSION_ID.fullmatch(value) else None


def request_metadata_candidates(body, headers=None):
    """Read the explicit metadata containers emitted by Codex versions."""
    body = body if isinstance(body, dict) else {}
    candidates = []
    for value in ((body or {}).get("client_metadata"), (body or {}).get("metadata"),
                  {k.lower(): v for k, v in headers.items()} if headers else None):
        if not isinstance(value, dict):
            continue
        candidates.append(value)
        for key in ("x-codex-turn-metadata", "x-codex-client-metadata"):
            nested = value.get(key)
            if isinstance(nested, str) and len(nested) <= 65536:
                try:
                    nested = json.loads(nested)
                except (ValueError, RecursionError):
                    continue
            if isinstance(nested, dict):
                candidates.append(nested)
    return candidates


def image_analysis_metadata(body):
    """Read the tool's responses_api_metadata marker from the request body."""
    return [candidate for candidate in request_metadata_candidates(body)
            if candidate.get("codex_inspector_request_kind") == "image_analysis"]


def request_session_context(body, headers=None):
    """Use explicit dispatch metadata; shared cache keys and prompt text are not parent IDs."""
    kind = temporary_request_kind(body)
    image_metadata = image_analysis_metadata(body)
    parents = {parent for marker in image_metadata
               if (parent := session_id(marker.get("codex_inspector_parent_thread_id")))}
    for candidate in request_metadata_candidates(body, headers):
        source = candidate.get("thread_source")
        trigger = candidate.get("turn_trigger")
        if source == "thread_title" or trigger == "thread_title":
            kind = "title_generation"
        elif source == "thread_description" or trigger == "thread_description":
            kind = "session_index"
        elif source == "ambient_suggestions" or trigger == "ambient_suggestions":
            kind = "ambient_suggestions"
        elif (isinstance(source, str) and source in AUXILIARY_KINDS and source != "image_analysis"
              and (source != "subagent" or not kind)):
            kind = source
        for key in ("parent_thread_id", "parent_session_id", "forked_from_thread_id", "x-codex-parent-thread-id"):
            parent = session_id(candidate.get(key))
            if parent:
                parents.add(parent)
    if image_metadata:
        kind = "image_analysis"
    result = {"session_kind": kind} if kind else {}
    if len(parents) == 1:
        result["parent_thread_id"] = parents.pop()
    return result


def local_image_path(value):
    if not isinstance(value, str) or len(value) > 4096:
        return None
    value = value.strip()
    if value.lower().startswith("file:"):
        uri = urlsplit(value)
        value = unquote(("//" + uri.netloc if uri.netloc and uri.netloc != "localhost" else "") + uri.path)
        if re.match(r"^/[A-Za-z]:[/\\]", value):
            value = value[1:]
    if "\n" in value or "\r" in value or not IMAGE_EXTENSION.search(value):
        return None
    return value if value.startswith(("/", "\\\\")) or re.match(r"^[A-Za-z]:[/\\]", value) else None


def request_image_paths(body):
    sources = {path for candidate in image_analysis_metadata(body)
               if (path := local_image_path(candidate.get("codex_inspector_image_source_path")))}
    if len(sources) == 1:
        # The tool's upload copy is deleted after analysis; actions use the retained source.
        return list(sources)
    paths = []

    def add(value):
        value = local_image_path(value)
        if value and value not in paths and len(paths) < 32:
            paths.append(value)

    inputs = body.get("input") if isinstance(body, dict) else None
    for item in inputs if isinstance(inputs, list) else []:
        if not isinstance(item, dict) or item.get("role") != "user":
            continue
        content = item.get("content")
        for part in [{"text": content}] if isinstance(content, str) else content if isinstance(content, list) else []:
            if not isinstance(part, dict):
                continue
            if part.get("type") == "input_image":
                for key in ("image_path", "path", "image_url"):
                    add(part.get(key))
            text = part.get("text")
            if isinstance(text, str):
                add(text)
                for match in IMAGE_PATH_ATTRIBUTE.finditer(text):
                    add(match[1])
    return paths
