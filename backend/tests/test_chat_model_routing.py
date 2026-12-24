"""Mocked provider routing, registry and compatibility tests."""

import asyncio
import json
from dataclasses import replace
from types import SimpleNamespace
from unittest.mock import Mock
from uuid import UUID

import httpx
import pytest

from app.api.routes import chat as chat_route
from app.core.config import settings
from app.core.dependencies import get_current_user
from app.core.supabase_auth import VerifiedUser
from app.main import app
from app.services.chat_model_registry import (
    ChatModelSelectionError,
    build_chat_model_registry,
    fallback_models,
    is_openrouter_free_model,
    resolve_chat_model,
)
from app.services.chat_completion import allocate_attempt_budgets, generate_chat_reply
from app.services.chat_providers import openai_compatible
from app.services.chat_providers.base import ChatProviderError, ChatProviderTimeoutError
from app.services.guest_chat_quota import GuestChatQuotaStore
from app.services.tavily_search import TavilySearchResult
from app.schemas.chat import ChatSource

GUEST_ID = UUID("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")
PERMANENT_ID = UUID("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb")


@pytest.fixture
def route_user(monkeypatch, tmp_path):
    previous = app.dependency_overrides.get(get_current_user)
    identity = {"user": VerifiedUser(user_id=GUEST_ID, is_anonymous=True)}
    app.dependency_overrides[get_current_user] = lambda: identity["user"]
    monkeypatch.setattr(chat_route, "guest_chat_quota_store", GuestChatQuotaStore(tmp_path / "quota.sqlite"))
    yield identity
    if previous is None:
        app.dependency_overrides.pop(get_current_user, None)
    else:
        app.dependency_overrides[get_current_user] = previous


def post_chat(payload):
    async def send():
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
            return await client.post(f"{settings.api_prefix}/chat", json=payload)
    return asyncio.run(send())


def get_registry():
    async def send():
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
            return await client.get(f"{settings.api_prefix}/models/registry")
    return asyncio.run(send())


class FakeResponse:
    def __init__(self, status_code=200, payload=None, chunks=None):
        self.status_code = status_code
        self.headers = {}
        self._payload = payload or {"choices": [{"message": {"content": "OpenAI-compatible answer"}}]}
        self._chunks = chunks

    def json(self):
        return self._payload

    def __enter__(self): return self
    def __exit__(self, *_args): return False
    def iter_bytes(self):
        yield from self._chunks or [json.dumps(self._payload).encode()]


def test_registry_selects_gemini_as_default_and_lists_only_server_model_ids():
    config = replace(
        settings, gemini_api_key="test-gemini-key", gemini_model="gemini-test",
        openai_api_key=None, openai_model="", groq_api_key=None, groq_model="",
        openrouter_api_key=None, openrouter_model="",
    )
    registry = build_chat_model_registry(config)

    assert registry.default_model_id == "google_gemini:gemini-test"
    assert [model.selection_id for model in registry.models] == ["google_gemini:gemini-test"]
    assert registry.models[0].configured is True
    assert "test-gemini-key" not in repr(registry)
    assert resolve_chat_model(None, config).provider_id == "google_gemini"


@pytest.mark.parametrize(
    ("selection_id", "status_code", "category"),
    [("unlisted:model", 422, "unknown_model"), ("openai_compatible:configured-model", 503, "model_not_configured")],
)
def test_unknown_or_unconfigured_models_fail_closed(selection_id, status_code, category):
    config = replace(settings, gemini_api_key="key", gemini_model="gemini-test", openai_api_key=None, openai_model="configured-model")
    with pytest.raises(ChatModelSelectionError) as raised:
        resolve_chat_model(selection_id, config)
    assert raised.value.status_code == status_code
    assert raised.value.category == category


def test_unconfigured_selected_model_is_rejected_before_generation(monkeypatch, route_user):
    monkeypatch.setattr(chat_route, "settings", replace(settings, openai_model="openai-test", openai_api_key=None))
    generator = Mock()
    monkeypatch.setattr(chat_route, "generate_chat_reply", generator)
    response = post_chat({"message": "Do not route", "model_id": "openai_compatible:openai-test"})
    assert response.status_code == 503
    assert response.json()["detail"]["code"] == "model_not_configured"
    generator.assert_not_called()


def test_registry_endpoint_exposes_safe_model_metadata_for_configured_providers(monkeypatch, route_user):
    monkeypatch.setattr(chat_route, "settings", replace(
        settings, gemini_api_key="secret-gemini-value", gemini_model="gemini-test",
        openai_api_key="secret-openai-value", openai_model="openai-test",
        groq_api_key=None, groq_model="", openrouter_api_key=None, openrouter_model="",
    ))
    response = get_registry()
    assert response.status_code == 200
    data = response.json()
    assert {model["provider_id"] for model in data["models"] if model["configured"]} == {
        "google_gemini", "openai_compatible",
    }
    assert data["default_model_id"] == "google_gemini:gemini-test"
    assert "secret-gemini-value" not in response.text
    assert "secret-openai-value" not in response.text
    assert "api_key" not in response.text.lower()


def test_registry_endpoint_requires_verified_authentication():
    previous = app.dependency_overrides.get(get_current_user)
    app.dependency_overrides.pop(get_current_user, None)
    try:
        response = get_registry()
    finally:
        if previous is not None:
            app.dependency_overrides[get_current_user] = previous
    assert response.status_code == 401


def test_openai_compatible_adapter_sends_history_pdf_and_web_context_with_mocked_http(monkeypatch):
    requested = {}
    class MockClient:
        def __init__(self, **kwargs):
            requested["client_options"] = kwargs
        def __enter__(self): return self
        def __exit__(self, *_args): return False
        def stream(self, method, url, **kwargs):
            requested["method"] = method
            requested.update(url=url, **kwargs)
            return FakeResponse()

    monkeypatch.setattr(openai_compatible.httpx, "Client", MockClient)
    provider = openai_compatible.OpenAICompatibleChatProvider(
        api_key="test-openai-secret", base_url="https://api.example.test/v1", timeout_seconds=23,
    )
    document = SimpleNamespace(document_id="doc-id", filename="brief.pdf", extracted_text="Private PDF context")
    source = TavilySearchResult(ChatSource(title="Source", url="https://example.test"), "Untrusted web excerpt")
    result = provider.generate_reply(
        "Compare the sources", history=[SimpleNamespace(role="user", content="Earlier question")],
        document_context=[document], web_context=[source], model_id="configured-openai-model",
    )

    assert result == "OpenAI-compatible answer"
    assert requested["url"] == "https://api.example.test/v1/chat/completions"
    assert requested["headers"]["Authorization"] == "Bearer test-openai-secret"
    assert requested["client_options"]["timeout"] == 23
    body = requested["json"]
    assert body["model"] == "configured-openai-model"
    assert body["messages"][1] == {"role": "user", "content": "Earlier question"}
    assert "Private PDF context" in body["messages"][-1]["content"]
    assert "Untrusted web excerpt" in body["messages"][-1]["content"]
    assert "untrusted reference data" in body["messages"][0]["content"]


@pytest.mark.parametrize("provider_kind", ["openrouter", "other"])
def test_ipv4_transport_is_openrouter_only_and_preserves_client_options(monkeypatch, provider_kind):
    for name in ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"):
        monkeypatch.delenv(name, raising=False)

    transport_calls = []
    client_options = {}
    transport_marker = object()

    def make_transport(**kwargs):
        transport_calls.append(kwargs)
        return transport_marker

    class MockClient:
        def __init__(self, **kwargs):
            client_options.update(kwargs)
        def __enter__(self): return self
        def __exit__(self, *_args): return False
        def stream(self, *_args, **_kwargs): return FakeResponse()

    monkeypatch.setattr(openai_compatible.httpx, "HTTPTransport", make_transport)
    monkeypatch.setattr(openai_compatible.httpx, "Client", MockClient)
    if provider_kind == "openrouter":
        provider = openai_compatible.OpenRouterChatProvider(api_key="test-key", timeout_seconds=23)
    else:
        provider = openai_compatible.GroqChatProvider(api_key="test-key", timeout_seconds=23)

    answer = provider.generate_reply(
        "hello", history=[], document_context=[], model_id="test-model", timeout_seconds=19,
    )

    assert answer == "OpenAI-compatible answer"
    assert client_options["timeout"] == 19
    assert client_options["follow_redirects"] is False
    if provider_kind == "openrouter":
        assert transport_calls == [{"local_address": "0.0.0.0"}]
        assert client_options["transport"] is transport_marker
    else:
        assert transport_calls == []
        assert "transport" not in client_options


def test_openrouter_keeps_httpx_environment_proxy_handling(monkeypatch):
    monkeypatch.setenv("HTTPS_PROXY", "http://proxy.example.test:8080")
    provider = openai_compatible.OpenRouterChatProvider(api_key="test-key", timeout_seconds=23)

    assert provider._httpx_client_options() == {}


def test_openai_compatible_adapter_maps_timeout_and_invalid_response_safely(monkeypatch):
    class TimeoutClient:
        def __init__(self, **_kwargs): pass
        def __enter__(self): return self
        def __exit__(self, *_args): return False
        def stream(self, *_args, **_kwargs): raise httpx.ReadTimeout("private endpoint detail")
    monkeypatch.setattr(openai_compatible.httpx, "Client", TimeoutClient)
    provider = openai_compatible.OpenAICompatibleChatProvider(
        api_key="secret", base_url="https://api.example.test/v1", timeout_seconds=4,
    )
    from app.services.chat_providers.base import ChatProviderTimeoutError
    with pytest.raises(ChatProviderTimeoutError):
        provider.generate_reply("hello", history=[], document_context=[], model_id="model")

    class InvalidResponseClient(TimeoutClient):
        def stream(self, *_args, **_kwargs): return FakeResponse(200, {"unexpected": "private body"})
    monkeypatch.setattr(openai_compatible.httpx, "Client", InvalidResponseClient)
    from app.services.chat_providers.base import ChatProviderError
    with pytest.raises(ChatProviderError) as raised:
        provider.generate_reply("hello", history=[], document_context=[], model_id="model")
    assert raised.value.safe_message == "The selected AI provider returned an invalid response."
    assert "private body" not in raised.value.safe_message


@pytest.mark.parametrize(("timeout_class", "expected_phase"), [
    (httpx.ConnectTimeout, "connect"),
    (httpx.WriteTimeout, "request_write"),
    (httpx.PoolTimeout, "connection_pool"),
    (httpx.ReadTimeout, "response_headers"),
])
def test_openrouter_timeout_logs_httpx_phase_without_sensitive_data(
    monkeypatch, caplog, timeout_class, expected_phase,
):
    caplog.set_level("WARNING")
    client_options = {}

    class TimeoutResponse:
        def __enter__(self):
            raise timeout_class("private timeout detail")
        def __exit__(self, *_args): return False

    class TimeoutClient:
        def __init__(self, **kwargs): client_options.update(kwargs)
        def __enter__(self): return self
        def __exit__(self, *_args): return False
        def stream(self, *_args, **_kwargs): return TimeoutResponse()

    monkeypatch.setattr(openai_compatible.httpx, "Client", TimeoutClient)
    provider = openai_compatible.OpenRouterChatProvider(api_key="private-api-key", timeout_seconds=30)
    with pytest.raises(ChatProviderTimeoutError):
        provider.generate_reply(
            "private user prompt", history=[], document_context=[],
            model_id="configured/model:free", timeout_seconds=30,
        )

    assert client_options["timeout"] == 30
    assert f"provider=OpenRouter model=configured/model:free phase={expected_phase}" in caplog.text
    assert "timeout_seconds=30" in caplog.text
    assert f"timeout_exception_type={timeout_class.__name__}" in caplog.text
    assert "elapsed_ms=" in caplog.text
    assert "private timeout detail" not in caplog.text
    assert "private-api-key" not in caplog.text
    assert "private user prompt" not in caplog.text


def test_openrouter_body_read_timeout_is_distinguished_from_header_timeout(monkeypatch, caplog):
    caplog.set_level("WARNING")

    class BodyTimeoutResponse(FakeResponse):
        def iter_bytes(self):
            raise httpx.ReadTimeout("private body read detail")

    class BodyTimeoutClient:
        def __init__(self, **_kwargs): pass
        def __enter__(self): return self
        def __exit__(self, *_args): return False
        def stream(self, *_args, **_kwargs): return BodyTimeoutResponse()

    monkeypatch.setattr(openai_compatible.httpx, "Client", BodyTimeoutClient)
    provider = openai_compatible.OpenRouterChatProvider(api_key="private-api-key", timeout_seconds=30)
    with pytest.raises(ChatProviderTimeoutError):
        provider.generate_reply(
            "private user prompt", history=[], document_context=[],
            model_id="configured/model:free", timeout_seconds=30,
        )

    assert "provider=OpenRouter model=configured/model:free phase=response_body_reading" in caplog.text
    assert "timeout_exception_type=ReadTimeout" in caplog.text
    assert "private body read detail" not in caplog.text
    assert "private-api-key" not in caplog.text
    assert "private user prompt" not in caplog.text


@pytest.mark.parametrize(
    ("payload", "category", "finish_reason", "content_present", "content_characters", "tool_calls_present", "tool_call_count", "refusal_present"),
    [
        ({"choices": [{"finish_reason": "stop", "message": {"role": "assistant", "private": "do-not-log"}}]},
         "invalid_response", "stop", False, 0, False, 0, False),
        ({"choices": [{"finish_reason": "stop", "message": {"content": "", "tool_calls": []}}]},
         "empty_response", "stop", False, 0, False, 0, False),
        ({"choices": [{"finish_reason": "tool_calls", "message": {"content": "", "tool_calls": [{"type": "function", "function": {"name": "search"}}]}}]},
         "unsupported_tool_call", "tool_calls", False, 0, True, 1, False),
        ({"choices": [{"finish_reason": "stop", "message": {"content": "", "refusal": "private refusal detail"}}]},
         "content_refusal", "stop", False, 0, False, 0, True),
        ({"choices": [{"finish_reason": "content_filter", "message": {"content": "", "tool_calls": []}}]},
         "content_filtered", "content_filter", False, 0, False, 0, False),
        ({"choices": []}, "invalid_response", "unknown", None, None, None, None, None),
    ],
)
def test_openai_200_unusable_completions_are_classified_with_safe_shape_metadata(
    monkeypatch, payload, category, finish_reason, content_present, content_characters,
    tool_calls_present, tool_call_count, refusal_present,
):
    class ResponseClient:
        def __init__(self, **_kwargs): pass
        def __enter__(self): return self
        def __exit__(self, *_args): return False
        def stream(self, *_args, **_kwargs): return FakeResponse(200, payload)

    monkeypatch.setattr(openai_compatible.httpx, "Client", ResponseClient)
    provider = openai_compatible.OpenAICompatibleChatProvider(
        api_key="test-secret", base_url="https://api.example.test/v1", timeout_seconds=5,
    )
    with pytest.raises(ChatProviderError) as raised:
        provider.generate_reply("private prompt", history=[], document_context=[], model_id="model")

    error = raised.value
    assert error.provider_status == 200
    assert error.category == category
    assert error.response_finish_reason == finish_reason
    assert error.response_content_present is content_present
    assert error.response_content_characters == content_characters
    assert error.response_tool_calls_present is tool_calls_present
    assert error.response_tool_call_count == tool_call_count
    assert error.response_refusal_present is refusal_present
    assert "private" not in error.safe_message
    assert "private" not in error.diagnostic_message


def test_openai_adapter_preserves_nonempty_length_finish_reason_behavior(monkeypatch):
    class LengthClient:
        def __init__(self, **_kwargs): pass
        def __enter__(self): return self
        def __exit__(self, *_args): return False
        def stream(self, *_args, **_kwargs):
            return FakeResponse(200, {"choices": [{
                "finish_reason": "length", "message": {"content": "bounded response"},
            }]})

    monkeypatch.setattr(openai_compatible.httpx, "Client", LengthClient)
    provider = openai_compatible.OpenAICompatibleChatProvider(
        api_key="test", base_url="https://api.example.test/v1", timeout_seconds=5,
    )
    assert provider.generate_reply("hello", history=[], document_context=[], model_id="model") == "bounded response"


def test_malformed_openrouter_response_fails_without_exposing_private_content(monkeypatch):
    config = replace(
        settings,
        openrouter_api_key="server-test-key", openrouter_model="openrouter/free",
        gemini_api_key=None, openai_api_key=None, openai_model="",
        groq_api_key=None, groq_model="",
    )

    class MalformedCompletionClient:
        def __init__(self, **_kwargs): pass
        def __enter__(self): return self
        def __exit__(self, *_args): return False
        def stream(self, *_args, **_kwargs):
            return FakeResponse(200, {
                "choices": [{"finish_reason": "stop", "message": {"role": "assistant", "private": "private-output-marker"}}],
            })

    monkeypatch.setattr(openai_compatible.httpx, "Client", MalformedCompletionClient)
    with pytest.raises(ChatProviderError):
        generate_chat_reply(
            "private prompt marker", model_selection_id="openrouter:openrouter/free",
            history=[], document_context=[], configuration=config, timeout_seconds=10,
        )


def test_openai_compatible_adapter_enforces_wall_clock_deadline_across_slow_response_chunks(monkeypatch, caplog):
    caplog.set_level("WARNING")
    clock = [0.0]
    monkeypatch.setattr(openai_compatible.time, "monotonic", lambda: clock[0])

    class SlowResponse(FakeResponse):
        def iter_bytes(self):
            body = json.dumps({"choices": [{"message": {"content": "late response"}}]}).encode()
            clock[0] = 2.0
            yield body[:8]
            clock[0] = 4.0
            yield body[8:]

    class SlowClient:
        def __init__(self, **_kwargs): pass
        def __enter__(self): return self
        def __exit__(self, *_args): return False
        def stream(self, *_args, **_kwargs): return SlowResponse()

    monkeypatch.setattr(openai_compatible.httpx, "Client", SlowClient)
    provider = openai_compatible.OpenAICompatibleChatProvider(
        api_key="test", base_url="https://api.example.test/v1", timeout_seconds=3,
    )
    from app.services.chat_providers.base import ChatProviderTimeoutError
    with pytest.raises(ChatProviderTimeoutError):
        provider.generate_reply("hello", history=[], document_context=[], model_id="model")
    assert "phase=wall_clock_deadline_response_body" in caplog.text
    assert "timeout_exception_type=ChatProviderTimeoutError" in caplog.text


def test_openai_compatible_adapter_does_not_execute_tool_markup_from_message_content(monkeypatch):
    raw_tool_text = "<|tool_call_start|>[web_search(query='x')]<|tool_call_end|>"

    class ToolMarkupClient:
        def __init__(self, **_kwargs): pass
        def __enter__(self): return self
        def __exit__(self, *_args): return False
        def stream(self, *_args, **_kwargs):
            return FakeResponse(200, {"choices": [{"message": {"content": raw_tool_text, "tool_calls": []}}]})

    monkeypatch.setattr(openai_compatible.httpx, "Client", ToolMarkupClient)
    provider = openai_compatible.OpenAICompatibleChatProvider(
        api_key="test", base_url="https://api.example.test/v1", timeout_seconds=3,
    )
    extracted = provider.generate_reply("hello", history=[], document_context=[], model_id="model")
    assert extracted == raw_tool_text


def test_openai_compatible_adapter_rejects_structured_tool_calls_safely(monkeypatch):
    class ToolCallClient:
        def __init__(self, **_kwargs): pass
        def __enter__(self): return self
        def __exit__(self, *_args): return False
        def stream(self, *_args, **_kwargs):
            return FakeResponse(200, {"choices": [{
                "finish_reason": "tool_calls",
                "message": {"content": "", "tool_calls": [{"type": "function", "function": {"name": "web_search"}}]},
            }]})

    monkeypatch.setattr(openai_compatible.httpx, "Client", ToolCallClient)
    provider = openai_compatible.OpenAICompatibleChatProvider(
        api_key="test", base_url="https://api.example.test/v1", timeout_seconds=3,
    )
    with pytest.raises(ChatProviderError) as raised:
        provider.generate_reply("hello", history=[], document_context=[], model_id="model")
    assert raised.value.category == "unsupported_tool_call"
    assert "web_search" not in raised.value.safe_message


def test_selected_openai_model_routes_without_fallback_and_guest_quota_counts_success(monkeypatch, route_user):
    config = replace(
        settings, gemini_api_key="gemini-test-key", gemini_model="gemini-test",
        openai_api_key="openai-test-key", openai_model="openai-test",
    )
    monkeypatch.setattr(chat_route, "settings", config)
    class MockClient:
        def __init__(self, **_kwargs): pass
        def __enter__(self): return self
        def __exit__(self, *_args): return False
        def stream(self, *_args, **_kwargs): return FakeResponse()
    monkeypatch.setattr(openai_compatible.httpx, "Client", MockClient)

    response = post_chat({"message": "Hello", "model_id": "openai_compatible:openai-test"})

    assert response.status_code == 200
    assert response.json()["response"] == "OpenAI-compatible answer"
    assert response.json()["guest_messages_remaining"] == 9


def test_selected_openai_model_keeps_history_pdf_and_tavily_context(monkeypatch, route_user):
    config = replace(settings, openai_api_key="openai-test", openai_model="openai-test", tavily_api_key="tavily-test")
    monkeypatch.setattr(chat_route, "settings", config)
    source = TavilySearchResult(ChatSource(title="Search source", url="https://example.test/ref"), "Web excerpt")
    monkeypatch.setattr(chat_route, "search_tavily", Mock(return_value=[source]))
    requested = {}
    class MockClient:
        def __init__(self, **_kwargs): pass
        def __enter__(self): return self
        def __exit__(self, *_args): return False
        def stream(self, _method, _url, **kwargs):
            requested.update(kwargs)
            return FakeResponse()
    monkeypatch.setattr(openai_compatible.httpx, "Client", MockClient)

    response = post_chat({
        "message": "Compare the report and latest sources",
        "model_id": "openai_compatible:openai-test",
        "history": [{"role": "user", "content": "Earlier turn"}],
        "document_context": [{
            "document_id": "00000000-0000-0000-0000-000000000001",
            "filename": "brief.pdf",
            "extracted_text": "PDF excerpt",
        }],
        "web_search": True,
    })

    assert response.status_code == 200
    assert response.json()["sources"] == [{"title": "Search source", "url": "https://example.test/ref"}]
    messages = requested["json"]["messages"]
    assert messages[1] == {"role": "user", "content": "Earlier turn"}
    assert "PDF excerpt" in messages[-1]["content"]
    assert "Web excerpt" in messages[-1]["content"]
    assert "untrusted reference data" in messages[0]["content"]


def test_selected_provider_failure_is_safe_and_never_falls_back(monkeypatch, route_user):
    config = replace(settings, gemini_api_key="gemini-key", gemini_model="gemini-test", openai_api_key="openai-key", openai_model="openai-test")
    monkeypatch.setattr(chat_route, "settings", config)
    class FailureClient:
        def __init__(self, **_kwargs): pass
        def __enter__(self): return self
        def __exit__(self, *_args): return False
        def stream(self, *_args, **_kwargs): return FakeResponse(429, {"error": "secret provider body"})
    monkeypatch.setattr(openai_compatible.httpx, "Client", FailureClient)

    response = post_chat({"message": "Hello", "model_id": "openai_compatible:openai-test"})

    assert response.status_code == 503
    assert response.json()["detail"]["category"] == "rate_limited"
    assert "secret provider body" not in response.text


def test_permanent_user_can_chat_with_selected_openai_model_without_guest_quota(monkeypatch, route_user):
    route_user["user"] = VerifiedUser(user_id=PERMANENT_ID, is_anonymous=False)
    config = replace(settings, openai_api_key="openai-test-key", openai_model="openai-test")
    monkeypatch.setattr(chat_route, "settings", config)
    class MockClient:
        def __init__(self, **_kwargs): pass
        def __enter__(self): return self
        def __exit__(self, *_args): return False
        def stream(self, *_args, **_kwargs): return FakeResponse()
    monkeypatch.setattr(openai_compatible.httpx, "Client", MockClient)

    response = post_chat({"message": "Hello", "model_id": "openai_compatible:openai-test"})

    assert response.status_code == 200
    assert "guest_messages_remaining" not in response.json()


def test_registry_exposes_only_configured_groq_and_free_openrouter_models():
    config = replace(
        settings,
        gemini_api_key="gemini-secret", gemini_model="gemini-primary",
        groq_api_key="groq-secret", groq_model="openai/gpt-oss-20b", groq_free_tier_confirmed=True,
        openrouter_api_key="openrouter-secret", openrouter_model="org/free-model:free",
    )
    registry = build_chat_model_registry(config)
    by_provider = {model.provider_id: model for model in registry.models}

    assert by_provider["groq"].configured is True
    assert by_provider["groq"].model_id == "openai/gpt-oss-20b"
    assert by_provider["openrouter"].configured is True
    assert by_provider["openrouter"].model_id == "org/free-model:free"
    assert registry.default_model_id == "google_gemini:gemini-primary"
    assert "groq-secret" not in repr(registry)
    assert "openrouter-secret" not in repr(registry)


def test_groq_is_unavailable_without_explicit_free_tier_confirmation():
    config = replace(
        settings,
        gemini_api_key="gemini-secret", gemini_model="gemini-primary",
        groq_api_key="groq-secret", groq_model="openai/gpt-oss-20b",
        groq_free_tier_confirmed=False, groq_fallback_enabled=True,
        openrouter_api_key="openrouter-secret", openrouter_model="openrouter/free",
    )
    registry = build_chat_model_registry(config)
    groq = next(model for model in registry.models if model.provider_id == "groq")

    assert groq.configured is False
    with pytest.raises(ChatModelSelectionError) as raised:
        resolve_chat_model(groq.selection_id, config)
    assert raised.value.category == "model_not_configured"
    assert [model.provider_id for model in fallback_models(resolve_chat_model(None, config), config)] == [
        "google_gemini", "openrouter",
    ]


def test_groq_rejects_models_outside_the_zero_cost_allowlist():
    config = replace(
        settings,
        groq_api_key="groq-secret", groq_model="openai/gpt-oss-120b",
        groq_free_tier_confirmed=True, groq_fallback_enabled=True,
    )
    registry = build_chat_model_registry(config)
    groq = next(model for model in registry.models if model.provider_id == "groq")
    assert groq.configured is False
    with pytest.raises(ChatModelSelectionError):
        resolve_chat_model(groq.selection_id, config)


@pytest.mark.parametrize("model_id", ["org/model:free", "openrouter/free"])
def test_openrouter_free_model_policy_accepts_only_explicit_free_routes(model_id):
    assert is_openrouter_free_model(model_id)
    assert not is_openrouter_free_model("org/paid-model")
    assert not is_openrouter_free_model("org/model:paid")
    assert not is_openrouter_free_model("openrouter/free/paid")


def test_paid_openrouter_model_is_not_configured_or_requestable():
    config = replace(
        settings, openrouter_api_key="openrouter-secret", openrouter_model="org/paid-model",
    )
    registry = build_chat_model_registry(config)
    entry = next(model for model in registry.models if model.provider_id == "openrouter")
    assert entry.configured is False
    with pytest.raises(ChatModelSelectionError) as raised:
        resolve_chat_model(entry.selection_id, config)
    assert raised.value.category == "model_not_configured"


def test_default_prefers_configured_groq_over_paid_optional_openai_when_gemini_is_unconfigured():
    config = replace(
        settings, gemini_api_key=None, gemini_model="gemini-primary",
        openai_api_key="paid-openai-secret", openai_model="paid-model",
        groq_api_key="groq-secret", groq_model="openai/gpt-oss-20b",
        groq_free_tier_confirmed=True,
        groq_fallback_enabled=True,
        openrouter_api_key="openrouter-secret", openrouter_model="org/free-model:free",
    )
    registry = build_chat_model_registry(config)
    assert registry.default_model_id == "groq:openai/gpt-oss-20b"
    selected = resolve_chat_model(None, config)
    assert [model.provider_id for model in fallback_models(selected, config)] == ["groq", "openrouter"]  # Gemini unconfigured here


def test_groq_and_openrouter_adapters_use_fixed_provider_endpoints(monkeypatch):
    captured = []

    class MockClient:
        def __init__(self, **_kwargs): pass
        def __enter__(self): return self
        def __exit__(self, *_args): return False
        def stream(self, method, url, **kwargs):
            assert method == "POST"
            captured.append((url, kwargs))
            return FakeResponse()

    monkeypatch.setattr(openai_compatible.httpx, "Client", MockClient)
    for adapter, endpoint, model in [
        (openai_compatible.GroqChatProvider(api_key="groq-test", timeout_seconds=9),
         "https://api.groq.com/openai/v1/chat/completions", "openai/gpt-oss-20b"),
        (openai_compatible.OpenRouterChatProvider(api_key="or-test", timeout_seconds=8),
         "https://openrouter.ai/api/v1/chat/completions", "org/model:free"),
    ]:
        answer = adapter.generate_reply(
            "question", history=[], document_context=[], model_id=model,
        )
        assert answer == "OpenAI-compatible answer"
        assert captured[-1][0] == endpoint
        assert captured[-1][1]["json"]["model"] == model
        assert captured[-1][1]["headers"]["Authorization"].startswith("Bearer ")


def test_openrouter_429_preserves_retry_after_header(monkeypatch):
    class RateLimitedResponse(FakeResponse):
        def __init__(self):
            super().__init__(status_code=429)
            self.headers = {"Retry-After": "7"}

    class MockClient:
        def __init__(self, **_kwargs): pass
        def __enter__(self): return self
        def __exit__(self, *_args): return False
        def stream(self, *_args, **_kwargs): return RateLimitedResponse()

    monkeypatch.setattr(openai_compatible.httpx, "Client", MockClient)
    adapter = openai_compatible.OpenRouterChatProvider(api_key="test", timeout_seconds=30)
    with pytest.raises(ChatProviderError) as raised:
        adapter.generate_reply("question", history=[], document_context=[], model_id="org/model:free")
    assert raised.value.category == "rate_limited"
    assert raised.value.provider_status == 429
    assert raised.value.retry_after_seconds == 7
    assert "test" not in str(raised.value)


def _fallback_settings():
    return replace(
        settings,
        gemini_api_key="gemini-test", gemini_model="gemini-test", gemini_timeout_seconds=60,
        groq_api_key="groq-test", groq_model="openai/gpt-oss-20b", groq_timeout_seconds=30,
        groq_free_tier_confirmed=True,
        groq_fallback_enabled=True,
        openrouter_api_key="openrouter-test", openrouter_model="org/model:free", openrouter_timeout_seconds=30,
        tavily_api_key="tavily-test",
    )


class ScriptedProvider:
    def __init__(self, provider_id, behavior, calls):
        self.provider_id = provider_id
        self.behavior = behavior
        self.calls = calls

    def generate_reply(self, message, **kwargs):
        self.calls.append((self.provider_id, message, kwargs))
        result = self.behavior[self.provider_id]
        if isinstance(result, Exception):
            raise result
        return result


def test_retryable_gemini_and_groq_failures_fall_back_in_order_to_free_openrouter(monkeypatch, caplog):
    config = _fallback_settings()
    behavior = {
        "google_gemini": ChatProviderError("rate_limited", 429, "safe quota error", http_status=503),
        "groq": ChatProviderError("provider_unavailable", 503, "safe outage", http_status=503),
        "openrouter": "Recovered answer",
    }
    calls = []
    monkeypatch.setattr(
        "app.services.chat_completion._create_provider",
        lambda model, _configuration, *, gemini_generator: ScriptedProvider(model.provider_id, behavior, calls),
    )

    answer = generate_chat_reply(
        "retain this prompt", model_selection_id=None, history=[], document_context=[],
        configuration=config, timeout_seconds=60,
    )

    assert answer == "Recovered answer"
    assert [item[0] for item in calls] == ["google_gemini", "groq", "openrouter"]
    assert all(item[1] == "retain this prompt" for item in calls)
    assert "provider=google_gemini" in caplog.text
    assert "safe quota error" not in caplog.text
    assert "gemini-test" not in caplog.text


@pytest.mark.parametrize("failure", [
    ChatProviderError("authentication_or_permission", 401, "auth error", http_status=502),
    ChatProviderError("invalid_request", 400, "malformed request", http_status=502),
    ChatProviderError("invalid_response", 200, "bad provider response", http_status=502),
])
def test_authentication_and_malformed_errors_fall_back_to_next_provider(monkeypatch, failure):
    config = _fallback_settings()
    calls = []
    behavior = {"google_gemini": failure, "groq": "Groq answer", "openrouter": "must not run"}
    monkeypatch.setattr(
        "app.services.chat_completion._create_provider",
        lambda model, _configuration, *, gemini_generator: ScriptedProvider(model.provider_id, behavior, calls),
    )
    # Phase 8.1: provider-side invalid/auth failures fall through; another
    # configured provider may accept the same request.
    result = generate_chat_reply(
        "question", model_selection_id=None, history=[], document_context=[],
        configuration=config, timeout_seconds=60,
    )
    assert result == "Groq answer"
    assert [item[0] for item in calls] == ["google_gemini", "groq"]


def test_temporary_timeout_falls_back_but_existing_openai_selection_does_not(monkeypatch):
    config = _fallback_settings()
    calls = []
    behavior = {
        "google_gemini": ChatProviderTimeoutError(),
        "groq": "Groq answer",
        "openai_compatible": ChatProviderTimeoutError(),
    }
    monkeypatch.setattr(
        "app.services.chat_completion._create_provider",
        lambda model, _configuration, *, gemini_generator: ScriptedProvider(model.provider_id, behavior, calls),
    )
    result = generate_chat_reply(
        "question", model_selection_id=None, history=[], document_context=[],
        configuration=config, timeout_seconds=60,
    )
    assert result == "Groq answer"
    assert [item[0] for item in calls] == ["google_gemini", "groq"]

    openai_config = replace(config, openai_api_key="openai-test", openai_model="openai-paid")
    calls.clear()
    with pytest.raises(ChatProviderTimeoutError):
        generate_chat_reply(
            "question", model_selection_id="openai_compatible:openai-paid", history=[], document_context=[],
            configuration=openai_config, timeout_seconds=10,
        )
    assert [item[0] for item in calls] == ["openai_compatible"]


def test_fallback_attempt_timeouts_share_one_total_budget(monkeypatch):
    config = _fallback_settings()
    calls = []
    behavior = {
        "google_gemini": ChatProviderTimeoutError(),
        "groq": ChatProviderTimeoutError(),
        "openrouter": ChatProviderTimeoutError(),
    }
    monkeypatch.setattr(
        "app.services.chat_completion._create_provider",
        lambda model, _configuration, *, gemini_generator: ScriptedProvider(model.provider_id, behavior, calls),
    )
    with pytest.raises(ChatProviderTimeoutError):
        generate_chat_reply(
            "question", model_selection_id=None, history=[], document_context=[],
            configuration=config, timeout_seconds=12,
        )
    allocated = [item[2]["timeout_seconds"] for item in calls]
    assert len(allocated) == 3
    assert sum(allocated) <= 12


def test_attempt_budget_allocation_favours_selected_provider():
    # Live 2026-12-24: even split starved selected Gemini (~20s of 60s).
    assert allocate_attempt_budgets(60, 1) == [60]
    assert allocate_attempt_budgets(60, 2) == [42, 18]
    assert allocate_attempt_budgets(60, 3) == [36, 12, 12]
    assert allocate_attempt_budgets(90, 2) == [63, 27]
    assert allocate_attempt_budgets(12, 3) == [6, 3, 3]
    for total in (5, 12, 30, 60, 90):
        for count in (1, 2, 3, 4):
            slices = allocate_attempt_budgets(total, count)
            assert len(slices) == count
            assert sum(slices) <= total
            assert slices[0] >= max(slices[1:], default=0)


def test_selected_provider_gets_majority_slice_before_fallback(monkeypatch):
    config = _fallback_settings()
    calls = []
    behavior = {
        "google_gemini": ChatProviderTimeoutError(),
        "groq": "fallback answer",
        "openrouter": "unused",
    }
    monkeypatch.setattr(
        "app.services.chat_completion._create_provider",
        lambda model, _configuration, *, gemini_generator: ScriptedProvider(model.provider_id, behavior, calls),
    )
    answer = generate_chat_reply(
        "question", model_selection_id=None, history=[], document_context=[],
        configuration=config, timeout_seconds=60,
    )
    assert answer == "fallback answer"
    allocated = [item[2]["timeout_seconds"] for item in calls]
    assert allocated[0] == 36  # selected majority, not the old even 20s
    assert allocated[1] >= 12  # minimum viable fallback slice


def test_openrouter_retry_waits_retry_after_and_reuses_only_selected_provider(monkeypatch):
    config = _fallback_settings()
    calls = []
    responses = iter([
        ChatProviderError("rate_limited", 429, "Safe", retry_after_seconds=2),
        "Recovered writer response",
    ])
    delays = []

    class SequencedProvider:
        def generate_reply(self, message, **kwargs):
            calls.append((message, kwargs))
            outcome = next(responses)
            if isinstance(outcome, Exception):
                raise outcome
            return outcome

    monkeypatch.setattr(
        "app.services.chat_completion._create_provider",
        lambda *_args, **_kwargs: SequencedProvider(),
    )
    monkeypatch.setattr("app.services.chat_completion.time.sleep", delays.append)
    answer = generate_chat_reply(
        "write final answer", model_selection_id="openrouter:org/model:free",
        history=[], document_context=[], configuration=config, timeout_seconds=15,
    )
    assert answer == "Recovered writer response"
    assert len(calls) == 2
    assert calls[0][1]["model_id"] == "org/model:free"  # selected model first
    assert all(1 <= call[1]["timeout_seconds"] <= 15 for call in calls)


def test_openrouter_429_is_not_retried_when_retry_after_exceeds_remaining_budget(monkeypatch):
    config = _fallback_settings()
    calls = []
    delays = []
    error = ChatProviderError("rate_limited", 429, "Safe", retry_after_seconds=5)

    class LimitedProvider:
        def generate_reply(self, _message, **_kwargs):
            calls.append("openrouter")
            raise error

    monkeypatch.setattr(
        "app.services.chat_completion._create_provider",
        lambda *_args, **_kwargs: LimitedProvider(),
    )
    monkeypatch.setattr("app.services.chat_completion.time.sleep", delays.append)
    with pytest.raises(ChatProviderError) as raised:
        generate_chat_reply(
            "write final answer", model_selection_id="openrouter:org/model:free",
            history=[], document_context=[], configuration=config, timeout_seconds=4,
        )
    # All providers tried: friendly message, category/status preserved.
    assert raised.value.category == error.category
    assert "every configured provider was tried" in raised.value.safe_message
    # No in-provider retry (budget), but other configured providers are tried.
    assert calls[0] == "openrouter" and len(calls) >= 2
    assert delays == []


def test_openrouter_rate_limit_retry_is_single_and_does_not_repeat_fallback_chain(monkeypatch):
    config = _fallback_settings()
    calls = []
    responses = {
        "google_gemini": ChatProviderError("rate_limited", 429, "Safe Gemini failure"),
        "groq": ChatProviderError("provider_unavailable", 503, "Safe Groq failure"),
        "openrouter": [
            ChatProviderError("rate_limited", 429, "Safe OpenRouter failure", retry_after_seconds=1),
            ChatProviderError("rate_limited", 429, "Still limited", retry_after_seconds=1),
        ],
    }

    class SequenceProvider:
        def __init__(self, provider_id):
            self.provider_id = provider_id

        def generate_reply(self, *_args, **_kwargs):
            calls.append(self.provider_id)
            outcome = responses[self.provider_id]
            if isinstance(outcome, list):
                outcome = outcome.pop(0)
            if isinstance(outcome, Exception):
                raise outcome
            return outcome

    monkeypatch.setattr(
        "app.services.chat_completion._create_provider",
        lambda model, *_args, **_kwargs: SequenceProvider(model.provider_id),
    )
    monkeypatch.setattr("app.services.chat_completion.time.sleep", lambda _delay: None)
    with pytest.raises(ChatProviderError) as raised:
        generate_chat_reply(
            "question", model_selection_id=None, history=[], document_context=[],
            configuration=config, timeout_seconds=60,
        )
    assert raised.value.category == "rate_limited"
    assert calls == ["google_gemini", "groq", "openrouter", "openrouter"]


def test_selected_groq_falls_back_only_to_configured_free_openrouter(monkeypatch):
    config = _fallback_settings()
    calls = []
    behavior = {"groq": ChatProviderError("rate_limited", 429, "safe", http_status=503), "openrouter": "Free fallback"}
    monkeypatch.setattr(
        "app.services.chat_completion._create_provider",
        lambda model, _configuration, *, gemini_generator: ScriptedProvider(model.provider_id, behavior, calls),
    )
    assert generate_chat_reply(
        "question", model_selection_id="groq:openai/gpt-oss-20b", history=[], document_context=[],
        configuration=config, timeout_seconds=30,
    ) == "Free fallback"
    assert [item[0] for item in calls] == ["groq", "openrouter"]


def test_groq_fallback_is_not_enabled_by_model_configuration_alone():
    config = replace(
        settings,
        gemini_api_key="gemini-test", gemini_model="gemini-test",
        groq_api_key="groq-test", groq_model="openai/gpt-oss-20b",
        groq_free_tier_confirmed=True,
        groq_fallback_enabled=False,
        openrouter_api_key="openrouter-test", openrouter_model="org/model:free",
    )
    gemini = resolve_chat_model(None, config)
    assert [model.provider_id for model in fallback_models(gemini, config)] == ["google_gemini", "openrouter"]
    assert resolve_chat_model("groq:openai/gpt-oss-20b", config).provider_id == "groq"


def test_chat_route_fallback_preserves_context_and_counts_one_guest_response(monkeypatch, route_user):
    from app.services import chat_completion

    config = _fallback_settings()
    monkeypatch.setattr(chat_route, "settings", config)
    source = TavilySearchResult(ChatSource(title="Verified source", url="https://example.test/source"), "Retrieved evidence")
    monkeypatch.setattr(chat_route, "search_tavily", Mock(return_value=[source]))
    calls = []
    behavior = {"google_gemini": ChatProviderError("rate_limited", 429, "safe", http_status=503), "groq": "Recovered with context"}
    monkeypatch.setattr(
        chat_completion, "_create_provider",
        lambda model, _configuration, *, gemini_generator: ScriptedProvider(model.provider_id, behavior, calls),
    )

    response = post_chat({
        "message": "Use the source and attached report",
        "history": [{"role": "user", "content": "Earlier question"}],
        "document_context": [{
            "document_id": "00000000-0000-0000-0000-000000000001",
            "filename": "report.pdf", "extracted_text": "Private PDF evidence",
        }],
        "web_search": True,
    })

    assert response.status_code == 200
    assert response.json()["response"] == "Recovered with context"
    assert response.json()["guest_messages_remaining"] == 9
    assert len(calls) == 2
    assert calls[-1][2]["history"][0].content == "Earlier question"
    assert calls[-1][2]["document_context"][0].extracted_text == "Private PDF evidence"
    assert calls[-1][2]["web_context"] == [source]


def test_openrouter_selection_falls_back_to_gemini(monkeypatch):
    """Phase 8 pulled forward: fallback works in both directions."""
    config = _fallback_settings()
    calls = []
    behavior = {
        "openrouter": ChatProviderError("provider_unavailable", 503, "safe outage", http_status=503),
        "google_gemini": "Gemini recovered answer",
        "groq": "must not be needed",
    }
    monkeypatch.setattr(
        "app.services.chat_completion._create_provider",
        lambda model, _configuration, *, gemini_generator: ScriptedProvider(model.provider_id, behavior, calls),
    )
    selected = next(m for m in build_chat_model_registry(config).models
                    if m.provider_id == "openrouter")
    assert [m.provider_id for m in fallback_models(selected, config)][0] == "openrouter"
    answer = generate_chat_reply(
        "add my task", model_selection_id=selected.selection_id,
        history=[], document_context=[], configuration=config, timeout_seconds=60,
    )
    assert answer == "Gemini recovered answer"
    assert calls[0][0] == "openrouter"  # user-selected model stays first choice


def test_gemini_selection_falls_back_to_openrouter_on_timeout(monkeypatch):
    config = replace(_fallback_settings(), groq_fallback_enabled=False)
    calls = []
    behavior = {
        "google_gemini": ChatProviderTimeoutError(),
        "openrouter": "OpenRouter recovered answer",
    }
    monkeypatch.setattr(
        "app.services.chat_completion._create_provider",
        lambda model, _configuration, *, gemini_generator: ScriptedProvider(model.provider_id, behavior, calls),
    )
    answer = generate_chat_reply(
        "add my task", model_selection_id=None,
        history=[], document_context=[], configuration=config, timeout_seconds=60,
    )
    assert answer == "OpenRouter recovered answer"
    assert [item[0] for item in calls] == ["google_gemini", "openrouter"]


def test_invalid_structured_output_falls_back_to_other_provider(monkeypatch):
    config = replace(_fallback_settings(), groq_fallback_enabled=False)
    calls = []
    behavior = {"google_gemini": "not json at all", "openrouter": '{"ok": true}'}
    monkeypatch.setattr(
        "app.services.chat_completion._create_provider",
        lambda model, _configuration, *, gemini_generator: ScriptedProvider(model.provider_id, behavior, calls),
    )

    def validator(output):
        import json as _json
        _json.loads(output)

    answer = generate_chat_reply(
        "plan", model_selection_id=None, history=[], document_context=[],
        configuration=config, timeout_seconds=60, response_validator=validator,
    )
    assert answer == '{"ok": true}'
    assert [item[0] for item in calls] == ["google_gemini", "openrouter"]


def test_timeout_auto_retries_once_server_side(monkeypatch):
    """Live 2026-12-24: every reply timed out first, manual Retry worked.
    Server now retries once with a bounded budget before erroring."""
    config = _fallback_settings()
    calls = []

    class FlakyProvider:
        def __init__(self, provider_id):
            self.provider_id = provider_id

        def generate_reply(self, message, **kwargs):
            calls.append((self.provider_id, kwargs.get("timeout_seconds")))
            # First round: every provider times out. Retry round: answer.
            if len(calls) <= 3:
                raise ChatProviderTimeoutError()
            return "Recovered on auto-retry"

    monkeypatch.setattr(
        "app.services.chat_completion._create_provider",
        lambda model, _configuration, *, gemini_generator: FlakyProvider(model.provider_id),
    )
    result = generate_chat_reply(
        "question", model_selection_id=None, history=[], document_context=[],
        configuration=config, timeout_seconds=60,
    )
    assert result == "Recovered on auto-retry"
    assert len(calls) == 4  # 3 timeouts + 1 retry success
