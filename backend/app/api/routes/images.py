"""Image generation endpoint backed by OVHcloud SDXL."""

from pathlib import Path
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
    ImageGenerationRateLimitError,
    ImageGenerationTimeoutError,
    InvalidGeneratedImageError,
    UnsupportedImageGenerationFeatureError,
    generate_image,
    get_image_provider_identity,
)

router = APIRouter()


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
    )


def _generate_and_persist(
    prompt: str,
    *,
    current_user: VerifiedUser,
    idempotency_key: UUID | None,
    generation_mode: str = "original",
    source_image_id: str | None = None,
    variation_title: str | None = None,
    negative_prompt: str | None = None,
) -> ImageGenerationResponse:
    negative_prompt = negative_prompt.strip() if isinstance(negative_prompt, str) else ""
    negative_prompt = negative_prompt or None
    provider_id, model_id = get_image_provider_identity()
    if idempotency_key is not None:
        existing = image_history_store.get_by_idempotency_key(
            str(idempotency_key), owner_user_id=current_user.user_id
        )
        image_path = image_history_store.get_image_path(
            existing.image_id, owner_user_id=current_user.user_id
        ) if existing else None
        if existing is not None and image_path is not None:
            if (
                existing.prompt != prompt
                or existing.negative_prompt != negative_prompt
                or existing.generation_mode != generation_mode
                or existing.source_image_id != source_image_id
                or existing.variation_title != variation_title
                or existing.provider_id != provider_id
                or existing.model_id != model_id
            ):
                raise HTTPException(
                    status_code=status.HTTP_409_CONFLICT,
                    detail="This image request identifier was already used for different generation inputs.",
                )
            return _generation_response(_stored_image(existing, image_path), existing)

    enforce_user_rate_limit(
        endpoint="image_generation",
        user_id=current_user.user_id,
        limit=settings.image_generation_rate_limit_requests,
        window_seconds=settings.image_generation_rate_limit_window_seconds,
    )

    try:
        provider_options = {"timeout_seconds": settings.image_generation_timeout_seconds}
        if negative_prompt:
            provider_options["negative_prompt"] = negative_prompt
        image = generate_image(prompt, **provider_options)
    except UnsupportedImageGenerationFeatureError:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
            detail="The selected image provider does not support negative prompts.",
        ) from None
    except ImageGenerationAuthenticationError:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Image provider authentication is not configured correctly.",
        ) from None
    except ImageGenerationTimeoutError:
        raise HTTPException(
            status_code=status.HTTP_504_GATEWAY_TIMEOUT,
            detail="Image generation took too long. Please try again.",
        ) from None
    except ImageGenerationRateLimitError as error:
        raise HTTPException(
            status_code=status.HTTP_429_TOO_MANY_REQUESTS,
            detail="Image generation is temporarily rate-limited. Please try again shortly.",
            headers={"Retry-After": str(error.retry_after_seconds)}
            if error.retry_after_seconds is not None
            else None,
        ) from None
    except InvalidGeneratedImageError:
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail="The image service returned an invalid image. Please try again.",
        ) from None
    except ImageGenerationError:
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
            provider_id=provider_id,
            model_id=model_id,
        )
        stored_path = image_history_store.get_image_path(
            stored.image_id, owner_user_id=current_user.user_id
        )
        if stored_path is None:
            raise OSError("Stored image file is unavailable.")
        image = _stored_image(stored, stored_path)
    except IdempotencyConflictError:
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
