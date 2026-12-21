"""Read a recorded image for an in-app preview without creating a local copy."""
import base64
from collections import OrderedDict
import hashlib
import hmac
from io import BytesIO
import os
from pathlib import Path
import secrets
import stat
import threading
import time

from .image_cache import MAX_IMAGE_BYTES
from .image_upload import MAX_PIXELS
from .request_context import local_image_path

PREVIEW_TYPES = {
    "PNG": "image/png", "JPEG": "image/jpeg", "WEBP": "image/webp",
    "GIF": "image/gif", "BMP": "image/bmp", "AVIF": "image/avif",
}


def _comparison_fingerprint(uri):
    # Exclude the MIME label. Raw hashes remain in memory.
    return hashlib.sha256(memoryview(uri.encode("ascii"))[uri.index(",") + 1:]).digest()


def comparison_fingerprints(before, after):
    # Compute once per encode, not for every cache hit.
    return _comparison_fingerprint(before), _comparison_fingerprint(after)


class ImageComparisons:
    """Volatile pairs, independent of the forwarding cache and its eviction policy."""
    TTL = 3600
    MAX_BYTES = 64 * 1024 * 1024
    MAX_ENTRIES = 256

    def __init__(self, secret=None):
        # Scope opaque IDs to this installation. No image files or per-request
        # identifiers need to be persisted outside the existing packet record.
        self._key = hmac.digest(secret or secrets.token_bytes(32), b"image-comparison-v2", "sha256")
        self.pairs = OrderedDict()
        self.size = 0
        self.lock = threading.Lock()

    def _prune(self, now):
        while self.pairs:
            stamp, before, after = next(iter(self.pairs.values()))
            if (now - stamp < self.TTL and self.size <= self.MAX_BYTES
                    and len(self.pairs) <= self.MAX_ENTRIES):
                break
            self.pairs.popitem(last=False)
            self.size -= len(before) + len(after)

    def maintenance(self):
        with self.lock:
            self._prune(time.monotonic())

    def remember(self, before, after, fingerprints=None):
        # Reuse the already validated ASCII data URIs. Decode only on a local
        # preview request. Neither URI nor a content hash goes into the record.
        # Source identity belongs to the packet even when the preview cannot fit.
        source = fingerprints[0] if fingerprints is not None else _comparison_fingerprint(before)
        source_key = hmac.digest(self._key, source, "sha256")[:16].hex()
        if len(before) + len(after) > self.MAX_BYTES:
            return {"comparison_id": None, "comparison_source": source_key}
        # Only an identical pair may stand in for the recorded result.
        result = fingerprints[1] if fingerprints is not None else _comparison_fingerprint(after)
        key = hmac.digest(self._key, source + result, "sha256")[:16].hex()
        with self.lock:
            now = time.monotonic()
            if key in self.pairs:
                _, before, after = self.pairs.pop(key)
            else:
                self.size += len(before) + len(after)
            self.pairs[key] = (now, before, after)
            self._prune(now)
        return {"comparison_id": key, "comparison_source": source_key}

    def read(self, meta, index, side):
        images = meta.get("image_upload_images")
        if (not isinstance(images, list) or not 0 <= index < len(images)
                or not isinstance(images[index], dict) or side not in ("before", "after")):
            raise KeyError("image_not_recorded")
        with self.lock:
            self._prune(time.monotonic())
            _, before, after = self.pairs[images[index]["comparison_id"]]
        uri = before if side == "before" else after
        return base64.b64decode(uri.partition(",")[2])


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
