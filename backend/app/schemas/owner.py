"""Validated public fields for the configured NEXUS owner profile."""

from pydantic import BaseModel, ConfigDict, Field, field_validator


class OwnerProfileFields(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True, extra="forbid")

    name: str = Field(min_length=1, max_length=120)
    role: str = Field(min_length=1, max_length=120)
    project: str = Field(min_length=1, max_length=160)
    education: str = Field(min_length=1, max_length=200)

    @field_validator("name", "role", "project", "education")
    @classmethod
    def reject_control_characters(cls, value: str) -> str:
        if any(ord(character) < 32 and character not in "\t" for character in value):
            raise ValueError("Profile fields must not contain control characters.")
        return value


class OwnerProfileUpdate(OwnerProfileFields):
    """Full replacement for the configured owner's editable profile."""


class OwnerProfileResponse(OwnerProfileFields):
    updated_at: str
