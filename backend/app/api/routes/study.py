"""Authenticated AI Study Session endpoints (Phase B).

Flow: create session -> AI study pack (notes + 5 questions) -> timer ->
quiz answers -> AI grading with explanations -> end-of-session report ->
explicitly confirmed revision task / Personal Memory save. Nothing is
created in tasks or memory without the user's confirmation click.
"""

import logging
import sqlite3
from contextlib import contextmanager
from datetime import datetime, time, timedelta, timezone
from uuid import UUID, uuid5, NAMESPACE_URL
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from fastapi import APIRouter, Depends, Header, HTTPException, Query, status

from app.core.config import settings
from app.core.dependencies import get_current_user
from app.core.rate_limiting import enforce_user_rate_limit
from app.core.supabase_auth import VerifiedUser
from app.schemas.study import (
    StudyAnswersSubmit,
    StudyConfirmAction,
    StudySessionCreate,
    StudySessionListResponse,
    StudySessionResponse,
    StudyTimerAction,
    WeeklyStudySummaryResponse,
    topic_needs_clarification,
)
from app.services.chat_completion import generate_chat_reply
from app.services.chat_model_registry import (
    ChatModelSelectionError,
    provider_timeout_seconds,
    resolve_chat_model,
)
from app.services.chat_providers.base import ChatProviderError, ChatProviderTimeoutError
from app.services.guest_chat_quota import (
    GuestChatQuotaBusy,
    GuestChatQuotaExhausted,
    guest_chat_quota_store,
)
from app.services.study_assistant import (
    build_grading_request,
    build_pack_request,
    validate_grading,
    validate_study_pack,
)
from app.services.study_store import (
    StudyIdempotencyConflict,
    StudyStateConflict,
    public_session,
    study_store,
)
from app.services.study_weekly import (
    build_tips_request,
    build_weekly_summary,
    resolve_zone,
    validate_tips,
)
from app.services.task_store import MemoryLimitReached, workspace_store

router = APIRouter()
logger = logging.getLogger(__name__)
STUDY_AI_REQUESTS_PER_MINUTE = 10
STUDY_REQUESTS_PER_MINUTE = 60
# Total AI budget per study call (selected provider + fallback slices
# inside). Live fix 2026-12-29: budget was the selected provider's own
# timeout alone (30s for OpenRouter), so grading — the heavier call —
# timed out twice while pack generation squeaked through. 75s total
# with compact grading output returns fast in the normal case and
# still fails bounded (answers saved, manual Retry) in the worst case.
STUDY_AI_BUDGET_SECONDS = 75


def _limit(action: str, user: VerifiedUser, *, ai: bool = False) -> None:
    enforce_user_rate_limit(
        endpoint=f"study_{action}",
        user_id=user.user_id,
        limit=STUDY_AI_REQUESTS_PER_MINUTE if ai else STUDY_REQUESTS_PER_MINUTE,
        window_seconds=60,
    )


def _storage_error(action: str) -> HTTPException:
    logger.warning("study_storage_failed category=unavailable action=%s", action)
    return HTTPException(
        status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
        detail="Study Sessions are temporarily unavailable. Please try again.",
    )


def _response(session: dict, remaining: int | None = None) -> StudySessionResponse:
    payload = public_session(session)
    payload["guest_messages_remaining"] = remaining
    return StudySessionResponse(**payload)


def _get_owned(user: VerifiedUser, session_id: UUID) -> dict:
    try:
        session = study_store.get_session(user.user_id, str(session_id))
    except (OSError, sqlite3.Error):
        raise _storage_error("get") from None
    if session is None:
        raise HTTPException(status_code=404, detail="Study session not found.")
    return session


@contextmanager
def _ai_call(user: VerifiedUser, model_id: str | None):
    """Resolve the model, apply guest quota, yield (model, timeout).

    The caller sets ``state['remaining']`` via completing the reservation
    only after a valid AI response, mirroring the Coding Assistant route.
    """
    try:
        model = resolve_chat_model(model_id, settings)
    except ChatModelSelectionError as error:
        raise HTTPException(
            status_code=error.status_code,
            detail={"code": error.category, "message": str(error)},
        ) from None
    provider_timeout = max(
        provider_timeout_seconds(model.provider_id, settings),
        STUDY_AI_BUDGET_SECONDS,
    )
    reservation = None
    state = {"remaining": None, "completed": False}
    if user.is_anonymous:
        try:
            reservation = guest_chat_quota_store.reserve(
                user.user_id, limit=settings.guest_chat_message_limit,
                lease_seconds=max(900, provider_timeout + 300),
            )
        except GuestChatQuotaExhausted:
            raise HTTPException(status_code=429, detail={
                "code": "guest_chat_quota_exhausted",
                "limit": settings.guest_chat_message_limit,
                "message": (
                    f"You have used all {settings.guest_chat_message_limit} guest AI "
                    "responses. Create an account to continue."
                ),
            }) from None
        except GuestChatQuotaBusy as error:
            raise HTTPException(status_code=429, detail={
                "code": "guest_chat_quota_busy",
                "message": "All available guest response slots are processing. Please try again shortly.",
            }, headers={"Retry-After": str(error.retry_after_seconds)}) from None

    def complete() -> None:
        if reservation and not state["completed"]:
            try:
                quota = guest_chat_quota_store.complete(
                    reservation, user.user_id, limit=settings.guest_chat_message_limit,
                )
            except (GuestChatQuotaExhausted, GuestChatQuotaBusy):
                raise HTTPException(status_code=429, detail={
                    "code": "guest_chat_quota_busy",
                    "message": "Guest response availability changed while this request was processing. Please try again shortly.",
                }, headers={"Retry-After": "1"}) from None
            state["completed"] = True
            state["remaining"] = quota.remaining

    try:
        yield model, provider_timeout, complete, state
    finally:
        if reservation and not state["completed"]:
            guest_chat_quota_store.release(reservation, user.user_id)


def _generate(message: str, instruction: str, model, timeout: int, validator):
    """One structured AI call with existing provider fallback + validation."""
    try:
        reply = generate_chat_reply(
            message,
            model_selection_id=model.selection_id,
            history=[],
            document_context=[],
            configuration=settings,
            timeout_seconds=timeout,
            # Session state + answers are saved; manual Retry is the
            # retry path. No hidden +25s auto-retry wait.
            auto_retry=False,
            additional_system_instruction=instruction,
            response_validator=lambda text: validator(text),
        )
        return validator(reply)
    except ChatProviderTimeoutError:
        raise HTTPException(status_code=504, detail={
            "code": "study_provider_timeout",
            "message": "The AI took too long to respond. Your session is saved — tap Retry.",
        }) from None
    except ChatProviderError as error:
        raise HTTPException(status_code=error.http_status, detail={
            "code": error.code, "category": error.category,
            "message": "The AI could not respond right now. Your session is saved — tap Retry in a few seconds.",
        }) from None
    except ValueError:
        raise HTTPException(status_code=502, detail={
            "code": "study_invalid_response",
            "message": "The AI returned an invalid response. Your session is saved — tap Retry.",
        }) from None


def _build_pack(user: VerifiedUser, session: dict, model_id: str | None):
    with _ai_call(user, model_id) as (model, timeout, complete, state):
        message, instruction = build_pack_request(session["topic"], session["duration_minutes"])
        try:
            pack = _generate(message, instruction, model, timeout, validate_study_pack)
        except HTTPException:
            study_store.mark_pack_failed(user.user_id, session["id"])
            raise
        complete()
        saved = study_store.save_pack(user.user_id, session["id"], pack)
        return saved, state["remaining"]


def _grade(user: VerifiedUser, session: dict, model_id: str | None):
    with _ai_call(user, model_id) as (model, timeout, complete, state):
        message, instruction = build_grading_request(
            session["topic"], session["_questions_full"], session["answers"],
        )
        try:
            grading = _generate(message, instruction, model, timeout, validate_grading)
        except HTTPException:
            # Answers stay saved; the user can retry grading without retyping.
            study_store.mark_grading_failed(user.user_id, session["id"])
            raise
        complete()
        saved = study_store.save_grading(user.user_id, session["id"], grading)
        return saved, state["remaining"]


@router.get("/study/sessions", response_model=StudySessionListResponse, tags=["study"])
def list_sessions(current_user: VerifiedUser = Depends(get_current_user)):
    _limit("list", current_user)
    try:
        sessions = study_store.list_sessions(current_user.user_id)
    except (OSError, sqlite3.Error):
        raise _storage_error("list") from None
    return StudySessionListResponse(sessions=[_response(item) for item in sessions])


@router.get(
    "/study/weekly-summary", response_model=WeeklyStudySummaryResponse, tags=["study"],
)
def weekly_summary(
    timezone_name: str = Query(default="UTC", alias="timezone", max_length=64),
    include_ai_tips: bool = False,
    current_user: VerifiedUser = Depends(get_current_user),
):
    """Last-7-days teacher report (Phase C2).

    Deterministic numbers/tips always return fast. AI tips are opt-in
    (``include_ai_tips=true``), signed-in only so guest quota is never
    spent on a dashboard card, compact, and any provider failure keeps
    the deterministic tips — this endpoint never fails because of AI.
    """
    _limit("weekly_summary", current_user, ai=include_ai_tips)
    zone = resolve_zone(timezone_name)
    since = (datetime.now(timezone.utc) - timedelta(days=8)).isoformat().replace("+00:00", "Z")
    try:
        sessions = study_store.list_sessions_since(current_user.user_id, since)
        tasks = workspace_store.list_tasks(current_user.user_id, include_completed=False)
    except (OSError, sqlite3.Error):
        raise _storage_error("weekly_summary") from None
    summary = build_weekly_summary(sessions, tasks, zone=zone)
    if include_ai_tips and not current_user.is_anonymous and summary["completed_sessions"]:
        try:
            model = resolve_chat_model(None, settings)
            message, instruction = build_tips_request(summary)
            reply = generate_chat_reply(
                message,
                model_selection_id=model.selection_id,
                history=[],
                document_context=[],
                configuration=settings,
                timeout_seconds=25,
                auto_retry=False,
                additional_system_instruction=instruction,
                response_validator=lambda text: validate_tips(text),
            )
            summary["tips"] = validate_tips(reply)
            summary["tips_source"] = "ai"
        except Exception:  # AI is an enhancement here, never a blocker.
            logger.info("weekly_tips_ai_fallback category=provider_or_validation")
    return WeeklyStudySummaryResponse(**summary)


@router.delete("/study/sessions/{session_id}", status_code=status.HTTP_204_NO_CONTENT, tags=["study"])
def delete_unfinished_session(
    session_id: UUID, current_user: VerifiedUser = Depends(get_current_user),
):
    """Remove the owner's own unfinished session so they can start new."""
    _limit("delete_session", current_user)
    session = _get_owned(current_user, session_id)
    if session["status"] == "completed":
        raise HTTPException(
            status_code=409,
            detail="Completed sessions stay in your report history and cannot be removed here.",
        )
    try:
        deleted = study_store.delete_unfinished_session(current_user.user_id, str(session_id))
    except (OSError, sqlite3.Error):
        raise _storage_error("delete_session") from None
    if not deleted:
        raise HTTPException(status_code=404, detail="Study session not found.")
    return None


@router.post(
    "/study/sessions", response_model=StudySessionResponse,
    status_code=status.HTTP_201_CREATED, tags=["study"],
)
def create_session(
    request: StudySessionCreate,
    confirmation_key: UUID | None = Header(default=None, alias="Idempotency-Key"),
    current_user: VerifiedUser = Depends(get_current_user),
):
    _limit("create", current_user, ai=True)
    topic = request.topic
    task_id = str(request.task_id) if request.task_id else None
    if task_id:
        try:
            task = workspace_store.get_task(current_user.user_id, task_id)
        except (OSError, sqlite3.Error):
            raise _storage_error("task_lookup") from None
        if task is None:
            raise HTTPException(status_code=404, detail="Task not found.")
        if not topic:
            topic = task["title"]
    if topic_needs_clarification(topic):
        raise HTTPException(status_code=422, detail={
            "code": "study_topic_unclear",
            "message": (
                "What exactly do you want to study? Add the subject and chapter, "
                "for example: Physics chapter 5, Laws of Motion."
            ),
        })
    try:
        session = study_store.create_session(
            current_user.user_id, topic=topic, task_id=task_id,
            duration_minutes=request.duration_minutes,
            confirmation_key=str(confirmation_key) if confirmation_key else None,
        )
    except StudyIdempotencyConflict:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="This confirmation key was already used for a different study session.",
        ) from None
    except (OSError, sqlite3.Error):
        raise _storage_error("create") from None
    if session["status"] != "pack_failed":
        # Idempotent replay of an already-built session.
        return _response(session)
    saved, remaining = _build_pack(current_user, session, request.model_id)
    return _response(saved, remaining)


@router.get("/study/sessions/{session_id}", response_model=StudySessionResponse, tags=["study"])
def get_session(session_id: UUID, current_user: VerifiedUser = Depends(get_current_user)):
    _limit("get", current_user)
    return _response(_get_owned(current_user, session_id))


@router.post("/study/sessions/{session_id}/pack", response_model=StudySessionResponse, tags=["study"])
def retry_pack(session_id: UUID, current_user: VerifiedUser = Depends(get_current_user)):
    _limit("pack", current_user, ai=True)
    session = _get_owned(current_user, session_id)
    if session["status"] != "pack_failed":
        return _response(session)
    saved, remaining = _build_pack(current_user, session, None)
    return _response(saved, remaining)


@router.post("/study/sessions/{session_id}/timer", response_model=StudySessionResponse, tags=["study"])
def timer_action(
    session_id: UUID, request: StudyTimerAction,
    current_user: VerifiedUser = Depends(get_current_user),
):
    _limit("timer", current_user)
    _get_owned(current_user, session_id)
    try:
        saved = study_store.timer_action(current_user.user_id, str(session_id), request.action)
    except StudyStateConflict as error:
        raise HTTPException(status_code=409, detail=str(error)) from None
    except (OSError, sqlite3.Error):
        raise _storage_error("timer") from None
    if saved is None:
        raise HTTPException(status_code=404, detail="Study session not found.")
    return _response(saved)


@router.post("/study/sessions/{session_id}/answers", response_model=StudySessionResponse, tags=["study"])
def submit_answers(
    session_id: UUID, request: StudyAnswersSubmit,
    current_user: VerifiedUser = Depends(get_current_user),
):
    _limit("answers", current_user, ai=True)
    session = _get_owned(current_user, session_id)
    if session["status"] == "completed":
        return _response(session)
    try:
        saved = study_store.save_answers(current_user.user_id, str(session_id), request.answers)
    except StudyStateConflict as error:
        raise HTTPException(status_code=409, detail=str(error)) from None
    except (OSError, sqlite3.Error):
        raise _storage_error("answers") from None
    if saved is None:
        raise HTTPException(status_code=404, detail="Study session not found.")
    graded, remaining = _grade(current_user, saved, request.model_id)
    return _response(graded, remaining)


@router.post("/study/sessions/{session_id}/grade", response_model=StudySessionResponse, tags=["study"])
def retry_grading(session_id: UUID, current_user: VerifiedUser = Depends(get_current_user)):
    _limit("grade", current_user, ai=True)
    session = _get_owned(current_user, session_id)
    if session["status"] == "completed":
        return _response(session)
    if session["status"] not in {"quiz", "grading_failed"} or len(session["answers"]) != 5:
        raise HTTPException(
            status_code=409,
            detail="Submit your quiz answers before grading.",
        )
    graded, remaining = _grade(current_user, session, None)
    return _response(graded, remaining)


def _completed_session(user: VerifiedUser, session_id: UUID) -> dict:
    session = _get_owned(user, session_id)
    if session["status"] != "completed" or not session["report"]:
        raise HTTPException(
            status_code=409,
            detail="Finish the quiz first — the report comes after grading.",
        )
    return session


@router.post(
    "/study/sessions/{session_id}/confirm-revision-task",
    response_model=StudySessionResponse, tags=["study"],
)
def confirm_revision_task(
    session_id: UUID, request: StudyConfirmAction,
    current_user: VerifiedUser = Depends(get_current_user),
):
    """Create tomorrow's revision task only after explicit confirmation."""
    _limit("confirm_revision", current_user)
    session = _completed_session(current_user, session_id)
    if session["revision_task_id"]:
        return _response(session)
    weak = session["report"]["weak_topics"]
    focus = ", ".join(weak) if weak else session["topic"]
    try:
        zone = ZoneInfo(request.timezone)
    except (ZoneInfoNotFoundError, ValueError):
        zone = timezone.utc
    tomorrow = datetime.now(zone).date() + timedelta(days=1)
    due_at = datetime.combine(tomorrow, time(hour=9), tzinfo=zone)
    confirmation_key = str(uuid5(
        NAMESPACE_URL, f"nexus-study-revision:{current_user.user_id}:{session_id}",
    ))
    try:
        task = workspace_store.create_task(
            current_user.user_id,
            {
                "title": f"Revise {session['topic']}"[:160],
                "description": (
                    f"Revision from your study session report "
                    f"({session['report']['score']}/{session['report']['total_questions']}). "
                    f"Focus on: {focus}."
                )[:2000],
                "due_at": due_at,
                "timezone": request.timezone,
            },
            confirmation_key=confirmation_key,
        )
        saved = study_store.link_revision_task(current_user.user_id, str(session_id), task["id"])
    except (OSError, sqlite3.Error):
        raise _storage_error("confirm_revision") from None
    return _response(saved or session)


@router.post(
    "/study/sessions/{session_id}/confirm-memory",
    response_model=StudySessionResponse, tags=["study"],
)
def confirm_memory(
    session_id: UUID, request: StudyConfirmAction,
    current_user: VerifiedUser = Depends(get_current_user),
):
    """Save weak topics to Personal Memory only after explicit confirmation."""
    _limit("confirm_memory", current_user)
    session = _completed_session(current_user, session_id)
    if session["memory_id"]:
        return _response(session)
    weak = session["report"]["weak_topics"]
    content = (
        f"Study session on {session['topic']}: scored "
        f"{session['report']['score']}/{session['report']['total_questions']}."
        + (f" Weak topics to revise: {', '.join(weak)}." if weak else " No weak topics.")
    )[:500]
    try:
        existing = next(
            (item for item in workspace_store.list_memories(current_user.user_id)
             if item["content"] == content),
            None,
        )
        memory = existing or workspace_store.create_memory(current_user.user_id, content)
        saved = study_store.link_memory(current_user.user_id, str(session_id), memory["id"])
    except MemoryLimitReached:
        raise HTTPException(
            status_code=409,
            detail="You have reached the saved-memory limit. Remove an item before adding another.",
        ) from None
    except (OSError, sqlite3.Error):
        raise _storage_error("confirm_memory") from None
    return _response(saved or session)
