"""Phase 8 reliability: provider health, structured errors, observability."""

import logging

from app.services.provider_health import (
    provider_health_snapshot,
    record_provider_outcome,
    reset_provider_health,
)


def test_provider_health_records_last_known_without_secrets():
    reset_provider_health()
    record_provider_outcome("openrouter", ok=False, category="rate_limited", latency_ms=1200)
    record_provider_outcome("google_gemini", ok=True, latency_ms=800, fallback_used=True)
    snap = provider_health_snapshot()
    assert snap["openrouter"]["last_status"] == "error"
    assert snap["openrouter"]["last_category"] == "rate_limited"
    assert snap["google_gemini"]["last_status"] == "ok"
    assert snap["google_gemini"]["last_fallback_used"] is True
    assert "key" not in str(snap).lower()
    reset_provider_health()
    assert provider_health_snapshot() == {}


def test_chat_completion_logs_structured_event_without_content(monkeypatch, caplog):
    from dataclasses import replace

    from app.core.config import settings
    from app.services import chat_completion
    from app.services.chat_completion import generate_chat_reply
    from app.services.chat_providers.base import ChatProviderError

    reset_provider_health()
    config = replace(
        settings,
        gemini_api_key="gemini-test", groq_api_key="groq-test",
        groq_free_tier_confirmed=True, groq_fallback_enabled=True,
        openrouter_api_key="openrouter-test", tavily_api_key="tavily-test",
    )

    class Provider:
        def __init__(self, provider_id):
            self.provider_id = provider_id

        def generate_reply(self, *_a, **_k):
            if self.provider_id == "google_gemini":
                raise ChatProviderError("rate_limited", 429, "safe", http_status=503)
            return "Recovered"

    monkeypatch.setattr(
        chat_completion, "_create_provider",
        lambda model, _c, *, gemini_generator: Provider(model.provider_id),
    )
    with caplog.at_level(logging.INFO, logger="app.services.chat_completion"):
        answer = generate_chat_reply(
            "my private question text", model_selection_id=None,
            history=[], document_context=[], configuration=config, timeout_seconds=60,
        )
    assert answer == "Recovered"
    events = [r.message for r in caplog.records if "chat_provider_event" in r.message]
    assert events, "structured provider events must be logged"
    joined = " ".join(events)
    assert "request_id" in joined and "latency_ms" in joined and "fallback_used" in joined
    assert "my private question" not in joined
    snap = provider_health_snapshot()
    assert snap["google_gemini"]["last_status"] == "error"
    assert any(v["last_status"] == "ok" and v["last_fallback_used"] for v in snap.values())
    reset_provider_health()


def test_invalid_argument_falls_back_and_health_surfaces(monkeypatch):
    """Live 2026-12-24: Gemini invalid_argument, no fallback, health unseen."""
    from dataclasses import replace

    from app.core.config import settings
    from app.services import chat_completion
    from app.services.chat_completion import generate_chat_reply
    from app.services.chat_providers.base import ChatProviderError
    from app.services.chat_providers.gemini import GeminiProviderError

    reset_provider_health()
    config = replace(
        settings,
        gemini_api_key="test-gemini-key", openrouter_api_key="test-or-key",
        groq_fallback_enabled=False,
    )

    class Provider:
        def __init__(self, provider_id):
            self.provider_id = provider_id

        def generate_reply(self, *_a, **_k):
            if self.provider_id == "google_gemini":
                raise GeminiProviderError(
                    "invalid_request", 400,
                    "Gemini rejected the request as invalid.",
                    "invalid_argument",
                )
            return "Hello from fallback"

    monkeypatch.setattr(
        chat_completion, "_create_provider",
        lambda model, _c, *, gemini_generator: Provider(model.provider_id),
    )
    answer = generate_chat_reply(
        "Say hello", model_selection_id=None, history=[],
        document_context=[], configuration=config, timeout_seconds=60,
    )
    assert answer == "Hello from fallback"
    snap = provider_health_snapshot()
    assert snap["google_gemini"]["last_status"] == "error"
    assert snap["google_gemini"]["last_category"] == "invalid_request"
    assert snap["openrouter"]["last_status"] == "ok"
    assert snap["openrouter"]["last_fallback_used"] is True
    # Registry + status payloads must actually carry the health fields.
    from app.schemas.chat import ChatProviderInfo, ProviderConfiguration

    info = ChatProviderInfo(
        provider_id="google_gemini", display_name="Google Gemini",
        configured=True, configuration_message="Configured.",
        **snap["google_gemini"],
    )
    assert info.last_status == "error" and info.last_checked_at
    status = ProviderConfiguration(
        provider_id="google_gemini", model_id="gemini-3.6-flash",
        configuration_status="configured",
        last_status=snap["google_gemini"]["last_status"],
        last_category=snap["google_gemini"]["last_category"],
        last_checked_at=snap["google_gemini"]["last_checked_at"],
    )
    assert status.last_status == "error"
    reset_provider_health()


def test_all_providers_fail_gives_friendly_error(monkeypatch):
    """Manual test: Gemini config wording shown though fallback was tried."""
    from dataclasses import replace

    import pytest as _pytest

    from app.core.config import settings
    from app.services import chat_completion
    from app.services.chat_completion import generate_chat_reply
    from app.services.chat_providers.base import ChatProviderError

    config = replace(
        settings, gemini_api_key="test", openrouter_api_key="test",
        groq_fallback_enabled=False,
    )

    class Provider:
        def __init__(self, provider_id):
            self.provider_id = provider_id

        def generate_reply(self, *_a, **_k):
            raise ChatProviderError(
                "invalid_request", 400,
                "Gemini rejected the request as invalid. Check the server "
                "request configuration and model compatibility.")

    monkeypatch.setattr(
        chat_completion, "_create_provider",
        lambda model, _c, *, gemini_generator: Provider(model.provider_id),
    )
    with _pytest.raises(ChatProviderError) as caught:
        generate_chat_reply(
            "create them in tasks", model_selection_id=None, history=[],
            document_context=[], configuration=config, timeout_seconds=60,
        )
    assert "Gemini" not in caught.value.safe_message
    assert "every configured provider was tried" in caught.value.safe_message
    reset_provider_health()
