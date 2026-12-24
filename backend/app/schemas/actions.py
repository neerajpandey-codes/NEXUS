"""Bounded contracts for the Phase 6 approved Action Engine.

An action proposal is a preview only: nothing is executed until the user
explicitly confirms, and the execute endpoint re-validates ownership,
expected version and payload before any write.
"""

from datetime import datetime
from typing import Literal
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from app.schemas.tasks import MemoryResponse, TaskCreate, TaskResponse

ActionKind = Literal["task_status", "task_plan", "memory_save"]


class ActionPlanTask(BaseModel):
    """One task inside a multi-task plan proposal (TaskCreate-validated)."""

    model_config = ConfigDict(extra="forbid")

    title: str = Field(min_length=1, max_length=160)
    description: str = Field(default="", max_length=2_000)
    due_at: datetime | None = None
    timezone: str = Field(default="UTC", min_length=1, max_length=64)

    @model_validator(mode="after")
    def validate_like_task_create(self):
        # Reuse the exact task validation (aware due dates, IANA zone shape).
        TaskCreate(
            title=self.title,
            description=self.description,
            due_at=self.due_at,
            timezone=self.timezone,
        )
        return self


class ActionProposalResponse(BaseModel):
    """A validated action draft; this does not mean anything was executed."""

    model_config = ConfigDict(extra="forbid")

    kind: ActionKind
    summary: str = Field(min_length=1, max_length=300)
    confirmation_key: UUID
    # task_status
    task_id: UUID | None = None
    expected_updated_at: datetime | None = None
    existing: TaskResponse | None = None
    target_status: Literal["pending", "completed"] | None = None
    # task_plan
    plan_title: str | None = Field(default=None, max_length=160)
    tasks: list[ActionPlanTask] = Field(default_factory=list, max_length=10)
    # memory_save
    memory_content: str | None = Field(default=None, min_length=1, max_length=500)

    @field_validator("expected_updated_at")
    @classmethod
    def require_aware_version(cls, value: datetime | None) -> datetime | None:
        if value is not None and (value.tzinfo is None or value.utcoffset() is None):
            raise ValueError("Task versions must include a timezone offset.")
        return value

    @model_validator(mode="after")
    def require_kind_payload(self):
        if self.kind == "task_status":
            if (
                self.task_id is None
                or self.expected_updated_at is None
                or self.existing is None
                or self.target_status is None
                or str(self.task_id) != self.existing.id
                or self.tasks
                or self.memory_content is not None
            ):
                raise ValueError("A task-status action needs exactly one target task.")
        elif self.kind == "task_plan":
            if not (2 <= len(self.tasks) <= 10) or self.task_id is not None or self.memory_content is not None:
                raise ValueError("A task-plan action needs 2 to 10 tasks.")
        elif self.kind == "memory_save":
            if not self.memory_content or self.task_id is not None or self.tasks:
                raise ValueError("A memory action needs exactly one memory item.")
        return self


class ActionExecuteRequest(BaseModel):
    """The confirmed proposal echoed back for server-side re-validation."""

    model_config = ConfigDict(extra="forbid")

    proposal: ActionProposalResponse


class ActionExecuteResponse(BaseModel):
    """Execution outcome; ``replayed`` marks a safe idempotent retry."""

    model_config = ConfigDict(extra="forbid")

    kind: ActionKind
    status: Literal["executed"] = "executed"
    summary: str = Field(min_length=1, max_length=300)
    replayed: bool = False
    task: TaskResponse | None = None
    tasks: list[TaskResponse] = Field(default_factory=list, max_length=10)
    memory: MemoryResponse | None = None
