"""Persistent owner-scoped AI Study Session storage (Phase B).

Additive table in the existing SQLite database, same pattern as tasks and
personal memory: existing tables/records are never rebuilt or rewritten.
Ownership always comes from the verified auth identity.
"""

import hashlib
import json
import sqlite3
import threading
from datetime import datetime, timedelta, timezone
from pathlib import Path
from uuid import UUID, uuid4

from app.core.config import settings


class StudyIdempotencyConflict(Exception):
    """A create confirmation key was reused for a different session."""


class StudyStateConflict(Exception):
    """The session is not in a state that allows this action."""


def _utc_now() -> datetime:
    return datetime.now(timezone.utc)


def _iso(value: datetime | None) -> str | None:
    return value.astimezone(timezone.utc).isoformat().replace("+00:00", "Z") if value else None


def _parse(value: str | None) -> datetime | None:
    if not value:
        return None
    parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    return parsed if parsed.tzinfo else parsed.replace(tzinfo=timezone.utc)


class StudySessionStore:
    """Store study sessions in an additive table in the existing SQLite DB."""

    def __init__(self, database_path: Path | str) -> None:
        self.database_path = Path(database_path).expanduser().resolve()
        self._initialized = False
        self._init_lock = threading.Lock()

    def _connect(self) -> sqlite3.Connection:
        connection = sqlite3.connect(self.database_path, timeout=15)
        connection.row_factory = sqlite3.Row
        connection.execute("PRAGMA busy_timeout = 15000")
        return connection

    def initialize(self) -> None:
        if self._initialized:
            return
        with self._init_lock:
            if self._initialized:
                return
            self.database_path.parent.mkdir(parents=True, exist_ok=True)
            with self._connect() as connection:
                connection.execute("PRAGMA journal_mode = WAL")
                connection.execute("BEGIN IMMEDIATE")
                connection.execute(
                    """CREATE TABLE IF NOT EXISTS nexus_study_sessions (
                        session_id TEXT PRIMARY KEY,
                        owner_user_id TEXT NOT NULL,
                        task_id TEXT,
                        topic TEXT NOT NULL CHECK(length(topic) BETWEEN 1 AND 200),
                        duration_minutes INTEGER NOT NULL
                            CHECK(duration_minutes BETWEEN 5 AND 180),
                        status TEXT NOT NULL DEFAULT 'pack_failed'
                            CHECK(status IN ('pack_failed', 'ready', 'studying',
                                'paused', 'quiz', 'grading_failed', 'completed')),
                        notes_json TEXT NOT NULL DEFAULT '[]',
                        questions_json TEXT NOT NULL DEFAULT '[]',
                        answers_json TEXT NOT NULL DEFAULT '[]',
                        results_json TEXT NOT NULL DEFAULT '[]',
                        report_json TEXT,
                        score INTEGER,
                        confirmation_key TEXT,
                        request_hash TEXT,
                        started_at TEXT,
                        ends_at TEXT,
                        remaining_seconds INTEGER,
                        studied_seconds INTEGER NOT NULL DEFAULT 0,
                        revision_task_id TEXT,
                        memory_id TEXT,
                        created_at TEXT NOT NULL,
                        updated_at TEXT NOT NULL,
                        completed_at TEXT
                    )"""
                )
                connection.execute(
                    "CREATE UNIQUE INDEX IF NOT EXISTS nexus_study_owner_confirmation_key "
                    "ON nexus_study_sessions(owner_user_id, confirmation_key) "
                    "WHERE confirmation_key IS NOT NULL"
                )
                connection.execute(
                    "CREATE INDEX IF NOT EXISTS nexus_study_owner_created "
                    "ON nexus_study_sessions(owner_user_id, created_at DESC)"
                )
                connection.commit()
            self._initialized = True

    @staticmethod
    def _owner(user_id: str | UUID) -> str:
        return str(UUID(str(user_id)))

    def create_session(
        self, user_id, *, topic: str, task_id: str | None,
        duration_minutes: int, confirmation_key: str | None = None,
    ) -> dict:
        owner = self._owner(user_id)
        safe_key = str(UUID(confirmation_key)) if confirmation_key else None
        request_hash = hashlib.sha256(json.dumps(
            {"topic": topic, "task_id": task_id, "duration_minutes": duration_minutes},
            sort_keys=True, separators=(",", ":"),
        ).encode("utf-8")).hexdigest()
        self.initialize()
        now = _iso(_utc_now())
        session_id = str(uuid4())
        with self._connect() as connection:
            connection.execute("BEGIN IMMEDIATE")
            if safe_key is not None:
                existing = connection.execute(
                    "SELECT * FROM nexus_study_sessions "
                    "WHERE owner_user_id = ? AND confirmation_key = ?",
                    (owner, safe_key),
                ).fetchone()
                if existing is not None:
                    if existing["request_hash"] != request_hash:
                        raise StudyIdempotencyConflict
                    return self._session(existing)
            connection.execute(
                """INSERT INTO nexus_study_sessions
                   (session_id, owner_user_id, task_id, topic, duration_minutes,
                    status, confirmation_key, request_hash, created_at, updated_at)
                   VALUES (?, ?, ?, ?, ?, 'pack_failed', ?, ?, ?, ?)""",
                (session_id, owner, task_id, topic, duration_minutes,
                 safe_key, request_hash, now, now),
            )
            row = connection.execute(
                "SELECT * FROM nexus_study_sessions WHERE owner_user_id = ? AND session_id = ?",
                (owner, session_id),
            ).fetchone()
        return self._session(row)

    def get_session(self, user_id, session_id: str) -> dict | None:
        owner = self._owner(user_id)
        safe_id = str(UUID(session_id))
        self.initialize()
        with self._connect() as connection:
            row = connection.execute(
                "SELECT * FROM nexus_study_sessions WHERE owner_user_id = ? AND session_id = ?",
                (owner, safe_id),
            ).fetchone()
        return self._session(row) if row else None

    def list_sessions(self, user_id, *, limit: int = 20) -> list[dict]:
        owner = self._owner(user_id)
        self.initialize()
        with self._connect() as connection:
            rows = connection.execute(
                "SELECT * FROM nexus_study_sessions WHERE owner_user_id = ? "
                "ORDER BY created_at DESC, session_id LIMIT ?",
                (owner, max(1, min(limit, 50))),
            ).fetchall()
        return [self._session(row) for row in rows]

    def list_sessions_since(self, user_id, since_iso: str, *, limit: int = 200) -> list[dict]:
        """Owner-scoped sessions created/completed since a timestamp (C2)."""
        owner = self._owner(user_id)
        self.initialize()
        with self._connect() as connection:
            rows = connection.execute(
                "SELECT * FROM nexus_study_sessions WHERE owner_user_id = ? "
                "AND (created_at >= ? OR completed_at >= ?) "
                "ORDER BY created_at DESC, session_id LIMIT ?",
                (owner, since_iso, since_iso, max(1, min(limit, 200))),
            ).fetchall()
        return [self._session(row) for row in rows]

    def delete_unfinished_session(self, user_id, session_id: str) -> bool:
        """Remove the owner's own unfinished session (start-new fix, C2).

        Completed sessions are the student's report history and are never
        deleted through this path.
        """
        owner = self._owner(user_id)
        safe_id = str(UUID(session_id))
        self.initialize()
        with self._connect() as connection:
            connection.execute("BEGIN IMMEDIATE")
            deleted = connection.execute(
                "DELETE FROM nexus_study_sessions WHERE owner_user_id = ? "
                "AND session_id = ? AND status != 'completed'",
                (owner, safe_id),
            ).rowcount
        return deleted == 1

    def _update(self, owner: str, session_id: str, assignments: dict) -> dict | None:
        assignments = dict(assignments)
        assignments["updated_at"] = _iso(_utc_now())
        columns = ", ".join(f"{key} = ?" for key in assignments)
        with self._connect() as connection:
            connection.execute("BEGIN IMMEDIATE")
            updated = connection.execute(
                f"UPDATE nexus_study_sessions SET {columns} "
                "WHERE owner_user_id = ? AND session_id = ?",
                (*assignments.values(), owner, session_id),
            ).rowcount
            if updated != 1:
                return None
            row = connection.execute(
                "SELECT * FROM nexus_study_sessions WHERE owner_user_id = ? AND session_id = ?",
                (owner, session_id),
            ).fetchone()
        return self._session(row) if row else None

    def save_pack(self, user_id, session_id: str, pack: dict) -> dict | None:
        return self._update(self._owner(user_id), str(UUID(session_id)), {
            "status": "ready",
            "notes_json": json.dumps(pack["notes"]),
            "questions_json": json.dumps(pack["questions"]),
        })

    def mark_pack_failed(self, user_id, session_id: str) -> dict | None:
        return self._update(self._owner(user_id), str(UUID(session_id)), {
            "status": "pack_failed",
        })

    def timer_action(self, user_id, session_id: str, action: str) -> dict | None:
        owner = self._owner(user_id)
        safe_id = str(UUID(session_id))
        current = self.get_session(owner, safe_id)
        if current is None:
            return None
        now = _utc_now()
        status = current["status"]
        if action == "start":
            if status not in {"ready", "paused"}:
                raise StudyStateConflict("Start the timer after the study pack is ready.")
            remaining = current["remaining_seconds"]
            if status == "ready" or remaining is None:
                remaining = current["duration_minutes"] * 60
            return self._update(owner, safe_id, {
                "status": "studying",
                "started_at": current["started_at"] or _iso(now),
                "ends_at": _iso(now + timedelta(seconds=remaining)),
                "remaining_seconds": None,
            })
        if action == "pause":
            if status != "studying":
                raise StudyStateConflict("Only a running session can be paused.")
            remaining = self._remaining(current, now)
            return self._update(owner, safe_id, {
                "status": "paused",
                "ends_at": None,
                "remaining_seconds": remaining,
                "studied_seconds": max(0, current["duration_minutes"] * 60 - remaining),
            })
        if action == "resume":
            if status != "paused":
                raise StudyStateConflict("Only a paused session can be resumed.")
            return self.timer_action(owner, safe_id, "start")
        if action == "finish":
            if status not in {"studying", "paused", "ready"}:
                raise StudyStateConflict("This session is not in the studying stage.")
            remaining = self._remaining(current, now)
            studied = current["duration_minutes"] * 60 - remaining
            return self._update(owner, safe_id, {
                "status": "quiz",
                "ends_at": None,
                "remaining_seconds": remaining,
                "studied_seconds": max(0, studied),
            })
        raise StudyStateConflict("Unknown timer action.")

    @staticmethod
    def _remaining(session: dict, now: datetime) -> int:
        # Never exceed the chosen duration (live test 2026-12-29 showed
        # 16:48 remaining on a 15-minute session — clock skew between
        # server ends_at and the viewing client must not inflate it).
        cap = session["duration_minutes"] * 60
        if session["status"] == "paused" and session["remaining_seconds"] is not None:
            return max(0, min(cap, int(session["remaining_seconds"])))
        ends_at = _parse(session["ends_at"])
        if ends_at is None:
            return cap
        return max(0, min(cap, int((ends_at - now).total_seconds())))

    def save_answers(self, user_id, session_id: str, answers: list[str]) -> dict | None:
        owner = self._owner(user_id)
        safe_id = str(UUID(session_id))
        current = self.get_session(owner, safe_id)
        if current is None:
            return None
        if current["status"] not in {"quiz", "grading_failed"}:
            raise StudyStateConflict("Finish studying before submitting quiz answers.")
        return self._update(owner, safe_id, {
            "answers_json": json.dumps(answers),
        })

    def mark_grading_failed(self, user_id, session_id: str) -> dict | None:
        return self._update(self._owner(user_id), str(UUID(session_id)), {
            "status": "grading_failed",
        })

    def save_grading(self, user_id, session_id: str, grading: dict) -> dict | None:
        owner = self._owner(user_id)
        safe_id = str(UUID(session_id))
        current = self.get_session(owner, safe_id)
        if current is None:
            return None
        questions = current["_questions_full"]
        answers = current["answers"]
        results = []
        for index, result in enumerate(grading["results"]):
            question = questions[index] if index < len(questions) else {}
            results.append({
                "question": question.get("question", ""),
                "subtopic": question.get("subtopic", ""),
                "your_answer": answers[index] if index < len(answers) else "",
                "correct": result["correct"],
                "feedback": result["feedback"],
                "correct_answer": result["correct_answer"],
            })
        score = sum(1 for result in results if result["correct"])
        # Report fields are derived server-side (compact grading output);
        # AI-supplied values are used only if a provider still sends them.
        weak = grading.get("weak_topics") or list(dict.fromkeys(
            result["subtopic"] for result in results if not result["correct"] and result["subtopic"]
        ))
        total = len(results)
        if score == total:
            summary = f"Clean session — all {total} answers correct."
            next_step = "Move to the next topic, or try a harder set of questions."
        elif weak:
            summary = (
                f"You scored {score}/{total}. "
                f"{'Weak area' if len(weak) == 1 else 'Weak areas'}: {', '.join(weak)}."
            )
            next_step = f"Revise {', '.join(weak)} tomorrow, then retake a short quiz on {current['topic']}."
        else:
            summary = f"You scored {score}/{total}."
            next_step = f"Revise {current['topic']} tomorrow and try again."
        report = {
            "score": score,
            "total_questions": total,
            "weak_topics": weak,
            "revise": weak,
            "summary": grading.get("summary") or summary,
            "next_step": grading.get("next_step") or next_step,
            "planned_minutes": current["duration_minutes"],
            "studied_seconds": current["studied_seconds"],
        }
        now = _iso(_utc_now())
        return self._update(owner, safe_id, {
            "status": "completed",
            "results_json": json.dumps(results),
            "report_json": json.dumps(report),
            "score": score,
            "completed_at": now,
        })

    def link_revision_task(self, user_id, session_id: str, task_id: str) -> dict | None:
        return self._update(self._owner(user_id), str(UUID(session_id)), {
            "revision_task_id": str(UUID(task_id)),
        })

    def link_memory(self, user_id, session_id: str, memory_id: str) -> dict | None:
        return self._update(self._owner(user_id), str(UUID(session_id)), {
            "memory_id": str(UUID(memory_id)),
        })

    def _session(self, row: sqlite3.Row) -> dict:
        questions_full = json.loads(row["questions_json"] or "[]")
        remaining = row["remaining_seconds"]
        if remaining is not None:
            remaining = max(0, min(row["duration_minutes"] * 60, int(remaining)))
        if row["status"] == "studying":
            remaining = self._remaining(
                {"status": "studying", "ends_at": row["ends_at"],
                 "remaining_seconds": None, "duration_minutes": row["duration_minutes"]},
                _utc_now(),
            )
        return {
            "id": row["session_id"],
            "task_id": row["task_id"],
            "topic": row["topic"],
            "duration_minutes": row["duration_minutes"],
            "status": row["status"],
            "notes": json.loads(row["notes_json"] or "[]"),
            # expected_points stay server-side until grading is done.
            "questions": [
                {"question": item.get("question", ""), "subtopic": item.get("subtopic", "")}
                for item in questions_full
            ],
            "_questions_full": questions_full,
            "answers": json.loads(row["answers_json"] or "[]"),
            "results": json.loads(row["results_json"] or "[]"),
            "report": json.loads(row["report_json"]) if row["report_json"] else None,
            "score": row["score"],
            "total_questions": len(questions_full) or 5,
            "started_at": row["started_at"],
            "ends_at": row["ends_at"],
            "remaining_seconds": remaining,
            "studied_seconds": row["studied_seconds"],
            "revision_task_id": row["revision_task_id"],
            "memory_id": row["memory_id"],
            "created_at": row["created_at"],
            "updated_at": row["updated_at"],
            "completed_at": row["completed_at"],
        }


def public_session(session: dict) -> dict:
    """Strip server-only fields before returning a session to the client."""
    return {key: value for key, value in session.items() if not key.startswith("_")}


study_store = StudySessionStore(settings.image_storage_dir / "image_history.sqlite3")
