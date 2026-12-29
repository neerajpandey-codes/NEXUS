"""Validated request and response models for AI chat."""

from typing import Literal
from uuid import UUID
from urllib.parse import urlsplit

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from app.core import config
from app.schemas.actions import ActionProposalResponse
from app.schemas.study import StudyProposalResponse
from app.schemas.tasks import TaskDeleteProposalResponse, TaskEditProposalResponse, TaskProposalResponse


class DocumentContext(BaseModel):
    """Extracted text for one conversation-scoped PDF."""

    model_config = ConfigDict(str_strip_whitespace=True, extra="forbid")

    document_id: UUID
    filename: str = Field(min_length=1, max_length=255)
    extracted_text: str = Field(min_length=1, max_length=100_000)

    @field_validator("filename")
    @classmethod
    def validate_filename(cls, value: str) -> str:
        if value in {".", ".."} or "/" in value or "\\" in value:
            raise ValueError("Filename must be a plain file name without path components.")
        if any(ord(character) < 32 or ord(character) == 127 for character in value):
            raise ValueError("Filename must not contain control characters.")
        return value


class ChatHistoryTurn(BaseModel):
    """A previous message included as context for the current turn."""

    model_config = ConfigDict(str_strip_whitespace=True, extra="forbid")

    role: Literal["user", "assistant"]
    content: str = Field(min_length=1, max_length=8000)
    task_edit_pending: bool = False
    task_delete_pending: bool = False
    action_pending: bool = False


class ChatPreferences(BaseModel):
    """Account-scoped personalization preferences sent with a chat turn."""

    model_config = ConfigDict(str_strip_whitespace=True, extra="forbid")

    response_style: Literal["concise", "balanced", "detailed"] = "balanced"
    language: Literal["english", "hinglish"] = "english"
    focus_start_hour: int | None = Field(default=None, ge=0, le=23)
    focus_end_hour: int | None = Field(default=None, ge=1, le=24)

    @model_validator(mode="after")
    def validate_focus_window(self) -> "ChatPreferences":
        if (self.focus_start_hour is None) != (self.focus_end_hour is None):
            raise ValueError("Focus hours need both a start and an end hour.")
        if self.focus_start_hour is not None and self.focus_end_hour <= self.focus_start_hour:
            raise ValueError("Focus end hour must be after the start hour.")
        return self


class ChatRequest(BaseModel):
    """One user turn submitted to the AI chat endpoint."""

    model_config = ConfigDict(str_strip_whitespace=True, extra="forbid")

    message: str = Field(min_length=1, max_length=8000)
    history: list[ChatHistoryTurn] = Field(default_factory=list, max_length=20)
    document_context: list[DocumentContext] = Field(default_factory=list, max_length=3)
    web_search: bool = False
    model_id: str | None = Field(default=None, min_length=1, max_length=300)
    timezone: str | None = Field(default=None, min_length=1, max_length=64)
    preferences: ChatPreferences | None = None

    @model_validator(mode="after")
    def validate_total_document_context(self) -> "ChatRequest":
        document_ids = [document.document_id for document in self.document_context]
        if len(document_ids) != len(set(document_ids)):
            raise ValueError("Each document context entry must have a unique document ID.")
        total_characters = sum(len(document.extracted_text) for document in self.document_context)
        maximum = config.settings.gemini_max_document_context_characters
        if total_characters > maximum:
            raise ValueError(f"Combined document context is limited to {maximum} characters.")
        return self


class CodingAssistantRequest(BaseModel):
    """A bounded coding task; submitted code is treated as untrusted text."""

    model_config = ConfigDict(str_strip_whitespace=True, extra="forbid")

    mode: Literal["generate_code", "explain_code", "debug_code", "refactor_code"]
    language: str = Field(min_length=1, max_length=40)
    code: str = Field(default="", max_length=24_000)
    instruction: str = Field(default="", max_length=8_000)
    model_id: str | None = Field(default=None, min_length=1, max_length=300)

    @field_validator("language")
    @classmethod
    def validate_language(cls, value: str) -> str:
        supported = {
            "python", "javascript", "typescript", "java", "c", "c++", "c#", "go",
            "rust", "php", "ruby", "swift", "kotlin", "sql", "html", "css", "bash",
        }
        normalized = value.strip().lower()
        if normalized not in supported:
            raise ValueError("Choose a supported programming language.")
        return normalized

    @model_validator(mode="after")
    def validate_task_content(self) -> "CodingAssistantRequest":
        if len(self.code) + len(self.instruction) > 30_000:
            raise ValueError("Combined code and instructions are limited to 30,000 characters.")
        if self.mode == "generate_code":
            if not self.instruction:
                raise ValueError("Describe the code you want generated.")
        elif not self.code:
            raise ValueError("Provide code to analyze.")
        if self.mode == "debug_code" and not self.instruction:
            raise ValueError("Describe the error or unexpected behavior.")
        return self


class CodingAssistantResponse(BaseModel):
    response: str = Field(min_length=1, max_length=30_000)
    guest_messages_remaining: int | None = Field(default=None, ge=0)


class ChatSource(BaseModel):
    """A validated web citation returned by Gemini grounding metadata."""

    model_config = ConfigDict(str_strip_whitespace=True, extra="forbid")

    title: str = Field(min_length=1, max_length=300)
    url: str = Field(min_length=1, max_length=2048)

    @field_validator("url")
    @classmethod
    def validate_web_url(cls, value: str) -> str:
        if any(ord(character) <= 32 or ord(character) == 127 for character in value):
            raise ValueError("Citation URL must not contain whitespace or control characters.")
        parsed = urlsplit(value)
        if parsed.scheme not in {"http", "https"} or not parsed.hostname or parsed.username or parsed.password:
            raise ValueError("Citation URL must be a valid HTTP or HTTPS address.")
        try:
            parsed.port
        except ValueError as error:
            raise ValueError("Citation URL must contain a valid port.") from error
        return value


class ChatResponse(BaseModel):
    """Text returned by Gemini and citations when grounding was enabled."""

    response: str
    sources: list[ChatSource] = Field(default_factory=list, max_length=10)
    guest_messages_remaining: int | None = Field(default=None, ge=0)
    task_proposal: TaskProposalResponse | None = None
    task_edit_proposal: TaskEditProposalResponse | None = None
    task_edit_pending: bool | None = None
    task_delete_proposal: TaskDeleteProposalResponse | None = None
    task_delete_pending: bool | None = None
    action_proposal: ActionProposalResponse | None = None
    action_pending: bool | None = None
    study_proposal: StudyProposalResponse | None = None


class ChatQuotaResponse(BaseModel):
    """Safe quota status for the authenticated account; no identity is returned."""

    is_guest_limited: bool
    limit: int | None = Field(default=None, ge=1)
    used: int | None = Field(default=None, ge=0)
    remaining: int | None = Field(default=None, ge=0)


class ConfiguredChatModelResponse(BaseModel):
    """Safe, read-only identity of the chat model configured on this server."""

    provider: str
    model_id: str | None = None
    configuration_status: Literal["configured", "not_configured"] = "not_configured"


class ProviderConfiguration(BaseModel):
    """Safe server-selected provider configuration without credentials."""

    provider_id: str | None = None
    model_id: str | None = None
    configuration_status: Literal["configured", "not_configured", "unsupported_configuration"]
    availability_status: Literal["not_verified"] = "not_verified"
    # Last-known outcome from real requests (not a live probe).
    last_status: Literal["ok", "error"] | None = None
    last_category: str | None = None
    last_checked_at: str | None = None


class WorkspaceProviderStatusResponse(BaseModel):
    chat: ProviderConfiguration
    image: ProviderConfiguration


class ChatModelInfo(BaseModel):
    selection_id: str
    provider_id: str
    provider_name: str
    model_id: str
    display_name: str
    capabilities: list[Literal["chat", "history", "pdf_context", "web_search"]]
    configured: bool


class ChatProviderInfo(BaseModel):
    provider_id: str
    display_name: str
    configured: bool
    configuration_message: str
    # Last-known outcome from real requests in this process (not a live
    # probe; None until the provider is actually used after startup).
    last_status: Literal["ok", "error"] | None = None
    last_category: str | None = None
    last_latency_ms: int | None = None
    last_fallback_used: bool = False
    last_checked_at: str | None = None


class ChatModelRegistryResponse(BaseModel):
    models: list[ChatModelInfo]
    providers: list[ChatProviderInfo]
    default_model_id: str | None = None
