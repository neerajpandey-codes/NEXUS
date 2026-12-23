"""Authenticated user-owned task and personal-memory endpoints."""

import logging
import sqlite3
from datetime import datetime, timezone
from uuid import UUID

from fastapi import APIRouter, Depends, Header, HTTPException, Query, Response, status

from app.core.dependencies import get_current_user
from app.core.rate_limiting import enforce_user_rate_limit
from app.core.supabase_auth import VerifiedUser
from app.schemas.tasks import (
    MemoryCreate,
    MemoryListResponse,
    MemoryResponse,
    MemoryUpdate,
    TaskCreate,
    TaskListResponse,
    TaskResponse,
    TaskUpdate,
)
from app.services.task_store import (
    MemoryLimitReached,
    TaskIdempotencyConflict,
    TaskVersionConflict,
    workspace_store,
)

router = APIRouter()
logger = logging.getLogger(__name__)
TASK_REQUESTS_PER_MINUTE = 60
MEMORY_REQUESTS_PER_MINUTE = 30


def _limit(action: str, user: VerifiedUser, *, memory: bool = False) -> None:
    enforce_user_rate_limit(
        endpoint=f"personal_memory_{action}" if memory else f"tasks_{action}",
        user_id=user.user_id,
        limit=MEMORY_REQUESTS_PER_MINUTE if memory else TASK_REQUESTS_PER_MINUTE,
        window_seconds=60,
    )


def _safe_storage_error(action: str) -> HTTPException:
    logger.warning("personal_workspace_storage_failed category=unavailable action=%s", action)
    return HTTPException(
        status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
        detail="Your personal workspace is temporarily unavailable. Please try again.",
    )


def _normalize_expected_version(expected_updated_at: str | None) -> str | None:
    if expected_updated_at is None:
        return None
    try:
        parsed_version = datetime.fromisoformat(expected_updated_at.replace("Z", "+00:00"))
        if parsed_version.tzinfo is None or parsed_version.utcoffset() is None:
            raise ValueError
        return parsed_version.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")
    except ValueError:
        raise HTTPException(status_code=422, detail="The task version is invalid. Review the task and try again.") from None


@router.get("/tasks", response_model=TaskListResponse, tags=["tasks"])
def list_tasks(
    include_completed: bool = Query(default=True),
    current_user: VerifiedUser = Depends(get_current_user),
) -> TaskListResponse:
    _limit("list", current_user)
    try:
        return TaskListResponse(tasks=[TaskResponse(**item) for item in workspace_store.list_tasks(
            current_user.user_id, include_completed=include_completed,
        )])
    except (OSError, sqlite3.Error):
        raise _safe_storage_error("task_list") from None


@router.post("/tasks", response_model=TaskResponse, status_code=status.HTTP_201_CREATED, tags=["tasks"])
def create_task(
    request: TaskCreate,
    confirmation_key: UUID | None = Header(default=None, alias="Idempotency-Key"),
    current_user: VerifiedUser = Depends(get_current_user),
) -> TaskResponse:
    _limit("create", current_user)
    try:
        return TaskResponse(**workspace_store.create_task(
            current_user.user_id,
            request.model_dump(),
            confirmation_key=str(confirmation_key) if confirmation_key else None,
        ))
    except TaskIdempotencyConflict:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="This confirmation key was already used for different task details.",
        ) from None
    except (OSError, sqlite3.Error):
        raise _safe_storage_error("task_create") from None


@router.patch("/tasks/{task_id}", response_model=TaskResponse, tags=["tasks"])
def update_task(
    task_id: UUID,
    request: TaskUpdate,
    expected_updated_at: str | None = Header(default=None, alias="X-Task-Updated-At"),
    confirmation_key: UUID | None = Header(default=None, alias="Idempotency-Key"),
    current_user: VerifiedUser = Depends(get_current_user),
) -> TaskResponse:
    _limit("update", current_user)
    normalized_version = _normalize_expected_version(expected_updated_at)
    try:
        result = workspace_store.update_task(
            current_user.user_id,
            str(task_id),
            request.model_dump(exclude_unset=True),
            expected_updated_at=normalized_version,
            confirmation_key=str(confirmation_key) if confirmation_key else None,
        )
    except TaskVersionConflict:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="This task changed after the proposal was created. Review the latest task and try again.",
        ) from None
    except TaskIdempotencyConflict:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="This edit confirmation key was already used for different task changes.",
        ) from None
    except (OSError, sqlite3.Error, ValueError):
        raise _safe_storage_error("task_update") from None
    if result is None:
        raise HTTPException(status_code=404, detail="Task not found.")
    return TaskResponse(**result)


@router.post("/tasks/{task_id}/complete", response_model=TaskResponse, tags=["tasks"])
def complete_task(
    task_id: UUID,
    current_user: VerifiedUser = Depends(get_current_user),
) -> TaskResponse:
    _limit("complete", current_user)
    try:
        result = workspace_store.update_task(current_user.user_id, str(task_id), {"status": "completed"})
    except (OSError, sqlite3.Error, ValueError):
        raise _safe_storage_error("task_complete") from None
    if result is None:
        raise HTTPException(status_code=404, detail="Task not found.")
    return TaskResponse(**result)


@router.delete("/tasks/{task_id}", status_code=status.HTTP_204_NO_CONTENT, tags=["tasks"])
def delete_task(
    task_id: UUID,
    expected_updated_at: str | None = Header(default=None, alias="X-Task-Updated-At"),
    confirmation_key: UUID | None = Header(default=None, alias="Idempotency-Key"),
    current_user: VerifiedUser = Depends(get_current_user),
) -> Response:
    _limit("delete", current_user)
    normalized_version = _normalize_expected_version(expected_updated_at)
    try:
        deleted = workspace_store.delete_task(
            current_user.user_id,
            str(task_id),
            expected_updated_at=normalized_version,
            confirmation_key=str(confirmation_key) if confirmation_key else None,
        )
    except TaskVersionConflict:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="This task changed after the proposal was created. Review the latest task and try again.",
        ) from None
    except TaskIdempotencyConflict:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="This delete confirmation key was already used for a different task deletion.",
        ) from None
    except (OSError, sqlite3.Error, ValueError):
        raise _safe_storage_error("task_delete") from None
    if not deleted:
        raise HTTPException(status_code=404, detail="Task not found.")
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.get("/personal-memory", response_model=MemoryListResponse, tags=["personal-memory"])
def list_memories(current_user: VerifiedUser = Depends(get_current_user)) -> MemoryListResponse:
    _limit("list", current_user, memory=True)
    try:
        return MemoryListResponse(memories=[MemoryResponse(**item) for item in workspace_store.list_memories(current_user.user_id)])
    except (OSError, sqlite3.Error):
        raise _safe_storage_error("memory_list") from None


@router.post("/personal-memory", response_model=MemoryResponse, status_code=status.HTTP_201_CREATED, tags=["personal-memory"])
def create_memory(
    request: MemoryCreate,
    current_user: VerifiedUser = Depends(get_current_user),
) -> MemoryResponse:
    _limit("create", current_user, memory=True)
    try:
        result = workspace_store.create_memory(current_user.user_id, request.content)
    except MemoryLimitReached:
        raise HTTPException(status_code=409, detail="You have reached the saved-memory limit. Remove an item before adding another.") from None
    except (OSError, sqlite3.Error):
        raise _safe_storage_error("memory_create") from None
    return MemoryResponse(**result)


@router.put("/personal-memory/{memory_id}", response_model=MemoryResponse, tags=["personal-memory"])
def update_memory(
    memory_id: UUID,
    request: MemoryUpdate,
    current_user: VerifiedUser = Depends(get_current_user),
) -> MemoryResponse:
    _limit("update", current_user, memory=True)
    try:
        result = workspace_store.update_memory(current_user.user_id, str(memory_id), request.content)
    except (OSError, sqlite3.Error, ValueError):
        raise _safe_storage_error("memory_update") from None
    if result is None:
        raise HTTPException(status_code=404, detail="Saved information not found.")
    return MemoryResponse(**result)


@router.delete("/personal-memory/{memory_id}", status_code=status.HTTP_204_NO_CONTENT, tags=["personal-memory"])
def delete_memory(
    memory_id: UUID,
    current_user: VerifiedUser = Depends(get_current_user),
) -> Response:
    _limit("delete", current_user, memory=True)
    try:
        deleted = workspace_store.delete_memory(current_user.user_id, str(memory_id))
    except (OSError, sqlite3.Error, ValueError):
        raise _safe_storage_error("memory_delete") from None
    if not deleted:
        raise HTTPException(status_code=404, detail="Saved information not found.")
    return Response(status_code=status.HTTP_204_NO_CONTENT)
