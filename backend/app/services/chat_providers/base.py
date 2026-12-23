"""Provider-independent chat contracts and safe failures."""

from dataclasses import dataclass
from typing import Protocol

from app.schemas.chat import ChatHistoryTurn, DocumentContext
from app.services.tavily_search import TavilySearchResult


class ChatProviderTimeoutError(Exception):
    """A provider request exceeded its bounded request time."""


class ChatProviderError(Exception):
    """Sanitized provider failure metadata used by the API layer."""

    def __init__(
        self,
        category: str,
        provider_status: int | None,
        safe_message: str,
        *,
        diagnostic_message: str | None = None,
        http_status: int = 502,
        code: str = "chat_provider_error",
        retry_after_seconds: int | None = None,
        response_finish_reason: str | None = None,
        response_content_present: bool | None = None,
        response_content_characters: int | None = None,
        response_tool_calls_present: bool | None = None,
        response_tool_call_count: int | None = None,
        response_refusal_present: bool | None = None,
    ) -> None:
        super().__init__(safe_message)
        self.category = category
        self.provider_status = provider_status
        self.safe_message = safe_message
        self.diagnostic_message = diagnostic_message or safe_message
        self.http_status = http_status
        self.code = code
        self.retry_after_seconds = retry_after_seconds
        # Safe, bounded response-shape diagnostics only; never attach provider
        # response bodies, prompts, or generated content to an exception.
        self.response_finish_reason = response_finish_reason
        self.response_content_present = response_content_present
        self.response_content_characters = response_content_characters
        self.response_tool_calls_present = response_tool_calls_present
        self.response_tool_call_count = response_tool_call_count
        self.response_refusal_present = response_refusal_present


@dataclass(frozen=True)
class ChatModel:
    selection_id: str
    provider_id: str
    provider_name: str
    model_id: str
    display_name: str
    capabilities: tuple[str, ...]
    configured: bool


class ChatProvider(Protocol):
    def generate_reply(
        self,
        message: str,
        *,
        history: list[ChatHistoryTurn],
        document_context: list[DocumentContext],
        web_context: list[TavilySearchResult] | None,
        model_id: str,
        timeout_seconds: int,
        additional_system_instruction: str | None = None,
        personal_memory: list[str] | None = None,
    ) -> str: ...
