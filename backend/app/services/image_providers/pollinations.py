"""Pollinations Classic image adapter (free, no API key, last-resort fallback).

Terms/limits (pollinations APIDOCS, checked 2026-12-24): anonymous free use,
one image at a time per IP with at least 45 seconds between requests (HTTP 402
with Retry-After beyond that), max 768x768 area, JPEG with a small Pollinations
logo, best-effort with no uptime guarantee, results cached by URL. The prompt
travels in the URL path, so never put secrets in prompts sent here.
"""

import logging
import secrets
import time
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
# Live-verified 2026-12-24: the Classic API answers a transient
# 503 "Classic API is at its limit right now. Retry after 10s" (also 402/429
# pacing) and a retry ~30s later returns 200. Retry bounded times, honouring
# Retry-After capped per wait, inside the caller's overall timeout budget.
_RETRYABLE_STATUSES = {402, 429, 503}
_MAX_ATTEMPTS = 3
_RETRY_WAIT_CAPS_SECONDS = (12, 25)
_DEFAULT_RETRY_WAIT_SECONDS = 10
_MIN_ATTEMPT_BUDGET_SECONDS = 5

logger = logging.getLogger(__name__)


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
        budget_seconds = max(1, timeout_seconds)
        deadline = time.monotonic() + budget_seconds
        last_retry_after: int | None = None
        last_status: int | None = None
        for attempt in range(1, _MAX_ATTEMPTS + 1):
            remaining = deadline - time.monotonic()
            if attempt > 1 and remaining < _MIN_ATTEMPT_BUDGET_SECONDS:
                break
            try:
                chunks, content_type = self._fetch_once(
                    url, params, timeout_seconds=max(1, min(remaining, 90))
                )
            except _TransientLimit as limit:
                last_retry_after = limit.retry_after_seconds
                last_status = limit.provider_status
                if attempt >= _MAX_ATTEMPTS:
                    break
                cap = _RETRY_WAIT_CAPS_SECONDS[attempt - 1]
                wait = min(limit.retry_after_seconds or _DEFAULT_RETRY_WAIT_SECONDS, cap)
                # Only retry if the full wait plus a minimum attempt budget
                # fits inside the caller's overall timeout.
                if wait > deadline - time.monotonic() - _MIN_ATTEMPT_BUDGET_SECONDS:
                    break
                logger.info(
                    "pollinations_transient_limit attempt=%s status=%s retry_after=%s wait_seconds=%.1f",
                    attempt, last_status, last_retry_after, wait,
                )
                time.sleep(wait)
                continue
            png_bytes = _to_canonical_png(b"".join(chunks), content_type)
            return GeneratedImage(
                png_bytes=png_bytes, width=IMAGE_WIDTH, height=IMAGE_HEIGHT
            )
        raise ImageGenerationRateLimitError(
            last_retry_after if last_retry_after is not None else _DEFAULT_RETRY_WAIT_SECONDS,
            fallback_eligible=True,
            provider_status=last_status,
            transient_busy=True,
        )

    @staticmethod
    def _fetch_once(url, params, *, timeout_seconds):
        try:
            with httpx.Client(timeout=timeout_seconds) as client:
                with client.stream(
                    "GET", url, params=params,
                    headers={"Accept": "image/jpeg, image/png, image/webp"},
                ) as response:
                    if response.status_code in _RETRYABLE_STATUSES:
                        raise _TransientLimit(
                            response.status_code,
                            _parse_retry_after(response.headers.get("retry-after")),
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
                    return chunks, content_type
        except httpx.TimeoutException as error:
            raise ImageGenerationTimeoutError from error
        except httpx.HTTPError as error:
            raise ImageGenerationUnavailableError(fallback_eligible=True) from error


class _TransientLimit(Exception):
    """Internal: Pollinations momentarily at its limit; safe to retry soon."""

    def __init__(self, provider_status: int, retry_after_seconds: int | None) -> None:
        super().__init__()
        self.provider_status = provider_status
        self.retry_after_seconds = retry_after_seconds


pollinations_provider: ImageProvider = PollinationsImageProvider()
