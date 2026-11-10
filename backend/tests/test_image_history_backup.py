"""Temporary-directory tests for safe image history backup and restore."""

import hashlib
import json
import sqlite3
from pathlib import Path
from uuid import uuid4

import pytest

from app.services.image_history import ImageHistoryStore
from app.services.image_history_backup import (
    ImageHistoryBackupError,
    create_backup,
    restore_backup,
    verify_backup,
)


USER_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
USER_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"


def _store_with_records(root: Path) -> tuple[ImageHistoryStore, dict[str, bytes]]:
    store = ImageHistoryStore(root)
    store.initialize()
    original_pngs: dict[str, bytes] = {}
    source_id = None
    for owner, prompt, mode in (
        (USER_A, "A user's private prompt", "original"),
        (USER_B, "Another user's private prompt", "original"),
        (USER_A, "Variation of the first image", "prompt_variation"),
    ):
        image_id = str(uuid4())
        if mode == "prompt_variation":
            source_id = original_pngs["source_id"]  # test-only marker assigned below
        png = b"\x89PNG\r\n\x1a\n" + image_id.encode("ascii")
        if mode == "original" and owner == USER_A:
            source_id = None
        stored = store.save(
            png_bytes=png,
            prompt=prompt,
            width=1024,
            height=1024,
            owner_user_id=owner,
            idempotency_key=str(uuid4()),
            generation_mode=mode,
            source_image_id=source_id if mode == "prompt_variation" else None,
            variation_title="Soft twilight" if mode == "prompt_variation" else None,
            negative_prompt="blur" if owner == USER_A else None,
            provider_id="ovhcloud",
            model_id="stable-diffusion-xl-base-v10",
        )
        original_pngs[stored.image_id] = png
        if mode == "original" and owner == USER_A:
            original_pngs["source_id"] = stored.image_id
    original_pngs.pop("source_id")
    return store, original_pngs


def _inventory_paths(backup: Path) -> set[str]:
    manifest = json.loads((backup / "manifest.json").read_text(encoding="utf-8"))
    return {entry["path"] for entry in manifest["files"]}


def test_backup_verify_and_restore_preserve_all_users_metadata_and_relationships(tmp_path: Path) -> None:
    source, pngs = _store_with_records(tmp_path / "live-storage")
    backup = tmp_path / "backup"
    restored = tmp_path / "restored-storage"

    summary = create_backup(source.storage_dir, backup)

    assert summary.record_count == 3
    assert summary.image_count == 3
    assert verify_backup(backup) == summary
    assert _inventory_paths(backup) == {f"images/{image_id}.png" for image_id in pngs}

    restore_backup(backup, restored)
    columns = (
        "image_id, owner_user_id, prompt, created_at, width, height, storage_key, status, "
        "idempotency_key, generation_mode, source_image_id, variation_title, negative_prompt, "
        "provider_id, model_id"
    )
    with sqlite3.connect(source.database_path) as original_db, sqlite3.connect(
        restored / "image_history.sqlite3"
    ) as restored_db:
        original_rows = original_db.execute(
            f"SELECT {columns} FROM image_history ORDER BY image_id"
        ).fetchall()
        restored_rows = restored_db.execute(
            f"SELECT {columns} FROM image_history ORDER BY image_id"
        ).fetchall()
    assert restored_rows == original_rows

    restored_store = ImageHistoryStore(restored)
    records_a, total_a = restored_store.list(owner_user_id=USER_A)
    records_b, total_b = restored_store.list(owner_user_id=USER_B)
    assert (total_a, total_b) == (2, 1)
    by_prompt = {record.prompt: record for record in records_a + records_b}
    assert by_prompt["A user's private prompt"].owner_user_id == USER_A
    assert by_prompt["Another user's private prompt"].owner_user_id == USER_B
    variation = by_prompt["Variation of the first image"]
    assert variation.owner_user_id == USER_A
    assert variation.source_image_id == by_prompt["A user's private prompt"].image_id
    assert variation.provider_id == "ovhcloud"
    assert variation.model_id == "stable-diffusion-xl-base-v10"
    assert variation.negative_prompt == "blur"
    assert all((restored / "images" / f"{image_id}.png").read_bytes() == data for image_id, data in pngs.items())


def test_backup_uses_online_sqlite_backup_for_uncheckpointed_wal(tmp_path: Path) -> None:
    store = ImageHistoryStore(tmp_path / "live-storage")
    store.initialize()
    held_connection = store._connect()
    try:
        held_connection.execute("PRAGMA wal_autocheckpoint = 0")
        stored = store.save(
            png_bytes=b"png-data",
            prompt="Committed while a connection remains open",
            width=1024,
            height=1024,
            owner_user_id=USER_A,
            provider_id="ovhcloud",
            model_id="stable-diffusion-xl-base-v10",
        )
        wal_path = Path(f"{store.database_path}-wal")
        assert wal_path.exists() and wal_path.stat().st_size > 0

        backup = tmp_path / "wal-backup"
        create_backup(store.storage_dir, backup)

        with sqlite3.connect(backup / "image_history.sqlite3") as copied:
            row = copied.execute(
                "SELECT owner_user_id, prompt FROM image_history WHERE image_id = ?",
                (stored.image_id,),
            ).fetchone()
        assert row == (USER_A, "Committed while a connection remains open")
    finally:
        held_connection.close()


def test_backup_fails_safely_when_a_referenced_image_is_missing(tmp_path: Path) -> None:
    store, _ = _store_with_records(tmp_path / "live-storage")
    records, _ = store.list(owner_user_id=USER_A)
    store._image_path(records[0].image_id).unlink()

    destination = tmp_path / "incomplete-backup"
    with pytest.raises(ImageHistoryBackupError):
        create_backup(store.storage_dir, destination)
    assert not destination.exists()


@pytest.mark.parametrize("corruption", ["missing-image", "changed-image", "unexpected-file", "changed-database", "invalid-manifest"])
def test_verify_rejects_incomplete_or_corrupted_backup(tmp_path: Path, corruption: str) -> None:
    store, _ = _store_with_records(tmp_path / "live-storage")
    backup = tmp_path / "backup"
    create_backup(store.storage_dir, backup)
    manifest = json.loads((backup / "manifest.json").read_text(encoding="utf-8"))
    first_image = backup / manifest["files"][0]["path"]

    if corruption == "missing-image":
        first_image.unlink()
    elif corruption == "changed-image":
        first_image.write_bytes(first_image.read_bytes() + b"changed")
    elif corruption == "unexpected-file":
        (backup / "images" / f"{uuid4()}.png").write_bytes(b"extra")
    elif corruption == "changed-database":
        with (backup / "image_history.sqlite3").open("ab") as stream:
            stream.write(b"corruption")
    else:
        (backup / "manifest.json").write_text("{not-json", encoding="utf-8")

    with pytest.raises(ImageHistoryBackupError):
        verify_backup(backup)


def test_invalid_manifest_inventory_is_rejected(tmp_path: Path) -> None:
    store, _ = _store_with_records(tmp_path / "live-storage")
    backup = tmp_path / "backup"
    create_backup(store.storage_dir, backup)
    path = backup / "manifest.json"
    manifest = json.loads(path.read_text(encoding="utf-8"))
    manifest["files"][0]["path"] = "../../outside.png"
    path.write_text(json.dumps(manifest), encoding="utf-8")

    with pytest.raises(ImageHistoryBackupError):
        verify_backup(backup)


@pytest.mark.parametrize("existing_kind", ["empty-directory", "file"])
def test_backup_and_restore_refuse_existing_destinations_without_changes(
    tmp_path: Path, existing_kind: str
) -> None:
    store, _ = _store_with_records(tmp_path / "live-storage")
    backup = tmp_path / "backup"
    create_backup(store.storage_dir, backup)
    destination = tmp_path / "existing-target"
    destination.mkdir() if existing_kind == "empty-directory" else destination.write_text("keep me")
    before = destination.read_bytes() if destination.is_file() else list(destination.iterdir())

    with pytest.raises(ImageHistoryBackupError):
        create_backup(store.storage_dir, destination)
    with pytest.raises(ImageHistoryBackupError):
        restore_backup(backup, destination)

    after = destination.read_bytes() if destination.is_file() else list(destination.iterdir())
    assert after == before


def test_restore_leaves_verified_backup_unchanged(tmp_path: Path) -> None:
    store, _ = _store_with_records(tmp_path / "live-storage")
    backup = tmp_path / "backup"
    create_backup(store.storage_dir, backup)
    before = {
        path.relative_to(backup).as_posix(): hashlib.sha256(path.read_bytes()).hexdigest()
        for path in backup.rglob("*")
        if path.is_file()
    }

    restore_backup(backup, tmp_path / "restored")

    after = {
        path.relative_to(backup).as_posix(): hashlib.sha256(path.read_bytes()).hexdigest()
        for path in backup.rglob("*")
        if path.is_file()
    }
    assert after == before
