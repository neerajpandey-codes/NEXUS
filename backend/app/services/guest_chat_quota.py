"""Durable, atomic successful-response quotas for anonymous chat accounts."""

from __future__ import annotations

import sqlite3
import threading
import time
from dataclasses import dataclass
from pathlib import Path
from uuid import UUID, uuid4

from app.core.config import settings


class GuestChatQuotaExhausted(Exception):
    """The user has completed the configured number of guest responses."""


class GuestChatQuotaBusy(Exception):
    """All remaining quota slots are currently reserved by in-flight requests."""

    def __init__(self, retry_after_seconds: int) -> None:
        self.retry_after_seconds = max(1, retry_after_seconds)


@dataclass(frozen=True)
class GuestChatQuotaStatus:
    used: int
    remaining: int
    limit: int


class GuestChatQuotaStore:
    """Store guest quota data beside image history in the existing SQLite DB.

    Transactions use BEGIN IMMEDIATE so reservations and successful completions
    are serialized across threads and processes sharing the SQLite file.
    """

    def __init__(self, database_path: Path | str) -> None:
        self.database_path = Path(database_path).expanduser().resolve()
        self._initialized = False
        self._init_lock = threading.Lock()

    def _connect(self) -> sqlite3.Connection:
        connection = sqlite3.connect(self.database_path, timeout=15)
        connection.row_factory = sqlite3.Row
        connection.execute("PRAGMA busy_timeout = 15000")
        connection.execute("PRAGMA foreign_keys = ON")
        return connection

    def initialize(self) -> None:
        if self._initialized:
            return
        with self._init_lock:
            if self._initialized:
                return
            self.database_path.parent.mkdir(parents=True, exist_ok=True)
            with self._connect() as connection:
                connection.execute("BEGIN IMMEDIATE")
                connection.execute(
                    """CREATE TABLE IF NOT EXISTS guest_chat_quota (
                        user_id TEXT PRIMARY KEY,
                        successful_messages INTEGER NOT NULL DEFAULT 0
                            CHECK(successful_messages >= 0)
                    )"""
                )
                connection.execute(
                    """CREATE TABLE IF NOT EXISTS guest_chat_quota_reservations (
                        reservation_id TEXT PRIMARY KEY,
                        user_id TEXT NOT NULL REFERENCES guest_chat_quota(user_id) ON DELETE CASCADE,
                        expires_at INTEGER NOT NULL
                    )"""
                )
                connection.execute(
                    "CREATE INDEX IF NOT EXISTS guest_chat_quota_reservations_user_expiry "
                    "ON guest_chat_quota_reservations(user_id, expires_at)"
                )
                connection.commit()
            self._initialized = True

    @staticmethod
    def _user_id(user_id: str | UUID) -> str:
        return str(UUID(str(user_id)))

    @staticmethod
    def _clean_expired(connection: sqlite3.Connection, now: int) -> None:
        connection.execute(
            "DELETE FROM guest_chat_quota_reservations WHERE expires_at <= ?", (now,)
        )

    def status(self, user_id: str | UUID, *, limit: int) -> GuestChatQuotaStatus:
        self.initialize()
        normalized_id = self._user_id(user_id)
        now = int(time.time())
        with self._connect() as connection:
            connection.execute("BEGIN IMMEDIATE")
            self._clean_expired(connection, now)
            row = connection.execute(
                "SELECT successful_messages FROM guest_chat_quota WHERE user_id = ?",
                (normalized_id,),
            ).fetchone()
            used = int(row["successful_messages"]) if row else 0
            reserved = int(connection.execute(
                "SELECT COUNT(*) FROM guest_chat_quota_reservations WHERE user_id = ?",
                (normalized_id,),
            ).fetchone()[0])
            connection.commit()
        return GuestChatQuotaStatus(used=used, remaining=max(0, limit - used - reserved), limit=limit)

    def reserve(
        self,
        user_id: str | UUID,
        *,
        limit: int,
        lease_seconds: int,
    ) -> str:
        """Atomically reserve capacity before provider work begins."""
        self.initialize()
        normalized_id = self._user_id(user_id)
        now = int(time.time())
        reservation_id = str(uuid4())
        with self._connect() as connection:
            connection.execute("BEGIN IMMEDIATE")
            self._clean_expired(connection, now)
            connection.execute(
                "INSERT OR IGNORE INTO guest_chat_quota(user_id, successful_messages) VALUES (?, 0)",
                (normalized_id,),
            )
            used = int(connection.execute(
                "SELECT successful_messages FROM guest_chat_quota WHERE user_id = ?",
                (normalized_id,),
            ).fetchone()[0])
            rows = connection.execute(
                "SELECT expires_at FROM guest_chat_quota_reservations WHERE user_id = ? ORDER BY expires_at",
                (normalized_id,),
            ).fetchall()
            if used >= limit:
                connection.commit()
                raise GuestChatQuotaExhausted
            if used + len(rows) >= limit:
                retry_after = max(1, int(rows[0]["expires_at"]) - now) if rows else 1
                connection.commit()
                raise GuestChatQuotaBusy(retry_after)
            connection.execute(
                "INSERT INTO guest_chat_quota_reservations(reservation_id, user_id, expires_at) "
                "VALUES (?, ?, ?)",
                (reservation_id, normalized_id, now + max(1, lease_seconds)),
            )
            connection.commit()
        return reservation_id

    def complete(
        self,
        reservation_id: str,
        user_id: str | UUID,
        *,
        limit: int,
    ) -> GuestChatQuotaStatus:
        """Count one completed response, failing closed if its lease expired."""
        self.initialize()
        normalized_id = self._user_id(user_id)
        now = int(time.time())
        with self._connect() as connection:
            connection.execute("BEGIN IMMEDIATE")
            self._clean_expired(connection, now)
            removed = connection.execute(
                "DELETE FROM guest_chat_quota_reservations WHERE reservation_id = ? AND user_id = ?",
                (reservation_id, normalized_id),
            ).rowcount
            connection.execute(
                "INSERT OR IGNORE INTO guest_chat_quota(user_id, successful_messages) VALUES (?, 0)",
                (normalized_id,),
            )
            used = int(connection.execute(
                "SELECT successful_messages FROM guest_chat_quota WHERE user_id = ?",
                (normalized_id,),
            ).fetchone()[0])
            active = int(connection.execute(
                "SELECT COUNT(*) FROM guest_chat_quota_reservations WHERE user_id = ?",
                (normalized_id,),
            ).fetchone()[0])
            if used >= limit:
                connection.commit()
                raise GuestChatQuotaExhausted
            if removed == 0 and used + active >= limit:
                retry_at = connection.execute(
                    "SELECT MIN(expires_at) FROM guest_chat_quota_reservations WHERE user_id = ?",
                    (normalized_id,),
                ).fetchone()[0]
                connection.commit()
                raise GuestChatQuotaBusy(max(1, int(retry_at or now + 1) - now))
            used += 1
            connection.execute(
                "UPDATE guest_chat_quota SET successful_messages = ? WHERE user_id = ?",
                (used, normalized_id),
            )
            connection.commit()
        return GuestChatQuotaStatus(used=used, remaining=max(0, limit - used - active), limit=limit)

    def release(self, reservation_id: str, user_id: str | UUID) -> None:
        """Release a failed/cancelled request without consuming quota."""
        self.initialize()
        with self._connect() as connection:
            connection.execute("BEGIN IMMEDIATE")
            connection.execute(
                "DELETE FROM guest_chat_quota_reservations WHERE reservation_id = ? AND user_id = ?",
                (reservation_id, self._user_id(user_id)),
            )
            connection.commit()

    def cleanup_expired(self) -> None:
        """Bound reservation storage by removing timed-out in-flight entries."""
        self.initialize()
        with self._connect() as connection:
            connection.execute("BEGIN IMMEDIATE")
            self._clean_expired(connection, int(time.time()))
            connection.commit()


guest_chat_quota_store = GuestChatQuotaStore(
    settings.image_storage_dir / "image_history.sqlite3"
)
