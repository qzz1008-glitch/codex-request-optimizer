"""Reuse an unfinished Zstd stream within one relay worker, never across the wire.

Only an identical, append-only prefix can be reused. The mutable end of each
request is a separate last block, *not* a second frame or a server dictionary.
The original one-shot encoder remains authoritative on any miss or error.
"""
from collections import OrderedDict
import hashlib
import struct
import threading
import time

_TAIL = 4096
_HISTORY = 32 * 1024
_MAX_INPUT = 4 * 1024 * 1024
_IDLE_SECONDS = 180
_MAX_STREAMS = 4
_MAGIC = b"\x28\xb5\x2f\xfd"


def _tail_block(data, level):
    # The sequence API is experimental. Never assume its ABI on another build.
    from zstandard._cffi import ffi, lib
    if lib.ZSTD_versionNumber() != 10507:
        raise ValueError("unsupported Zstd sequence API")

    def check(result):
        if lib.ZSTD_isError(result):
            raise ValueError("Zstd sequence encoding failed")
        return result

    def context():
        ctx = lib.ZSTD_createCCtx()
        if ctx == ffi.NULL:
            raise MemoryError
        ctx = ffi.gc(ctx, lib.ZSTD_freeCCtx)
        check(lib.ZSTD_CCtx_setParameter(ctx, lib.ZSTD_c_compressionLevel, level))
        return ctx

    # Keep both buffers alive until the native contexts are done. Matches
    # against history point into the bytes already emitted by the open stream.
    source = ffi.from_buffer("const unsigned char[]", data)
    size = min(_HISTORY, len(data) - _TAIL)
    tail = source + (len(data) - _TAIL)
    history = tail - size
    generator = context()
    check(lib.ZSTD_CCtx_refPrefix(generator, history, size))
    capacity = lib.ZSTD_sequenceBound(_TAIL)
    sequences = ffi.new("ZSTD_Sequence[]", capacity)
    count = check(lib.ZSTD_generateSequences(generator, sequences, capacity, tail, _TAIL))

    # A fresh frame's repeat offsets would decode differently after an
    # arbitrary preceding block. Require explicit distances for every match.
    writer = context()
    for parameter, value in (
        (lib.ZSTD_c_validateSequences, 1),
        (lib.ZSTD_c_minMatch, 3),
        (lib.ZSTD_c_blockDelimiters, lib.ZSTD_sf_explicitBlockDelimiters),
        (lib.ZSTD_c_repcodeResolution, lib.ZSTD_ps_disable),
    ):
        check(lib.ZSTD_CCtx_setParameter(writer, parameter, value))
    check(lib.ZSTD_CCtx_loadDictionary_advanced(
        writer, history, size, lib.ZSTD_dlm_byCopy, lib.ZSTD_dct_rawContent))
    capacity = lib.ZSTD_compressBound(_TAIL)
    output = ffi.new("unsigned char[]", capacity)
    length = check(lib.ZSTD_compressSequences(writer, output, capacity, sequences, count, tail, _TAIL))
    frame = bytes(ffi.buffer(output, length))

    import zstandard as zstd
    params = zstd.get_frame_parameters(frame)
    block = frame[zstd.frame_header_size(frame):]
    header = int.from_bytes(block[:3], "little")
    kind = (header >> 1) & 3
    if (params.content_size != _TAIL or params.has_checksum or params.dict_id
            or not header & 1 or kind == 3 or len(block) != 3 + (1 if kind == 1 else header >> 3)):
        raise ValueError("expected one final Zstd block")
    return block


class _Prefix:
    def __init__(self, prefix):
        # A one-off request uses the original encoder. Allocate the native
        # compressor only after a second request confirms a stable prefix.
        self.size = len(prefix)
        self.digest = hashlib.sha256(prefix).digest()
        self.stream = None
        self.packed = bytearray()

    def append(self, data, prefix, level):
        import zstandard as zstd
        # A hot stream can also finish a different tail of the same length.
        # Repeated one-off requests alone should not allocate a compressor.
        if len(prefix) < self.size or (len(prefix) == self.size and self.stream is None):
            return None
        checksum = hashlib.sha256(prefix[:self.size])
        if checksum.digest() != self.digest:
            return None
        checksum.update(prefix[self.size:])
        start = self.size
        if self.stream is None:
            # Keep the selected strategy and search effort. Cap history and
            # match tables so even level 22 can't retain a huge idle context.
            p = zstd.ZstdCompressionParameters.from_level(level)
            params = zstd.ZstdCompressionParameters.from_level(
                level, window_log=min(p.window_log, 21), chain_log=min(p.chain_log, 20),
                hash_log=min(p.hash_log, 20), write_content_size=False, write_checksum=False)
            self.stream = zstd.ZstdCompressor(compression_params=params).compressobj()
            start = 0
        if len(prefix) > start:
            self.packed.extend(self.stream.compress(prefix[start:]))
            self.packed.extend(self.stream.flush(zstd.COMPRESSOBJ_FLUSH_BLOCK))
        self.size = len(prefix)
        self.digest = checksum.digest()

        # Replace only the streaming header with a single-segment header
        # carrying the exact 32-bit decoded size. Never finish the saved stream.
        if not self.packed.startswith(_MAGIC + b"\x00") or zstd.frame_header_size(self.packed) != 6:
            raise ValueError("unexpected Zstd stream header")
        return b"".join((_MAGIC, b"\xa0", struct.pack("<I", len(data)),
                         memoryview(self.packed)[6:], _tail_block(data, level)))


def _verified(frame, data):
    import zstandard as zstd
    return (zstd.frame_content_size(frame) == len(data)
            and zstd.ZstdDecompressor().decompress(frame, allow_extra_data=False) == data)


class PrefixCache:
    """Non-blocking per-session checkout. Only short bookkeeping holds the lock."""

    def __init__(self):
        self._lock = threading.Lock()
        self._idle = OrderedDict()
        self._busy = set()
        self._generation = 0

    def clear(self):
        with self._lock:
            self._generation += 1
            self._idle.clear()

    def expire(self):
        cutoff = time.monotonic() - _IDLE_SECONDS
        with self._lock:
            while self._idle and next(iter(self._idle.values()))[0] <= cutoff:
                self._idle.popitem(last=False)

    def compress(self, scope, data, level, limit):
        """Return a verified candidate or None to request ordinary compression."""
        if not scope or not _TAIL < len(data) <= _MAX_INPUT:
            return None
        key = (scope, level)
        with self._lock:
            if key in self._busy or len(self._busy) >= _MAX_STREAMS:
                return None
            generation = self._generation
            self._busy.add(key)
            saved = self._idle.pop(key, None)
            # Include checked-out contexts in the memory bound.
            if len(self._busy) + len(self._idle) > _MAX_STREAMS:
                self._idle.popitem(last=False)

        state = None
        try:
            prefix = memoryview(data)[:-_TAIL]
            candidate = None
            if saved and time.monotonic() - saved[0] < _IDLE_SECONDS:
                candidate = saved[1].append(data, prefix, level)
            if candidate is None:
                state = _Prefix(prefix)
                return None
            if len(candidate) > limit or not _verified(candidate, data):
                return None
            state = saved[1]
            return candidate
        except Exception:
            # The stream may already have advanced. Drop it, even on errors
            # raised by the optional native module or by the verifier.
            return None
        finally:
            with self._lock:
                self._busy.remove(key)
                if state is not None and generation == self._generation:
                    self._idle[key] = (time.monotonic(), state)
