"""Phase 7 personalization: preferences, next-task, memory suggestion/ranking."""

from datetime import datetime, timedelta, timezone
from uuid import UUID

import pytest
from pydantic import ValidationError

from app.schemas.chat import ChatPreferences, ChatRequest
from app.services.personalization import (
    build_next_task_response,
    durable_preference_content,
    is_next_task_request,
    preference_instruction,
    rank_next_tasks,
)
from app.services.task_store import UserWorkspaceStore

USER = UUID("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")
NOW = datetime(2026, 12, 24, 8, 0, tzinfo=timezone.utc)


def _task(title, due, status="pending"):
    return {"title": title, "due_at": due, "status": status, "timezone": "Asia/Kolkata"}


def test_preference_instruction_and_validation():
    prefs = ChatPreferences(response_style="concise", language="hinglish",
                            focus_start_hour=7, focus_end_hour=10)
    instruction = preference_instruction(prefs)
    assert "concise" in instruction and "Hinglish" in instruction
    assert "07:00-10:00" in instruction
    assert preference_instruction(None) is None
    with pytest.raises(ValidationError):
        ChatPreferences(focus_start_hour=10, focus_end_hour=7)
    request = ChatRequest(message="hi", preferences={"language": "hinglish"})
    assert request.preferences.language == "hinglish"


def test_next_task_ranking_overdue_today_upcoming_unscheduled():
    tasks = [
        _task("Unscheduled", None),
        _task("Future", "2026-12-28T07:00:00Z"),
        _task("Today later", "2026-12-24T12:00:00Z"),
        _task("Overdue old", "2026-12-20T07:00:00Z"),
        _task("Overdue recent", "2026-12-23T07:00:00Z"),
        _task("Done overdue", "2026-12-19T07:00:00Z", status="completed"),
    ]
    ranked = rank_next_tasks(tasks, now=NOW)
    assert [item[2]["title"] for item in ranked] == [
        "Overdue old", "Overdue recent", "Today later", "Future", "Unscheduled",
    ]
    assert is_next_task_request("What should I do next?")
    assert is_next_task_request("ab kya karu?")
    assert not is_next_task_request("What is recursion?")
    reply = build_next_task_response(
        tasks, timezone_name="UTC", now=NOW,
        preferences=ChatPreferences(language="hinglish", focus_start_hour=7, focus_end_hour=10),
    )
    assert "Overdue old" in reply and "focus hours" in reply


def test_durable_preference_suggestion_is_conservative():
    assert durable_preference_content("I prefer morning study") == "I prefer morning study"
    assert durable_preference_content("I usually revise notes at night") is not None
    assert durable_preference_content("mujhe subah padhna pasand hai") is not None
    assert durable_preference_content("What do I prefer?") is None
    assert durable_preference_content("I prefer tea today") is None
    assert durable_preference_content("Add a task to study") is None
    assert durable_preference_content("Explain recursion") is None


def test_memory_ranking_relevance_recency_and_caps(tmp_path):
    store = UserWorkspaceStore(tmp_path / "workspace.sqlite3")
    old = store.create_memory(USER, "I prefer evening walks and music")
    store.create_memory(USER, "I prefer morning study sessions for DSA practice")
    store.create_memory(USER, "My favourite subject is mathematics")
    # Backdate the walks memory so recency cannot save it.
    with store._connect() as connection:
        connection.execute(
            "UPDATE nexus_personal_memory SET updated_at = ? WHERE memory_id = ?",
            ((NOW - timedelta(days=90)).isoformat().replace("+00:00", "Z"), old["id"]),
        )
    selected = store.relevant_memories_for_chat(USER, "morning study plan for DSA")
    assert selected and "morning study" in selected[0]
    assert len(selected) <= store.MAX_CHAT_MEMORY_ITEMS
    assert sum(map(len, selected)) <= store.MAX_CHAT_MEMORY_CHARACTERS
    # Stemming: "studies" should still match "study".
    assert store.relevant_memories_for_chat(USER, "when should my studies happen")


# --- Route-level: preferences reach the model, next-task + suggestion are
# deterministic and never save silently. ---
import asyncio
from dataclasses import replace
from unittest.mock import Mock

import httpx

from app.api.routes import chat as chat_route
from app.core.config import settings
from app.core.dependencies import get_current_user
from app.core.supabase_auth import VerifiedUser
from app.main import app
from app.services.guest_chat_quota import GuestChatQuotaStore


@pytest.fixture
def chat_env(monkeypatch, tmp_path):
    previous = app.dependency_overrides.get(get_current_user)
    app.dependency_overrides[get_current_user] = lambda: VerifiedUser(USER, False)
    store = UserWorkspaceStore(tmp_path / "workspace.sqlite3")
    monkeypatch.setattr(chat_route, "workspace_store", store)
    monkeypatch.setattr(
        chat_route, "guest_chat_quota_store", GuestChatQuotaStore(tmp_path / "quota.sqlite3")
    )
    monkeypatch.setattr(chat_route, "settings", replace(settings, gemini_api_key="test-key"))
    generate = Mock(return_value="Mock response")
    monkeypatch.setattr(chat_route, "generate_chat_reply", generate)
    yield store, generate
    if previous is None:
        app.dependency_overrides.pop(get_current_user, None)
    else:
        app.dependency_overrides[get_current_user] = previous


def _post(payload):
    async def send():
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://testserver"
        ) as client:
            return await client.post(f"{settings.api_prefix}/chat", json=payload)
    return asyncio.run(send())


def test_route_preferences_next_task_and_memory_suggestion(chat_env):
    store, generate = chat_env
    response = _post({
        "message": "Explain recursion",
        "preferences": {"response_style": "concise", "language": "hinglish",
                        "focus_start_hour": 7, "focus_end_hour": 10},
    })
    assert response.status_code == 200
    instruction = generate.call_args.kwargs["additional_system_instruction"]
    assert "concise" in instruction and "Hinglish" in instruction

    # Next-task is deterministic: no model call.
    generate.reset_mock()
    response = _post({"message": "What should I do next?", "timezone": "Asia/Kolkata"})
    assert response.status_code == 200
    assert "no open tasks" in response.json()["response"].lower()
    generate.assert_not_called()

    # Durable preference -> confirm-first proposal, nothing saved yet.
    response = _post({"message": "I prefer morning study"})
    assert response.status_code == 200
    body = response.json()
    assert body["action_proposal"]["kind"] == "memory_save"
    assert body["action_proposal"]["memory_content"] == "I prefer morning study"
    assert store.list_memories(USER) == []
    generate.assert_not_called()
