"""Pollinations Classic image adapter (free, no API key, last-resort fallback).

Terms/limits (pollinations APIDOCS, checked 2026-12-24): anonymous free use,
one image at a time per IP with at least 45 seconds between requests (HTTP 402
with Retry-After beyond that), max 768x768 area, JPEG with a small Pollinations
logo, best-effort with no uptime guarantee, results cached by URL. The prompt
travels in the URL path, so never put secrets in prompts sent here.
"""

import secrets
from io import BytesIO
from urllib.parse import quote

import httpx
from PIL import Image, UnidentifiedImageError

from app.services.image_providers.base import (
    IMAGE_HEIGHT,
    IMAGE_WIDTH,
    MAX_IMAGE_BYTES,
    MAX_PROMPT_CHARACTERS,
    GeneratedImage,
    ImageGenerationError,
    ImageGenerationRateLimitError,
    ImageGenerationTimeoutError,
    ImageGenerationUnavailableError,
    InvalidGeneratedImageError,
    ImageProvider,
    read_png_dimensions,
)
from app.services.image_providers.ovhcloud import _parse_retry_after

POLLINATIONS_ENDPOINT = "https://image.pollinations.ai/prompt"
POLLINATIONS_PROVIDER_ID = "pollinations"
POLLINATIONS_MODEL_ID = "sana"
_ALLOWED_CONTENT_TYPES = {"image/jpeg", "image/png", "image/webp"}


def _to_canonical_png(image_bytes: bytes, content_type: str) -> bytes:
    """Decode fully, validate format, upscale to the 1024x1024 PNG contract."""
    if not image_bytes or len(image_bytes) > MAX_IMAGE_BYTES:
        raise InvalidGeneratedImageError
    try:
        with Image.open(BytesIO(image_bytes)) as image:
            if image.format not in {"JPEG", "PNG", "WEBP"}:
                raise InvalidGeneratedImageError
            image.verify()
        with Image.open(BytesIO(image_bytes)) as image:
            image.load()
            converted = image.convert("RGB")
            if converted.size != (IMAGE_WIDTH, IMAGE_HEIGHT):
                converted = converted.resize(
                    (IMAGE_WIDTH, IMAGE_HEIGHT), Image.LANCZOS
                )
            output = BytesIO()
            converted.save(output, format="PNG")
            png_bytes = output.getvalue()
    except (OSError, ValueError, UnidentifiedImageError, Image.DecompressionBombError):
        raise InvalidGeneratedImageError from None
    if len(png_bytes) > MAX_IMAGE_BYTES:
        raise InvalidGeneratedImageError
    read_png_dimensions(png_bytes)
    return png_bytes


class PollinationsImageProvider:
    """Free no-key Pollinations Classic adapter; used only as last fallback."""

    provider_id = POLLINATIONS_PROVIDER_ID
    model_id = POLLINATIONS_MODEL_ID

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
        # Negative prompts are unsupported; the route drops them for fallback.
        url = f"{POLLINATIONS_ENDPOINT}/{quote(clean_prompt, safe='')}"
        params = {
            "width": 768,
            "height": 768,
            "seed": secrets.randbelow(1_000_000),
            "safe": "true",
        }
        try:
            with httpx.Client(timeout=max(1, min(timeout_seconds, 90))) as client:
                with client.stream(
                    "GET", url, params=params,
                    headers={"Accept": "image/jpeg, image/png, image/webp"},
                ) as response:
                    if response.status_code in {402, 429}:
                        raise ImageGenerationRateLimitError(
                            _parse_retry_after(response.headers.get("retry-after")),
                            fallback_eligible=True,
                            provider_status=response.status_code,
                        )
                    if response.status_code >= 500:
                        raise ImageGenerationUnavailableError(
                            fallback_eligible=True,
                            provider_status=response.status_code,
                        )
                    if not response.is_success:
                        raise ImageGenerationError
                    content_type = (
                        response.headers.get("content-type", "")
                        .split(";", 1)[0].strip().lower()
                    )
                    if content_type not in _ALLOWED_CONTENT_TYPES:
                        raise InvalidGeneratedImageError
                    chunks: list[bytes] = []
                    total = 0
                    for chunk in response.iter_bytes():
                        total += len(chunk)
                        if total > MAX_IMAGE_BYTES:
                            raise InvalidGeneratedImageError
                        chunks.append(chunk)
        except httpx.TimeoutException as error:
            raise ImageGenerationTimeoutError from error
        except httpx.HTTPError as error:
            raise ImageGenerationUnavailableError(fallback_eligible=True) from error

        png_bytes = _to_canonical_png(b"".join(chunks), content_type)
        return GeneratedImage(
            png_bytes=png_bytes, width=IMAGE_WIDTH, height=IMAGE_HEIGHT
        )


pollinations_provider: ImageProvider = PollinationsImageProvider()
