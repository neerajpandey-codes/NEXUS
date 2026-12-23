"""SQLite metadata and local filesystem storage for generated PNG images."""

import os
import sqlite3
import tempfile
import threading
import time
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from uuid import UUID, uuid4


@dataclass(frozen=True)
class StoredImage:
    image_id: str
    prompt: str
    created_at: str
    width: int
    height: int
    storage_key: str
    status: str = "ready"
    generation_mode: str = "original"
    source_image_id: str | None = None
    variation_title: str | None = None
    owner_user_id: str | None = None
    negative_prompt: str | None = None
    provider_id: str | None = None
    model_id: str | None = None
    fallback_from_provider_id: str | None = None


class IdempotencyConflictError(ValueError):
    """An idempotency key was already used for different image inputs."""


@dataclass(frozen=True)
class GenerationReservation:
    """Atomic reservation state for one owner-scoped image generation key."""

    status: str


class ImageHistoryStore:
    """Store image files outside SQLite and metadata in a durable local database."""

    def __init__(self, storage_dir: Path | str) -> None:
        self.storage_dir = Path(storage_dir).expanduser().resolve()
        self.database_path = self.storage_dir / "image_history.sqlite3"
        self.images_dir = self.storage_dir / "images"
        self._initialized = False
        self._init_lock = threading.Lock()

    def _connect(self) -> sqlite3.Connection:
        connection = sqlite3.connect(self.database_path, timeout=15)
        connection.row_factory = sqlite3.Row
        connection.execute("PRAGMA foreign_keys = ON")
        return connection

    def initialize(self) -> None:
        """Create schema safely and reconcile interrupted file/database operations."""
        if self._initialized:
            return
        with self._init_lock:
            if self._initialized:
                return
            self.storage_dir.mkdir(parents=True, exist_ok=True)
            self.images_dir.mkdir(parents=True, exist_ok=True)
            with self._connect() as connection:
                connection.execute("PRAGMA journal_mode = WAL")
                connection.execute("BEGIN IMMEDIATE")
                connection.execute(
                    """CREATE TABLE IF NOT EXISTS image_history (
                        image_id TEXT PRIMARY KEY,
                        owner_user_id TEXT,
                        prompt TEXT NOT NULL,
                        created_at TEXT NOT NULL,
                        width INTEGER NOT NULL,
                        height INTEGER NOT NULL,
                        storage_key TEXT NOT NULL UNIQUE,
                        status TEXT NOT NULL CHECK(status = 'ready'),
                        idempotency_key TEXT UNIQUE,
                        generation_mode TEXT NOT NULL DEFAULT 'original',
                        source_image_id TEXT,
                        variation_title TEXT,
                        negative_prompt TEXT,
                        provider_id TEXT,
                        model_id TEXT,
                        fallback_from_provider_id TEXT
                    )"""
                )
                connection.execute(
                    """CREATE TABLE IF NOT EXISTS image_generation_reservations (
                        idempotency_key TEXT PRIMARY KEY,
                        owner_user_id TEXT NOT NULL,
                        request_fingerprint TEXT NOT NULL,
                        status TEXT NOT NULL CHECK(status IN ('in_progress', 'uncertain')),
                        created_at REAL NOT NULL,
                        expires_at REAL NOT NULL
                    )"""
                )
                connection.execute(
                    "CREATE INDEX IF NOT EXISTS image_generation_reservations_expiry "
                    "ON image_generation_reservations(status, expires_at)"
                )
                columns = {row["name"] for row in connection.execute("PRAGMA table_info(image_history)")}
                if "owner_user_id" not in columns:
                    # Existing rows are intentionally left NULL; ownership is never inferred.
                    connection.execute("ALTER TABLE image_history ADD COLUMN owner_user_id TEXT")
                if "storage_key" not in columns:
                    connection.execute("ALTER TABLE image_history ADD COLUMN storage_key TEXT")
                    connection.execute(
                        "UPDATE image_history SET storage_key = 'images/' || image_id || '.png'"
                    )
                    connection.execute(
                        "CREATE UNIQUE INDEX IF NOT EXISTS image_history_storage_key ON image_history(storage_key)"
                    )
                if "generation_mode" not in columns:
                    connection.execute(
                        "ALTER TABLE image_history ADD COLUMN generation_mode TEXT NOT NULL DEFAULT 'original'"
                    )
                if "source_image_id" not in columns:
                    connection.execute("ALTER TABLE image_history ADD COLUMN source_image_id TEXT")
                if "variation_title" not in columns:
                    connection.execute("ALTER TABLE image_history ADD COLUMN variation_title TEXT")
                if "negative_prompt" not in columns:
                    # Historical generations have no recorded negative prompt.
                    connection.execute("ALTER TABLE image_history ADD COLUMN negative_prompt TEXT")
                if "provider_id" not in columns:
                    connection.execute("ALTER TABLE image_history ADD COLUMN provider_id TEXT")
                if "model_id" not in columns:
                    connection.execute("ALTER TABLE image_history ADD COLUMN model_id TEXT")
                if "fallback_from_provider_id" not in columns:
                    connection.execute("ALTER TABLE image_history ADD COLUMN fallback_from_provider_id TEXT")
                connection.execute(
                    "CREATE INDEX IF NOT EXISTS image_history_source_image ON image_history(source_image_id)"
                )
                connection.execute(
                    "CREATE INDEX IF NOT EXISTS image_history_owner_created "
                    "ON image_history(owner_user_id, created_at DESC, image_id DESC)"
                )
                known = {row[0] for row in connection.execute("SELECT image_id FROM image_history")}
                rows = connection.execute("SELECT image_id FROM image_history").fetchall()
                for row in rows:
                    if not self._image_path(row["image_id"]).is_file():
                        connection.execute("DELETE FROM image_history WHERE image_id = ?", (row["image_id"],))
                for path in self.images_dir.iterdir():
                    if path.name.endswith(".tmp") or path.name.endswith(".delete"):
                        path.unlink(missing_ok=True)
                    elif path.suffix == ".png" and path.stem not in known:
                        path.unlink(missing_ok=True)
                connection.commit()
            self._initialized = True

    def _image_path(self, image_id: str) -> Path:
        safe_id = str(UUID(image_id))
        path = (self.images_dir / f"{safe_id}.png").resolve()
        if path.parent != self.images_dir:
            raise ValueError("Invalid image identifier.")
        return path

    @staticmethod
    def _stored(row: sqlite3.Row | None) -> StoredImage | None:
        if row is None:
            return None
        return StoredImage(
            image_id=row["image_id"], prompt=row["prompt"], created_at=row["created_at"],
            width=row["width"], height=row["height"], storage_key=row["storage_key"], status=row["status"],
            generation_mode=row["generation_mode"], source_image_id=row["source_image_id"],
            variation_title=row["variation_title"], owner_user_id=row["owner_user_id"],
            negative_prompt=row["negative_prompt"],
            provider_id=row["provider_id"], model_id=row["model_id"],
            fallback_from_provider_id=row["fallback_from_provider_id"],
        )

    def save(
        self,
        *,
        png_bytes: bytes,
        prompt: str,
        width: int,
        height: int,
        owner_user_id: str | UUID,
        negative_prompt: str | None = None,
        idempotency_key: str | None = None,
        generation_mode: str = "original",
        source_image_id: str | None = None,
        variation_title: str | None = None,
        provider_id: str | None = None,
        model_id: str | None = None,
        fallback_from_provider_id: str | None = None,
    ) -> StoredImage:
        self.initialize()
        owner_user_id = str(UUID(str(owner_user_id)))
        clean_negative_prompt = negative_prompt.strip() if isinstance(negative_prompt, str) else ""
        clean_negative_prompt = clean_negative_prompt or None
        provider_id = provider_id.strip() if isinstance(provider_id, str) else None
        model_id = model_id.strip() if isinstance(model_id, str) else None
        fallback_from_provider_id = fallback_from_provider_id.strip() if isinstance(fallback_from_provider_id, str) else None
        provider_id = provider_id or None
        model_id = model_id or None
        fallback_from_provider_id = fallback_from_provider_id or None
        if (provider_id is None) != (model_id is None):
            raise ValueError("Provider and model identity must be supplied together.")
        if idempotency_key is not None:
            # Preserve the existing single-column UNIQUE constraint without
            # allowing one user's retry key to collide with another's.
            idempotency_key = self._scoped_idempotency_key(idempotency_key, owner_user_id)
        if generation_mode not in {"original", "prompt_variation"}:
            raise ValueError("Unsupported image generation mode.")
        if source_image_id is not None:
            source_image_id = str(UUID(source_image_id))
        if generation_mode == "prompt_variation" and (source_image_id is None or not variation_title):
            raise ValueError("Prompt variations require a source image and title.")
        if generation_mode == "original" and source_image_id is not None:
            raise ValueError("Original images cannot have a source image.")

        image_id = str(uuid4())
        final_path = self._image_path(image_id)
        temporary_path: Path | None = None
        try:
            with self._connect() as connection:
                connection.execute("BEGIN IMMEDIATE")
                if idempotency_key is not None:
                    existing_row = connection.execute(
                        "SELECT * FROM image_history WHERE owner_user_id = ? AND idempotency_key = ?",
                        (owner_user_id, idempotency_key),
                    ).fetchone()
                    existing = self._stored(existing_row)
                    if existing is not None:
                        if (
                            existing.prompt != prompt
                            or existing.negative_prompt != clean_negative_prompt
                            or existing.generation_mode != generation_mode
                            or existing.source_image_id != source_image_id
                            or existing.variation_title != variation_title
                            or existing.provider_id != provider_id
                            or existing.model_id != model_id
                            or existing.fallback_from_provider_id != fallback_from_provider_id
                        ):
                            raise IdempotencyConflictError
                        connection.execute(
                            "DELETE FROM image_generation_reservations WHERE owner_user_id = ? AND idempotency_key = ?",
                            (owner_user_id, idempotency_key),
                        )
                        connection.commit()
                        return existing
                with tempfile.NamedTemporaryFile(
                    mode="wb", dir=self.images_dir, prefix=f".{image_id}.", suffix=".tmp", delete=False
                ) as image_file:
                    temporary_path = Path(image_file.name)
                    image_file.write(png_bytes)
                    image_file.flush()
                    os.fsync(image_file.fileno())
                os.replace(temporary_path, final_path)
                created_at = datetime.now(timezone.utc).isoformat()
                connection.execute(
                    """INSERT INTO image_history
                       (image_id, owner_user_id, prompt, created_at, width, height, storage_key, status, idempotency_key,
                         generation_mode, source_image_id, variation_title, negative_prompt, provider_id, model_id,
                         fallback_from_provider_id)
                       VALUES (?, ?, ?, ?, ?, ?, ?, 'ready', ?, ?, ?, ?, ?, ?, ?, ?)""",
                    (
                        image_id, owner_user_id, prompt, created_at, width, height,
                        f"images/{image_id}.png", idempotency_key,
                        generation_mode, source_image_id, variation_title, clean_negative_prompt,
                         provider_id, model_id, fallback_from_provider_id,
                    ),
                )
                if idempotency_key is not None:
                    connection.execute(
                        "DELETE FROM image_generation_reservations WHERE owner_user_id = ? AND idempotency_key = ?",
                        (owner_user_id, idempotency_key),
                    )
                connection.commit()
            return StoredImage(
                image_id, prompt, created_at, width, height, f"images/{image_id}.png",
                generation_mode=generation_mode, source_image_id=source_image_id,
                variation_title=variation_title, owner_user_id=owner_user_id,
                negative_prompt=clean_negative_prompt,
                provider_id=provider_id, model_id=model_id,
                fallback_from_provider_id=fallback_from_provider_id,
            )
        except Exception:
            final_path.unlink(missing_ok=True)
            raise
        finally:
            if temporary_path is not None:
                temporary_path.unlink(missing_ok=True)

    @staticmethod
    def _scoped_idempotency_key(key: str, owner_user_id: str) -> str:
        return f"{owner_user_id}:{str(UUID(key))}"

    def reserve_generation(
        self,
        *,
        idempotency_key: str,
        owner_user_id: str | UUID,
        request_fingerprint: str,
        lease_seconds: int = 900,
        uncertain_retention_seconds: int = 86_400,
    ) -> GenerationReservation:
        """Atomically reserve a key before provider work, or report its existing state.

        Expired in-progress leases become uncertain instead of becoming available
        immediately. This protects against a crashed worker or a provider request
        whose outcome may have completed after the local connection was lost.
        """
        self.initialize()
        owner_user_id = str(UUID(str(owner_user_id)))
        scoped_key = self._scoped_idempotency_key(idempotency_key, owner_user_id)
        if not isinstance(request_fingerprint, str) or len(request_fingerprint) != 64:
            raise ValueError("A SHA-256 request fingerprint is required.")
        lease_seconds = max(1, int(lease_seconds))
        uncertain_retention_seconds = max(1, int(uncertain_retention_seconds))
        now = time.time()
        with self._connect() as connection:
            connection.execute("BEGIN IMMEDIATE")
            connection.execute(
                "DELETE FROM image_generation_reservations "
                "WHERE status = 'uncertain' AND expires_at <= ?",
                (now,),
            )
            connection.execute(
                "UPDATE image_generation_reservations SET status = 'uncertain', expires_at = ? "
                "WHERE status = 'in_progress' AND expires_at <= ?",
                (now + uncertain_retention_seconds, now),
            )
            completed = connection.execute(
                "SELECT image_id FROM image_history WHERE owner_user_id = ? AND idempotency_key = ?",
                (owner_user_id, scoped_key),
            ).fetchone()
            if completed is not None:
                connection.commit()
                return GenerationReservation("completed")

            existing = connection.execute(
                "SELECT request_fingerprint, status FROM image_generation_reservations "
                "WHERE owner_user_id = ? AND idempotency_key = ?",
                (owner_user_id, scoped_key),
            ).fetchone()
            if existing is not None:
                if existing["request_fingerprint"] != request_fingerprint:
                    raise IdempotencyConflictError
                connection.commit()
                return GenerationReservation(existing["status"])

            connection.execute(
                "INSERT INTO image_generation_reservations "
                "(idempotency_key, owner_user_id, request_fingerprint, status, created_at, expires_at) "
                "VALUES (?, ?, ?, 'in_progress', ?, ?)",
                (scoped_key, owner_user_id, request_fingerprint, now, now + lease_seconds),
            )
            connection.commit()
        return GenerationReservation("reserved")

    def release_generation_reservation(
        self,
        *,
        idempotency_key: str,
        owner_user_id: str | UUID,
        request_fingerprint: str,
    ) -> None:
        """Release a reservation only for a confirmed non-generation outcome."""
        self.initialize()
        owner_user_id = str(UUID(str(owner_user_id)))
        scoped_key = self._scoped_idempotency_key(idempotency_key, owner_user_id)
        with self._connect() as connection:
            connection.execute(
                "DELETE FROM image_generation_reservations WHERE owner_user_id = ? "
                "AND idempotency_key = ? AND request_fingerprint = ? AND status = 'in_progress'",
                (owner_user_id, scoped_key, request_fingerprint),
            )

    def mark_generation_uncertain(
        self,
        *,
        idempotency_key: str,
        owner_user_id: str | UUID,
        request_fingerprint: str,
        retention_seconds: int = 86_400,
    ) -> None:
        """Keep uncertain provider outcomes from immediately being generated again."""
        self.initialize()
        owner_user_id = str(UUID(str(owner_user_id)))
        scoped_key = self._scoped_idempotency_key(idempotency_key, owner_user_id)
        now = time.time()
        expires_at = now + max(1, int(retention_seconds))
        with self._connect() as connection:
            connection.execute(
                """INSERT INTO image_generation_reservations
                   (idempotency_key, owner_user_id, request_fingerprint, status, created_at, expires_at)
                   VALUES (?, ?, ?, 'uncertain', ?, ?)
                   ON CONFLICT(idempotency_key) DO UPDATE SET
                     status = 'uncertain', expires_at = MAX(expires_at, excluded.expires_at)
                   WHERE owner_user_id = excluded.owner_user_id
                     AND request_fingerprint = excluded.request_fingerprint""",
                (scoped_key, owner_user_id, request_fingerprint, now, expires_at),
            )

    def get_by_id(self, image_id: str, *, owner_user_id: str | UUID) -> StoredImage | None:
        self.initialize()
        owner_user_id = str(UUID(str(owner_user_id)))
        try:
            safe_id = str(UUID(image_id))
        except (TypeError, ValueError, AttributeError):
            return None
        with self._connect() as connection:
            row = connection.execute(
                "SELECT * FROM image_history WHERE image_id = ? AND owner_user_id = ?",
                (safe_id, owner_user_id),
            ).fetchone()
        stored = self._stored(row)
        if stored is not None and not self._image_path(safe_id).is_file():
            self.delete(safe_id, owner_user_id=owner_user_id)
            return None
        return stored

    def get_by_idempotency_key(self, key: str, *, owner_user_id: str | UUID) -> StoredImage | None:
        self.initialize()
        owner_user_id = str(UUID(str(owner_user_id)))
        scoped_key = self._scoped_idempotency_key(key, owner_user_id)
        with self._connect() as connection:
            row = connection.execute(
                "SELECT * FROM image_history WHERE owner_user_id = ? AND idempotency_key = ?",
                (owner_user_id, scoped_key),
            ).fetchone()
        stored = self._stored(row)
        if stored is not None and not self._image_path(stored.image_id).is_file():
            self.delete(stored.image_id, owner_user_id=owner_user_id)
            return None
        return stored

    def get_image_path(self, image_id: str, *, owner_user_id: str | UUID) -> Path | None:
        record = self.get_by_id(image_id, owner_user_id=owner_user_id)
        return self._image_path(record.image_id) if record else None

    def list(
        self,
        *,
        owner_user_id: str | UUID,
        limit: int = 20,
        offset: int = 0,
    ) -> tuple[list[StoredImage], int]:
        self.initialize()
        owner_user_id = str(UUID(str(owner_user_id)))
        limit = max(1, min(100, limit))
        offset = max(0, offset)
        with self._connect() as connection:
            total = connection.execute(
                "SELECT COUNT(*) FROM image_history WHERE owner_user_id = ?", (owner_user_id,)
            ).fetchone()[0]
            rows = connection.execute(
                "SELECT * FROM image_history WHERE owner_user_id = ? "
                "ORDER BY created_at DESC, image_id DESC LIMIT ? OFFSET ?",
                (owner_user_id, limit, offset),
            ).fetchall()
        records = [self._stored(row) for row in rows]
        available = [record for record in records if record is not None]
        for record in available:
            if not self._image_path(record.image_id).is_file():
                self.delete(record.image_id, owner_user_id=owner_user_id)
        valid_records = [record for record in available if self._image_path(record.image_id).is_file()]
        return valid_records, max(0, total - (len(available) - len(valid_records)))

    def delete(self, image_id: str, *, owner_user_id: str | UUID) -> bool:
        self.initialize()
        owner_user_id = str(UUID(str(owner_user_id)))
        try:
            safe_id = str(UUID(image_id))
        except (TypeError, ValueError, AttributeError):
            return False
        image_path = self._image_path(safe_id)
        deleting_path = self.images_dir / f".{safe_id}.delete"
        try:
            with self._connect() as connection:
                connection.execute("BEGIN IMMEDIATE")
                exists = connection.execute(
                    "SELECT 1 FROM image_history WHERE image_id = ? AND owner_user_id = ?",
                    (safe_id, owner_user_id),
                ).fetchone()
                if exists is None:
                    connection.commit()
                    return False
                if image_path.exists():
                    os.replace(image_path, deleting_path)
                cursor = connection.execute(
                    "DELETE FROM image_history WHERE image_id = ? AND owner_user_id = ?",
                    (safe_id, owner_user_id),
                )
                connection.commit()
        except Exception:
            if deleting_path.exists():
                os.replace(deleting_path, image_path)
            raise
        deleting_path.unlink(missing_ok=True)
        return cursor.rowcount > 0


from app.core.config import settings

image_history_store = ImageHistoryStore(settings.image_storage_dir)
