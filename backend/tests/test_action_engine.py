"""Phase 6 Action Engine tests (mocked provider; no live calls)."""

import asyncio
import json
from uuid import UUID, uuid4

import httpx
import pytest

from app.api.routes import actions as action_route
from app.core.config import settings
from app.core.dependencies import get_current_user
from app.core.supabase_auth import VerifiedUser
from app.main import app
from app.services.action_engine import (
    build_memory_proposal,
    build_task_status_proposal,
    is_task_plan_candidate,
    memory_save_content,
    parse_task_plan_output,
    task_status_target,
)
from app.services.task_store import UserWorkspaceStore

USER_A = UUID("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")
USER_B = UUID("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb")


def request(method, path, payload=None):
    async def send():
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://testserver"
        ) as client:
            return await client.request(method, f"{settings.api_prefix}{path}", json=payload)
    return asyncio.run(send())


@pytest.fixture
def workspace(monkeypatch, tmp_path):
    previous = app.dependency_overrides.get(get_current_user)
    identity = {"user": VerifiedUser(USER_A, False)}
    app.dependency_overrides[get_current_user] = lambda: identity["user"]
    store = UserWorkspaceStore(tmp_path / "workspace.sqlite3")
    monkeypatch.setattr(action_route, "workspace_store", store)
    yield identity, store
    if previous is None:
        app.dependency_overrides.pop(get_current_user, None)
    else:
        app.dependency_overrides[get_current_user] = previous


def make_task(store, title="DSA Practice", user=USER_A):
    return store.create_task(user, {
        "title": title, "description": "", "due_at": None, "timezone": "Asia/Kolkata",
    })


def test_deterministic_intents():
    assert task_status_target("Mark my DSA task as complete") == "completed"
    assert task_status_target("complete the DSA task") == "completed"
    assert task_status_target("reopen my DSA task") == "pending"
    assert task_status_target("mark DSA task as not done") == "pending"
    assert task_status_target("what is a complete task?") is None
    assert memory_save_content("Remember that I prefer morning study") == "I prefer morning study"
    assert memory_save_content("remember I prefer morning study") == "I prefer morning study"
    assert memory_save_content("remember to study tomorrow") is None
    assert is_task_plan_candidate("Plan my exam week: maths Monday, physics Tuesday")
    assert is_task_plan_candidate("make a study plan for exams")
    assert not is_task_plan_candidate("what is your plan for today?")


def test_status_proposal_ambiguous_and_already(workspace):
    _, store = workspace
    make_task(store, "DSA Practice")
    make_task(store, "DSA Revision")
    _, decision, proposal = build_task_status_proposal(
        "mark my DSA task complete", store.list_tasks(USER_A), target_status="completed",
    )
    assert decision == "clarification" and proposal is None
    _, decision, proposal = build_task_status_proposal(
        "DSA Practice", store.list_tasks(USER_A), target_status="completed",
    )
    assert decision == "proposal" and proposal.existing.title == "DSA Practice"
    store.update_task(USER_A, proposal.existing.id, {"status": "completed"})
    _, decision, proposal = build_task_status_proposal(
        "DSA Practice", store.list_tasks(USER_A), target_status="completed",
    )
    assert decision == "already" and proposal is None


def test_plan_output_validated():
    output = json.dumps({
        "action": "proposal", "plan_title": "Exam week",
        "tasks": [
            {"title": "Revise maths", "description": "", "local_date": "2026-12-28", "local_time": "07:00"},
            {"title": "Revise physics", "description": "", "local_date": None, "local_time": None},
        ],
        "clarification": None, "response": None,
    })
    _, decision, proposal = parse_task_plan_output(output, timezone_name="Asia/Kolkata")
    assert decision == "proposal" and len(proposal.tasks) == 2
    assert proposal.tasks[0].due_at is not None


def test_execute_status_idempotent_and_audited(workspace):
    _, store = workspace
    task = make_task(store)
    _, _, proposal = build_task_status_proposal(
        "DSA Practice", store.list_tasks(USER_A), target_status="completed",
    )
    payload = {"proposal": proposal.model_dump(mode="json")}
    first = request("POST", "/actions/execute", payload)
    assert first.status_code == 200, first.text
    assert first.json()["task"]["status"] == "completed"
    assert first.json()["replayed"] is False
    replay = request("POST", "/actions/execute", payload)
    assert replay.status_code == 200 and replay.json()["replayed"] is True
    assert len(store.list_action_audit(USER_A)) == 1
    # Same key, different payload -> conflict, no extra write.
    changed = json.loads(json.dumps(payload))
    changed["proposal"]["summary"] = "Different"
    assert request("POST", "/actions/execute", changed).status_code == 409
    assert store.get_task(USER_A, task["id"])["status"] == "completed"


def test_execute_ownership_and_version(workspace):
    identity, store = workspace
    make_task(store)
    _, _, proposal = build_task_status_proposal(
        "DSA Practice", store.list_tasks(USER_A), target_status="completed",
    )
    payload = {"proposal": proposal.model_dump(mode="json")}
    identity["user"] = VerifiedUser(USER_B, False)
    assert request("POST", "/actions/execute", payload).status_code == 404
    identity["user"] = VerifiedUser(USER_A, False)
    store.update_task(USER_A, proposal.existing.id, {"title": "DSA Practice v2"})
    assert request("POST", "/actions/execute", payload).status_code == 409
    assert store.list_action_audit(USER_A) == []


def test_execute_plan_creates_all_once(workspace):
    _, store = workspace
    output = json.dumps({
        "action": "proposal", "plan_title": "Exam week",
        "tasks": [
            {"title": "Revise maths", "description": "", "local_date": None, "local_time": None},
            {"title": "Revise physics", "description": "", "local_date": None, "local_time": None},
            {"title": "Mock test", "description": "", "local_date": None, "local_time": None},
        ],
        "clarification": None, "response": None,
    })
    _, _, proposal = parse_task_plan_output(output, timezone_name="Asia/Kolkata")
    payload = {"proposal": proposal.model_dump(mode="json")}
    first = request("POST", "/actions/execute", payload)
    assert first.status_code == 200 and len(first.json()["tasks"]) == 3
    replay = request("POST", "/actions/execute", payload)
    assert replay.json()["replayed"] is True
    assert len(store.list_tasks(USER_A)) == 3


def test_execute_memory_save_once(workspace):
    _, store = workspace
    _, proposal = build_memory_proposal("I prefer morning study")
    payload = {"proposal": proposal.model_dump(mode="json")}
    first = request("POST", "/actions/execute", payload)
    assert first.status_code == 200
    assert first.json()["memory"]["content"] == "I prefer morning study"
    request("POST", "/actions/execute", payload)
    assert len(store.list_memories(USER_A)) == 1


def test_execute_rejects_malformed_proposal(workspace):
    bad = {"proposal": {
        "kind": "task_plan", "summary": "x", "confirmation_key": str(uuid4()),
        "tasks": [{"title": "only one"}],
    }}
    assert request("POST", "/actions/execute", bad).status_code == 422


# --- Phase 6.1: deterministic explicit-list plans + relaxed model path ---

from datetime import datetime
from zoneinfo import ZoneInfo

from app.services.action_engine import parse_explicit_plan

PLAN_NOW = datetime(2026, 12, 24, 16, 40, tzinfo=ZoneInfo("Asia/Kolkata"))  # Thursday


def test_explicit_plan_exact_live_phrase_defaults_missing_time():
    text, decision, proposal = parse_explicit_plan(
        "Plan my exam week: maths revision Monday 7 AM, physics Tuesday 7 AM, mock test Wednesday",
        timezone_name="Asia/Kolkata", now=PLAN_NOW,
    )
    assert decision == "proposal" and proposal.plan_title == "Exam week"
    dues = [(task.title, task.due_at) for task in proposal.tasks]
    assert dues[0][0] == "Maths revision" and dues[0][1].strftime("%Y-%m-%d %H:%M") == "2026-12-28 07:00"
    assert dues[1][0] == "Physics" and dues[1][1].strftime("%Y-%m-%d %H:%M") == "2026-12-29 07:00"
    # Wednesday without a time defaults to 9:00 AM, shown in the proposal.
    assert dues[2][0] == "Mock test" and dues[2][1].strftime("%Y-%m-%d %H:%M") == "2026-12-30 09:00"
    assert "9:00 AM" in text


def test_explicit_plan_exact_live_phrase_with_all_times():
    _, decision, proposal = parse_explicit_plan(
        "Plan my exam week: maths revision Monday 7 AM, physics Tuesday 7 AM, mock test Wednesday 7 AM",
        timezone_name="Asia/Kolkata", now=PLAN_NOW,
    )
    assert decision == "proposal"
    assert proposal.tasks[2].due_at.strftime("%Y-%m-%d %H:%M") == "2026-12-30 07:00"


def test_explicit_plan_weekday_means_next_occurrence():
    # Thursday 16:40 now; "Thursday 7 AM" already passed today -> next week.
    _, _, proposal = parse_explicit_plan(
        "Plan my week: gym Thursday 7 AM, study Friday 6 PM",
        timezone_name="Asia/Kolkata", now=PLAN_NOW,
    )
    assert proposal.tasks[0].due_at.strftime("%Y-%m-%d %H:%M") == "2026-12-31 07:00"
    assert proposal.tasks[1].due_at.strftime("%Y-%m-%d %H:%M") == "2026-12-25 18:00"


def test_free_form_plan_is_not_explicit():
    assert parse_explicit_plan(
        "make a study plan for my exams next week",
        timezone_name="Asia/Kolkata", now=PLAN_NOW,
    ) is None


def test_model_plan_date_without_time_defaults_instead_of_error():
    output = json.dumps({
        "action": "proposal", "plan_title": "Exam week",
        "tasks": [
            {"title": "Maths revision", "description": "", "local_date": "2026-12-28", "local_time": "07:00"},
            {"title": "Mock test", "description": "", "local_date": "2026-12-30", "local_time": None},
        ],
        "clarification": None, "response": None,
    })
    text, decision, proposal = parse_task_plan_output(
        output, timezone_name="Asia/Kolkata", now=PLAN_NOW)
    assert decision == "proposal"
    assert proposal.tasks[1].due_at.strftime("%Y-%m-%d %H:%M") == "2026-12-30 09:00"
    assert "9:00 AM" in text


@pytest.fixture
def chat_plan_env(monkeypatch, tmp_path):
    from dataclasses import replace

    from app.api.routes import chat as chat_route
    from app.services.guest_chat_quota import GuestChatQuotaStore

    previous = app.dependency_overrides.get(get_current_user)
    app.dependency_overrides[get_current_user] = lambda: VerifiedUser(USER_A, False)
    store = UserWorkspaceStore(tmp_path / "workspace.sqlite3")
    monkeypatch.setattr(chat_route, "workspace_store", store)
    monkeypatch.setattr(chat_route, "guest_chat_quota_store",
                        GuestChatQuotaStore(tmp_path / "quota.sqlite3"))
    monkeypatch.setattr(chat_route, "settings", replace(settings, gemini_api_key="test-key"))
    yield chat_route, store
    if previous is None:
        app.dependency_overrides.pop(get_current_user, None)
    else:
        app.dependency_overrides[get_current_user] = previous


def _post_chat(payload):
    async def send():
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://testserver"
        ) as client:
            return await client.post(f"{settings.api_prefix}/chat", json=payload)
    return asyncio.run(send())


def test_explicit_plan_chat_makes_no_model_call(chat_plan_env, monkeypatch):
    from unittest.mock import Mock

    chat_route, store = chat_plan_env
    generator = Mock(side_effect=AssertionError("model must not be called"))
    monkeypatch.setattr(chat_route, "generate_chat_reply", generator)
    response = _post_chat({
        "message": "Plan my exam week: maths revision Monday 7 AM, physics Tuesday 7 AM, mock test Wednesday",
        "timezone": "Asia/Kolkata",
    })
    assert response.status_code == 200, response.text
    proposal = response.json()["action_proposal"]
    assert proposal["kind"] == "task_plan" and len(proposal["tasks"]) == 3
    assert store.list_tasks(USER_A) == []  # nothing before confirmation


def test_free_form_plan_retries_once_on_timeout(chat_plan_env, monkeypatch):
    from unittest.mock import Mock

    from app.services.chat_providers.base import ChatProviderTimeoutError

    chat_route, store = chat_plan_env
    output = json.dumps({
        "action": "proposal", "plan_title": "Study plan",
        "tasks": [
            {"title": "Revise maths", "description": "", "local_date": None, "local_time": None},
            {"title": "Revise physics", "description": "", "local_date": None, "local_time": None},
        ],
        "clarification": None, "response": None,
    })
    generator = Mock(side_effect=[ChatProviderTimeoutError(), output])
    monkeypatch.setattr(chat_route, "generate_chat_reply", generator)
    response = _post_chat({
        "message": "make a study plan for my exams next week",
        "timezone": "Asia/Kolkata",
    })
    assert response.status_code == 200, response.text
    assert generator.call_count == 2
    assert response.json()["action_proposal"]["kind"] == "task_plan"
    assert store.list_tasks(USER_A) == []


# --- Owner manual live-test regressions (2026-12-24 screenshots) -----------

def test_named_as_title_strips_time_clause():
    from datetime import datetime
    from zoneinfo import ZoneInfo

    from app.services.action_engine import parse_explicit_task_create

    now = datetime(2026, 12, 24, 18, 56, tzinfo=ZoneInfo("Asia/Kolkata"))
    result = parse_explicit_task_create(
        "make a task for me named as dsa practise ,time 7 pm tommorow",
        timezone_name="Asia/Kolkata", now=now)
    assert result is not None
    _text, _decision, proposal = result
    assert proposal.title == "Dsa practise"
    assert proposal.due_at.isoformat().startswith("2026-12-25T19:00")


def test_numbered_schedule_is_deterministic_plan():
    from datetime import datetime
    from zoneinfo import ZoneInfo

    from app.services.action_engine import (
        is_task_plan_candidate, parse_explicit_plan)

    message = (
        "okay now make a complete days schedule in which the tasks are "
        "these 1- recurssion 2-recursion2 3-sorting 4-hashing "
        "make sure toh create these task for same time 7pm")
    assert is_task_plan_candidate(message)
    now = datetime(2026, 12, 24, 18, 59, tzinfo=ZoneInfo("Asia/Kolkata"))
    result = parse_explicit_plan(
        message, timezone_name="Asia/Kolkata", now=now)
    assert result is not None
    text, decision, proposal = result
    assert decision == "proposal" and proposal is not None
    assert [task.title for task in proposal.tasks] == [
        "Recurssion", "Recursion2", "Sorting", "Hashing"]
    dues = [task.due_at.isoformat() for task in proposal.tasks]
    assert dues[0].startswith("2026-12-25T19:00")
    assert dues[3].startswith("2026-12-28T19:00")
    assert "Nothing has been saved yet" in text


def test_vague_week_schedule_clarifies_without_model(chat_plan_env, monkeypatch):
    from unittest.mock import Mock

    chat_route, store = chat_plan_env
    generator = Mock(side_effect=AssertionError("model must not be called"))
    monkeypatch.setattr(chat_route, "generate_chat_reply", generator)
    response = _post_chat({
        "message": "okay so i want a complete week schedule so make a task for me",
        "timezone": "Asia/Kolkata",
    })
    assert response.status_code == 200, response.text
    body = response.json()
    assert "action_proposal" not in body
    assert "Tell me the tasks" in body["response"]
    assert store.list_tasks(USER_A) == []


def test_typed_confirm_rebuilds_proposal_not_saved_claim(chat_plan_env, monkeypatch):
    from unittest.mock import Mock

    chat_route, store = chat_plan_env
    generator = Mock(side_effect=AssertionError("model must not be called"))
    monkeypatch.setattr(chat_route, "generate_chat_reply", generator)
    original = (
        "make a complete days schedule tasks are 1- recursion "
        "2-recursion2 3-sorting 4-hashing make sure toh create these "
        "task for same time 7pm")
    for follow_up in ("confirm", "create them in tasks"):
        response = _post_chat({
            "message": follow_up,
            "timezone": "Asia/Kolkata",
            "history": [
                {"role": "user", "content": original},
                {"role": "assistant",
                 "content": "Confirm if you'd like me to save these four tasks."},
            ],
        })
        assert response.status_code == 200, response.text
        body = response.json()
        assert body["action_proposal"]["kind"] == "task_plan"
        assert len(body["action_proposal"]["tasks"]) == 4
        assert "Nothing was saved" in body["response"]
    assert store.list_tasks(USER_A) == []  # typed words save nothing


def test_round2_comma_numbered_day_task_and_followups(chat_plan_env, monkeypatch):
    """Exact owner transcript 2026-12-24 round 2: comma numbered list,
    then dates/yes/re-send/confirm follow-ups must rebuild a real card,
    never a false "tasks created" claim, with no model call."""
    from unittest.mock import Mock

    chat_route, store = chat_plan_env
    generator = Mock(side_effect=AssertionError("model must not be called"))
    monkeypatch.setattr(chat_route, "generate_chat_reply", generator)
    original = ("make a 3 day task for me named as 1.recursion,2.dsa,"
                "3.museai the time is 7 pm for every task")
    response = _post_chat({"message": original, "timezone": "Asia/Kolkata"})
    assert response.status_code == 200, response.text
    body = response.json()
    tasks = body["action_proposal"]["tasks"]
    assert [t["title"] for t in tasks] == ["Recursion", "Dsa", "Museai"]
    assert tasks[0]["due_at"].startswith("2026-12-25T19:00") or "T13:30" in tasks[0]["due_at"]
    assert "Nothing has" in body["response"] or "nothing has" in body["response"]
    history = [{"role": "user", "content": original},
               {"role": "assistant", "content": "Which dates?"}]
    for follow_up in (
        "dates are 25,26,27 , make discription by yourself, no",
        "yes these tasks are correct create them",
        "re-send the proposal to me",
        "yes confirm create these tasks",
    ):
        response = _post_chat({
            "message": follow_up, "timezone": "Asia/Kolkata",
            "history": history,
        })
        assert response.status_code == 200, response.text
        body = response.json()
        assert body["action_proposal"]["kind"] == "task_plan", follow_up
        assert len(body["action_proposal"]["tasks"]) == 3
        assert "created" not in body["response"].lower().replace(
            "before i create them", "")
    assert store.list_tasks(USER_A) == []


def test_parenthetical_plan_titles_become_title_and_description():
    """Owner transcript: parenthetical detail/date must not pollute titles."""
    from datetime import datetime
    from zoneinfo import ZoneInfo

    from app.services.action_engine import parse_explicit_plan

    now = datetime(2026, 12, 24, 19, 46, tzinfo=ZoneInfo("Asia/Kolkata"))
    result = parse_explicit_plan(
        "okay so tasks titles are \n"
        "1-recursion(based on study recursion),(date - 25 december,7pm)\n"
        "2-dsa(practicing dsa question),(date - 26 december,7pm)\n"
        "3-python(question practise),(date - 27 december,7pm)",
        timezone_name="Asia/Kolkata", now=now)
    assert result is not None
    _text, decision, proposal = result
    assert decision == "proposal" and proposal is not None
    assert [(t.title, t.description) for t in proposal.tasks] == [
        ("Recursion", "based on study recursion"),
        ("Dsa", "practicing dsa question"),
        ("Python", "question practise"),
    ]
    dues = [t.due_at.isoformat() for t in proposal.tasks]
    assert dues[0].startswith("2026-12-25T19:00")
    assert dues[1].startswith("2026-12-26T19:00")
    assert dues[2].startswith("2026-12-27T19:00")


def test_spoken_number_list_is_deterministic_plan(chat_plan_env, monkeypatch):
    """Owner transcript: spoken "number one ..." list, three days, same
    7:00 p.m. time — proposal card directly, no clarification/model."""
    from unittest.mock import Mock

    chat_route, store = chat_plan_env
    generator = Mock(side_effect=AssertionError("model must not be called"))
    monkeypatch.setattr(chat_route, "generate_chat_reply", generator)
    response = _post_chat({
        "message": (
            "make a three day of task named as number one recursion "
            "number 2 polynomial number 3 based on what and make sure to "
            "put the same time of for every task 7:00 p.m."),
        "timezone": "Asia/Kolkata",
    })
    assert response.status_code == 200, response.text
    body = response.json()
    tasks = body["action_proposal"]["tasks"]
    assert [t["title"] for t in tasks] == [
        "Recursion", "Polynomial", "Based on what"]
    assert "T19:00" in tasks[0]["due_at"] or "T13:30" in tasks[0]["due_at"]
    assert "Nothing has" in body["response"] or "nothing has" in body["response"]
    assert store.list_tasks(USER_A) == []  # nothing before confirmation
