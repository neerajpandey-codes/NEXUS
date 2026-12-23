"""HTTP-level tests for the reusable FastAPI auth dependency."""

import asyncio
from uuid import UUID

import httpx
import pytest
from fastapi import Depends, FastAPI

from app.core import dependencies
from app.core.supabase_auth import (
    InvalidSupabaseAccessTokenError,
    SupabaseAuthConfigurationError,
    SupabaseAuthUnavailableError,
    VerifiedUser,
)


USER_ID = UUID("a17440cf-49ac-4f26-b44a-9a8ca2c87a01")
FAKE_ACCESS_TOKEN = "test-access-token-must-not-appear-in-errors"
FAKE_PUBLISHABLE_KEY = "test-publishable-key-must-not-appear-in-errors"


def _make_test_app() -> FastAPI:
    app = FastAPI()

    @app.get("/protected")
    def protected(current_user: VerifiedUser = Depends(dependencies.get_current_user)):
        return {
            "user_id": str(current_user.user_id),
            "is_anonymous": current_user.is_anonymous,
        }

    return app


def _request(headers: dict[str, str] | None = None) -> httpx.Response:
    async def send_request() -> httpx.Response:
        transport = httpx.ASGITransport(app=_make_test_app())
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
            return await client.get("/protected", headers=headers or {})

    return asyncio.run(send_request())


@pytest.mark.parametrize(
    "headers",
    [
        None,
        {"Authorization": "Basic not-a-bearer-token"},
        {"Authorization": "Bearer"},
        {"Authorization": "Bearer token extra"},
    ],
)
def test_missing_or_malformed_authorization_returns_401_without_calling_verifier(
    headers,
):
    with pytest.MonkeyPatch.context() as patch:
        patch.setattr(
            dependencies,
            "verify_supabase_access_token",
            lambda *_args, **_kwargs: pytest.fail("Verifier should not run for malformed credentials."),
        )
        response = _request(headers)

    assert response.status_code == 401
    assert response.headers["www-authenticate"] == "Bearer"
    assert "Authentication required" in response.json()["detail"]


def test_valid_bearer_returns_only_the_verifier_identity_and_ignores_client_user_id(monkeypatch):
    verify = lambda token: VerifiedUser(user_id=USER_ID, is_anonymous=True)
    monkeypatch.setattr(dependencies, "verify_supabase_access_token", verify)

    async def send_request():
        transport = httpx.ASGITransport(app=_make_test_app())
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
            return await client.get(
                "/protected?user_id=00000000-0000-0000-0000-000000000000",
                headers={"Authorization": f"Bearer {FAKE_ACCESS_TOKEN}"},
            )

    response = asyncio.run(send_request())

    assert response.status_code == 200
    assert response.json() == {"user_id": str(USER_ID), "is_anonymous": True}


def test_invalid_or_expired_token_returns_safe_401(monkeypatch):
    def reject(_token):
        raise InvalidSupabaseAccessTokenError

    monkeypatch.setattr(dependencies, "verify_supabase_access_token", reject)
    response = _request({"Authorization": f"Bearer {FAKE_ACCESS_TOKEN}"})

    assert response.status_code == 401
    assert response.headers["www-authenticate"] == "Bearer"
    assert response.json()["detail"] == "The access token is invalid or expired."
    assert FAKE_ACCESS_TOKEN not in response.text
    assert FAKE_PUBLISHABLE_KEY not in response.text


@pytest.mark.parametrize(
    ("verification_error", "expected_status", "expected_detail"),
    [
        (
            SupabaseAuthConfigurationError,
            503,
            "Supabase token verification is not configured on the server.",
        ),
        (
            SupabaseAuthUnavailableError,
            503,
            "Supabase authentication could not be reached. Please try again.",
        ),
    ],
)
def test_verifier_availability_errors_map_to_safe_503(
    verification_error, expected_status, expected_detail, monkeypatch
):
    monkeypatch.setattr(
        dependencies,
        "verify_supabase_access_token",
        lambda _token: (_ for _ in ()).throw(verification_error("private diagnostic")),
    )
    response = _request({"Authorization": f"Bearer {FAKE_ACCESS_TOKEN}"})

    assert response.status_code == expected_status
    assert response.json()["detail"] == expected_detail
    assert FAKE_ACCESS_TOKEN not in response.text
    assert FAKE_PUBLISHABLE_KEY not in response.text
    assert "private diagnostic" not in response.text


def test_unexpected_verifier_exception_is_sanitized(monkeypatch, caplog):
    caplog.set_level("ERROR", logger="app.core.dependencies")
    monkeypatch.setattr(
        dependencies,
        "verify_supabase_access_token",
        lambda _token: (_ for _ in ()).throw(RuntimeError("private token-related diagnostic")),
    )
    response = _request({"Authorization": f"Bearer {FAKE_ACCESS_TOKEN}"})

    assert response.status_code == 503
    assert response.json()["detail"] == "Authentication verification is temporarily unavailable. Please try again."
    assert FAKE_ACCESS_TOKEN not in response.text
    assert "private token-related diagnostic" not in response.text
    assert "exception_type=RuntimeError" in caplog.text
    assert "private token-related diagnostic" not in caplog.text
    assert FAKE_ACCESS_TOKEN not in caplog.text
