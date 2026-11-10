"""Server-side factory for the configured image-generation provider."""

from app.core.config import settings
from app.services.image_providers.base import ImageProvider
from app.services.image_providers.gemini import GeminiImageProvider
from app.services.image_providers.ovhcloud import OVHcloudSDXLProvider


class ImageProviderConfigurationError(RuntimeError):
    """Raised when IMAGE_PROVIDER does not name an implemented provider."""


def create_image_provider(provider_name: str | None = None) -> ImageProvider:
    """Return the configured provider; unsupported values fail closed."""
    configured_name = settings.image_provider if provider_name is None else provider_name
    normalized_name = configured_name.strip().lower() if isinstance(configured_name, str) else ""
    if normalized_name == "ovhcloud":
        return OVHcloudSDXLProvider()
    if normalized_name == "google_gemini":
        return GeminiImageProvider(
            api_key=settings.gemini_api_key,
            model_id=settings.gemini_image_model,
        )
    raise ImageProviderConfigurationError(
        "Unsupported IMAGE_PROVIDER configuration. Supported providers: ovhcloud, google_gemini."
    )
