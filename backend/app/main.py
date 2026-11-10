"""FastAPI application entry point."""

from contextlib import asynccontextmanager

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

from app.api.routes.health import router as health_router
from app.api.routes.chat import router as chat_router
from app.api.routes.documents import router as documents_router
from app.api.routes.images import router as images_router
from app.core.config import settings
from app.core.request_body_limits import PdfRequestBodyLimitMiddleware
from app.services.image_history import image_history_store


@asynccontextmanager
async def lifespan(app: FastAPI):
    app.state.local_initialization_complete = False
    image_history_store.initialize()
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
    path=f"{settings.api_prefix.rstrip('/')}/documents/extract",
    max_body_bytes=settings.pdf_max_request_body_bytes,
)
app.add_middleware(
    CORSMiddleware,
    allow_origins=list(settings.cors_origins),
    allow_methods=["GET", "POST", "DELETE"],
    allow_headers=["Authorization", "Content-Type", "Accept", "Idempotency-Key"],
    expose_headers=["Retry-After"],
    # Supabase uses Bearer headers; NEXUS does not use cross-origin cookies.
    # This avoids credentialed wildcard-origin behavior.
    allow_credentials=False,
)
app.include_router(health_router, prefix=settings.api_prefix)
app.include_router(chat_router, prefix=settings.api_prefix)
app.include_router(documents_router, prefix=settings.api_prefix)
app.include_router(images_router, prefix=settings.api_prefix)
