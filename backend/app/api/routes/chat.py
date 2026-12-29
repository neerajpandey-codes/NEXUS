"""AI chat route; secrets and provider calls stay on the backend."""

import logging
import sqlite3
import time
from datetime import datetime
from uuid import uuid4

from fastapi import APIRouter, Depends, HTTPException, status

from app.core.config import settings
from app.core.dependencies import get_current_user
from app.core.rate_limiting import enforce_user_rate_limit
from app.schemas.chat import (
    ChatQuotaResponse,
    ChatRequest,
    ChatResponse,
    ChatModelInfo,
    ChatProviderInfo,
    ChatModelRegistryResponse,
    ConfiguredChatModelResponse,
    ProviderConfiguration,
    WorkspaceProviderStatusResponse,
)
from app.schemas.study import StudyProposalResponse
from app.schemas.tasks import TaskDeleteProposalResponse, TaskEditProposalResponse, TaskProposalResponse
from app.core.supabase_auth import VerifiedUser
from app.services.chat_completion import generate_chat_reply
from app.services.chat_model_registry import ChatModelSelectionError, build_chat_model_registry, provider_timeout_seconds, resolve_chat_model
from app.services.chat_providers.base import ChatProviderError, ChatProviderTimeoutError
from app.services.guest_chat_quota import (
    GuestChatQuotaBusy,
    GuestChatQuotaExhausted,
    guest_chat_quota_store,
)
from app.services.provider_health import provider_health_snapshot
from app.services.owner_profile import owner_context_instruction, owner_profile_store, resolve_owner_user_id
from app.services.task_store import workspace_store
from app.services.task_assistant import (
    TASK_PROPOSAL_INSTRUCTION,
    TASK_EDIT_INSTRUCTION,
    TASK_EDIT_CONTINUATION_INSTRUCTION,
    TASK_DELETE_INSTRUCTION,
    TASK_DELETE_CONTINUATION_INSTRUCTION,
    TASK_EDIT_MAX_CANDIDATES,
    TaskAssistantParseError,
    build_task_agenda_response,
    build_task_edit_context,
    build_task_assistant_instruction,
    is_explicit_task_creation_request,
    is_task_intent_candidate,
    is_task_edit_intent_candidate,
    is_task_delete_intent_candidate,
    pending_task_edit_request,
    pending_task_delete_request,
    select_task_edit_candidates,
    task_agenda_scope,
    parse_task_edit_output,
    parse_task_delete_output,
    parse_task_assistant_output,
    resolve_user_timezone,
)
from app.schemas.actions import ActionProposalResponse
from app.services.action_engine import (
    ACTION_PLAN_INSTRUCTION,
    build_memory_proposal,
    build_task_status_proposal,
    SCHEDULE_CLARIFICATION,
    is_schedule_confirmation,
    is_task_plan_candidate,
    is_vague_schedule_request,
    memory_save_content,
    parse_explicit_plan,
    parse_explicit_task_create,
    parse_task_plan_output,
    pending_action_request,
    pending_schedule_request,
    task_status_target,
)
from app.services.image_providers.ovhcloud import OVHcloudSDXLProvider
from app.services.personalization import (
    build_next_task_response,
    durable_preference_content,
    is_next_task_request,
    preference_instruction,
)
from app.services.study_chat import (
    build_study_context_instruction,
    build_study_note,
    parse_study_intent,
    study_clarification_text,
    study_proposal_text,
)
from app.services.study_store import study_store
from app.services.tavily_search import (
    TavilyNoResultsError,
    TavilySearchError,
    TavilySearchTimeoutError,
    search_tavily,
)

router = APIRouter()
logger = logging.getLogger(__name__)


def _quota_lease_seconds(*, provider_timeout_seconds: int, web_search: bool, search_timeout_seconds: int) -> int:
    """Keep reservations longer than the bounded provider request budget."""
    return max(900, provider_timeout_seconds
               + (search_timeout_seconds if web_search else 0) + 300)


@router.get("/models/current", response_model=ConfiguredChatModelResponse, tags=["models"])
def get_configured_chat_model(
    _current_user: VerifiedUser = Depends(get_current_user),
) -> ConfiguredChatModelResponse:
    """Return the server-selected chat model without exposing provider secrets."""
    registry = build_chat_model_registry(settings)
    model = registry.get(registry.default_model_id) if registry.default_model_id else None
    return ConfiguredChatModelResponse(
        provider=model.provider_name if model else "Google Gemini",
        model_id=model.model_id if model else (settings.gemini_model.strip() or None),
        configuration_status="configured" if model and model.configured else "not_configured",
    )


@router.get("/models/registry", response_model=ChatModelRegistryResponse, tags=["models"])
def get_chat_model_registry(
    _current_user: VerifiedUser = Depends(get_current_user),
) -> ChatModelRegistryResponse:
    """Return supported model metadata without exposing provider credentials."""
    registry = build_chat_model_registry(settings)
    return ChatModelRegistryResponse(
        models=[ChatModelInfo(
            selection_id=model.selection_id,
            provider_id=model.provider_id,
            provider_name=model.provider_name,
            model_id=model.model_id,
            display_name=model.display_name,
            capabilities=list(model.capabilities),
            configured=model.configured,
        ) for model in registry.models],
        providers=[
            ChatProviderInfo(**provider, **provider_health_snapshot().get(provider["provider_id"], {}))
            for provider in registry.providers
        ],
        default_model_id=registry.default_model_id,
    )


@router.get("/models/status", response_model=WorkspaceProviderStatusResponse, tags=["models"])
def get_workspace_provider_status(
    _current_user: VerifiedUser = Depends(get_current_user),
) -> WorkspaceProviderStatusResponse:
    """Report server configuration without performing live provider checks."""
    registry = build_chat_model_registry(settings)
    chat_model = registry.get(registry.default_model_id) if registry.default_model_id else None
    _health = provider_health_snapshot().get(
        chat_model.provider_id if chat_model else "google_gemini", {}
    )
    chat_status = ProviderConfiguration(
        provider_id=chat_model.provider_id if chat_model else "google_gemini",
        model_id=chat_model.model_id if chat_model else (settings.gemini_model or None),
        configuration_status="configured" if chat_model and chat_model.configured else "not_configured",
        last_status=_health.get("last_status"),
        last_category=_health.get("last_category"),
        last_checked_at=_health.get("last_checked_at"),
    )

    if settings.image_provider == "ovhcloud":
        image_provider = OVHcloudSDXLProvider()
        image_status = ProviderConfiguration(
            provider_id=image_provider.provider_id,
            model_id=image_provider.model_id,
            configuration_status="configured",
        )
    elif settings.image_provider == "google_gemini":
        # Model has a server default; only the API key gates configuration.
        image_configured = bool((settings.gemini_api_key or "").strip().strip("'\""))
        image_status = ProviderConfiguration(
            provider_id="google_gemini",
            model_id=(settings.gemini_image_model or "").strip().strip("'\"") or "gemini-3.1-flash-image",
            configuration_status="configured" if image_configured else "not_configured",
        )
    else:
        image_status = ProviderConfiguration(
            configuration_status="unsupported_configuration",
        )
    return WorkspaceProviderStatusResponse(chat=chat_status, image=image_status)


@router.get("/chat/quota", response_model=ChatQuotaResponse, tags=["chat"])
def get_chat_quota(
    current_user: VerifiedUser = Depends(get_current_user),
) -> ChatQuotaResponse:
    """Return guest quota status without exposing account identifiers."""
    if not current_user.is_anonymous:
        return ChatQuotaResponse(is_guest_limited=False)
    quota = guest_chat_quota_store.status(
        current_user.user_id, limit=settings.guest_chat_message_limit
    )
    return ChatQuotaResponse(
        is_guest_limited=True,
        limit=quota.limit,
        used=quota.used,
        remaining=quota.remaining,
    )


@router.post("/chat", response_model=ChatResponse, response_model_exclude_unset=True, tags=["chat"])
def post_chat(
    request: ChatRequest,
    current_user: VerifiedUser = Depends(get_current_user),
) -> ChatResponse:
    """Return one response from the server-validated selected chat model."""
    try:
        selected_model = resolve_chat_model(request.model_id, settings)
    except ChatModelSelectionError as error:
        raise HTTPException(
            status_code=error.status_code,
            detail={"code": error.category, "message": str(error)},
        ) from None

    enforce_user_rate_limit(
        endpoint="chat",
        user_id=current_user.user_id,
        limit=settings.chat_rate_limit_requests,
        window_seconds=settings.chat_rate_limit_window_seconds,
    )
    web_context = None
    provider_timeout = provider_timeout_seconds(selected_model.provider_id, settings)
    search_timeout_seconds = min(
        settings.tavily_timeout_seconds,
        max(1, provider_timeout // 4),
    )
    tavily_api_key = ""
    if request.web_search:
        tavily_api_key = (settings.tavily_api_key or "").strip()
        if not tavily_api_key:
            raise HTTPException(
                status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                detail={
                    "code": "web_search_not_configured",
                    "message": "Web Search is not configured on the server.",
                },
            )
    quota_reservation = None
    quota_completed = False
    if current_user.is_anonymous:
        try:
            quota_reservation = guest_chat_quota_store.reserve(
                current_user.user_id,
                limit=settings.guest_chat_message_limit,
                lease_seconds=_quota_lease_seconds(
                    provider_timeout_seconds=provider_timeout,
                    web_search=request.web_search,
                    search_timeout_seconds=search_timeout_seconds,
                ),
            )
        except GuestChatQuotaExhausted:
            raise HTTPException(
                status_code=status.HTTP_429_TOO_MANY_REQUESTS,
                detail={
                    "code": "guest_chat_quota_exhausted",
                    "limit": settings.guest_chat_message_limit,
                    "message": f"You have used all {settings.guest_chat_message_limit} guest chat messages. Create an account to continue chatting.",
                },
            ) from None
        except GuestChatQuotaBusy as error:
            raise HTTPException(
                status_code=status.HTTP_429_TOO_MANY_REQUESTS,
                detail={
                    "code": "guest_chat_quota_busy",
                    "message": "All available guest message slots are processing. Please try again shortly.",
                },
                headers={"Retry-After": str(error.retry_after_seconds)},
            ) from None

    try:
        if request.web_search:
            try:
                web_context = search_tavily(
                    request.message,
                    api_key=tavily_api_key,
                    timeout_seconds=search_timeout_seconds,
                    max_results=settings.tavily_max_results,
                    max_context_characters=settings.gemini_max_web_context_characters,
                )
            except TavilySearchTimeoutError:
                raise HTTPException(
                    status_code=status.HTTP_504_GATEWAY_TIMEOUT,
                    detail={"code": "web_search_timeout", "message": "Web Search took too long to respond. Please try again."},
                ) from None
            except TavilyNoResultsError:
                raise HTTPException(
                    status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
                    detail={"code": "web_search_no_results", "message": "Web Search found no usable results. Try a different query."},
                ) from None
            except TavilySearchError as error:
                if error.provider_status == 429:
                    response_status = status.HTTP_503_SERVICE_UNAVAILABLE
                    message = "Web Search is temporarily rate-limited. Please try again shortly."
                elif error.provider_status in (401, 403):
                    response_status = status.HTTP_503_SERVICE_UNAVAILABLE
                    message = "Web Search is not configured correctly on the server."
                else:
                    response_status = status.HTTP_502_BAD_GATEWAY
                    message = "Web Search is temporarily unavailable. Please try again."
                raise HTTPException(
                    status_code=response_status,
                    detail={"code": "web_search_failed", "category": error.category, "message": message},
                ) from None

        personal_memory = None
        try:
            personal_memory = workspace_store.relevant_memories_for_chat(
                current_user.user_id, request.message
            ) or None
        except (OSError, sqlite3.Error, RuntimeError, ValueError) as error:
            # Memory is optional context; failures must not block ordinary chat.
            logger.warning(
                "personal_memory_context_unavailable category=storage_unavailable exception_type=%s",
                type(error).__name__,
            )

        # Phase C1: chat knows the signed-in owner's study state.
        # Guests receive no study context; failures never block chat.
        study_sessions: list[dict] = []
        study_instruction = None
        study_note = None
        if not current_user.is_anonymous:
            try:
                study_sessions = study_store.list_sessions(current_user.user_id, limit=10)
                if study_sessions:
                    study_timezone = request.timezone or "UTC"
                    try:
                        study_now = datetime.now(resolve_user_timezone(study_timezone))
                    except TaskAssistantParseError:
                        study_timezone, study_now = "UTC", datetime.now(resolve_user_timezone("UTC"))
                    hinglish_reply = (
                        getattr(request.preferences, "language", "english") == "hinglish"
                    )
                    study_note = build_study_note(study_sessions, hinglish=hinglish_reply)
                    study_instruction = build_study_context_instruction(
                        study_sessions,
                        workspace_store.list_tasks(current_user.user_id),
                        workspace_store.list_memories(current_user.user_id),
                        timezone_name=study_timezone,
                        now=study_now,
                    )
            except (OSError, sqlite3.Error, RuntimeError, ValueError) as error:
                logger.warning(
                    "study_context_unavailable category=storage_unavailable exception_type=%s",
                    type(error).__name__,
                )
                study_sessions, study_instruction, study_note = [], None, None

        owner_instruction = None
        configured_owner_id = resolve_owner_user_id(settings.nexus_owner_user_id)
        if current_user.is_anonymous is False and current_user.user_id == configured_owner_id:
            try:
                owner_profile = owner_profile_store.get_or_create(current_user.user_id)
                owner_instruction = owner_context_instruction(owner_profile)
            except (OSError, sqlite3.Error, RuntimeError) as error:
                # Chat remains available if optional local profile context is unreadable.
                logger.warning(
                    "owner_context_unavailable category=storage_unavailable exception_type=%s",
                    type(error).__name__,
                )

        try:
            # Total budget must cover selected + fallback even when the
            # selected provider's own timeout is short (OpenRouter 30s
            # left Gemini fallback only ~12s; every reply timed out and
            # needed a manual Retry, live 2026-12-24). Bounded 60-90s.
            completion_timeout = max(
                1,
                min(90, max(60, provider_timeout))
                - (search_timeout_seconds if request.web_search else 0),
            )
            response_text = None
            task_proposal: TaskProposalResponse | None = None
            task_edit_proposal: TaskEditProposalResponse | None = None
            task_edit_pending = False
            task_delete_proposal: TaskDeleteProposalResponse | None = None
            task_delete_pending = False
            action_proposal: ActionProposalResponse | None = None
            action_pending = False
            study_proposal: StudyProposalResponse | None = None

            personalization_instruction = preference_instruction(request.preferences)

            def call_chat(*, timeout: int, additional_instruction: str | None = None,
                          response_validator=None, include_study_context: bool = False) -> str:
                # Study context only joins natural-language replies, never
                # structured-output parser calls.
                merged_instruction = "\n\n".join(
                    part for part in (
                        additional_instruction,
                        study_instruction if include_study_context else None,
                        personalization_instruction,
                    ) if part
                ) or None
                return generate_chat_reply(
                    request.message,
                    model_selection_id=selected_model.selection_id,
                    history=request.history,
                    document_context=request.document_context,
                    **({"web_context": web_context} if web_context is not None else {}),
                    configuration=settings,
                    timeout_seconds=timeout,
                    **({"additional_system_instruction": merged_instruction} if merged_instruction else {}),
                    **({"personal_memory": personal_memory} if personal_memory else {}),
                    **({"response_validator": response_validator} if response_validator else {}),
                )

            pending_delete_request = pending_task_delete_request(request.history)
            is_delete_follow_up = pending_delete_request is not None
            agenda_scope = task_agenda_scope(request.message)
            schedule_follow_up = (
                pending_schedule_request(request.history)
                if is_schedule_confirmation(request.message) else None
            )
            if schedule_follow_up is not None:
                # Typed "confirm"/"create them" after a schedule discussed
                # in chat: nothing was saved by the words alone. Rebuild a
                # real proposal card from the original request, or clarify.
                confirm_timezone = request.timezone or "UTC"
                try:
                    confirm_now = datetime.now(resolve_user_timezone(confirm_timezone))
                except TaskAssistantParseError:
                    raise HTTPException(
                        status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
                        detail={
                            "code": "invalid_task_timezone",
                            "message": "Your time zone could not be validated. Check your device time-zone setting and try again.",
                        },
                    ) from None
                rebuilt = parse_explicit_plan(
                    schedule_follow_up,
                    timezone_name=confirm_timezone, now=confirm_now,
                )
                if rebuilt is not None and rebuilt[2] is not None:
                    response_text, _decision, action_proposal = rebuilt
                    response_text = (
                        "Nothing was saved by that message alone — here is "
                        "the proposal card. " + response_text
                    )
                else:
                    response_text = (
                        "Nothing has been saved yet. " + SCHEDULE_CLARIFICATION
                    )
            elif is_next_task_request(request.message) and not is_delete_follow_up \
                    and pending_task_edit_request(request.history) is None:
                next_timezone = request.timezone or "UTC"
                try:
                    next_now = datetime.now(resolve_user_timezone(next_timezone))
                    next_tasks = workspace_store.list_tasks(current_user.user_id)
                except TaskAssistantParseError:
                    raise HTTPException(
                        status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
                        detail={
                            "code": "invalid_task_timezone",
                            "message": "Your time zone could not be validated. Check your device time-zone setting and try again.",
                        },
                    ) from None
                except (OSError, sqlite3.Error):
                    raise HTTPException(
                        status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                        detail="Your task list is temporarily unavailable. Please try again.",
                    ) from None
                response_text = build_next_task_response(
                    next_tasks, timezone_name=next_timezone, now=next_now,
                    preferences=request.preferences, study_note=study_note,
                )
            elif agenda_scope is not None and not is_delete_follow_up and pending_task_edit_request(request.history) is None:
                agenda_timezone = request.timezone or "UTC"
                try:
                    agenda_now = datetime.now(resolve_user_timezone(agenda_timezone))
                except TaskAssistantParseError:
                    raise HTTPException(
                        status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
                        detail={
                            "code": "invalid_task_timezone",
                            "message": "Your time zone could not be validated. Check your device time-zone setting and try again.",
                        },
                    ) from None
                try:
                    agenda_tasks = workspace_store.list_tasks(current_user.user_id)
                except (OSError, sqlite3.Error):
                    raise HTTPException(
                        status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                        detail="Your task list is temporarily unavailable. Please try again.",
                    ) from None
                response_text = build_task_agenda_response(
                    agenda_tasks, timezone_name=agenda_timezone, now=agenda_now,
                    scope=agenda_scope, study_note=study_note,
                )
            elif (
                parse_study_intent(request.message) is not None
                and not is_delete_follow_up
                and pending_task_edit_request(request.history) is None
                and pending_action_request(request.history) is None
                and not is_explicit_task_creation_request(request.message)
                and not is_task_plan_candidate(request.message)
            ):
                # Phase C1: chat can start study. Deterministic intent
                # parse (no AI call); the card is confirm-first and
                # nothing is created here.
                intent = parse_study_intent(request.message)
                if intent.decision == "clarification":
                    response_text = study_clarification_text(intent)
                else:
                    study_proposal = StudyProposalResponse(
                        topic=intent.topic,
                        duration_minutes=intent.duration_minutes,
                        confirmation_key=uuid4(),
                    )
                    response_text = study_proposal_text(intent)
            elif (
                task_status_target(request.message) is not None
                or pending_action_request(request.history) is not None
                or memory_save_content(request.message) is not None
                or durable_preference_content(request.message) is not None
                or is_task_plan_candidate(request.message)
            ):
                # Phase 6 Action Engine: proposals only, never execution here.
                pending_action = pending_action_request(request.history)
                status_target = task_status_target(request.message) or (
                    task_status_target(pending_action) if pending_action else None
                )
                memory_content = memory_save_content(request.message)
                suggested_memory = None if memory_content else durable_preference_content(request.message)
                if status_target is not None:
                    try:
                        existing_tasks = workspace_store.list_tasks(current_user.user_id)
                    except (OSError, sqlite3.Error):
                        raise HTTPException(
                            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                            detail="Your task list is temporarily unavailable. Please try again.",
                        ) from None
                    # A clarification reply names the task; the original
                    # request carries the complete/reopen verb.
                    reference = request.message
                    response_text, decision, action_proposal = build_task_status_proposal(
                        reference, existing_tasks, target_status=status_target,
                    )
                    if decision == "clarification" and pending_action is None:
                        action_pending = True
                    elif decision == "clarification":
                        action_pending = True
                elif memory_content is not None:
                    response_text, action_proposal = build_memory_proposal(memory_content)
                elif suggested_memory is not None:
                    response_text, action_proposal = build_memory_proposal(
                        suggested_memory, suggested=True
                    )
                else:
                    plan_timezone = request.timezone or "UTC"
                    try:
                        plan_now = datetime.now(resolve_user_timezone(plan_timezone))
                    except TaskAssistantParseError:
                        raise HTTPException(
                            status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
                            detail={
                                "code": "invalid_task_timezone",
                                "message": "Your time zone could not be validated. Check your device time-zone setting and try again.",
                            },
                        ) from None
                    # Explicit lists parse deterministically first (Phase
                    # 6.1): no model call, so no provider timeout and a
                    # missing time defaults to 9:00 AM in the proposal.
                    explicit_plan = parse_explicit_plan(
                        request.message, timezone_name=plan_timezone, now=plan_now,
                    )
                    plan_started = time.monotonic()
                    try:
                        if explicit_plan is not None:
                            response_text, decision, action_proposal = explicit_plan
                        elif is_vague_schedule_request(request.message):
                            # No concrete steps: clarify deterministically
                            # instead of a model call that can time out.
                            response_text = SCHEDULE_CLARIFICATION
                            decision = "clarification"
                            action_proposal = None
                        else:
                            # Free-form plan: model path with one retry on
                            # provider timeout before giving up.
                            structured_output = None
                            for attempt in (1, 2):
                                try:
                                    structured_output = call_chat(
                                        timeout=completion_timeout,
                                        response_validator=lambda output: parse_task_plan_output(
                                            output, timezone_name=plan_timezone, now=plan_now),
                                        additional_instruction=(
                                            ACTION_PLAN_INSTRUCTION
                                            + (f"\n\nVerified owner context: {owner_instruction}" if owner_instruction else "")
                                            + build_task_assistant_instruction(
                                                timezone_name=plan_timezone, now=plan_now,
                                            )
                                        ),
                                    )
                                    break
                                except ChatProviderTimeoutError:
                                    if attempt == 2:
                                        raise
                                    logger.warning("action_plan_timeout_retry attempt=1")
                            response_text, decision, action_proposal = parse_task_plan_output(
                                structured_output, timezone_name=plan_timezone, now=plan_now,
                            )
                        if decision == "not_plan":
                            response_text = (
                                "I couldn't prepare a multi-task plan for your review. "
                                "Please describe the plan steps and try again."
                            )
                            action_proposal = None
                    except TaskAssistantParseError as error:
                        logger.warning(
                            "action_plan_parse_failed category=invalid_structured_output exception_type=%s",
                            type(error).__name__,
                        )
                        if completion_timeout - (time.monotonic() - plan_started) <= 0:
                            raise ChatProviderTimeoutError from None
                        response_text = (
                            "I couldn't safely prepare that plan. "
                            "Please restate the plan steps and try again."
                        )
                        action_proposal = None
            elif is_task_delete_intent_candidate(request.message) or is_delete_follow_up:
                delete_timezone = request.timezone or "UTC"
                try:
                    delete_now = datetime.now(resolve_user_timezone(delete_timezone))
                except TaskAssistantParseError:
                    raise HTTPException(
                        status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
                        detail={
                            "code": "invalid_task_timezone",
                            "message": "Your time zone could not be validated. Check your device time-zone setting and try again.",
                        },
                    ) from None
                try:
                    existing_tasks = workspace_store.list_tasks(current_user.user_id)
                except (OSError, sqlite3.Error):
                    raise HTTPException(
                        status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                        detail="Your task list is temporarily unavailable. Please try again.",
                    ) from None
                if not existing_tasks:
                    response_text = "You do not have any saved tasks to delete yet."
                else:
                    # A clarification reply usually names the distinguishing
                    # words; prefer it alone so the original broad wording
                    # does not keep matching every candidate.
                    candidate_tasks = (
                        select_task_edit_candidates(request.message, existing_tasks)
                        if is_delete_follow_up else []
                    )
                    if len(candidate_tasks) != 1:
                        delete_reference = (
                            f"{pending_delete_request}\n{request.message}"
                            if pending_delete_request is not None else request.message
                        )
                        candidate_tasks = select_task_edit_candidates(delete_reference, existing_tasks)
                    if is_delete_follow_up and len(candidate_tasks) > 1:
                        exact = [
                            task for task in candidate_tasks
                            if str(task["title"]).strip().casefold() == request.message.strip().casefold()
                        ]
                        if len(exact) == 1:
                            candidate_tasks = exact
                    if not candidate_tasks:
                        response_text = "I couldn't match that request to a saved task. Please mention a distinctive word from the task title."
                        task_delete_pending = True
                    elif len(candidate_tasks) > TASK_EDIT_MAX_CANDIDATES:
                        response_text = "I found several possible tasks. Please include a more specific word from the task title so I can identify the right one."
                        task_delete_pending = True
                    elif len(candidate_tasks) > 1:
                        choices = "; ".join(f'“{task["title"]}”' for task in candidate_tasks)
                        response_text = f"I found more than one task that could match: {choices}. Please reply with more of the exact task title so I can identify the right one."
                        task_delete_pending = True
                    else:
                        delete_started = time.monotonic()
                        try:
                            structured_output = call_chat(
                                timeout=completion_timeout,
                                response_validator=lambda output: parse_task_delete_output(
                                    output, tasks=existing_tasks,
                                    candidate_task_ids={str(task["id"]) for task in candidate_tasks}),
                                additional_instruction=(
                                    TASK_DELETE_INSTRUCTION
                                    + ("\n\n" + TASK_DELETE_CONTINUATION_INSTRUCTION if is_delete_follow_up else "")
                                    + (f"\n\nVerified owner context: {owner_instruction}" if owner_instruction else "")
                                    + build_task_assistant_instruction(
                                        timezone_name=delete_timezone,
                                        now=delete_now,
                                    )
                                    + build_task_edit_context(candidate_tasks)
                                ),
                            )
                            response_text, decision, task_delete_proposal = parse_task_delete_output(
                                structured_output,
                                tasks=existing_tasks,
                                candidate_task_ids={str(task["id"]) for task in candidate_tasks},
                            )
                            if decision == "not_task":
                                response_text = "I couldn't identify a task deletion to prepare. Please tell me which task you want deleted."
                                task_delete_proposal = None
                            elif decision in {"clarification", "ambiguous"}:
                                task_delete_pending = True
                        except TaskAssistantParseError as error:
                            logger.warning(
                                "task_delete_assistant_parse_failed category=invalid_structured_output exception_type=%s",
                                type(error).__name__,
                            )
                            if completion_timeout - (time.monotonic() - delete_started) <= 0:
                                raise ChatProviderTimeoutError from None
                            response_text = "I couldn't safely prepare that task deletion. Please restate which task you want deleted and try again."
                            task_delete_proposal = None
            elif is_task_edit_intent_candidate(request.message) or pending_task_edit_request(request.history) is not None:
                pending_edit_request = pending_task_edit_request(request.history)
                is_edit_follow_up = pending_edit_request is not None
                edit_reference = (
                    f"{pending_edit_request}\n{request.message}"
                    if pending_edit_request is not None else request.message
                )
                edit_timezone = request.timezone or "UTC"
                try:
                    edit_now = datetime.now(resolve_user_timezone(edit_timezone))
                except TaskAssistantParseError:
                    raise HTTPException(
                        status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
                        detail={
                            "code": "invalid_task_timezone",
                            "message": "Your time zone could not be validated. Check your device time-zone setting and try again.",
                        },
                    ) from None
                try:
                    existing_tasks = workspace_store.list_tasks(current_user.user_id)
                except (OSError, sqlite3.Error):
                    raise HTTPException(
                        status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                        detail="Your task list is temporarily unavailable. Please try again.",
                    ) from None
                if not existing_tasks:
                    response_text = "You do not have any saved tasks to edit yet."
                else:
                    candidate_tasks = select_task_edit_candidates(edit_reference, existing_tasks)
                    if not candidate_tasks:
                        response_text = "I couldn't match that request to a saved task. Please mention a distinctive word from the task title."
                        task_edit_pending = True
                    elif len(candidate_tasks) > TASK_EDIT_MAX_CANDIDATES:
                        response_text = "I found several possible tasks. Please include a more specific word from the task title so I can identify the right one."
                        task_edit_pending = True
                    elif len(candidate_tasks) > 1:
                        response_text = "I found more than one task that could match. Please include more of the task title so I can identify the right one."
                        task_edit_pending = True
                    else:
                        edit_started = time.monotonic()
                        try:
                            structured_output = call_chat(
                                timeout=completion_timeout,
                                response_validator=lambda output: parse_task_edit_output(
                                    output, tasks=existing_tasks, timezone_name=edit_timezone,
                                    candidate_task_ids={str(task["id"]) for task in candidate_tasks}),
                                additional_instruction=(
                                    TASK_EDIT_INSTRUCTION
                                    + ("\n\n" + TASK_EDIT_CONTINUATION_INSTRUCTION if is_edit_follow_up else "")
                                    + (f"\n\nVerified owner context: {owner_instruction}" if owner_instruction else "")
                                    + build_task_assistant_instruction(
                                        timezone_name=edit_timezone,
                                        now=edit_now,
                                    )
                                    + build_task_edit_context(candidate_tasks)
                                ),
                            )
                            response_text, decision, task_edit_proposal = parse_task_edit_output(
                                structured_output,
                                tasks=existing_tasks,
                                timezone_name=edit_timezone,
                                candidate_task_ids={str(task["id"]) for task in candidate_tasks},
                            )
                            if decision == "not_task":
                                response_text = "I couldn't identify a task edit to prepare. Please tell me which task and field you want changed."
                                task_edit_proposal = None
                            elif decision in {"clarification", "ambiguous"}:
                                task_edit_pending = True
                        except TaskAssistantParseError as error:
                            logger.warning(
                                "task_edit_assistant_parse_failed category=invalid_structured_output exception_type=%s",
                                type(error).__name__,
                            )
                            if completion_timeout - (time.monotonic() - edit_started) <= 0:
                                raise ChatProviderTimeoutError from None
                            response_text = "I couldn't safely prepare that task edit. Please restate the requested change and try again."
                            task_edit_proposal = None
            elif is_task_intent_candidate(request.message):
                explicit_task_request = is_explicit_task_creation_request(request.message)
                timezone_name = request.timezone or "UTC"
                try:
                    local_now = datetime.now(resolve_user_timezone(timezone_name))
                except TaskAssistantParseError:
                    raise HTTPException(
                        status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
                        detail={
                            "code": "invalid_task_timezone",
                            "message": "Your time zone could not be validated. Check your device time-zone setting and try again.",
                        },
                    ) from None

                proposal_started = time.monotonic()
                try:
                    explicit_task = parse_explicit_task_create(
                        request.message, timezone_name=timezone_name, now=local_now)
                    if explicit_task is not None:
                        response_text, _decision, task_proposal = explicit_task
                        structured_output = None
                    else:
                        structured_output = call_chat(
                        timeout=completion_timeout,
                        response_validator=lambda output: parse_task_assistant_output(
                            output, timezone_name=timezone_name),
                        additional_instruction=(
                            TASK_PROPOSAL_INSTRUCTION
                            + (f"\n\nVerified owner context: {owner_instruction}" if owner_instruction else "")
                            + build_task_assistant_instruction(
                                timezone_name=timezone_name, now=local_now
                            )
                        ),
                        )
                    if structured_output is not None:
                        decision_text, decision, parsed_proposal = parse_task_assistant_output(
                            structured_output, timezone_name=timezone_name
                        )
                        if decision == "not_task":
                            response_text = (
                                "I couldn't prepare a task for your review. Please try stating the task and its due date or time again."
                                if explicit_task_request else decision_text
                            )
                        elif decision == "clarification":
                            response_text = decision_text
                        else:
                            response_text = decision_text
                            task_proposal = parsed_proposal
                except TaskAssistantParseError as error:
                    # Never let an explicit create request fall through to a free-form
                    # answer that could falsely claim the task was already saved.
                    logger.warning(
                        "task_assistant_parse_failed category=invalid_structured_output exception_type=%s",
                        type(error).__name__,
                    )
                    if explicit_task_request:
                        response_text = (
                            "I couldn't prepare a task for your review. Please try stating the task and its due date or time again."
                        )
                    else:
                        remaining = completion_timeout - (time.monotonic() - proposal_started)
                        if remaining <= 0:
                            raise ChatProviderTimeoutError from None
                        response_text = call_chat(
                            timeout=max(1, int(remaining)),
                            additional_instruction=owner_instruction,
                            include_study_context=True,
                        )
            else:
                response_text = call_chat(
                    timeout=completion_timeout,
                    additional_instruction=owner_instruction,
                    include_study_context=True,
                )
        except ChatProviderTimeoutError:
            raise HTTPException(
                status_code=status.HTTP_504_GATEWAY_TIMEOUT,
                detail={
                    "code": "provider_timeout",
                    "category": "timeout",
                    "retryable": True,
                    "message": "The AI service took too long to respond. Your message is kept \u2014 please retry.",
                },
            ) from None
        except ChatProviderError as error:
            raise HTTPException(
                status_code=error.http_status,
                detail={
                    "code": error.code,
                    "category": error.category,
                    "provider_status": error.provider_status,
                    "retryable": error.category in {
                        "rate_limited", "quota_exhausted", "provider_overloaded",
                        "provider_unavailable", "network_error", "empty_response",
                        "provider_error", "provider_timeout", "unavailable", "timeout",
                    },
                    "message": error.safe_message,
                },
            ) from None

        sources = [result.source for result in web_context] if web_context else []
        validated_response = ChatResponse(
            response=response_text,
            sources=sources,
            **({"task_proposal": task_proposal} if task_proposal is not None else {}),
            **({"task_edit_proposal": task_edit_proposal} if task_edit_proposal is not None else {}),
            **({"task_edit_pending": True} if task_edit_pending else {}),
            **({"task_delete_proposal": task_delete_proposal} if task_delete_proposal is not None else {}),
            **({"task_delete_pending": True} if task_delete_pending else {}),
            **({"action_proposal": action_proposal} if action_proposal is not None else {}),
            **({"action_pending": True} if action_pending else {}),
            **({"study_proposal": study_proposal} if study_proposal is not None else {}),
        )
        guest_remaining = None
        if quota_reservation is not None:
            try:
                quota = guest_chat_quota_store.complete(
                    quota_reservation, current_user.user_id,
                    limit=settings.guest_chat_message_limit,
                )
            except GuestChatQuotaExhausted:
                raise HTTPException(
                    status_code=status.HTTP_429_TOO_MANY_REQUESTS,
                    detail={
                        "code": "guest_chat_quota_exhausted",
                        "limit": settings.guest_chat_message_limit,
                        "message": f"You have used all {settings.guest_chat_message_limit} guest chat messages. Create an account to continue chatting.",
                    },
                ) from None
            except GuestChatQuotaBusy as error:
                raise HTTPException(
                    status_code=status.HTTP_429_TOO_MANY_REQUESTS,
                    detail={
                        "code": "guest_chat_quota_busy",
                        "message": "All available guest message slots are processing. Please try again shortly.",
                    },
                    headers={"Retry-After": str(error.retry_after_seconds)},
                ) from None
            guest_remaining = quota.remaining
            quota_completed = True
        if guest_remaining is None:
            return validated_response
        return validated_response.model_copy(update={"guest_messages_remaining": guest_remaining})
    finally:
        if quota_reservation is not None and not quota_completed:
            guest_chat_quota_store.release(quota_reservation, current_user.user_id)
