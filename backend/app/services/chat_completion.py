"""Resolve and invoke chat provider adapters without route-level provider logic."""

import json
import logging
import re
import time
import uuid

from app.core.config import Settings, settings
from app.schemas.chat import ChatHistoryTurn, DocumentContext
from app.services.chat_model_registry import (
    ChatModelSelectionError,
    fallback_models,
    provider_timeout_seconds,
    resolve_chat_model,
)
from app.services.chat_providers.base import ChatProviderError, ChatProviderTimeoutError
from app.services.chat_providers.gemini import GeminiChatProvider
from app.services.chat_providers.openai_compatible import (
    GroqChatProvider,
    OpenAICompatibleChatProvider,
    OpenRouterChatProvider,
    validate_openai_base_url,
)
from app.services.provider_health import record_provider_outcome
from app.services.gemini_chat import GeminiProviderError, GeminiTimeoutError, generate_gemini_reply
from app.services.tavily_search import TavilySearchResult

logger = logging.getLogger(__name__)
OPENROUTER_RATE_LIMIT_MIN_RETRY_BUDGET_SECONDS = 5
OPENROUTER_RATE_LIMIT_DEADLINE_MARGIN_SECONDS = 1


def _create_provider(model, configuration: Settings, *, gemini_generator):
    """Build one allowlisted adapter using backend-only credentials."""
    if model.provider_id == "google_gemini":
        return GeminiChatProvider(
            api_key=(configuration.gemini_api_key or "").strip(),
            timeout_seconds=configuration.gemini_timeout_seconds,
            retry_attempts=configuration.gemini_retry_attempts,
            retry_base_delay_seconds=configuration.gemini_retry_base_delay_seconds,
            generator=gemini_generator,
        )
    if model.provider_id == "openai_compatible":
        base_url = validate_openai_base_url(configuration.openai_base_url)
        if not base_url:
            raise ChatModelSelectionError("The selected chat model is not configured on the server.", status_code=503, category="model_not_configured")
        return OpenAICompatibleChatProvider(
            api_key=(configuration.openai_api_key or "").strip(),
            base_url=base_url,
            timeout_seconds=configuration.openai_timeout_seconds,
        )
    if model.provider_id == "groq":
        return GroqChatProvider(
            api_key=(configuration.groq_api_key or "").strip(),
            timeout_seconds=configuration.groq_timeout_seconds,
        )
    if model.provider_id == "openrouter":
        return OpenRouterChatProvider(
            api_key=(configuration.openrouter_api_key or "").strip(),
            timeout_seconds=configuration.openrouter_timeout_seconds,
        )
    raise ChatModelSelectionError("The selected chat model is not supported by this server.", status_code=422, category="unknown_model")


def _observe(request_id, candidate, *, outcome, category=None, latency_ms=None, fallback_used=False):
    """Structured log + last-known health. Never logs content or secrets."""
    record_provider_outcome(
        candidate.provider_id, ok=outcome == "ok", category=category,
        latency_ms=latency_ms, fallback_used=fallback_used,
    )
    logger.info("chat_provider_event %s", json.dumps({
        "request_id": request_id, "provider": candidate.provider_id,
        "model": candidate.model_id, "outcome": outcome,
        "category": category, "latency_ms": latency_ms,
        "fallback_used": bool(fallback_used),
    }, separators=(",", ":")))


def _is_retryable_provider_failure(error: Exception) -> bool:
    if isinstance(error, ChatProviderTimeoutError):
        return True
    if not isinstance(error, ChatProviderError):
        return False
    # Provider-side invalid/config failures also fall through: another
    # configured provider may accept the same request (live 2026-12-24:
    # Gemini "invalid_argument" on a plain hello, OpenRouter never tried).
    # User-caused validation (documents, timezone, task data) happens in
    # the route before any provider call, so it never reaches this check.
    if error.category in {
        "rate_limited", "quota_exhausted", "provider_overloaded",
        "provider_unavailable", "network_error", "empty_response",
        "provider_error", "provider_timeout", "unavailable",
        "invalid_request", "invalid_argument", "invalid_response",
        "model_not_found", "authentication_or_permission",
    }:
        return True
    return error.provider_status in {408, 425, 429, 500, 502, 503, 504}


def generate_chat_reply(
    message: str,
    *,
    model_selection_id: str | None,
    history: list[ChatHistoryTurn],
    document_context: list[DocumentContext],
    web_context: list[TavilySearchResult] | None = None,
    configuration: Settings = settings,
    timeout_seconds: int | None = None,
    additional_system_instruction: str | None = None,
    personal_memory: list[str] | None = None,
    gemini_generator=generate_gemini_reply,
    response_validator=None,
) -> str:
    """Generate a reply, falling back across configured providers.

    ``response_validator`` (structured task/action calls) raises on invalid
    output; that counts as a transient provider failure, so the next
    configured provider is tried within the same total budget. If every
    provider fails validation, the validator's error is re-raised.
    """
    model = resolve_chat_model(model_selection_id, configuration)
    candidates = fallback_models(model, configuration)
    total_budget = max(1, timeout_seconds or provider_timeout_seconds(model.provider_id, configuration))
    minimum_attempt_budget = 1
    # Reserve fixed, non-overlapping time slices for the planned chain. If a
    # provider fails quickly, do not hand its unused slice to later providers;
    # this keeps retries inside the original end-to-end request budget.
    # Keep provider calls inside fixed non-overlapping slices of the request budget.
    max_candidates = max(1, total_budget // minimum_attempt_budget)
    candidates = candidates[:max_candidates]
    per_attempt_budget = max(minimum_attempt_budget, total_budget // len(candidates))
    deadline = time.monotonic() + total_budget
    request_id = uuid.uuid4().hex[:12]
    last_retryable_error: Exception | None = None

    for index, candidate in enumerate(candidates):
        remaining = deadline - time.monotonic()
        if remaining < minimum_attempt_budget:
            raise ChatProviderTimeoutError from last_retryable_error
        attempt_budget = min(
            max(minimum_attempt_budget, provider_timeout_seconds(candidate.provider_id, configuration)),
            per_attempt_budget,
            int(remaining),
        )
        if attempt_budget < minimum_attempt_budget:
            raise ChatProviderTimeoutError from last_retryable_error
        provider = _create_provider(candidate, configuration, gemini_generator=gemini_generator)
        attempt_started = time.monotonic()
        attempt_deadline = min(deadline, time.monotonic() + attempt_budget)
        try:
            reply = provider.generate_reply(
                message,
                history=history,
                document_context=document_context,
                **({"web_context": web_context} if web_context is not None else {}),
                **({"additional_system_instruction": additional_system_instruction} if additional_system_instruction else {}),
                **({"personal_memory": personal_memory} if personal_memory else {}),
                model_id=candidate.model_id,
                timeout_seconds=attempt_budget,
            )
            if response_validator is not None:
                try:
                    response_validator(reply)
                except Exception as validation_error:
                    if index + 1 >= len(candidates):
                        raise
                    last_retryable_error = validation_error
                    _observe(request_id, candidate, outcome="error",
                             category="invalid_structured_output",
                             latency_ms=int((time.monotonic() - attempt_started) * 1000),
                             fallback_used=index > 0)
                    logger.warning(
                        "Chat provider fallback provider=%s category=invalid_structured_output",
                        candidate.provider_id,
                    )
                    continue
            _observe(request_id, candidate, outcome="ok",
                     latency_ms=int((time.monotonic() - attempt_started) * 1000),
                     fallback_used=index > 0)
            return reply
        except (GeminiProviderError, GeminiTimeoutError, ChatProviderError, ChatProviderTimeoutError) as error:
            if (
                candidate.provider_id == "openrouter"
                and isinstance(error, ChatProviderError)
                and error.category == "rate_limited"
                and error.provider_status == 429
            ):
                delay_seconds = max(1, error.retry_after_seconds or 1)
                remaining_attempt = attempt_deadline - time.monotonic()
                required_window = (
                    delay_seconds
                    + OPENROUTER_RATE_LIMIT_MIN_RETRY_BUDGET_SECONDS
                    + OPENROUTER_RATE_LIMIT_DEADLINE_MARGIN_SECONDS
                )
                if remaining_attempt > required_window:
                    logger.info(
                        "Chat provider rate-limit retry provider=openrouter retry_after_seconds=%d outcome=scheduled",
                        delay_seconds,
                    )
                    time.sleep(delay_seconds)
                    retry_remaining = attempt_deadline - time.monotonic()
                    retry_budget = min(
                        provider_timeout_seconds(candidate.provider_id, configuration),
                        int(retry_remaining),
                    )
                    if retry_budget >= OPENROUTER_RATE_LIMIT_MIN_RETRY_BUDGET_SECONDS:
                        try:
                            retry_reply = provider.generate_reply(
                                message,
                                history=history,
                                document_context=document_context,
                                **({"web_context": web_context} if web_context is not None else {}),
                                **({"additional_system_instruction": additional_system_instruction} if additional_system_instruction else {}),
                                **({"personal_memory": personal_memory} if personal_memory else {}),
                                model_id=candidate.model_id,
                                timeout_seconds=retry_budget,
                            )
                            _observe(request_id, candidate, outcome="ok",
                                     latency_ms=int((time.monotonic() - attempt_started) * 1000),
                                     fallback_used=index > 0)
                            return retry_reply
                        except (GeminiProviderError, GeminiTimeoutError, ChatProviderError, ChatProviderTimeoutError) as retry_error:
                            error = retry_error
                else:
                    logger.info(
                        "Chat provider rate-limit retry provider=openrouter outcome=skipped insufficient_deadline=true"
                    )
            _observe(request_id, candidate, outcome="error",
                     category=error.category if isinstance(error, ChatProviderError) else "timeout",
                     latency_ms=int((time.monotonic() - attempt_started) * 1000),
                     fallback_used=index > 0)
            has_next = index + 1 < len(candidates)
            if not has_next or not _is_retryable_provider_failure(error):
                raise
            last_retryable_error = error
            category = error.category if isinstance(error, ChatProviderError) else "timeout"
            status_code = error.provider_status if isinstance(error, ChatProviderError) else None
            safe_category = re.sub(r"[^A-Za-z0-9_.]", "", category)[:60] or "unknown"
            logger.warning(
                "Chat provider fallback provider=%s category=%s upstream_status=%s",
                candidate.provider_id,
                safe_category,
                status_code if status_code in range(100, 600) else "none",
            )

    raise ChatProviderTimeoutError from last_retryable_error
