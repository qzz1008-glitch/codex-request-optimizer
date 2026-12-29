import http.client
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import socket
import ssl
import tempfile
import threading
import unittest
from urllib.request import ProxyHandler, Request, build_opener

from packet_inspector.network_diagnostics import DiagnosticHTTPHandler, DiagnosticHTTPSHandler
from packet_inspector.proxy_settings import SelectedProxyHandler
from packet_inspector.sharing import tls_context
from packet_inspector.sharing_credentials import CredentialVault
from packet_inspector.upstream_pool import UpstreamPool


class Origin(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *_):
        pass

    def do_CONNECT(self):
        self.server.tunnels.append((self.path, self.headers.get("Proxy-Authorization")))
        self.send_response(200)
        self.end_headers()
        self.wfile.flush()
        self.close_connection = True
        with self.server.tls.wrap_socket(self.connection, server_side=True) as secure:
            Origin(secure, self.client_address, self.server)

    def do_POST(self):
        payload = self.rfile.read(int(self.headers["Content-Length"]))
        self.server.seen.append((self.client_address[1], payload, self.headers.get("Proxy-Authorization")))
        if payload == b"drop":
            self.close_connection = True
            return
        self.send_response(200)
        if payload == b"close":
            self.send_header("Connection", "close")
        if payload == b"proxy-close":
            self.send_header("Connection", "keep-alive")
            self.send_header("Proxy-Connection", "close")
        if payload == b"ambiguous":
            self.send_header("Content-Length", str(len(payload)))
        if payload == b"chunks":
            self.send_header("Transfer-Encoding", "chunked")
            self.end_headers()
            self.wfile.write(b"3\r\none\r\n3\r\ntwo\r\n0\r\n\r\n")
            return
        self.send_header("Content-Length", str(len(payload) + (1 if payload == b"short" else 0)))
        self.end_headers()
        self.wfile.write(payload)
        if payload in (b"short", b"silent"):
            self.close_connection = True
            self.wfile.flush()
            self.connection.shutdown(socket.SHUT_WR)
            self.server.closed.set()


class PoolTests(unittest.TestCase):
    def setUp(self):
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Origin)
        self.server.seen, self.server.tunnels = [], []
        self.server.closed = threading.Event()
        threading.Thread(target=self.server.serve_forever, args=(.01,), daemon=True).start()
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)
        self.url = f"http://127.0.0.1:{self.server.server_port}/v1/responses"
        self.opener = build_opener(ProxyHandler({}), DiagnosticHTTPHandler())
        self.opener.inspector_pool = self.pool = UpstreamPool()
        self.addCleanup(self.pool.close)

    def send(self, data=b"test", *, token="A", timeout=3):
        request = Request(self.url, data=data, headers={"Authorization": "Bearer " + token})
        return self.opener.open(request, timeout=timeout)

    def echo(self, data=b"test", **kwargs):
        with self.send(data, **kwargs) as response:
            self.assertEqual(response.read(), data)
        return self.server.seen[-1][0]

    def test_reuse_only_after_complete_response_and_by_identity(self):
        first = self.echo()
        with self.send(b"chunks") as response:
            self.assertEqual(self.server.seen[-1][0], first)
            self.assertEqual(response.read1(), b"one")
            self.assertNotEqual(self.echo(), first)
            self.assertEqual(response.read1(), b"two")
            self.assertEqual(response.read1(), b"")
        self.assertEqual(self.echo(timeout=2), first)
        self.assertNotEqual(self.echo(token="B"), first)
        self.assertEqual(self.echo(), first)

    def test_partial_read_short_response_and_explicit_close_are_discarded(self):
        with self.send() as response:
            response.read(1)
            port = self.server.seen[-1][0]
        self.assertNotEqual(self.echo(), port)
        with self.send(b"short") as response:
            with self.assertRaises(http.client.IncompleteRead):
                response.read()
            port = self.server.seen[-1][0]
        self.assertNotEqual(self.echo(), port)
        for body in (b"close", b"proxy-close", b"ambiguous"):
            with self.subTest(body=body):
                self.assertNotEqual(self.echo(body), self.echo())

    def test_bounded_idle_pool_and_only_responses_are_eligible(self):
        self.pool._limit = 2
        a, b, c = (self.echo(token=t) for t in "ABC")
        self.assertEqual(len(self.pool._idle), 2)
        self.assertEqual(self.echo(token="B"), b)
        self.assertEqual(self.echo(token="C"), c)
        self.assertNotEqual(self.echo(token="A"), a)
        self.url = self.url.replace("/responses", "/other")
        self.assertNotEqual(self.echo(), self.echo())

    def test_stale_socket_and_expiration(self):
        first = self.echo(b"silent")
        self.assertTrue(self.server.closed.wait(2))
        self.assertNotEqual(self.echo(), first)
        self.pool._ttl = 0
        self.assertNotEqual(self.echo(), self.echo())

    def test_no_replay_on_failure_after_sending(self):
        port = self.echo()
        with self.assertRaises(http.client.RemoteDisconnected):
            self.send(b"drop")
        self.assertEqual([(p, body) for p, body, _ in self.server.seen], [(port, b"test"), (port, b"drop")])
        self.assertNotEqual(self.echo(), port)

    def test_replacing_pool_leaves_inflight_response_readable(self):
        with self.send() as response:
            first = self.server.seen[-1][0]
            self.pool.close()
            self.assertEqual(response.read(), b"test")
        self.assertNotEqual(self.echo(), first)
        self.assertFalse(self.pool._idle)

    def test_tls_tunnel_reused_without_forwarding_proxy_credentials(self):
        with tempfile.TemporaryDirectory() as directory:
            vault = CredentialVault(Path(directory))
            self.server.tls, _ = tls_context("127.0.0.2", vault, purpose="origin-test")
            identity = json.loads(vault.secret("tls:origin-test:127.0.0.2", lambda: b""))
            trust = ssl.create_default_context(cadata=identity["cert"])
            proxy = f"http://proxy:example@127.0.0.1:{self.server.server_port}"
            self.opener = build_opener(SelectedProxyHandler({"https": proxy}, trust),
                                       DiagnosticHTTPSHandler(context=trust))
            self.opener.inspector_pool = self.pool
            self.url = "https://127.0.0.2/v1/responses"
            first = self.echo()
            self.url += "/compact"
            self.assertEqual(first, self.echo(b"compact"))
            self.assertEqual(len(self.server.tunnels), 1)
            self.assertIsNotNone(self.server.tunnels[0][1])
            self.assertTrue(all(header is None for _, _, header in self.server.seen))
