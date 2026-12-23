"""Reusable FastAPI security dependencies for authenticated requests."""

import logging

from fastapi import Depends, HTTPException, status
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer

from app.core.supabase_auth import (
    SupabaseAuthVerificationError,
    VerifiedUser,
    verify_supabase_access_token,
)

_bearer_scheme = HTTPBearer(auto_error=False)
logger = logging.getLogger(__name__)


def get_current_user(
    credentials: HTTPAuthorizationCredentials | None = Depends(_bearer_scheme),
) -> VerifiedUser:
    """Return the authenticated Supabase user using only a verified bearer JWT.

    Future routes can declare ``current_user: VerifiedUser =
    Depends(get_current_user)``. No identity is accepted from request data.
    """
    if (
        credentials is None
        or credentials.scheme.lower() != "bearer"
        or not credentials.credentials.strip()
        or any(character.isspace() for character in credentials.credentials)
    ):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Authentication required. Provide a valid Bearer access token.",
            headers={"WWW-Authenticate": "Bearer"},
        )

    try:
        return verify_supabase_access_token(credentials.credentials)
    except SupabaseAuthVerificationError as error:
        response_status = error.status_code if error.status_code in {401, 503} else 401
        headers = {"WWW-Authenticate": "Bearer"} if response_status == 401 else None
        raise HTTPException(
            status_code=response_status,
            detail=error.public_message,
            headers=headers,
        ) from None
    except Exception as error:
        # Keep unexpected verifier failures safe; never echo authorization data.
        logger.error(
            "Supabase verification failed category=unexpected exception_type=%s",
            type(error).__name__,
        )
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Authentication verification is temporarily unavailable. Please try again.",
        ) from None
