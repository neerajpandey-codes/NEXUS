"""Request and response models for image generation."""

from datetime import datetime
from typing import Literal
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field


class ImageGenerationRequest(BaseModel):
    """A bounded prompt and optional allowlisted image provider choice."""

    model_config = ConfigDict(str_strip_whitespace=True, extra="forbid")

    prompt: str = Field(min_length=1, max_length=2000)
    negative_prompt: str | None = Field(default=None, max_length=2000)
    provider_id: Literal["ovhcloud", "google_gemini", "cloudflare_workers_ai", "pollinations"] | None = None
    # OVHcloud documents this endpoint's output as 1024x1024. Explicit dimensions
    # are accepted for API ergonomics, but unsupported sizes are rejected locally.
    width: Literal[1024] | None = None
    height: Literal[1024] | None = None


class ImageGenerationResponse(BaseModel):
    """Generated PNG and its persistent history reference."""

    image_data_url: str
    image_id: UUID
    image_url: str
    created_at: datetime
    negative_prompt: str | None = None
    status: Literal["ready"] = "ready"
    generation_mode: Literal["original", "prompt_variation"] = "original"
    source_image_id: UUID | None = None
    variation_title: str | None = None
    fallback_used: bool = False
    mime_type: Literal["image/png"] = "image/png"
    width: int = 1024
    height: int = 1024


class ImageHistoryItem(BaseModel):
    image_id: UUID
    prompt: str
    image_url: str
    created_at: datetime
    negative_prompt: str | None = None
    width: int
    height: int
    status: Literal["ready"] = "ready"
    generation_mode: Literal["original", "prompt_variation"] = "original"
    source_image_id: UUID | None = None
    variation_title: str | None = None


class ImageHistoryResponse(BaseModel):
    items: list[ImageHistoryItem]
    total: int
    limit: int
    offset: int


class ImageDeleteResponse(BaseModel):
    deleted: bool


class ImageProviderOption(BaseModel):
    provider_id: Literal["ovhcloud", "google_gemini", "cloudflare_workers_ai", "pollinations"]
    model_id: str = Field(min_length=1, max_length=200)
    display_name: str = Field(min_length=1, max_length=100)
    configured: bool
    supports_negative_prompt: bool
    configuration_message: str = Field(max_length=160)


class ImageProviderRegistryResponse(BaseModel):
    default_provider_id: Literal["ovhcloud", "google_gemini", "cloudflare_workers_ai", "pollinations"]
    # Four providers are registered today (including Pollinations). Keep the
    # bounds tied to the allowlisted Literal above rather than the old
    # three-provider registry, which made FastAPI reject its own response.
    providers: list[ImageProviderOption] = Field(min_length=1, max_length=4)


class ImagePromptEnhancementRequest(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True, extra="forbid")

    prompt: str = Field(min_length=1, max_length=2000)
    negative_prompt: str | None = Field(default=None, max_length=2000)


class ImagePromptEnhancementResponse(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True, extra="forbid")

    enhanced_prompt: str = Field(min_length=1, max_length=2000)


class ImagePromptVariation(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True, extra="forbid")

    variation_id: UUID
    title: str = Field(min_length=1, max_length=80)
    prompt: str = Field(min_length=1, max_length=2000)


class ImagePromptVariationsResponse(BaseModel):
    variations: list[ImagePromptVariation] = Field(min_length=3, max_length=3)


class ImageVariationGenerationRequest(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True, extra="forbid")

    variation_id: UUID
    title: str = Field(min_length=1, max_length=80)
    prompt: str = Field(min_length=1, max_length=2000)
    negative_prompt: str | None = Field(default=None, max_length=2000)
    provider_id: Literal["ovhcloud", "google_gemini", "cloudflare_workers_ai", "pollinations"] | None = None
