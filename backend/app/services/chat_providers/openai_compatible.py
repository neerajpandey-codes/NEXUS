"""OpenAI Chat Completions-compatible adapter using the existing HTTPX dependency."""

import json
import logging
import math
import os
import re
import time
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime
from urllib.parse import urlsplit

import httpx

from app.schemas.chat import ChatHistoryTurn, DocumentContext
from app.services.chat_providers.base import ChatProviderError, ChatProviderTimeoutError
from app.services.gemini_chat import (
    ASSISTANT_IDENTITY_SYSTEM_INSTRUCTION,
    DOCUMENT_CONTEXT_SYSTEM_INSTRUCTION,
    PERSONAL_MEMORY_SYSTEM_INSTRUCTION,
    WEB_SEARCH_SYSTEM_INSTRUCTION,
)
from app.services.tavily_search import TavilySearchResult

MAX_PROVIDER_RESPONSE_BYTES = 2_000_000
logger = logging.getLogger(__name__)
_MISSING_RESPONSE_FIELD = object()
_UNKNOWN_RESPONSE_FIELD = object()
_SAFE_FINISH_REASONS = {"stop", "length", "tool_calls", "function_call", "content_filter", "refusal"}


def _safe_finish_reason(value) -> str:
    if not isinstance(value, str):
        return "unknown"
    normalized = value.strip().lower()
    return normalized if normalized in _SAFE_FINISH_REASONS else "other"


def _response_diagnostics(*, finish_reason, content, tool_calls, refusal) -> dict:
    content_present = None
    content_characters = None
    if content is _MISSING_RESPONSE_FIELD:
        content_present = False
        content_characters = 0
    elif content is not _UNKNOWN_RESPONSE_FIELD:
        content_present = bool(content)
        if isinstance(content, str):
            content_characters = len(content)

    tool_calls_present = None
    tool_call_count = None
    if tool_calls is _MISSING_RESPONSE_FIELD:
        tool_calls_present = False
        tool_call_count = 0
    elif tool_calls is not _UNKNOWN_RESPONSE_FIELD:
        tool_calls_present = bool(tool_calls)
        if isinstance(tool_calls, list):
            tool_call_count = len(tool_calls)

    refusal_present = None if refusal is _UNKNOWN_RESPONSE_FIELD else (
        False if refusal is _MISSING_RESPONSE_FIELD else bool(refusal)
    )
    return {
        "response_finish_reason": _safe_finish_reason(finish_reason),
        "response_content_present": content_present,
        "response_content_characters": content_characters,
        "response_tool_calls_present": tool_calls_present,
        "response_tool_call_count": tool_call_count,
        "response_refusal_present": refusal_present,
    }


def _log_timeout(provider, model_id: str, timeout_seconds: int, started: float, *, phase: str, exception_type: str) -> None:
    """Log bounded timeout metadata without request or provider response data."""
    safe_provider = re.sub(r"[^A-Za-z0-9_. -]", "", provider.provider_label)[:40] or "unknown"
    safe_model = re.sub(r"[^A-Za-z0-9_./:-]", "", model_id)[:120] or "unknown"
    safe_phase = phase if phase in {
        "connect", "request_write", "connection_pool", "response_headers",
        "response_body_reading", "before_response_headers",
        "wall_clock_deadline_response_body", "wall_clock_deadline_after_response",
    } else "unknown"
    safe_exception_type = exception_type if exception_type in {
        "ConnectTimeout", "ReadTimeout", "WriteTimeout", "PoolTimeout",
        "TimeoutException", "TimeoutError", "ChatProviderTimeoutError",
    } else "TimeoutException"
    logger.warning(
        "chat_provider_timeout provider=%s model=%s phase=%s timeout_seconds=%d "
        "elapsed_ms=%d timeout_exception_type=%s",
        safe_provider,
        safe_model,
        safe_phase,
        max(1, int(timeout_seconds)),
        max(0, int((time.monotonic() - started) * 1000)),
        safe_exception_type,
    )


def _parse_retry_after(value: str | None) -> int | None:
    """Parse a bounded Retry-After delta or HTTP date without exposing header data."""
    if not isinstance(value, str):
        return None
    value = value.strip()
    if not value or len(value) > 128:
        return None
    if value.isascii() and value.isdecimal():
        try:
            return int(value)
        except ValueError:
            return None
    try:
        retry_at = parsedate_to_datetime(value)
        if retry_at.tzinfo is None:
            retry_at = retry_at.replace(tzinfo=timezone.utc)
        return max(0, math.ceil((retry_at - datetime.now(timezone.utc)).total_seconds()))
    except (TypeError, ValueError, OverflowError):
        return None


def validate_openai_base_url(value: str) -> str | None:
    """Allow a server-configured HTTPS endpoint (or local HTTP development host)."""
    try:
        parsed = urlsplit(value.strip())
        hostname = parsed.hostname
        _ = parsed.port
    except (AttributeError, ValueError):
        return None
    if (
        parsed.scheme not in {"https", "http"}
        or not hostname
        or parsed.username is not None
        or parsed.password is not None
        or parsed.query
        or parsed.fragment
        or (parsed.scheme == "http" and hostname.lower() not in {"localhost", "127.0.0.1", "::1"})
    ):
        return None
    return value.strip().rstrip("/")


def _serialize_context(message: str, document_context, web_context, additional_system_instruction=None, personal_memory=None) -> tuple[str, str]:
    sections: list[str] = []
    instructions = [ASSISTANT_IDENTITY_SYSTEM_INSTRUCTION]
    if document_context:
        payload = [
            {"document_id": str(document.document_id), "filename": document.filename,
             "extracted_text": document.extracted_text}
            for document in document_context
        ]
        serialized = json.dumps(payload, ensure_ascii=False, separators=(",", ":"))
        serialized = serialized.replace("&", "\\u0026").replace("<", "\\u003c").replace(">", "\\u003e")
        sections.append(f"<document_context_untrusted_json>\n{serialized}\n</document_context_untrusted_json>")
        instructions.append(DOCUMENT_CONTEXT_SYSTEM_INSTRUCTION)
    if web_context:
        payload = [{"title": item.source.title, "url": item.source.url, "content": item.content} for item in web_context]
        serialized = json.dumps(payload, ensure_ascii=False, separators=(",", ":"))
        serialized = serialized.replace("&", "\\u0026").replace("<", "\\u003c").replace(">", "\\u003e")
        sections.append(f"<web_search_results_untrusted_json>\n{serialized}\n</web_search_results_untrusted_json>")
        instructions.append(WEB_SEARCH_SYSTEM_INSTRUCTION)
    if personal_memory:
        serialized = json.dumps(personal_memory, ensure_ascii=False, separators=(",", ":"))
        serialized = serialized.replace("&", "\\u0026").replace("<", "\\u003c").replace(">", "\\u003e")
        sections.append(f"<saved_personal_memories_untrusted_json>\n{serialized}\n</saved_personal_memories_untrusted_json>")
        instructions.append(PERSONAL_MEMORY_SYSTEM_INSTRUCTION)
    if additional_system_instruction:
        instructions.append(additional_system_instruction)
    current = "\n\n".join([*sections, f"<current_user_question>\n{message}\n</current_user_question>"]) if sections else message
    return " ".join(instructions), current


class OpenAICompatibleChatProvider:
    provider_label = "OpenAI-compatible"

    def __init__(self, *, api_key: str, base_url: str, timeout_seconds: int, local_address: str | None = None) -> None:
        self._api_key = api_key
        self._base_url = base_url
        self._timeout_seconds = max(1, timeout_seconds)
        self._local_address = local_address

    def _httpx_client_options(self) -> dict:
        """Prefer a provider-specific local address without bypassing HTTPX proxy settings."""
        proxy_environment = (
            "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY",
            "http_proxy", "https_proxy", "all_proxy",
        )
        if self._local_address and not any(os.environ.get(name) for name in proxy_environment):
            return {"transport": httpx.HTTPTransport(local_address=self._local_address)}
        return {}

    def generate_reply(
        self,
        message: str,
        *,
        history: list[ChatHistoryTurn],
        document_context: list[DocumentContext],
        model_id: str,
        web_context: list[TavilySearchResult] | None = None,
        timeout_seconds: int | None = None,
        additional_system_instruction: str | None = None,
        personal_memory: list[str] | None = None,
    ) -> str:
        system, current_message = _serialize_context(
            message, document_context, web_context, additional_system_instruction, personal_memory
        )
        messages = [{"role": "system", "content": system}]
        messages.extend({"role": turn.role, "content": turn.content} for turn in history)
        messages.append({"role": "user", "content": current_message})
        timeout = max(1, timeout_seconds or self._timeout_seconds)
        request_started = time.monotonic()
        deadline = request_started + timeout
        response_body = bytearray()
        response_headers_received = False
        request_phase = "before_response_headers"
        try:
            with httpx.Client(
                timeout=timeout, follow_redirects=False, **self._httpx_client_options()
            ) as client:
                with client.stream(
                    "POST",
                    f"{self._base_url}/chat/completions",
                    headers={"Authorization": f"Bearer {self._api_key}", "Content-Type": "application/json"},
                    json={"model": model_id, "messages": messages},
                ) as response:
                    response_headers_received = True
                    status_code = response.status_code
                    if status_code < 400:
                        request_phase = "response_body_reading"
                        for chunk in response.iter_bytes():
                            if time.monotonic() >= deadline:
                                _log_timeout(
                                    self, model_id, timeout, request_started,
                                    phase="wall_clock_deadline_response_body",
                                    exception_type="ChatProviderTimeoutError",
                                )
                                raise ChatProviderTimeoutError from None
                            response_body.extend(chunk)
                            if len(response_body) > MAX_PROVIDER_RESPONSE_BYTES:
                                raise ChatProviderError(
                                    "invalid_response", status_code,
                                    "The selected AI provider returned an invalid response.",
                                ) from None
                        if time.monotonic() >= deadline:
                            _log_timeout(
                                self, model_id, timeout, request_started,
                                phase="wall_clock_deadline_after_response",
                                exception_type="ChatProviderTimeoutError",
                            )
                            raise ChatProviderTimeoutError from None
        except httpx.TimeoutException as error:
            if isinstance(error, httpx.ConnectTimeout):
                phase = "connect"
            elif isinstance(error, httpx.WriteTimeout):
                phase = "request_write"
            elif isinstance(error, httpx.PoolTimeout):
                phase = "connection_pool"
            elif isinstance(error, httpx.ReadTimeout):
                phase = "response_body_reading" if response_headers_received else "response_headers"
            else:
                phase = request_phase
            _log_timeout(
                self, model_id, timeout, request_started,
                phase=phase, exception_type=type(error).__name__,
            )
            raise ChatProviderTimeoutError from None
        except TimeoutError as error:
            _log_timeout(
                self, model_id, timeout, request_started,
                phase=request_phase, exception_type=type(error).__name__,
            )
            raise ChatProviderTimeoutError from None
        except ChatProviderTimeoutError:
            raise
        except ChatProviderError:
            raise
        except httpx.HTTPError:
            raise ChatProviderError("network_error", None, "The selected AI provider could not be reached.") from None

        if status_code >= 400:
            http_status = 503 if status_code in (429, 502, 503) else 504 if status_code == 504 else 502
            if status_code in (401, 403):
                category, safe = "authentication_or_permission", "The selected AI provider is not configured correctly on the server."
            elif status_code == 429:
                category, safe = "rate_limited", "The selected AI provider is temporarily rate-limited. Please try again shortly."
            elif status_code in (502, 503, 504):
                category, safe = "provider_unavailable", "The selected AI provider is temporarily unavailable. Please try again shortly."
            elif 400 <= status_code < 500:
                category, safe = "invalid_request", "The selected AI provider rejected this request. Please try a different prompt or model."
            else:
                category, safe = "provider_error", "The selected AI provider could not complete this request. Please try again."
            retry_after_seconds = _parse_retry_after(response.headers.get("Retry-After")) if status_code == 429 else None
            raise ChatProviderError(
                category,
                status_code,
                safe,
                http_status=http_status,
                retry_after_seconds=retry_after_seconds,
            )

        finish_reason = None
        content = _UNKNOWN_RESPONSE_FIELD
        tool_calls = _UNKNOWN_RESPONSE_FIELD
        refusal = _UNKNOWN_RESPONSE_FIELD
        try:
            payload = json.loads(response_body)
            choice = payload["choices"][0]
            if not isinstance(choice, dict):
                raise TypeError("invalid_choice")
            finish_reason = choice.get("finish_reason")
            message = choice["message"]
            if not isinstance(message, dict):
                raise TypeError("invalid_message")
            tool_calls = message.get("tool_calls", _MISSING_RESPONSE_FIELD)
            refusal = message.get("refusal", _MISSING_RESPONSE_FIELD)
            content = message.get("content", _MISSING_RESPONSE_FIELD)
            response_metadata = _response_diagnostics(
                finish_reason=finish_reason, content=content, tool_calls=tool_calls, refusal=refusal,
            )
            has_tool_calls = tool_calls is not _MISSING_RESPONSE_FIELD and bool(tool_calls)
            if has_tool_calls or choice.get("finish_reason") in {"tool_calls", "function_call"}:
                raise ChatProviderError(
                    "unsupported_tool_call", response.status_code,
                    "The selected AI provider returned an unsupported tool call.",
                    **response_metadata,
                ) from None
            has_refusal = refusal is not _MISSING_RESPONSE_FIELD and bool(refusal)
            if has_refusal:
                raise ChatProviderError(
                    "content_refusal", response.status_code,
                    "The selected AI provider declined to provide this response.",
                    **response_metadata,
                ) from None
            if _safe_finish_reason(finish_reason) == "content_filter":
                raise ChatProviderError(
                    "content_filtered", response.status_code,
                    "The selected AI provider filtered this response.",
                    **response_metadata,
                ) from None
            if content is _MISSING_RESPONSE_FIELD:
                raise KeyError("content")
        except ChatProviderError:
            raise
        except (ValueError, KeyError, IndexError, TypeError, AttributeError):
            metadata = _response_diagnostics(
                finish_reason=finish_reason, content=content, tool_calls=tool_calls, refusal=refusal,
            )
            raise ChatProviderError(
                "invalid_response", response.status_code,
                "The selected AI provider returned an invalid response.", **metadata,
            ) from None
        if not isinstance(content, str):
            metadata = _response_diagnostics(
                finish_reason=finish_reason, content=content, tool_calls=tool_calls, refusal=refusal,
            )
            raise ChatProviderError(
                "invalid_response", response.status_code,
                "The selected AI provider returned an invalid response.", **metadata,
            )
        if not content.strip():
            metadata = _response_diagnostics(
                finish_reason=finish_reason, content=content, tool_calls=tool_calls, refusal=refusal,
            )
            raise ChatProviderError(
                "empty_response", response.status_code,
                "The selected AI provider returned an empty response.", **metadata,
            )
        return content.strip()


class GroqChatProvider(OpenAICompatibleChatProvider):
    """Groq's fixed OpenAI-compatible endpoint; model IDs stay server-configured."""

    BASE_URL = "https://api.groq.com/openai/v1"
    provider_label = "Groq"

    def __init__(self, *, api_key: str, timeout_seconds: int) -> None:
        super().__init__(api_key=api_key, base_url=self.BASE_URL, timeout_seconds=timeout_seconds)


class OpenRouterChatProvider(OpenAICompatibleChatProvider):
    """OpenRouter's fixed endpoint for explicitly configured free model IDs."""

    BASE_URL = "https://openrouter.ai/api/v1"
    provider_label = "OpenRouter"

    def __init__(self, *, api_key: str, timeout_seconds: int) -> None:
        super().__init__(
            api_key=api_key, base_url=self.BASE_URL, timeout_seconds=timeout_seconds,
            local_address="0.0.0.0",
        )
