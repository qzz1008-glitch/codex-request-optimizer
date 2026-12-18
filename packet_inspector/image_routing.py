"""Direct inline images for Responses, including native view_image tool output."""
import base64
from collections import OrderedDict
from contextlib import suppress
import hashlib
import json
import threading
import time

from .analyzer import JsonBytes, decode_body, pointer
from .image_isolation import ImageIsolationFailure, MAX_IMAGE_BYTES
from .image_upload import UnsupportedImage, read_image, replace_strings
from .image_webp import compress
from .request_context import request_image_paths


def _inline_parts(value, path):
    """Traverse message parts and tool outputs, never tool definitions or quoted JSON."""
    if isinstance(value, list):
        for i, child in enumerate(value):
            yield from _inline_parts(child, pointer(path, i))
    elif isinstance(value, dict):
        if value.get("type") == "input_image":
            uri = value.get("image_url")
            if isinstance(uri, str) and uri[:5].lower() == "data:":
                yield pointer(path, "image_url"), uri
        else:
            for field in ("content", "output"):
                if field in value:
                    yield from _inline_parts(value[field], pointer(path, field))


class DirectImages:
    """Process-local LRU. Never persist upload bodies or borrow a cached result for another target."""
    TTL = 3600
    MAX_BYTES = 32 * 1024 * 1024
    MAX_ENTRIES = 256

    def __init__(self):
        self.cache = OrderedDict()
        self.size = 0
        self.lock = threading.Lock()
        self.slots = threading.BoundedSemaphore(2)

    def _prune(self, now):
        while self.cache:
            stamp = next(iter(self.cache.values()))[0]
            if (now - stamp < self.TTL and self.size <= self.MAX_BYTES and len(self.cache) <= self.MAX_ENTRIES):
                break
            self.size -= len(self.cache.popitem(last=False)[1][1])

    def maintenance(self):
        with self.lock:
            self._prune(time.monotonic())

    def _encode(self, uri, target):
        if len(uri) > (MAX_IMAGE_BYTES + 2) // 3 * 4 + 4096:
            raise ImageIsolationFailure("image_too_large", "图片过大，原请求未发送。", 413)
        key = (hashlib.sha256(uri.encode()).digest(), target)
        with self.slots:
            with self.lock:
                now = time.monotonic()
                self._prune(now)
                if key in self.cache:
                    _, value, info = self.cache.pop(key)
                    self.cache[key] = (now, value, info)
                    return value, {**info, "cached": True}
            try:
                item = read_image(uri, "", allow_generic=True)
            except UnsupportedImage as exc:
                raise ImageIsolationFailure(str(exc), "无法安全压缩该图片，请使用静态 PNG、JPEG 或 WebP。") from None
            try:
                payload, (width, height), passes = compress(item, target)
                info = {"original_width": item.image.width, "original_height": item.image.height,
                        "width": width, "height": height, "original_bytes": item.original_bytes,
                        "bytes": len(payload), "format": "WEBP", "iterations": passes}
            finally:
                item.image.close()
            value = "data:image/webp;base64," + base64.b64encode(payload).decode("ascii")
            with self.lock:
                if key not in self.cache:
                    now = time.monotonic()
                    self.cache[key] = (now, value, info)
                    self.size += len(value)
                    self._prune(now)
            return value, info

    def rewrite(self, raw, headers, target=None, *, history=None):
        coding = next((v for k, v in headers.items() if k.lower() == "content-encoding"), "identity")
        try:
            decoded = decode_body(raw, coding)
            has_image = b"input_image" in decoded or b"\\u" in decoded
            if not has_image and not (history and (b".codex-packet-inspector" in decoded or b"<image" in decoded)):
                return None
            body = json.loads(decoded)
        except (TypeError, ValueError, RecursionError):
            raise ImageIsolationFailure("image_request_invalid", "无法检查图片请求，原请求未发送。", 400) from None
        if not isinstance(body, dict):
            return None
        if history:
            # Housekeeping on legacy files must not block a native image request.
            with suppress(OSError, ValueError):
                history.refresh_references(request_image_paths(body))
        started = time.monotonic()
        parts = []
        replacements = {}
        for path, uri in _inline_parts(body.get("input"), "/input"):
            encoded, info = self._encode(uri, target)
            replacements[path] = encoded
            parts.append({"field": path, **info})
        if not parts:
            return None
        changed = replace_strings(decoded, JsonBytes(decoded), replacements)
        return changed, {"image_direct_count": len(parts), "image_direct_bytes": sum(p["bytes"] for p in parts),
                         "image_upload_optimized": True, "image_upload_images": parts,
                         "image_upload_iterations": max(p["iterations"] for p in parts),
                         "image_upload_duration_ms": round((time.monotonic() - started) * 1000, 1)}
