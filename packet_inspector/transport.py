"""Optional lossless HTTP body encoding; never parses or rewrites the payload."""
from urllib.parse import urlsplit
from typing import NamedTuple
from .compression_policy import AUTO_ZSTD_HIGH_LEVEL, HIGH, phase_level, select_phase
from .request_types import is_json_image_request

DEFAULT_ZSTD_LEVEL = 3
MIN_ZSTD_LEVEL = 1
MAX_ZSTD_LEVEL = 22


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


def _keep_original(level, encoding):
    return level is None or (level == MIN_ZSTD_LEVEL and encoding.strip().lower() == "zstd")


def encode_selected_zstd(body, encoding, level, *, on_compress=None):
    """The session policy has already selected the automatic level for these bytes."""
    if _keep_original(level, encoding):
        return PreparedRequest(body, encoding or "identity")
    return prepare_zstd(body, encoding, level, on_compress=on_compress)


def prepare_zstd(body, encoding, zstd_level=DEFAULT_ZSTD_LEVEL, *,
                 auto_zstd_level=False, budget_bytes=None, on_compress=None):
    level = validate_zstd_level(zstd_level)
    import zstandard
    decoded = body
    if encoding.strip().lower() == "zstd":
        from .analyzer import decode_body
        try:
            decoded = decode_body(body, "zstd")
        except (ValueError, zstandard.ZstdError):
            return PreparedRequest(body, encoding)
    if auto_zstd_level:
        # Standalone and rebuilt requests need a decision for their own decoded size.
        if type(budget_bytes) is not int or budget_bytes <= 0:
            raise ValueError("automatic compression requires a positive byte budget")
        previous = HIGH if level >= AUTO_ZSTD_HIGH_LEVEL else None
        level = phase_level(select_phase(previous, len(decoded), budget_bytes))
        if _keep_original(level, encoding):
            return PreparedRequest(body, encoding or "identity")
    if on_compress:
        on_compress()
    compressed = zstandard.ZstdCompressor(level=level).compress(decoded)
    if len(compressed) < len(body):
        return PreparedRequest(compressed, "zstd", level)
    return PreparedRequest(body, encoding or "identity", rejected_zstd_level=level)


def prepare_request_info(body, headers, method, path, mode, zstd_level=DEFAULT_ZSTD_LEVEL, *,
                         auto_zstd_level=False, budget_bytes=None, on_compress=None):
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
                            on_compress=on_compress)
    return PreparedRequest(body, encoding or "identity")


def prepare_request(body, headers, method, path, mode, zstd_level=DEFAULT_ZSTD_LEVEL, *,
                    auto_zstd_level=False, budget_bytes=None):
    prepared = prepare_request_info(body, headers, method, path, mode, zstd_level,
                                    auto_zstd_level=auto_zstd_level, budget_bytes=budget_bytes)
    return prepared.body, prepared.encoding
