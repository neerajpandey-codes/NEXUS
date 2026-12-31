"""Bounded contracts for owner-scoped AI Study Sessions (Phase B)."""

import re
from typing import Literal
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

# Topics that are too vague to build a study pack from. The route returns a
# clarification message instead of generating garbage notes.
VAGUE_TOPICS = {
    "study", "studying", "padhai", "padhna", "something", "anything",
    "kuch", "kuch bhi", "help", "topic", "exam", "test", "quiz",
    "revision", "homework", "assignment", "learn", "learning",
}


def normalize_topic(value: str) -> str:
    """Collapse messy whitespace; keep the student's own wording."""
    return re.sub(r"\s+", " ", value).strip(" .,-")


def topic_needs_clarification(topic: str) -> bool:
    cleaned = normalize_topic(topic)
    if len(cleaned) < 3 or not any(character.isalnum() for character in cleaned):
        return True
    return cleaned.casefold() in VAGUE_TOPICS


class StudySessionCreate(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True, extra="forbid")

    topic: str = Field(default="", max_length=200)
    task_id: UUID | None = None
    duration_minutes: int = Field(default=25, ge=5, le=180)
    model_id: str | None = Field(default=None, max_length=120)

    @field_validator("topic")
    @classmethod
    def clean_topic(cls, value: str) -> str:
        return normalize_topic(value)

    @model_validator(mode="after")
    def require_topic_or_task(self):
        if not self.topic and self.task_id is None:
            raise ValueError("Tell NEXUS what you want to study, or start from a task.")
        return self


class StudyTimerAction(BaseModel):
    model_config = ConfigDict(extra="forbid")

    action: Literal["start", "pause", "resume", "finish"]


class StudyAnswersSubmit(BaseModel):
    model_config = ConfigDict(extra="forbid")

    answers: list[str] = Field(min_length=5, max_length=5)
    model_id: str | None = Field(default=None, max_length=120)

    @field_validator("answers")
    @classmethod
    def bound_answers(cls, value: list[str]) -> list[str]:
        cleaned = [answer.strip()[:2000] for answer in value]
        return cleaned


class StudyConfirmAction(BaseModel):
    """Explicit confirmation for a revision task or a memory save."""

    model_config = ConfigDict(str_strip_whitespace=True, extra="forbid")

    timezone: str = Field(default="UTC", min_length=1, max_length=64)

    @field_validator("timezone")
    @classmethod
    def validate_timezone(cls, value: str) -> str:
        if not re.fullmatch(r"[A-Za-z][A-Za-z0-9_+.-]*(?:/[A-Za-z0-9_+.-]+)*", value) or ".." in value:
            raise ValueError("Choose a valid IANA time zone identifier.")
        return value


class StudyNoteSection(BaseModel):
    heading: str
    points: list[str]


class StudyQuestion(BaseModel):
    question: str
    subtopic: str


class StudyQuestionResult(BaseModel):
    question: str
    subtopic: str
    your_answer: str
    correct: bool
    feedback: str
    correct_answer: str


class StudyReport(BaseModel):
    score: int
    total_questions: int
    weak_topics: list[str]
    revise: list[str]
    summary: str
    next_step: str
    planned_minutes: int
    studied_seconds: int


class StudySessionResponse(BaseModel):
    id: str
    task_id: str | None
    topic: str
    duration_minutes: int
    status: Literal[
        "pack_failed", "ready", "studying", "paused", "quiz",
        "grading_failed", "completed",
    ]
    notes: list[StudyNoteSection]
    questions: list[StudyQuestion]
    answers: list[str]
    results: list[StudyQuestionResult]
    report: StudyReport | None
    score: int | None
    total_questions: int
    started_at: str | None
    ends_at: str | None
    remaining_seconds: int | None
    studied_seconds: int
    revision_task_id: str | None
    memory_id: str | None
    created_at: str
    updated_at: str
    completed_at: str | None
    guest_messages_remaining: int | None = None


class StudySessionListResponse(BaseModel):
    sessions: list[StudySessionResponse]


class StudyProposalResponse(BaseModel):
    """Confirm-first Study Session proposal from chat (Phase C1).

    Nothing is created until the student confirms; confirmation creates
    the session through the existing study API using this key as the
    Idempotency-Key, so a double confirm creates exactly one session.
    """

    topic: str = Field(min_length=1, max_length=200)
    duration_minutes: int = Field(ge=5, le=180)
    confirmation_key: UUID


class WeeklyTrendDay(BaseModel):
    date: str
    sessions: int
    completed_sessions: int
    studied_seconds: int
    average_score: float | None


class WeeklyTopicCount(BaseModel):
    topic: str
    count: int


class WeeklyRevisionTask(BaseModel):
    id: str
    title: str
    due_at: str | None
    state: Literal["overdue", "due_today", "upcoming"]


class WeeklyStudySummaryResponse(BaseModel):
    """Last-7-days teacher report (Phase C2), deterministic-first."""

    window_start: str
    window_end: str
    has_data: bool
    total_sessions: int
    completed_sessions: int
    total_studied_seconds: int
    average_score: float | None
    average_percent: int | None
    streak_days: int
    trend: list[WeeklyTrendDay]
    weak_topics: list[WeeklyTopicCount]
    strong_topics: list[WeeklyTopicCount]
    revision_tasks: list[WeeklyRevisionTask]
    revision_due_today_count: int
    revision_overdue_count: int
    unfinished_topic: str | None
    suggested_next_topic: str | None
    tips: list[str]
    tips_source: Literal["deterministic", "ai"]
