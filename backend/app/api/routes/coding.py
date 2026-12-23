"""Authenticated Coding Assistant endpoint using the shared chat providers."""

from fastapi import APIRouter, Depends, HTTPException

from app.core.config import settings
from app.core.dependencies import get_current_user
from app.core.rate_limiting import enforce_user_rate_limit
from app.core.supabase_auth import VerifiedUser
from app.schemas.chat import CodingAssistantRequest, CodingAssistantResponse
from app.services.chat_completion import generate_chat_reply
from app.services.chat_model_registry import ChatModelSelectionError, provider_timeout_seconds, resolve_chat_model
from app.services.chat_providers.base import ChatProviderError, ChatProviderTimeoutError
from app.services.coding_assistant import build_coding_task, validate_coding_response
from app.services.guest_chat_quota import GuestChatQuotaBusy, GuestChatQuotaExhausted, guest_chat_quota_store

router = APIRouter()


@router.post("/coding/assist", response_model=CodingAssistantResponse, response_model_exclude_none=True, tags=["coding"])
def assist_with_code(
    request: CodingAssistantRequest,
    current_user: VerifiedUser = Depends(get_current_user),
) -> CodingAssistantResponse:
    try:
        model = resolve_chat_model(request.model_id, settings)
    except ChatModelSelectionError as error:
        raise HTTPException(status_code=error.status_code, detail={"code": error.category, "message": str(error)}) from None

    enforce_user_rate_limit(
        endpoint="coding_assistant", user_id=current_user.user_id,
        limit=settings.coding_assistant_rate_limit_requests,
        window_seconds=settings.coding_assistant_rate_limit_window_seconds,
    )
    reservation = None
    completed = False
    provider_timeout = provider_timeout_seconds(model.provider_id, settings)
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
        message, system_instruction = build_coding_task(request)
        try:
            response_text = generate_chat_reply(
                message, model_selection_id=model.selection_id, history=[], document_context=[],
                configuration=settings, timeout_seconds=provider_timeout,
                additional_system_instruction=system_instruction,
            )
            response_text = validate_coding_response(response_text)
        except ChatProviderTimeoutError:
            raise HTTPException(status_code=504, detail={"code": "coding_provider_timeout", "message": "The Coding Assistant took too long to respond. Please try again."}) from None
        except ChatProviderError as error:
            raise HTTPException(status_code=error.http_status, detail={
                "code": error.code, "category": error.category, "message": error.safe_message,
            }) from None
        except ValueError:
            raise HTTPException(status_code=502, detail={"code": "coding_invalid_response", "message": "The Coding Assistant returned an invalid response. Please try again."}) from None
        except Exception:
            raise HTTPException(status_code=502, detail={
                "code": "coding_provider_error", "message": "The Coding Assistant could not complete this request. Please try again.",
            }) from None

        remaining = None
        if reservation:
            try:
                quota = guest_chat_quota_store.complete(reservation, current_user.user_id, limit=settings.guest_chat_message_limit)
            except (GuestChatQuotaExhausted, GuestChatQuotaBusy):
                raise HTTPException(status_code=429, detail={
                    "code": "guest_chat_quota_busy", "message": "Guest response availability changed while this request was processing. Please try again shortly.",
                }, headers={"Retry-After": "1"}) from None
            completed = True
            remaining = quota.remaining
        return CodingAssistantResponse(response=response_text, guest_messages_remaining=remaining)
    finally:
        if reservation and not completed:
            guest_chat_quota_store.release(reservation, current_user.user_id)
