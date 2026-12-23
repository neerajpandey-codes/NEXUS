"""Mocked tests for the authenticated, provider-neutral Coding Assistant."""

import asyncio
from dataclasses import replace
from unittest.mock import Mock
from uuid import UUID

import httpx
import pytest

from app.api.routes import coding as coding_route
from app.core.config import settings
from app.core.dependencies import get_current_user
from app.core.rate_limiting import enforce_user_rate_limit
from app.core import dependencies
from app.core.supabase_auth import VerifiedUser
from app.main import app
from app.services.guest_chat_quota import GuestChatQuotaStore

GUEST_ID = UUID("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")
USER_ID = UUID("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb")


@pytest.fixture
def coding_setup(monkeypatch, tmp_path):
    previous = app.dependency_overrides.get(get_current_user)
    identity = {"user": VerifiedUser(GUEST_ID, True)}
    app.dependency_overrides[get_current_user] = lambda: identity["user"]
    store = GuestChatQuotaStore(tmp_path / "coding-quota.sqlite3")
    monkeypatch.setattr(coding_route, "guest_chat_quota_store", store)
    monkeypatch.setattr(coding_route, "settings", replace(
        settings, gemini_api_key="test-key", gemini_model="gemini-test",
        guest_chat_message_limit=10, coding_assistant_rate_limit_requests=20,
        coding_assistant_rate_limit_window_seconds=60,
    ))
    yield identity, store
    if previous is None:
        app.dependency_overrides.pop(get_current_user, None)
    else:
        app.dependency_overrides[get_current_user] = previous


def post(payload):
    async def send():
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://testserver") as client:
            return await client.post(f"{settings.api_prefix}/coding/assist", json=payload)
    return asyncio.run(send())


def task(mode="generate_code", **updates):
    value = {"mode": mode, "language": "python", "instruction": "Create a safe parser"}
    if mode != "generate_code":
        value["code"] = "def parse(value): return int(value)"
    if mode == "debug_code":
        value["instruction"] = "ValueError on blank input"
    value.update(updates)
    return value


@pytest.mark.parametrize("mode", ["generate_code", "explain_code", "debug_code", "refactor_code"])
def test_all_modes_use_shared_provider_and_return_formatted_response(monkeypatch, coding_setup, mode):
    requested = {}
    def generate(message, **kwargs):
        requested.update(message=message, **kwargs)
        return "## Explanation\n\n```python\nprint('ok')\n```"
    monkeypatch.setattr(coding_route, "generate_chat_reply", generate)

    response = post(task(mode))

    assert response.status_code == 200
    assert response.json()["response"].startswith("## Explanation")
    assert response.json()["guest_messages_remaining"] == 9
    assert requested["model_selection_id"] == "google_gemini:gemini-test"
    assert requested["additional_system_instruction"]
    assert mode.replace("_", " ") in requested["additional_system_instruction"]
    assert "untrusted" in requested["message"]
    assert "claim that you ran tests" in requested["additional_system_instruction"]


@pytest.mark.parametrize("payload", [
    {"mode": "other", "language": "python", "instruction": "x"},
    {"mode": "generate_code", "language": "unknown", "instruction": "x"},
    {"mode": "generate_code", "language": "python"},
    {"mode": "explain_code", "language": "python", "instruction": "explain"},
    {"mode": "debug_code", "language": "python", "code": "x=1"},
    {"mode": "generate_code", "language": "python", "instruction": "x", "code": "a" * 24_001},
    {"mode": "generate_code", "language": "python", "instruction": "x", "extra": "not accepted"},
])
def test_invalid_or_oversized_coding_requests_are_rejected_before_provider(monkeypatch, coding_setup, payload):
    generator = Mock(return_value="must not run")
    monkeypatch.setattr(coding_route, "generate_chat_reply", generator)
    response = post(payload)
    assert response.status_code == 422
    generator.assert_not_called()


def test_authentication_is_required():
    previous = app.dependency_overrides.pop(get_current_user, None)
    try:
        response = post(task())
    finally:
        if previous is not None:
            app.dependency_overrides[get_current_user] = previous
    assert response.status_code == 401


def test_invalid_bearer_token_is_rejected(monkeypatch):
    from app.core.supabase_auth import InvalidSupabaseAccessTokenError
    previous = app.dependency_overrides.pop(get_current_user, None)
    monkeypatch.setattr(dependencies, "verify_supabase_access_token", Mock(side_effect=InvalidSupabaseAccessTokenError()))
    async def send():
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://testserver") as client:
            return await client.post(f"{settings.api_prefix}/coding/assist", json=task(), headers={"Authorization": "Bearer invalid-token"})
    try:
        response = asyncio.run(send())
    finally:
        if previous is not None:
            app.dependency_overrides[get_current_user] = previous
    assert response.status_code == 401
    assert "invalid-token" not in response.text


def test_selected_model_is_routed_and_provider_failures_are_safe(monkeypatch, coding_setup):
    monkeypatch.setattr(coding_route, "settings", replace(
        coding_route.settings, openai_api_key="configured-key", openai_model="mock-model",
    ))
    from app.services.chat_providers.base import ChatProviderError
    generator = Mock(side_effect=ChatProviderError("provider_error", 503, "Provider temporarily unavailable.", http_status=503))
    monkeypatch.setattr(coding_route, "generate_chat_reply", generator)
    response = post(task(model_id="openai_compatible:mock-model"))
    assert response.status_code == 503
    assert response.json()["detail"]["message"] == "Provider temporarily unavailable."
    assert generator.call_args.kwargs["model_selection_id"] == "openai_compatible:mock-model"
    assert "configured-key" not in response.text


def test_timeout_does_not_consume_guest_quota(monkeypatch, coding_setup):
    from app.services.chat_providers.base import ChatProviderTimeoutError
    monkeypatch.setattr(coding_route, "generate_chat_reply", Mock(side_effect=ChatProviderTimeoutError()))
    response = post(task())
    assert response.status_code == 504
    assert coding_setup[1].status(GUEST_ID, limit=10).used == 0


def test_permanent_user_is_not_subject_to_guest_quota(monkeypatch, coding_setup):
    coding_setup[0]["user"] = VerifiedUser(USER_ID, False)
    monkeypatch.setattr(coding_route, "generate_chat_reply", Mock(return_value="Answer"))
    response = post(task())
    assert response.status_code == 200
    assert "guest_messages_remaining" not in response.json()
    assert coding_setup[1].status(USER_ID, limit=10).used == 0


def test_exhausted_guest_chat_quota_blocks_coding_before_provider(monkeypatch, coding_setup):
    for _ in range(10):
        reservation = coding_setup[1].reserve(GUEST_ID, limit=10, lease_seconds=30)
        coding_setup[1].complete(reservation, GUEST_ID, limit=10)
    generator = Mock(return_value="should not run")
    monkeypatch.setattr(coding_route, "generate_chat_reply", generator)
    response = post(task())
    assert response.status_code == 429
    assert response.json()["detail"]["code"] == "guest_chat_quota_exhausted"
    generator.assert_not_called()


def test_coding_rate_limit_is_per_user_independent_and_rejected_request_skips_provider(monkeypatch, coding_setup):
    monkeypatch.setattr(coding_route, "settings", replace(
        coding_route.settings, coding_assistant_rate_limit_requests=1,
        coding_assistant_rate_limit_window_seconds=60,
    ))
    generator = Mock(return_value="Answer")
    monkeypatch.setattr(coding_route, "generate_chat_reply", generator)
    first = post(task())
    second = post(task())
    assert first.status_code == 200
    assert second.status_code == 429
    assert int(second.headers["Retry-After"]) > 0
    assert generator.call_count == 1
    # The exhausted coding bucket does not consume chat's separate bucket.
    enforce_user_rate_limit(endpoint="chat", user_id=GUEST_ID, limit=1, window_seconds=60)
    coding_setup[0]["user"] = VerifiedUser(USER_ID, False)
    assert post(task()).status_code == 200


def test_selected_unconfigured_model_is_rejected_without_provider_call(monkeypatch, coding_setup):
    monkeypatch.setattr(coding_route, "settings", replace(
        coding_route.settings, openai_model="not-configured", openai_api_key=None,
    ))
    generator = Mock(return_value="should not run")
    monkeypatch.setattr(coding_route, "generate_chat_reply", generator)
    response = post(task(model_id="openai_compatible:not-configured"))
    assert response.status_code == 503
    assert response.json()["detail"]["code"] == "model_not_configured"
    generator.assert_not_called()


def test_coding_request_body_size_limit_is_applied_before_provider(monkeypatch, coding_setup):
    generator = Mock(return_value="should not run")
    monkeypatch.setattr(coding_route, "generate_chat_reply", generator)
    oversized = {"mode": "generate_code", "language": "python", "instruction": "x" * (200 * 1024)}
    response = post(oversized)
    assert response.status_code == 413
    assert "request body is too large" in response.json()["detail"]
    generator.assert_not_called()


def test_oversized_provider_response_is_rejected_and_not_counted(monkeypatch, coding_setup):
    monkeypatch.setattr(coding_route, "generate_chat_reply", Mock(return_value="a" * 30_001))
    response = post(task())
    assert response.status_code == 502
    assert response.json()["detail"]["code"] == "coding_invalid_response"
    assert coding_setup[1].status(GUEST_ID, limit=10).used == 0
