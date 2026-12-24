"""Authenticated reminder-preference sync and Web Push endpoints (Phase 4B).

Ownership always comes from the verified bearer token; no owner id is
accepted from request data. Push endpoints report honestly when VAPID is
not configured on the server instead of implying delivery works.
"""

import logging
import sqlite3

from fastapi import APIRouter, Depends, HTTPException, Response, status

from app.core.dependencies import get_current_user
from app.core.rate_limiting import enforce_user_rate_limit
from app.core.supabase_auth import VerifiedUser
from app.schemas.reminders import (
    PushStatusResponse,
    PushSubscriptionCreate,
    PushSubscriptionDelete,
    PushSubscriptionResponse,
    PushTestResponse,
    ReminderPreferencesResponse,
    ReminderPreferencesUpdate,
)
from app.services import reminders as reminder_service
from app.services.push_delivery import make_push_sender, push_configured, vapid_configuration
from app.services.task_store import workspace_store

router = APIRouter()
logger = logging.getLogger(__name__)

# Indirection so tests can inject a mocked sender and store.
get_push_sender = make_push_sender


def _limit(action: str, user: VerifiedUser, *, limit: int = 30) -> None:
    enforce_user_rate_limit(
        endpoint=f"reminders_{action}",
        user_id=user.user_id,
        limit=limit,
        window_seconds=60,
    )


def _safe_storage_error(action: str) -> HTTPException:
    logger.warning("reminder_storage_failed category=unavailable action=%s", action)
    return HTTPException(
        status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
        detail="Reminder settings are temporarily unavailable. Please try again.",
    )


@router.get(
    "/reminders/preferences",
    response_model=ReminderPreferencesResponse,
    tags=["reminders"],
)
def get_reminder_preferences(
    current_user: VerifiedUser = Depends(get_current_user),
) -> ReminderPreferencesResponse:
    _limit("preferences_get", current_user)
    try:
        return ReminderPreferencesResponse(
            **reminder_service.get_preferences(workspace_store.database_path, current_user.user_id)
        )
    except (OSError, sqlite3.Error):
        raise _safe_storage_error("preferences_get") from None


@router.put(
    "/reminders/preferences",
    response_model=ReminderPreferencesResponse,
    tags=["reminders"],
)
def save_reminder_preferences(
    request: ReminderPreferencesUpdate,
    current_user: VerifiedUser = Depends(get_current_user),
) -> ReminderPreferencesResponse:
    _limit("preferences_put", current_user)
    try:
        return ReminderPreferencesResponse(
            **reminder_service.save_preferences(
                workspace_store.database_path,
                current_user.user_id,
                reminders_enabled=request.reminders_enabled,
                lead_minutes=request.lead_minutes,
                timezone_name=request.timezone,
            )
        )
    except ValueError:
        raise HTTPException(status_code=422, detail="Check the reminder settings and try again.") from None
    except (OSError, sqlite3.Error):
        raise _safe_storage_error("preferences_put") from None


@router.get("/push/status", response_model=PushStatusResponse, tags=["push"])
def get_push_status(
    current_user: VerifiedUser = Depends(get_current_user),
) -> PushStatusResponse:
    _limit("push_status", current_user)
    try:
        user_status = reminder_service.push_status_for_user(
            workspace_store.database_path, current_user.user_id
        )
    except (OSError, sqlite3.Error):
        raise _safe_storage_error("push_status") from None
    configured = push_configured()
    return PushStatusResponse(
        configured=configured,
        # The VAPID public key is public by design; the private key is
        # never included in any response.
        public_key=vapid_configuration()["public_key"] if configured else None,
        **user_status,
    )


@router.post(
    "/push/subscriptions",
    response_model=PushSubscriptionResponse,
    status_code=status.HTTP_201_CREATED,
    tags=["push"],
)
def create_push_subscription(
    request: PushSubscriptionCreate,
    current_user: VerifiedUser = Depends(get_current_user),
) -> PushSubscriptionResponse:
    _limit("push_subscribe", current_user)
    try:
        reminder_service.save_subscription(
            workspace_store.database_path,
            current_user.user_id,
            endpoint=request.endpoint,
            p256dh=request.keys.p256dh,
            auth=request.keys.auth,
            user_agent=request.user_agent,
        )
        count = reminder_service.push_status_for_user(
            workspace_store.database_path, current_user.user_id
        )["subscription_count"]
    except (OSError, sqlite3.Error):
        raise _safe_storage_error("push_subscribe") from None
    return PushSubscriptionResponse(subscribed=True, subscription_count=count)


@router.delete(
    "/push/subscriptions",
    status_code=status.HTTP_204_NO_CONTENT,
    tags=["push"],
)
def delete_push_subscription(
    request: PushSubscriptionDelete,
    current_user: VerifiedUser = Depends(get_current_user),
) -> Response:
    _limit("push_unsubscribe", current_user)
    try:
        # Idempotent and owner-scoped: deleting another user's endpoint or
        # an unknown endpoint is a no-op 204, leaking nothing.
        reminder_service.delete_subscription(
            workspace_store.database_path, current_user.user_id, request.endpoint
        )
    except (OSError, sqlite3.Error):
        raise _safe_storage_error("push_unsubscribe") from None
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.post("/push/test", response_model=PushTestResponse, tags=["push"])
def send_test_push(
    current_user: VerifiedUser = Depends(get_current_user),
) -> PushTestResponse:
    _limit("push_test", current_user, limit=5)
    sender = get_push_sender()
    if sender is None:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Push notifications are not configured on the server yet (VAPID keys missing).",
        )
    try:
        result = reminder_service.send_test_notification(
            workspace_store.database_path, current_user.user_id, sender
        )
    except (OSError, sqlite3.Error):
        raise _safe_storage_error("push_test") from None
    if result["subscription_count"] == 0:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="No push subscription on this account yet. Enable push notifications first.",
        )
    return PushTestResponse(**result)
