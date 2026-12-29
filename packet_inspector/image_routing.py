"""Direct inline images for Responses, including native view_image tool output."""
from collections import OrderedDict
import hashlib
import threading
import time

from .analyzer import RequestJson, check_json_depth, pointer
from .image_cache import ImagePreparationError, MAX_IMAGE_BYTES
from .image_preview import webp_result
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
    """Bounded hot copies of request-backed WebP results."""
    MAX_BYTES = 128 * 1024 * 1024
    MAX_ENTRIES = 1024
    MAX_SPAN_SESSIONS = 128
    MAX_SPAN_IMAGES = 64

    def __init__(self, comparisons=None):
        self.comparisons = comparisons
        self.cache = OrderedDict()
        self._image_spans = OrderedDict()
        self.size = 0
        self.lock = threading.Condition()
        self.pending = set()
        self.slots = threading.BoundedSemaphore(2)

    def maintenance(self):
        if self.comparisons is None or not self.comparisons.maintenance():
            return
        # Never hold the encoder lock during SQLite I/O. A result replaced
        # after this snapshot belongs to a newer request.
        with self.lock:
            snapshot = self.cache.copy()
        unrecorded = self.comparisons.unrecorded(snapshot)
        with self.lock:
            for key in unrecorded:
                if self.cache.get(key) is snapshot[key]:
                    self.size -= len(self.cache.pop(key)[0])

    @staticmethod
    def _fingerprint(uri):
        if len(uri) > (MAX_IMAGE_BYTES + 2) // 3 * 4 + 4096:
            raise ImagePreparationError("image_too_large", "图片过大，原请求未发送。", 413)
        return hashlib.sha256(uri.encode()).digest()

    def _encode(self, uri, key, comparisons):
        # Do not occupy an encoder slot while waiting for the same image.
        with self.lock:
            self.lock.wait_for(lambda: key not in self.pending)
            if key in self.cache:
                self.cache.move_to_end(key)
                return self.cache[key], True
            self.pending.add(key)
        try:
            result = comparisons.lookup(uri, key) if comparisons is not None else None
            cached = result is not None
            if not cached:
                _, target, level = key
                with self.slots:
                    result = self._compress(uri, target, level)
            with self.lock:
                self.cache[key] = result
                self.size += len(result[0])
                while self.size > self.MAX_BYTES or len(self.cache) > self.MAX_ENTRIES:
                    self.size -= len(self.cache.popitem(last=False)[1][0])
            return result, cached
        finally:
            with self.lock:
                self.pending.remove(key)
                self.lock.notify_all()

    @staticmethod
    def _compress(uri, target, level):
        try:
            item = read_image(uri, "", for_response=True)
        except UnsupportedImage as exc:
            reason = str(exc)
            message = ("图片像素数超出上限，请降低分辨率。" if reason == "image_pixel_limit" else
                       "无法读取图片，请检查文件是否完整，或使用 PNG、JPEG、WebP 或 GIF。")
            raise ImagePreparationError(reason, message) from None
        try:
            params = {}
            payload, (width, height), passes = compress(item, target, level=level, details=params)
            info = {"original_width": item.image.width, "original_height": item.image.height,
                    "width": width, "height": height, "original_bytes": item.original_bytes,
                    "bytes": len(payload), "format": "WEBP", "webp_level": level, "iterations": passes,
                    "original_format": item.original_format, "lossless": not params and (width, height) == item.image.size,
                    **params}
            if item.animation_frame:
                info.update(animation_frame=item.animation_frame, lossless=False)
        finally:
            item.image.close()
        return webp_result(uri, payload, info)

    def _replacement_spans(self, parsed, session, replacements):
        """Remember offsets only, never the document, image bytes or replacement values."""
        if not session or not parsed.unique_keys_verified or len(replacements) > self.MAX_SPAN_IMAGES:
            return parsed.index.spans
        with self.lock:
            cached = self._image_spans.get(session)
            if cached:
                self._image_spans.move_to_end(session)

        # Newly appended input is allowed. Every byte through the last edit
        # and the complete set of pointers (whole part vs URL) must match.
        raw = memoryview(parsed.decoded)
        if cached:
            end, fingerprint, spans = cached
            if (spans.keys() == replacements.keys() and len(raw) >= end
                    and hashlib.sha256(raw[:end]).digest() == fingerprint):
                # The unseen suffix must obey the same nesting limit as a fresh index.
                check_json_depth(parsed.value)
                return spans

        index = parsed.index
        spans = {path: index.spans[path] for path in replacements}
        end = max(stop for _, stop in spans.values())
        fingerprint = hashlib.sha256(raw[:end]).digest()
        with self.lock:
            self._image_spans[session] = end, fingerprint, spans
            self._image_spans.move_to_end(session)
            if len(self._image_spans) > self.MAX_SPAN_SESSIONS:
                self._image_spans.popitem(last=False)
        return spans

    def rewrite(self, raw, headers, target=None, *, level=DEFAULT_WEBP_LEVEL, comparisons=None,
                history=None, parsed=None):
        try:
            parsed = RequestJson.for_body(raw, headers, parsed)
            decoded = parsed.decoded
            if b"input_image" not in decoded and b"\\u" not in decoded:
                return None
            body = parsed.read_for_rewrite() if history is not None else parsed.value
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
            # A retained attachment is sent only as text. Never re-encode it
            # or add a non-existent WebP result to the comparison cache.
            history.apply(replacements, comparisons)
            parts = [part for part in parts if part["field"] in replacements]
        cache = comparisons.cache if comparisons is not None else self.comparisons
        for part in parts:
            path = part["field"]
            uri = replacements[path]
            effective_level, limit = settings.get(path, (level, target))
            key = (fingerprints[path], limit, effective_level)
            (encoded, info, reference), cached = self._encode(uri, key, cache)
            replacements[path] = encoded
            part.update(info)
            if cached:
                part["cached"] = True
            if comparisons is not None:
                part.update(comparisons.remember(uri, encoded, reference, encoding=(key, info)))
        spans = self._replacement_spans(parsed, history.key if history is not None else None, replacements)
        changed = replace_strings(decoded, spans, replacements)
        if history is not None:
            history.record_readbacks()
        return changed, {"image_direct_count": len(parts), "image_direct_bytes": sum(p["bytes"] for p in parts),
                         "image_upload_optimized": True, "image_upload_images": parts,
                         **(history.fields(parts) if history is not None else {}),
                         "image_upload_iterations": max((p["iterations"] for p in parts), default=0),
                         "image_upload_duration_ms": round((time.monotonic() - started) * 1000, 1)}
