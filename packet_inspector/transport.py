"""Optional lossless HTTP body encoding; never parses or rewrites the payload."""
from urllib.parse import urlsplit
from typing import NamedTuple
from .request_types import is_json_image_request

DEFAULT_ZSTD_LEVEL = 16
MIN_ZSTD_LEVEL = 1
MAX_ZSTD_LEVEL = 22


class PreparedRequest(NamedTuple):
    body: bytes
    encoding: str
    zstd_level: int | None = None


def validate_zstd_level(value):
    if type(value) is not int or not MIN_ZSTD_LEVEL <= value <= MAX_ZSTD_LEVEL:
        raise ValueError(f"zstd level must be an integer from {MIN_ZSTD_LEVEL} to {MAX_ZSTD_LEVEL}")
    return value


def compress_zstd(decoded, level, *, incremental=None, original_size=None):
    import zstandard
    if incremental is not None:
        try:
            candidate = incremental(decoded, level, len(decoded) if original_size is None else original_size)
        except Exception:
            # Optional identity lookup and caching must never block forwarding.
            candidate = None
        if candidate is not None:
            return candidate
    return zstandard.ZstdCompressor(level=level).compress(decoded)


def prepare_zstd(body, encoding, zstd_level=DEFAULT_ZSTD_LEVEL, *, on_compress=None, incremental=None):
    level = validate_zstd_level(zstd_level)
    import zstandard
    decoded = body
    if encoding.strip().lower() == "zstd":
        from .analyzer import decode_body
        try:
            decoded = decode_body(body, "zstd")
        except (ValueError, zstandard.ZstdError):
            return PreparedRequest(body, encoding)
    if on_compress:
        on_compress()
    compressed = compress_zstd(decoded, level, incremental=incremental, original_size=len(body))
    if len(compressed) < len(body):
        return PreparedRequest(compressed, "zstd", level)
    return PreparedRequest(body, encoding or "identity")


def prepare_request_info(body, headers, method, path, mode, zstd_level=DEFAULT_ZSTD_LEVEL, *,
                         on_compress=None, incremental=None):
    encoding = next((v for k, v in headers.items() if k.lower() == "content-encoding"), "identity")
    # The Responses and JSON Images endpoints accept zstd request bodies.
    # Keep multipart image uploads and other endpoints byte-for-byte intact.
    eligible = (mode == "zstd" and method == "POST" and body
                and (urlsplit(path).path.rstrip("/").endswith("/responses")
                     or is_json_image_request(path, headers))
                and encoding.strip().lower() in {"", "identity", "zstd"})
    if eligible:
        return prepare_zstd(body, encoding, zstd_level, on_compress=on_compress, incremental=incremental)
    return PreparedRequest(body, encoding or "identity")


def prepare_request(body, headers, method, path, mode, zstd_level=DEFAULT_ZSTD_LEVEL):
    prepared = prepare_request_info(body, headers, method, path, mode, zstd_level)
    return prepared.body, prepared.encoding
