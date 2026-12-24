"""Persistent owner-scoped task and explicitly saved personal-memory storage."""

import hashlib
import json
import sqlite3
import re
import threading
from datetime import datetime, timezone
from pathlib import Path
from uuid import UUID, uuid4

from app.core.config import settings
from app.services.reminders import (
    cancel_reminders_for_task,
    ensure_reminder_tables,
    sync_reminder_for_task,
)


class MemoryLimitReached(Exception):
    """The authenticated user already has the maximum number of memory items."""


class TaskIdempotencyConflict(Exception):
    """An idempotency key was reused for different task details."""


class TaskVersionConflict(Exception):
    """The task changed after an edit proposal was created."""


class UserWorkspaceStore:
    """Store task and memory records in additive tables in the existing SQLite DB."""

    MAX_MEMORIES_PER_USER = 100
    MAX_CHAT_MEMORY_CANDIDATES = 40
    MAX_CHAT_MEMORY_ITEMS = 8
    MAX_CHAT_MEMORY_CHARACTERS = 4000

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
                    """CREATE TABLE IF NOT EXISTS nexus_tasks (
                        task_id TEXT PRIMARY KEY,
                        owner_user_id TEXT NOT NULL,
                        title TEXT NOT NULL CHECK(length(title) BETWEEN 1 AND 160),
                        description TEXT NOT NULL DEFAULT '',
                        due_at TEXT,
                        timezone TEXT NOT NULL DEFAULT 'UTC',
                        status TEXT NOT NULL DEFAULT 'pending'
                            CHECK(status IN ('pending', 'completed')),
                        created_at TEXT NOT NULL,
                        updated_at TEXT NOT NULL,
                        completed_at TEXT
                    )"""
                )
                task_columns = {
                    row[1] for row in connection.execute("PRAGMA table_info(nexus_tasks)").fetchall()
                }
                if "confirmation_key" not in task_columns:
                    connection.execute("ALTER TABLE nexus_tasks ADD COLUMN confirmation_key TEXT")
                connection.execute(
                    "CREATE UNIQUE INDEX IF NOT EXISTS nexus_tasks_owner_confirmation_key "
                    "ON nexus_tasks(owner_user_id, confirmation_key) WHERE confirmation_key IS NOT NULL"
                )
                connection.execute(
                    """CREATE TABLE IF NOT EXISTS nexus_task_edit_confirmations (
                        owner_user_id TEXT NOT NULL,
                        confirmation_key TEXT NOT NULL,
                        task_id TEXT NOT NULL,
                        request_hash TEXT NOT NULL,
                        PRIMARY KEY(owner_user_id, confirmation_key)
                    )"""
                )
                connection.execute(
                    """CREATE TABLE IF NOT EXISTS nexus_task_delete_confirmations (
                        owner_user_id TEXT NOT NULL,
                        confirmation_key TEXT NOT NULL,
                        task_id TEXT NOT NULL,
                        request_hash TEXT NOT NULL,
                        PRIMARY KEY(owner_user_id, confirmation_key)
                    )"""
                )
                connection.execute(
                    "CREATE INDEX IF NOT EXISTS nexus_tasks_owner_due "
                    "ON nexus_tasks(owner_user_id, status, due_at)"
                )
                connection.execute(
                    """CREATE TABLE IF NOT EXISTS nexus_personal_memory (
                        memory_id TEXT PRIMARY KEY,
                        owner_user_id TEXT NOT NULL,
                        content TEXT NOT NULL CHECK(length(content) BETWEEN 1 AND 500),
                        created_at TEXT NOT NULL,
                        updated_at TEXT NOT NULL
                    )"""
                )
                connection.execute(
                    "CREATE INDEX IF NOT EXISTS nexus_memory_owner_created "
                    "ON nexus_personal_memory(owner_user_id, created_at DESC, memory_id)"
                )
                # Phase 6 Action Engine audit: one row per confirmed action.
                # Additive only; the unique (owner, confirmation_key) pair is
                # what makes confirmed-action retries safely idempotent.
                connection.execute(
                    """CREATE TABLE IF NOT EXISTS nexus_action_audit (
                        audit_id TEXT PRIMARY KEY,
                        owner_user_id TEXT NOT NULL,
                        confirmation_key TEXT NOT NULL,
                        kind TEXT NOT NULL
                            CHECK(kind IN ('task_status', 'task_plan', 'memory_save')),
                        summary TEXT NOT NULL,
                        request_hash TEXT NOT NULL,
                        result_json TEXT NOT NULL,
                        created_at TEXT NOT NULL,
                        UNIQUE(owner_user_id, confirmation_key)
                    )"""
                )
                connection.execute(
                    "CREATE INDEX IF NOT EXISTS nexus_action_audit_owner_created "
                    "ON nexus_action_audit(owner_user_id, created_at DESC)"
                )
                # Phase 4B scheduler/push tables (additive only).
                ensure_reminder_tables(connection)
                connection.commit()
            self._initialized = True

    @staticmethod
    def _owner(user_id: str | UUID) -> str:
        return str(UUID(str(user_id)))

    def list_tasks(self, user_id: str | UUID, *, include_completed: bool = True) -> list[dict]:
        owner = self._owner(user_id)
        self.initialize()
        query = "SELECT * FROM nexus_tasks WHERE owner_user_id = ?"
        params: tuple = (owner,)
        if not include_completed:
            query += " AND status = 'pending'"
        query += " ORDER BY CASE WHEN status = 'pending' THEN 0 ELSE 1 END, " \
            "CASE WHEN due_at IS NULL THEN 1 ELSE 0 END, due_at, created_at DESC, task_id"
        with self._connect() as connection:
            rows = connection.execute(query, params).fetchall()
        return [self._task(row) for row in rows]

    def get_task(self, user_id: str | UUID, task_id: str) -> dict | None:
        owner = self._owner(user_id)
        safe_id = str(UUID(task_id))
        self.initialize()
        with self._connect() as connection:
            row = connection.execute(
                "SELECT * FROM nexus_tasks WHERE owner_user_id = ? AND task_id = ?",
                (owner, safe_id),
            ).fetchone()
        return self._task(row) if row else None

    def create_task(
        self, user_id: str | UUID, values: dict, *, confirmation_key: str | None = None,
    ) -> dict:
        owner = self._owner(user_id)
        safe_key = str(UUID(confirmation_key)) if confirmation_key is not None else None
        self.initialize()
        now = _utc_now()
        task_id = str(uuid4())
        due_at = _to_utc(values.get("due_at"))
        with self._connect() as connection:
            connection.execute("BEGIN IMMEDIATE")
            if safe_key is not None:
                existing = connection.execute(
                    "SELECT * FROM nexus_tasks WHERE owner_user_id = ? AND confirmation_key = ?",
                    (owner, safe_key),
                ).fetchone()
                if existing is not None:
                    same_task = (
                        existing["title"] == values["title"]
                        and existing["description"] == values.get("description", "")
                        and existing["due_at"] == due_at
                        and existing["timezone"] == values["timezone"]
                    )
                    if not same_task:
                        raise TaskIdempotencyConflict
                    sync_reminder_for_task(connection, owner, dict(existing))
                    return self._task(existing)
            connection.execute(
                """INSERT INTO nexus_tasks
                   (task_id, owner_user_id, title, description, due_at, timezone, confirmation_key,
                    status, created_at, updated_at, completed_at)
                   VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, NULL)""",
                (task_id, owner, values["title"], values.get("description", ""),
                 due_at, values["timezone"], safe_key, now, now),
            )
            row = connection.execute(
                "SELECT * FROM nexus_tasks WHERE owner_user_id = ? AND task_id = ?",
                (owner, task_id),
            ).fetchone()
            sync_reminder_for_task(connection, owner, dict(row))
        return self._task(row)

    def update_task(
        self, user_id: str | UUID, task_id: str, values: dict, *,
        expected_updated_at: str | None = None, confirmation_key: str | None = None,
    ) -> dict | None:
        owner = self._owner(user_id)
        safe_id = str(UUID(task_id))
        safe_key = str(UUID(confirmation_key)) if confirmation_key is not None else None
        self.initialize()
        allowed = {"title", "description", "due_at", "timezone", "status"}
        updates = {key: value for key, value in values.items() if key in allowed}
        if not updates:
            raise ValueError("At least one task field is required.")
        if "due_at" in updates:
            updates["due_at"] = _to_utc(updates["due_at"])
        request_hash = hashlib.sha256(json.dumps(
            {"task_id": safe_id, "updates": updates},
            sort_keys=True,
            separators=(",", ":"),
            default=str,
        ).encode("utf-8")).hexdigest()
        now = _utc_now()
        with self._connect() as connection:
            connection.execute("BEGIN IMMEDIATE")
            if safe_key is not None:
                prior_confirmation = connection.execute(
                    "SELECT task_id, request_hash FROM nexus_task_edit_confirmations "
                    "WHERE owner_user_id = ? AND confirmation_key = ?",
                    (owner, safe_key),
                ).fetchone()
                if prior_confirmation is not None:
                    if prior_confirmation["task_id"] != safe_id or prior_confirmation["request_hash"] != request_hash:
                        raise TaskIdempotencyConflict
                    replayed = connection.execute(
                        "SELECT * FROM nexus_tasks WHERE owner_user_id = ? AND task_id = ?",
                        (owner, safe_id),
                    ).fetchone()
                    if replayed is not None:
                        sync_reminder_for_task(connection, owner, dict(replayed))
                    return self._task(replayed) if replayed else None
            existing = connection.execute(
                "SELECT * FROM nexus_tasks WHERE owner_user_id = ? AND task_id = ?",
                (owner, safe_id),
            ).fetchone()
            if existing is None:
                return None
            if expected_updated_at is not None and existing["updated_at"] != expected_updated_at:
                raise TaskVersionConflict
            assignments = [f"{key} = ?" for key in updates]
            parameters = list(updates.values())
            if updates.get("status") == "completed":
                assignments.append("completed_at = ?")
                parameters.append(now)
            elif updates.get("status") == "pending":
                assignments.append("completed_at = NULL")
            assignments.append("updated_at = ?")
            parameters.extend((now, owner, safe_id))
            connection.execute(
                f"UPDATE nexus_tasks SET {', '.join(assignments)} "
                "WHERE owner_user_id = ? AND task_id = ?",
                parameters,
            )
            if safe_key is not None:
                connection.execute(
                    "INSERT INTO nexus_task_edit_confirmations "
                    "(owner_user_id, confirmation_key, task_id, request_hash) VALUES (?, ?, ?, ?)",
                    (owner, safe_key, safe_id, request_hash),
                )
            row = connection.execute(
                "SELECT * FROM nexus_tasks WHERE owner_user_id = ? AND task_id = ?",
                (owner, safe_id),
            ).fetchone()
            if row is not None:
                # Covers schedule edits and complete/reopen status changes.
                sync_reminder_for_task(connection, owner, dict(row))
        return self._task(row) if row else None

    def delete_task(
        self, user_id: str | UUID, task_id: str, *,
        expected_updated_at: str | None = None, confirmation_key: str | None = None,
    ) -> bool:
        owner = self._owner(user_id)
        safe_id = str(UUID(task_id))
        safe_key = str(UUID(confirmation_key)) if confirmation_key is not None else None
        self.initialize()
        request_hash = hashlib.sha256(json.dumps(
            {"task_id": safe_id, "expected_updated_at": expected_updated_at},
            sort_keys=True,
            separators=(",", ":"),
        ).encode("utf-8")).hexdigest()
        with self._connect() as connection:
            connection.execute("BEGIN IMMEDIATE")
            if safe_key is not None:
                prior_confirmation = connection.execute(
                    "SELECT task_id, request_hash FROM nexus_task_delete_confirmations "
                    "WHERE owner_user_id = ? AND confirmation_key = ?",
                    (owner, safe_key),
                ).fetchone()
                if prior_confirmation is not None:
                    if prior_confirmation["task_id"] != safe_id or prior_confirmation["request_hash"] != request_hash:
                        raise TaskIdempotencyConflict
                    # Safe replay: this exact deletion already committed.
                    return True
            existing = connection.execute(
                "SELECT updated_at FROM nexus_tasks WHERE owner_user_id = ? AND task_id = ?",
                (owner, safe_id),
            ).fetchone()
            if existing is None:
                return False
            if expected_updated_at is not None and existing["updated_at"] != expected_updated_at:
                raise TaskVersionConflict
            cancel_reminders_for_task(connection, owner, safe_id)
            deleted = connection.execute(
                "DELETE FROM nexus_tasks WHERE owner_user_id = ? AND task_id = ?",
                (owner, safe_id),
            ).rowcount
            if deleted == 1 and safe_key is not None:
                connection.execute(
                    "INSERT INTO nexus_task_delete_confirmations "
                    "(owner_user_id, confirmation_key, task_id, request_hash) VALUES (?, ?, ?, ?)",
                    (owner, safe_key, safe_id, request_hash),
                )
        return deleted == 1

    def execute_action(self, user_id: str | UUID, proposal: dict) -> dict | None:
        """Execute one user-confirmed Action Engine proposal atomically.

        Ownership, expected version and payload are re-validated here, inside
        the same transaction as the audit row. A retry with the same
        confirmation key and identical payload replays the stored result
        without repeating writes; the same key with a different payload is a
        conflict. Returns None only when a task_status target does not exist
        for this owner.
        """
        owner = self._owner(user_id)
        kind = proposal["kind"]
        safe_key = str(UUID(str(proposal["confirmation_key"])))
        request_hash = hashlib.sha256(json.dumps(
            proposal, sort_keys=True, separators=(",", ":"), default=str,
        ).encode("utf-8")).hexdigest()
        self.initialize()
        now = _utc_now()
        with self._connect() as connection:
            connection.execute("BEGIN IMMEDIATE")
            prior = connection.execute(
                "SELECT request_hash, result_json FROM nexus_action_audit "
                "WHERE owner_user_id = ? AND confirmation_key = ?",
                (owner, safe_key),
            ).fetchone()
            if prior is not None:
                if prior["request_hash"] != request_hash:
                    raise TaskIdempotencyConflict
                replayed = json.loads(prior["result_json"])
                replayed["replayed"] = True
                return replayed

            result: dict = {
                "kind": kind,
                "status": "executed",
                "summary": proposal["summary"],
                "replayed": False,
                "task": None,
                "tasks": [],
                "memory": None,
            }
            if kind == "task_status":
                safe_id = str(UUID(str(proposal["task_id"])))
                existing = connection.execute(
                    "SELECT * FROM nexus_tasks WHERE owner_user_id = ? AND task_id = ?",
                    (owner, safe_id),
                ).fetchone()
                if existing is None:
                    return None
                expected = _to_utc(proposal.get("expected_updated_at"))
                if expected is not None and existing["updated_at"] != expected:
                    raise TaskVersionConflict
                target = proposal["target_status"]
                if existing["status"] != target:
                    if target == "completed":
                        connection.execute(
                            "UPDATE nexus_tasks SET status = 'completed', completed_at = ?, "
                            "updated_at = ? WHERE owner_user_id = ? AND task_id = ?",
                            (now, now, owner, safe_id),
                        )
                    else:
                        connection.execute(
                            "UPDATE nexus_tasks SET status = 'pending', completed_at = NULL, "
                            "updated_at = ? WHERE owner_user_id = ? AND task_id = ?",
                            (now, owner, safe_id),
                        )
                row = connection.execute(
                    "SELECT * FROM nexus_tasks WHERE owner_user_id = ? AND task_id = ?",
                    (owner, safe_id),
                ).fetchone()
                sync_reminder_for_task(connection, owner, dict(row))
                result["task"] = self._task(row)
            elif kind == "task_plan":
                created = []
                for item in proposal["tasks"]:
                    task_id = str(uuid4())
                    connection.execute(
                        """INSERT INTO nexus_tasks
                           (task_id, owner_user_id, title, description, due_at, timezone,
                            confirmation_key, status, created_at, updated_at, completed_at)
                           VALUES (?, ?, ?, ?, ?, ?, NULL, 'pending', ?, ?, NULL)""",
                        (task_id, owner, item["title"], item.get("description", ""),
                         _to_utc(item.get("due_at")), item["timezone"], now, now),
                    )
                    row = connection.execute(
                        "SELECT * FROM nexus_tasks WHERE owner_user_id = ? AND task_id = ?",
                        (owner, task_id),
                    ).fetchone()
                    sync_reminder_for_task(connection, owner, dict(row))
                    created.append(self._task(row))
                result["tasks"] = created
            elif kind == "memory_save":
                count = connection.execute(
                    "SELECT COUNT(*) FROM nexus_personal_memory WHERE owner_user_id = ?",
                    (owner,),
                ).fetchone()[0]
                if count >= self.MAX_MEMORIES_PER_USER:
                    raise MemoryLimitReached
                memory_id = str(uuid4())
                connection.execute(
                    "INSERT INTO nexus_personal_memory "
                    "(memory_id, owner_user_id, content, created_at, updated_at) "
                    "VALUES (?, ?, ?, ?, ?)",
                    (memory_id, owner, proposal["memory_content"], now, now),
                )
                row = connection.execute(
                    "SELECT * FROM nexus_personal_memory WHERE owner_user_id = ? AND memory_id = ?",
                    (owner, memory_id),
                ).fetchone()
                result["memory"] = self._memory(row)
            else:  # pragma: no cover - schema restricts kind
                raise ValueError("Unsupported action kind.")

            connection.execute(
                "INSERT INTO nexus_action_audit "
                "(audit_id, owner_user_id, confirmation_key, kind, summary, "
                "request_hash, result_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                (str(uuid4()), owner, safe_key, kind, proposal["summary"],
                 request_hash, json.dumps(result), now),
            )
        return result

    def list_action_audit(self, user_id: str | UUID, *, limit: int = 20) -> list[dict]:
        owner = self._owner(user_id)
        self.initialize()
        with self._connect() as connection:
            rows = connection.execute(
                "SELECT kind, summary, created_at FROM nexus_action_audit "
                "WHERE owner_user_id = ? ORDER BY created_at DESC LIMIT ?",
                (owner, max(1, min(limit, 100))),
            ).fetchall()
        return [
            {"kind": row["kind"], "summary": row["summary"], "created_at": row["created_at"]}
            for row in rows
        ]

    def list_memories(self, user_id: str | UUID) -> list[dict]:
        owner = self._owner(user_id)
        self.initialize()
        with self._connect() as connection:
            rows = connection.execute(
                "SELECT * FROM nexus_personal_memory WHERE owner_user_id = ? "
                "ORDER BY created_at DESC, memory_id",
                (owner,),
            ).fetchall()
        return [self._memory(row) for row in rows]

    def relevant_memories_for_chat(self, user_id: str | UUID, query: str) -> list[str]:
        """Owner-only memories ranked by relevance + recency within fixed caps.

        Score: stemmed term overlap (frequency-capped), exact-phrase bonus,
        preference-statement bonus, and a recency decay on updated_at. The
        candidate set stays bounded to this UUID (40 rows, 8 items, 4000
        characters) exactly as before.
        """
        owner = self._owner(user_id)
        self.initialize()
        with self._connect() as connection:
            rows = connection.execute(
                "SELECT content, updated_at FROM nexus_personal_memory "
                "WHERE owner_user_id = ? ORDER BY updated_at DESC, memory_id LIMIT ?",
                (owner, self.MAX_CHAT_MEMORY_CANDIDATES),
            ).fetchall()

        query_terms = _memory_terms(query)
        query_phrase = " ".join(sorted(query_terms))
        now = datetime.now(timezone.utc)
        scored: list[tuple[float, int, str]] = []
        for index, row in enumerate(rows):
            content = row["content"]
            content_terms = _memory_terms(content)
            overlap = query_terms & content_terms
            if not overlap:
                continue
            frequency = sum(
                min(3, len(re.findall(rf"\b{re.escape(term)}\w*\b", content.casefold())))
                for term in overlap
            )
            score = len(overlap) * 3.0 + frequency * 0.5
            if len(overlap) >= 2 and query_phrase and all(
                term in content.casefold() for term in overlap
            ):
                score += 2.0
            if _PREFERENCE_MEMORY.search(content):
                score += 1.0
            score += _recency_bonus(row["updated_at"], now)
            # Coverage: matching most of a short query beats one common term.
            if query_terms:
                score += 2.0 * len(overlap) / len(query_terms)
            scored.append((score, -index, content))

        if scored:
            scored.sort(reverse=True)
            candidates = [content for _, _, content in scored[:self.MAX_CHAT_MEMORY_ITEMS]]
        elif _is_personal_guidance_request(query):
            # Broad personal requests: recent preference-like memories first.
            fallback = sorted(
                rows,
                key=lambda row: (
                    bool(_PREFERENCE_MEMORY.search(row["content"])),
                    _recency_bonus(row["updated_at"], now),
                ),
                reverse=True,
            )
            candidates = [row["content"] for row in fallback[:3]]
        else:
            return []

        selected: list[str] = []
        remaining = self.MAX_CHAT_MEMORY_CHARACTERS
        for content in candidates:
            if remaining <= 0:
                break
            bounded = content[:remaining]
            if bounded:
                selected.append(bounded)
                remaining -= len(bounded)
        return selected

    def create_memory(self, user_id: str | UUID, content: str) -> dict:
        owner = self._owner(user_id)
        self.initialize()
        memory_id, now = str(uuid4()), _utc_now()
        with self._connect() as connection:
            connection.execute("BEGIN IMMEDIATE")
            count = connection.execute(
                "SELECT COUNT(*) FROM nexus_personal_memory WHERE owner_user_id = ?",
                (owner,),
            ).fetchone()[0]
            if count >= self.MAX_MEMORIES_PER_USER:
                raise MemoryLimitReached
            connection.execute(
                "INSERT INTO nexus_personal_memory "
                "(memory_id, owner_user_id, content, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
                (memory_id, owner, content, now, now),
            )
            row = connection.execute(
                "SELECT * FROM nexus_personal_memory WHERE owner_user_id = ? AND memory_id = ?",
                (owner, memory_id),
            ).fetchone()
        return self._memory(row)

    def update_memory(self, user_id: str | UUID, memory_id: str, content: str) -> dict | None:
        owner = self._owner(user_id)
        safe_id = str(UUID(memory_id))
        self.initialize()
        with self._connect() as connection:
            connection.execute("BEGIN IMMEDIATE")
            updated = connection.execute(
                "UPDATE nexus_personal_memory SET content = ?, updated_at = ? "
                "WHERE owner_user_id = ? AND memory_id = ?",
                (content, _utc_now(), owner, safe_id),
            ).rowcount
            if updated != 1:
                return None
            row = connection.execute(
                "SELECT * FROM nexus_personal_memory WHERE owner_user_id = ? AND memory_id = ?",
                (owner, safe_id),
            ).fetchone()
        return self._memory(row) if row else None

    def delete_memory(self, user_id: str | UUID, memory_id: str) -> bool:
        owner = self._owner(user_id)
        safe_id = str(UUID(memory_id))
        self.initialize()
        with self._connect() as connection:
            connection.execute("BEGIN IMMEDIATE")
            deleted = connection.execute(
                "DELETE FROM nexus_personal_memory WHERE owner_user_id = ? AND memory_id = ?",
                (owner, safe_id),
            ).rowcount
        return deleted == 1

    @staticmethod
    def _task(row: sqlite3.Row) -> dict:
        return {
            "id": row["task_id"], "title": row["title"], "description": row["description"],
            "due_at": row["due_at"], "timezone": row["timezone"], "status": row["status"],
            "created_at": row["created_at"], "updated_at": row["updated_at"],
            "completed_at": row["completed_at"],
        }

    @staticmethod
    def _memory(row: sqlite3.Row) -> dict:
        return {
            "id": row["memory_id"], "content": row["content"],
            "created_at": row["created_at"], "updated_at": row["updated_at"],
        }


def _utc_now() -> str:
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


def _to_utc(value: datetime | str | None) -> str | None:
    if value is None:
        return None
    if isinstance(value, str):
        value = datetime.fromisoformat(value.replace("Z", "+00:00"))
    if value.tzinfo is None or value.utcoffset() is None:
        raise ValueError("Due dates must include a timezone offset.")
    return value.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")


workspace_store = UserWorkspaceStore(settings.image_storage_dir / "image_history.sqlite3")


_MEMORY_STOP_WORDS = {
    "a", "an", "and", "are", "as", "at", "be", "but", "by", "can", "do", "for",
    "from", "how", "i", "in", "is", "it", "me", "my", "of", "on", "or", "should",
    "that", "the", "this", "to", "what", "when", "where", "which", "who", "with", "you",
}


def _stem(token: str) -> str:
    for suffix in ("ing", "edly", "ed", "es", "s"):
        if len(token) > len(suffix) + 3 and token.endswith(suffix):
            return token[: -len(suffix)]
    return token


def _memory_terms(value: str) -> set[str]:
    return {
        _stem(token.casefold())
        for token in re.findall(r"[\w+#.-]+", value, flags=re.UNICODE)
        if len(token) > 1 and token.casefold() not in _MEMORY_STOP_WORDS
    }


_PREFERENCE_MEMORY = re.compile(
    r"\b(?:prefer|like|love|enjoy|usually|favourite|favorite|pasand|roz|daily)\b",
    re.IGNORECASE,
)


def _recency_bonus(updated_at: str | None, now: datetime) -> float:
    """Up to +2 for a memory updated today, decaying to 0 over ~60 days."""
    if not updated_at:
        return 0.0
    try:
        parsed = datetime.fromisoformat(str(updated_at).replace("Z", "+00:00"))
    except ValueError:
        return 0.0
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    age_days = max(0.0, (now - parsed).total_seconds() / 86400)
    return max(0.0, 2.0 - age_days / 30.0)


def _is_personal_guidance_request(query: str) -> bool:
    return bool(re.search(
        r"\b(?:i|me|my|mine|personal|recommend|suggest|practice|practise|learn|learning|today)\b",
        query,
        flags=re.IGNORECASE,
    ))
