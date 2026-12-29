"""Bounded HTTP/1.1 keep-alive for one relay transport configuration.

Only sockets are kept. Each request still gets its own HTTPConnection, trace,
headers and timeout. A failed send or response never causes a second POST.
"""
from __future__ import annotations

from functools import partial
import hashlib
from http.client import HTTPResponse
import select
import socket
import ssl
import threading
import time
from urllib.parse import urlsplit


def _idle(sock):
    # A readable idle connection has unexpected data, a close or an error.
    try:
        if isinstance(sock, ssl.SSLSocket) and sock.pending():
            return False
        readable, _, errors = select.select([sock], [], [sock], 0)
        return not (readable or errors)
    except (OSError, ValueError):
        return False


def _discard(sock):
    try:
        sock.close()
    except OSError:
        pass


class UpstreamPool:
    """Limit idle sockets only. In-flight requests never wait for a free slot."""

    def __init__(self, limit=12, idle_seconds=30):
        self._lock = threading.Lock()
        self._idle = []
        self._limit = limit
        self._ttl = idle_seconds
        self._closed = False

    def _expire(self):
        now = time.monotonic()
        while self._idle and self._idle[0][0] <= now:
            _discard(self._idle.pop(0)[2])

    def expire(self):
        with self._lock:
            self._expire()

    def close(self):
        with self._lock:
            self._closed = True
            for _, _, sock in self._idle:
                _discard(sock)
            self._idle.clear()

    def put(self, key, sock):
        with self._lock:
            if self._closed:
                _discard(sock)
                return
            self._expire()
            if len(self._idle) >= self._limit:
                _discard(self._idle.pop(0)[2])
            self._idle.append((time.monotonic() + self._ttl, key, sock))

    def take(self, key, timeout):
        with self._lock:
            self._expire()
            for i in reversed(range(len(self._idle))):
                if self._idle[i][1] != key:
                    continue
                sock = self._idle.pop(i)[2]
                if _idle(sock):
                    try:
                        sock.settimeout(socket.getdefaulttimeout() if timeout is socket._GLOBAL_DEFAULT_TIMEOUT else timeout)
                        return sock
                    except OSError:
                        pass
                _discard(sock)
        return None


def connection_factory(connection, handler, req):
    pool = getattr(getattr(handler, "parent", None), "inspector_pool", None)
    if pool is None or req.get_method() != "POST":
        return connection
    target = urlsplit(req.full_url)
    if target.username is not None or not target.path.rstrip("/").endswith(("/responses", "/responses/compact")):
        return connection
    headers = {k.lower(): v for k, v in req.header_items()}
    if "connection" in headers or "upgrade" in headers:
        return connection
    # Partition by both proxy/tunnel and destination, including the caller's
    # credentials. Never retain request headers or credentials in an idle key.
    identity = tuple(hashlib.sha256(str(headers.get(name, "")).encode()).digest() for name in (
        "authorization", "proxy-authorization", "api-key", "x-api-key", "cookie",
        "chatgpt-account-id", "x-inspector-shared-egress", "x-inspector-client"))
    key = (target.scheme, target.netloc, req.host, req._tunnel_host, identity)
    return partial(connection, reuse=(pool, key))


class _PooledResponse(HTTPResponse):
    lease = None
    _exhausted = False

    def _read(self, reader, amt):
        was_open = self.fp is not None
        data = reader(amt)
        # A partial close or a failed chunk parse can also clear fp. Only a
        # successful read reaching the HTTP message boundary permits reuse.
        if was_open and self.fp is None and (self.chunked or self.length == 0):
            self._exhausted = True
        return data

    def read(self, amt=None):
        return self._read(super().read, amt)

    def read1(self, n=-1):
        return self._read(super().read1, n)

    def close(self):
        lease, self.lease = self.lease, None
        try:
            super().close()
        finally:
            if lease is not None:
                pool, key, sock = lease
                self.inspector_set_read_timeout = None
                if self._exhausted:
                    pool.put(key, sock)
                else:
                    _discard(sock)


def _framed(response):
    if response.version != 11 or response.status != 200 or response.will_close:
        return False
    # Some proxies send a second Connection field or only Proxy-Connection.
    # http.client's will_close need not reflect those additional fields.
    if any(token.strip().lower() in {"close", "upgrade"}
           for field in ("Connection", "Proxy-Connection")
           for line in response.headers.get_all(field, [])
           for token in line.split(",")):
        return False
    lengths = response.headers.get_all("Content-Length", [])
    encodings = response.headers.get_all("Transfer-Encoding", [])
    if response.chunked:
        return not lengths and len(encodings) == 1 and encodings[0].lower() == "chunked"
    return (not encodings and len(lengths) == 1 and lengths[0].strip().isdigit()
            and response.length is not None)


class ReusableConnection:
    def __init__(self, *args, reuse=None, **kwargs):
        super().__init__(*args, **kwargs)
        self._reuse = reuse
        if reuse:
            self.response_class = _PooledResponse

    def request(self, method, url, body=None, headers=None, *, encode_chunked=False):
        headers = dict(headers or {})
        if self._reuse:
            # urllib's do_open always supplies Connection: close. Only remove
            # this default on explicitly opted-in, independently framed calls.
            headers.pop("Connection", None)
            pool, key = self._reuse
            self.sock = pool.take(key, self.timeout)
            if self.trace is not None:
                self.trace.record["connection_reused"] = self.sock is not None
        return super().request(method, url, body, headers, encode_chunked=encode_chunked)

    def getresponse(self):
        response = super().getresponse()
        if self._reuse and self.sock is not None and _framed(response):
            # urllib closes HTTPConnection.sock as soon as do_open returns.
            # Transfer ownership to this response until its reader closes it.
            response.lease = (*self._reuse, self.sock)
            self.sock = None
        return response
