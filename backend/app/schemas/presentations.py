"""Validated presentation-generation contracts."""

from typing import Annotated

from pydantic import BaseModel, ConfigDict, Field, model_validator


class PresentationRequest(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True, extra="forbid")

    topic: str | None = Field(default=None, min_length=3, max_length=2_000)
    source_text: str | None = Field(default=None, min_length=1, max_length=60_000)
    slide_count: int = Field(ge=3, le=20)
    model_id: str | None = Field(default=None, min_length=1, max_length=300)

    @model_validator(mode="after")
    def validate_source(self):
        has_topic = bool(self.topic and self.topic.strip())
        has_source = bool(self.source_text and self.source_text.strip())
        if has_topic == has_source:
            raise ValueError("Provide either a topic or extracted PDF text, but not both.")
        return self


class PresentationSlide(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True, extra="forbid")

    title: str = Field(min_length=1, max_length=100)
    bullets: Annotated[list[str], Field(min_length=1, max_length=5)]
    speaker_notes: str = Field(default="", max_length=1_200)

    @model_validator(mode="after")
    def validate_bullets(self):
        if any(not bullet.strip() or len(bullet) > 140 for bullet in self.bullets):
            raise ValueError("Each slide bullet must contain 1 to 140 characters.")
        return self


class PresentationPlan(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True, extra="forbid")

    title: str = Field(min_length=1, max_length=100)
    subtitle: str = Field(default="", max_length=140)
    slides: Annotated[list[PresentationSlide], Field(min_length=3, max_length=20)]


class PresentationResponse(BaseModel):
    title: str
    subtitle: str
    slides: list[PresentationSlide]
    pptx_base64: str = Field(min_length=1, max_length=1_000_000)
    guest_messages_remaining: int | None = Field(default=None, ge=0)
