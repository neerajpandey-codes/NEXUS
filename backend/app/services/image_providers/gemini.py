"""Google Gemini image-generation adapter using the official Gen AI SDK."""

from __future__ import annotations

import struct
import zlib
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime
from typing import Any

import httpx
from google import genai
from google.genai import errors
from google.genai import types

from app.services.image_providers.base import (
    IMAGE_HEIGHT,
    IMAGE_WIDTH,
    MAX_IMAGE_BYTES,
    MAX_PROMPT_CHARACTERS,
    GeneratedImage,
    ImageGenerationAuthenticationError,
    ImageGenerationError,
    ImageGenerationRateLimitError,
    ImageGenerationTimeoutError,
    ImageProvider,
    InvalidGeneratedImageError,
    UnsupportedImageGenerationFeatureError,
    read_png_dimensions,
)

GEMINI_IMAGE_PROVIDER_ID = "google_gemini"
GEMINI_IMAGE_DEFAULT_MODEL = "gemini-3.1-flash-image"
GEMINI_IPV4_LOCAL_ADDRESS = "0.0.0.0"
_AUTHENTICATION_ERROR_REASONS = {
    "API_KEY_INVALID",
    "API_KEY_EXPIRED",
    "CREDENTIALS_INVALID",
    "UNAUTHENTICATED",
    "ACCESS_TOKEN_EXPIRED",
}


def _http_status(error: Exception) -> int | None:
    """Read an HTTP status from SDK exceptions without using their messages."""
    candidates = (
        getattr(error, "code", None),
        getattr(error, "status_code", None),
        getattr(getattr(error, "response", None), "status_code", None),
    )
    for candidate in candidates:
        try:
            status_code = int(candidate)
        except (TypeError, ValueError, OverflowError):
            continue
        if 100 <= status_code <= 599:
            return status_code
    return None


def _retry_after_seconds(error: Exception) -> int | None:
    """Return a bounded Retry-After value when the SDK exposes response headers."""
    response = getattr(error, "response", None)
    headers = getattr(response, "headers", None) or getattr(error, "headers", None)
    value = headers.get("retry-after") if headers is not None else None
    if not value:
        return None
    try:
        seconds = int(str(value).strip())
    except (TypeError, ValueError, OverflowError):
        try:
            retry_at = parsedate_to_datetime(str(value))
            if retry_at.tzinfo is None:
                retry_at = retry_at.replace(tzinfo=timezone.utc)
            seconds = int((retry_at - datetime.now(timezone.utc)).total_seconds())
        except (TypeError, ValueError, OverflowError):
            return None
    return min(86_400, max(0, seconds))


def _has_authentication_error_reason(value: Any) -> bool:
    """Inspect structured SDK error details without relying on unsafe messages."""
    if isinstance(value, dict):
        reason = value.get("reason")
        if isinstance(reason, str) and reason.upper() in _AUTHENTICATION_ERROR_REASONS:
            return True
        return any(_has_authentication_error_reason(item) for item in value.values())
    if isinstance(value, (list, tuple)):
        return any(_has_authentication_error_reason(item) for item in value)
    return False


def _is_authentication_error(error: Exception, status_code: int | None) -> bool:
    """Classify clear auth statuses or recognized credential reasons only."""
    if status_code == 401:
        return True
    if not isinstance(error, errors.ClientError):
        return False
    if status_code not in (400, 403):
        return False
    return _has_authentication_error_reason(getattr(error, "details", None))


def _create_http_client(timeout_seconds: int) -> httpx.Client:
    """Create a bounded HTTPX client scoped to Gemini and IPv4 connections."""
    transport = httpx.HTTPTransport(local_address=GEMINI_IPV4_LOCAL_ADDRESS)
    return httpx.Client(transport=transport, timeout=max(1, timeout_seconds))


class GeminiImageProvider:
    """Generate one 1K square PNG through Gemini's image-generation model."""

    provider_id = GEMINI_IMAGE_PROVIDER_ID

    def __init__(self, api_key: str | None, model_id: str = GEMINI_IMAGE_DEFAULT_MODEL) -> None:
        self._api_key = api_key.strip().strip("'\"") if isinstance(api_key, str) else ""
        cleaned_model = model_id.strip().strip("'\"") if isinstance(model_id, str) else ""
        self.model_id = cleaned_model or GEMINI_IMAGE_DEFAULT_MODEL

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
        clean_negative_prompt = negative_prompt.strip() if isinstance(negative_prompt, str) else ""
        if clean_negative_prompt:
            raise UnsupportedImageGenerationFeatureError
        if not self._api_key or not self.model_id:
            raise ImageGenerationAuthenticationError

        timeout = max(1, int(timeout_seconds))
        try:
            with _create_http_client(timeout) as http_client:
                with genai.Client(
                    api_key=self._api_key,
                    http_options=types.HttpOptions(
                        timeout=timeout * 1000,
                        retry_options=types.HttpRetryOptions(attempts=1),
                        httpx_client=http_client,
                    ),
                ) as client:
                    response = client.models.generate_content(
                        model=self.model_id,
                        contents=clean_prompt,
                        config=types.GenerateContentConfig(
                            response_modalities=["IMAGE"],
                            image_config=types.ImageConfig(
                                aspect_ratio="1:1",
                                image_size="1K",
                            ),
                        ),
                    )
        except (httpx.TimeoutException, TimeoutError):
            raise ImageGenerationTimeoutError from None
        except Exception as error:
            status_code = _http_status(error)
            if status_code == 429:
                raise ImageGenerationRateLimitError(_retry_after_seconds(error), fallback_eligible=True, provider_status=429) from None
            if _is_authentication_error(error, status_code):
                raise ImageGenerationAuthenticationError from None
            if status_code in (408, 504):
                raise ImageGenerationTimeoutError from None
            # Provider response bodies and SDK messages may contain sensitive data.
            raise ImageGenerationError from None

        image_data, mime_type = _extract_image(response)
        normalized_mime_type = (
            mime_type.split(";", 1)[0].strip().lower()
            if isinstance(mime_type, str)
            else ""
        )
        if normalized_mime_type != "image/png":
            raise InvalidGeneratedImageError
        if not isinstance(image_data, (bytes, bytearray)):
            raise InvalidGeneratedImageError
        png_bytes = bytes(image_data)
        if len(png_bytes) > MAX_IMAGE_BYTES:
            raise InvalidGeneratedImageError
        width, height = read_png_dimensions(png_bytes)
        _decode_png_raster(png_bytes)
        return GeneratedImage(png_bytes=png_bytes, width=width, height=height)


def _extract_image(response: Any) -> tuple[bytes | bytearray | None, str | None]:
    """Return the first non-thought inline image part, if present."""
    try:
        candidates = response.candidates
        for candidate in candidates or []:
            content = candidate.content
            for part in (content.parts if content else []) or []:
                if getattr(part, "thought", False):
                    continue
                inline_data = getattr(part, "inline_data", None)
                if inline_data is not None:
                    return (
                        getattr(inline_data, "data", None),
                        getattr(inline_data, "mime_type", None),
                    )
    except (AttributeError, TypeError):
        return None, None
    return None, None


def _paeth_predictor(left: int, above: int, upper_left: int) -> int:
    prediction = left + above - upper_left
    left_distance = abs(prediction - left)
    above_distance = abs(prediction - above)
    upper_left_distance = abs(prediction - upper_left)
    if left_distance <= above_distance and left_distance <= upper_left_distance:
        return left
    if above_distance <= upper_left_distance:
        return above
    return upper_left


def _unfilter_scanline(encoded: bytes, previous: bytearray | None, bytes_per_pixel: int) -> bytearray:
    if not encoded:
        raise InvalidGeneratedImageError
    filter_type = encoded[0]
    if filter_type > 4:
        raise InvalidGeneratedImageError
    filtered = encoded[1:]
    if filter_type == 0:
        return bytearray(filtered)
    decoded = bytearray(len(filtered))
    for index, value in enumerate(filtered):
        left = decoded[index - bytes_per_pixel] if index >= bytes_per_pixel else 0
        above = previous[index] if previous is not None else 0
        upper_left = (
            previous[index - bytes_per_pixel]
            if previous is not None and index >= bytes_per_pixel
            else 0
        )
        if filter_type == 1:
            predictor = left
        elif filter_type == 2:
            predictor = above
        elif filter_type == 3:
            predictor = (left + above) // 2
        elif filter_type == 4:
            predictor = _paeth_predictor(left, above, upper_left)
        else:
            predictor = 0
        decoded[index] = (value + predictor) & 0xFF
    return decoded


def _decode_png_raster(content: bytes) -> None:
    """Validate supported PNG chunk rules and decode bounded scanline data."""
    try:
        offset = len(b"\x89PNG\r\n\x1a\n")
        width = height = bit_depth = color_type = interlace = 0
        compressed = bytearray()
        palette: bytes | None = None
        saw_ihdr = saw_plte = saw_idat = saw_iend = idat_closed = False
        known_critical_chunks = {b"IHDR", b"PLTE", b"IDAT", b"IEND"}
        while offset + 12 <= len(content):
            chunk_length = struct.unpack(">I", content[offset:offset + 4])[0]
            chunk_type = content[offset + 4:offset + 8]
            chunk_start = offset + 8
            chunk_end = chunk_start + chunk_length
            if chunk_end + 4 > len(content):
                raise InvalidGeneratedImageError
            chunk_data = content[chunk_start:chunk_end]

            if any(not (65 <= byte <= 90 or 97 <= byte <= 122) for byte in chunk_type):
                raise InvalidGeneratedImageError
            if chunk_type[2] & 0x20:
                # The third chunk-type letter's reserved bit must be zero.
                raise InvalidGeneratedImageError
            if not saw_ihdr and chunk_type != b"IHDR":
                raise InvalidGeneratedImageError
            if saw_idat and chunk_type != b"IDAT":
                idat_closed = True
            if (chunk_type[0] & 0x20) == 0 and chunk_type not in known_critical_chunks:
                raise InvalidGeneratedImageError

            if chunk_type == b"IHDR":
                if saw_ihdr or offset != len(b"\x89PNG\r\n\x1a\n") or chunk_length != 13:
                    raise InvalidGeneratedImageError
                width, height, bit_depth, color_type, compression, filtering, interlace = struct.unpack(
                    ">IIBBBBB", chunk_data
                )
                if compression != 0 or filtering != 0 or interlace not in (0, 1):
                    raise InvalidGeneratedImageError
                saw_ihdr = True
            elif chunk_type == b"PLTE":
                if saw_plte or saw_idat or not chunk_length or chunk_length % 3:
                    raise InvalidGeneratedImageError
                if color_type in (0, 4) or chunk_length > 768:
                    raise InvalidGeneratedImageError
                palette_entries = chunk_length // 3
                if color_type == 3 and palette_entries > (1 << bit_depth):
                    raise InvalidGeneratedImageError
                palette = chunk_data
                saw_plte = True
            elif chunk_type == b"IDAT":
                if idat_closed or (color_type == 3 and not saw_plte):
                    raise InvalidGeneratedImageError
                compressed.extend(chunk_data)
                saw_idat = True
            elif chunk_type == b"IEND":
                if chunk_length != 0 or not saw_idat or chunk_end + 4 != len(content):
                    raise InvalidGeneratedImageError
                saw_iend = True
            offset = chunk_end + 4
            if chunk_type == b"IEND":
                break

        channels_by_color_type = {0: 1, 2: 3, 3: 1, 4: 2, 6: 4}
        channels = channels_by_color_type.get(color_type)
        valid_depths = {
            0: {1, 2, 4, 8, 16},
            2: {8, 16},
            3: {1, 2, 4, 8},
            4: {8, 16},
            6: {8, 16},
        }
        if (
            width != IMAGE_WIDTH
            or height != IMAGE_HEIGHT
            or channels is None
            or bit_depth not in valid_depths[color_type]
            or not saw_ihdr
            or not saw_idat
            or not saw_iend
        ):
            raise InvalidGeneratedImageError
        if not compressed:
            raise InvalidGeneratedImageError

        if interlace == 0:
            passes = ((0, 0, 1, 1),)
        else:
            passes = (
                (0, 0, 8, 8), (4, 0, 8, 8), (0, 4, 4, 8),
                (2, 0, 4, 4), (0, 2, 2, 4), (1, 0, 2, 2), (0, 1, 1, 2),
            )
        expected_size = 0
        pass_sizes: list[tuple[int, int, int, int]] = []
        bits_per_pixel = channels * bit_depth
        bytes_per_pixel = max(1, (bits_per_pixel + 7) // 8)
        for x_start, y_start, x_step, y_step in passes:
            pass_width = max(0, (width - x_start + x_step - 1) // x_step)
            pass_height = max(0, (height - y_start + y_step - 1) // y_step)
            if not pass_width or not pass_height:
                continue
            row_bytes = (pass_width * bits_per_pixel + 7) // 8
            expected_size += pass_height * (row_bytes + 1)
            pass_sizes.append((pass_height, pass_width, row_bytes, bytes_per_pixel))
        max_raster_size = IMAGE_WIDTH * IMAGE_HEIGHT * 8 + (IMAGE_HEIGHT + 7) * 8
        if expected_size > max_raster_size:
            raise InvalidGeneratedImageError

        inflater = zlib.decompressobj()
        raster = inflater.decompress(compressed, expected_size + 1)
        if len(raster) != expected_size or inflater.unconsumed_tail or not inflater.eof:
            raise InvalidGeneratedImageError
        if inflater.unused_data:
            raise InvalidGeneratedImageError

        cursor = 0
        palette_entries = len(palette) // 3 if palette is not None else 0
        for pass_height, pass_width, row_bytes, pass_bytes_per_pixel in pass_sizes:
            previous = None
            for _ in range(pass_height):
                row_end = cursor + row_bytes + 1
                if row_end > len(raster):
                    raise InvalidGeneratedImageError
                previous = _unfilter_scanline(
                    raster[cursor:row_end], previous, pass_bytes_per_pixel
                )
                if color_type == 3:
                    _validate_palette_indexes(previous, pass_width, bit_depth, palette_entries)
                cursor = row_end
        if cursor != len(raster):
            raise InvalidGeneratedImageError
    except (InvalidGeneratedImageError, struct.error):
        raise InvalidGeneratedImageError from None
    except (zlib.error, ValueError, OverflowError):
        raise InvalidGeneratedImageError from None


def _validate_palette_indexes(
    scanline: bytearray,
    pixel_count: int,
    bit_depth: int,
    palette_entries: int,
) -> None:
    """Reject indexed-color pixels that reference entries outside PLTE."""
    mask = (1 << bit_depth) - 1
    for pixel_index in range(pixel_count):
        bit_offset = pixel_index * bit_depth
        byte_index = bit_offset // 8
        shift = 8 - bit_depth - (bit_offset % 8)
        palette_index = (scanline[byte_index] >> shift) & mask
        if palette_index >= palette_entries:
            raise InvalidGeneratedImageError
