"""Phase 6 Action Engine execution endpoint.

Execution requires an authenticated user and a proposal the user explicitly
confirmed in the UI. Ownership, expected version and idempotency are
re-validated in the store transaction; cancelling a proposal makes no call
here and therefore zero writes.
"""

import logging
import sqlite3

from fastapi import APIRouter, Depends, HTTPException, status

from app.core.dependencies import get_current_user
from app.core.rate_limiting import enforce_user_rate_limit
from app.core.supabase_auth import VerifiedUser
from app.schemas.actions import ActionExecuteRequest, ActionExecuteResponse
from app.services.task_store import (
    MemoryLimitReached,
    TaskIdempotencyConflict,
    TaskVersionConflict,
    workspace_store,
)

router = APIRouter()
logger = logging.getLogger(__name__)
ACTION_REQUESTS_PER_MINUTE = 30


@router.post("/actions/execute", response_model=ActionExecuteResponse, tags=["actions"])
def execute_action(
    request: ActionExecuteRequest,
    current_user: VerifiedUser = Depends(get_current_user),
) -> ActionExecuteResponse:
    enforce_user_rate_limit(
        endpoint="actions_execute",
        user_id=current_user.user_id,
        limit=ACTION_REQUESTS_PER_MINUTE,
        window_seconds=60,
    )
    try:
        result = workspace_store.execute_action(
            current_user.user_id,
            request.proposal.model_dump(mode="json"),
        )
    except TaskVersionConflict:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="This task changed after the proposal was created. Review the latest task and try again.",
        ) from None
    except TaskIdempotencyConflict:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="This confirmation key was already used for a different action.",
        ) from None
    except MemoryLimitReached:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="You have reached the saved-memory limit. Remove an item before adding another.",
        ) from None
    except (OSError, sqlite3.Error, ValueError):
        logger.warning("action_execute_storage_failed category=unavailable")
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="The action could not be executed right now. Please try again.",
        ) from None
    if result is None:
        raise HTTPException(status_code=404, detail="Task not found.")
    return ActionExecuteResponse(**result)
