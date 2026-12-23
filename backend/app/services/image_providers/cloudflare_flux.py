"""Cloudflare Workers AI adapter for Black Forest Labs FLUX.2 [dev]."""

import base64
import binascii
from io import BytesIO
import json
import logging
import re

import httpx
from PIL import Image, UnidentifiedImageError

from app.services.image_providers.base import (
    IMAGE_HEIGHT,
    IMAGE_WIDTH,
    MAX_IMAGE_BYTES,
    MAX_PROMPT_CHARACTERS,
    GeneratedImage,
    ImageGenerationAuthenticationError,
    ImageGenerationDailyQuotaExhaustedError,
    ImageGenerationError,
    ImageGenerationRateLimitError,
    ImageGenerationTimeoutError,
    ImageGenerationUnavailableError,
    InvalidGeneratedImageError,
    ImageProvider,
    UnsupportedImageGenerationFeatureError,
    read_png_dimensions,
)

CLOUDFLARE_API_BASE = "https://api.cloudflare.com/client/v4/accounts"
CLOUDFLARE_FLUX_MODEL_ID = "@cf/black-forest-labs/flux-2-dev"
CLOUDFLARE_FLUX_PROVIDER_ID = "cloudflare_workers_ai"
CLOUDFLARE_FLUX_STEPS = 25
MAX_ENCODED_RESPONSE_BYTES = ((MAX_IMAGE_BYTES + 2) // 3) * 4 + 64 * 1024
MAX_ERROR_RESPONSE_BYTES = 32 * 1024
_ACCOUNT_ID_PATTERN = re.compile(r"^[0-9a-fA-F]{32}$")
_DATA_URI_PREFIX = re.compile(r"^data:(image/(?:png|jpeg|webp));base64,", re.IGNORECASE)
_FORMAT_MIME = {"PNG": "image/png", "JPEG": "image/jpeg", "WEBP": "image/webp"}
logger = logging.getLogger(__name__)


def _is_daily_free_quota_exhausted(status_code: int, body: bytes) -> bool:
    """Recognize only Cloudflare's documented daily Workers AI quota error."""
    if status_code != 429 or not body or len(body) > MAX_ERROR_RESPONSE_BYTES:
        return False
    try:
        payload = json.loads(body)
    except (ValueError, TypeError, UnicodeDecodeError):
        return False
    errors = payload.get("errors") if isinstance(payload, dict) else None
    if not isinstance(errors, list):
        return False
    for item in errors:
        if not isinstance(item, dict):
            continue
        code = item.get("code")
        if isinstance(code, bool) or not isinstance(code, int):
            continue
        message = item.get("message")
        normalized = message.casefold() if isinstance(message, str) else ""
        if code == 3036 and "daily free allocation" in normalized and (
            "used up" in normalized or "exhausted" in normalized
        ):
            return True
    return False


def _cloudflare_error_codes(body: bytes) -> tuple[int, ...]:
    """Extract only numeric top-level Cloudflare error codes from a bounded body."""
    if not body or len(body) > MAX_ERROR_RESPONSE_BYTES:
        return ()
    try:
        payload = json.loads(body)
    except (ValueError, TypeError, UnicodeDecodeError):
        return ()
    errors = payload.get("errors") if isinstance(payload, dict) else None
    if not isinstance(errors, list):
        return ()
    codes: list[int] = []
    for item in errors:
        if not isinstance(item, dict):
            continue
        numeric_code = item.get("code")
        if isinstance(numeric_code, bool) or not isinstance(numeric_code, int):
            continue
        if numeric_code not in codes:
            codes.append(numeric_code)
    return tuple(codes[:16])


def _safe_provider_error_message(error_codes: tuple[int, ...], status_code: int) -> str:
    """Return a code-derived diagnostic; never log arbitrary upstream message text."""
    if 4006 in error_codes:
        return "Cloudflare error code 4006; upstream message omitted."
    if 3036 in error_codes:
        return "Cloudflare daily allocation error 3036; upstream message omitted."
    if 3040 in error_codes:
        return "Cloudflare capacity error 3040; upstream message omitted."
    return f"Cloudflare returned HTTP {int(status_code)}; upstream message omitted."


def _safe_retry_after(raw_value: str | None) -> tuple[int | None, str]:
    """Parse the supported numeric Retry-After form and provide a safe log value."""
    if raw_value is None:
        return None, "none"
    try:
        seconds = int(raw_value)
    except (TypeError, ValueError, OverflowError):
        return None, "invalid"
    seconds = max(1, min(86_400, seconds))
    return seconds, str(seconds)


def _safe_cloudflare_ray_id(headers: httpx.Headers) -> str:
    """Allow only a short opaque Ray ID character set in diagnostic logs."""
    value = headers.get("cf-ray")
    if value is None:
        return "none"
    normalized = value.strip()
    if not re.fullmatch(r"[A-Za-z0-9-]{1,64}", normalized):
        return "invalid"
    return normalized


def _log_provider_error(
    status_code: int,
    error_codes: tuple[int, ...],
    category: str,
    *,
    headers: httpx.Headers | None = None,
    fallback_attempted: str = "false",
    fallback_succeeded: str = "false",
) -> None:
    """Emit safe provider diagnostics without logging response text or credentials."""
    safe_retry_after = "none"
    ray_id = "none"
    if headers is not None:
        _, safe_retry_after = _safe_retry_after(headers.get("retry-after"))
        ray_id = _safe_cloudflare_ray_id(headers)
    logger.warning(
        "image_provider_error provider=%s http_status=%d cloudflare_error_codes=%s "
        "sanitized_provider_message=%s retry_after=%s cloudflare_ray_id=%s "
        "category=%s fallback_attempted=%s fallback_succeeded=%s",
        CLOUDFLARE_FLUX_PROVIDER_ID,
        int(status_code),
        ",".join(str(code) for code in error_codes) or "none",
        _safe_provider_error_message(error_codes, status_code),
        safe_retry_after,
        ray_id,
        category,
        fallback_attempted,
        fallback_succeeded,
    )


def _read_error_body(response: httpx.Response) -> bytes:
    """Read a tightly bounded error body for structured quota classification only."""
    chunks: list[bytes] = []
    size = 0
    for chunk in response.iter_bytes():
        size += len(chunk)
        if size > MAX_ERROR_RESPONSE_BYTES:
            return b""
        chunks.append(chunk)
    return b"".join(chunks)


def _safe_content_type(content_type: str) -> str:
    """Normalize a MIME value for diagnostics without logging arbitrary headers."""
    normalized = content_type.split(";", 1)[0].strip().lower()
    return normalized[:64] if re.fullmatch(r"[a-z0-9.+-]+/[a-z0-9.+-]+", normalized) else "invalid"


def _diagnose_response(
    *, status_code: int, content_type: str, structure_keys: set[str],
    image_field_type: str, decoded_byte_length: int | None,
) -> None:
    """Log response shape metadata only; never log response data or user input."""
    safe_keys = sorted(key for key in structure_keys if re.fullmatch(r"[A-Za-z0-9_.-]{1,48}", key))[:24]
    safe_type = image_field_type[:32] if re.fullmatch(r"[A-Za-z0-9_.-]{1,32}", image_field_type) else "other"
    logger.info(
        "cloudflare_image_response status=%d content_type=%s structure_keys=%s image_field_type=%s decoded_byte_length=%s",
        int(status_code), _safe_content_type(content_type), ",".join(safe_keys), safe_type,
        decoded_byte_length if decoded_byte_length is not None and decoded_byte_length >= 0 else "unknown",
    )


def _normalize_image_bytes(image_bytes: bytes, declared_mime: str | None) -> bytes:
    """Fully decode an image, require the canonical dimensions, and return PNG."""
    if not image_bytes or len(image_bytes) > MAX_IMAGE_BYTES:
        raise InvalidGeneratedImageError
    try:
        with Image.open(BytesIO(image_bytes)) as image:
            source_format = image.format
            if source_format not in _FORMAT_MIME or image.size != (IMAGE_WIDTH, IMAGE_HEIGHT):
                raise InvalidGeneratedImageError
            if declared_mime and declared_mime != _FORMAT_MIME[source_format]:
                raise InvalidGeneratedImageError
            image.verify()
        with Image.open(BytesIO(image_bytes)) as image:
            image.load()
            if image.format != source_format or image.size != (IMAGE_WIDTH, IMAGE_HEIGHT):
                raise InvalidGeneratedImageError
            if source_format == "PNG":
                read_png_dimensions(image_bytes)
                return image_bytes
            converted = BytesIO()
            image.save(converted, format="PNG")
            png_bytes = converted.getvalue()
    except (OSError, ValueError, UnidentifiedImageError, Image.DecompressionBombError):
        raise InvalidGeneratedImageError from None

    if len(png_bytes) > MAX_IMAGE_BYTES:
        raise InvalidGeneratedImageError
    width, height = read_png_dimensions(png_bytes)
    try:
        with Image.open(BytesIO(png_bytes)) as image:
            image.load()
            if image.format != "PNG" or image.size != (width, height):
                raise InvalidGeneratedImageError
    except (OSError, ValueError, UnidentifiedImageError, Image.DecompressionBombError):
        raise InvalidGeneratedImageError from None
    return png_bytes


def _decode_image_response(
    content: bytes, content_type: str, *, status_code: int = 200
) -> bytes:
    """Unwrap Cloudflare's result.image Base64 envelope or decode raw image bytes."""
    structure_keys: set[str] = set()
    image_field_type = "raw"
    decoded_byte_length: int | None = None
    declared_mime: str | None = None
    try:
        if not content or len(content) > MAX_ENCODED_RESPONSE_BYTES:
            raise InvalidGeneratedImageError
        normalized_type = _safe_content_type(content_type)
        if normalized_type == "application/json" or normalized_type.endswith("+json"):
            payload = json.loads(content)
            if not isinstance(payload, dict):
                raise ValueError
            structure_keys.update(str(key) for key in payload.keys())
            if payload.get("success") is False:
                raise ValueError
            result = payload.get("result")
            encoded = result.get("image") if isinstance(result, dict) else result
            if isinstance(result, dict):
                structure_keys.update(f"result.{key}" for key in result.keys())
            image_field_type = type(encoded).__name__
            if not isinstance(encoded, str) or not encoded or len(encoded) > MAX_ENCODED_RESPONSE_BYTES:
                raise ValueError
            data_uri = _DATA_URI_PREFIX.match(encoded)
            if data_uri:
                declared_mime = data_uri.group(1).lower()
                encoded = encoded[data_uri.end():]
            compact = "".join(encoded.split())
            if not compact or len(compact) % 4 == 1:
                raise ValueError
            compact += "=" * ((4 - len(compact) % 4) % 4)
            image_bytes = base64.b64decode(compact, validate=True)
            decoded_byte_length = len(image_bytes)
        elif normalized_type in {"image/png", "image/jpeg", "image/webp", "application/octet-stream"}:
            declared_mime = normalized_type if normalized_type.startswith("image/") else None
            image_bytes = content
            decoded_byte_length = len(image_bytes)
        else:
            raise ValueError
        png_bytes = _normalize_image_bytes(image_bytes, declared_mime)
    except (ValueError, TypeError, UnicodeDecodeError, binascii.Error, InvalidGeneratedImageError):
        _diagnose_response(
            status_code=status_code, content_type=content_type, structure_keys=structure_keys,
            image_field_type=image_field_type, decoded_byte_length=decoded_byte_length,
        )
        raise InvalidGeneratedImageError from None

    _diagnose_response(
        status_code=status_code, content_type=content_type, structure_keys=structure_keys,
        image_field_type=image_field_type, decoded_byte_length=decoded_byte_length,
    )
    return png_bytes


class CloudflareFlux2DevProvider:
    """Text-to-image adapter returning the canonical NEXUS 1024px PNG."""

    provider_id = CLOUDFLARE_FLUX_PROVIDER_ID
    model_id = CLOUDFLARE_FLUX_MODEL_ID

    @staticmethod
    def is_valid_account_id(value: str | None) -> bool:
        return isinstance(value, str) and bool(_ACCOUNT_ID_PATTERN.fullmatch(value.strip()))

    def __init__(self, *, account_id: str | None, api_token: str | None) -> None:
        self._account_id = account_id.strip() if isinstance(account_id, str) else ""
        self._api_token = api_token.strip() if isinstance(api_token, str) else ""

    def generate(
        self,
        prompt: str,
        *,
        negative_prompt: str | None = None,
        timeout_seconds: int = 120,
    ) -> GeneratedImage:
        clean_prompt = prompt.strip() if isinstance(prompt, str) else ""
        if not clean_prompt or len(clean_prompt) > MAX_PROMPT_CHARACTERS:
            raise ValueError("Prompt must contain 1 to 2,000 characters.")
        if isinstance(negative_prompt, str) and negative_prompt.strip():
            raise UnsupportedImageGenerationFeatureError
        if not self.is_valid_account_id(self._account_id) or not self._api_token:
            raise ImageGenerationAuthenticationError

        endpoint = f"{CLOUDFLARE_API_BASE}/{self._account_id}/ai/run/{self.model_id}"
        # httpx's `files` encoding produces multipart/form-data with a boundary.
        # Do not send a manually constructed Content-Type header.
        form_fields = {
            "prompt": (None, clean_prompt),
            "steps": (None, str(CLOUDFLARE_FLUX_STEPS)),
            "width": (None, str(IMAGE_WIDTH)),
            "height": (None, str(IMAGE_HEIGHT)),
        }
        try:
            with httpx.Client(timeout=max(1, timeout_seconds), follow_redirects=False) as client:
                with client.stream(
                    "POST",
                    endpoint,
                    headers={
                        "Authorization": f"Bearer {self._api_token}",
                        "Accept": "application/json, image/png, application/octet-stream",
                    },
                    files=form_fields,
                ) as response:
                    if response.is_success:
                        error_body = b""
                        error_codes: tuple[int, ...] = ()
                    else:
                        error_body = _read_error_body(response)
                        error_codes = _cloudflare_error_codes(error_body)

                    if response.status_code in {401, 403}:
                        _log_provider_error(response.status_code, error_codes, "provider_authentication")
                        raise ImageGenerationAuthenticationError
                    if 3040 in error_codes:
                        _log_provider_error(
                            response.status_code, error_codes, "provider_capacity", headers=response.headers
                        )
                        raise ImageGenerationUnavailableError(
                            fallback_eligible=True,
                            provider_status=response.status_code,
                            provider_error_codes=error_codes,
                        )
                    if response.status_code in {402, 429}:
                        quota_exhausted = _is_daily_free_quota_exhausted(response.status_code, error_body)
                        retry_seconds, _ = _safe_retry_after(response.headers.get("retry-after"))
                        if quota_exhausted:
                            _log_provider_error(
                                response.status_code,
                                error_codes,
                                "daily_free_quota_exhausted",
                                headers=response.headers,
                                fallback_attempted="pending",
                                fallback_succeeded="pending",
                            )
                            raise ImageGenerationDailyQuotaExhaustedError(
                                retry_seconds,
                                provider_status=response.status_code,
                                provider_error_codes=error_codes,
                            )
                        _log_provider_error(
                            response.status_code, error_codes, "rate_limited", headers=response.headers
                        )
                        raise ImageGenerationRateLimitError(
                            retry_seconds,
                            fallback_eligible=response.status_code == 429,
                            provider_status=response.status_code,
                            provider_error_codes=error_codes,
                        )
                    if 500 <= response.status_code <= 599:
                        capacity_error = 3040 in error_codes
                        service_unavailable = response.status_code == 503
                        _log_provider_error(
                            response.status_code,
                            error_codes,
                            "provider_capacity" if capacity_error else "provider_unavailable",
                        )
                        raise ImageGenerationUnavailableError(
                            outcome_uncertain=not capacity_error,
                            fallback_eligible=capacity_error or service_unavailable,
                            provider_status=response.status_code,
                            provider_error_codes=error_codes,
                        )
                    if not response.is_success:
                        _log_provider_error(response.status_code, error_codes, "provider_error")
                        raise ImageGenerationError

                    content_length = response.headers.get("content-length")
                    if content_length:
                        try:
                            if int(content_length) > MAX_ENCODED_RESPONSE_BYTES:
                                _diagnose_response(
                                    status_code=response.status_code,
                                    content_type=response.headers.get("content-type", ""),
                                    structure_keys=set(),
                                    image_field_type="unknown",
                                    decoded_byte_length=None,
                                )
                                raise InvalidGeneratedImageError
                        except ValueError:
                            pass
                    chunks: list[bytes] = []
                    response_size = 0
                    for chunk in response.iter_bytes():
                        response_size += len(chunk)
                        if response_size > MAX_ENCODED_RESPONSE_BYTES:
                            _diagnose_response(
                                status_code=response.status_code,
                                content_type=response.headers.get("content-type", ""),
                                structure_keys=set(),
                                image_field_type="unknown",
                                decoded_byte_length=None,
                            )
                            raise InvalidGeneratedImageError
                        chunks.append(chunk)
                    response_bytes = b"".join(chunks)
                    png_bytes = _decode_image_response(
                        response_bytes,
                        response.headers.get("content-type", ""),
                        status_code=response.status_code,
                    )
        except httpx.TimeoutException as error:
            logger.warning(
                "image_provider_error provider=%s http_status=none cloudflare_error_codes=none "
                "category=timeout fallback_attempted=false fallback_succeeded=false",
                CLOUDFLARE_FLUX_PROVIDER_ID,
            )
            raise ImageGenerationTimeoutError from error
        except httpx.HTTPError as error:
            logger.warning(
                "image_provider_error provider=%s http_status=none cloudflare_error_codes=none "
                "category=provider_error fallback_attempted=false fallback_succeeded=false",
                CLOUDFLARE_FLUX_PROVIDER_ID,
            )
            raise ImageGenerationError from error

        width, height = read_png_dimensions(png_bytes)
        return GeneratedImage(png_bytes=png_bytes, width=width, height=height)
