"""Bounded contracts for reminder preferences and Web Push subscriptions."""

import re
from typing import Literal
from urllib.parse import urlsplit

from pydantic import BaseModel, ConfigDict, Field, field_validator

_TIMEZONE_PATTERN = re.compile(r"[A-Za-z][A-Za-z0-9_+.-]*(?:/[A-Za-z0-9_+.-]+)*")
# Push subscription keys are base64url-encoded; bound the shape and size.
_KEY_PATTERN = re.compile(r"[A-Za-z0-9_-]+={0,2}")


class ReminderPreferencesUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    reminders_enabled: bool
    lead_minutes: Literal[15, 60, 1440]
    timezone: str = Field(default="UTC", min_length=1, max_length=64)

    @field_validator("timezone")
    @classmethod
    def validate_timezone(cls, value: str) -> str:
        if not _TIMEZONE_PATTERN.fullmatch(value) or ".." in value:
            raise ValueError("Choose a valid IANA time zone identifier.")
        return value


class ReminderPreferencesResponse(BaseModel):
    reminders_enabled: bool
    lead_minutes: int
    timezone: str
    # False until the client syncs once; server defaults apply meanwhile.
    synced: bool


class PushSubscriptionKeys(BaseModel):
    model_config = ConfigDict(extra="forbid")

    p256dh: str = Field(min_length=16, max_length=256)
    auth: str = Field(min_length=8, max_length=128)

    @field_validator("p256dh", "auth")
    @classmethod
    def validate_key(cls, value: str) -> str:
        if not _KEY_PATTERN.fullmatch(value):
            raise ValueError("Push subscription keys must be base64url text.")
        return value


class PushSubscriptionCreate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    endpoint: str = Field(min_length=12, max_length=2048)
    keys: PushSubscriptionKeys
    user_agent: str = Field(default="", max_length=300)

    @field_validator("endpoint")
    @classmethod
    def validate_endpoint(cls, value: str) -> str:
        try:
            parsed = urlsplit(value)
        except ValueError:
            raise ValueError("Push endpoint must be an HTTPS URL.") from None
        if parsed.scheme != "https" or not parsed.hostname or parsed.username or parsed.password:
            raise ValueError("Push endpoint must be an HTTPS URL.")
        return value


class PushSubscriptionDelete(BaseModel):
    model_config = ConfigDict(extra="forbid")

    endpoint: str = Field(min_length=12, max_length=2048)


class PushSubscriptionResponse(BaseModel):
    subscribed: bool
    subscription_count: int


class PushStatusResponse(BaseModel):
    # configured=False means VAPID env vars are absent on the server and
    # closed-app push cannot work yet; the UI must say so honestly.
    configured: bool
    public_key: str | None
    subscription_count: int
    last_delivery_status: str | None
    last_delivery_at: str | None
    last_delivery_error: str | None


class PushTestResponse(BaseModel):
    sent: int
    failed: int
    removed: int
    subscription_count: int
