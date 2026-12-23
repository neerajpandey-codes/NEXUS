"""Image-generation service using the OVHcloud adapter for this phase."""

# Keep these aliases available for existing imports while the provider contract
# and implementation now live in app.services.image_providers.
import httpx

from app.services.image_providers.base import (
    MAX_IMAGE_BYTES,
    MAX_PROMPT_CHARACTERS,
    PNG_SIGNATURE,
    GeneratedImage,
    ImageGenerationAuthenticationError,
    ImageGenerationDailyQuotaExhaustedError,
    ImageGenerationError,
    ImageGenerationRateLimitError,
    ImageGenerationTimeoutError,
    ImageGenerationUnavailableError,
    ImageProvider,
    InvalidGeneratedImageError,
    UnsupportedImageGenerationFeatureError,
)
from app.services.image_providers.ovhcloud import (
    OVH_SDXL_ENDPOINT,
    _parse_retry_after,
)
from app.services.image_providers.factory import create_image_provider

_active_provider: ImageProvider = create_image_provider()


def generate_image(
    prompt: str,
    *,
    negative_prompt: str | None = None,
    timeout_seconds: int = 120,
    provider_id: str | None = None,
) -> GeneratedImage:
    """Generate one image through the configured server-side provider."""
    provider = _active_provider if provider_id is None else create_image_provider(provider_id)
    return provider.generate(
        prompt,
        negative_prompt=negative_prompt,
        timeout_seconds=timeout_seconds,
    )


def get_image_provider_identity(provider_id: str | None = None) -> tuple[str, str]:
    """Return server-defined identity for the default or requested allowlisted provider."""
    provider = _active_provider if provider_id is None else create_image_provider(provider_id)
    return provider.provider_id, provider.model_id
