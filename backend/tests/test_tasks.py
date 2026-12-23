"""Authenticated task and explicitly saved personal-memory API tests."""

import asyncio
import sqlite3
from dataclasses import replace
from uuid import UUID

import httpx
import pytest

from app.api.routes import tasks as task_route
from app.core.config import settings
from app.core.dependencies import get_current_user
from app.core.supabase_auth import VerifiedUser
from app.main import app
from app.services.task_store import UserWorkspaceStore

USER_A = UUID("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")
USER_B = UUID("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb")


def request(method: str, path: str, payload: dict | None = None, headers: dict | None = None) -> httpx.Response:
    async def send():
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://testserver"
        ) as client:
            return await client.request(method, f"{settings.api_prefix}{path}", json=payload, headers=headers)
    return asyncio.run(send())


@pytest.fixture
def workspace(monkeypatch, tmp_path):
    previous = app.dependency_overrides.get(get_current_user)
    identity = {"user": VerifiedUser(USER_A, True)}
    app.dependency_overrides[get_current_user] = lambda: identity["user"]
    store = UserWorkspaceStore(tmp_path / "workspace.sqlite3")
    monkeypatch.setattr(task_route, "workspace_store", store)
    yield identity, store
    if previous is None:
        app.dependency_overrides.pop(get_current_user, None)
    else:
        app.dependency_overrides[get_current_user] = previous


def test_task_crud_persists_due_instant_timezone_and_completion(workspace):
    identity, store = workspace
    created = request("POST", "/tasks", {
        "title": "Prepare demo", "description": "Review the slides",
        "due_at": "2030-04-05T09:30:00+05:30", "timezone": "Asia/Kolkata",
    })
    assert created.status_code == 201
    task = created.json()
    assert task["due_at"] == "2030-04-05T04:00:00Z"
    assert task["timezone"] == "Asia/Kolkata"
    assert task["status"] == "pending"

    task_id = task["id"]
    updated = request("PATCH", f"/tasks/{task_id}", {"title": "Prepare final demo"})
    assert updated.status_code == 200
    assert updated.json()["title"] == "Prepare final demo"
    completed = request("POST", f"/tasks/{task_id}/complete")
    assert completed.status_code == 200
    assert completed.json()["status"] == "completed"
    assert completed.json()["completed_at"]
    reopened = request("PATCH", f"/tasks/{task_id}", {"status": "pending", "due_at": None})
    assert reopened.status_code == 200
    assert reopened.json()["completed_at"] is None
    assert reopened.json()["due_at"] is None
    assert request("GET", "/tasks?include_completed=false").json()["tasks"][0]["id"] == task_id
    assert request("DELETE", f"/tasks/{task_id}").status_code == 204
    assert request("GET", "/tasks").json()["tasks"] == []
    assert store.list_tasks(identity["user"].user_id) == []


def test_task_and_memory_ownership_isolated_between_guest_and_permanent_users(workspace):
    identity, _ = workspace
    task = request("POST", "/tasks", {"title": "Private task"}).json()
    memory = request("POST", "/personal-memory", {"content": "Prefers concise notes"}).json()
    identity["user"] = VerifiedUser(USER_B, False)
    assert request("GET", "/tasks").json()["tasks"] == []
    assert request("PATCH", f"/tasks/{task['id']}", {"title": "Changed"}).status_code == 404
    assert request("DELETE", f"/tasks/{task['id']}").status_code == 404
    assert request("GET", "/personal-memory").json()["memories"] == []
    assert request("PUT", f"/personal-memory/{memory['id']}", {"content": "Changed"}).status_code == 404
    assert request("DELETE", f"/personal-memory/{memory['id']}").status_code == 404
    identity["user"] = VerifiedUser(USER_A, True)
    assert request("GET", "/tasks").json()["tasks"][0]["title"] == "Private task"
    assert request("GET", "/personal-memory").json()["memories"][0]["content"] == "Prefers concise notes"


def test_memory_crud_is_explicitly_user_owned(workspace):
    _, store = workspace
    created = request("POST", "/personal-memory", {"content": "Working on NEXUS"})
    assert created.status_code == 201
    memory_id = created.json()["id"]
    updated = request("PUT", f"/personal-memory/{memory_id}", {"content": "Building NEXUS"})
    assert updated.status_code == 200
    assert updated.json()["content"] == "Building NEXUS"
    assert store.list_memories(USER_A)[0]["content"] == "Building NEXUS"
    assert request("DELETE", f"/personal-memory/{memory_id}").status_code == 204
    assert store.list_memories(USER_A) == []


@pytest.mark.parametrize("payload", [
    {"title": "   "},
    {"title": "Valid", "owner_user_id": str(USER_B)},
    {"title": "Valid", "due_at": "2030-04-05T09:30:00"},
    {"title": "Valid", "timezone": "../private"},
    {"description": None},
])
def test_task_validation_rejects_blank_naive_and_client_owned_fields(workspace, payload):
    response = request("POST", "/tasks", payload)
    assert response.status_code == 422
    assert workspace[1].list_tasks(USER_A) == []


def test_memory_validation_rejects_blank_and_client_owner(workspace):
    assert request("POST", "/personal-memory", {"content": "  "}).status_code == 422
    assert request("POST", "/personal-memory", {
        "content": "Private", "owner_user_id": str(USER_B),
    }).status_code == 422
    assert workspace[1].list_memories(USER_A) == []


def test_workspace_migration_is_additive_and_repeatable(tmp_path):
    database = tmp_path / "existing-image-history.sqlite3"
    with sqlite3.connect(database) as connection:
        connection.execute("CREATE TABLE image_history (image_id TEXT PRIMARY KEY, prompt TEXT NOT NULL)")
        connection.execute("INSERT INTO image_history VALUES ('legacy-1', 'keep this record')")
    store = UserWorkspaceStore(database)
    store.initialize()
    UserWorkspaceStore(database).initialize()
    with sqlite3.connect(database) as connection:
        assert connection.execute("SELECT * FROM image_history").fetchall() == [("legacy-1", "keep this record")]
        tables = {row[0] for row in connection.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        assert {"image_history", "nexus_tasks", "nexus_personal_memory"} <= tables
        assert "confirmation_key" in {
            row[1] for row in connection.execute("PRAGMA table_info(nexus_tasks)")
        }


def test_tasks_and_memory_require_authentication(workspace):
    previous = app.dependency_overrides.pop(get_current_user)
    try:
        assert request("GET", "/tasks").status_code == 401
        assert request("GET", "/personal-memory").status_code == 401
        assert request("POST", "/tasks", {"title": "Unauthorized"}).status_code == 401
        assert request("PATCH", f"/tasks/{UUID(int=1)}", {"title": "Unauthorized"}).status_code == 401
    finally:
        app.dependency_overrides[get_current_user] = previous


def test_confirmed_task_idempotency_returns_one_task_and_rejects_changed_payload(workspace):
    _identity, store = workspace
    key = "11111111-1111-4111-8111-111111111111"
    payload = {"title": "Practise DSA", "description": "", "due_at": None, "timezone": "UTC"}
    headers = {"Idempotency-Key": key}
    first = request("POST", "/tasks", payload, headers)
    second = request("POST", "/tasks", payload, headers)
    assert first.status_code == second.status_code == 201
    assert first.json()["id"] == second.json()["id"]
    assert len(store.list_tasks(USER_A)) == 1

    changed = request("POST", "/tasks", {**payload, "title": "Different task"}, headers)
    assert changed.status_code == 409
    assert len(store.list_tasks(USER_A)) == 1


def test_task_idempotency_keys_are_isolated_by_verified_owner(workspace):
    identity, store = workspace
    key = "22222222-2222-4222-8222-222222222222"
    headers = {"Idempotency-Key": key}
    a = request("POST", "/tasks", {"title": "User A task"}, headers)
    identity["user"] = VerifiedUser(USER_B, False)
    b = request("POST", "/tasks", {"title": "User B task"}, headers)
    assert a.status_code == b.status_code == 201
    assert a.json()["id"] != b.json()["id"]
    assert store.list_tasks(USER_A)[0]["title"] == "User A task"
    assert store.list_tasks(USER_B)[0]["title"] == "User B task"


def test_task_delete_idempotency_replay_conflict_and_ownership(workspace):
    identity, store = workspace
    first = request("POST", "/tasks", {"title": "Delete me"}).json()
    second = request("POST", "/tasks", {"title": "Keep me"}).json()
    key = "22222222-2222-4222-8222-222222222222"
    headers = {"X-Task-Updated-At": first["updated_at"], "Idempotency-Key": key}
    assert request("DELETE", f"/tasks/{first['id']}", None, headers).status_code == 204
    # Exact replay succeeds without error even though the task is gone.
    assert request("DELETE", f"/tasks/{first['id']}", None, headers).status_code == 204
    # Same key for a different task is a conflict and deletes nothing.
    conflict = request("DELETE", f"/tasks/{second['id']}", None, headers)
    assert conflict.status_code == 409
    assert store.get_task(identity["user"].user_id, second["id"]) is not None
    # Another user cannot delete it, with or without headers.
    identity["user"] = VerifiedUser(USER_B, False)
    assert request("DELETE", f"/tasks/{second['id']}").status_code == 404
    assert store.get_task(USER_A, second["id"]) is not None
    # Plain delete without headers still works for the owner (My Tasks page).
    identity["user"] = VerifiedUser(USER_A, True)
    assert request("DELETE", f"/tasks/{second['id']}").status_code == 204
    assert request("DELETE", f"/tasks/{second['id']}").status_code == 404
