"""Serve recorded image comparisons and previews of explicitly recorded paths."""
import base64
import hashlib
import hmac
from io import BytesIO
import json
import os
from pathlib import Path
import sqlite3
import stat

from .image_cache import MAX_IMAGE_BYTES
from .image_upload import MAX_PIXELS
from .preview_cache import PreviewCache
from .request_context import local_image_path

PREVIEW_TYPES = {
    "PNG": "image/png", "JPEG": "image/jpeg", "WEBP": "image/webp",
    "GIF": "image/gif", "BMP": "image/bmp", "AVIF": "image/avif",
}


def comparison_fingerprint(uri):
    # Exclude the MIME label. Raw hashes remain in memory.
    return hashlib.sha256(memoryview(uri.encode("ascii"))[uri.index(",") + 1:]).digest()


def comparison_fingerprints(before, after):
    # Compute once per encode or disk read, never for a hot cache hit.
    return comparison_fingerprint(before), comparison_fingerprint(after)


def webp_result(uri, payload, info):
    value = "data:image/webp;base64," + base64.b64encode(payload).decode("ascii")
    return value, info, comparison_fingerprints(uri, value)


def _pair_id(secret, fingerprints):
    return hmac.digest(secret, b"".join(fingerprints), "sha256")[:16].hex()


class ImageComparisons:
    """Share recorded image bytes between previews and the WebP encoder."""

    def __init__(self, secret, store):
        # Keep the same installation-scoped IDs as existing packet records.
        self._key = hmac.digest(secret, b"image-comparison-v2", "sha256")
        self.disk = PreviewCache(store, hmac.digest(self._key, b"preview-cache", "sha256")[:16])

    def capture(self):
        return ComparisonBatch(self)

    def maintenance(self):
        return self.disk.maintenance()

    def encoding_key(self, settings):
        # Bump the namespace when the encoding algorithm changes.
        fingerprint, target, level = settings
        label = f"webp-v1:{target}:{level}:".encode("ascii")
        return hmac.digest(self._key, label + fingerprint, "sha256")

    def unrecorded(self, settings):
        keys = {self.encoding_key(key): key for key in settings}
        return {keys[token] for token in keys.keys() - self.disk.retained(keys)}

    def lookup(self, uri, settings):
        try:
            row = self.disk.encoding(self.encoding_key(settings))
            if row is None:
                return
            pair, metadata, data = row
            info = json.loads(metadata)
            if (not isinstance(info, dict) or info.get("format") != "WEBP"
                    or info.get("webp_level") != settings[2] or info.get("bytes") != len(data)
                    or not isinstance(info.get("iterations"), int)):
                return
            value, info, reference = webp_result(uri, data, info)
            if _pair_id(self._key, reference) == pair:
                return value, info, reference
        except (OSError, sqlite3.Error, ValueError, TypeError, RecursionError):
            # Missing, old or unavailable previews must not block forwarding.
            return

    def read(self, meta, index, side):
        images = meta.get("image_upload_images")
        if (not isinstance(images, list) or not 0 <= index < len(images)
                or not isinstance(images[index], dict) or side not in ("before", "after")):
            raise KeyError("image_not_recorded")
        try:
            return self.disk.read(images[index]["comparison_id"], side)
        except (OSError, sqlite3.Error):
            raise KeyError("image_not_recorded") from None


class ComparisonBatch:
    """Keep references to the current request's URIs only until capture commits."""

    def __init__(self, cache):
        self.cache = cache
        self.pairs = {}
        self.encodings = {}

    def source_id(self, fingerprint):
        return hmac.digest(self.cache._key, fingerprint, "sha256")[:16].hex()

    def remember(self, before, after, fingerprints=None, *, encoding=None):
        source, result = fingerprints or comparison_fingerprints(before, after)
        source_key = self.source_id(source)
        key = _pair_id(self.cache._key, (source, result))
        result_key = self.source_id(result)
        self.pairs[key] = (source_key, result_key, before, after)
        if encoding is not None:
            settings, info = encoding
            self.encodings[self.cache.encoding_key(settings)] = (key, info)
        return {"comparison_id": key, "comparison_source": source_key}

    def persist(self, images):
        # Some inputs become path references during compact. Only persist the
        # pairs still inline in the packet, never intermediate encodings.
        if not self.pairs:
            return
        pairs, self.pairs = self.pairs, {}
        encodings, self.encodings = self.encodings, {}
        recorded = {image.get("comparison_id") for image in images}
        self.cache.disk.save({key: pair for key, pair in pairs.items() if key in recorded},
                             ((token, key, json.dumps(info)) for token, (key, info) in encodings.items()))


def recorded_image_path(meta, value):
    wanted = local_image_path(value)
    if not wanted or any(ord(char) < 32 for char in wanted):
        return None
    paths = meta.get("image_paths")
    # A retired mapping may name a clipboard source that was never a preview target.
    if not isinstance(paths, list) or meta.get("image_path_rewrites"):
        return None
    for path in paths:
        if local_image_path(path) == wanted:
            return wanted
    return None


def read_local_image(value):
    path = Path(value)
    if not path.is_absolute() or value.replace("/", "\\").startswith(("\\\\.\\", "\\\\?\\")):
        raise ValueError("请选择有效的本地图片路径。")
    if not path.is_file():
        raise ValueError("图片不存在或已清理。")
    with path.open("rb") as source:
        info = os.fstat(source.fileno())
        if not stat.S_ISREG(info.st_mode) or not 0 < info.st_size <= MAX_IMAGE_BYTES:
            raise ValueError("图片为空或超过预览限制。")
        return source.read(MAX_IMAGE_BYTES + 1)


def image_content_type(data):
    from PIL import Image

    if not 0 < len(data) <= MAX_IMAGE_BYTES:
        raise ValueError("图片为空或超过预览限制。")
    try:
        with Image.open(BytesIO(data), formats=list(PREVIEW_TYPES)) as image:
            kind = PREVIEW_TYPES.get(image.format)
            if kind and image.width * image.height <= MAX_PIXELS:
                return kind
    except (OSError, Image.DecompressionBombError):
        pass
    raise ValueError("无法预览此图片格式或尺寸。")
