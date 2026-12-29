"""AI Study Session API tests (Phase B) with mocked AI provider responses."""

import asyncio
import json
import sqlite3
from dataclasses import replace
from uuid import UUID

import httpx
import pytest

from app.api.routes import study as study_route
from app.api.routes import tasks as task_route
from app.core.config import settings
from app.core.dependencies import get_current_user
from app.core.supabase_auth import VerifiedUser
from app.main import app
from app.services.chat_providers.base import ChatProviderError, ChatProviderTimeoutError
from app.services.study_store import StudySessionStore
from app.services.task_store import UserWorkspaceStore

USER_A = UUID("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")
USER_B = UUID("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb")

PACK = {
    "notes": [
        {"heading": "Core idea", "points": ["Point one", "Point two"]},
        {"heading": "Formulas", "points": ["F = ma", "Units matter"]},
        {"heading": "Common mistakes", "points": ["Sign errors", "Skipping units"]},
    ],
    "questions": [
        {"question": f"Question {index}?", "subtopic": f"Subtopic {index}",
         "expected_points": [f"Key point {index}"]}
        for index in range(1, 6)
    ],
}

# Compact grading shape (2026-12-29 timeout fix): verdicts only —
# weak topics / summary / next step are derived server-side.
GRADING = {
    "results": [
        {"verdict": "correct", "feedback": "Right, well explained.", "correct_answer": "Model 1"},
        {"verdict": "correct", "feedback": "Right.", "correct_answer": "Model 2"},
        {"verdict": "wrong", "feedback": "You missed the sign rule.", "correct_answer": "Model 3"},
        {"verdict": "correct", "feedback": "Right.", "correct_answer": "Model 4"},
        {"verdict": "partial", "feedback": "Units were missing.", "correct_answer": "Model 5"},
    ],
}


def request(method, path, payload=None, headers=None):
    async def send():
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://testserver",
        ) as client:
            return await client.request(
                method, f"{settings.api_prefix}{path}", json=payload, headers=headers,
            )
    return asyncio.run(send())


@pytest.fixture
def study(monkeypatch, tmp_path):
    previous = app.dependency_overrides.get(get_current_user)
    identity = {"user": VerifiedUser(USER_A, False)}
    app.dependency_overrides[get_current_user] = lambda: identity["user"]
    database = tmp_path / "workspace.sqlite3"
    workspace = UserWorkspaceStore(database)
    sessions = StudySessionStore(database)
    monkeypatch.setattr(task_route, "workspace_store", workspace)
    monkeypatch.setattr(study_route, "workspace_store", workspace)
    monkeypatch.setattr(study_route, "study_store", sessions)
    calls = {"pack": 0, "grade": 0, "fail_pack": False, "fail_grade": False}
    calls["grade_kwargs"] = {}

    def fake_generate(message, **kwargs):
        validator = kwargs.get("response_validator")
        if "Create the study pack" in message:
            calls["pack"] += 1
            if calls["fail_pack"]:
                raise ChatProviderError(
                    "provider_unavailable", 503, "unavailable", http_status=503,
                )
            reply = json.dumps(PACK)
        else:
            calls["grade"] += 1
            calls["grade_kwargs"] = kwargs
            if calls["fail_grade"] == "timeout":
                raise ChatProviderTimeoutError()
            if calls["fail_grade"]:
                raise ChatProviderError(
                    "provider_unavailable", 503, "unavailable", http_status=503,
                )
            reply = json.dumps(GRADING)
        if validator is not None:
            validator(reply)
        return reply

    monkeypatch.setattr(study_route, "generate_chat_reply", fake_generate)
    monkeypatch.setattr(study_route, "settings", replace(
        settings, gemini_api_key="test-key", gemini_model="gemini-test",
    ))
    yield identity, workspace, sessions, calls
    if previous is None:
        app.dependency_overrides.pop(get_current_user, None)
    else:
        app.dependency_overrides[get_current_user] = previous


def create_ready_session(topic="Physics chapter 5, Laws of Motion"):
    response = request("POST", "/study/sessions", {
        "topic": topic, "duration_minutes": 25,
    })
    assert response.status_code == 201, response.text
    return response.json()


def test_full_flow_pack_timer_quiz_report_and_confirmations(study):
    _identity, workspace, _sessions, calls = study
    session = create_ready_session()
    assert session["status"] == "ready"
    assert len(session["notes"]) == 3
    assert len(session["questions"]) == 5
    # Expected points are server-only until grading.
    assert "expected_points" not in json.dumps(session)
    session_id = session["id"]

    started = request("POST", f"/study/sessions/{session_id}/timer", {"action": "start"})
    assert started.status_code == 200
    assert started.json()["status"] == "studying"
    assert started.json()["remaining_seconds"] > 1400

    paused = request("POST", f"/study/sessions/{session_id}/timer", {"action": "pause"})
    assert paused.json()["status"] == "paused"
    resumed = request("POST", f"/study/sessions/{session_id}/timer", {"action": "resume"})
    assert resumed.json()["status"] == "studying"

    finished = request("POST", f"/study/sessions/{session_id}/timer", {"action": "finish"})
    assert finished.json()["status"] == "quiz"

    answers = [f"My answer {index}" for index in range(1, 6)]
    graded = request("POST", f"/study/sessions/{session_id}/answers", {"answers": answers})
    assert graded.status_code == 200, graded.text
    body = graded.json()
    assert body["status"] == "completed"
    assert body["score"] == 3
    assert body["report"]["score"] == 3
    assert body["report"]["total_questions"] == 5
    assert body["report"]["weak_topics"] == ["Subtopic 3", "Subtopic 5"]
    assert body["report"]["revise"] == ["Subtopic 3", "Subtopic 5"]
    assert body["results"][2]["correct"] is False
    assert "sign" in body["results"][2]["feedback"]
    assert calls["pack"] == 1 and calls["grade"] == 1
    # Timeout fix: grading gets a real budget and no hidden auto-retry.
    assert calls["grade_kwargs"]["timeout_seconds"] >= 75
    assert calls["grade_kwargs"]["auto_retry"] is False
    # Report fields derived server-side from compact verdicts.
    assert "Subtopic 3" in body["report"]["summary"]
    assert "Revise" in body["report"]["next_step"]
    assert body["results"][4]["feedback"].startswith("Partly right")

    # Nothing created silently before confirmation.
    assert workspace.list_tasks(USER_A) == []
    assert workspace.list_memories(USER_A) == []

    confirmed = request(
        "POST", f"/study/sessions/{session_id}/confirm-revision-task",
        {"timezone": "Asia/Kolkata"},
    )
    assert confirmed.status_code == 200
    assert confirmed.json()["revision_task_id"]
    tasks = workspace.list_tasks(USER_A)
    assert len(tasks) == 1
    assert tasks[0]["title"].startswith("Revise Physics chapter 5")
    assert "Subtopic 3" in tasks[0]["description"]
    assert tasks[0]["due_at"] is not None

    # Re-confirming is idempotent: still one task.
    again = request(
        "POST", f"/study/sessions/{session_id}/confirm-revision-task",
        {"timezone": "Asia/Kolkata"},
    )
    assert again.json()["revision_task_id"] == confirmed.json()["revision_task_id"]
    assert len(workspace.list_tasks(USER_A)) == 1

    memory = request(
        "POST", f"/study/sessions/{session_id}/confirm-memory",
        {"timezone": "Asia/Kolkata"},
    )
    assert memory.json()["memory_id"]
    memories = workspace.list_memories(USER_A)
    assert len(memories) == 1
    assert "3/5" in memories[0]["content"]
    assert "Subtopic 3" in memories[0]["content"]
    request("POST", f"/study/sessions/{session_id}/confirm-memory", {"timezone": "Asia/Kolkata"})
    assert len(workspace.list_memories(USER_A)) == 1

    history = request("GET", "/study/sessions").json()["sessions"]
    assert len(history) == 1
    assert history[0]["report"]["score"] == 3


def test_start_from_owned_task_uses_task_title(study):
    _identity, workspace, _sessions, _calls = study
    task = workspace.create_task(USER_A, {
        "title": "Revise recursion and sorting", "description": "",
        "due_at": None, "timezone": "Asia/Kolkata",
    })
    response = request("POST", "/study/sessions", {
        "topic": "", "task_id": task["id"], "duration_minutes": 15,
    })
    assert response.status_code == 201
    assert response.json()["topic"] == "Revise recursion and sorting"
    assert response.json()["task_id"] == task["id"]


def test_vague_or_empty_topic_asks_clarification_without_ai_call(study):
    _identity, _workspace, _sessions, calls = study
    for topic in ["study", "padhai", "kuch bhi", "  "]:
        response = request("POST", "/study/sessions", {"topic": topic, "duration_minutes": 25})
        assert response.status_code == 422
    assert calls["pack"] == 0
    assert request("GET", "/study/sessions").json()["sessions"] == []


def test_messy_topic_phrasing_is_accepted(study):
    session = create_ready_session("  bhai physics   chapter 5 padhna h kal exam h  ")
    assert session["topic"] == "bhai physics chapter 5 padhna h kal exam h"
    assert session["status"] == "ready"


def test_pack_provider_failure_keeps_session_and_retry_works(study):
    _identity, _workspace, _sessions, calls = study
    calls["fail_pack"] = True
    failed = request("POST", "/study/sessions", {
        "topic": "Chemistry mole concept", "duration_minutes": 25,
    })
    assert failed.status_code == 503
    sessions = request("GET", "/study/sessions").json()["sessions"]
    assert len(sessions) == 1
    assert sessions[0]["status"] == "pack_failed"

    calls["fail_pack"] = False
    retried = request("POST", f"/study/sessions/{sessions[0]['id']}/pack")
    assert retried.status_code == 200
    assert retried.json()["status"] == "ready"
    assert len(retried.json()["questions"]) == 5


def test_grading_failure_preserves_answers_and_retry_grades(study):
    _identity, _workspace, _sessions, calls = study
    session = create_ready_session()
    session_id = session["id"]
    request("POST", f"/study/sessions/{session_id}/timer", {"action": "finish"})
    calls["fail_grade"] = True
    answers = ["one", "two", "three", "four", "five"]
    failed = request("POST", f"/study/sessions/{session_id}/answers", {"answers": answers})
    assert failed.status_code == 503
    saved = request("GET", f"/study/sessions/{session_id}").json()
    assert saved["status"] == "grading_failed"
    assert saved["answers"] == answers

    calls["fail_grade"] = False
    retried = request("POST", f"/study/sessions/{session_id}/grade")
    assert retried.status_code == 200
    assert retried.json()["status"] == "completed"
    assert retried.json()["score"] == 3


def test_grading_timeout_is_friendly_and_retry_grades(study):
    _identity, _workspace, _sessions, calls = study
    session = create_ready_session()
    session_id = session["id"]
    request("POST", f"/study/sessions/{session_id}/timer", {"action": "finish"})
    calls["fail_grade"] = "timeout"
    answers = ["one", "two", "three", "four", "five"]
    failed = request("POST", f"/study/sessions/{session_id}/answers", {"answers": answers})
    assert failed.status_code == 504
    assert "Retry" in failed.text
    saved = request("GET", f"/study/sessions/{session_id}").json()
    assert saved["status"] == "grading_failed"
    assert saved["answers"] == answers

    calls["fail_grade"] = False
    retried = request("POST", f"/study/sessions/{session_id}/grade")
    assert retried.status_code == 200
    assert retried.json()["status"] == "completed"
    assert retried.json()["report"]["weak_topics"] == ["Subtopic 3", "Subtopic 5"]


def test_ownership_isolation_and_auth(study):
    identity, _workspace, _sessions, _calls = study
    session = create_ready_session()
    session_id = session["id"]
    identity["user"] = VerifiedUser(USER_B, False)
    assert request("GET", "/study/sessions").json()["sessions"] == []
    assert request("GET", f"/study/sessions/{session_id}").status_code == 404
    assert request(
        "POST", f"/study/sessions/{session_id}/timer", {"action": "start"},
    ).status_code == 404
    assert request(
        "POST", f"/study/sessions/{session_id}/answers",
        {"answers": ["a", "b", "c", "d", "e"]},
    ).status_code == 404
    assert request(
        "POST", f"/study/sessions/{session_id}/confirm-memory", {"timezone": "UTC"},
    ).status_code == 404

    previous = app.dependency_overrides.pop(get_current_user)
    try:
        assert request("GET", "/study/sessions").status_code == 401
        assert request("POST", "/study/sessions", {"topic": "Physics optics"}).status_code == 401
    finally:
        app.dependency_overrides[get_current_user] = previous


def test_create_idempotency_replay_and_conflict(study):
    _identity, _workspace, _sessions, calls = study
    key = "33333333-3333-4333-8333-333333333333"
    payload = {"topic": "Biology cell structure", "duration_minutes": 25}
    first = request("POST", "/study/sessions", payload, {"Idempotency-Key": key})
    second = request("POST", "/study/sessions", payload, {"Idempotency-Key": key})
    assert first.status_code == second.status_code == 201
    assert first.json()["id"] == second.json()["id"]
    assert calls["pack"] == 1  # replay does not call the AI again
    changed = request(
        "POST", "/study/sessions",
        {"topic": "Biology genetics", "duration_minutes": 25},
        {"Idempotency-Key": key},
    )
    assert changed.status_code == 409


def test_validation_rejects_client_owner_and_bad_duration(study):
    assert request("POST", "/study/sessions", {
        "topic": "Physics optics", "owner_user_id": str(USER_B),
    }).status_code == 422
    assert request("POST", "/study/sessions", {
        "topic": "Physics optics", "duration_minutes": 2,
    }).status_code == 422
    session = create_ready_session()
    assert request(
        "POST", f"/study/sessions/{session['id']}/answers", {"answers": ["only one"]},
    ).status_code == 422
    # Answers before finishing the studying stage conflict, not grade.
    assert request(
        "POST", f"/study/sessions/{session['id']}/answers",
        {"answers": ["a", "b", "c", "d", "e"]},
    ).status_code == 409


def test_study_migration_is_additive_and_repeatable(tmp_path):
    database = tmp_path / "existing.sqlite3"
    with sqlite3.connect(database) as connection:
        connection.execute("CREATE TABLE image_history (image_id TEXT PRIMARY KEY, prompt TEXT NOT NULL)")
        connection.execute("INSERT INTO image_history VALUES ('legacy-1', 'keep this record')")
    StudySessionStore(database).initialize()
    StudySessionStore(database).initialize()
    with sqlite3.connect(database) as connection:
        assert connection.execute("SELECT * FROM image_history").fetchall() == [
            ("legacy-1", "keep this record"),
        ]
        tables = {row[0] for row in connection.execute(
            "SELECT name FROM sqlite_master WHERE type='table'",
        )}
        assert {"image_history", "nexus_study_sessions"} <= tables


def test_verbose_pack_is_truncated_not_rejected():
    """Live fix 2026-12-29: an oversize-but-usable pack must not burn
    the budget on a fallback provider; caps trim it instead."""
    from app.services.study_assistant import PACK_INSTRUCTION, validate_study_pack

    assert "max 25 words" in PACK_INSTRUCTION
    verbose = {
        "notes": [
            {"heading": f"Section {index} " + "x" * 200,
             "points": [f"Point {p} " + "y" * 350 for p in range(6)]}
            for index in range(7)
        ],
        "questions": [
            {"question": f"Question {index}? " + "z" * 450,
             "subtopic": "Sub " + "s" * 200,
             "expected_points": [f"Key {k} " + "w" * 250 for k in range(5)]}
            for index in range(6)
        ],
    }
    pack = validate_study_pack(json.dumps(verbose))
    assert len(pack["notes"]) == 5
    assert all(len(section["points"]) == 4 for section in pack["notes"])
    assert all(len(point) <= 300 for section in pack["notes"] for point in section["points"])
    assert len(pack["questions"]) == 5
    assert all(len(item["expected_points"]) == 3 for item in pack["questions"])


def test_timer_remaining_never_exceeds_duration():
    """Live test showed 16:48 on a 15-minute session (clock skew)."""
    from datetime import datetime, timedelta, timezone

    now = datetime(2026, 12, 29, 16, 0, tzinfo=timezone.utc)
    skewed = {
        "status": "studying",
        "ends_at": (now + timedelta(seconds=1008)).isoformat(),
        "remaining_seconds": None,
        "duration_minutes": 15,
    }
    assert StudySessionStore._remaining(skewed, now) == 900
    paused = {**skewed, "status": "paused", "remaining_seconds": 1008}
    assert StudySessionStore._remaining(paused, now) == 900
