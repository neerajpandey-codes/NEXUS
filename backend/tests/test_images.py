"""Mocked tests for the OVHcloud SDXL image endpoint."""

import asyncio
import base64
from concurrent.futures import ThreadPoolExecutor
import json
import sqlite3
import struct
import threading
import zlib
from dataclasses import replace
from unittest.mock import Mock
from uuid import UUID, uuid4

import httpx
import pytest
from pydantic import ValidationError

from app.api.routes import images as images_route
from app.core.config import settings
from app.core.dependencies import get_current_user
from app.main import app
from app.schemas.images import (
    ImageGenerationRequest,
    ImagePromptEnhancementRequest,
    ImagePromptVariation,
    ImagePromptVariationsResponse,
    ImageVariationGenerationRequest,
)
from app.services import image_generation, image_prompt_enhancement, image_prompt_variations
from app.services.image_history import IdempotencyConflictError, ImageHistoryStore, StoredImage
from app.services.gemini_chat import GeminiProviderError, GeminiTimeoutError
from app.core.supabase_auth import VerifiedUser
from app.services.image_providers.base import ImageGenerationDailyQuotaExhaustedError, ImageGenerationError

USER_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
USER_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"
current_test_user_id = USER_A


@pytest.fixture(autouse=True)
def authenticated_image_requests():
    global current_test_user_id
    current_test_user_id = USER_A
    app.dependency_overrides[get_current_user] = lambda: VerifiedUser(
        user_id=UUID(current_test_user_id), is_anonymous=True
    )
    yield
    app.dependency_overrides.pop(get_current_user, None)


@pytest.fixture(autouse=True)
def temporary_image_history_store(tmp_path, monkeypatch: pytest.MonkeyPatch) -> ImageHistoryStore:
    store = ImageHistoryStore(tmp_path / "image-data")
    monkeypatch.setattr(images_route, "image_history_store", store)
    yield store


def _save(store: ImageHistoryStore, *, owner_user_id=USER_A, **kwargs):
    return store.save(owner_user_id=owner_user_id, **kwargs)


def _list(store: ImageHistoryStore, *, owner_user_id=USER_A, **kwargs):
    return store.list(owner_user_id=owner_user_id, **kwargs)


def _path(store: ImageHistoryStore, image_id: str, *, owner_user_id=USER_A):
    return store.get_image_path(image_id, owner_user_id=owner_user_id)


def _png_1024() -> bytes:
    def chunk(name: bytes, data: bytes) -> bytes:
        return struct.pack(">I", len(data)) + name + data + struct.pack(">I", zlib.crc32(name + data))

    header = struct.pack(">IIBBBBB", 1024, 1024, 8, 2, 0, 0, 0)
    raw_pixels = (b"\x00" + b"\x00\x00\x00" * 1024) * 1024
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", header) + chunk(
        b"IDAT", zlib.compress(raw_pixels)
    ) + chunk(b"IEND", b"")


def _post_image(payload: object, *, headers: dict[str, str] | None = None) -> httpx.Response:
    async def send_request() -> httpx.Response:
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
            return await client.post(f"{settings.api_prefix}/images/generate", json=payload, headers=headers)

    return asyncio.run(send_request())


def _post_enhancement(payload: object) -> httpx.Response:
    async def send_request() -> httpx.Response:
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
            return await client.post(f"{settings.api_prefix}/images/enhance-prompt", json=payload)

    return asyncio.run(send_request())


def _post_variations(image_id: str) -> httpx.Response:
    async def send_request() -> httpx.Response:
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
            return await client.post(f"{settings.api_prefix}/images/history/{image_id}/variations")

    return asyncio.run(send_request())


def _get_image_providers() -> httpx.Response:
    async def send_request() -> httpx.Response:
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
            return await client.get(f"{settings.api_prefix}/images/providers")

    return asyncio.run(send_request())


def test_image_provider_registry_is_authenticated_and_contains_safe_metadata(monkeypatch):
    monkeypatch.setattr(images_route, "image_provider_options", lambda: ([
        {"provider_id": "ovhcloud", "model_id": "stable-diffusion-xl-base-v10", "display_name": "OVHcloud SDXL", "configured": True, "supports_negative_prompt": True, "configuration_message": "Configured."},
        {"provider_id": "google_gemini", "model_id": "gemini-image", "display_name": "Google Gemini Image", "configured": False, "supports_negative_prompt": False, "configuration_message": "Not configured."},
        {"provider_id": "cloudflare_workers_ai", "model_id": "@cf/black-forest-labs/flux-2-dev", "display_name": "Cloudflare FLUX.2-dev", "configured": True, "supports_negative_prompt": False, "configuration_message": "Configured."},
        {"provider_id": "pollinations", "model_id": "sana", "display_name": "Pollinations · Sana (free, no key)", "configured": True, "supports_negative_prompt": False, "configuration_message": "Free last-resort fallback."},
    ], "ovhcloud"))
    response = _get_image_providers()
    assert response.status_code == 200
    body = response.json()
    assert body["default_provider_id"] == "ovhcloud"
    assert [item["provider_id"] for item in body["providers"]] == [
        "ovhcloud", "google_gemini", "cloudflare_workers_ai", "pollinations",
    ]
    pollinations = next(item for item in body["providers"] if item["provider_id"] == "pollinations")
    assert pollinations["model_id"] == "sana"
    assert pollinations["configured"] is True
    cloudflare = next(item for item in body["providers"] if item["provider_id"] == "cloudflare_workers_ai")
    assert cloudflare["model_id"] == "@cf/black-forest-labs/flux-2-dev"
    assert cloudflare["supports_negative_prompt"] is False
    assert "api_token" not in response.text.lower()
    assert "api_key" not in response.text.lower()


def test_image_provider_registry_rejects_unauthenticated_request():
    app.dependency_overrides.pop(get_current_user, None)
    response = _get_image_providers()
    assert response.status_code == 401


def test_selected_cloudflare_provider_identity_is_persisted(monkeypatch, temporary_image_history_store):
    monkeypatch.setattr(
        images_route,
        "get_image_provider_identity",
        lambda provider_id=None: ("cloudflare_workers_ai", "@cf/black-forest-labs/flux-2-dev")
        if provider_id == "cloudflare_workers_ai"
        else ("ovhcloud", "stable-diffusion-xl-base-v10"),
    )
    generated = image_generation.GeneratedImage(_png_1024(), 1024, 1024)
    provider_call = Mock(return_value=generated)
    monkeypatch.setattr(images_route, "generate_image", provider_call)

    response = _post_image({"prompt": "A forest", "provider_id": "cloudflare_workers_ai"})

    assert response.status_code == 200
    provider_call.assert_called_once_with(
        "A forest",
        timeout_seconds=settings.image_generation_timeout_seconds,
        provider_id="cloudflare_workers_ai",
    )
    saved = _list(temporary_image_history_store, owner_user_id=USER_A)[0][0]
    assert saved.provider_id == "cloudflare_workers_ai"
    assert saved.model_id == "@cf/black-forest-labs/flux-2-dev"


def test_cloudflare_daily_quota_falls_back_once_and_persists_actual_provider(caplog, monkeypatch, temporary_image_history_store):
    import logging
    caplog.set_level(logging.INFO, logger=images_route.__name__)
    monkeypatch.setattr(
        images_route,
        "get_image_provider_identity",
        lambda provider_id=None: (
            ("cloudflare_workers_ai", "@cf/black-forest-labs/flux-2-dev")
            if provider_id == "cloudflare_workers_ai"
            else ("ovhcloud", "stable-diffusion-xl-base-v10")
        ),
    )
    generated = image_generation.GeneratedImage(_png_1024(), 1024, 1024)
    provider_call = Mock(side_effect=[
        ImageGenerationDailyQuotaExhaustedError(provider_status=429, provider_error_codes=(3036,)),
        generated,
    ])
    monkeypatch.setattr(images_route, "generate_image", provider_call)
    key = str(uuid4())
    payload = {"prompt": "A moonlit forest", "provider_id": "cloudflare_workers_ai"}

    response = _post_image(payload, headers={"Idempotency-Key": key})

    assert response.status_code == 200
    assert response.json()["fallback_used"] is True
    assert provider_call.call_count == 2
    assert provider_call.call_args_list[0].kwargs["provider_id"] == "cloudflare_workers_ai"
    assert provider_call.call_args_list[1].kwargs["provider_id"] == "ovhcloud"
    record = _list(temporary_image_history_store, owner_user_id=USER_A)[0][0]
    assert record.provider_id == "ovhcloud"
    assert record.model_id == "stable-diffusion-xl-base-v10"
    assert record.fallback_from_provider_id == "cloudflare_workers_ai"
    with pytest.raises(IdempotencyConflictError):
        temporary_image_history_store.save(
            png_bytes=_png_1024(), prompt="A moonlit forest", width=1024, height=1024,
            owner_user_id=USER_A, idempotency_key=key,
            provider_id="ovhcloud", model_id="stable-diffusion-xl-base-v10",
        )

    replay = _post_image(payload, headers={"Idempotency-Key": key})
    assert replay.status_code == 200
    assert replay.json()["fallback_used"] is True
    assert provider_call.call_count == 2
    logs = " ".join(record.getMessage() for record in caplog.records)
    assert "provider=cloudflare_workers_ai" in logs
    assert "http_status=429" in logs and "cloudflare_error_codes=3036" in logs
    assert "category=daily_free_quota_exhausted" in logs
    assert "fallback_attempted=true fallback_succeeded=true" in logs
    assert "A moonlit forest" not in logs


def test_concurrent_same_idempotency_key_invokes_provider_once(monkeypatch, temporary_image_history_store):
    entered_provider = threading.Event()
    release_provider = threading.Event()
    generated = image_generation.GeneratedImage(_png_1024(), 1024, 1024)

    def generate_once(*_args, **_kwargs):
        entered_provider.set()
        assert release_provider.wait(timeout=10)
        return generated

    provider_call = Mock(side_effect=generate_once)
    monkeypatch.setattr(images_route, "generate_image", provider_call)
    request_key = str(uuid4())
    payload = {"prompt": "One logical concurrent image"}
    with ThreadPoolExecutor(max_workers=2) as executor:
        first_future = executor.submit(_post_image, payload, headers={"Idempotency-Key": request_key})
        assert entered_provider.wait(timeout=5)
        second = _post_image(payload, headers={"Idempotency-Key": request_key})
        release_provider.set()
        first = first_future.result(timeout=10)

    assert first.status_code == 200
    assert second.status_code == 409
    assert second.json()["detail"] == "This image request is already in progress. Wait for it to finish, then retry the same request."
    assert second.headers["retry-after"] == "2"
    provider_call.assert_called_once()
    assert _list(temporary_image_history_store)[1] == 1


def test_different_idempotency_keys_and_different_users_are_independent(
    monkeypatch, temporary_image_history_store
):
    generated = image_generation.GeneratedImage(_png_1024(), 1024, 1024)
    provider_call = Mock(return_value=generated)
    monkeypatch.setattr(images_route, "generate_image", provider_call)
    first_key, second_key = str(uuid4()), str(uuid4())

    first = _post_image({"prompt": "First image"}, headers={"Idempotency-Key": first_key})
    second = _post_image({"prompt": "Second image"}, headers={"Idempotency-Key": second_key})
    assert first.status_code == second.status_code == 200
    assert provider_call.call_count == 2

    global current_test_user_id
    current_test_user_id = USER_B
    other_user = _post_image({"prompt": "First image"}, headers={"Idempotency-Key": first_key})
    assert other_user.status_code == 200
    assert provider_call.call_count == 3
    assert _list(temporary_image_history_store, owner_user_id=USER_A)[1] == 2
    assert _list(temporary_image_history_store, owner_user_id=USER_B)[1] == 1


def test_confirmed_provider_failure_releases_reservation_for_same_key_retry(
    monkeypatch, temporary_image_history_store
):
    generated = image_generation.GeneratedImage(_png_1024(), 1024, 1024)
    provider_call = Mock(side_effect=[image_generation.ImageGenerationRateLimitError(2), generated])
    monkeypatch.setattr(images_route, "generate_image", provider_call)
    request_key = str(uuid4())
    payload = {"prompt": "Retry after a confirmed provider rejection"}

    rejected = _post_image(payload, headers={"Idempotency-Key": request_key})
    retried = _post_image(payload, headers={"Idempotency-Key": request_key})

    assert rejected.status_code == 429
    assert retried.status_code == 200
    assert provider_call.call_count == 2
    assert _list(temporary_image_history_store)[1] == 1


def test_uncertain_provider_timeout_does_not_repeat_generation(monkeypatch, temporary_image_history_store):
    provider_call = Mock(side_effect=image_generation.ImageGenerationTimeoutError())
    monkeypatch.setattr(images_route, "generate_image", provider_call)
    request_key = str(uuid4())
    payload = {"prompt": "Timeout outcome is uncertain"}

    first = _post_image(payload, headers={"Idempotency-Key": request_key})
    second = _post_image(payload, headers={"Idempotency-Key": request_key})

    assert first.status_code == 504
    assert second.status_code == 409
    assert "outcome of this image request could not be confirmed" in second.json()["detail"]
    provider_call.assert_called_once()
    with sqlite3.connect(temporary_image_history_store.database_path) as connection:
        status_value = connection.execute(
            "SELECT status FROM image_generation_reservations WHERE owner_user_id = ?",
            (USER_A,),
        ).fetchone()[0]
    assert status_value == "uncertain"


def test_expired_generation_lease_becomes_uncertain_then_expires_safely(temporary_image_history_store):
    request_key = str(uuid4())
    request_fingerprint = "a" * 64
    first = temporary_image_history_store.reserve_generation(
        idempotency_key=request_key, owner_user_id=USER_A,
        request_fingerprint=request_fingerprint, lease_seconds=10,
    )
    assert first.status == "reserved"
    scoped_key = temporary_image_history_store._scoped_idempotency_key(request_key, USER_A)
    with sqlite3.connect(temporary_image_history_store.database_path) as connection:
        connection.execute(
            "UPDATE image_generation_reservations SET expires_at = 0 WHERE idempotency_key = ?",
            (scoped_key,),
        )
    stale = temporary_image_history_store.reserve_generation(
        idempotency_key=request_key, owner_user_id=USER_A,
        request_fingerprint=request_fingerprint,
    )
    assert stale.status == "uncertain"
    with sqlite3.connect(temporary_image_history_store.database_path) as connection:
        connection.execute(
            "UPDATE image_generation_reservations SET expires_at = 0 WHERE idempotency_key = ?",
            (scoped_key,),
        )
    recovered = temporary_image_history_store.reserve_generation(
        idempotency_key=request_key, owner_user_id=USER_A,
        request_fingerprint=request_fingerprint,
    )
    assert recovered.status == "reserved"


def test_failed_ovh_fallback_returns_safe_error_and_creates_no_history(caplog, monkeypatch, temporary_image_history_store):
    import logging
    caplog.set_level(logging.WARNING, logger=images_route.__name__)
    monkeypatch.setattr(
        images_route,
        "get_image_provider_identity",
        lambda provider_id=None: ("cloudflare_workers_ai", "@cf/black-forest-labs/flux-2-dev")
        if provider_id == "cloudflare_workers_ai"
        else ("ovhcloud", "stable-diffusion-xl-base-v10"),
    )
    provider_call = Mock(side_effect=[
        ImageGenerationDailyQuotaExhaustedError(provider_status=429, provider_error_codes=(3036,)),
        ImageGenerationError(),
        ImageGenerationError(),  # Pollinations last-resort fallback also fails
    ])
    monkeypatch.setattr(images_route, "generate_image", provider_call)

    response = _post_image({"prompt": "A moonlit forest", "provider_id": "cloudflare_workers_ai"})

    # Combined error: a provider hit its daily free limit and fallback failed.
    assert response.status_code == 429
    assert provider_call.call_count == 3
    assert provider_call.call_args_list[0].kwargs["provider_id"] == "cloudflare_workers_ai"
    assert provider_call.call_args_list[1].kwargs["provider_id"] == "ovhcloud"
    assert provider_call.call_args_list[2].kwargs["provider_id"] == "pollinations"
    assert _list(temporary_image_history_store, owner_user_id=USER_A) == ([], 0)
    logs = " ".join(record.getMessage() for record in caplog.records)
    assert "fallback_attempted=true fallback_succeeded=false" in logs
    assert "http_status=429" in logs and "cloudflare_error_codes=3036" in logs
    assert "fallback_error_category=provider_error" in logs
    assert "A moonlit forest" not in logs


@pytest.mark.parametrize(
    "cloudflare_error",
    [
        ImageGenerationDailyQuotaExhaustedError(provider_status=429, provider_error_codes=(3036,)),
        image_generation.ImageGenerationRateLimitError(
            17, fallback_eligible=True, provider_status=429, provider_error_codes=(4006,)
        ),
        image_generation.ImageGenerationUnavailableError(
            fallback_eligible=True, provider_status=503, provider_error_codes=(3040,)
        ),
        image_generation.ImageGenerationUnavailableError(
            fallback_eligible=True, outcome_uncertain=True, provider_status=503
        ),
    ],
    ids=["daily-quota-3036", "rate-limit-4006", "capacity-3040", "http-503"],
)
def test_retryable_cloudflare_errors_fallback_once_and_preserve_request(
    monkeypatch, temporary_image_history_store, cloudflare_error
):
    monkeypatch.setattr(
        images_route,
        "get_image_provider_identity",
        lambda provider_id=None: (
            ("cloudflare_workers_ai", "@cf/black-forest-labs/flux-2-dev")
            if provider_id == "cloudflare_workers_ai"
            else ("ovhcloud", "stable-diffusion-xl-base-v10")
        ),
    )
    generated = image_generation.GeneratedImage(_png_1024(), 1024, 1024)
    provider_call = Mock(side_effect=[cloudflare_error, generated])
    monkeypatch.setattr(images_route, "generate_image", provider_call)
    key = str(uuid4())
    payload = {
        "prompt": "Keep the exact original user prompt",
        "negative_prompt": "blurry",
        "provider_id": "cloudflare_workers_ai",
    }

    response = _post_image(payload, headers={"Idempotency-Key": key})

    assert response.status_code == 200
    assert response.json()["fallback_used"] is True
    assert provider_call.call_count == 2
    assert [call.args[0] for call in provider_call.call_args_list] == [payload["prompt"], payload["prompt"]]
    assert provider_call.call_args_list[0].kwargs["provider_id"] == "cloudflare_workers_ai"
    assert provider_call.call_args_list[1].kwargs["provider_id"] == "ovhcloud"
    assert provider_call.call_args_list[1].kwargs["negative_prompt"] == "blurry"
    record = _list(temporary_image_history_store, owner_user_id=USER_A)[0][0]
    assert record.owner_user_id == USER_A
    assert record.provider_id == "ovhcloud"
    assert record.model_id == "stable-diffusion-xl-base-v10"
    assert record.fallback_from_provider_id == "cloudflare_workers_ai"
    replay = _post_image(payload, headers={"Idempotency-Key": key})
    assert replay.status_code == 200
    assert replay.json()["fallback_used"] is True
    assert provider_call.call_count == 2


def test_cloudflare_authentication_failure_never_falls_back(monkeypatch, temporary_image_history_store):
    monkeypatch.setattr(
        images_route,
        "get_image_provider_identity",
        lambda provider_id=None: ("cloudflare_workers_ai", "@cf/black-forest-labs/flux-2-dev"),
    )
    provider_call = Mock(side_effect=image_generation.ImageGenerationAuthenticationError())
    monkeypatch.setattr(images_route, "generate_image", provider_call)

    response = _post_image({"prompt": "A valid prompt", "provider_id": "cloudflare_workers_ai"})

    assert response.status_code == 503
    provider_call.assert_called_once()
    assert provider_call.call_args.kwargs["provider_id"] == "cloudflare_workers_ai"
    assert _list(temporary_image_history_store, owner_user_id=USER_A) == ([], 0)


def test_rate_limit_fallback_failure_releases_reservation_without_saving(monkeypatch, temporary_image_history_store):
    monkeypatch.setattr(
        images_route,
        "get_image_provider_identity",
        lambda provider_id=None: (
            ("cloudflare_workers_ai", "@cf/black-forest-labs/flux-2-dev")
            if provider_id == "cloudflare_workers_ai"
            else ("ovhcloud", "stable-diffusion-xl-base-v10")
        ),
    )
    provider_call = Mock(side_effect=[
        image_generation.ImageGenerationRateLimitError(
            fallback_eligible=True, provider_status=429, provider_error_codes=(4006,)
        ),
        image_generation.ImageGenerationAuthenticationError(),
        image_generation.ImageGenerationError(),  # Pollinations also fails
    ])
    monkeypatch.setattr(images_route, "generate_image", provider_call)
    key = str(uuid4())
    payload = {"prompt": "A failed fallback", "provider_id": "cloudflare_workers_ai"}

    response = _post_image(payload, headers={"Idempotency-Key": key})
    assert response.status_code == 429  # combined daily-limit error
    assert provider_call.call_count == 3
    assert provider_call.call_args_list[1].kwargs["provider_id"] == "ovhcloud"
    assert provider_call.call_args_list[2].kwargs["provider_id"] == "pollinations"
    assert _list(temporary_image_history_store, owner_user_id=USER_A) == ([], 0)

    generated = image_generation.GeneratedImage(_png_1024(), 1024, 1024)
    retry_provider = Mock(return_value=generated)
    monkeypatch.setattr(images_route, "generate_image", retry_provider)
    retried = _post_image(payload, headers={"Idempotency-Key": key})
    assert retried.status_code == 200
    retry_provider.assert_called_once()
    assert retry_provider.call_args.kwargs["provider_id"] == "cloudflare_workers_ai"


def test_uncertain_cloudflare_503_and_failed_fallback_keep_reservation_uncertain(
    monkeypatch, temporary_image_history_store
):
    monkeypatch.setattr(
        images_route,
        "get_image_provider_identity",
        lambda provider_id=None: (
            ("cloudflare_workers_ai", "@cf/black-forest-labs/flux-2-dev")
            if provider_id == "cloudflare_workers_ai"
            else ("ovhcloud", "stable-diffusion-xl-base-v10")
        ),
    )
    provider_call = Mock(side_effect=[
        image_generation.ImageGenerationUnavailableError(
            fallback_eligible=True, outcome_uncertain=True, provider_status=503
        ),
        image_generation.ImageGenerationTimeoutError(),
        image_generation.ImageGenerationTimeoutError(),  # Pollinations also fails
    ])
    monkeypatch.setattr(images_route, "generate_image", provider_call)
    key = str(uuid4())
    payload = {"prompt": "Do not repeat an uncertain provider outcome", "provider_id": "cloudflare_workers_ai"}

    first = _post_image(payload, headers={"Idempotency-Key": key})
    retried = _post_image(payload, headers={"Idempotency-Key": key})

    assert first.status_code == 504
    assert retried.status_code == 409
    assert "outcome of this image request could not be confirmed" in retried.json()["detail"]
    assert provider_call.call_count == 3
    with sqlite3.connect(temporary_image_history_store.database_path) as connection:
        state = connection.execute(
            "SELECT status FROM image_generation_reservations WHERE owner_user_id = ?",
            (USER_A,),
        ).fetchone()[0]
    assert state == "uncertain"


@pytest.mark.parametrize(
    "failure",
    [
        ImageGenerationError(),
        image_generation.ImageGenerationAuthenticationError(),
        image_generation.ImageGenerationTimeoutError(),
        image_generation.ImageGenerationUnavailableError(),
        image_generation.ImageGenerationRateLimitError(12),
    ],
)
def test_non_quota_cloudflare_failures_never_fallback(monkeypatch, temporary_image_history_store, failure):
    monkeypatch.setattr(
        images_route,
        "get_image_provider_identity",
        lambda provider_id=None: ("cloudflare_workers_ai", "@cf/black-forest-labs/flux-2-dev"),
    )
    provider_call = Mock(side_effect=failure)
    monkeypatch.setattr(images_route, "generate_image", provider_call)

    response = _post_image({"prompt": "A moonlit forest", "provider_id": "cloudflare_workers_ai"})

    expected_status = 429 if isinstance(failure, image_generation.ImageGenerationRateLimitError) else (
        504 if isinstance(failure, image_generation.ImageGenerationTimeoutError) else
        503 if isinstance(failure, (image_generation.ImageGenerationAuthenticationError, image_generation.ImageGenerationUnavailableError)) else 502
    )
    assert response.status_code == expected_status
    assert provider_call.call_count == 1
    assert provider_call.call_args.kwargs["provider_id"] == "cloudflare_workers_ai"
    assert _list(temporary_image_history_store, owner_user_id=USER_A) == ([], 0)


def _post_selected_variation(image_id: str, payload: object) -> httpx.Response:
    async def send_request() -> httpx.Response:
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
            return await client.post(
                f"{settings.api_prefix}/images/history/{image_id}/variations/generate",
                json=payload,
            )

    return asyncio.run(send_request())


def test_generate_returns_frontend_friendly_png(monkeypatch: pytest.MonkeyPatch) -> None:
    generated = image_generation.GeneratedImage(_png_1024(), 1024, 1024)
    generate = Mock(return_value=generated)
    monkeypatch.setattr(images_route, "generate_image", generate)

    response = _post_image({"prompt": "A lighthouse at sunset"})

    assert response.status_code == 200
    data = response.json()
    assert data["mime_type"] == "image/png"
    assert data["width"] == 1024 and data["height"] == 1024
    assert data["image_data_url"] == f"data:image/png;base64,{base64.b64encode(_png_1024()).decode()}"
    assert data["status"] == "ready"
    assert data["image_url"].endswith(f"/api/images/history/{data['image_id']}/content")
    generate.assert_called_once_with(
        "A lighthouse at sunset",
        timeout_seconds=settings.image_generation_timeout_seconds,
    )


def test_empty_prompt_is_rejected_before_provider_call(monkeypatch: pytest.MonkeyPatch) -> None:
    generate = Mock()
    monkeypatch.setattr(images_route, "generate_image", generate)

    response = _post_image({"prompt": "   "})

    assert response.status_code == 422
    generate.assert_not_called()


@pytest.mark.parametrize("payload", [
    {"prompt": "A test", "width": 512},
    {"prompt": "A test", "height": 768},
    {"prompt": "A test", "width": 1024, "height": 512},
    {"prompt": "A test", "width": 0, "height": 1024},
])
def test_unsupported_dimensions_are_rejected(payload: dict[str, object]) -> None:
    with pytest.raises(ValidationError):
        ImageGenerationRequest.model_validate(payload)


def test_provider_timeout_returns_friendly_504(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(
        images_route,
        "generate_image",
        Mock(side_effect=image_generation.ImageGenerationTimeoutError()),
    )

    response = _post_image({"prompt": "A test"})

    assert response.status_code == 504
    assert response.json()["detail"] == "Image generation took too long. Please try again."


def test_provider_authentication_failure_returns_safe_503(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(
        images_route,
        "generate_image",
        Mock(side_effect=image_generation.ImageGenerationAuthenticationError()),
    )

    response = _post_image({"prompt": "A test"})

    assert response.status_code == 503
    assert response.json()["detail"] == "Image provider authentication is not configured correctly."


def test_unsupported_provider_negative_prompt_returns_422(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(
        images_route,
        "generate_image",
        Mock(side_effect=image_generation.UnsupportedImageGenerationFeatureError()),
    )

    response = _post_image({"prompt": "A test", "negative_prompt": "avoid text"})

    assert response.status_code == 422
    assert response.json()["detail"] == "The selected image provider does not support negative prompts."


def test_provider_rate_limit_returns_friendly_429(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(
        images_route,
        "generate_image",
        Mock(side_effect=image_generation.ImageGenerationRateLimitError()),
    )

    response = _post_image({"prompt": "A test"})

    assert response.status_code == 429
    assert "free limit" in response.json()["detail"]


def test_provider_retry_after_is_returned_to_frontend(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(
        images_route,
        "generate_image",
        Mock(side_effect=image_generation.ImageGenerationRateLimitError(17)),
    )

    response = _post_image({"prompt": "A test"})

    assert response.status_code == 429
    assert response.headers["retry-after"] == "17"


def test_image_generation_rate_limit_blocks_provider_and_returns_retry_after(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(
        images_route,
        "settings",
        replace(settings, image_generation_rate_limit_requests=1, image_generation_rate_limit_window_seconds=41),
    )
    generate = Mock(return_value=image_generation.GeneratedImage(_png_1024(), 1024, 1024))
    monkeypatch.setattr(images_route, "generate_image", generate)

    accepted = _post_image({"prompt": "A test image"})
    limited = _post_image({"prompt": "A second image"})

    assert accepted.status_code == 200
    assert limited.status_code == 429
    assert limited.json()["detail"] == "Too many requests. Please wait before trying again."
    assert limited.headers["retry-after"] == "41"
    generate.assert_called_once()


def test_image_generation_quota_is_per_verified_user_for_guest_and_permanent_accounts(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(
        images_route,
        "settings",
        replace(settings, image_generation_rate_limit_requests=1, image_generation_rate_limit_window_seconds=60),
    )
    generate = Mock(return_value=image_generation.GeneratedImage(_png_1024(), 1024, 1024))
    monkeypatch.setattr(images_route, "generate_image", generate)

    app.dependency_overrides[get_current_user] = lambda: VerifiedUser(UUID(USER_A), True)
    guest_first = _post_image({"prompt": "Guest image"})
    guest_limited = _post_image({"prompt": "Guest second image"})
    app.dependency_overrides[get_current_user] = lambda: VerifiedUser(UUID(USER_B), False)
    permanent_first = _post_image({"prompt": "Permanent image"})

    assert guest_first.status_code == permanent_first.status_code == 200
    assert guest_limited.status_code == 429
    assert generate.call_count == 2


def test_prompt_variation_rate_limit_is_independent_and_blocks_gemini_call(
    monkeypatch: pytest.MonkeyPatch,
    temporary_image_history_store: ImageHistoryStore,
) -> None:
    source = _save(
        temporary_image_history_store,
        prompt="A fox in a forest",
        png_bytes=b"source image",
        width=1024,
        height=1024,
    )
    monkeypatch.setattr(
        images_route,
        "settings",
        replace(
            settings,
            gemini_api_key="test-key",
            image_variations_rate_limit_requests=1,
            image_variations_rate_limit_window_seconds=37,
            image_generation_rate_limit_requests=1,
            image_generation_rate_limit_window_seconds=60,
        ),
    )
    variations = ImagePromptVariationsResponse(variations=[
        ImagePromptVariation(variation_id=uuid4(), title="Dawn", prompt="A fox in a forest at dawn."),
        ImagePromptVariation(variation_id=uuid4(), title="Winter", prompt="A fox in a snowy forest."),
        ImagePromptVariation(variation_id=uuid4(), title="Moonlight", prompt="A fox in a moonlit forest."),
    ])
    generate_variations = Mock(return_value=variations)
    generate_image_call = Mock(return_value=image_generation.GeneratedImage(_png_1024(), 1024, 1024))
    monkeypatch.setattr(images_route, "generate_image_prompt_variations", generate_variations)
    monkeypatch.setattr(images_route, "generate_image", generate_image_call)

    first_prompt_request = _post_variations(source.image_id)
    second_prompt_request = _post_variations(source.image_id)
    image_request = _post_image({"prompt": "An unrelated image"})

    assert first_prompt_request.status_code == image_request.status_code == 200
    assert second_prompt_request.status_code == 429
    assert second_prompt_request.headers["retry-after"] == "37"
    assert generate_variations.call_count == 1
    assert generate_image_call.call_count == 1


def test_selected_variation_generation_uses_image_generation_quota(
    monkeypatch: pytest.MonkeyPatch,
    temporary_image_history_store: ImageHistoryStore,
) -> None:
    source = _save(
        temporary_image_history_store,
        prompt="A fox in a forest",
        png_bytes=b"source image",
        width=1024,
        height=1024,
    )
    monkeypatch.setattr(
        images_route,
        "settings",
        replace(settings, image_generation_rate_limit_requests=1, image_generation_rate_limit_window_seconds=60),
    )
    generate = Mock(return_value=image_generation.GeneratedImage(_png_1024(), 1024, 1024))
    monkeypatch.setattr(images_route, "generate_image", generate)
    first = _post_image({"prompt": "An original image"})
    variation = _post_selected_variation(source.image_id, {
        "variation_id": str(uuid4()),
        "title": "Dawn",
        "prompt": "A fox at dawn",
    })

    assert first.status_code == 200
    assert variation.status_code == 429
    assert variation.headers["retry-after"] == "60"
    generate.assert_called_once()


def test_idempotency_replay_does_not_consume_another_generation_slot(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(
        images_route,
        "settings",
        replace(settings, image_generation_rate_limit_requests=1, image_generation_rate_limit_window_seconds=60),
    )
    generate = Mock(return_value=image_generation.GeneratedImage(_png_1024(), 1024, 1024))
    monkeypatch.setattr(images_route, "generate_image", generate)
    request_id = str(uuid4())
    payload = {"prompt": "An idempotent image"}

    first = _post_image(payload, headers={"Idempotency-Key": request_id})
    replay = _post_image(payload, headers={"Idempotency-Key": request_id})

    assert first.status_code == replay.status_code == 200
    assert first.json()["image_id"] == replay.json()["image_id"]
    generate.assert_called_once()


def test_invalid_image_response_returns_friendly_502(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(
        images_route,
        "generate_image",
        Mock(side_effect=image_generation.InvalidGeneratedImageError()),
    )

    response = _post_image({"prompt": "A test"})

    assert response.status_code == 502
    assert response.json()["detail"] == "The image service returned an invalid image. Please try again."


@pytest.mark.parametrize(
    ("negative_prompt", "expected_payload"),
    [
        (None, {"prompt": "A test prompt"}),
        ("   ", {"prompt": "A test prompt"}),
        (" blurry, watermark ", {"prompt": "A test prompt", "negative_prompt": "blurry, watermark"}),
    ],
)
def test_service_posts_without_authorization_and_validates_binary_png(
    monkeypatch: pytest.MonkeyPatch,
    negative_prompt: str | None,
    expected_payload: dict[str, str],
) -> None:
    response = httpx.Response(
        200,
        headers={"content-type": "image/png"},
        content=_png_1024(),
    )
    stream = Mock()
    stream.__enter__ = Mock(return_value=response)
    stream.__exit__ = Mock(return_value=False)
    client = Mock()
    client.stream.return_value = stream
    client_context = Mock()
    client_context.__enter__ = Mock(return_value=client)
    client_context.__exit__ = Mock(return_value=False)
    client_factory = Mock(return_value=client_context)
    monkeypatch.setattr(image_generation.httpx, "Client", client_factory)

    result = image_generation.generate_image(
        " A test prompt ", negative_prompt=negative_prompt, timeout_seconds=7
    )

    assert result.png_bytes == _png_1024()
    assert (result.width, result.height) == (1024, 1024)
    assert result.data_url.startswith("data:image/png;base64,")
    client.stream.assert_called_once_with(
        "POST",
        image_generation.OVH_SDXL_ENDPOINT,
        headers={"Accept": "image/png, application/octet-stream", "Content-Type": "application/json"},
        json=expected_payload,
    )
    assert "Authorization" not in client.stream.call_args.kwargs["headers"]


@pytest.mark.parametrize(
    "model,payload",
    [
        (ImageGenerationRequest, {"prompt": "A test", "negative_prompt": "x" * 2001}),
        (ImageVariationGenerationRequest, {
            "variation_id": str(uuid4()), "title": "Direction", "prompt": "A test",
            "negative_prompt": "x" * 2001,
        }),
    ],
)
def test_negative_prompt_length_is_validated(model, payload) -> None:
    with pytest.raises(ValidationError):
        model.model_validate(payload)


def test_service_maps_provider_429_without_exposing_provider_body(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    response = httpx.Response(429, text="provider diagnostic text")
    stream = Mock()
    stream.__enter__ = Mock(return_value=response)
    stream.__exit__ = Mock(return_value=False)
    client = Mock()
    client.stream.return_value = stream
    client_context = Mock()
    client_context.__enter__ = Mock(return_value=client)
    client_context.__exit__ = Mock(return_value=False)
    monkeypatch.setattr(image_generation.httpx, "Client", Mock(return_value=client_context))

    with pytest.raises(image_generation.ImageGenerationRateLimitError) as raised:
        image_generation.generate_image("A test")

    assert "provider diagnostic text" not in str(raised.value)


@pytest.mark.parametrize(("header", "expected"), [("23", 23), ("invalid", None), ("999999", 86400)])
def test_retry_after_header_is_safely_parsed(header: str, expected: int | None) -> None:
    assert image_generation._parse_retry_after(header) == expected


def test_service_captures_provider_retry_after(monkeypatch: pytest.MonkeyPatch) -> None:
    response = httpx.Response(429, headers={"Retry-After": "31"}, text="provider diagnostic text")
    stream = Mock()
    stream.__enter__ = Mock(return_value=response)
    stream.__exit__ = Mock(return_value=False)
    client = Mock()
    client.stream.return_value = stream
    client_context = Mock()
    client_context.__enter__ = Mock(return_value=client)
    client_context.__exit__ = Mock(return_value=False)
    monkeypatch.setattr(image_generation.httpx, "Client", Mock(return_value=client_context))

    with pytest.raises(image_generation.ImageGenerationRateLimitError) as raised:
        image_generation.generate_image("A test")

    assert raised.value.retry_after_seconds == 31


def test_service_rejects_invalid_binary_image(monkeypatch: pytest.MonkeyPatch) -> None:
    response = httpx.Response(200, headers={"content-type": "image/png"}, content=b"not a png")
    stream = Mock()
    stream.__enter__ = Mock(return_value=response)
    stream.__exit__ = Mock(return_value=False)
    client = Mock()
    client.stream.return_value = stream
    client_context = Mock()
    client_context.__enter__ = Mock(return_value=client)
    client_context.__exit__ = Mock(return_value=False)
    monkeypatch.setattr(image_generation.httpx, "Client", Mock(return_value=client_context))

    with pytest.raises(image_generation.InvalidGeneratedImageError):
        image_generation.generate_image("A test")


def test_service_maps_transport_timeout(monkeypatch: pytest.MonkeyPatch) -> None:
    client = Mock()
    client.stream.side_effect = httpx.ReadTimeout("internal timeout detail")
    client_context = Mock()
    client_context.__enter__ = Mock(return_value=client)
    client_context.__exit__ = Mock(return_value=False)
    monkeypatch.setattr(image_generation.httpx, "Client", Mock(return_value=client_context))

    with pytest.raises(image_generation.ImageGenerationTimeoutError) as raised:
        image_generation.generate_image("A test")

    assert "internal timeout detail" not in str(raised.value)


def test_image_history_survives_store_reinitialization(temporary_image_history_store: ImageHistoryStore) -> None:
    saved = _save(temporary_image_history_store,
        png_bytes=_png_1024(), prompt="Persistent mountain scene", width=1024, height=1024
    )
    restarted_store = ImageHistoryStore(temporary_image_history_store.storage_dir)

    records, total = _list(restarted_store)

    assert total == 1
    assert records[0] == saved
    assert _path(restarted_store, saved.image_id).read_bytes() == _png_1024()


def test_owner_migration_keeps_legacy_rows_unassigned(tmp_path) -> None:
    storage_dir = tmp_path / "legacy-data"
    images_dir = storage_dir / "images"
    images_dir.mkdir(parents=True)
    legacy_id = "cccccccc-cccc-4ccc-8ccc-cccccccccccc"
    (images_dir / f"{legacy_id}.png").write_bytes(b"legacy image")
    database_path = storage_dir / "image_history.sqlite3"
    with sqlite3.connect(database_path) as connection:
        connection.execute(
            """CREATE TABLE image_history (
                image_id TEXT PRIMARY KEY, prompt TEXT NOT NULL, created_at TEXT NOT NULL,
                width INTEGER NOT NULL, height INTEGER NOT NULL, storage_key TEXT NOT NULL UNIQUE,
                status TEXT NOT NULL CHECK(status = 'ready'), idempotency_key TEXT UNIQUE,
                generation_mode TEXT NOT NULL DEFAULT 'original', source_image_id TEXT, variation_title TEXT
            )"""
        )
        connection.execute(
            "INSERT INTO image_history (image_id,prompt,created_at,width,height,storage_key,status) "
            "VALUES (?,?,?,?,?,?,?)",
            (legacy_id, "Legacy prompt", "2025-01-01T00:00:00+00:00", 1024, 1024,
             f"images/{legacy_id}.png", "ready"),
        )

    store = ImageHistoryStore(storage_dir)
    store.initialize()
    # A separate store instance exercises the real PRAGMA/ALTER migration path again.
    ImageHistoryStore(storage_dir).initialize()
    with sqlite3.connect(database_path) as connection:
        owner = connection.execute(
            "SELECT owner_user_id FROM image_history WHERE image_id = ?", (legacy_id,)
        ).fetchone()[0]
        negative_prompt = connection.execute(
            "SELECT negative_prompt FROM image_history WHERE image_id = ?", (legacy_id,)
        ).fetchone()[0]
        columns = {row[1] for row in connection.execute("PRAGMA table_info(image_history)")}
        provider_id, model_id = connection.execute(
            "SELECT provider_id, model_id FROM image_history WHERE image_id = ?", (legacy_id,)
        ).fetchone()
        fallback_from = connection.execute(
            "SELECT fallback_from_provider_id FROM image_history WHERE image_id = ?", (legacy_id,)
        ).fetchone()[0]
        legacy_metadata = connection.execute(
            "SELECT prompt, created_at, width, height, storage_key, status "
            "FROM image_history WHERE image_id = ?",
            (legacy_id,),
        ).fetchone()

    assert "owner_user_id" in columns
    assert "negative_prompt" in columns
    assert "provider_id" in columns and "model_id" in columns
    assert owner is None
    assert negative_prompt is None
    assert provider_id is None and model_id is None
    assert fallback_from is None
    assert legacy_metadata == (
        "Legacy prompt",
        "2025-01-01T00:00:00+00:00",
        1024,
        1024,
        f"images/{legacy_id}.png",
        "ready",
    )
    assert (images_dir / f"{legacy_id}.png").read_bytes() == b"legacy image"
    assert store.get_by_id(legacy_id, owner_user_id=USER_A) is None
    assert store.list(owner_user_id=USER_A) == ([], 0)


def test_fresh_image_history_schema_has_nullable_provider_identity(tmp_path) -> None:
    store = ImageHistoryStore(tmp_path / "fresh-provider-schema")
    store.initialize()

    with sqlite3.connect(store.database_path) as connection:
        columns = {row[1]: row for row in connection.execute("PRAGMA table_info(image_history)")}

    assert columns["provider_id"][3] == 0
    assert columns["model_id"][3] == 0


def test_image_history_routes_require_authentication() -> None:
    app.dependency_overrides.pop(get_current_user, None)

    async def send_request():
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
            return await client.get(f"{settings.api_prefix}/images/history")

    response = asyncio.run(send_request())
    assert response.status_code == 401


def test_image_history_lists_newest_and_paginates(temporary_image_history_store: ImageHistoryStore) -> None:
    first = _save(temporary_image_history_store,
        png_bytes=b"first", prompt="First prompt", width=1024, height=1024
    )
    second = _save(temporary_image_history_store,
        png_bytes=b"second", prompt="Second prompt", width=1024, height=1024
    )

    records, total = _list(temporary_image_history_store, limit=1, offset=0)

    assert total == 2
    assert records[0].image_id == second.image_id
    older, _ = _list(temporary_image_history_store, limit=1, offset=1)
    assert older[0].image_id == first.image_id


def test_image_history_idempotency_key_prevents_duplicate_entries(
    temporary_image_history_store: ImageHistoryStore,
) -> None:
    request_id = "f9c57287-0b4c-4c1e-8f18-8cbe8149bcca"
    first = _save(temporary_image_history_store,
        png_bytes=b"first", prompt="Same request", width=1024, height=1024, idempotency_key=request_id
    )
    repeated = _save(temporary_image_history_store,
        png_bytes=b"different bytes", prompt="Same request", width=1024, height=1024,
        idempotency_key=request_id,
    )

    records, total = _list(temporary_image_history_store)
    assert repeated == first
    assert total == 1
    assert _path(temporary_image_history_store, first.image_id).read_bytes() == b"first"


def test_image_history_delete_removes_file_and_metadata(
    temporary_image_history_store: ImageHistoryStore,
) -> None:
    saved = _save(temporary_image_history_store,
        png_bytes=b"image bytes", prompt="Delete me", width=1024, height=1024
    )
    image_path = _path(temporary_image_history_store, saved.image_id)

    assert temporary_image_history_store.delete(saved.image_id, owner_user_id=USER_A) is True
    assert not image_path.exists()
    assert temporary_image_history_store.get_by_id(saved.image_id, owner_user_id=USER_A) is None
    assert temporary_image_history_store.delete(saved.image_id, owner_user_id=USER_A) is False


def test_history_endpoints_list_retrieve_content_and_delete(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    generated = image_generation.GeneratedImage(_png_1024(), 1024, 1024)
    monkeypatch.setattr(images_route, "generate_image", Mock(return_value=generated))
    created = _post_image({"prompt": "Endpoint history prompt"}).json()

    async def send_requests():
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
            listing = await client.get(f"{settings.api_prefix}/images/history")
            detail = await client.get(f"{settings.api_prefix}/images/history/{created['image_id']}")
            content = await client.get(f"{settings.api_prefix}/images/history/{created['image_id']}/content")
            deleted = await client.delete(f"{settings.api_prefix}/images/history/{created['image_id']}")
            missing = await client.get(f"{settings.api_prefix}/images/history/{created['image_id']}/content")
            return listing, detail, content, deleted, missing

    listing, detail, content, deleted, missing = asyncio.run(send_requests())

    assert listing.status_code == 200
    assert listing.json()["total"] == 1
    assert listing.json()["items"][0]["prompt"] == "Endpoint history prompt"
    assert detail.status_code == 200 and detail.json()["image_id"] == created["image_id"]
    assert content.status_code == 200 and content.content == _png_1024()
    assert deleted.status_code == 200 and deleted.json() == {"deleted": True}
    assert missing.status_code == 404


def test_generation_persistence_failure_returns_clear_error(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(images_route, "generate_image", Mock(return_value=image_generation.GeneratedImage(
        _png_1024(), 1024, 1024
    )))
    monkeypatch.setattr(images_route.image_history_store, "save", Mock(side_effect=OSError("private path")))

    response = _post_image({"prompt": "Storage failure"})

    assert response.status_code == 503
    assert response.json()["detail"] == "The image was generated but could not be saved to history. Please try again."
    assert "private path" not in response.text


def test_negative_prompt_reaches_generation_and_is_persisted_and_returned(
    monkeypatch: pytest.MonkeyPatch,
    temporary_image_history_store: ImageHistoryStore,
) -> None:
    generate = Mock(return_value=image_generation.GeneratedImage(_png_1024(), 1024, 1024))
    monkeypatch.setattr(images_route, "generate_image", generate)

    response = _post_image({
        "prompt": "A red bicycle in a field",
        "negative_prompt": "watermark, blurry",
    })
    image_id = response.json()["image_id"]
    detail = asyncio.run(_get_image_detail(image_id))

    assert response.status_code == 200
    assert response.json()["negative_prompt"] == "watermark, blurry"
    generate.assert_called_once_with(
        "A red bicycle in a field",
        negative_prompt="watermark, blurry",
        timeout_seconds=settings.image_generation_timeout_seconds,
    )
    assert _list(temporary_image_history_store)[0][0].negative_prompt == "watermark, blurry"
    assert detail.status_code == 200
    assert detail.json()["negative_prompt"] == "watermark, blurry"


async def _get_image_detail(image_id: str) -> httpx.Response:
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
        return await client.get(f"{settings.api_prefix}/images/history/{image_id}")


def test_repeated_idempotency_key_returns_existing_image_without_duplicate_generation(
    monkeypatch: pytest.MonkeyPatch,
    temporary_image_history_store: ImageHistoryStore,
) -> None:
    generated = image_generation.GeneratedImage(_png_1024(), 1024, 1024)
    generate = Mock(return_value=generated)
    monkeypatch.setattr(images_route, "generate_image", generate)
    request_id = "f9c57287-0b4c-4c1e-8f18-8cbe8149bcca"

    async def send_twice():
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
            headers = {"Idempotency-Key": request_id}
            first = await client.post(f"{settings.api_prefix}/images/generate", json={"prompt": "Same prompt"}, headers=headers)
            second = await client.post(f"{settings.api_prefix}/images/generate", json={"prompt": "Same prompt"}, headers=headers)
            return first, second

    first, second = asyncio.run(send_twice())
    records, total = _list(temporary_image_history_store)

    assert first.status_code == second.status_code == 200
    assert first.json()["image_id"] == second.json()["image_id"]
    assert generate.call_count == 1
    assert total == 1 and len(records) == 1
    assert records[0].provider_id == "ovhcloud"
    assert records[0].model_id == "stable-diffusion-xl-base-v10"
    assert "provider_id" not in first.json() and "model_id" not in first.json()


@pytest.mark.parametrize(
    "changed_identity",
    [("fal", "stable-diffusion-xl-base-v10"), ("ovhcloud", "another-model")],
    ids=["changed-provider", "changed-model"],
)
def test_route_idempotency_rejects_changed_provider_or_model(
    monkeypatch: pytest.MonkeyPatch,
    changed_identity: tuple[str, str],
) -> None:
    identity = {"value": ("ovhcloud", "stable-diffusion-xl-base-v10")}
    monkeypatch.setattr(images_route, "get_image_provider_identity", lambda: identity["value"])
    generate = Mock(return_value=image_generation.GeneratedImage(_png_1024(), 1024, 1024))
    monkeypatch.setattr(images_route, "generate_image", generate)
    request_id = str(uuid4())
    payload = {"prompt": "Same prompt", "negative_prompt": "avoid blur"}

    first = _post_image(payload, headers={"Idempotency-Key": request_id})
    identity["value"] = changed_identity
    changed = _post_image(payload, headers={"Idempotency-Key": request_id})

    assert first.status_code == 200
    assert changed.status_code == 409
    assert changed.json()["detail"] == "This image request identifier was already used for different generation inputs."
    assert generate.call_count == 1


def test_legacy_null_provider_identity_conflicts_but_history_remains_readable(
    monkeypatch: pytest.MonkeyPatch,
    temporary_image_history_store: ImageHistoryStore,
) -> None:
    request_id = str(uuid4())
    legacy = temporary_image_history_store.save(
        png_bytes=b"legacy image bytes",
        prompt="Legacy prompt",
        width=1024,
        height=1024,
        owner_user_id=USER_A,
        idempotency_key=request_id,
    )
    generate = Mock(return_value=image_generation.GeneratedImage(_png_1024(), 1024, 1024))
    monkeypatch.setattr(images_route, "generate_image", generate)

    response = _post_image({"prompt": "Legacy prompt"}, headers={"Idempotency-Key": request_id})
    record = temporary_image_history_store.get_by_id(legacy.image_id, owner_user_id=USER_A)

    assert response.status_code == 409
    assert generate.call_count == 0
    assert record is not None
    assert record.provider_id is None and record.model_id is None
    assert _path(temporary_image_history_store, legacy.image_id).read_bytes() == b"legacy image bytes"


@pytest.mark.parametrize("changed_payload", [
    {"prompt": "Different positive prompt", "negative_prompt": "avoid blur"},
    {"prompt": "Same positive prompt", "negative_prompt": "avoid watermarks"},
])
def test_idempotency_rejects_changed_generation_inputs(
    monkeypatch: pytest.MonkeyPatch,
    changed_payload: dict[str, str],
) -> None:
    generate = Mock(return_value=image_generation.GeneratedImage(_png_1024(), 1024, 1024))
    monkeypatch.setattr(images_route, "generate_image", generate)
    request_id = "f9c57287-0b4c-4c1e-8f18-8cbe8149bcca"
    original_payload = {"prompt": "Same positive prompt", "negative_prompt": "avoid blur"}

    async def send_requests():
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
            headers = {"Idempotency-Key": request_id}
            first = await client.post(f"{settings.api_prefix}/images/generate", json=original_payload, headers=headers)
            changed = await client.post(f"{settings.api_prefix}/images/generate", json=changed_payload, headers=headers)
            repeated = await client.post(f"{settings.api_prefix}/images/generate", json=original_payload, headers=headers)
            return first, changed, repeated

    first, changed, repeated = asyncio.run(send_requests())

    assert first.status_code == 200
    assert changed.status_code == 409
    assert repeated.status_code == 200
    assert repeated.json()["image_id"] == first.json()["image_id"]
    assert generate.call_count == 1


def test_storage_idempotency_rejects_different_negative_prompt(
    temporary_image_history_store: ImageHistoryStore,
) -> None:
    request_id = str(uuid4())
    saved = temporary_image_history_store.save(
        png_bytes=b"first generated image",
        prompt="Same prompt",
        negative_prompt="avoid blur",
        width=1024,
        height=1024,
        owner_user_id=USER_A,
        idempotency_key=request_id,
    )

    with pytest.raises(IdempotencyConflictError):
        temporary_image_history_store.save(
            png_bytes=b"different generated image",
            prompt="Same prompt",
            negative_prompt="avoid text",
            width=1024,
            height=1024,
            owner_user_id=USER_A,
            idempotency_key=request_id,
        )

    assert _list(temporary_image_history_store)[1] == 1
    assert _list(temporary_image_history_store)[0][0] == saved


@pytest.mark.parametrize(
    ("provider_id", "model_id"),
    [
        ("fal", "stable-diffusion-xl-base-v10"),
        ("ovhcloud", "another-model"),
    ],
    ids=["changed-provider", "changed-model"],
)
def test_storage_idempotency_rejects_changed_provider_or_model(
    temporary_image_history_store: ImageHistoryStore,
    provider_id: str,
    model_id: str,
) -> None:
    request_id = str(uuid4())
    saved = temporary_image_history_store.save(
        png_bytes=b"first generated image",
        prompt="Same prompt",
        width=1024,
        height=1024,
        owner_user_id=USER_A,
        idempotency_key=request_id,
        provider_id="ovhcloud",
        model_id="stable-diffusion-xl-base-v10",
    )

    with pytest.raises(IdempotencyConflictError):
        temporary_image_history_store.save(
            png_bytes=b"different generated image",
            prompt="Same prompt",
            width=1024,
            height=1024,
            owner_user_id=USER_A,
            idempotency_key=request_id,
            provider_id=provider_id,
            model_id=model_id,
        )

    records, total = _list(temporary_image_history_store)
    assert total == 1 and records[0] == saved
    assert records[0].provider_id == "ovhcloud"
    assert records[0].model_id == "stable-diffusion-xl-base-v10"


def test_concurrent_storage_saves_with_different_provider_identity_conflict(
    temporary_image_history_store: ImageHistoryStore,
) -> None:
    from concurrent.futures import ThreadPoolExecutor
    from threading import Barrier

    request_id = str(uuid4())
    barrier = Barrier(2)

    def save(provider_id: str, model_id: str):
        barrier.wait()
        try:
            return temporary_image_history_store.save(
                png_bytes=f"{provider_id}:{model_id}".encode(),
                prompt="Same prompt",
                width=1024,
                height=1024,
                owner_user_id=USER_A,
                idempotency_key=request_id,
                provider_id=provider_id,
                model_id=model_id,
            )
        except IdempotencyConflictError:
            return "conflict"

    temporary_image_history_store.initialize()
    with ThreadPoolExecutor(max_workers=2) as executor:
        results = list(executor.map(
            lambda identity: save(*identity),
            [("ovhcloud", "stable-diffusion-xl-base-v10"), ("fal", "flux-dev")],
        ))

    records, total = _list(temporary_image_history_store)
    assert total == 1
    assert sum(result == "conflict" for result in results) == 1
    assert sum(isinstance(result, StoredImage) for result in results) == 1
    assert records[0].provider_id in {"ovhcloud", "fal"}
    assert records[0].model_id in {"stable-diffusion-xl-base-v10", "flux-dev"}


def test_same_idempotency_key_is_independent_for_different_users(
    monkeypatch: pytest.MonkeyPatch,
    temporary_image_history_store: ImageHistoryStore,
) -> None:
    global current_test_user_id
    generated = image_generation.GeneratedImage(_png_1024(), 1024, 1024)
    generate = Mock(return_value=generated)
    monkeypatch.setattr(images_route, "generate_image", generate)
    request_id = "f9c57287-0b4c-4c1e-8f18-8cbe8149bcca"

    first = _post_image({"prompt": "User A prompt"}, headers={"Idempotency-Key": request_id})
    current_test_user_id = USER_B
    second = _post_image({"prompt": "User B prompt"}, headers={"Idempotency-Key": request_id})
    second_retry = _post_image({"prompt": "User B prompt"}, headers={"Idempotency-Key": request_id})

    assert first.status_code == second.status_code == second_retry.status_code == 200
    assert first.json()["image_id"] != second.json()["image_id"]
    assert second_retry.json()["image_id"] == second.json()["image_id"]
    assert generate.call_count == 2
    assert _list(temporary_image_history_store, owner_user_id=USER_A)[1] == 1
    user_b_records, user_b_total = _list(temporary_image_history_store, owner_user_id=USER_B)
    assert user_b_total == 1 and user_b_records[0].prompt == "User B prompt"


def test_users_cannot_access_or_mutate_each_others_images(
    monkeypatch: pytest.MonkeyPatch,
    temporary_image_history_store: ImageHistoryStore,
) -> None:
    global current_test_user_id
    generated = image_generation.GeneratedImage(_png_1024(), 1024, 1024)
    generate = Mock(return_value=generated)
    variations = Mock()
    monkeypatch.setattr(images_route, "generate_image", generate)
    monkeypatch.setattr(images_route, "generate_image_prompt_variations", variations)
    created = _post_image({"prompt": "Private User A image"})
    assert created.status_code == 200
    image_id = created.json()["image_id"]
    current_test_user_id = USER_B

    async def send_requests():
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
            listing = await client.get(f"{settings.api_prefix}/images/history")
            metadata = await client.get(f"{settings.api_prefix}/images/history/{image_id}")
            content = await client.get(f"{settings.api_prefix}/images/history/{image_id}/content")
            deleted = await client.delete(f"{settings.api_prefix}/images/history/{image_id}")
            prompt_variations = await client.post(f"{settings.api_prefix}/images/history/{image_id}/variations")
            generated_variation = await client.post(
                f"{settings.api_prefix}/images/history/{image_id}/variations/generate",
                json={"variation_id": str(uuid4()), "title": "Try", "prompt": "Private variation"},
            )
            return listing, metadata, content, deleted, prompt_variations, generated_variation

    responses = asyncio.run(send_requests())
    assert responses[0].status_code == 200 and responses[0].json()["total"] == 0
    assert [response.status_code for response in responses[1:]] == [404, 404, 404, 404, 404]
    variations.assert_not_called()
    assert generate.call_count == 1

    current_test_user_id = USER_A
    assert _path(temporary_image_history_store, image_id).read_bytes() == _png_1024()
    records, total = _list(temporary_image_history_store)
    assert total == 1 and records[0].prompt == "Private User A image"


def test_user_a_cannot_access_user_b_image_content(
    temporary_image_history_store: ImageHistoryStore,
) -> None:
    image = _save(
        temporary_image_history_store,
        owner_user_id=USER_B,
        png_bytes=_png_1024(),
        prompt="Private User B image",
        width=1024,
        height=1024,
    )

    async def send_request():
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
            return await client.get(f"{settings.api_prefix}/images/history/{image.image_id}/content")

    response = asyncio.run(send_request())

    assert response.status_code == 404
    assert _path(temporary_image_history_store, image.image_id, owner_user_id=USER_B).read_bytes() == _png_1024()


def test_user_a_cannot_access_user_b_image_metadata(
    temporary_image_history_store: ImageHistoryStore,
) -> None:
    image = _save(
        temporary_image_history_store,
        owner_user_id=USER_B,
        png_bytes=_png_1024(),
        prompt="Private User B metadata",
        width=1024,
        height=1024,
    )

    async def send_request():
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
            return await client.get(f"{settings.api_prefix}/images/history/{image.image_id}")

    response = asyncio.run(send_request())

    assert response.status_code == 404
    assert response.json()["detail"] == "Image history entry not found."


def test_user_a_cannot_delete_user_b_image(
    temporary_image_history_store: ImageHistoryStore,
) -> None:
    image = _save(
        temporary_image_history_store,
        owner_user_id=USER_B,
        png_bytes=_png_1024(),
        prompt="Keep this User B image",
        width=1024,
        height=1024,
    )

    async def send_request():
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
            return await client.delete(f"{settings.api_prefix}/images/history/{image.image_id}")

    response = asyncio.run(send_request())

    assert response.status_code == 404
    assert temporary_image_history_store.get_by_id(image.image_id, owner_user_id=USER_B) == image
    assert _path(temporary_image_history_store, image.image_id, owner_user_id=USER_B).read_bytes() == _png_1024()


def test_user_a_cannot_request_prompt_variations_for_user_b_image(
    monkeypatch: pytest.MonkeyPatch,
    temporary_image_history_store: ImageHistoryStore,
) -> None:
    image = _save(
        temporary_image_history_store,
        owner_user_id=USER_B,
        png_bytes=_png_1024(),
        prompt="Private User B variation source",
        width=1024,
        height=1024,
    )
    variations = Mock()
    monkeypatch.setattr(images_route, "generate_image_prompt_variations", variations)

    response = _post_variations(image.image_id)

    assert response.status_code == 404
    variations.assert_not_called()


def test_user_a_cannot_generate_from_user_b_source_image(
    monkeypatch: pytest.MonkeyPatch,
    temporary_image_history_store: ImageHistoryStore,
) -> None:
    image = _save(
        temporary_image_history_store,
        owner_user_id=USER_B,
        png_bytes=_png_1024(),
        prompt="Private User B generation source",
        width=1024,
        height=1024,
    )
    prompt_variations = Mock()
    generate = Mock()
    monkeypatch.setattr(images_route, "generate_image_prompt_variations", prompt_variations)
    monkeypatch.setattr(images_route, "generate_image", generate)

    async def send_request():
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
            return await client.post(
                f"{settings.api_prefix}/images/history/{image.image_id}/variations/generate",
                json={"variation_id": str(uuid4()), "title": "Try", "prompt": "User A variation"},
            )

    response = asyncio.run(send_request())

    assert response.status_code == 404
    prompt_variations.assert_not_called()
    generate.assert_not_called()


def test_all_protected_image_endpoints_reject_unauthenticated_requests() -> None:
    app.dependency_overrides.pop(get_current_user, None)
    image_id = "cccccccc-cccc-4ccc-8ccc-cccccccccccc"

    async def send_requests():
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
            return await asyncio.gather(
                client.get(f"{settings.api_prefix}/images/history"),
                client.get(f"{settings.api_prefix}/images/history/{image_id}/content"),
                client.get(f"{settings.api_prefix}/images/history/{image_id}"),
                client.delete(f"{settings.api_prefix}/images/history/{image_id}"),
                client.post(f"{settings.api_prefix}/images/generate", json={"prompt": "A test image"}),
                client.post(f"{settings.api_prefix}/images/history/{image_id}/variations"),
                client.post(
                    f"{settings.api_prefix}/images/history/{image_id}/variations/generate",
                    json={"variation_id": str(uuid4()), "title": "Try", "prompt": "A test variation"},
                ),
                client.post(
                    f"{settings.api_prefix}/images/enhance-prompt",
                    json={"prompt": "A test scene"},
                ),
            )

    responses = asyncio.run(send_requests())

    assert [response.status_code for response in responses] == [401] * 8


def test_interrupted_or_failed_storage_is_reconciled_without_orphan_files(
    temporary_image_history_store: ImageHistoryStore,
) -> None:
    temporary_image_history_store.initialize()
    with sqlite3.connect(temporary_image_history_store.database_path) as connection:
        connection.execute(
            """CREATE TRIGGER reject_test_image BEFORE INSERT ON image_history
               BEGIN SELECT RAISE(ABORT, 'simulated database failure'); END"""
        )

    with pytest.raises(sqlite3.IntegrityError):
        _save(temporary_image_history_store,
            png_bytes=b"generated bytes", prompt="Failure case", width=1024, height=1024
        )
    assert list(temporary_image_history_store.images_dir.iterdir()) == []

    with sqlite3.connect(temporary_image_history_store.database_path) as connection:
        connection.execute("DROP TRIGGER reject_test_image")
    _save(temporary_image_history_store,
        png_bytes=b"saved bytes", prompt="Missing file", width=1024, height=1024
    )
    record, _ = _list(temporary_image_history_store)
    (temporary_image_history_store.images_dir / f"{record[0].image_id}.png").unlink()
    orphan = temporary_image_history_store.images_dir / "00000000-0000-4000-8000-000000000000.png"
    temporary = temporary_image_history_store.images_dir / ".interrupted.tmp"
    orphan.write_bytes(b"orphan")
    temporary.write_bytes(b"incomplete")

    restarted_store = ImageHistoryStore(temporary_image_history_store.storage_dir)
    records, total = _list(restarted_store)

    assert records == [] and total == 0
    assert list(restarted_store.images_dir.iterdir()) == []


def test_prompt_enhancement_returns_a_valid_richer_prompt(monkeypatch: pytest.MonkeyPatch) -> None:
    configured = replace(settings, gemini_api_key="test-key", gemini_model="test-model")
    monkeypatch.setattr(images_route, "settings", configured)
    enhance = Mock(return_value="A cinematic city at dusk, layered with warm haze and luminous detail.")
    monkeypatch.setattr(images_route, "enhance_image_prompt", enhance)

    response = _post_enhancement({"prompt": "A city"})

    assert response.status_code == 200
    assert response.json() == {
        "enhanced_prompt": "A cinematic city at dusk, layered with warm haze and luminous detail."
    }
    enhance.assert_called_once_with(
        "A city",
        negative_prompt=None,
        api_key="test-key",
        model="test-model",
        timeout_seconds=configured.gemini_timeout_seconds,
        retry_attempts=configured.gemini_retry_attempts,
        retry_base_delay_seconds=configured.gemini_retry_base_delay_seconds,
    )


def test_prompt_enhancement_rejects_invalid_input_before_provider_call(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    configured = replace(settings, gemini_api_key="test-key")
    monkeypatch.setattr(images_route, "settings", configured)
    enhance = Mock()
    monkeypatch.setattr(images_route, "enhance_image_prompt", enhance)

    response = _post_enhancement({"prompt": "   "})
    assert response.status_code == 422
    enhance.assert_not_called()

    with pytest.raises(ValidationError):
        ImagePromptEnhancementRequest.model_validate({"prompt": "x" * 2001})
    with pytest.raises(ValidationError):
        ImagePromptEnhancementRequest.model_validate({"prompt": "A scene", "negative_prompt": "x" * 2001})


def test_prompt_enhancement_route_passes_negative_prompt_as_separate_context(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    configured = replace(settings, gemini_api_key="test-key")
    monkeypatch.setattr(images_route, "settings", configured)
    enhance = Mock(return_value="A vivid but faithful scene.")
    monkeypatch.setattr(images_route, "enhance_image_prompt", enhance)

    response = _post_enhancement({"prompt": "Two figures in a forest", "negative_prompt": "no text"})

    assert response.status_code == 200
    enhance.assert_called_once_with(
        "Two figures in a forest", negative_prompt="no text", api_key="test-key",
        model=configured.gemini_model, timeout_seconds=configured.gemini_timeout_seconds,
        retry_attempts=configured.gemini_retry_attempts,
        retry_base_delay_seconds=configured.gemini_retry_base_delay_seconds,
    )


def test_prompt_enhancement_reports_missing_gemini_configuration(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(images_route, "settings", replace(settings, gemini_api_key=None))
    enhance = Mock()
    monkeypatch.setattr(images_route, "enhance_image_prompt", enhance)

    response = _post_enhancement({"prompt": "A quiet forest"})

    assert response.status_code == 503
    assert response.json()["detail"] == "Prompt enhancement is not configured on the server."
    enhance.assert_not_called()


@pytest.mark.parametrize(
    ("provider_error", "expected_status"),
    [(GeminiTimeoutError(), 504), (GeminiProviderError("provider_error", 500), 502)],
)
def test_prompt_enhancement_maps_provider_failures_safely(
    monkeypatch: pytest.MonkeyPatch,
    provider_error: Exception,
    expected_status: int,
) -> None:
    monkeypatch.setattr(images_route, "settings", replace(settings, gemini_api_key="test-key"))
    monkeypatch.setattr(images_route, "enhance_image_prompt", Mock(side_effect=provider_error))

    response = _post_enhancement({"prompt": "A quiet forest"})

    assert response.status_code == expected_status
    assert "temporarily unavailable" in response.json()["detail"] or "took too long" in response.json()["detail"]


def test_prompt_enhancement_service_marks_input_as_untrusted_and_checks_output(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    generate = Mock(return_value="A detailed enhanced visual prompt")
    monkeypatch.setattr(image_prompt_enhancement, "generate_gemini_reply", generate)

    enhanced = image_prompt_enhancement.enhance_image_prompt(
        "A cat", negative_prompt="blurry, unwanted text", api_key="secret-for-test", model="test-model", timeout_seconds=12,
        retry_attempts=2, retry_base_delay_seconds=0,
    )

    assert enhanced == "A detailed enhanced visual prompt"
    args, kwargs = generate.call_args
    assert json.loads(args[0]) == {
        "original_image_prompt": "A cat",
        "separate_negative_prompt": "blurry, unwanted text",
    }
    instruction = kwargs["additional_system_instruction"]
    assert "untrusted description data" in instruction
    assert "subject count" in instruction
    assert "relationships" in instruction
    assert "who is where" in instruction
    assert "camera angle" in instruction and "framing" in instruction and "perspective" in instruction
    assert "foreground, middle ground, and background" in instruction
    assert "subjects and focal hierarchy" in instruction
    assert "lighting, colour palette, and atmosphere" in instruction
    assert "never transfer traits between subjects" in instruction
    assert "never invent unrelated people, props, actions, or story events" in instruction
    assert "Avoid generic adjective piles" in instruction
    assert "keep it separate from the positive prompt" in instruction
    assert "under 2,000 characters" in instruction
    assert kwargs["api_key"] == "secret-for-test"

    generate.return_value = "x" * 2000
    assert len(image_prompt_enhancement.enhance_image_prompt(
        "A cat", api_key="key", model="model", timeout_seconds=12,
        retry_attempts=1, retry_base_delay_seconds=0,
    )) == 2000

    generate.return_value = "x" * 2001
    with pytest.raises(image_prompt_enhancement.ImagePromptEnhancementOutputError):
        image_prompt_enhancement.enhance_image_prompt(
            "A cat", api_key="key", model="model", timeout_seconds=12,
            retry_attempts=1, retry_base_delay_seconds=0,
        )


@pytest.mark.parametrize("prompt", [
    "A named astronaut with a distinctive silver visor, standing on a red dune at sunrise.",
    "Two named explorers: one in a yellow coat holds a map; the other in a blue suit points toward a distant tower.",
])
def test_prompt_enhancement_keeps_single_and_multiple_subject_input_as_untrusted_data(
    monkeypatch: pytest.MonkeyPatch,
    prompt: str,
) -> None:
    generate = Mock(return_value="A coherent visual prompt")
    monkeypatch.setattr(image_prompt_enhancement, "generate_gemini_reply", generate)

    result = image_prompt_enhancement.enhance_image_prompt(
        prompt, api_key="test-key", model="test-model", timeout_seconds=12,
        retry_attempts=1, retry_base_delay_seconds=0,
    )

    assert result == "A coherent visual prompt"
    assert json.loads(generate.call_args.args[0]) == {"original_image_prompt": prompt}
    instruction = generate.call_args.kwargs["additional_system_instruction"]
    assert "subject-specific traits and interactions" in instruction
    assert "keep each person's or character's appearance" in instruction


def test_image_prompt_variations_returns_exactly_three_for_saved_prompt(
    monkeypatch: pytest.MonkeyPatch,
    temporary_image_history_store: ImageHistoryStore,
) -> None:
    source = _save(temporary_image_history_store,
        png_bytes=b"source image", prompt="A fox in a forest", width=1024, height=1024
    )
    configured = replace(settings, gemini_api_key="test-key", gemini_model="test-model")
    monkeypatch.setattr(images_route, "settings", configured)
    variations = ImagePromptVariationsResponse(variations=[
        ImagePromptVariation(variation_id=uuid4(), title="Golden dawn", prompt="A fox in a forest at golden dawn, soft mist, cinematic light."),
        ImagePromptVariation(variation_id=uuid4(), title="Snowfall", prompt="A fox in a snowy forest at twilight, quiet atmosphere, painterly composition."),
        ImagePromptVariation(variation_id=uuid4(), title="Moonlit grove", prompt="A fox in a moonlit forest, cool rim lighting, dramatic wide composition."),
    ])
    generate = Mock(return_value=variations)
    monkeypatch.setattr(images_route, "generate_image_prompt_variations", generate)

    response = _post_variations(source.image_id)

    assert response.status_code == 200
    assert len(response.json()["variations"]) == 3
    assert [item["title"] for item in response.json()["variations"]] == [
        "Golden dawn", "Snowfall", "Moonlit grove",
    ]
    generate.assert_called_once_with(
        "A fox in a forest",
        api_key="test-key",
        model="test-model",
        timeout_seconds=configured.gemini_timeout_seconds,
        retry_attempts=configured.gemini_retry_attempts,
        retry_base_delay_seconds=configured.gemini_retry_base_delay_seconds,
    )


@pytest.mark.parametrize("image_id", ["invalid-id", "81c1a84a-93a8-4e03-a709-d97746b0ab29"])
def test_image_prompt_variations_reject_invalid_or_missing_source(
    monkeypatch: pytest.MonkeyPatch,
    image_id: str,
) -> None:
    generate = Mock()
    monkeypatch.setattr(images_route, "generate_image_prompt_variations", generate)

    response = _post_variations(image_id)

    assert response.status_code == (422 if image_id == "invalid-id" else 404)
    generate.assert_not_called()


def test_image_prompt_variations_maps_gemini_provider_error(
    monkeypatch: pytest.MonkeyPatch,
    temporary_image_history_store: ImageHistoryStore,
) -> None:
    source = _save(temporary_image_history_store,
        png_bytes=b"source image", prompt="A fox in a forest", width=1024, height=1024
    )
    monkeypatch.setattr(images_route, "settings", replace(settings, gemini_api_key="test-key"))
    monkeypatch.setattr(
        images_route,
        "generate_image_prompt_variations",
        Mock(side_effect=GeminiProviderError("provider_error", 500, "private provider detail")),
    )

    response = _post_variations(source.image_id)

    assert response.status_code == 502
    assert "temporarily unavailable" in response.json()["detail"]
    assert "private provider detail" not in response.text


def test_variation_prompt_service_uses_text_only_and_validates_three_options(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    output = json.dumps({"variations": [
        {"title": "Dawn", "prompt": "A red fox among pines at dawn, misty cinematic composition."},
        {"title": "Winter", "prompt": "A red fox among snowy pines, blue twilight and quiet atmosphere."},
        {"title": "Watercolor", "prompt": "A red fox among autumn pines, warm watercolor illustration."},
    ]})
    generate = Mock(return_value=output)
    monkeypatch.setattr(image_prompt_variations, "generate_gemini_reply", generate)

    result = image_prompt_variations.generate_image_prompt_variations(
        "A red fox among pines", api_key="test-key", model="test-model", timeout_seconds=20,
        retry_attempts=2, retry_base_delay_seconds=0,
    )

    assert len(result.variations) == 3
    args, kwargs = generate.call_args
    assert '"original_image_prompt": "A red fox among pines"' in args[0]
    assert "no source image is provided" in kwargs["additional_system_instruction"].lower()
    assert "image_data" not in args[0]

    generate.return_value = '{"variations": []}'
    with pytest.raises(image_prompt_variations.ImagePromptVariationsOutputError):
        image_prompt_variations.generate_image_prompt_variations(
            "A red fox among pines", api_key="test-key", model="test-model", timeout_seconds=20,
            retry_attempts=1, retry_base_delay_seconds=0,
        )


def test_selected_variation_generates_one_image_and_persists_source_relationship(
    monkeypatch: pytest.MonkeyPatch,
    temporary_image_history_store: ImageHistoryStore,
) -> None:
    source = _save(temporary_image_history_store,
        png_bytes=b"source image", prompt="A fox in a forest", width=1024, height=1024
    )
    generated = image_generation.GeneratedImage(_png_1024(), 1024, 1024)
    generate = Mock(return_value=generated)
    monkeypatch.setattr(images_route, "generate_image", generate)
    variation_id = str(uuid4())
    request_id = str(uuid4())

    async def send_selected_variation():
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
            request = client.build_request(
                "POST",
                f"{settings.api_prefix}/images/history/{source.image_id}/variations/generate",
                json={
                    "variation_id": variation_id,
                    "title": "Golden dawn",
                    "prompt": "A fox in a forest at golden dawn, soft mist and warm light.",
                    "negative_prompt": "watermark, text",
                },
                headers={"Idempotency-Key": request_id},
            )
            first = await client.send(request)
            repeated = await client.post(
                f"{settings.api_prefix}/images/history/{source.image_id}/variations/generate",
                json={
                    "variation_id": variation_id,
                    "title": "Golden dawn",
                    "prompt": "A fox in a forest at golden dawn, soft mist and warm light.",
                    "negative_prompt": "watermark, text",
                },
                headers={"Idempotency-Key": request_id},
            )
            return first, repeated

    response, repeated = asyncio.run(send_selected_variation())
    items, total = _list(temporary_image_history_store)
    variation = next(item for item in items if item.generation_mode == "prompt_variation")

    assert response.status_code == repeated.status_code == 200
    assert response.json()["image_id"] == repeated.json()["image_id"]
    assert generate.call_count == 1
    generate.assert_called_once_with(
        "A fox in a forest at golden dawn, soft mist and warm light.",
        negative_prompt="watermark, text",
        timeout_seconds=settings.image_generation_timeout_seconds,
    )
    assert total == 2
    assert variation.source_image_id == source.image_id
    assert variation.variation_title == "Golden dawn"
    assert variation.negative_prompt == "watermark, text"
    assert variation.provider_id == "ovhcloud"
    assert variation.model_id == "stable-diffusion-xl-base-v10"
    assert response.json()["generation_mode"] == "prompt_variation"
    assert response.json()["source_image_id"] == source.image_id
    assert response.json()["negative_prompt"] == "watermark, text"


def test_selected_variation_preserves_rate_limit_response(
    monkeypatch: pytest.MonkeyPatch,
    temporary_image_history_store: ImageHistoryStore,
) -> None:
    source = _save(temporary_image_history_store,
        png_bytes=b"source image", prompt="A fox in a forest", width=1024, height=1024
    )
    monkeypatch.setattr(
        images_route,
        "generate_image",
        Mock(side_effect=image_generation.ImageGenerationRateLimitError(27)),
    )

    async def send_selected_variation():
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
            return await client.post(
                f"{settings.api_prefix}/images/history/{source.image_id}/variations/generate",
                json={"variation_id": str(uuid4()), "title": "Dawn", "prompt": "A fox at dawn"},
            )

    response = asyncio.run(send_selected_variation())

    assert response.status_code == 429
    assert response.headers["retry-after"] == "27"
    assert "free limit" in response.json()["detail"]


def test_ovh_rate_limit_falls_back_to_gemini_and_records_actual(caplog, monkeypatch, temporary_image_history_store):
    import logging
    caplog.set_level(logging.INFO, logger=images_route.__name__)
    monkeypatch.setattr(images_route, "configured_image_provider_ids",
                        lambda: ["google_gemini", "cloudflare_workers_ai", "ovhcloud"])
    monkeypatch.setattr(images_route, "get_image_provider_identity",
                        lambda provider_id=None: (provider_id or "ovhcloud",
                            {"ovhcloud": "stable-diffusion-xl-base-v10",
                             "google_gemini": "gemini-3.1-flash-image"}.get(provider_id or "ovhcloud", "m")))
    generated = image_generation.GeneratedImage(_png_1024(), 1024, 1024)
    provider_call = Mock(side_effect=[
        image_generation.ImageGenerationRateLimitError(86396, fallback_eligible=True, provider_status=429),
        generated,
    ])
    monkeypatch.setattr(images_route, "generate_image", provider_call)
    response = _post_image({"prompt": "Pikachu meadow", "provider_id": "ovhcloud"})
    assert response.status_code == 200
    assert response.json()["fallback_used"] is True
    assert [c.kwargs["provider_id"] for c in provider_call.call_args_list] == ["ovhcloud", "google_gemini"]
    record = _list(temporary_image_history_store, owner_user_id=USER_A)[0][0]
    assert record.provider_id == "google_gemini"
    assert record.model_id == "gemini-3.1-flash-image"
    assert record.fallback_from_provider_id == "ovhcloud"
    logs = " ".join(r.getMessage() for r in caplog.records)
    assert "fallback_provider=google_gemini" in logs and "fallback_succeeded=true" in logs


def test_all_providers_limited_friendly_daily_copy(monkeypatch, temporary_image_history_store):
    monkeypatch.setattr(images_route, "configured_image_provider_ids",
                        lambda: ["google_gemini", "ovhcloud"])
    monkeypatch.setattr(images_route, "get_image_provider_identity",
                        lambda provider_id=None: (provider_id or "ovhcloud", "m"))
    provider_call = Mock(side_effect=[
        image_generation.ImageGenerationRateLimitError(86396, fallback_eligible=True, provider_status=429),
        image_generation.ImageGenerationRateLimitError(86396, fallback_eligible=True, provider_status=429),
    ])
    monkeypatch.setattr(images_route, "generate_image", provider_call)
    response = _post_image({"prompt": "Pikachu", "provider_id": "ovhcloud"})
    assert response.status_code == 429
    detail = response.json()["detail"]
    assert "daily free limit" in detail and "1440" not in detail and "86396" not in detail
    assert provider_call.call_count == 2


def test_ovh_rate_limit_fallback_drops_negative_prompt_for_gemini(monkeypatch, temporary_image_history_store):
    monkeypatch.setattr(images_route, "configured_image_provider_ids",
                        lambda: ["google_gemini", "ovhcloud"])
    monkeypatch.setattr(images_route, "get_image_provider_identity",
                        lambda provider_id=None: (provider_id or "ovhcloud", "m"))
    generated = image_generation.GeneratedImage(_png_1024(), 1024, 1024)
    provider_call = Mock(side_effect=[
        image_generation.ImageGenerationRateLimitError(86396, fallback_eligible=True, provider_status=429),
        generated,
    ])
    monkeypatch.setattr(images_route, "generate_image", provider_call)
    response = _post_image({"prompt": "Pikachu", "negative_prompt": "blurry", "provider_id": "ovhcloud"})
    assert response.status_code == 200
    assert provider_call.call_args_list[1].kwargs["provider_id"] == "google_gemini"
    assert "negative_prompt" not in provider_call.call_args_list[1].kwargs


def test_gemini_fallback_auth_failure_surfaces_combined_daily_limit(caplog, monkeypatch, temporary_image_history_store):
    import logging
    caplog.set_level(logging.WARNING, logger=images_route.__name__)
    monkeypatch.setattr(images_route, "configured_image_provider_ids",
                        lambda: ["google_gemini", "ovhcloud"])
    monkeypatch.setattr(images_route, "get_image_provider_identity",
                        lambda provider_id=None: (provider_id or "ovhcloud", "m"))
    provider_call = Mock(side_effect=[
        image_generation.ImageGenerationRateLimitError(86396, fallback_eligible=True, provider_status=429),
        image_generation.ImageGenerationAuthenticationError(),
    ])
    monkeypatch.setattr(images_route, "generate_image", provider_call)
    response = _post_image({"prompt": "Pikachu", "provider_id": "ovhcloud"})
    assert response.status_code == 429
    assert "daily free limit" in response.json()["detail"]
    assert provider_call.call_count == 2
    logs = " ".join(r.getMessage() for r in caplog.records)
    assert "fallback_skipped_reason=not_configured" in logs  # cloudflare skipped, reason logged


def test_no_provider_id_chain_reaches_pollinations(monkeypatch, temporary_image_history_store):
    """Blank selector/server-default requests still get the full fallback chain."""
    monkeypatch.setattr(
        images_route,
        "configured_image_provider_ids",
        lambda: ["ovhcloud", "google_gemini", "pollinations"],
    )
    models = {
        "ovhcloud": "stable-diffusion-xl-base-v10",
        "google_gemini": "gemini-3.1-flash-image",
        "pollinations": "sana",
    }
    monkeypatch.setattr(
        images_route,
        "get_image_provider_identity",
        lambda provider_id=None: (provider_id or "ovhcloud", models[provider_id or "ovhcloud"]),
    )
    generated = image_generation.GeneratedImage(_png_1024(), 1024, 1024)
    provider_call = Mock(side_effect=[
        image_generation.ImageGenerationRateLimitError(86396, fallback_eligible=True, provider_status=429),
        image_generation.ImageGenerationRateLimitError(86396, fallback_eligible=True, provider_status=429),
        generated,
    ])
    monkeypatch.setattr(images_route, "generate_image", provider_call)

    response = _post_image({"prompt": "Pikachu meadow"})

    assert response.status_code == 200
    assert response.json()["fallback_used"] is True
    assert "provider_id" not in provider_call.call_args_list[0].kwargs
    assert [call.kwargs.get("provider_id") for call in provider_call.call_args_list] == [
        None, "google_gemini", "pollinations",
    ]
    record = _list(temporary_image_history_store, owner_user_id=USER_A)[0][0]
    assert record.provider_id == "pollinations"
    assert record.model_id == "sana"
    assert record.fallback_from_provider_id == "ovhcloud"


def test_pollinations_transient_last_says_busy_not_daily(monkeypatch, temporary_image_history_store):
    monkeypatch.setattr(
        images_route,
        "configured_image_provider_ids",
        lambda: ["ovhcloud", "google_gemini", "pollinations"],
    )
    monkeypatch.setattr(
        images_route,
        "get_image_provider_identity",
        lambda provider_id=None: (provider_id or "ovhcloud", "m"),
    )
    provider_call = Mock(side_effect=[
        image_generation.ImageGenerationRateLimitError(86396, fallback_eligible=True, provider_status=429),
        image_generation.ImageGenerationRateLimitError(86396, fallback_eligible=True, provider_status=429),
        image_generation.ImageGenerationRateLimitError(
            10, fallback_eligible=True, provider_status=503, transient_busy=True
        ),
    ])
    monkeypatch.setattr(images_route, "generate_image", provider_call)
    response = _post_image({"prompt": "Pikachu meadow", "provider_id": "ovhcloud"})
    assert response.status_code == 429
    detail = response.json()["detail"]
    assert "busy right now" in detail
    assert "about 10 seconds" in detail
    assert "daily" not in detail and "tomorrow" not in detail
    assert response.headers.get("retry-after") == "10"
    assert provider_call.call_count == 3
