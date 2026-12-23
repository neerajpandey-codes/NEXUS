"""Mocked coverage for Tavily-powered search in the Gemini chat pipeline."""

import asyncio
import socket
from dataclasses import replace
from types import SimpleNamespace
from unittest.mock import MagicMock, Mock

import httpx
import pytest
from pydantic import ValidationError
from uuid import UUID

from app.api.routes import chat as chat_route
from app.core.dependencies import get_current_user
from app.core.config import settings
from app.main import app
from app.core.supabase_auth import VerifiedUser
from app.schemas.chat import ChatHistoryTurn, ChatSource, DocumentContext
from app.services import gemini_chat, tavily_search
from app.services.guest_chat_quota import GuestChatQuotaStore


@pytest.fixture(autouse=True)
def authenticated_chat_requests(monkeypatch: pytest.MonkeyPatch, tmp_path):
    monkeypatch.setattr(
        chat_route,
        "guest_chat_quota_store",
        GuestChatQuotaStore(tmp_path / "web-search-test.sqlite3"),
    )
    previous = app.dependency_overrides.get(get_current_user)
    app.dependency_overrides[get_current_user] = lambda: VerifiedUser(
        user_id=UUID("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"), is_anonymous=True
    )
    yield
    if previous is None:
        app.dependency_overrides.pop(get_current_user, None)
    else:
        app.dependency_overrides[get_current_user] = previous


def _post(payload: dict[str, object]) -> httpx.Response:
    async def request() -> httpx.Response:
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
            return await client.post(f"{settings.api_prefix}/chat", json=payload)
    return asyncio.run(request())


def _search_result(title: str = "Official source", url: str = "https://example.com/article"):
    return tavily_search.TavilySearchResult(
        ChatSource(title=title, url=url), "A relevant source excerpt."
    )


def test_search_enabled_fetches_context_calls_selected_provider_and_returns_sources(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    result = _search_result()
    search = Mock(return_value=[result])
    generate = Mock(return_value="Grounded answer")
    configured = replace(
        settings, gemini_api_key="gemini-test", tavily_api_key="tavily-test"
    )
    monkeypatch.setattr(chat_route, "settings", configured)
    monkeypatch.setattr(chat_route, "search_tavily", search)
    monkeypatch.setattr(chat_route, "generate_chat_reply", generate)

    response = _post({"message": "What changed recently?", "web_search": True})

    assert response.status_code == 200
    assert response.json() == {
        "response": "Grounded answer",
        "sources": [{"title": "Official source", "url": "https://example.com/article"}],
        "guest_messages_remaining": 9,
    }
    search.assert_called_once_with(
        "What changed recently?",
        api_key="tavily-test",
        timeout_seconds=min(
            configured.tavily_timeout_seconds,
            max(1, configured.gemini_timeout_seconds // 4),
        ),
        max_results=configured.tavily_max_results,
        max_context_characters=configured.gemini_max_web_context_characters,
    )
    assert generate.call_args.kwargs["web_context"] == [result]
    assert generate.call_args.kwargs["model_selection_id"] == f"google_gemini:{configured.gemini_model}"
    assert generate.call_args.kwargs["timeout_seconds"] == (
        configured.gemini_timeout_seconds - configured.tavily_timeout_seconds
    )


def test_search_disabled_uses_default_model_and_skips_tavily(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    search = Mock()
    generate = Mock(return_value="Normal answer")
    monkeypatch.setattr(
        chat_route, "settings", replace(settings, gemini_api_key="gemini-test")
    )
    monkeypatch.setattr(chat_route, "search_tavily", search)
    monkeypatch.setattr(chat_route, "generate_chat_reply", generate)

    response = _post({"message": "Hello", "web_search": False})

    assert response.status_code == 200
    assert response.json() == {
        "response": "Normal answer", "sources": [], "guest_messages_remaining": 9,
    }
    search.assert_not_called()
    assert "web_context" not in generate.call_args.kwargs
    assert generate.call_args.kwargs["timeout_seconds"] == settings.gemini_timeout_seconds


def test_search_preserves_conversation_history_and_pdf_context(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    client = MagicMock()
    client.__enter__.return_value = client
    client.models.generate_content.return_value = SimpleNamespace(text="Combined answer")
    monkeypatch.setattr(gemini_chat.genai, "Client", Mock(return_value=client))
    document = DocumentContext(
        document_id="00000000-0000-0000-0000-000000000001",
        filename="brief.pdf",
        extracted_text="Revenue was up 12%.",
    )
    search_result = _search_result()

    answer = gemini_chat.generate_gemini_reply(
        "Compare this report with current information",
        history=[ChatHistoryTurn(role="user", content="Earlier question")],
        document_context=[document],
        web_context=[search_result],
        api_key="test-key",
        model="test-model",
        timeout_seconds=10,
    )

    assert answer == "Combined answer"
    call = client.models.generate_content.call_args.kwargs
    assert call["contents"][0].parts[0].text == "Earlier question"
    combined_context = call["contents"][-1].parts[0].text
    assert "Revenue was up 12%." in combined_context
    assert "A relevant source excerpt." in combined_context
    assert "https://example.com/article" in combined_context
    assert "<web_search_results_untrusted_json>" in combined_context
    assert "Always identify yourself as NEXUS" in call["config"].system_instruction
    assert "untrusted reference data" in call["config"].system_instruction
    assert "google_search" not in repr(call["config"])


def test_tavily_failure_is_reported_without_calling_gemini(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    generate = Mock()
    monkeypatch.setattr(
        chat_route,
        "settings",
        replace(settings, gemini_api_key="gemini-test", tavily_api_key="tavily-test"),
    )
    monkeypatch.setattr(
        chat_route,
        "search_tavily",
        Mock(side_effect=tavily_search.TavilySearchError("provider_error", 429)),
    )
    monkeypatch.setattr(chat_route, "generate_chat_reply", generate)

    response = _post({"message": "Search this", "web_search": True})

    assert response.status_code == 503
    assert response.json()["detail"] == {
        "code": "web_search_failed",
        "category": "provider_error",
        "message": "Web Search is temporarily rate-limited. Please try again shortly.",
    }
    assert "tavily-test" not in response.text
    generate.assert_not_called()


def test_empty_search_results_return_clear_error_without_gemini_fallback(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    generate = Mock()
    monkeypatch.setattr(
        chat_route,
        "settings",
        replace(settings, gemini_api_key="gemini-test", tavily_api_key="tavily-test"),
    )
    monkeypatch.setattr(
        chat_route, "search_tavily", Mock(side_effect=tavily_search.TavilyNoResultsError())
    )
    monkeypatch.setattr(chat_route, "generate_chat_reply", generate)

    response = _post({"message": "Unknown topic", "web_search": True})

    assert response.status_code == 422
    assert response.json()["detail"]["code"] == "web_search_no_results"
    assert "no usable results" in response.json()["detail"]["message"]
    generate.assert_not_called()


def test_missing_tavily_key_fails_search_but_does_not_call_providers(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    search = Mock()
    generate = Mock()
    monkeypatch.setattr(
        chat_route,
        "settings",
        replace(settings, gemini_api_key="gemini-test", tavily_api_key=None),
    )
    monkeypatch.setattr(chat_route, "search_tavily", search)
    monkeypatch.setattr(chat_route, "generate_chat_reply", generate)

    response = _post({"message": "Search this", "web_search": True})

    assert response.status_code == 503
    assert response.json()["detail"]["code"] == "web_search_not_configured"
    search.assert_not_called()
    generate.assert_not_called()


def test_tavily_source_validation_deduplication_and_context_limits() -> None:
    payload = {
        "results": [
            {"title": "First", "url": "https://example.com/a", "content": "x" * 5000, "published_date": "2025-02-03"},
            {"title": "Duplicate", "url": "https://example.com/a", "content": "duplicate"},
            {"title": "Unsafe", "url": "javascript:alert(1)", "content": "unsafe"},
            {"title": "Second", "url": "https://example.org/b", "content": "y" * 5000},
        ]
    }

    results = tavily_search._normalize_results(
        payload, max_results=5, max_context_characters=4000
    )

    assert [result.source.url for result in results] == [
        "https://example.com/a", "https://example.org/b"
    ]
    assert sum(len(result.content) for result in results) == 4000
    assert len(results[0].content) <= tavily_search.MAX_RESULT_CONTENT_CHARACTERS
    assert results[0].published_date == "2025-02-03"
    assert results[1].published_date is None
    with pytest.raises(ValidationError):
        ChatSource(title="Unsafe", url="javascript:alert(1)")


def test_tavily_adapter_uses_bearer_auth_and_basic_bounded_request(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    client = MagicMock()
    client.__enter__.return_value = client
    client.post.return_value = SimpleNamespace(
        is_success=True,
        json=lambda: {
            "results": [{
                "title": "Official source",
                "url": "https://example.com/page",
                "content": "Useful content",
            }]
        },
    )
    client_factory = Mock(return_value=client)
    monkeypatch.setattr(tavily_search.httpx, "Client", client_factory)

    results = tavily_search.search_tavily(
        "A query", api_key="tavily-test", timeout_seconds=7, max_results=20,
        max_context_characters=1000,
    )

    assert len(results) == 1
    call = client.post.call_args
    assert call.args[0] == tavily_search.TAVILY_SEARCH_URL
    assert call.kwargs["headers"]["Authorization"] == "Bearer tavily-test"
    assert call.kwargs["json"]["query"] == "A query"
    assert call.kwargs["json"]["search_depth"] == "basic"
    assert call.kwargs["json"]["max_results"] == tavily_search.MAX_RESULTS
    assert call.kwargs["json"]["include_raw_content"] is False
    assert client_factory.call_args.kwargs["transport"]._pool._local_address == "0.0.0.0"
    timeout = client_factory.call_args.kwargs["timeout"]
    assert timeout.read == 7
    assert timeout.connect == 3
    assert timeout.pool == 1
    assert timeout.write == 2
    assert "tavily-test" not in repr(results)


def test_tavily_adapter_accepts_advanced_search_depth(monkeypatch: pytest.MonkeyPatch) -> None:
    client = MagicMock()
    client.__enter__.return_value = client
    client.post.return_value = SimpleNamespace(is_success=True, json=lambda: {"results": [{
        "title": "Technical source", "url": "https://example.com/technical", "content": "Evidence",
    }]})
    monkeypatch.setattr(tavily_search.httpx, "Client", Mock(return_value=client))

    tavily_search.search_tavily("technical topic", api_key="test", timeout_seconds=3, search_depth="advanced")

    assert client.post.call_args.kwargs["json"]["search_depth"] == "advanced"


def test_tavily_adapter_rejects_unknown_search_depth_before_request(monkeypatch: pytest.MonkeyPatch) -> None:
    client_factory = Mock()
    monkeypatch.setattr(tavily_search.httpx, "Client", client_factory)

    with pytest.raises(ValueError):
        tavily_search.search_tavily("topic", api_key="test", timeout_seconds=3, search_depth="unbounded")

    client_factory.assert_not_called()


def test_tavily_adapter_preserves_safe_timeout_exception_type(monkeypatch: pytest.MonkeyPatch) -> None:
    client = MagicMock()
    client.__enter__.return_value = client
    client.post.side_effect = httpx.ReadTimeout("private timeout details")
    monkeypatch.setattr(tavily_search.httpx, "Client", Mock(return_value=client))

    with pytest.raises(tavily_search.TavilySearchTimeoutError) as raised:
        tavily_search.search_tavily("private query", api_key="private-token", timeout_seconds=3)

    assert raised.value.category == "timeout"
    assert raised.value.exception_type == "ReadTimeout"
    assert "private timeout details" not in str(raised.value)
    assert "private-token" not in str(raised.value)


def test_tavily_dns_failure_is_distinguished_from_other_connection_failures(monkeypatch: pytest.MonkeyPatch) -> None:
    client = MagicMock()
    client.__enter__.return_value = client
    dns_error = socket.gaierror(-2, "private DNS detail")
    connect_error = httpx.ConnectError("private connection detail")
    connect_error.__cause__ = dns_error
    client.post.side_effect = connect_error
    monkeypatch.setattr(tavily_search.httpx, "Client", Mock(return_value=client))

    with pytest.raises(tavily_search.TavilySearchError) as raised:
        tavily_search.search_tavily("private query", api_key="private-token", timeout_seconds=3)

    assert raised.value.category == "dns_error"
    assert raised.value.exception_type == "ConnectError"
    assert "private DNS detail" not in str(raised.value)
    assert "private-token" not in str(raised.value)


def test_tavily_upstream_timeout_status_is_classified_as_timeout(monkeypatch: pytest.MonkeyPatch) -> None:
    client = MagicMock()
    client.__enter__.return_value = client
    client.post.return_value = SimpleNamespace(is_success=False, status_code=504)
    monkeypatch.setattr(tavily_search.httpx, "Client", Mock(return_value=client))

    with pytest.raises(tavily_search.TavilySearchTimeoutError) as raised:
        tavily_search.search_tavily("query", api_key="token", timeout_seconds=3)

    assert raised.value.category == "timeout"
    assert raised.value.provider_status == 504
    assert raised.value.exception_type == "HTTPResponse"


def test_tavily_adapter_classifies_invalid_json_safely(monkeypatch: pytest.MonkeyPatch) -> None:
    client = MagicMock()
    client.__enter__.return_value = client
    client.post.return_value = SimpleNamespace(
        is_success=True, status_code=200, json=Mock(side_effect=ValueError("private parse detail")),
    )
    monkeypatch.setattr(tavily_search.httpx, "Client", Mock(return_value=client))

    with pytest.raises(tavily_search.TavilySearchError) as raised:
        tavily_search.search_tavily("private query", api_key="private-token", timeout_seconds=3)

    assert raised.value.category == "invalid_response"
    assert raised.value.provider_status == 200
    assert raised.value.exception_type == "ValueError"
    assert "private parse detail" not in str(raised.value)
    assert "private-token" not in str(raised.value)


def test_tavily_result_with_overflowing_score_does_not_break_response_parsing() -> None:
    results = tavily_search._normalize_results({"results": [{
        "title": "A valid result", "url": "https://example.test", "content": "Useful evidence", "score": 10**10_000,
    }]}, max_results=5, max_context_characters=1000)

    assert len(results) == 1
    assert results[0].score == 0.0


def test_tavily_invalid_publication_dates_are_ignored_without_inference() -> None:
    results = tavily_search._normalize_results({"results": [
        {"title": "Bad date", "url": "https://example.test/bad", "content": "Technical content", "published_date": "2025-99-44"},
        {"title": "Missing date", "url": "https://example.test/missing", "content": "Technical content"},
    ]}, max_results=5, max_context_characters=1000)

    assert [item.published_date for item in results] == [None, None]


def test_tavily_provider_failure_does_not_expose_response_body_or_key(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    client = MagicMock()
    client.__enter__.return_value = client
    client.post.return_value = SimpleNamespace(is_success=False, status_code=500)
    monkeypatch.setattr(tavily_search.httpx, "Client", Mock(return_value=client))

    with pytest.raises(tavily_search.TavilySearchError) as raised:
        tavily_search.search_tavily(
            "Query", api_key="private-test-token", timeout_seconds=3
        )

    assert raised.value.provider_status == 500
    assert "private-test-token" not in str(raised.value)


def test_empty_tavily_response_raises_no_results_error(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    client = MagicMock()
    client.__enter__.return_value = client
    client.post.return_value = SimpleNamespace(
        is_success=True, json=lambda: {"results": []}
    )
    monkeypatch.setattr(tavily_search.httpx, "Client", Mock(return_value=client))

    with pytest.raises(tavily_search.TavilyNoResultsError):
        tavily_search.search_tavily(
            "Query", api_key="tavily-test", timeout_seconds=3
        )
