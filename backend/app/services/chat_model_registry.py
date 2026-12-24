"""Server-owned registry for selectable chat model configurations."""

from dataclasses import dataclass
import re

from app.core.config import Settings, settings
from app.services.chat_providers.base import ChatModel
from app.services.chat_providers.openai_compatible import validate_openai_base_url

CHAT_CAPABILITIES = ("chat", "history", "pdf_context", "web_search")
_OPENROUTER_FREE_MODEL = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]*(?:/[A-Za-z0-9][A-Za-z0-9_.:-]*)+:free$")
# Only this current Groq chat model is enabled for a verified Free-tier account.
# Groq Developer-tier prices are non-zero, so the tier confirmation is mandatory.
GROQ_FREE_TIER_MODEL_ID = "openai/gpt-oss-20b"


def is_openrouter_free_model(model_id: str) -> bool:
    """Allow only OpenRouter's explicitly free variants or its free-only router."""
    normalized = model_id.strip()
    return normalized == "openrouter/free" or bool(_OPENROUTER_FREE_MODEL.fullmatch(normalized))


def provider_timeout_seconds(provider_id: str, configuration: Settings = settings) -> int:
    """Return the configured per-request budget for one provider."""
    return {
        "google_gemini": configuration.gemini_timeout_seconds,
        "openai_compatible": configuration.openai_timeout_seconds,
        "groq": configuration.groq_timeout_seconds,
        "openrouter": configuration.openrouter_timeout_seconds,
    }.get(provider_id, configuration.gemini_timeout_seconds)


@dataclass(frozen=True)
class ChatModelRegistry:
    models: tuple[ChatModel, ...]
    default_model_id: str | None
    providers: tuple[dict[str, str | bool], ...]

    def get(self, selection_id: str) -> ChatModel | None:
        return next((model for model in self.models if model.selection_id == selection_id), None)


def build_chat_model_registry(configuration: Settings = settings) -> ChatModelRegistry:
    gemini_model_id = configuration.gemini_model.strip()
    gemini_configured = bool((configuration.gemini_api_key or "").strip() and gemini_model_id)
    openai_model_id = configuration.openai_model.strip()
    normalized_openai_base = validate_openai_base_url(configuration.openai_base_url)
    openai_configured = bool(
        (configuration.openai_api_key or "").strip() and openai_model_id and normalized_openai_base
    )
    groq_model_id = configuration.groq_model.strip()
    groq_model_supported = groq_model_id == GROQ_FREE_TIER_MODEL_ID
    groq_configured = bool(
        (configuration.groq_api_key or "").strip()
        and groq_model_supported
        and configuration.groq_free_tier_confirmed
    )
    openrouter_model_id = configuration.openrouter_model.strip()
    openrouter_free_model = is_openrouter_free_model(openrouter_model_id) if openrouter_model_id else False
    openrouter_configured = bool(
        (configuration.openrouter_api_key or "").strip() and openrouter_free_model
    )

    models: list[ChatModel] = []
    if gemini_model_id:
        models.append(ChatModel(
            selection_id=f"google_gemini:{gemini_model_id}",
            provider_id="google_gemini",
            provider_name="Google Gemini",
            model_id=gemini_model_id,
            display_name=gemini_model_id,
            capabilities=CHAT_CAPABILITIES,
            configured=gemini_configured,
        ))
    if openai_model_id:
        models.append(ChatModel(
            selection_id=f"openai_compatible:{openai_model_id}",
            provider_id="openai_compatible",
            provider_name="OpenAI-compatible API",
            model_id=openai_model_id,
            display_name=openai_model_id,
            capabilities=CHAT_CAPABILITIES,
            configured=openai_configured,
        ))

    if groq_model_id:
        models.append(ChatModel(
            selection_id=f"groq:{groq_model_id}",
            provider_id="groq",
            provider_name="Groq",
            model_id=groq_model_id,
            display_name=groq_model_id,
            capabilities=CHAT_CAPABILITIES,
            configured=groq_configured,
        ))
    if openrouter_model_id:
        models.append(ChatModel(
            selection_id=f"openrouter:{openrouter_model_id}",
            provider_id="openrouter",
            provider_name="OpenRouter (free models only)",
            model_id=openrouter_model_id,
            display_name=openrouter_model_id,
            capabilities=CHAT_CAPABILITIES,
            configured=openrouter_configured,
        ))

    default_order = ("google_gemini", "groq", "openrouter") if configuration.groq_fallback_enabled else (
        "google_gemini", "openrouter",
    )
    configured_default = next((
        model for provider_id in default_order for model in models
        if model.provider_id == provider_id and model.configured
    ), None)
    if configured_default is None:
        configured_default = next((model for model in models if model.provider_id == "google_gemini"), None)
    default_model_id = (
        configured_default.selection_id if configured_default else
        (f"google_gemini:{gemini_model_id}" if gemini_model_id else None)
    )
    providers = (
        {"provider_id": "google_gemini", "display_name": "Google Gemini", "configured": gemini_configured,
         "configuration_message": "Configured on the server." if gemini_configured else "Gemini API key or model is not configured on the server."},
        {"provider_id": "openai_compatible", "display_name": "OpenAI-compatible API", "configured": openai_configured,
         "configuration_message": "Configured on the server." if openai_configured else "OpenAI-compatible API key, model, or HTTPS endpoint is not configured on the server."},
        {"provider_id": "groq", "display_name": "Groq", "configured": groq_configured,
         "configuration_message": (
             "Configured for the confirmed Free tier; automatic fallback is enabled." if groq_configured and configuration.groq_fallback_enabled else
             "Configured for the confirmed Free tier; automatic fallback is disabled." if groq_configured else
             "Groq is unavailable: only openai/gpt-oss-20b is allowed, and Free-tier eligibility must be confirmed." if groq_model_id else
             "Groq API key and the allowed Free-tier model ID are not configured on the server."
         )},
        {"provider_id": "openrouter", "display_name": "OpenRouter (free models only)", "configured": openrouter_configured,
         "configuration_message": "Configured with a free model ID." if openrouter_configured else
         ("OpenRouter model must be a free variant ending in :free or the free-only openrouter/free router." if openrouter_model_id and not openrouter_free_model else
          "OpenRouter API key and an explicit free model ID are not configured on the server.")},
    )
    return ChatModelRegistry(tuple(models), default_model_id, providers)


class ChatModelSelectionError(Exception):
    def __init__(self, message: str, *, status_code: int, category: str) -> None:
        super().__init__(message)
        self.status_code = status_code
        self.category = category


def resolve_chat_model(selection_id: str | None, configuration: Settings = settings) -> ChatModel:
    registry = build_chat_model_registry(configuration)
    requested_id = selection_id or registry.default_model_id
    if not requested_id:
        raise ChatModelSelectionError("No default chat model is configured on the server.", status_code=503, category="model_not_configured")
    model = registry.get(requested_id)
    if model is None:
        raise ChatModelSelectionError("The selected chat model is not supported by this server.", status_code=422, category="unknown_model")
    if not model.configured:
        raise ChatModelSelectionError("The selected chat model is not configured on the server.", status_code=503, category="model_not_configured")
    return model


def fallback_models(selected: ChatModel, configuration: Settings = settings) -> tuple[ChatModel, ...]:
    """Return the selected model and only later providers in the safe fallback chain.

    Existing OpenAI-compatible selections remain explicit and never fall through
    to another configured provider. The user-selected model is always first;
    the other configured providers follow as automatic fallback in both
    directions (Gemini <-> OpenRouter, Phase 8 reliability pulled forward),
    each attempted at most once by the shared service.
    """
    registry = build_chat_model_registry(configuration)
    order = ("google_gemini", "groq", "openrouter")
    if selected.provider_id not in order:
        return (selected,)
    start = order.index(selected.provider_id)
    candidates = []
    for provider_id in order[start:] + order[:start]:
        if provider_id == "groq" and selected.provider_id != "groq" and not configuration.groq_fallback_enabled:
            continue
        if provider_id == selected.provider_id:
            candidates.append(selected)
            continue
        candidate = next((item for item in registry.models if item.provider_id == provider_id and item.configured), None)
        if candidate:
            candidates.append(candidate)
    return tuple(candidates)
