"""Authenticated image-generation endpoints routed through configured providers."""

from pathlib import Path
import hashlib
import json
import logging
import sqlite3
from uuid import UUID

from fastapi import APIRouter, Depends, Header, HTTPException, Query, status
from fastapi.responses import FileResponse

from app.core.config import settings
from app.core.dependencies import get_current_user
from app.core.rate_limiting import enforce_user_rate_limit
from app.core.supabase_auth import VerifiedUser
from app.schemas.images import (
    ImageDeleteResponse,
    ImageGenerationRequest,
    ImageGenerationResponse,
    ImageHistoryItem,
    ImageHistoryResponse,
    ImagePromptEnhancementRequest,
    ImagePromptEnhancementResponse,
    ImagePromptVariationsResponse,
    ImageProviderRegistryResponse,
    ImageVariationGenerationRequest,
)
from app.services.gemini_chat import GeminiProviderError, GeminiTimeoutError
from app.services.image_history import IdempotencyConflictError, image_history_store
from app.services.image_prompt_enhancement import (
    ImagePromptEnhancementOutputError,
    enhance_image_prompt,
)
from app.services.image_prompt_variations import (
    ImagePromptVariationsOutputError,
    generate_image_prompt_variations,
)
from app.services.image_generation import (
    ImageGenerationError,
    ImageGenerationAuthenticationError,
    ImageGenerationDailyQuotaExhaustedError,
    ImageGenerationRateLimitError,
    ImageGenerationTimeoutError,
    ImageGenerationUnavailableError,
    InvalidGeneratedImageError,
    UnsupportedImageGenerationFeatureError,
    generate_image,
    get_image_provider_identity,
)
from app.services.image_providers.factory import (
    ImageProviderConfigurationError,
    configured_image_provider_ids,
    image_provider_options,
)

router = APIRouter()
logger = logging.getLogger(__name__)


@router.get("/images/providers", response_model=ImageProviderRegistryResponse, tags=["images"])
def get_image_providers(
    current_user: VerifiedUser = Depends(get_current_user),
) -> ImageProviderRegistryResponse:
    """List safe server-configured image provider metadata; never expose credentials."""
    providers, default_provider_id = image_provider_options()
    return ImageProviderRegistryResponse(
        providers=providers,
        default_provider_id=default_provider_id,
    )


def _history_item(record) -> ImageHistoryItem:
    return ImageHistoryItem(
        image_id=record.image_id,
        prompt=record.prompt,
        image_url=f"/api/images/history/{record.image_id}/content",
        created_at=record.created_at,
        negative_prompt=record.negative_prompt,
        width=record.width,
        height=record.height,
        status=record.status,
        generation_mode=record.generation_mode,
        source_image_id=record.source_image_id,
        variation_title=record.variation_title,
    )


def _existing_idempotent_response(
    *,
    idempotency_key: UUID,
    current_user: VerifiedUser,
    prompt: str,
    negative_prompt: str | None,
    generation_mode: str,
    source_image_id: str | None,
    variation_title: str | None,
    selected_provider_id: str,
    model_id: str,
) -> ImageGenerationResponse | None:
    existing = image_history_store.get_by_idempotency_key(
        str(idempotency_key), owner_user_id=current_user.user_id
    )
    image_path = image_history_store.get_image_path(
        existing.image_id, owner_user_id=current_user.user_id
    ) if existing else None
    if existing is None or image_path is None:
        return None

    identity_matches = (
        existing.provider_id == selected_provider_id
        and existing.model_id == model_id
        and existing.fallback_from_provider_id is None
    )
    identity_matches = identity_matches or (
        existing.fallback_from_provider_id == selected_provider_id
        and existing.provider_id != selected_provider_id
    )
    if (
        existing.prompt != prompt
        or existing.negative_prompt != negative_prompt
        or existing.generation_mode != generation_mode
        or existing.source_image_id != source_image_id
        or existing.variation_title != variation_title
        or not identity_matches
    ):
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="This image request identifier was already used for different generation inputs.",
        )
    return _generation_response(_stored_image(existing, image_path), existing)


def _generation_request_fingerprint(
    *,
    prompt: str,
    negative_prompt: str | None,
    generation_mode: str,
    source_image_id: str | None,
    variation_title: str | None,
    provider_id: str,
    model_id: str,
) -> str:
    canonical_request = json.dumps(
        {
            "prompt": prompt,
            "negative_prompt": negative_prompt,
            "generation_mode": generation_mode,
            "source_image_id": source_image_id,
            "variation_title": variation_title,
            "provider_id": provider_id,
            "model_id": model_id,
        },
        ensure_ascii=False,
        sort_keys=True,
        separators=(",", ":"),
    ).encode("utf-8")
    return hashlib.sha256(canonical_request).hexdigest()


def _finish_idempotency_reservation_after_failure(
    *,
    current_user: VerifiedUser,
    idempotency_key: UUID | None,
    request_fingerprint: str | None,
    error: ImageGenerationError,
) -> None:
    if idempotency_key is None or request_fingerprint is None:
        return
    definitely_not_generated = isinstance(
        error,
        (UnsupportedImageGenerationFeatureError, ImageGenerationAuthenticationError, ImageGenerationRateLimitError),
    ) or (isinstance(error, ImageGenerationUnavailableError) and not error.outcome_uncertain)
    if getattr(error, "outcome_uncertain", False):
        definitely_not_generated = False
    try:
        if definitely_not_generated:
            image_history_store.release_generation_reservation(
                idempotency_key=str(idempotency_key),
                owner_user_id=current_user.user_id,
                request_fingerprint=request_fingerprint,
            )
        else:
            image_history_store.mark_generation_uncertain(
                idempotency_key=str(idempotency_key),
                owner_user_id=current_user.user_id,
                request_fingerprint=request_fingerprint,
            )
    except (OSError, sqlite3.Error, ValueError):
        # Preserve the provider error. A still-present lease is converted to an
        # uncertain reservation on its next access after the lease expires.
        return


@router.post(
    "/images/enhance-prompt",
    response_model=ImagePromptEnhancementResponse,
    tags=["images"],
)
def post_enhance_image_prompt(
    request: ImagePromptEnhancementRequest,
    current_user: VerifiedUser = Depends(get_current_user),
) -> ImagePromptEnhancementResponse:
    """Improve an image description using the configured Gemini model."""
    enforce_user_rate_limit(
        endpoint="prompt_enhancement",
        user_id=current_user.user_id,
        limit=settings.prompt_enhance_rate_limit_requests,
        window_seconds=settings.prompt_enhance_rate_limit_window_seconds,
    )
    api_key = (settings.gemini_api_key or "").strip()
    if not api_key:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Prompt enhancement is not configured on the server.",
        )
    try:
        enhanced_prompt = enhance_image_prompt(
            request.prompt,
            negative_prompt=request.negative_prompt,
            api_key=api_key,
            model=settings.gemini_model,
            timeout_seconds=settings.gemini_timeout_seconds,
            retry_attempts=settings.gemini_retry_attempts,
            retry_base_delay_seconds=settings.gemini_retry_base_delay_seconds,
        )
    except GeminiTimeoutError:
        raise HTTPException(
            status_code=status.HTTP_504_GATEWAY_TIMEOUT,
            detail="Prompt enhancement took too long. Please try again.",
        ) from None
    except GeminiProviderError as error:
        error_status = (
            status.HTTP_503_SERVICE_UNAVAILABLE
            if error.provider_status in (429, 503)
            else status.HTTP_502_BAD_GATEWAY
        )
        raise HTTPException(
            status_code=error_status,
            detail="Prompt enhancement is temporarily unavailable. Please try again.",
        ) from None
    except ImagePromptEnhancementOutputError:
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail="The AI service returned an invalid enhanced prompt. Please try again.",
        ) from None

    return ImagePromptEnhancementResponse(enhanced_prompt=enhanced_prompt)


@router.post(
    "/images/history/{image_id}/variations",
    response_model=ImagePromptVariationsResponse,
    tags=["images"],
)
def post_image_prompt_variations(
    image_id: UUID,
    current_user: VerifiedUser = Depends(get_current_user),
) -> ImagePromptVariationsResponse:
    """Return three prompt alternatives using the saved image's prompt only."""
    try:
        source = image_history_store.get_by_id(str(image_id), owner_user_id=current_user.user_id)
    except (OSError, sqlite3.Error):
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Image history storage is temporarily unavailable. Please try again.",
        ) from None
    if source is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Source image not found.")
    api_key = (settings.gemini_api_key or "").strip()
    if not api_key:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Image prompt variations are not configured on the server.",
        )
    enforce_user_rate_limit(
        endpoint="image_prompt_variations",
        user_id=current_user.user_id,
        limit=settings.image_variations_rate_limit_requests,
        window_seconds=settings.image_variations_rate_limit_window_seconds,
    )
    try:
        return generate_image_prompt_variations(
            source.prompt,
            api_key=api_key,
            model=settings.gemini_model,
            timeout_seconds=settings.gemini_timeout_seconds,
            retry_attempts=settings.gemini_retry_attempts,
            retry_base_delay_seconds=settings.gemini_retry_base_delay_seconds,
        )
    except GeminiTimeoutError:
        raise HTTPException(
            status_code=status.HTTP_504_GATEWAY_TIMEOUT,
            detail="Creating image prompt variations took too long. Please try again.",
        ) from None
    except GeminiProviderError as error:
        provider_status = (
            status.HTTP_503_SERVICE_UNAVAILABLE
            if error.provider_status in (429, 503)
            else status.HTTP_502_BAD_GATEWAY
        )
        raise HTTPException(
            status_code=provider_status,
            detail="Image prompt variations are temporarily unavailable. Please try again.",
        ) from None
    except ImagePromptVariationsOutputError:
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail="The AI service returned invalid prompt variations. Please try again.",
        ) from None


@router.post(
    "/images/history/{image_id}/variations/generate",
    response_model=ImageGenerationResponse,
    tags=["images"],
)
def post_generate_image_variation(
    image_id: UUID,
    request: ImageVariationGenerationRequest,
    current_user: VerifiedUser = Depends(get_current_user),
    idempotency_key: UUID | None = Header(default=None, alias="Idempotency-Key"),
) -> ImageGenerationResponse:
    """Generate only the selected alternative prompt and link it to its source."""
    source_image_id = str(image_id)
    try:
        source = image_history_store.get_by_id(source_image_id, owner_user_id=current_user.user_id)
    except (OSError, sqlite3.Error):
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Image history storage is temporarily unavailable. Please try again.",
        ) from None
    if source is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Source image not found.")
    return _generate_and_persist(
        request.prompt,
        current_user=current_user,
        idempotency_key=idempotency_key,
        generation_mode="prompt_variation",
        source_image_id=source_image_id,
        variation_title=request.title,
        negative_prompt=request.negative_prompt,
        provider_id=request.provider_id,
    )


@router.post("/images/generate", response_model=ImageGenerationResponse, tags=["images"])
def post_generate_image(
    request: ImageGenerationRequest,
    current_user: VerifiedUser = Depends(get_current_user),
    idempotency_key: UUID | None = Header(default=None, alias="Idempotency-Key"),
) -> ImageGenerationResponse:
    """Generate and persist one validated PNG before reporting success."""
    return _generate_and_persist(
        request.prompt,
        current_user=current_user,
        idempotency_key=idempotency_key,
        negative_prompt=request.negative_prompt,
        provider_id=request.provider_id,
    )


_FALLBACK_ORDER = {
    "ovhcloud": ["google_gemini", "cloudflare_workers_ai", "pollinations"],
    "cloudflare_workers_ai": ["ovhcloud", "google_gemini", "pollinations"],
    "google_gemini": ["cloudflare_workers_ai", "ovhcloud", "pollinations"],
    "pollinations": ["ovhcloud", "google_gemini", "cloudflare_workers_ai"],
}


def _human_wait(seconds: int | None) -> str:
    if not seconds or seconds <= 0:
        return "tomorrow"
    if seconds < 90:
        return f"in about {max(1, round(seconds))} seconds"
    if seconds < 3600:
        mins = max(1, round(seconds / 60))
        return f"about {mins} minute" + ("s" if mins != 1 else "")
    hours = seconds / 3600
    if hours >= 20:
        return "tomorrow (daily free limit)"
    return f"about {round(hours)} hours"


def _generate_with_fallback(prompt, *, selected_provider_id, negative_prompt, explicit_provider=True):
    """Try selected provider, then other configured providers on limit/capacity.

    Every skipped fallback is logged with its reason (not configured), a
    negative prompt is dropped for providers that do not support it rather
    than skipping them, and a fallback provider failing for any provider-side
    reason moves on to the next one. If any provider hit its free limit and
    none succeeded, the combined daily-limit error is surfaced.
    """
    options_by_id = {str(item["provider_id"]): item for item in image_provider_options()[0]}
    configured = set(configured_image_provider_ids())
    chain = [selected_provider_id]
    for pid in _FALLBACK_ORDER.get(selected_provider_id, []):
        if pid in configured:
            chain.append(pid)
        else:
            logger.warning(
                "image_provider_fallback provider=%s fallback_provider=%s "
                "fallback_attempted=false fallback_skipped_reason=not_configured "
                "configuration_message=%s",
                selected_provider_id, pid,
                options_by_id.get(pid, {}).get("configuration_message", "not configured"),
            )
    errors: list[tuple[str, ImageGenerationError]] = []
    for index, provider_id in enumerate(chain):
        options = {"timeout_seconds": settings.image_generation_timeout_seconds}
        if index or explicit_provider:
            options["provider_id"] = provider_id
        if negative_prompt and provider_id == "ovhcloud":
            options["negative_prompt"] = negative_prompt
        elif negative_prompt:
            logger.info(
                "image_provider_fallback provider=%s fallback_provider=%s "
                "negative_prompt_dropped=true reason=provider_does_not_support_negative_prompt",
                selected_provider_id, provider_id,
            )
        try:
            image = generate_image(prompt, **options)
        except ImageGenerationError as error:
            errors.append((provider_id, error))
            eligible = bool(getattr(error, "fallback_eligible", False)) or isinstance(
                error, ImageGenerationDailyQuotaExhaustedError)
            # A fallback provider failing (quota, auth, invalid image, generic
            # provider error) must not stop the chain reaching the next one.
            if index and not isinstance(error, UnsupportedImageGenerationFeatureError):
                eligible = True
            if not eligible or index == len(chain) - 1:
                logger.warning(
                    "image_provider_fallback provider=%s fallback_provider=%s "
                    "fallback_attempted=%s fallback_succeeded=false "
                    "fallback_error_category=%s provider_status=%s chain_exhausted=%s",
                    selected_provider_id, provider_id,
                    str(index > 0).lower(), error.category,
                    getattr(error, "provider_status", None) or "unknown",
                    str(index == len(chain) - 1).lower(),
                )
                break
            codes = ",".join(str(c) for c in getattr(error, "provider_error_codes", ())) or "none"
            logger.warning(
                "image_provider_fallback provider=%s http_status=%s "
                "cloudflare_error_codes=%s category=%s fallback_provider=%s "
                "fallback_attempted=true fallback_succeeded=false",
                provider_id,
                getattr(error, "provider_status", None) or "unknown",
                codes, error.category, chain[index + 1],
            )
            continue
        if index:
            logger.info(
                "image_provider_fallback provider=%s fallback_provider=%s "
                "fallback_attempted=true fallback_succeeded=true",
                selected_provider_id, provider_id,
            )
        return image, provider_id
    rate_limits = [e for _, e in errors if isinstance(e, ImageGenerationRateLimitError)]
    if rate_limits and len(chain) > 1:
        last_provider, last_error = errors[-1]
        # Pollinations has no daily quota, only momentary pacing/busy limits.
        # When it was the last provider tried and is only transiently busy,
        # say "retry soon" instead of the daily-limit "tomorrow" message that
        # the earlier providers' exhausted quotas would otherwise produce.
        if (
            last_provider == "pollinations"
            and isinstance(last_error, ImageGenerationRateLimitError)
            and getattr(last_error, "transient_busy", False)
        ):
            raise ImageGenerationRateLimitError(
                last_error.retry_after_seconds or 30,
                fallback_eligible=True,
                provider_status=last_error.provider_status or 429,
                transient_busy=True,
            )
        retry = max((e.retry_after_seconds or 0) for e in rate_limits) or None
        raise ImageGenerationRateLimitError(retry, fallback_eligible=True, provider_status=429)
    raise errors[-1][1]



def _generate_and_persist(
    prompt: str,
    *,
    current_user: VerifiedUser,
    idempotency_key: UUID | None,
    generation_mode: str = "original",
    source_image_id: str | None = None,
    variation_title: str | None = None,
    negative_prompt: str | None = None,
    provider_id: str | None = None,
) -> ImageGenerationResponse:
    negative_prompt = negative_prompt.strip() if isinstance(negative_prompt, str) else ""
    negative_prompt = negative_prompt or None
    try:
        if provider_id is None:
            selected_provider_id, model_id = get_image_provider_identity()
        else:
            selected_provider_id, model_id = get_image_provider_identity(provider_id)
    except ImageProviderConfigurationError:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="The selected image provider is not available on this server.",
        ) from None
    request_fingerprint = _generation_request_fingerprint(
        prompt=prompt,
        negative_prompt=negative_prompt,
        generation_mode=generation_mode,
        source_image_id=source_image_id,
        variation_title=variation_title,
        provider_id=selected_provider_id,
        model_id=model_id,
    )
    if idempotency_key is not None:
        existing_response = _existing_idempotent_response(
            idempotency_key=idempotency_key,
            current_user=current_user,
            prompt=prompt,
            negative_prompt=negative_prompt,
            generation_mode=generation_mode,
            source_image_id=source_image_id,
            variation_title=variation_title,
            selected_provider_id=selected_provider_id,
            model_id=model_id,
        )
        if existing_response is not None:
            return existing_response

        reservation = image_history_store.reserve_generation(
            idempotency_key=str(idempotency_key),
            owner_user_id=current_user.user_id,
            request_fingerprint=request_fingerprint,
            lease_seconds=max(900, settings.image_generation_timeout_seconds + 300),
            uncertain_retention_seconds=86_400,
        )
        if reservation.status == "completed":
            # Another request committed between the preflight lookup and the
            # atomic reservation. Resolve it without calling a provider.
            existing_response = _existing_idempotent_response(
                idempotency_key=idempotency_key,
                current_user=current_user,
                prompt=prompt,
                negative_prompt=negative_prompt,
                generation_mode=generation_mode,
                source_image_id=source_image_id,
                variation_title=variation_title,
                selected_provider_id=selected_provider_id,
                model_id=model_id,
            )
            if existing_response is not None:
                return existing_response
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="This image request has already completed, but its saved result is unavailable. Start a new generation to try again.",
            )
        if reservation.status == "in_progress":
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="This image request is already in progress. Wait for it to finish, then retry the same request.",
                headers={"Retry-After": "2"},
            )
        if reservation.status == "uncertain":
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="The outcome of this image request could not be confirmed. Check Image History before starting a new generation.",
            )

    try:
        enforce_user_rate_limit(
            endpoint="image_generation",
            user_id=current_user.user_id,
            limit=settings.image_generation_rate_limit_requests,
            window_seconds=settings.image_generation_rate_limit_window_seconds,
        )
    except Exception:
        if idempotency_key is not None:
            try:
                image_history_store.release_generation_reservation(
                    idempotency_key=str(idempotency_key),
                    owner_user_id=current_user.user_id,
                    request_fingerprint=request_fingerprint,
                )
            except (OSError, sqlite3.Error, ValueError):
                pass
        raise

    actual_provider_id, actual_model_id = selected_provider_id, model_id
    fallback_used = False
    try:
        image, actual_provider_id = _generate_with_fallback(
            prompt, selected_provider_id=selected_provider_id,
            negative_prompt=negative_prompt, explicit_provider=provider_id is not None,
        )
        if actual_provider_id != selected_provider_id:
            fallback_used = True
            _, actual_model_id = get_image_provider_identity(actual_provider_id)
    except UnsupportedImageGenerationFeatureError as error:
        _finish_idempotency_reservation_after_failure(
            current_user=current_user, idempotency_key=idempotency_key,
            request_fingerprint=request_fingerprint, error=error,
        )
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
            detail="The selected image provider does not support negative prompts.",
        ) from None
    except ImageGenerationAuthenticationError as error:
        _finish_idempotency_reservation_after_failure(
            current_user=current_user, idempotency_key=idempotency_key,
            request_fingerprint=request_fingerprint, error=error,
        )
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Image provider authentication is not configured correctly.",
        ) from None
    except ImageGenerationTimeoutError as error:
        _finish_idempotency_reservation_after_failure(
            current_user=current_user, idempotency_key=idempotency_key,
            request_fingerprint=request_fingerprint, error=error,
        )
        raise HTTPException(
            status_code=status.HTTP_504_GATEWAY_TIMEOUT,
            detail="Image generation took too long. Please try again.",
        ) from None
    except ImageGenerationRateLimitError as error:
        _finish_idempotency_reservation_after_failure(
            current_user=current_user, idempotency_key=idempotency_key,
            request_fingerprint=request_fingerprint, error=error,
        )
        raise HTTPException(
            status_code=status.HTTP_429_TOO_MANY_REQUESTS,
            detail=(
                "The free image providers are busy right now. "
                f"Try again {_human_wait(error.retry_after_seconds)} — your prompt is kept."
                if getattr(error, "transient_busy", False)
                else "All configured image providers have hit their free limit. "
                f"Try again {_human_wait(error.retry_after_seconds)} — your prompt is kept."
            ),
            headers={"Retry-After": str(error.retry_after_seconds)}
            if error.retry_after_seconds is not None
            else None,
        ) from None
    except ImageGenerationUnavailableError as error:
        _finish_idempotency_reservation_after_failure(
            current_user=current_user, idempotency_key=idempotency_key,
            request_fingerprint=request_fingerprint, error=error,
        )
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="The selected image provider is temporarily at capacity. Please try again later.",
        ) from None
    except InvalidGeneratedImageError as error:
        _finish_idempotency_reservation_after_failure(
            current_user=current_user, idempotency_key=idempotency_key,
            request_fingerprint=request_fingerprint, error=error,
        )
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail="The image service returned an invalid image. Please try again.",
        ) from None
    except ImageGenerationError as error:
        _finish_idempotency_reservation_after_failure(
            current_user=current_user, idempotency_key=idempotency_key,
            request_fingerprint=request_fingerprint, error=error,
        )
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail="The image service is temporarily unavailable. Please try again.",
        ) from None

    stored = None
    try:
        stored = image_history_store.save(
            png_bytes=image.png_bytes,
            prompt=prompt,
            width=image.width,
            height=image.height,
            owner_user_id=current_user.user_id,
            negative_prompt=negative_prompt,
            idempotency_key=str(idempotency_key) if idempotency_key else None,
            generation_mode=generation_mode,
            source_image_id=source_image_id,
            variation_title=variation_title,
            provider_id=actual_provider_id,
            model_id=actual_model_id,
            fallback_from_provider_id=selected_provider_id if fallback_used else None,
        )
        stored_path = image_history_store.get_image_path(
            stored.image_id, owner_user_id=current_user.user_id
        )
        if stored_path is None:
            raise OSError("Stored image file is unavailable.")
        image = _stored_image(stored, stored_path)
    except IdempotencyConflictError:
        if idempotency_key is not None:
            try:
                image_history_store.mark_generation_uncertain(
                    idempotency_key=str(idempotency_key),
                    owner_user_id=current_user.user_id,
                    request_fingerprint=request_fingerprint,
                )
            except (OSError, sqlite3.Error, ValueError):
                pass
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="This image request identifier was already used for different generation inputs.",
        ) from None
    except Exception:
        if stored is not None:
            try:
                image_history_store.delete(stored.image_id, owner_user_id=current_user.user_id)
            except Exception:
                pass
        if idempotency_key is not None:
            try:
                image_history_store.mark_generation_uncertain(
                    idempotency_key=str(idempotency_key),
                    owner_user_id=current_user.user_id,
                    request_fingerprint=request_fingerprint,
                )
            except (OSError, sqlite3.Error, ValueError):
                pass
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="The image was generated but could not be saved to history. Please try again.",
        ) from None

    return _generation_response(image, stored)


def _stored_image(record, path: Path):
    from app.services.image_generation import GeneratedImage

    return GeneratedImage(path.read_bytes(), record.width, record.height)


def _generation_response(image, record) -> ImageGenerationResponse:
    return ImageGenerationResponse(
        image_data_url=image.data_url,
        image_id=record.image_id,
        image_url=f"/api/images/history/{record.image_id}/content",
        created_at=record.created_at,
        negative_prompt=record.negative_prompt,
        width=record.width,
        height=record.height,
        status=record.status,
        generation_mode=record.generation_mode,
        source_image_id=record.source_image_id,
        variation_title=record.variation_title,
        fallback_used=record.fallback_from_provider_id is not None,
    )


@router.get("/images/history", response_model=ImageHistoryResponse, tags=["images"])
def get_image_history(
    limit: int = Query(default=20, ge=1, le=100),
    offset: int = Query(default=0, ge=0),
    current_user: VerifiedUser = Depends(get_current_user),
) -> ImageHistoryResponse:
    try:
        records, total = image_history_store.list(
            owner_user_id=current_user.user_id, limit=limit, offset=offset
        )
    except (OSError, sqlite3.Error):
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Image history storage is temporarily unavailable. Please try again.",
        ) from None
    return ImageHistoryResponse(
        items=[_history_item(record) for record in records], total=total, limit=limit, offset=offset
    )


@router.get("/images/history/{image_id}/content", tags=["images"])
def get_image_content(
    image_id: UUID,
    current_user: VerifiedUser = Depends(get_current_user),
) -> FileResponse:
    try:
        path = image_history_store.get_image_path(
            str(image_id), owner_user_id=current_user.user_id
        )
    except (OSError, sqlite3.Error):
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Image storage is temporarily unavailable. Please try again.",
        ) from None
    if path is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Image not found.")
    return FileResponse(path, media_type="image/png", filename=f"{image_id}.png")


@router.get("/images/history/{image_id}", response_model=ImageHistoryItem, tags=["images"])
def get_image_history_entry(
    image_id: UUID,
    current_user: VerifiedUser = Depends(get_current_user),
) -> ImageHistoryItem:
    try:
        record = image_history_store.get_by_id(str(image_id), owner_user_id=current_user.user_id)
    except (OSError, sqlite3.Error):
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Image history storage is temporarily unavailable. Please try again.",
        ) from None
    if record is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Image history entry not found.")
    return _history_item(record)


@router.delete(
    "/images/history/{image_id}", response_model=ImageDeleteResponse, tags=["images"]
)
def delete_image_history_entry(
    image_id: UUID,
    current_user: VerifiedUser = Depends(get_current_user),
) -> ImageDeleteResponse:
    try:
        deleted = image_history_store.delete(str(image_id), owner_user_id=current_user.user_id)
    except (OSError, sqlite3.Error):
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="The image could not be deleted right now. Please try again.",
        ) from None
    if not deleted:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Image history entry not found.")
    return ImageDeleteResponse(deleted=True)
