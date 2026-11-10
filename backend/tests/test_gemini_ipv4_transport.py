"""Tests for Gemini's IPv4-bound HTTPX transport."""

import http.server
import socket
import threading
from types import SimpleNamespace
from unittest.mock import MagicMock, Mock

import httpx
import pytest

from app.services import gemini_chat
from app.schemas.chat import ChatSource
from app.services.tavily_search import TavilySearchResult


class _ReplyHandler(http.server.BaseHTTPRequestHandler):
    def do_GET(self) -> None:
        self.send_response(200)
        self.send_header("Content-Length", "2")
        self.end_headers()
        self.wfile.write(b"ok")

    def log_message(self, *_args: object) -> None:
        pass


def test_transport_skips_ipv6_candidate_and_connects_to_ipv4(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    server = http.server.HTTPServer(("127.0.0.1", 0), _ReplyHandler)
    server_thread = threading.Thread(target=server.serve_forever, daemon=True)
    server_thread.start()
    port = server.server_address[1]
    original_resolver = socket.getaddrinfo

    def dual_stack_resolver(host, requested_port, family=0, type=0, proto=0, flags=0):
        if host == "dualstack.test" and requested_port == port:
            ipv6 = (
                socket.AF_INET6,
                socket.SOCK_STREAM,
                socket.IPPROTO_TCP,
                "",
                ("2001:db8::1", port, 0, 0),
            )
            ipv4 = (
                socket.AF_INET,
                socket.SOCK_STREAM,
                socket.IPPROTO_TCP,
                "",
                ("127.0.0.1", port),
            )
            return [ipv6, ipv4]
        return original_resolver(host, requested_port, family, type, proto, flags)

    monkeypatch.setenv("NO_PROXY", "*")
    monkeypatch.setenv("no_proxy", "*")
    monkeypatch.setattr(socket, "getaddrinfo", dual_stack_resolver)
    resolver_during_test = socket.getaddrinfo
    client = gemini_chat._create_gemini_http_client(2_000)
    try:
        response = client.get(f"http://dualstack.test:{port}/")
        assert response.status_code == 200
        assert response.text == "ok"
        assert socket.getaddrinfo is resolver_during_test
    finally:
        client.close()
        server.shutdown()
        server.server_close()
        server_thread.join(timeout=2)

    monkeypatch.undo()
    assert socket.getaddrinfo is original_resolver


@pytest.mark.parametrize("web_search", [False, True])
def test_normal_and_search_gemini_calls_use_the_ipv4_transport(
    monkeypatch: pytest.MonkeyPatch,
    web_search: bool,
) -> None:
    response = SimpleNamespace(text="Gemini answer", candidates=[])
    fake_client = MagicMock()
    fake_client.__enter__.return_value = fake_client
    fake_client.models.generate_content.return_value = response
    client_factory = Mock(return_value=fake_client)
    monkeypatch.setattr(gemini_chat.genai, "Client", client_factory)

    options = {"web_context": [TavilySearchResult(
        ChatSource(title="Source", url="https://example.com"), "Search text"
    )]} if web_search else {}
    gemini_chat.generate_gemini_reply(
        "Question", api_key="test-key", model="gemini-3.6-flash",
        timeout_seconds=10, **options,
    )

    options = client_factory.call_args.kwargs["http_options"]
    transport_client = options.httpx_client
    assert options.timeout == 10_000
    assert options.retry_options.attempts == 1
    assert isinstance(transport_client, httpx.Client)
    assert transport_client._transport._pool._local_address == "0.0.0.0"
