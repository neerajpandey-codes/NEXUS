"""Mocked tests for chat validation and Gemini error handling."""

import asyncio
from dataclasses import replace
from types import SimpleNamespace
from unittest.mock import MagicMock, Mock

import httpx
import pytest
from google.genai import errors as genai_errors
from pydantic import ValidationError
from uuid import UUID

from app.api.routes import chat as chat_route
from app.core.config import settings
from app.core.dependencies import get_current_user
from app.main import app
from app.schemas.chat import ChatHistoryTurn, ChatRequest
from app.core.supabase_auth import VerifiedUser
from app.services import gemini_chat
from app.services.guest_chat_quota import GuestChatQuotaStore
from app.services.owner_profile import OwnerProfileStore
from app.services.task_assistant import TASK_PROPOSAL_INSTRUCTION


@pytest.fixture(autouse=True)
def authenticated_chat_requests(monkeypatch: pytest.MonkeyPatch, tmp_path):
    # Never let route tests create or modify quota data under backend/data.
    monkeypatch.setattr(
        chat_route,
        "guest_chat_quota_store",
        GuestChatQuotaStore(tmp_path / "chat-test.sqlite3"),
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


def post_chat(payload: object) -> httpx.Response:
    async def send_request() -> httpx.Response:
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
            return await client.post(f"{settings.api_prefix}/chat", json=payload)

    return asyncio.run(send_request())


def get_configured_model(*, authenticated: bool = True) -> httpx.Response:
    async def send_request() -> httpx.Response:
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
            if authenticated:
                return await client.get(f"{settings.api_prefix}/models/current")
            return await client.get(f"{settings.api_prefix}/models/current")

    return asyncio.run(send_request())


def get_provider_status() -> httpx.Response:
    async def send_request() -> httpx.Response:
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
            return await client.get(f"{settings.api_prefix}/models/status")

    return asyncio.run(send_request())


def test_current_model_endpoint_returns_only_server_configured_chat_model(monkeypatch: pytest.MonkeyPatch) -> None:
    configured = replace(settings, gemini_model="configured-test-model", gemini_api_key="secret-must-not-appear")
    monkeypatch.setattr(chat_route, "settings", configured)

    response = get_configured_model()

    assert response.status_code == 200
    assert response.json() == {
        "provider": "Google Gemini",
        "model_id": "configured-test-model",
        "configuration_status": "configured",
    }
    assert "secret-must-not-appear" not in response.text


def test_current_model_endpoint_reports_configured_openrouter_fallback(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(
        chat_route,
        "settings",
        replace(
            settings, gemini_api_key=None, gemini_model="gemini-test-model",
            groq_api_key=None, groq_model="", openrouter_api_key="server-only-test-key",
            openrouter_model="openrouter/free", groq_fallback_enabled=False,
        ),
    )

    response = get_configured_model()

    assert response.status_code == 200
    assert response.json() == {
        "provider": "OpenRouter (free models only)",
        "model_id": "openrouter/free",
        "configuration_status": "configured",
    }
    assert "server-only-test-key" not in response.text


def test_current_model_endpoint_requires_verified_authentication(monkeypatch: pytest.MonkeyPatch) -> None:
    configured = replace(settings, gemini_model="configured-test-model")
    monkeypatch.setattr(chat_route, "settings", configured)
    previous = app.dependency_overrides.get(get_current_user)
    app.dependency_overrides.pop(get_current_user, None)
    try:
        response = get_configured_model(authenticated=False)
    finally:
        if previous is not None:
            app.dependency_overrides[get_current_user] = previous

    assert response.status_code == 401
    assert "configured-test-model" not in response.text


def test_current_model_endpoint_does_not_report_missing_chat_configuration_as_ready(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(
        chat_route,
        "settings",
        replace(
            settings, gemini_api_key=None, gemini_model="", groq_api_key=None,
            groq_model="", openrouter_api_key=None, openrouter_model="",
        ),
    )

    response = get_configured_model()

    assert response.status_code == 200
    assert response.json() == {
        "provider": "Google Gemini",
        "model_id": None,
        "configuration_status": "not_configured",
    }


def test_provider_status_reports_configuration_without_claiming_live_health(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(
        chat_route,
        "settings",
        replace(
            settings,
            gemini_api_key="server-only-test-key",
            gemini_model="chat-test-model",
            image_provider="ovhcloud",
        ),
    )

    response = get_provider_status()

    assert response.status_code == 200
    result = response.json()
    assert result["chat"] == {
        "provider_id": "google_gemini",
        "model_id": "chat-test-model",
        "configuration_status": "configured",
        "availability_status": "not_verified",
        "last_status": None,
        "last_category": None,
        "last_checked_at": None,
    }
    assert result["image"] == {
        "provider_id": "ovhcloud",
        "model_id": "stable-diffusion-xl-base-v10",
        "configuration_status": "configured",
        "availability_status": "not_verified",
        "last_status": None,
        "last_category": None,
        "last_checked_at": None,
    }
    assert "server-only-test-key" not in response.text


def test_provider_status_marks_incomplete_chat_configuration_unavailable(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(
        chat_route,
        "settings",
        replace(
            settings, gemini_api_key=None, gemini_model="chat-test-model",
            groq_api_key=None, groq_model="", openrouter_api_key=None, openrouter_model="",
        ),
    )

    response = get_provider_status()

    assert response.status_code == 200
    assert response.json()["chat"]["configuration_status"] == "not_configured"
    assert response.json()["chat"]["availability_status"] == "not_verified"


def test_provider_status_requires_verified_authentication() -> None:
    previous = app.dependency_overrides.get(get_current_user)
    app.dependency_overrides.pop(get_current_user, None)
    try:
        response = get_provider_status()
    finally:
        if previous is not None:
            app.dependency_overrides[get_current_user] = previous

    assert response.status_code == 401


def test_chat_returns_mocked_provider_response(monkeypatch: pytest.MonkeyPatch) -> None:
    configured = replace(settings, gemini_api_key="test-key", gemini_model="test-model")
    generate = Mock(return_value="A mocked answer.")
    monkeypatch.setattr(chat_route, "settings", configured)
    monkeypatch.setattr(chat_route, "generate_chat_reply", generate)

    response = post_chat({"message": "Hello", "history": []})

    assert response.status_code == 200
    assert response.json() == {
        "response": "A mocked answer.",
        "sources": [],
        "guest_messages_remaining": 9,
    }
    assert generate.call_args.args == ("Hello",)
    assert generate.call_args.kwargs["model_selection_id"] == "google_gemini:test-model"
    assert generate.call_args.kwargs["history"] == []
    assert generate.call_args.kwargs["document_context"] == []
    assert generate.call_args.kwargs["configuration"] is configured
    assert generate.call_args.kwargs["timeout_seconds"] == configured.gemini_timeout_seconds


@pytest.mark.parametrize(
    ("request_user", "expected_owner_context"),
    [
        (VerifiedUser(user_id=UUID("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"), is_anonymous=False), True),
        (VerifiedUser(user_id=UUID("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"), is_anonymous=False), False),
        (VerifiedUser(user_id=UUID("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"), is_anonymous=True), False),
    ],
    ids=["configured-owner", "other-account", "owner-uuid-guest"],
)
def test_owner_context_is_injected_only_for_verified_permanent_owner(
    monkeypatch: pytest.MonkeyPatch, tmp_path, request_user: VerifiedUser, expected_owner_context: bool,
) -> None:
    owner_id = UUID("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")
    configured = replace(
        settings, gemini_api_key="test-key", gemini_model="test-model",
        nexus_owner_user_id=str(owner_id),
    )
    monkeypatch.setattr(chat_route, "settings", configured)
    monkeypatch.setattr(chat_route, "owner_profile_store", OwnerProfileStore(tmp_path / "owner.sqlite3"))
    app.dependency_overrides[get_current_user] = lambda: request_user
    generate = Mock(return_value="A safe mocked answer.")
    monkeypatch.setattr(chat_route, "generate_chat_reply", generate)

    response = post_chat({"message": "Who created NEXUS?", "history": []})

    assert response.status_code == 200
    supplied_context = generate.call_args.kwargs.get("additional_system_instruction")
    if expected_owner_context:
        assert "Neeraj Pandey" in supplied_context
        assert "BTech CSE (AI/ML)" in supplied_context
        assert "verified_owner_profile_json" in supplied_context
    else:
        assert supplied_context is None


def test_chat_rejects_blank_message_before_provider_call(monkeypatch: pytest.MonkeyPatch) -> None:
    generate = Mock()
    monkeypatch.setattr(chat_route, "settings", replace(settings, gemini_api_key="test-key"))
    monkeypatch.setattr(chat_route, "generate_chat_reply", generate)

    response = post_chat({"message": "   "})

    assert response.status_code == 422
    generate.assert_not_called()


def test_chat_request_accepts_registry_selection_and_rejects_client_provider_controls() -> None:
    request = ChatRequest.model_validate({"message": "Hello", "model_id": "google_gemini:configured-model"})
    assert request.model_id == "google_gemini:configured-model"
    for field in ("provider_id", "api_key", "model"):
        with pytest.raises(ValidationError):
            ChatRequest.model_validate({"message": "Hello", field: "client-controlled"})


def test_chat_reports_missing_server_key(monkeypatch: pytest.MonkeyPatch) -> None:
    generate = Mock()
    monkeypatch.setattr(chat_route, "settings", replace(
        settings, gemini_api_key=None, groq_api_key=None, groq_model="",
        openrouter_api_key=None, openrouter_model="",
    ))
    monkeypatch.setattr(chat_route, "generate_chat_reply", generate)

    response = post_chat({"message": "Hello"})

    assert response.status_code == 503
    assert response.json()["detail"] == {
        "code": "model_not_configured",
        "message": "The selected chat model is not configured on the server.",
    }
    generate.assert_not_called()


def test_chat_returns_safe_provider_error(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(chat_route, "settings", replace(settings, gemini_api_key="test-key"))
    monkeypatch.setattr(
        chat_route,
        "generate_chat_reply",
        Mock(side_effect=gemini_chat.GeminiProviderError(
            "provider_overloaded", 503, "Temporary high demand."
        )),
    )

    response = post_chat({"message": "Hello"})

    assert response.status_code == 503
    assert response.json()["detail"] == {
        "code": "gemini_provider_error",
        "category": "provider_overloaded",
        "provider_status": 503,
        "retryable": True,
        "message": "Gemini is temporarily busy. Please try again shortly.",
    }


def test_chat_returns_friendly_provider_timeout(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(chat_route, "settings", replace(settings, gemini_api_key="test-key"))
    monkeypatch.setattr(
        chat_route,
        "generate_chat_reply",
        Mock(side_effect=gemini_chat.GeminiProviderError(
            "provider_timeout", 504, "Raw provider message"
        )),
    )

    response = post_chat({"message": "Hello"})

    assert response.status_code == 504
    assert response.json()["detail"]["category"] == "provider_timeout"
    assert response.json()["detail"]["message"] == (
        "Gemini is taking too long to respond. Please try again shortly."
    )


def test_adapter_classifies_provider_error_and_redacts_key(monkeypatch: pytest.MonkeyPatch) -> None:
    client = MagicMock()
    client.__enter__.return_value = client
    provider_error = RuntimeError("provider failed")
    provider_error.code = 503  # type: ignore[attr-defined]
    provider_error.message = "High demand; api_key=secret-test-value"  # type: ignore[attr-defined]
    client.models.generate_content.side_effect = provider_error
    monkeypatch.setattr(gemini_chat.genai, "Client", Mock(return_value=client))

    with pytest.raises(gemini_chat.GeminiProviderError) as raised:
        gemini_chat.generate_gemini_reply(
            "Hello", api_key="secret-test-value", model="test-model", timeout_seconds=10
        )

    assert raised.value.category == "provider_overloaded"
    assert raised.value.provider_status == 503
    assert "Gemini rejected" in raised.value.diagnostic_message
    assert "secret-test-value" not in raised.value.diagnostic_message


def test_chat_returns_timeout_error(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(chat_route, "settings", replace(settings, gemini_api_key="test-key"))
    monkeypatch.setattr(
        chat_route,
        "generate_chat_reply",
        Mock(side_effect=gemini_chat.GeminiTimeoutError()),
    )

    response = post_chat({"message": "Hello"})

    assert response.status_code == 504
    detail = response.json()["detail"]
    assert detail["category"] == "timeout" and detail["retryable"] is True
    assert "too long" in detail["message"]


def test_sdk_adapter_uses_configured_model_and_timeout(monkeypatch: pytest.MonkeyPatch) -> None:
    client = MagicMock()
    client.__enter__.return_value = client
    client.models.generate_content.return_value = SimpleNamespace(text="Gemini answer")
    client_factory = Mock(return_value=client)
    monkeypatch.setattr(gemini_chat.genai, "Client", client_factory)

    reply = gemini_chat.generate_gemini_reply(
        "Hello",
        api_key="test-key",
        model="test-model",
        timeout_seconds=12,
    )

    assert reply == "Gemini answer"
    client_factory.assert_called_once()
    assert client_factory.call_args.kwargs["api_key"] == "test-key"
    assert client_factory.call_args.kwargs["http_options"].timeout == 12000
    assert client_factory.call_args.kwargs["http_options"].retry_options.attempts == 1
    call = client.models.generate_content.call_args.kwargs
    assert call["model"] == "test-model"
    assert set(call["config"].model_dump(exclude_none=True)) == {"system_instruction"}
    assert call["contents"] == [gemini_chat.types.Content(
        role="user", parts=[gemini_chat.types.Part(text="Hello")]
    )]
    assert gemini_chat.ASSISTANT_IDENTITY_SYSTEM_INSTRUCTION in (
        call["config"].system_instruction
    )


def test_gemini_task_proposal_uses_selected_model_and_prompt_only_json_instruction(monkeypatch):
    client = MagicMock()
    client.__enter__.return_value = client
    client.models.generate_content.return_value = SimpleNamespace(text='{"action":"proposal"}')
    monkeypatch.setattr(gemini_chat.genai, "Client", Mock(return_value=client))

    reply = gemini_chat.generate_gemini_reply(
        "Create a task to practise DSA tomorrow at 6 PM.",
        api_key="test-key",
        model="selected-gemini-model",
        timeout_seconds=12,
        additional_system_instruction=TASK_PROPOSAL_INSTRUCTION,
    )

    assert reply == '{"action":"proposal"}'
    call = client.models.generate_content.call_args.kwargs
    assert call["model"] == "selected-gemini-model"
    config = call["config"].model_dump(exclude_none=True)
    assert set(config) == {"system_instruction"}
    assert "Return exactly one JSON object" in config["system_instruction"]
    assert "response_mime_type" not in config
    assert "response_schema" not in config


def test_gemini_sdk_client_error_exposes_only_allowlisted_structured_400_diagnostic(caplog):
    sdk_error = genai_errors.ClientError(400, {
        "error": {
            "code": 400,
            "status": "INVALID_ARGUMENT",
            "message": "private prompt content and key=secret-marker",
            "details": [{
                "@type": "type.googleapis.com/google.rpc.BadRequest",
                "fieldViolations": [{"field": "contents", "description": "private request detail"}],
            }],
        },
    })
    mapped = gemini_chat._safe_provider_error(sdk_error, "secret-marker")

    assert mapped.category == "invalid_request"
    assert mapped.provider_status == 400
    assert mapped.diagnostic_reason_code == "invalid_argument"
    assert "request configuration and model compatibility" in mapped.safe_message
    assert "private prompt" not in mapped.safe_message
    assert "secret-marker" not in mapped.diagnostic_message
    assert "private request detail" not in caplog.text
    assert "reason_code=invalid_argument" in caplog.text
    assert "upstream_status=400" in caplog.text
    assert "invalid_fields=contents" in caplog.text
    assert "private prompt" not in caplog.text


def test_gemini_400_without_structured_status_uses_generic_safe_reason(caplog):
    sdk_error = genai_errors.ClientError(400, {
        "error": {"code": 400, "message": "secret prompt excerpt"},
    })
    mapped = gemini_chat._safe_provider_error(sdk_error, "not-a-real-key")
    assert mapped.category == "invalid_request"
    assert mapped.diagnostic_reason_code == "provider_error"
    assert "secret prompt excerpt" not in mapped.diagnostic_message
    assert "reason_code=provider_error" in caplog.text


@pytest.mark.parametrize(
    ("message", "mocked_reply"),
    [
        ("Hi!", "Hi! I’m NEXUS, an AI assistant. How can I help?"),
        ("Who are you?", "I’m NEXUS, an AI assistant."),
    ],
)
def test_normal_chat_includes_nexus_identity_instruction(
    monkeypatch: pytest.MonkeyPatch, message: str, mocked_reply: str,
) -> None:
    client = MagicMock()
    client.__enter__.return_value = client
    client.models.generate_content.return_value = SimpleNamespace(text=mocked_reply)
    monkeypatch.setattr(gemini_chat.genai, "Client", Mock(return_value=client))

    reply = gemini_chat.generate_gemini_reply(
        message, api_key="test-key", model="test-model", timeout_seconds=10,
    )

    assert reply == mocked_reply
    assert not any(
        provider in reply.casefold() for provider in ("gemini", "google ai", "google")
    )
    config = client.models.generate_content.call_args.kwargs["config"]
    assert "Always identify yourself as NEXUS" in config.system_instruction
    assert "never introduce yourself as Gemini, Google AI, Google" in config.system_instruction
    assert "Do not claim access to files or features" in config.system_instruction


def test_sdk_adapter_preserves_history_order_and_maps_roles(monkeypatch: pytest.MonkeyPatch) -> None:
    client = MagicMock()
    client.__enter__.return_value = client
    client.models.generate_content.return_value = SimpleNamespace(text="Follow-up answer")
    monkeypatch.setattr(gemini_chat.genai, "Client", Mock(return_value=client))
    history = [
        ChatHistoryTurn(role="user", content="First user turn"),
        ChatHistoryTurn(role="assistant", content="First assistant answer"),
        ChatHistoryTurn(role="user", content="Second user turn"),
    ]

    gemini_chat.generate_gemini_reply(
        "Current user turn", history=history, api_key="test-key", model="test-model",
        timeout_seconds=10,
    )

    submitted = client.models.generate_content.call_args.kwargs["contents"]
    assert [(turn.role, turn.parts[0].text) for turn in submitted] == [
        ("user", "First user turn"),
        ("model", "First assistant answer"),
        ("user", "Second user turn"),
        ("user", "Current user turn"),
    ]


def test_chat_request_accepts_empty_history() -> None:
    request = ChatRequest(message="Hello", history=[])

    assert request.history == []


def test_chat_request_rejects_invalid_history_role() -> None:
    with pytest.raises(ValidationError):
        ChatRequest.model_validate({
            "message": "Hello",
            "history": [{"role": "system", "content": "You are a system"}],
        })


@pytest.mark.parametrize(
    "payload",
    [
        {"message": "x" * 8001},
        {"message": "Hello", "history": [{"role": "user", "content": "x" * 8001}]},
        {"message": "Hello", "history": [{"role": "assistant", "content": "   "}]},
        {"message": "Hello", "history": [{"role": "user", "content": "turn"}] * 21},
    ],
)
def test_chat_request_enforces_message_and_history_limits(payload: dict[str, object]) -> None:
    with pytest.raises(ValidationError):
        ChatRequest.model_validate(payload)


@pytest.mark.parametrize(
    ("provider_status", "expected_category"),
    [(503, "provider_overloaded"), (504, "provider_timeout")],
)
def test_sdk_adapter_retries_transient_gateway_errors_with_exponential_backoff(
    monkeypatch: pytest.MonkeyPatch,
    provider_status: int,
    expected_category: str,
) -> None:
    client = MagicMock()
    client.__enter__.return_value = client
    overload = RuntimeError("temporary overload")
    overload.code = provider_status  # type: ignore[attr-defined]
    overload.message = "The provider temporarily failed."  # type: ignore[attr-defined]
    client.models.generate_content.side_effect = [
        overload,
        overload,
        SimpleNamespace(text="Recovered answer"),
    ]
    monkeypatch.setattr(gemini_chat.genai, "Client", Mock(return_value=client))
    sleep = Mock()
    monkeypatch.setattr(gemini_chat.time, "sleep", sleep)
    assert gemini_chat._safe_provider_error(overload, "test-key").category == expected_category

    reply = gemini_chat.generate_gemini_reply(
        "Hello", api_key="test-key", model="test-model", timeout_seconds=10,
        retry_attempts=3, retry_base_delay_seconds=0.5,
    )

    assert reply == "Recovered answer"
    assert client.models.generate_content.call_count == 3
    assert [call.args[0] for call in sleep.call_args_list] == [0.5, 1.0]
    # The error was transient and converted into a successful response.
    assert expected_category in ("provider_overloaded", "provider_timeout")


def test_gemini_transport_errors_are_safe_and_retryable_for_provider_fallback() -> None:
    failure = httpx.ConnectError("private host and request details")
    safe = gemini_chat._safe_provider_error(failure, "test-secret")
    assert safe.category == "network_error"
    assert safe.provider_status is None
    assert "private host" not in safe.safe_message
    assert "test-secret" not in safe.safe_message


def test_sdk_adapter_stops_after_limited_gateway_retries(monkeypatch: pytest.MonkeyPatch) -> None:
    client = MagicMock()
    client.__enter__.return_value = client
    overload = RuntimeError("temporary overload")
    overload.code = 504  # type: ignore[attr-defined]
    overload.message = "Try again later."  # type: ignore[attr-defined]
    client.models.generate_content.side_effect = overload
    monkeypatch.setattr(gemini_chat.genai, "Client", Mock(return_value=client))
    monkeypatch.setattr(gemini_chat.time, "sleep", Mock())

    with pytest.raises(gemini_chat.GeminiProviderError) as raised:
        gemini_chat.generate_gemini_reply(
            "Hello", api_key="test-key", model="test-model", timeout_seconds=10,
            retry_attempts=8, retry_base_delay_seconds=0,
        )

    assert raised.value.provider_status == 504
    assert client.models.generate_content.call_count == 3


def test_sdk_adapter_keeps_retries_within_overall_deadline(monkeypatch: pytest.MonkeyPatch) -> None:
    client = MagicMock()
    client.__enter__.return_value = client
    overload = RuntimeError("temporary gateway failure")
    overload.code = 504  # type: ignore[attr-defined]
    overload.message = "Gateway timeout."  # type: ignore[attr-defined]
    client.models.generate_content.side_effect = overload
    monkeypatch.setattr(gemini_chat.genai, "Client", Mock(return_value=client))
    clock = [100.0]

    def advance(seconds: float) -> None:
        clock[0] += seconds

    monkeypatch.setattr(gemini_chat.time, "monotonic", lambda: clock[0])
    monkeypatch.setattr(gemini_chat.time, "sleep", advance)

    with pytest.raises(gemini_chat.GeminiTimeoutError):
        gemini_chat.generate_gemini_reply(
            "Hello", api_key="test-key", model="test-model", timeout_seconds=2,
            retry_attempts=3, retry_base_delay_seconds=1,
        )

    assert client.models.generate_content.call_count == 2
    assert clock[0] == 101.0
