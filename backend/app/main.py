"""FastAPI application entry point."""

import asyncio
import logging
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles

from app.api.routes.health import router as health_router
from app.api.routes.chat import router as chat_router
from app.api.routes.documents import router as documents_router
from app.api.routes.images import router as images_router
from app.api.routes.coding import router as coding_router
from app.api.routes.presentations import router as presentations_router
from app.api.routes.owner import router as owner_router
from app.api.routes.tasks import router as tasks_router
from app.api.routes.actions import router as actions_router
from app.api.routes.reminders import router as reminders_router
from app.api.routes.study import router as study_router
from app.core.config import settings
from app.core.request_body_limits import PdfRequestBodyLimitMiddleware
from app.services.image_history import image_history_store
from app.services.guest_chat_quota import guest_chat_quota_store
from app.services.owner_profile import owner_profile_store
from app.services.push_delivery import make_push_sender, push_configured
from app.services.reminders import scheduler_loop
from app.services.task_store import workspace_store
from app.services.study_store import study_store

logger = logging.getLogger(__name__)


@asynccontextmanager
async def lifespan(app: FastAPI):
    app.state.local_initialization_complete = False
    image_history_store.initialize()
    guest_chat_quota_store.initialize()
    owner_profile_store.initialize()
    workspace_store.initialize()
    study_store.initialize()
    app.state.local_initialization_complete = True
    # Phase 4B reminder scheduler: one asyncio loop in this process,
    # 30 s tick, first tick immediately (restart recovery). It runs even
    # when VAPID is unconfigured so missed/cancelled bookkeeping stays
    # honest; delivery itself is disabled until VAPID env vars are set.
    scheduler_task = None
    if settings.reminder_scheduler_enabled:
        logger.info(
            "reminder_scheduler_starting push_configured=%s", push_configured()
        )
        scheduler_task = asyncio.create_task(
            scheduler_loop(workspace_store.database_path, make_push_sender)
        )
    try:
        yield
    finally:
        if scheduler_task is not None:
            scheduler_task.cancel()
            try:
                await scheduler_task
            except asyncio.CancelledError:
                pass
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
app.include_router(actions_router, prefix=settings.api_prefix)
app.include_router(reminders_router, prefix=settings.api_prefix)
app.include_router(study_router, prefix=settings.api_prefix)
app.include_router(documents_router, prefix=settings.api_prefix)
app.include_router(images_router, prefix=settings.api_prefix)


def mount_frontend(application: FastAPI, dist_dir: Path) -> bool:
    """Serve the built frontend from the same origin when dist exists.

    Single-service staging only: in local dev there is no dist next to the
    backend and Vite serves the frontend, so this is a no-op. API routes are
    registered first and the SPA fallback never swallows API paths.
    """
    index_file = dist_dir / "index.html"
    if not index_file.is_file():
        return False
    assets_dir = dist_dir / "assets"
    if assets_dir.is_dir():
        application.mount("/assets", StaticFiles(directory=assets_dir), name="frontend-assets")
    api_prefix = settings.api_prefix.strip("/")

    @application.get("/", include_in_schema=False)
    def serve_frontend_index() -> FileResponse:
        return FileResponse(index_file)

    @application.get("/{full_path:path}", include_in_schema=False)
    def serve_frontend_spa(full_path: str) -> FileResponse:
        if full_path == api_prefix or full_path.startswith(f"{api_prefix}/"):
            raise HTTPException(status_code=404, detail="Not found.")
        candidate = (dist_dir / full_path).resolve()
        if candidate.is_file() and dist_dir.resolve() in candidate.parents:
            return FileResponse(candidate)
        return FileResponse(index_file)

    return True


mount_frontend(app, settings.frontend_dist_dir)
