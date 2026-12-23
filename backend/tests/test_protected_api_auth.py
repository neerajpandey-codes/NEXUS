"""Authentication coverage for chat, PDF extraction, and prompt enhancement."""

import asyncio
from dataclasses import replace
from uuid import UUID
from unittest.mock import Mock

import httpx
import pytest

from app.api.routes import chat as chat_route
from app.api.routes import documents as documents_route
from app.api.routes import images as images_route
from app.core import dependencies
from app.core.config import settings
from app.core.supabase_auth import InvalidSupabaseAccessTokenError, VerifiedUser
from app.main import app
from app.services.guest_chat_quota import GuestChatQuotaStore
from app.services.pdf_extraction import ExtractedChunk, ExtractedPage, ExtractedPdf


GUEST_ID = UUID("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")
USER_ID = UUID("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb")
TOKEN = "mock-access-token"


@pytest.fixture(autouse=True)
def isolated_guest_quota(monkeypatch: pytest.MonkeyPatch, tmp_path):
    monkeypatch.setattr(
        chat_route,
        "guest_chat_quota_store",
        GuestChatQuotaStore(tmp_path / "protected-api-test.sqlite3"),
    )


def _request(endpoint: str, *, token: str | None = TOKEN) -> httpx.Response:
    async def send() -> httpx.Response:
        transport = httpx.ASGITransport(app=app)
        headers = {"Authorization": f"Bearer {token}"} if token is not None else {}
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
            if endpoint == "chat":
                return await client.post(f"{settings.api_prefix}/chat", json={"message": "Hello"}, headers=headers)
            if endpoint == "documents":
                return await client.post(
                    f"{settings.api_prefix}/documents/extract",
                    files={"file": ("sample.pdf", b"%PDF-mocked", "application/pdf")},
                    headers=headers,
                )
            return await client.post(
                f"{settings.api_prefix}/images/enhance-prompt",
                json={"prompt": "A quiet forest"},
                headers=headers,
            )

    return asyncio.run(send())


def _prepare_success_mocks(monkeypatch: pytest.MonkeyPatch) -> tuple[Mock, Mock, Mock]:
    monkeypatch.setattr(dependencies, "verify_supabase_access_token", lambda _token: None)
    chat_call = Mock(return_value="A mocked answer.")
    enhance_call = Mock(return_value="A detailed forest scene.")
    extract_call = Mock(return_value=ExtractedPdf(
        "Extracted PDF text.", 1,
        (ExtractedPage(1, "Extracted PDF text.", "selectable_text"),),
        (ExtractedChunk("chunk-1", 1, "selectable_text", "Extracted PDF text."),),
    ))
    monkeypatch.setattr(chat_route, "settings", replace(settings, gemini_api_key="test-key"))
    monkeypatch.setattr(images_route, "settings", replace(settings, gemini_api_key="test-key"))
    monkeypatch.setattr(chat_route, "generate_chat_reply", chat_call)
    monkeypatch.setattr(images_route, "enhance_image_prompt", enhance_call)
    monkeypatch.setattr(documents_route, "extract_pdf_document", extract_call)
    return chat_call, enhance_call, extract_call


@pytest.mark.parametrize("endpoint", ["chat", "documents", "enhance"])
@pytest.mark.parametrize(("user_id", "is_anonymous"), [(GUEST_ID, True), (USER_ID, False)])
def test_protected_endpoints_accept_verified_guest_and_permanent_users(
    endpoint: str,
    user_id: UUID,
    is_anonymous: bool,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    calls = _prepare_success_mocks(monkeypatch)
    verified = VerifiedUser(user_id=user_id, is_anonymous=is_anonymous)
    verify = Mock(return_value=verified)
    monkeypatch.setattr(dependencies, "verify_supabase_access_token", verify)

    response = _request(endpoint)

    assert response.status_code == 200
    verify.assert_called_once_with(TOKEN)
    if endpoint == "chat":
        assert response.json()["response"] == "A mocked answer."
        calls[0].assert_called_once()
    elif endpoint == "enhance":
        assert response.json() == {"enhanced_prompt": "A detailed forest scene."}
        calls[1].assert_called_once()
    else:
        assert response.json()["extracted_text"] == "Extracted PDF text."
        calls[2].assert_called_once()


@pytest.mark.parametrize("endpoint", ["chat", "documents", "enhance"])
def test_protected_endpoints_reject_missing_credentials(
    endpoint: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    calls = _prepare_success_mocks(monkeypatch)
    response = _request(endpoint, token=None)

    assert response.status_code == 401
    assert "Authentication required" in response.json()["detail"]
    for call in calls:
        call.assert_not_called()


@pytest.mark.parametrize("endpoint", ["chat", "documents", "enhance"])
def test_protected_endpoints_reject_invalid_tokens_safely(
    endpoint: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    calls = _prepare_success_mocks(monkeypatch)

    def reject(_token: str) -> VerifiedUser:
        raise InvalidSupabaseAccessTokenError

    monkeypatch.setattr(dependencies, "verify_supabase_access_token", reject)
    response = _request(endpoint)

    assert response.status_code == 401
    assert response.json()["detail"] == "The access token is invalid or expired."
    assert TOKEN not in response.text
    for call in calls:
        call.assert_not_called()
