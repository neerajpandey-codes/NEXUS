"""Gemini request-shape and error-reason regression tests.

Live 2026-12-24: gemini-3.6-flash failed (invalid/overloaded/timeout) on the
owner's key; gemini-3.6-flash answered directly (21.3s) and is now the default.
Payload audit: contents + system_instruction only, no sampling/thinking
fields. Gemini reports an invalid API key as 400 INVALID_ARGUMENT with
ErrorInfo reason API_KEY_INVALID, which must surface as an auth error.
"""

from unittest.mock import MagicMock

from google.genai import errors as genai_errors

from app.schemas.chat import ChatHistoryTurn
from app.services.chat_providers import gemini as gemini_provider
from app.services.chat_providers.gemini import _build_gemini_contents, _safe_provider_error


def test_hello_request_shape_is_minimal_and_spec_clean(monkeypatch):
    captured = {}

    class FakeModels:
        def generate_content(self, **kwargs):
            captured.update(kwargs)
            response = MagicMock()
            response.text = "Hello!"
            return response

    class FakeClient:
        def __init__(self, **kwargs):
            captured["client_kwargs"] = kwargs
            self.models = FakeModels()

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

    monkeypatch.setattr(gemini_provider.genai, "Client", FakeClient)
    reply = gemini_provider.generate_gemini_reply(
        "Say hello in one line",
        api_key='  "test-key"  ',
        model="gemini-3.6-flash",
        timeout_seconds=10,
    )
    assert reply == "Hello!"
    assert captured["client_kwargs"]["api_key"] == "test-key"
    assert captured["model"] == "gemini-3.6-flash"
    contents = captured["contents"]
    assert [(c.role, c.parts[0].text) for c in contents] == [
        ("user", "Say hello in one line")
    ]
    config = captured["config"].model_dump(exclude_none=True)
    assert set(config) == {"system_instruction"}


def test_history_normalized_for_gemini():
    history = [
        ChatHistoryTurn(role="assistant", content="seeded greeting"),
        ChatHistoryTurn(role="user", content="first"),
        ChatHistoryTurn(role="user", content="second"),
        ChatHistoryTurn(role="assistant", content="answer"),
        ChatHistoryTurn(role="assistant", content="more"),
    ]
    contents, _ = _build_gemini_contents(history, "hello")
    assert [(c.role, c.parts[0].text) for c in contents] == [
        ("user", "first\n\nsecond"),
        ("model", "answer\n\nmore"),
        ("user", "hello"),
    ]


def test_api_key_invalid_reason_maps_to_auth_error(caplog):
    sdk_error = genai_errors.ClientError(400, {
        "error": {
            "code": 400,
            "status": "INVALID_ARGUMENT",
            "message": "API key not valid. Please pass a valid API key.",
            "details": [{
                "@type": "type.googleapis.com/google.rpc.ErrorInfo",
                "reason": "API_KEY_INVALID",
                "domain": "googleapis.com",
            }],
        },
    })
    mapped = _safe_provider_error(sdk_error, "secret-marker", model="gemini-3.6-flash")
    assert mapped.category == "authentication_or_permission"
    assert mapped.diagnostic_reason_code == "api_key_invalid"
    assert "GEMINI_API_KEY" in mapped.safe_message
    assert "secret-marker" not in caplog.text
    assert "reason_code=api_key_invalid" in caplog.text


def test_plain_invalid_argument_stays_invalid_request():
    sdk_error = genai_errors.ClientError(400, {
        "error": {"code": 400, "status": "INVALID_ARGUMENT", "message": "bad field"},
    })
    mapped = _safe_provider_error(sdk_error, "k", model="gemini-3.6-flash")
    assert mapped.category == "invalid_request"
    assert mapped.diagnostic_reason_code == "invalid_argument"
