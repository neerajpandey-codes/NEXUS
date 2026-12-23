"""Authenticated owner-profile management routes."""

import logging
import sqlite3
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, status

from app.core.config import settings
from app.core.dependencies import get_current_user
from app.core.supabase_auth import VerifiedUser
from app.schemas.owner import OwnerProfileResponse, OwnerProfileUpdate
from app.services.owner_profile import owner_profile_store, resolve_owner_user_id

router = APIRouter()
logger = logging.getLogger(__name__)


def configured_owner_user_id() -> UUID | None:
    """Parse the server-pinned owner UUID; invalid configuration fails closed."""
    return resolve_owner_user_id(settings.nexus_owner_user_id)


def _require_owner(user: VerifiedUser) -> UUID:
    owner_id = configured_owner_user_id()
    if owner_id is None or user.is_anonymous is not False or user.user_id != owner_id:
        # A uniform not-found response avoids confirming which account is configured.
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Owner profile not found.")
    return owner_id


@router.get("/owner/profile", response_model=OwnerProfileResponse, tags=["owner"])
def get_owner_profile(
    current_user: VerifiedUser = Depends(get_current_user),
) -> OwnerProfileResponse:
    owner_id = _require_owner(current_user)
    try:
        profile = owner_profile_store.get_or_create(owner_id)
    except (OSError, sqlite3.Error, RuntimeError):
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Owner profile could not be loaded right now.",
        ) from None
    return OwnerProfileResponse(**profile.__dict__)


@router.put("/owner/profile", response_model=OwnerProfileResponse, tags=["owner"])
def update_owner_profile(
    request: OwnerProfileUpdate,
    current_user: VerifiedUser = Depends(get_current_user),
) -> OwnerProfileResponse:
    owner_id = _require_owner(current_user)
    try:
        profile = owner_profile_store.update(owner_id, request.model_dump())
    except (OSError, sqlite3.Error, RuntimeError):
        logger.warning("owner_profile_update_failed category=storage_unavailable")
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Owner profile could not be saved right now.",
        ) from None
    return OwnerProfileResponse(**profile.__dict__)
