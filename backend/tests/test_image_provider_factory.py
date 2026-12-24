"""Tests for server-side image provider selection."""

from types import SimpleNamespace

import pytest

from app.core import config
from app.core.config import Settings
from app.schemas.images import ImageGenerationRequest
from app.services import image_generation
from app.services.image_providers import factory
from app.services.image_providers.base import GeneratedImage
from app.services.image_providers.cloudflare_flux import CloudflareFlux2DevProvider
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


def test_cloudflare_factory_selection_uses_backend_credentials_and_stable_identity(monkeypatch):
    monkeypatch.setattr(
        factory,
        "settings",
        SimpleNamespace(
            image_provider="ovhcloud",
            cloudflare_account_id="b" * 32,
            cloudflare_api_token="backend-test-token",
        ),
    )
    provider = factory.create_image_provider("cloudflare_workers_ai")
    assert isinstance(provider, CloudflareFlux2DevProvider)
    assert provider.provider_id == "cloudflare_workers_ai"
    assert provider.model_id == "@cf/black-forest-labs/flux-2-dev"
    assert provider._api_token == "backend-test-token"


def test_image_provider_options_expose_only_safe_presence_metadata(monkeypatch):
    monkeypatch.setattr(
        factory,
        "settings",
        SimpleNamespace(
            image_provider="ovhcloud",
            gemini_api_key=None,
            gemini_image_model="gemini-3.1-flash-image",
            cloudflare_account_id="c" * 32,
            cloudflare_api_token="never-return-this-token",
        ),
    )
    providers, default_id = factory.image_provider_options()
    assert default_id == "ovhcloud"
    assert [item["provider_id"] for item in providers] == [
        "ovhcloud", "google_gemini", "cloudflare_workers_ai", "pollinations",
    ]
    pollinations = next(item for item in providers if item["provider_id"] == "pollinations")
    assert pollinations["model_id"] == "sana"
    assert pollinations["configured"] is True
    cloudflare = next(item for item in providers if item["provider_id"] == "cloudflare_workers_ai")
    assert cloudflare["configured"] is True
    assert cloudflare["model_id"] == "@cf/black-forest-labs/flux-2-dev"
    assert "never-return-this-token" not in repr(providers)
    assert "api_token" not in repr(providers)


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


def test_request_accepts_only_allowlisted_provider_selection_not_model_override() -> None:
    request = ImageGenerationRequest.model_validate({"prompt": "A scene", "provider_id": "cloudflare_workers_ai"})
    assert request.provider_id == "cloudflare_workers_ai"
    for payload in (
        {"prompt": "A scene", "provider": "ovhcloud"},
        {"prompt": "A scene", "provider_id": "unlisted-provider"},
        {"prompt": "A scene", "model_id": "arbitrary-model"},
    ):
        with pytest.raises(ValueError):
            ImageGenerationRequest.model_validate(payload)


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


def test_gemini_image_configured_with_key_and_blank_model(monkeypatch):
    from dataclasses import replace
    from app.core.config import settings as base_settings
    blank = replace(base_settings, gemini_api_key="  'test-key'  ", gemini_image_model=' "" ')
    monkeypatch.setattr(factory, "settings", blank)
    providers, _ = factory.image_provider_options()
    gemini = next(p for p in providers if p["provider_id"] == "google_gemini")
    assert gemini["configured"] is True
    assert gemini["model_id"] == "gemini-3.1-flash-image"
    assert "google_gemini" in factory.configured_image_provider_ids()
    provider = factory.create_image_provider("google_gemini")
    assert provider.model_id == "gemini-3.1-flash-image"


def test_blank_gemini_image_model_env_defaults(monkeypatch):
    from app.core.config import Settings
    monkeypatch.setenv("GEMINI_IMAGE_MODEL", "   ")
    monkeypatch.setenv("GEMINI_API_KEY", ' "quoted-key" ')
    fresh = Settings()
    assert fresh.gemini_image_model == "gemini-3.1-flash-image"
    assert fresh.gemini_api_key == "quoted-key"


def test_image_provider_registry_default_id_is_normalized(monkeypatch):
    from dataclasses import replace
    from app.core.config import settings as base_settings

    quoted = replace(base_settings, image_provider=' "POLLINATIONS" ')
    monkeypatch.setattr(factory, "settings", quoted)
    providers, default_id = factory.image_provider_options()
    assert default_id == "pollinations"
    assert default_id in {item["provider_id"] for item in providers}

    blank = replace(base_settings, image_provider=' "" ')
    monkeypatch.setattr(factory, "settings", blank)
    _, default_id = factory.image_provider_options()
    assert default_id == "ovhcloud"


def test_quoted_image_provider_env_is_cleaned(monkeypatch):
    from app.core.config import Settings

    monkeypatch.setenv("IMAGE_PROVIDER", ' "pollinations" ')
    assert Settings().image_provider == "pollinations"
    monkeypatch.setenv("IMAGE_PROVIDER", "   ")
    assert Settings().image_provider == "ovhcloud"
