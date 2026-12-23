"""FastAPI application entry point."""

from contextlib import asynccontextmanager

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

from app.api.routes.health import router as health_router
from app.api.routes.chat import router as chat_router
from app.api.routes.documents import router as documents_router
from app.api.routes.images import router as images_router
from app.api.routes.coding import router as coding_router
from app.api.routes.presentations import router as presentations_router
from app.api.routes.owner import router as owner_router
from app.api.routes.tasks import router as tasks_router
from app.core.config import settings
from app.core.request_body_limits import PdfRequestBodyLimitMiddleware
from app.services.image_history import image_history_store
from app.services.guest_chat_quota import guest_chat_quota_store
from app.services.owner_profile import owner_profile_store
from app.services.task_store import workspace_store


@asynccontextmanager
async def lifespan(app: FastAPI):
    app.state.local_initialization_complete = False
    image_history_store.initialize()
    guest_chat_quota_store.initialize()
    owner_profile_store.initialize()
    workspace_store.initialize()
    app.state.local_initialization_complete = True
    try:
        yield
    finally:
        app.state.local_initialization_complete = False


app = FastAPI(title=settings.app_name, version=settings.app_version, lifespan=lifespan)
# Add the body limiter before CORS so CORS remains the outer middleware and
# adds the appropriate headers even when an oversized PDF is rejected early.
app.add_middleware(
    PdfRequestBodyLimitMiddleware,
    path=f"{settings.api_prefix.rstrip('/')}/presentations/generate",
    max_body_bytes=settings.presentation_max_request_body_bytes,
    error_message="Presentation request body is too large.",
)
app.add_middleware(
    PdfRequestBodyLimitMiddleware,
    path=f"{settings.api_prefix.rstrip('/')}/coding/assist",
    max_body_bytes=settings.coding_assistant_max_request_body_bytes,
    error_message="Coding Assistant request body is too large.",
)
app.add_middleware(
    PdfRequestBodyLimitMiddleware,
    path=f"{settings.api_prefix.rstrip('/')}/documents/extract",
    max_body_bytes=settings.pdf_max_request_body_bytes,
)
app.add_middleware(
    CORSMiddleware,
    allow_origins=list(settings.cors_origins),
    allow_methods=["GET", "POST", "PUT", "PATCH", "DELETE"],
    allow_headers=["Authorization", "Content-Type", "Accept", "Idempotency-Key", "X-Task-Updated-At"],
    expose_headers=["Retry-After"],
    # Supabase uses Bearer headers; NEXUS does not use cross-origin cookies.
    # This avoids credentialed wildcard-origin behavior.
    allow_credentials=False,
)
app.include_router(health_router, prefix=settings.api_prefix)
app.include_router(chat_router, prefix=settings.api_prefix)
app.include_router(coding_router, prefix=settings.api_prefix)
app.include_router(presentations_router, prefix=settings.api_prefix)
app.include_router(owner_router, prefix=settings.api_prefix)
app.include_router(tasks_router, prefix=settings.api_prefix)
app.include_router(documents_router, prefix=settings.api_prefix)
app.include_router(images_router, prefix=settings.api_prefix)
