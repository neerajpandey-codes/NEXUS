"""Bounded contracts for owner-scoped tasks and user-approved memories."""

from datetime import datetime
from typing import Literal
import re
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator


class TaskCreate(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True, extra="forbid")

    title: str = Field(min_length=1, max_length=160)
    description: str = Field(default="", max_length=2_000)
    due_at: datetime | None = None
    timezone: str = Field(default="UTC", min_length=1, max_length=64)

    @field_validator("timezone")
    @classmethod
    def validate_timezone(cls, value: str) -> str:
        # Due instants must carry an explicit offset. The IANA zone is retained
        # for display; validating it against the host database would reject
        # valid zones on Windows installations without an OS tz database.
        if not re.fullmatch(r"[A-Za-z][A-Za-z0-9_+.-]*(?:/[A-Za-z0-9_+.-]+)*", value) or ".." in value:
            raise ValueError("Choose a valid IANA time zone identifier.")
        return value

    @field_validator("due_at")
    @classmethod
    def require_aware_due_date(cls, value: datetime | None) -> datetime | None:
        if value is not None and (value.tzinfo is None or value.utcoffset() is None):
            raise ValueError("Due dates must include a timezone offset.")
        return value


class TaskUpdate(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True, extra="forbid")

    title: str | None = Field(default=None, min_length=1, max_length=160)
    description: str | None = Field(default=None, max_length=2_000)
    due_at: datetime | None = None
    timezone: str | None = Field(default=None, min_length=1, max_length=64)
    status: Literal["pending", "completed"] | None = None

    @field_validator("timezone")
    @classmethod
    def validate_timezone(cls, value: str | None) -> str | None:
        if value is None:
            return value
        if not re.fullmatch(r"[A-Za-z][A-Za-z0-9_+.-]*(?:/[A-Za-z0-9_+.-]+)*", value) or ".." in value:
            raise ValueError("Choose a valid IANA time zone identifier.")
        return value

    @field_validator("due_at")
    @classmethod
    def require_aware_due_date(cls, value: datetime | None) -> datetime | None:
        if value is not None and (value.tzinfo is None or value.utcoffset() is None):
            raise ValueError("Due dates must include a timezone offset.")
        return value

    @model_validator(mode="after")
    def require_an_update(self):
        if not self.model_fields_set:
            raise ValueError("Provide at least one task field to update.")
        if "title" in self.model_fields_set and self.title is None:
            raise ValueError("Task title cannot be null.")
        if "description" in self.model_fields_set and self.description is None:
            raise ValueError("Task notes cannot be null.")
        if "timezone" in self.model_fields_set and self.timezone is None:
            raise ValueError("Task time zone cannot be null.")
        if "status" in self.model_fields_set and self.status is None:
            raise ValueError("Task status cannot be null.")
        return self


class TaskResponse(BaseModel):
    id: str
    title: str
    description: str
    due_at: str | None
    timezone: str
    status: Literal["pending", "completed"]
    created_at: str
    updated_at: str
    completed_at: str | None


class TaskProposalResponse(BaseModel):
    """A validated task draft; this does not mean that a task was saved."""

    model_config = ConfigDict(extra="forbid")

    title: str = Field(min_length=1, max_length=160)
    description: str = Field(default="", max_length=2_000)
    due_at: datetime | None = None
    timezone: str = Field(min_length=1, max_length=64)
    confirmation_key: UUID

    @field_validator("timezone")
    @classmethod
    def validate_timezone(cls, value: str) -> str:
        if not re.fullmatch(r"[A-Za-z][A-Za-z0-9_+.-]*(?:/[A-Za-z0-9_+.-]+)*", value) or ".." in value:
            raise ValueError("Choose a valid IANA time zone identifier.")
        return value

    @field_validator("due_at")
    @classmethod
    def require_aware_due_date(cls, value: datetime | None) -> datetime | None:
        if value is not None and (value.tzinfo is None or value.utcoffset() is None):
            raise ValueError("Due dates must include a timezone offset.")
        return value


class TaskEditProposalResponse(BaseModel):
    """An owner-scoped edit draft that still requires an explicit confirmation."""

    model_config = ConfigDict(extra="forbid")

    task_id: UUID
    expected_updated_at: datetime
    existing: TaskResponse
    updates: TaskUpdate
    clear_due: bool = False
    confirmation_key: UUID

    @field_validator("expected_updated_at")
    @classmethod
    def require_aware_version(cls, value: datetime) -> datetime:
        if value.tzinfo is None or value.utcoffset() is None:
            raise ValueError("Task versions must include a timezone offset.")
        return value


class TaskDeleteProposalResponse(BaseModel):
    """An owner-scoped deletion draft that still requires explicit confirmation."""

    model_config = ConfigDict(extra="forbid")

    task_id: UUID
    expected_updated_at: datetime
    existing: TaskResponse
    confirmation_key: UUID

    @field_validator("expected_updated_at")
    @classmethod
    def require_aware_version(cls, value: datetime) -> datetime:
        if value.tzinfo is None or value.utcoffset() is None:
            raise ValueError("Task versions must include a timezone offset.")
        return value


class TaskListResponse(BaseModel):
    tasks: list[TaskResponse]


class MemoryCreate(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True, extra="forbid")

    content: str = Field(min_length=1, max_length=500)


class MemoryUpdate(MemoryCreate):
    pass


class MemoryResponse(BaseModel):
    id: str
    content: str
    created_at: str
    updated_at: str


class MemoryListResponse(BaseModel):
    memories: list[MemoryResponse]
