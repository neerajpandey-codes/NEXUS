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
