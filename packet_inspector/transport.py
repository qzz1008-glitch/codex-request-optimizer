"""Optional lossless HTTP body encoding; never parses or rewrites the payload."""
from urllib.parse import urlsplit
from typing import NamedTuple
from .request_types import is_json_image_request
from .size_thresholds import SKIP_FAST_MAX_BYTES, auto_zstd_threshold

DEFAULT_ZSTD_LEVEL = 3
MIN_ZSTD_LEVEL = 1
MAX_ZSTD_LEVEL = 22
AUTO_ZSTD_HIGH_LEVEL = 16
# Offline image JSON benchmark: levels 1-22, seven fixtures, three rounds.
# Higher levels save very little on already-encoded image data.
AUTO_IMAGE_ZSTD_LEVEL = 6
DEFAULT_IMAGE_ZSTD_LEVEL = AUTO_IMAGE_ZSTD_LEVEL


class PreparedRequest(NamedTuple):
    body: bytes
    encoding: str
    zstd_level: int | None = None
    # A real compression attempt can lose to the incoming encoding.
    rejected_zstd_level: int | None = None

    @property
    def attempted_zstd_level(self):
        return self.zstd_level or self.rejected_zstd_level


def validate_zstd_level(value):
    if type(value) is not int or not MIN_ZSTD_LEVEL <= value <= MAX_ZSTD_LEVEL:
        raise ValueError(f"zstd level must be an integer from {MIN_ZSTD_LEVEL} to {MAX_ZSTD_LEVEL}")
    return value


def select_zstd_level(encoding, zstd_level=DEFAULT_ZSTD_LEVEL, *,
                      auto_zstd_level=False, budget_bytes=None):
    if not auto_zstd_level:
        return validate_zstd_level(zstd_level)
    if type(budget_bytes) is not int or budget_bytes <= 0:
        raise ValueError("automatic compression requires a positive byte budget")
    # Accept the previous high-level selection from older callers as well.
    high = validate_zstd_level(zstd_level) >= AUTO_ZSTD_HIGH_LEVEL or budget_bytes <= SKIP_FAST_MAX_BYTES
    level = AUTO_ZSTD_HIGH_LEVEL if high else MIN_ZSTD_LEVEL
    if encoding.strip().lower() == "zstd":
        if level == MIN_ZSTD_LEVEL:
            return None
    return level


def below_auto_zstd_threshold(body_bytes, budget_bytes):
    return body_bytes < auto_zstd_threshold(budget_bytes)


def prepare_zstd(body, encoding, zstd_level=DEFAULT_ZSTD_LEVEL, *,
                 auto_zstd_level=False, budget_bytes=None, image_request=False, on_compress=None, overflow_count=0):
    level = select_zstd_level(encoding, zstd_level,
                              auto_zstd_level=auto_zstd_level, budget_bytes=budget_bytes)
    if image_request and auto_zstd_level:
        level = AUTO_IMAGE_ZSTD_LEVEL
    if level is None:
        return PreparedRequest(body, encoding or "identity")
    import zstandard
    decoded = body
    if encoding.strip().lower() == "zstd":
        from .analyzer import decode_body
        try:
            decoded = decode_body(body, "zstd")
        except (ValueError, zstandard.ZstdError):
            return PreparedRequest(body, encoding)
    # The uncompressed body entering transport takes priority over the previous session mode.
    # Native zstd stays byte-for-byte intact when no extra compression is needed.
    if auto_zstd_level and len(decoded) < auto_zstd_threshold(
            budget_bytes, overflow_count, image_request=image_request):
        return PreparedRequest(body, encoding or "identity")
    if on_compress:
        on_compress()
    compressed = zstandard.ZstdCompressor(level=level).compress(decoded)
    if len(compressed) < len(body):
        return PreparedRequest(compressed, "zstd", level)
    return PreparedRequest(body, encoding or "identity", rejected_zstd_level=level)


def prepare_request_info(body, headers, method, path, mode, zstd_level=DEFAULT_ZSTD_LEVEL, *,
                         auto_zstd_level=False, budget_bytes=None, on_compress=None, overflow_count=0):
    encoding = next((v for k, v in headers.items() if k.lower() == "content-encoding"), "identity")
    # The Responses and JSON Images endpoints accept zstd request bodies.
    # Keep multipart image uploads and other endpoints byte-for-byte intact.
    eligible = (mode == "zstd" and method == "POST" and body
                and (urlsplit(path).path.rstrip("/").endswith("/responses")
                     or is_json_image_request(path, headers))
                and encoding.strip().lower() in {"", "identity", "zstd"})
    if eligible:
        return prepare_zstd(body, encoding, zstd_level,
                            auto_zstd_level=auto_zstd_level, budget_bytes=budget_bytes,
                            image_request=is_json_image_request(path, headers), on_compress=on_compress,
                            overflow_count=overflow_count)
    return PreparedRequest(body, encoding or "identity")


def prepare_request(body, headers, method, path, mode, zstd_level=DEFAULT_ZSTD_LEVEL, *,
                    auto_zstd_level=False, budget_bytes=None):
    prepared = prepare_request_info(body, headers, method, path, mode, zstd_level,
                                    auto_zstd_level=auto_zstd_level, budget_bytes=budget_bytes)
    return prepared.body, prepared.encoding
