"""Durable guest-chat quota and chat-route integration tests."""

import asyncio
from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
from pathlib import Path
from threading import Barrier
from unittest.mock import Mock
from uuid import UUID

import httpx
import pytest

from app.api.routes import chat as chat_route
from app.core.config import settings
from app.core.dependencies import get_current_user
from app.core.rate_limiting import user_rate_limiter
from app.core.supabase_auth import VerifiedUser
from app.main import app
from app.services.guest_chat_quota import (
    GuestChatQuotaBusy,
    GuestChatQuotaExhausted,
    GuestChatQuotaStore,
)
from app.services.chat_providers.base import ChatProviderTimeoutError

GUEST_ID = UUID("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")
PERMANENT_ID = UUID("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb")


@pytest.fixture
def quota_store(tmp_path: Path) -> GuestChatQuotaStore:
    store = GuestChatQuotaStore(tmp_path / "image_history.sqlite3")
    store.initialize()
    return store


@pytest.fixture
def route_setup(monkeypatch: pytest.MonkeyPatch, tmp_path: Path):
    store = GuestChatQuotaStore(tmp_path / "route-test.sqlite3")
    monkeypatch.setattr(chat_route, "guest_chat_quota_store", store)
    monkeypatch.setattr(
        chat_route,
        "settings",
        replace(settings, gemini_api_key="mock-key", guest_chat_message_limit=10),
    )
    user = {"current": VerifiedUser(user_id=GUEST_ID, is_anonymous=True)}
    previous = app.dependency_overrides.get(get_current_user)
    app.dependency_overrides[get_current_user] = lambda: user["current"]
    user_rate_limiter.clear()
    yield store, user
    user_rate_limiter.clear()
    if previous is None:
        app.dependency_overrides.pop(get_current_user, None)
    else:
        app.dependency_overrides[get_current_user] = previous


def post_chat(payload: dict) -> httpx.Response:
    async def send() -> httpx.Response:
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://testserver"
        ) as client:
            return await client.post(f"{settings.api_prefix}/chat", json=payload)

    return asyncio.run(send())


def get_quota() -> httpx.Response:
    async def send() -> httpx.Response:
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://testserver"
        ) as client:
            return await client.get(f"{settings.api_prefix}/chat/quota")

    return asyncio.run(send())


def test_guest_first_success_returns_remaining_count(route_setup, monkeypatch):
    monkeypatch.setattr(chat_route, "generate_chat_reply", Mock(return_value="A real mocked answer."))

    response = post_chat({"message": "Hello"})

    assert response.status_code == 200
    assert response.json() == {
        "response": "A real mocked answer.",
        "sources": [],
        "guest_messages_remaining": 9,
    }
    assert get_quota().json() == {
        "is_guest_limited": True, "limit": 10, "used": 1, "remaining": 9,
    }


def test_exactly_ten_successful_guest_messages_are_allowed_and_eleventh_blocked(
    route_setup, monkeypatch
):
    generate = Mock(return_value="Completed response.")
    monkeypatch.setattr(chat_route, "generate_chat_reply", generate)

    responses = [post_chat({"message": f"Message {index}"}) for index in range(10)]
    eleventh = post_chat({"message": "One too many"})

    assert all(response.status_code == 200 for response in responses)
    assert responses[-1].json()["guest_messages_remaining"] == 0
    assert eleventh.status_code == 429
    assert eleventh.json()["detail"]["code"] == "guest_chat_quota_exhausted"
    assert eleventh.json()["detail"]["limit"] == 10
    assert "user_id" not in eleventh.text and str(GUEST_ID) not in eleventh.text
    assert generate.call_count == 10


def test_failed_provider_request_does_not_consume_guest_quota(route_setup, monkeypatch):
    generate = Mock(side_effect=ChatProviderTimeoutError())
    monkeypatch.setattr(chat_route, "generate_chat_reply", generate)

    response = post_chat({"message": "Timeout"})

    assert response.status_code == 504
    assert get_quota().json()["remaining"] == 10
    assert post_chat({"message": "Retry"}).status_code == 504
    assert generate.call_count == 2


def test_permanent_user_is_not_limited_and_guest_conversion_keeps_identity(
    route_setup, monkeypatch
):
    store, user = route_setup
    monkeypatch.setattr(chat_route, "generate_chat_reply", Mock(return_value="Answer."))
    for index in range(10):
        assert post_chat({"message": f"Guest {index}"}).status_code == 200
    original_status = store.status(GUEST_ID, limit=10)
    assert original_status.used == 10

    # Supabase conversion preserves the UUID; only the verified anonymous claim changes.
    user["current"] = VerifiedUser(user_id=GUEST_ID, is_anonymous=False)
    response = post_chat({"message": "Permanent account follow-up"})

    assert response.status_code == 200
    assert "guest_messages_remaining" not in response.json()
    assert get_quota().json() == {"is_guest_limited": False, "limit": None, "used": None, "remaining": None}


def test_invalid_request_does_not_reserve_guest_quota(route_setup, monkeypatch):
    generate = Mock(return_value="unused")
    monkeypatch.setattr(chat_route, "generate_chat_reply", generate)

    response = post_chat({"message": "  "})

    assert response.status_code == 422
    assert get_quota().json()["used"] == 0
    generate.assert_not_called()


def test_reservations_and_completed_usage_survive_store_recreation(quota_store, tmp_path):
    reservation = quota_store.reserve(GUEST_ID, limit=10, lease_seconds=60)
    assert quota_store.complete(reservation, GUEST_ID, limit=10).used == 1

    reopened = GuestChatQuotaStore(tmp_path / "image_history.sqlite3")

    assert reopened.status(GUEST_ID, limit=10).remaining == 9


def test_eleventh_concurrent_reservation_is_rejected_without_overspend(quota_store):
    barrier = Barrier(11)

    def reserve_one(_index):
        barrier.wait()
        try:
            return quota_store.reserve(GUEST_ID, limit=10, lease_seconds=60)
        except GuestChatQuotaBusy:
            return None
        except GuestChatQuotaExhausted:
            return None

    with ThreadPoolExecutor(max_workers=11) as executor:
        reservations = list(executor.map(reserve_one, range(11)))

    accepted = [reservation for reservation in reservations if reservation is not None]
    rejected = len(reservations) - len(accepted)
    assert len(accepted) == 10
    assert rejected == 1
    for reservation in accepted:
        quota_store.complete(reservation, GUEST_ID, limit=10)
    assert quota_store.status(GUEST_ID, limit=10).used == 10
    with pytest.raises(GuestChatQuotaExhausted):
        quota_store.reserve(GUEST_ID, limit=10, lease_seconds=60)


def test_in_flight_slots_return_retry_after_without_counting_them(quota_store):
    reservations = [
        quota_store.reserve(GUEST_ID, limit=2, lease_seconds=60)
        for _ in range(2)
    ]

    with pytest.raises(GuestChatQuotaBusy) as raised:
        quota_store.reserve(GUEST_ID, limit=2, lease_seconds=60)

    assert raised.value.retry_after_seconds >= 1
    assert quota_store.status(GUEST_ID, limit=2).used == 0
    assert quota_store.status(GUEST_ID, limit=2).remaining == 0
    quota_store.release(reservations[0], GUEST_ID)
    assert quota_store.status(GUEST_ID, limit=2).remaining == 1


def test_chat_rate_limiter_still_applies_independently(route_setup, monkeypatch):
    monkeypatch.setattr(chat_route, "settings", replace(
        chat_route.settings,
        chat_rate_limit_requests=1,
        chat_rate_limit_window_seconds=60,
    ))
    monkeypatch.setattr(chat_route, "generate_chat_reply", Mock(return_value="Answer."))

    first = post_chat({"message": "First"})
    second = post_chat({"message": "Second"})

    assert first.status_code == 200
    assert second.status_code == 429
    assert second.headers.get("Retry-After")
    assert get_quota().json()["used"] == 1
