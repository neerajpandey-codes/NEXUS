"""Shared interface, result type, and safe image-provider errors."""

import base64
import struct
import zlib
from dataclasses import dataclass
from typing import Protocol, runtime_checkable

MAX_PROMPT_CHARACTERS = 2000
MAX_IMAGE_BYTES = 20 * 1024 * 1024
PNG_SIGNATURE = b"\x89PNG\r\n\x1a\n"
IMAGE_WIDTH = 1024
IMAGE_HEIGHT = 1024


@dataclass(frozen=True)
class GeneratedImage:
    """Canonical validated PNG result used by routes and image history."""

    png_bytes: bytes
    width: int
    height: int

    @property
    def data_url(self) -> str:
        encoded = base64.b64encode(self.png_bytes).decode("ascii")
        return f"data:image/png;base64,{encoded}"


class ImageGenerationError(Exception):
    """Safe provider failure category; never contains a provider response body."""

    category = "provider_error"


class ImageGenerationTimeoutError(ImageGenerationError):
    category = "timeout"


class ImageGenerationAuthenticationError(ImageGenerationError):
    category = "provider_authentication"


class UnsupportedImageGenerationFeatureError(ImageGenerationError):
    category = "unsupported_feature"


class ImageGenerationRateLimitError(ImageGenerationError):
    category = "rate_limited"

    def __init__(self, retry_after_seconds: int | None = None) -> None:
        super().__init__()
        self.retry_after_seconds = retry_after_seconds


class InvalidGeneratedImageError(ImageGenerationError):
    category = "invalid_image"


@runtime_checkable
class ImageProvider(Protocol):
    """Contract implemented by a server-side image provider adapter."""

    provider_id: str
    model_id: str

    def generate(
        self,
        prompt: str,
        *,
        negative_prompt: str | None = None,
        timeout_seconds: int = 120,
    ) -> GeneratedImage:
        """Generate and return one canonical validated image."""


def read_png_dimensions(content: bytes) -> tuple[int, int]:
    """Validate PNG framing/checksums and the current 1024x1024 contract."""
    if len(content) < 45 or len(content) > MAX_IMAGE_BYTES or not content.startswith(PNG_SIGNATURE):
        raise InvalidGeneratedImageError
    offset = len(PNG_SIGNATURE)
    width = height = 0
    saw_ihdr = saw_idat = saw_iend = False
    while offset + 12 <= len(content):
        length = struct.unpack(">I", content[offset:offset + 4])[0]
        chunk_type = content[offset + 4:offset + 8]
        end = offset + 12 + length
        if end > len(content):
            raise InvalidGeneratedImageError
        chunk_data = content[offset + 8:offset + 8 + length]
        expected_crc = struct.unpack(">I", content[offset + 8 + length:end])[0]
        if zlib.crc32(chunk_type + chunk_data) & 0xFFFFFFFF != expected_crc:
            raise InvalidGeneratedImageError

        if not saw_ihdr:
            if chunk_type != b"IHDR" or length != 13:
                raise InvalidGeneratedImageError
            width, height = struct.unpack(">II", chunk_data[:8])
            saw_ihdr = True
        elif chunk_type == b"IDAT":
            saw_idat = True
        elif chunk_type == b"IEND":
            if length != 0 or not saw_idat or end != len(content):
                raise InvalidGeneratedImageError
            saw_iend = True
            break
        elif chunk_type == b"IHDR":
            raise InvalidGeneratedImageError
        offset = end

    if (
        not saw_ihdr
        or not saw_idat
        or not saw_iend
        or width != IMAGE_WIDTH
        or height != IMAGE_HEIGHT
    ):
        raise InvalidGeneratedImageError
    return width, height
