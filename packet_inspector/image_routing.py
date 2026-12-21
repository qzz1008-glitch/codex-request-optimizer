"""Direct inline images for Responses, including native view_image tool output."""
import base64
from collections import OrderedDict
import hashlib
import threading
import time

from .analyzer import RequestJson, pointer
from .image_cache import ImagePreparationError, MAX_IMAGE_BYTES
from .image_preview import comparison_fingerprints
from .image_upload import UnsupportedImage, read_image, replace_strings
from .image_webp import DEFAULT_WEBP_LEVEL, compress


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
        self.lock = threading.Condition()
        self.pending = set()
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

    @staticmethod
    def _fingerprint(uri):
        if len(uri) > (MAX_IMAGE_BYTES + 2) // 3 * 4 + 4096:
            raise ImagePreparationError("image_too_large", "图片过大，原请求未发送。", 413)
        return hashlib.sha256(uri.encode()).digest()

    def _encode(self, uri, fingerprint, target, level):
        key = (fingerprint, target, level)
        # Do not occupy an encoder slot while waiting for the same image.
        with self.lock:
            self.lock.wait_for(lambda: key not in self.pending)
            now = time.monotonic()
            self._prune(now)
            if key in self.cache:
                _, value, info, reference = self.cache.pop(key)
                self.cache[key] = (now, value, info, reference)
                return value, {**info, "cached": True}, reference
            self.pending.add(key)
        try:
            with self.slots:
                value, info, reference = self._compress(uri, target, level)
            with self.lock:
                now = time.monotonic()
                self.cache[key] = (now, value, info, reference)
                self.size += len(value)
                self._prune(now)
            return value, info, reference
        finally:
            with self.lock:
                self.pending.remove(key)
                self.lock.notify_all()

    @staticmethod
    def _compress(uri, target, level):
        try:
            item = read_image(uri, "", allow_generic=True)
        except UnsupportedImage as exc:
            raise ImagePreparationError(str(exc), "无法安全压缩该图片，请使用静态 PNG、JPEG 或 WebP。") from None
        try:
            params = {}
            payload, (width, height), passes = compress(item, target, level=level, details=params)
            info = {"original_width": item.image.width, "original_height": item.image.height,
                    "width": width, "height": height, "original_bytes": item.original_bytes,
                    "bytes": len(payload), "format": "WEBP", "webp_level": level, "iterations": passes,
                    "original_format": item.original_format, "lossless": not params and (width, height) == item.image.size,
                    **params}
        finally:
            item.image.close()
        value = "data:image/webp;base64," + base64.b64encode(payload).decode("ascii")
        reference = comparison_fingerprints(uri, value)
        return value, info, reference

    def rewrite(self, raw, headers, target=None, *, level=DEFAULT_WEBP_LEVEL, comparisons=None,
                history=None, parsed=None):
        try:
            parsed = RequestJson.for_body(raw, headers, parsed)
            decoded = parsed.decoded
            if b"input_image" not in decoded and b"\\u" not in decoded:
                return None
            body = parsed.value
        except (TypeError, ValueError, RecursionError):
            raise ImagePreparationError("image_request_invalid", "无法检查图片请求，原请求未发送。", 400) from None
        if not isinstance(body, dict):
            return None
        started = time.monotonic()
        replacements = dict(_inline_parts(body.get("input"), "/input"))
        if not replacements:
            return None
        parts = [{"field": path} for path in replacements]
        fingerprints = {path: self._fingerprint(uri) for path, uri in replacements.items()}
        # Resolve per-occurrence settings before looking up the shared WebP bytes.
        settings = {}
        if history is not None:
            settings = history.begin(body, headers, parts, fingerprints, level, target) or {}
        for part in parts:
            path = part["field"]
            uri = replacements[path]
            effective_level, limit = settings.get(path, (level, target))
            encoded, info, reference = self._encode(uri, fingerprints[path], limit, effective_level)
            replacements[path] = encoded
            part.update(info)
            if comparisons is not None:
                part.update(comparisons.remember(uri, encoded, reference))
        if history is not None:
            history.apply(replacements)
        changed = replace_strings(decoded, parsed.index, replacements)
        return changed, {"image_direct_count": len(parts), "image_direct_bytes": sum(p["bytes"] for p in parts),
                         "image_upload_optimized": True, "image_upload_images": parts,
                         **(history.fields(parts) if history is not None else {}),
                         "image_upload_iterations": max(p["iterations"] for p in parts),
                         "image_upload_duration_ms": round((time.monotonic() - started) * 1000, 1)}
