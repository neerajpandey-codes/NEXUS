"""Server-side factory for the configured image-generation provider."""

from app.core.config import settings
from app.services.image_providers.base import ImageProvider
from app.services.image_providers.cloudflare_flux import CloudflareFlux2DevProvider
from app.services.image_providers.gemini import GEMINI_IMAGE_DEFAULT_MODEL, GeminiImageProvider
from app.services.image_providers.ovhcloud import OVHcloudSDXLProvider
from app.services.image_providers.pollinations import PollinationsImageProvider


class ImageProviderConfigurationError(RuntimeError):
    """Raised when IMAGE_PROVIDER does not name an implemented provider."""


def _clean(value: object) -> str:
    cleaned = value.strip() if isinstance(value, str) else ""
    if len(cleaned) >= 2 and cleaned[0] == cleaned[-1] and cleaned[0] in {"'", '"'}:
        cleaned = cleaned[1:-1].strip()
    return cleaned


def gemini_image_model_id() -> str:
    """Configured Gemini image model, defaulting when env is blank/quoted-empty."""
    return _clean(getattr(settings, "gemini_image_model", "")) or GEMINI_IMAGE_DEFAULT_MODEL


def gemini_image_configured() -> bool:
    """Gemini image fallback needs only the API key; model has a default."""
    return bool(_clean(getattr(settings, "gemini_api_key", "")))


def create_image_provider(provider_name: str | None = None) -> ImageProvider:
    """Return the configured provider; unsupported values fail closed."""
    configured_name = settings.image_provider if provider_name is None else provider_name
    normalized_name = configured_name.strip().lower() if isinstance(configured_name, str) else ""
    if normalized_name == "ovhcloud":
        return OVHcloudSDXLProvider()
    if normalized_name == "google_gemini":
        return GeminiImageProvider(
            api_key=_clean(settings.gemini_api_key),
            model_id=gemini_image_model_id(),
        )
    if normalized_name == "pollinations":
        return PollinationsImageProvider()
    if normalized_name == "cloudflare_workers_ai":
        return CloudflareFlux2DevProvider(
            account_id=settings.cloudflare_account_id,
            api_token=settings.cloudflare_api_token,
        )
    raise ImageProviderConfigurationError(
        "Unsupported IMAGE_PROVIDER. Supported providers: ovhcloud, google_gemini, cloudflare_workers_ai, pollinations."
    )


def image_provider_options() -> tuple[list[dict[str, object]], str]:
    """Return safe server-configured choices for the authenticated Image Studio UI."""
    providers = [
        {
            "provider_id": "ovhcloud",
            "model_id": "stable-diffusion-xl-base-v10",
            "display_name": "OVHcloud · SDXL Base 1.0",
            "configured": True,
            "supports_negative_prompt": True,
            "configuration_message": "Configured on the server.",
        },
        {
            "provider_id": "google_gemini",
            "model_id": gemini_image_model_id(),
            "display_name": "Google Gemini Image",
            "configured": gemini_image_configured(),
            "supports_negative_prompt": False,
            "configuration_message": "Configured on the server." if gemini_image_configured() else "GEMINI_API_KEY is not configured on the server.",
        },
        {
            "provider_id": "cloudflare_workers_ai",
            "model_id": CloudflareFlux2DevProvider.model_id,
            "display_name": "Cloudflare Workers AI · FLUX.2-dev",
            "configured": bool(
                CloudflareFlux2DevProvider.is_valid_account_id(settings.cloudflare_account_id)
                and (settings.cloudflare_api_token or "").strip()
            ),
            "supports_negative_prompt": False,
            "configuration_message": "Configured on the server." if (
                CloudflareFlux2DevProvider.is_valid_account_id(settings.cloudflare_account_id)
                and (settings.cloudflare_api_token or "").strip()
            ) else "Cloudflare Workers AI credentials are not configured on the server.",
        },
        {
            "provider_id": "pollinations",
            "model_id": PollinationsImageProvider.model_id,
            "display_name": "Pollinations · Sana (free, no key)",
            "configured": bool(getattr(settings, "pollinations_fallback_enabled", True)),
            "supports_negative_prompt": False,
            "configuration_message": (
                "Free last-resort fallback: 1 image per 45 seconds, 768px with a small Pollinations logo."
                if getattr(settings, "pollinations_fallback_enabled", True)
                else "Disabled via NEXUS_POLLINATIONS_FALLBACK_ENABLED=false."
            ),
        },
    ]
    default_provider_id = _clean(getattr(settings, "image_provider", "")).lower()
    if default_provider_id not in {str(item["provider_id"]) for item in providers}:
        # A blank/quoted/unknown IMAGE_PROVIDER must not make the registry
        # response fail schema validation and blank the frontend selector.
        # Generation still fails closed through create_image_provider().
        default_provider_id = "ovhcloud"
    return providers, default_provider_id


def configured_image_provider_ids() -> list[str]:
    """Provider ids usable right now (credentials present), for fallback."""
    providers, _ = image_provider_options()
    return [str(item["provider_id"]) for item in providers if item["configured"]]
