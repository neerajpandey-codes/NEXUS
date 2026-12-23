"""Unit and route-level tests for authenticated per-user rate limits."""

import asyncio
from dataclasses import replace
from uuid import UUID
from unittest.mock import Mock

import httpx
import pytest

from app.api.routes import chat as chat_route
from app.core import dependencies
from app.core.config import settings
from app.core.rate_limiting import (
    RateLimitCapacityExceeded,
    RateLimitExceeded,
    UserRateLimiter,
    user_rate_limiter,
)
from app.core.supabase_auth import VerifiedUser
from app.main import app
from app.services.guest_chat_quota import GuestChatQuotaStore


USER_A = UUID("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")
USER_B = UUID("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb")


@pytest.fixture(autouse=True)
def isolated_guest_quota(monkeypatch: pytest.MonkeyPatch, tmp_path):
    monkeypatch.setattr(
        chat_route,
        "guest_chat_quota_store",
        GuestChatQuotaStore(tmp_path / "rate-limit-test.sqlite3"),
    )


def test_requests_below_limit_succeed_and_excess_returns_retry_after() -> None:
    now = [100.0]
    limiter = UserRateLimiter(clock=lambda: now[0])
    for _ in range(2):
        limiter.check("chat", USER_A, limit=2, window_seconds=60)

    with pytest.raises(RateLimitExceeded) as raised:
        limiter.check("chat", USER_A, limit=2, window_seconds=60)
    assert raised.value.retry_after_seconds == 60

    now[0] = 101.25
    with pytest.raises(RateLimitExceeded) as raised:
        limiter.check("chat", USER_A, limit=2, window_seconds=60)
    assert raised.value.retry_after_seconds == 59


def test_users_and_endpoint_policies_have_independent_buckets() -> None:
    limiter = UserRateLimiter()
    limiter.check("chat", USER_A, limit=1, window_seconds=60)
    limiter.check("chat", USER_B, limit=1, window_seconds=60)
    limiter.check("document_extract", USER_A, limit=1, window_seconds=60)
    limiter.check("prompt_enhancement", USER_A, limit=1, window_seconds=60)

    with pytest.raises(RateLimitExceeded):
        limiter.check("chat", USER_A, limit=1, window_seconds=60)


def test_expired_entries_are_removed_and_limits_reset_at_window_boundary() -> None:
    now = [10.0]
    limiter = UserRateLimiter(clock=lambda: now[0], max_buckets=1)
    limiter.check("chat", USER_A, limit=1, window_seconds=10)
    now[0] = 20.0

    # A full-capacity sweep removes the expired entry before admitting a new one.
    limiter.check("chat", USER_B, limit=1, window_seconds=10)
    with pytest.raises(RateLimitExceeded):
        limiter.check("chat", USER_B, limit=1, window_seconds=10)


def test_capacity_is_bounded_and_fails_closed_for_active_buckets() -> None:
    now = [1.0]
    limiter = UserRateLimiter(clock=lambda: now[0], max_buckets=1)
    limiter.check("chat", USER_A, limit=1, window_seconds=60)
    with pytest.raises(RateLimitCapacityExceeded):
        limiter.check("chat", USER_B, limit=1, window_seconds=60)

    now[0] = 62.0
    limiter.check("chat", USER_B, limit=1, window_seconds=60)


def _post_chat(token: str) -> httpx.Response:
    async def send() -> httpx.Response:
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
            return await client.post(
                f"{settings.api_prefix}/chat",
                json={"message": "Hello"},
                headers={"Authorization": f"Bearer {token}"},
            )

    return asyncio.run(send())


def test_chat_route_returns_429_header_and_keeps_users_independent(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    user_rate_limiter.clear()
    monkeypatch.setattr(
        chat_route,
        "settings",
        replace(
            settings,
            gemini_api_key="test-key",
            chat_rate_limit_requests=1,
            chat_rate_limit_window_seconds=45,
        ),
    )
    monkeypatch.setattr(chat_route, "generate_chat_reply", Mock(return_value="Test response"))
    identities = {"guest-token": VerifiedUser(USER_A, True), "user-token": VerifiedUser(USER_B, False)}
    monkeypatch.setattr(dependencies, "verify_supabase_access_token", identities.__getitem__)

    assert _post_chat("guest-token").status_code == 200
    limited = _post_chat("guest-token")
    assert limited.status_code == 429
    assert limited.json()["detail"] == "Too many requests. Please wait before trying again."
    assert int(limited.headers["retry-after"]) > 0
    assert _post_chat("user-token").status_code == 200
