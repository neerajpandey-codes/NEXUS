"""OVHcloud Stable Diffusion XL adapter (anonymous, fixed-resolution endpoint)."""

from datetime import datetime, timezone
from email.utils import parsedate_to_datetime

import httpx

from app.services.image_providers.base import (
    MAX_IMAGE_BYTES,
    MAX_PROMPT_CHARACTERS,
    GeneratedImage,
    ImageGenerationError,
    ImageGenerationRateLimitError,
    ImageGenerationTimeoutError,
    InvalidGeneratedImageError,
    ImageProvider,
    read_png_dimensions,
)

OVH_SDXL_ENDPOINT = "https://stable-diffusion-xl.endpoints.kepler.ai.cloud.ovh.net/api/text2image"


def _parse_retry_after(value: str | None) -> int | None:
    """Read Retry-After seconds or HTTP date, bounded to one day."""
    if not value:
        return None
    try:
        seconds = int(value.strip())
    except ValueError:
        try:
            retry_at = parsedate_to_datetime(value)
            if retry_at.tzinfo is None:
                retry_at = retry_at.replace(tzinfo=timezone.utc)
            seconds = int((retry_at - datetime.now(timezone.utc)).total_seconds())
        except (TypeError, ValueError, OverflowError):
            return None
    return min(86_400, max(0, seconds))


class OVHcloudSDXLProvider:
    """The existing NEXUS OVHcloud SDXL request, moved behind ImageProvider."""

    provider_id = "ovhcloud"
    model_id = "stable-diffusion-xl-base-v10"

    def generate(
        self,
        prompt: str,
        *,
        negative_prompt: str | None = None,
        timeout_seconds: int = 120,
    ) -> GeneratedImage:
        clean_prompt = prompt.strip()
        if not clean_prompt or len(clean_prompt) > MAX_PROMPT_CHARACTERS:
            raise ValueError("Prompt must contain 1 to 2,000 characters.")
        clean_negative_prompt = negative_prompt.strip() if isinstance(negative_prompt, str) else ""
        if len(clean_negative_prompt) > MAX_PROMPT_CHARACTERS:
            raise ValueError("Negative prompt must contain 2,000 characters or fewer.")
        payload = {"prompt": clean_prompt}
        if clean_negative_prompt:
            payload["negative_prompt"] = clean_negative_prompt

        try:
            with httpx.Client(timeout=max(1, timeout_seconds)) as client:
                with client.stream(
                    "POST",
                    OVH_SDXL_ENDPOINT,
                    headers={
                        "Accept": "image/png, application/octet-stream",
                        "Content-Type": "application/json",
                    },
                    json=payload,
                ) as response:
                    if response.status_code == 429:
                        raise ImageGenerationRateLimitError(
                            _parse_retry_after(response.headers.get("retry-after")),
                            fallback_eligible=True, provider_status=429,
                        )
                    if not response.is_success:
                        raise ImageGenerationError
                    content_type = response.headers.get("content-type", "").split(";", 1)[0].strip().lower()
                    if content_type != "image/png":
                        raise InvalidGeneratedImageError
                    chunks: list[bytes] = []
                    total_bytes = 0
                    for chunk in response.iter_bytes():
                        total_bytes += len(chunk)
                        if total_bytes > MAX_IMAGE_BYTES:
                            raise InvalidGeneratedImageError
                        chunks.append(chunk)
        except httpx.TimeoutException as error:
            raise ImageGenerationTimeoutError from error
        except httpx.HTTPError as error:
            raise ImageGenerationError from error

        png_bytes = b"".join(chunks)
        width, height = read_png_dimensions(png_bytes)
        return GeneratedImage(png_bytes=png_bytes, width=width, height=height)


ovhcloud_sdxl_provider: ImageProvider = OVHcloudSDXLProvider()
