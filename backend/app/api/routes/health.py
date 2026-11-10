"""Health check endpoint used to confirm that the API is running."""

import tempfile
from pathlib import Path

from fastapi import APIRouter, HTTPException, Request, status

from app.core.config import settings
from app.core.supabase_auth import validate_supabase_configuration
from app.schemas.health import HealthResponse
from app.services.image_history import image_history_store

router = APIRouter()


@router.get("/health", response_model=HealthResponse, tags=["health"])
def get_health() -> HealthResponse:
    """Return a small status document; this endpoint checks no dependencies."""
    return HealthResponse(
        status="ok",
        service=settings.app_name,
        version=settings.app_version,
    )


def _has_placeholder_secret(value: str | None) -> bool:
    normalized = (value or "").strip().lower()
    return not normalized or normalized.startswith(("replace-with-", "your-", "example-"))


def _production_configuration_is_valid() -> bool:
    """Validate essential local configuration without contacting providers."""
    if settings.environment != "production":
        return True
    try:
        validate_supabase_configuration(settings)
    except Exception:
        return False

    if (
        _has_placeholder_secret(settings.gemini_api_key)
        or not settings.gemini_model.strip()
        or not settings.cors_origins
        or settings.image_provider not in {"ovhcloud", "google_gemini"}
        or settings.image_provider == "google_gemini" and not settings.gemini_image_model.strip()
    ):
        return False
    return True


def _directory_is_writable(directory: Path) -> bool:
    try:
        if not directory.is_dir():
            return False
        with tempfile.NamedTemporaryFile(prefix=".nexus-ready-", dir=directory, delete=True):
            pass
        return True
    except OSError:
        return False


@router.get("/ready", tags=["health"])
def get_readiness(request: Request) -> dict[str, str]:
    """Report whether essential local configuration and storage are ready."""
    try:
        initialized = getattr(request.app.state, "local_initialization_complete", False)
        storage_ready = (
            _directory_is_writable(image_history_store.storage_dir)
            and _directory_is_writable(image_history_store.images_dir)
        )
        checks_passed = initialized and storage_ready and _production_configuration_is_valid()
    except Exception:
        checks_passed = False
    if not checks_passed:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="NEXUS is not ready to serve requests.",
        ) from None
    return {"status": "ready"}
