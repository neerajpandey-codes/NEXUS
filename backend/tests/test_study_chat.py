"""Phase C1 tests: chat knows study state and can propose Study Sessions.

AI provider calls are mocked. Study-intent parsing and agenda/next
answers are deterministic, so those tests assert no model call happens.
"""

import asyncio
import json
from dataclasses import replace
from datetime import datetime, time, timedelta
from unittest.mock import Mock
from uuid import UUID
from zoneinfo import ZoneInfo

import httpx
import pytest

from app.api.routes import chat as chat_route
from app.api.routes import study as study_route
from app.core.config import settings
from app.core.dependencies import get_current_user
from app.core.supabase_auth import VerifiedUser
from app.main import app
from app.services.guest_chat_quota import GuestChatQuotaStore
from app.services.study_chat import parse_study_intent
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


def _request(method, path, payload=None, headers=None):
    async def send():
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://testserver",
        ) as client:
            return await client.request(
                method, f"{settings.api_prefix}{path}", json=payload, headers=headers,
            )
    return asyncio.run(send())


@pytest.fixture
def env(monkeypatch, tmp_path):
    previous = app.dependency_overrides.get(get_current_user)
    identity = {"user": VerifiedUser(USER_A, False)}
    app.dependency_overrides[get_current_user] = lambda: identity["user"]
    database = tmp_path / "workspace.sqlite3"
    workspace = UserWorkspaceStore(database)
    sessions = StudySessionStore(database)
    for route in (chat_route, study_route):
        monkeypatch.setattr(route, "workspace_store", workspace)
        monkeypatch.setattr(route, "settings", replace(
            settings, gemini_api_key="test-gemini-key",
            openrouter_api_key="test-openrouter-key",
        ))
    monkeypatch.setattr(chat_route, "study_store", sessions)
    monkeypatch.setattr(study_route, "study_store", sessions)
    monkeypatch.setattr(
        chat_route, "guest_chat_quota_store",
        GuestChatQuotaStore(tmp_path / "quota.sqlite3"),
    )
    generate = Mock(return_value="Mock response")
    monkeypatch.setattr(chat_route, "generate_chat_reply", generate)
    pack_calls = {"count": 0}

    def fake_study_generate(message, **kwargs):
        pack_calls["count"] += 1
        reply = json.dumps(PACK)
        validator = kwargs.get("response_validator")
        if validator is not None:
            validator(reply)
        return reply

    monkeypatch.setattr(study_route, "generate_chat_reply", fake_study_generate)
    yield identity, workspace, sessions, generate, pack_calls
    if previous is None:
        app.dependency_overrides.pop(get_current_user, None)
    else:
        app.dependency_overrides[get_current_user] = previous


def seed_completed_session(sessions, user_id=USER_A):
    session = sessions.create_session(
        user_id, topic="physics chapter 5 laws of motion",
        task_id=None, duration_minutes=15,
    )
    sessions.save_pack(user_id, session["id"], PACK)
    sessions.timer_action(user_id, session["id"], "finish")
    sessions.save_answers(user_id, session["id"], ["a", "b", "c", "d", "e"])
    results = [
        {"correct": True, "feedback": "Right.", "correct_answer": "Model"},
        {"correct": True, "feedback": "Right.", "correct_answer": "Model"},
        {"correct": False, "feedback": "Missed friction direction.",
         "correct_answer": "Model"},
        {"correct": True, "feedback": "Right.", "correct_answer": "Model"},
        {"correct": False, "feedback": "Units missing.", "correct_answer": "Model"},
    ]
    # Weak topics derive from wrong answers' subtopics in save_grading;
    # rename subtopics so the weak area reads like a real report.
    graded = sessions.save_grading(user_id, session["id"], {"results": results})
    assert graded["status"] == "completed"
    return graded


def test_parse_study_intent_messy_hinglish_and_english():
    intent = parse_study_intent("bhai kal physics ka exam h chapter 5 padhna h")
    assert intent.decision == "proposal"
    assert intent.topic == "physics chapter 5"
    assert intent.duration_minutes == 25

    intent = parse_study_intent("bhai kal chemistry ka exam h organic padhna h 25 minute")
    assert intent.topic == "chemistry organic"
    assert intent.duration_minutes == 25

    intent = parse_study_intent("mujhe thermodynamics padhna hai 30 minute")
    assert intent.topic == "thermodynamics"
    assert intent.duration_minutes == 30

    intent = parse_study_intent("I want to study organic chemistry for 45 minutes")
    assert intent.topic == "organic chemistry"
    assert intent.duration_minutes == 45
    assert intent.hinglish is False

    # 5-minute quick revision is a permanent option (owner, 2026-12-31):
    # chat must accept it, not clamp it up to 15.
    intent = parse_study_intent("I want to study Isomerism for 5 minutes")
    assert intent.decision == "proposal"
    assert intent.topic == "Isomerism"
    assert intent.duration_minutes == 5

    intent = parse_study_intent("bhai isomerism padhna h 5 minute")
    assert intent.duration_minutes == 5

    intent = parse_study_intent("kal physics ka exam hai")
    assert intent.decision == "proposal" and intent.topic == "physics"


def test_parse_study_intent_exam_clause_is_not_the_topic():
    # Live complete test 2026-12-29: this yielded the garbled topic
    # "I have a chemistry exam , organic chemistry".
    intent = parse_study_intent(
        "I have a chemistry exam tomorrow, I want to study organic chemistry for 25 minutes"
    )
    assert intent.decision == "proposal"
    assert intent.topic == "organic chemistry"
    assert intent.duration_minutes == 25

    intent = parse_study_intent("My exam is tomorrow, I need to study calculus")
    assert intent.topic == "calculus"

    intent = parse_study_intent(
        "I have an exam tomorrow and want to study biology chapter 3 for 1 hour"
    )
    assert intent.topic == "biology chapter 3"
    assert intent.duration_minutes == 60

    intent = parse_study_intent(
        "tomorrow is my physics exam, help me study laws of motion"
    )
    assert intent.topic == "laws of motion"


def test_parse_study_intent_vague_questions_and_negations():
    assert parse_study_intent("padhai karni hai").decision == "clarification"
    assert parse_study_intent("mujhe padhna hai").decision == "clarification"
    assert parse_study_intent("aaj kya padhu?") is None
    assert parse_study_intent("what should I study today?") is None
    assert parse_study_intent("padhna nahi hai aaj") is None
    assert parse_study_intent("mera exam March me hai") is None
    assert parse_study_intent("hello bhai kaise ho") is None


def test_chat_study_proposal_creates_nothing_until_confirm(env):
    _identity, _workspace, sessions, generate, _pack = env
    response = _request("POST", "/chat", {
        "message": "bhai kal chemistry ka exam h organic padhna h 25 minute",
        "timezone": "Asia/Kolkata",
    })
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["study_proposal"]["topic"] == "chemistry organic"
    assert body["study_proposal"]["duration_minutes"] == 25
    assert body["study_proposal"]["confirmation_key"]
    # Deterministic parse: no AI call, and Cancel path = no creation.
    generate.assert_not_called()
    assert sessions.list_sessions(USER_A) == []


def test_chat_vague_study_intent_asks_clarification(env):
    _identity, _workspace, sessions, generate, _pack = env
    response = _request("POST", "/chat", {"message": "padhai karni hai"})
    assert response.status_code == 200, response.text
    body = response.json()
    assert "study_proposal" not in body
    assert "kya padhna hai" in body["response"]
    generate.assert_not_called()
    assert sessions.list_sessions(USER_A) == []


def test_confirm_creates_exactly_one_session_idempotently(env):
    _identity, _workspace, sessions, _generate, pack_calls = env
    proposal = _request("POST", "/chat", {
        "message": "mujhe thermodynamics padhna hai 30 minute",
    }).json()["study_proposal"]
    headers = {"Idempotency-Key": proposal["confirmation_key"]}
    payload = {
        "topic": proposal["topic"],
        "duration_minutes": proposal["duration_minutes"],
    }
    first = _request("POST", "/study/sessions", payload, headers=headers)
    second = _request("POST", "/study/sessions", payload, headers=headers)
    assert first.status_code == 201, first.text
    assert second.status_code == 201, second.text
    assert first.json()["id"] == second.json()["id"]
    assert first.json()["status"] == "ready"
    assert len(sessions.list_sessions(USER_A)) == 1
    assert pack_calls["count"] == 1


def test_chat_context_includes_owner_study_state_only(env):
    identity, workspace, sessions, generate, _pack = env
    seed_completed_session(sessions)
    workspace.create_memory(USER_A, "Physics exam is on 5 January")
    zone = ZoneInfo("Asia/Kolkata")
    tomorrow = datetime.now(zone).date() + timedelta(days=1)
    workspace.create_task(USER_A, {
        "title": "Revise physics chapter 5 laws of motion",
        "description": "Revision from your study session report (3/5).",
        "due_at": datetime.combine(tomorrow, time(hour=9), tzinfo=zone),
        "timezone": "Asia/Kolkata",
    })

    response = _request("POST", "/chat", {
        "message": "hello bhai", "timezone": "Asia/Kolkata",
    })
    assert response.status_code == 200, response.text
    instruction = generate.call_args.kwargs.get("additional_system_instruction") or ""
    assert "Student study context" in instruction
    assert "physics chapter 5" in instruction
    assert "3/5" in instruction
    assert "Subtopic 3" in instruction  # weak topic from the report
    assert "Physics exam is on 5 January" in instruction
    assert "Revise physics chapter 5" in instruction

    # Another signed-in user gets none of it.
    identity["user"] = VerifiedUser(USER_B, False)
    assert _request("POST", "/chat", {"message": "hello bhai"}).status_code == 200
    instruction = generate.call_args.kwargs.get("additional_system_instruction") or ""
    assert "Student study context" not in instruction
    assert "physics chapter 5" not in instruction

    # A guest gets no study context even with the owner's id shape.
    identity["user"] = VerifiedUser(USER_A, True)
    assert _request("POST", "/chat", {"message": "hello bhai"}).status_code == 200
    instruction = generate.call_args.kwargs.get("additional_system_instruction") or ""
    assert "Student study context" not in instruction


def test_chat_without_study_data_behaves_as_before(env):
    _identity, _workspace, _sessions, generate, _pack = env
    response = _request("POST", "/chat", {"message": "hello bhai"})
    assert response.status_code == 200, response.text
    instruction = generate.call_args.kwargs.get("additional_system_instruction") or ""
    assert "Student study context" not in instruction


def test_next_and_agenda_answers_include_weak_topics(env):
    _identity, workspace, sessions, generate, _pack = env
    seed_completed_session(sessions)
    zone = ZoneInfo("Asia/Kolkata")
    today = datetime.now(zone).date()
    workspace.create_task(USER_A, {
        "title": "Revise physics chapter 5 laws of motion",
        "description": "Revision from your study session report (3/5).",
        "due_at": datetime.combine(today, time(hour=23, minute=59), tzinfo=zone),
        "timezone": "Asia/Kolkata",
    })

    response = _request("POST", "/chat", {
        "message": "aaj kya padhu?", "timezone": "Asia/Kolkata",
    })
    assert response.status_code == 200, response.text
    assert "Subtopic 3" in response.json()["response"]
    generate.assert_not_called()

    response = _request("POST", "/chat", {
        "message": "what's due today", "timezone": "Asia/Kolkata",
    })
    assert response.status_code == 200, response.text
    assert "Revise physics chapter 5" in response.json()["response"]
    assert "Subtopic 3" in response.json()["response"]
    generate.assert_not_called()


def test_explicit_task_creation_is_not_hijacked_by_study_intent(env):
    _identity, _workspace, sessions, _generate, _pack = env
    response = _request("POST", "/chat", {
        "message": "add a task to study physics tomorrow 7 pm",
        "timezone": "Asia/Kolkata",
    })
    assert response.status_code == 200, response.text
    assert "study_proposal" not in response.json()
    assert sessions.list_sessions(USER_A) == []
