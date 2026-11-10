"""Safe backup, verification, and restore for NEXUS image history storage.

Run from the backend directory with ``python -m app.services.image_history_backup``.
This module never runs ImageHistoryStore.initialize(), which may reconcile files.
"""

import argparse
from dataclasses import dataclass
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import re
import shutil
import sqlite3
import sys
import tempfile
from typing import Any
from uuid import UUID, uuid4


BACKUP_FORMAT = "nexus-image-history-backup"
BACKUP_FORMAT_VERSION = 1
DATABASE_FILENAME = "image_history.sqlite3"
MANIFEST_FILENAME = "manifest.json"
IMAGES_DIRECTORY = "images"
REQUIRED_IMAGE_HISTORY_COLUMNS = {
    "image_id",
    "owner_user_id",
    "prompt",
    "created_at",
    "width",
    "height",
    "storage_key",
    "status",
    "idempotency_key",
    "generation_mode",
    "source_image_id",
    "variation_title",
    "negative_prompt",
    "provider_id",
    "model_id",
}
SHA256_PATTERN = re.compile(r"^[0-9a-f]{64}$")
MAX_MANIFEST_BYTES = 128 * 1024 * 1024


class ImageHistoryBackupError(Exception):
    """Safe, user-facing backup failure without database or user contents."""


@dataclass(frozen=True)
class BackupSummary:
    record_count: int
    image_count: int


def _safe_error(message: str) -> ImageHistoryBackupError:
    return ImageHistoryBackupError(message)


def _absolute_destination(value: str | Path) -> Path:
    raw = Path(value).expanduser()
    if not raw.name or raw.name in {".", ".."}:
        raise _safe_error("Choose an explicit destination directory.")
    try:
        parent = raw.parent.resolve(strict=True)
    except (OSError, RuntimeError):
        raise _safe_error("The destination parent directory must already exist.") from None
    if not parent.is_dir():
        raise _safe_error("The destination parent directory must already exist.")
    return parent / raw.name


def _is_within(path: Path, directory: Path) -> bool:
    return path == directory or directory in path.parents


def _assert_disjoint(first: Path, second: Path) -> None:
    if _is_within(first, second) or _is_within(second, first):
        raise _safe_error("Source and destination directories must be separate.")


def _require_absent_destination(destination: Path, message: str) -> None:
    if destination.exists() or destination.is_symlink():
        raise _safe_error(message)


def _readonly_connection(path: Path) -> sqlite3.Connection:
    try:
        connection = sqlite3.connect(f"{path.as_uri()}?mode=ro", uri=True, timeout=30)
        connection.row_factory = sqlite3.Row
        return connection
    except (OSError, sqlite3.Error, ValueError):
        raise _safe_error("The image history database could not be opened safely.") from None


def _digest_file(path: Path) -> tuple[int, str]:
    digest = hashlib.sha256()
    size = 0
    try:
        with path.open("rb") as stream:
            while chunk := stream.read(1024 * 1024):
                size += len(chunk)
                digest.update(chunk)
    except OSError:
        raise _safe_error("A backup file could not be read completely.") from None
    return size, digest.hexdigest()


def _schema_info(connection: sqlite3.Connection) -> dict[str, Any]:
    try:
        table = connection.execute(
            "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'image_history'"
        ).fetchone()
        if table is None:
            raise _safe_error("The database does not contain NEXUS image history.")
        columns = [row["name"] for row in connection.execute("PRAGMA table_info(image_history)")]
        if not REQUIRED_IMAGE_HISTORY_COLUMNS.issubset(columns):
            raise _safe_error("The image history database schema is incomplete or unsupported.")
        schema_objects = [
            {"type": row["type"], "name": row["name"], "sql": row["sql"]}
            for row in connection.execute(
                "SELECT type, name, sql FROM sqlite_master "
                "WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name"
            )
        ]
        serialized_schema = json.dumps(
            schema_objects, ensure_ascii=False, sort_keys=True, separators=(",", ":")
        ).encode("utf-8")
        user_version = connection.execute("PRAGMA user_version").fetchone()[0]
        return {
            "sqlite_user_version": int(user_version),
            "image_history_columns": columns,
            "sqlite_schema_sha256": hashlib.sha256(serialized_schema).hexdigest(),
        }
    except ImageHistoryBackupError:
        raise
    except (sqlite3.Error, TypeError, ValueError):
        raise _safe_error("The image history database schema could not be read safely.") from None


def _database_inventory(database_path: Path) -> tuple[dict[str, Any], list[str]]:
    connection = _readonly_connection(database_path)
    try:
        integrity = connection.execute("PRAGMA integrity_check").fetchall()
        if len(integrity) != 1 or integrity[0][0] != "ok":
            raise _safe_error("The image history database failed its integrity check.")
        schema = _schema_info(connection)
        rows = connection.execute("SELECT image_id, storage_key FROM image_history").fetchall()
        image_paths: list[str] = []
        for row in rows:
            try:
                image_id = str(UUID(row["image_id"]))
                storage_key = row["storage_key"]
                relative = PurePosixPath(storage_key)
                if (
                    not isinstance(storage_key, str)
                    or relative.is_absolute()
                    or len(relative.parts) != 2
                    or relative.parts[0] != IMAGES_DIRECTORY
                    or relative.suffix.lower() != ".png"
                    or str(UUID(relative.stem)) != image_id
                ):
                    raise ValueError
            except (TypeError, ValueError, AttributeError):
                raise _safe_error("Image history contains an unsafe or invalid file reference.") from None
            canonical_path = f"{IMAGES_DIRECTORY}/{image_id}.png"
            if canonical_path in image_paths:
                raise _safe_error("Image history contains duplicate image file references.")
            image_paths.append(canonical_path)
        return {
            **schema,
            "record_count": len(rows),
        }, sorted(image_paths)
    except ImageHistoryBackupError:
        raise
    except sqlite3.Error:
        raise _safe_error("The image history database could not be checked safely.") from None
    finally:
        connection.close()


def _copy_verified_source_image(source: Path, destination: Path) -> dict[str, Any]:
    try:
        info = source.lstat()
        if not source.is_file() or source.is_symlink():
            raise _safe_error("An image referenced by history is not a regular file.")
        destination.parent.mkdir(parents=True, exist_ok=True)
        with source.open("rb") as incoming, destination.open("xb") as outgoing:
            shutil.copyfileobj(incoming, outgoing, length=1024 * 1024)
            outgoing.flush()
            os.fsync(outgoing.fileno())
        size, digest = _digest_file(destination)
        if size != info.st_size:
            raise _safe_error("An image changed while the backup was being created.")
        return {"path": destination.relative_to(destination.parents[1]).as_posix(), "size_bytes": size, "sha256": digest}
    except ImageHistoryBackupError:
        raise
    except OSError:
        raise _safe_error("A referenced image is missing or could not be copied completely.") from None


def _write_manifest(directory: Path, manifest: dict[str, Any]) -> None:
    path = directory / MANIFEST_FILENAME
    try:
        payload = json.dumps(manifest, ensure_ascii=False, sort_keys=True, indent=2).encode("utf-8")
        if len(payload) > MAX_MANIFEST_BYTES:
            raise _safe_error("The image history is too large for a safe manifest.")
        with path.open("xb") as stream:
            stream.write(payload)
            stream.flush()
            os.fsync(stream.fileno())
    except ImageHistoryBackupError:
        raise
    except (OSError, TypeError, ValueError):
        raise _safe_error("The backup manifest could not be written safely.") from None


def _read_manifest(directory: Path) -> dict[str, Any]:
    path = directory / MANIFEST_FILENAME
    try:
        if path.is_symlink() or not path.is_file() or path.stat().st_size > MAX_MANIFEST_BYTES:
            raise _safe_error("The backup manifest is missing or invalid.")
        with path.open("r", encoding="utf-8") as stream:
            manifest = json.load(stream)
    except ImageHistoryBackupError:
        raise
    except (OSError, UnicodeError, json.JSONDecodeError, ValueError):
        raise _safe_error("The backup manifest is missing or invalid.") from None
    if (
        not isinstance(manifest, dict)
        or manifest.get("format") != BACKUP_FORMAT
        or manifest.get("format_version") != BACKUP_FORMAT_VERSION
    ):
        raise _safe_error("The backup manifest format is invalid or unsupported.")
    return manifest


def verify_backup(backup_directory: str | Path) -> BackupSummary:
    """Verify manifest, exact file inventory, hashes, SQLite integrity, and row links."""
    try:
        unresolved_root = Path(backup_directory).expanduser()
        if unresolved_root.is_symlink():
            raise _safe_error("The backup directory is missing or invalid.")
        root = unresolved_root.resolve(strict=True)
        if not root.is_dir():
            raise _safe_error("The backup directory is missing or invalid.")
        manifest = _read_manifest(root)
        database_info = manifest.get("database")
        files = manifest.get("files")
        if (
            not isinstance(database_info, dict)
            or database_info.get("file") != DATABASE_FILENAME
            or not isinstance(files, list)
            or not isinstance(database_info.get("size_bytes"), int)
            or not isinstance(database_info.get("sha256"), str)
            or not SHA256_PATTERN.fullmatch(database_info["sha256"])
            or not isinstance(database_info.get("record_count"), int)
            or not isinstance(database_info.get("schema"), dict)
        ):
            raise _safe_error("The backup manifest is invalid.")

        database_path = root / DATABASE_FILENAME
        if database_path.is_symlink() or not database_path.is_file():
            raise _safe_error("The backup database is missing or invalid.")
        actual_database_size, actual_database_hash = _digest_file(database_path)
        if (
            actual_database_size != database_info["size_bytes"]
            or actual_database_hash != database_info["sha256"]
        ):
            raise _safe_error("The backup database checksum does not match its manifest.")

        expected_paths: set[str] = set()
        for item in files:
            if not isinstance(item, dict):
                raise _safe_error("The backup file inventory is invalid.")
            relative_text = item.get("path")
            size = item.get("size_bytes")
            digest = item.get("sha256")
            if (
                not isinstance(relative_text, str)
                or not isinstance(size, int)
                or size < 0
                or not isinstance(digest, str)
                or not SHA256_PATTERN.fullmatch(digest)
            ):
                raise _safe_error("The backup file inventory is invalid.")
            relative = PurePosixPath(relative_text)
            try:
                image_id = str(UUID(relative.stem))
            except (ValueError, AttributeError):
                raise _safe_error("The backup file inventory contains an unsafe path.") from None
            if (
                relative.is_absolute()
                or len(relative.parts) != 2
                or relative.parts[0] != IMAGES_DIRECTORY
                or relative.suffix.lower() != ".png"
                or relative_text != f"{IMAGES_DIRECTORY}/{image_id}.png"
                or relative_text in expected_paths
            ):
                raise _safe_error("The backup file inventory contains an unsafe or duplicate path.")
            expected_paths.add(relative_text)

        image_directory = root / IMAGES_DIRECTORY
        if image_directory.is_symlink() or not image_directory.is_dir():
            raise _safe_error("The backup image directory is missing or invalid.")
        root_names = {entry.name for entry in root.iterdir()}
        if root_names != {MANIFEST_FILENAME, DATABASE_FILENAME, IMAGES_DIRECTORY}:
            raise _safe_error("The backup contains unexpected or missing files.")
        actual_paths: set[str] = set()
        for entry in image_directory.iterdir():
            relative_text = f"{IMAGES_DIRECTORY}/{entry.name}"
            if entry.is_symlink() or not entry.is_file() or relative_text not in expected_paths:
                raise _safe_error("The backup contains unexpected or unsafe image files.")
            actual_paths.add(relative_text)
        if actual_paths != expected_paths:
            raise _safe_error("The backup contains missing or unexpected image files.")

        for item in files:
            path = root / PurePosixPath(item["path"])
            size, digest = _digest_file(path)
            if size != item["size_bytes"] or digest != item["sha256"]:
                raise _safe_error("An image checksum does not match the backup manifest.")

        actual_database_info, database_paths = _database_inventory(database_path)
        expected_schema = database_info["schema"]
        schema_keys = ("sqlite_user_version", "image_history_columns", "sqlite_schema_sha256")
        if any(actual_database_info[key] != expected_schema.get(key) for key in schema_keys):
            raise _safe_error("The backup database schema does not match its manifest.")
        if (
            actual_database_info["record_count"] != database_info["record_count"]
            or set(database_paths) != expected_paths
            or database_info["record_count"] != len(expected_paths)
        ):
            raise _safe_error("The backup database and image inventory do not match.")
        return BackupSummary(record_count=database_info["record_count"], image_count=len(expected_paths))
    except ImageHistoryBackupError:
        raise
    except (OSError, sqlite3.Error, TypeError, ValueError, OverflowError):
        raise _safe_error("The backup is incomplete, corrupted, or unsafe to use.") from None


def _publish_without_overwrite(staging: Path, destination: Path) -> None:
    """Atomically reserve a new directory, then publish manifest last."""
    try:
        destination.mkdir(mode=0o700)
    except FileExistsError:
        raise _safe_error("The destination already exists; it was not overwritten.") from None
    except OSError:
        raise _safe_error("The destination could not be reserved safely.") from None

    try:
        for name in (DATABASE_FILENAME, IMAGES_DIRECTORY, MANIFEST_FILENAME):
            os.rename(staging / name, destination / name)
    except OSError:
        # Keep the reserved destination for explicit inspection. It will not
        # verify until every item, including the final manifest, is present.
        raise _safe_error(
            "The destination was reserved but finalization was incomplete; verify it before use."
        ) from None


def create_backup(storage_directory: str | Path, destination_directory: str | Path) -> BackupSummary:
    """Create an online SQLite snapshot and copy every referenced image file."""
    try:
        source = Path(storage_directory).expanduser().resolve(strict=True)
        if not source.is_dir():
            raise _safe_error("The image history source directory is unavailable.")
        database_path = source / DATABASE_FILENAME
        images_path = source / IMAGES_DIRECTORY
        if database_path.is_symlink() or not database_path.is_file() or images_path.is_symlink() or not images_path.is_dir():
            raise _safe_error("The image history source is incomplete or unsafe.")
        destination = _absolute_destination(destination_directory)
        _require_absent_destination(destination, "The backup destination already exists; it was not overwritten.")
        _assert_disjoint(source, destination)
        staging = Path(tempfile.mkdtemp(prefix=f".{destination.name}.backup-", dir=destination.parent))
        try:
            os.chmod(staging, 0o700)
            staged_database = staging / DATABASE_FILENAME
            source_connection = _readonly_connection(database_path)
            target_connection = None
            try:
                target_connection = sqlite3.connect(staged_database, timeout=30)
                source_connection.backup(target_connection, pages=256, sleep=0.05)
                # The snapshot may inherit WAL mode from the source database.
                # Normalize the standalone backup to DELETE mode so verifying
                # or restoring it does not need adjacent -wal/-shm files.
                target_connection.execute("PRAGMA journal_mode = DELETE")
                target_connection.commit()
            except (sqlite3.Error, OSError):
                raise _safe_error("A consistent SQLite snapshot could not be created.") from None
            finally:
                source_connection.close()
                if target_connection is not None:
                    target_connection.close()

            database_info, image_paths = _database_inventory(staged_database)
            inventory: list[dict[str, Any]] = []
            for relative in image_paths:
                relative_path = PurePosixPath(relative)
                image_id = str(UUID(relative_path.stem))
                source_image = images_path / f"{image_id}.png"
                staged_image = staging / relative_path
                entry = _copy_verified_source_image(source_image, staged_image)
                inventory.append(entry)

            database_size, database_hash = _digest_file(staged_database)
            manifest = {
                "format": BACKUP_FORMAT,
                "format_version": BACKUP_FORMAT_VERSION,
                "created_at": datetime.now(timezone.utc).isoformat(),
                "database": {
                    "file": DATABASE_FILENAME,
                    "size_bytes": database_size,
                    "sha256": database_hash,
                    "record_count": database_info["record_count"],
                    "schema": {
                        "sqlite_user_version": database_info["sqlite_user_version"],
                        "image_history_columns": database_info["image_history_columns"],
                        "sqlite_schema_sha256": database_info["sqlite_schema_sha256"],
                    },
                },
                "files": inventory,
            }
            _write_manifest(staging, manifest)
            summary = verify_backup(staging)
            _publish_without_overwrite(staging, destination)
            final_summary = verify_backup(destination)
            if final_summary != summary:
                raise _safe_error("The completed backup did not pass final verification.")
            return final_summary
        finally:
            shutil.rmtree(staging, ignore_errors=True)
    except ImageHistoryBackupError:
        raise
    except (OSError, sqlite3.Error, ValueError, RuntimeError):
        raise _safe_error("The backup could not be completed safely.") from None


def restore_backup(backup_directory: str | Path, destination_directory: str | Path) -> BackupSummary:
    """Restore a verified backup only into a new, previously absent directory."""
    try:
        unresolved_backup = Path(backup_directory).expanduser()
        if unresolved_backup.is_symlink():
            raise _safe_error("The backup directory is missing or invalid.")
        backup = unresolved_backup.resolve(strict=True)
        destination = _absolute_destination(destination_directory)
        _require_absent_destination(destination, "The restore destination already exists; it was not overwritten.")
        _assert_disjoint(backup, destination)
        summary = verify_backup(backup)
        staging = Path(tempfile.mkdtemp(prefix=f".{destination.name}.restore-", dir=destination.parent))
    except ImageHistoryBackupError:
        raise
    except (OSError, RuntimeError, ValueError):
        raise _safe_error("The backup could not be opened safely for restore.") from None
    try:
        os.chmod(staging, 0o700)
        shutil.copyfile(backup / DATABASE_FILENAME, staging / DATABASE_FILENAME)
        (staging / IMAGES_DIRECTORY).mkdir(mode=0o700)
        manifest = _read_manifest(backup)
        for item in manifest["files"]:
            source = backup / PurePosixPath(item["path"])
            target = staging / PurePosixPath(item["path"])
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(source, target)
            os.chmod(target, 0o600)
        shutil.copyfile(backup / MANIFEST_FILENAME, staging / MANIFEST_FILENAME)
        os.chmod(staging / DATABASE_FILENAME, 0o600)
        os.chmod(staging / MANIFEST_FILENAME, 0o600)
        staged_summary = verify_backup(staging)
        if staged_summary != summary:
            raise _safe_error("The staged restore did not pass integrity verification.")
        _publish_without_overwrite(staging, destination)
        restored_summary = verify_backup(destination)
        if restored_summary != summary:
            raise _safe_error("The restored destination did not pass integrity verification.")
        return restored_summary
    except ImageHistoryBackupError:
        raise
    except (OSError, sqlite3.Error, ValueError, RuntimeError):
        raise _safe_error("The backup could not be restored safely.") from None
    finally:
        shutil.rmtree(staging, ignore_errors=True)


def _parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="Back up and verify NEXUS image history without exposing stored prompts.")
    commands = parser.add_subparsers(dest="command", required=True)
    backup = commands.add_parser("backup", help="create a consistent backup")
    backup.add_argument("--source", required=True, help="image storage directory")
    backup.add_argument("--destination", required=True, help="new backup directory; must not exist")
    verify = commands.add_parser("verify", help="verify a backup without changing it")
    verify.add_argument("--backup", required=True, help="backup directory")
    restore = commands.add_parser("restore", help="restore to a new directory without overwriting")
    restore.add_argument("--backup", required=True, help="backup directory")
    restore.add_argument("--destination", required=True, help="new storage directory; must not exist")
    return parser


def main(argv: list[str] | None = None) -> int:
    args = _parser().parse_args(argv)
    try:
        if args.command == "backup":
            summary = create_backup(args.source, args.destination)
            print(f"Backup created and verified: {summary.record_count} records, {summary.image_count} image files.")
        elif args.command == "verify":
            summary = verify_backup(args.backup)
            print(f"Backup verified: {summary.record_count} records, {summary.image_count} image files.")
        else:
            summary = restore_backup(args.backup, args.destination)
            print(f"Restore completed and verified: {summary.record_count} records, {summary.image_count} image files.")
        return 0
    except ImageHistoryBackupError as error:
        print(f"Image history backup operation failed: {error}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
