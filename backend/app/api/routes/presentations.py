"""Authenticated AI presentation generation endpoint."""

from fastapi import APIRouter, Depends, HTTPException

from app.core.config import settings
from app.core.dependencies import get_current_user
from app.core.rate_limiting import enforce_user_rate_limit
from app.core.supabase_auth import VerifiedUser
from app.schemas.presentations import PresentationRequest, PresentationResponse
from app.services.chat_completion import generate_chat_reply
from app.services.chat_model_registry import ChatModelSelectionError, provider_timeout_seconds, resolve_chat_model
from app.services.chat_providers.base import ChatProviderError, ChatProviderTimeoutError
from app.services.guest_chat_quota import GuestChatQuotaBusy, GuestChatQuotaExhausted, guest_chat_quota_store
from app.services.presentation_generator import (
    PresentationPlanError,
    build_presentation_prompt,
    create_presentation_file,
    encode_presentation_file,
)

router = APIRouter()


@router.post(
    "/presentations/generate",
    response_model=PresentationResponse,
    response_model_exclude_none=True,
    tags=["presentations"],
)
def generate_presentation(
    request: PresentationRequest,
    current_user: VerifiedUser = Depends(get_current_user),
) -> PresentationResponse:
    try:
        model = resolve_chat_model(request.model_id, settings)
    except ChatModelSelectionError as error:
        raise HTTPException(status_code=error.status_code, detail={"code": error.category, "message": str(error)}) from None

    enforce_user_rate_limit(
        endpoint="presentation_generator", user_id=current_user.user_id,
        limit=settings.presentation_rate_limit_requests,
        window_seconds=settings.presentation_rate_limit_window_seconds,
    )

    provider_timeout = provider_timeout_seconds(model.provider_id, settings)
    reservation = None
    completed = False
    if current_user.is_anonymous:
        try:
            reservation = guest_chat_quota_store.reserve(
                current_user.user_id, limit=settings.guest_chat_message_limit,
                lease_seconds=max(900, provider_timeout + 300),
            )
        except GuestChatQuotaExhausted:
            raise HTTPException(status_code=429, detail={
                "code": "guest_chat_quota_exhausted", "limit": settings.guest_chat_message_limit,
                "message": f"You have used all {settings.guest_chat_message_limit} guest AI responses. Create an account to continue.",
            }) from None
        except GuestChatQuotaBusy as error:
            raise HTTPException(status_code=429, detail={
                "code": "guest_chat_quota_busy", "message": "All available guest response slots are processing. Please try again shortly.",
            }, headers={"Retry-After": str(error.retry_after_seconds)}) from None

    try:
        prompt, system_instruction = build_presentation_prompt(request)
        try:
            response_text = generate_chat_reply(
                prompt,
                model_selection_id=model.selection_id,
                history=[],
                document_context=[],
                configuration=settings,
                timeout_seconds=provider_timeout,
                additional_system_instruction=system_instruction,
            )
        except ChatProviderTimeoutError:
            raise HTTPException(status_code=504, detail={
                "code": "presentation_provider_timeout",
                "message": "Presentation generation took too long. Please try again.",
            }) from None
        except ChatProviderError as error:
            raise HTTPException(status_code=error.http_status, detail={
                "code": error.code, "category": error.category, "message": error.safe_message,
            }) from None

        try:
            plan, pptx = create_presentation_file(response_text, expected_slides=request.slide_count)
        except PresentationPlanError:
            raise HTTPException(status_code=502, detail={
                "code": "presentation_invalid_response",
                "message": "The AI provider returned an invalid slide outline. Please try again.",
            }) from None

        remaining = None
        if reservation:
            try:
                quota = guest_chat_quota_store.complete(
                    reservation, current_user.user_id, limit=settings.guest_chat_message_limit,
                )
            except (GuestChatQuotaExhausted, GuestChatQuotaBusy):
                raise HTTPException(status_code=429, detail={
                    "code": "guest_chat_quota_busy",
                    "message": "Guest response availability changed while this presentation was processing. Please try again shortly.",
                }, headers={"Retry-After": "1"}) from None
            completed = True
            remaining = quota.remaining

        return PresentationResponse(
            title=plan.title,
            subtitle=plan.subtitle,
            slides=plan.slides,
            pptx_base64=encode_presentation_file(pptx),
            guest_messages_remaining=remaining,
        )
    except HTTPException:
        raise
    except Exception:
        raise HTTPException(status_code=502, detail={
            "code": "presentation_generation_failed",
            "message": "NEXUS could not generate the presentation. Please try again.",
        }) from None
    finally:
        if reservation and not completed:
            guest_chat_quota_store.release(reservation, current_user.user_id)
