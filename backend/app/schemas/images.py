"""Request and response models for image generation."""

from datetime import datetime
from typing import Literal
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field


class ImageGenerationRequest(BaseModel):
    """A prompt for the fixed-resolution OVHcloud SDXL endpoint."""

    model_config = ConfigDict(str_strip_whitespace=True, extra="forbid")

    prompt: str = Field(min_length=1, max_length=2000)
    negative_prompt: str | None = Field(default=None, max_length=2000)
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


class ImagePromptEnhancementRequest(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True, extra="forbid")

    prompt: str = Field(min_length=1, max_length=2000)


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
