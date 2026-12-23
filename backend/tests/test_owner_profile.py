"""Owner profile authorization and persistence tests."""

import asyncio
from dataclasses import replace
from uuid import UUID

import httpx
import pytest

from app.api.routes import owner as owner_route
from app.core.config import settings
from app.core.dependencies import get_current_user
from app.core.supabase_auth import VerifiedUser
from app.main import app
from app.services.owner_profile import OwnerProfileStore

OWNER_ID = UUID("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")
OTHER_ID = UUID("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb")


def _request(method: str, path: str, json: dict | None = None) -> httpx.Response:
    async def send():
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://testserver"
        ) as client:
            return await client.request(method, f"{settings.api_prefix}{path}", json=json)
    return asyncio.run(send())


@pytest.fixture
def owner_api(monkeypatch: pytest.MonkeyPatch, tmp_path):
    monkeypatch.setattr(owner_route, "settings", replace(settings, nexus_owner_user_id=str(OWNER_ID)))
    store = OwnerProfileStore(tmp_path / "private-owner.sqlite3")
    monkeypatch.setattr(owner_route, "owner_profile_store", store)
    previous = app.dependency_overrides.get(get_current_user)
    user = VerifiedUser(user_id=OWNER_ID, is_anonymous=False)
    app.dependency_overrides[get_current_user] = lambda: user
    yield store, user
    if previous is None:
        app.dependency_overrides.pop(get_current_user, None)
    else:
        app.dependency_overrides[get_current_user] = previous


def test_configured_permanent_owner_recognized_and_profile_is_persisted(owner_api):
    store, _ = owner_api
    response = _request("GET", "/owner/profile")
    assert response.status_code == 200
    assert response.json()["name"] == "Neeraj Pandey"
    assert response.json()["role"] == "Creator & Owner"
    assert response.json()["project"] == "NEXUS AI Command Center"
    assert response.json()["education"] == "BTech CSE (AI/ML)"
    assert "owner_user_id" not in response.json()
    assert store.get_or_create(OWNER_ID).name == "Neeraj Pandey"
    assert store.database_path.exists()


def test_profile_table_addition_preserves_existing_database_rows(tmp_path):
    database = tmp_path / "existing-nexus.sqlite3"
    import sqlite3
    with sqlite3.connect(database) as connection:
        connection.execute("CREATE TABLE image_history (image_id TEXT PRIMARY KEY, prompt TEXT NOT NULL)")
        connection.execute("INSERT INTO image_history VALUES ('legacy-image', 'existing prompt')")

    OwnerProfileStore(database).initialize()

    with sqlite3.connect(database) as connection:
        assert connection.execute("SELECT image_id, prompt FROM image_history").fetchone() == (
            "legacy-image", "existing prompt",
        )
        assert connection.execute(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'nexus_owner_profiles'"
        ).fetchone() == ("nexus_owner_profiles",)


@pytest.mark.parametrize("is_anonymous,user_id", [(True, OWNER_ID), (False, OTHER_ID)])
def test_guest_and_other_accounts_cannot_access_owner_profile(owner_api, is_anonymous, user_id):
    app.dependency_overrides[get_current_user] = lambda: VerifiedUser(
        user_id=user_id, is_anonymous=is_anonymous
    )
    response = _request("GET", "/owner/profile")
    assert response.status_code == 404
    assert "Neeraj Pandey" not in response.text
    assert "owner_user_id" not in response.text


def test_owner_can_update_profile_and_changes_persist(owner_api):
    values = {
        "name": "Neeraj Pandey", "role": "Creator and Owner",
        "project": "NEXUS AI Command Center", "education": "BTech Computer Science (AI/ML)",
    }
    response = _request("PUT", "/owner/profile", values)
    assert response.status_code == 200
    assert response.json()["role"] == values["role"]
    assert OwnerProfileStore(owner_api[0].database_path).get_or_create(OWNER_ID).education == values["education"]


def test_profile_update_rejects_client_supplied_identity(owner_api):
    response = _request("PUT", "/owner/profile", {
        "name": "Neeraj Pandey", "role": "Creator & Owner",
        "project": "NEXUS AI Command Center", "education": "BTech CSE (AI/ML)",
        "owner_user_id": str(OTHER_ID),
    })
    assert response.status_code == 422
    assert owner_api[0].database_path.exists() is False


def test_invalid_owner_binding_fails_closed(owner_api, monkeypatch):
    monkeypatch.setattr(owner_route, "settings", replace(settings, nexus_owner_user_id="invalid-uuid"))
    response = _request("GET", "/owner/profile")
    assert response.status_code == 404
    assert owner_api[0].database_path.exists() is False


def test_owner_profile_requires_verified_authentication(owner_api):
    previous = app.dependency_overrides.pop(get_current_user)
    try:
        response = _request("GET", "/owner/profile")
    finally:
        app.dependency_overrides[get_current_user] = previous
    assert response.status_code == 401
