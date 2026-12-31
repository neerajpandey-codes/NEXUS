"""Weekly study report tests (Phase C2) with mocked AI provider."""

import asyncio
import json
import sqlite3
from dataclasses import replace
from datetime import datetime, timedelta, timezone
from uuid import UUID, uuid4

import httpx
import pytest

from app.api.routes import study as study_route
from app.api.routes import tasks as task_route
from app.core.config import settings
from app.core.dependencies import get_current_user
from app.core.supabase_auth import VerifiedUser
from app.main import app
from app.services.chat_providers.base import ChatProviderError
from app.services.study_store import StudySessionStore
from app.services.study_weekly import build_weekly_summary, resolve_zone, validate_tips
from app.services.task_store import UserWorkspaceStore

USER_A = UUID("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")
USER_B = UUID("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb")


def request(method, path, payload=None):
    async def send():
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://testserver",
        ) as client:
            return await client.request(method, f"{settings.api_prefix}{path}", json=payload)
    return asyncio.run(send())


@pytest.fixture
def weekly(monkeypatch, tmp_path):
    previous = app.dependency_overrides.get(get_current_user)
    identity = {"user": VerifiedUser(USER_A, False)}
    app.dependency_overrides[get_current_user] = lambda: identity["user"]
    database = tmp_path / "workspace.sqlite3"
    workspace = UserWorkspaceStore(database)
    sessions = StudySessionStore(database)
    monkeypatch.setattr(task_route, "workspace_store", workspace)
    monkeypatch.setattr(study_route, "workspace_store", workspace)
    monkeypatch.setattr(study_route, "study_store", sessions)
    calls = {"tips": 0, "fail_tips": False}

    def fake_generate(message, **kwargs):
        calls["tips"] += 1
        if calls["fail_tips"]:
            raise ChatProviderError("provider_unavailable", 503, "unavailable", http_status=503)
        reply = json.dumps({"tips": ["Fix Friction first.", "Revise daily.", "Short session today."]})
        validator = kwargs.get("response_validator")
        if validator is not None:
            validator(reply)
        return reply

    monkeypatch.setattr(study_route, "generate_chat_reply", fake_generate)
    monkeypatch.setattr(study_route, "settings", replace(
        settings, gemini_api_key="test-key", openrouter_api_key="",
    ))
    yield identity, workspace, sessions, calls, database
    if previous is None:
        app.dependency_overrides.pop(get_current_user, None)
    else:
        app.dependency_overrides[get_current_user] = previous


def seed_completed(database, user_id, *, days_ago, score, weak, strong, studied=900):
    """Insert a completed session directly (aggregation test fixture)."""
    now = datetime.now(timezone.utc) - timedelta(days=days_ago)
    stamp = now.isoformat().replace("+00:00", "Z")
    results = [
        {"question": "Q1", "subtopic": strong, "your_answer": "a", "correct": True,
         "feedback": "ok", "correct_answer": "a"},
        {"question": "Q2", "subtopic": weak, "your_answer": "b", "correct": False,
         "feedback": "no", "correct_answer": "c"},
    ]
    report = {
        "score": score, "total_questions": 5, "weak_topics": [weak], "revise": [weak],
        "summary": "s", "next_step": "n", "planned_minutes": 25, "studied_seconds": studied,
    }
    StudySessionStore(database).initialize()
    with sqlite3.connect(database) as connection:
        connection.execute(
            """INSERT INTO nexus_study_sessions
               (session_id, owner_user_id, topic, duration_minutes, status,
                results_json, report_json, score, studied_seconds,
                created_at, updated_at, completed_at)
               VALUES (?, ?, 'Physics', 25, 'completed', ?, ?, ?, ?, ?, ?, ?)""",
            (str(uuid4()), str(user_id), json.dumps(results), json.dumps(report),
             score, studied, stamp, stamp, stamp),
        )


def test_weekly_summary_no_data_is_honest(weekly):
    response = request("GET", "/study/weekly-summary?timezone=Asia/Calcutta")
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["has_data"] is False
    assert body["completed_sessions"] == 0
    assert body["average_score"] is None
    assert len(body["trend"]) == 7
    assert body["tips"] and body["tips_source"] == "deterministic"


def test_weekly_summary_aggregates_and_isolates_owner(weekly):
    _identity, workspace, _sessions, _calls, database = weekly
    seed_completed(database, USER_A, days_ago=0, score=3, weak="Friction", strong="Inertia")
    seed_completed(database, USER_A, days_ago=1, score=5, weak="Friction", strong="Inertia")
    seed_completed(database, USER_A, days_ago=10, score=5, weak="OldTopic", strong="Inertia")
    seed_completed(database, USER_B, days_ago=0, score=1, weak="OtherUserTopic", strong="X")
    workspace.create_task(USER_A, {
        "title": "Revise Physics",
        "description": "Revision from your study session report (3/5). Focus on: Friction.",
        "due_at": datetime.now(timezone.utc) - timedelta(days=1),
        "timezone": "Asia/Calcutta",
    })
    response = request("GET", "/study/weekly-summary?timezone=Asia/Calcutta")
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["completed_sessions"] == 2
    assert body["average_score"] == 4.0
    assert body["total_studied_seconds"] == 1800
    assert body["weak_topics"] == [{"topic": "Friction", "count": 2}]
    assert body["strong_topics"] == [{"topic": "Inertia", "count": 2}]
    assert body["streak_days"] >= 1
    assert body["revision_overdue_count"] == 1
    assert "OtherUserTopic" not in response.text and "OldTopic" not in response.text


def test_ai_tips_success_and_failure_fallback(weekly):
    _identity, _workspace, _sessions, calls, database = weekly
    seed_completed(database, USER_A, days_ago=0, score=3, weak="Friction", strong="Inertia")
    response = request("GET", "/study/weekly-summary?include_ai_tips=true")
    assert response.status_code == 200, response.text
    assert response.json()["tips_source"] == "ai"
    assert response.json()["tips"][0] == "Fix Friction first."

    calls["fail_tips"] = True
    response = request("GET", "/study/weekly-summary?include_ai_tips=true")
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["tips_source"] == "deterministic"
    assert body["tips"]  # never empty when AI fails


def test_guest_never_spends_ai_on_dashboard(weekly):
    identity, _workspace, _sessions, calls, database = weekly
    seed_completed(database, USER_A, days_ago=0, score=3, weak="Friction", strong="Inertia")
    identity["user"] = VerifiedUser(USER_A, True)
    response = request("GET", "/study/weekly-summary?include_ai_tips=true")
    assert response.status_code == 200, response.text
    assert response.json()["tips_source"] == "deterministic"
    assert calls["tips"] == 0


def test_delete_unfinished_only_and_owner_scoped(weekly):
    identity, _workspace, sessions, _calls, database = weekly
    session = sessions.create_session(USER_A, topic="Chemistry basics", task_id=None, duration_minutes=15)
    # Other owner cannot delete (404, nothing removed).
    identity["user"] = VerifiedUser(USER_B, False)
    assert request("DELETE", f"/study/sessions/{session['id']}").status_code == 404
    identity["user"] = VerifiedUser(USER_A, False)
    assert request("DELETE", f"/study/sessions/{session['id']}").status_code == 204
    assert sessions.get_session(USER_A, session["id"]) is None
    # Completed history cannot be deleted here.
    seed_completed(database, USER_A, days_ago=0, score=4, weak="Friction", strong="Inertia")
    completed = sessions.list_sessions(USER_A)[0]
    assert request("DELETE", f"/study/sessions/{completed['id']}").status_code == 409


def test_validate_tips_bounds():
    assert validate_tips('{"tips": ["One.", "Two."]}') == ["One.", "Two."]
    with pytest.raises(ValueError):
        validate_tips('{"tips": []}')
    with pytest.raises(ValueError):
        validate_tips("no json here")


def test_build_weekly_summary_pure_no_data():
    summary = build_weekly_summary([], [], zone=resolve_zone("Asia/Calcutta"))
    assert summary["has_data"] is False
    assert summary["tips"]
