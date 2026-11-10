"""Tests for server-side image provider selection."""

from types import SimpleNamespace

import pytest

from app.core import config
from app.core.config import Settings
from app.schemas.images import ImageGenerationRequest
from app.services import image_generation
from app.services.image_providers import factory
from app.services.image_providers.base import GeneratedImage
from app.services.image_providers.gemini import GeminiImageProvider
from app.services.image_providers.ovhcloud import OVHcloudSDXLProvider


def test_missing_image_provider_configuration_defaults_to_ovhcloud(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    original_getenv = config.os.getenv

    def getenv_without_image_provider(name: str, default=None):
        if name == "IMAGE_PROVIDER":
            return default
        return original_getenv(name, default)

    monkeypatch.setattr(config.os, "getenv", getenv_without_image_provider)
    assert Settings().image_provider == "ovhcloud"

    monkeypatch.setattr(factory, "settings", SimpleNamespace(image_provider="ovhcloud"))
    assert isinstance(factory.create_image_provider(), OVHcloudSDXLProvider)


def test_explicit_image_provider_environment_selects_ovhcloud(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("IMAGE_PROVIDER", "ovhcloud")
    configured = Settings()
    assert configured.image_provider == "ovhcloud"
    monkeypatch.setattr(factory, "settings", configured)
    provider = factory.create_image_provider()
    assert isinstance(provider, OVHcloudSDXLProvider)
    assert provider.provider_id == "ovhcloud"
    assert provider.model_id == "stable-diffusion-xl-base-v10"
    assert image_generation.get_image_provider_identity() == (
        "ovhcloud",
        "stable-diffusion-xl-base-v10",
    )


def test_google_gemini_factory_uses_separate_image_model_configuration(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(
        factory,
        "settings",
        SimpleNamespace(
            image_provider="google_gemini",
            gemini_api_key="test-key",
            gemini_image_model="gemini-3.1-flash-image",
        ),
    )

    provider = factory.create_image_provider()

    assert isinstance(provider, GeminiImageProvider)
    assert provider.provider_id == "google_gemini"
    assert provider.model_id == "gemini-3.1-flash-image"
    assert provider._api_key == "test-key"


def test_unknown_provider_fails_with_safe_configuration_error(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    configured_value = "unimplemented-provider-setting"
    monkeypatch.setenv("IMAGE_PROVIDER", configured_value)
    monkeypatch.setattr(factory, "settings", Settings())

    with pytest.raises(factory.ImageProviderConfigurationError) as raised:
        factory.create_image_provider()

    assert "Unsupported IMAGE_PROVIDER" in str(raised.value)
    assert "ovhcloud" in str(raised.value)
    assert configured_value not in str(raised.value)


def test_provider_selection_is_not_accepted_in_frontend_request_data() -> None:
    for identity_field in ("provider", "provider_id", "model_id"):
        with pytest.raises(ValueError):
            ImageGenerationRequest.model_validate({"prompt": "A scene", identity_field: "ovhcloud"})


def test_generate_image_compatibility_wrapper_delegates_without_changing_result(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    generated = GeneratedImage(png_bytes=b"provider-result", width=1024, height=1024)
    provider = SimpleNamespace(generate=lambda prompt, **kwargs: generated)
    monkeypatch.setattr(image_generation, "_active_provider", provider)

    result = image_generation.generate_image(
        "A scene", negative_prompt="avoid text", timeout_seconds=17
    )

    assert result is generated
    assert result.data_url == "data:image/png;base64,cHJvdmlkZXItcmVzdWx0"
