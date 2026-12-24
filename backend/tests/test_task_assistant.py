"""Task intent and proposal behavior within the authenticated chat endpoint."""

import asyncio
import json
from dataclasses import replace
from datetime import datetime, timezone
from uuid import UUID
from zoneinfo import ZoneInfo

import httpx
import pytest

from app.api.routes import chat as chat_route
from app.core.config import settings
from app.core.dependencies import get_current_user
from app.core.supabase_auth import VerifiedUser
from app.main import app
from app.services.guest_chat_quota import GuestChatQuotaStore
from app.schemas.chat import ChatSource
from app.services.task_assistant import (
    TaskAssistantParseError,
    TASK_EDIT_CONTEXT_MAX_CHARS,
    TASK_EDIT_MAX_DESCRIPTION_CHARS,
    build_task_agenda_response,
    build_task_edit_context,
    is_task_edit_intent_candidate,
    is_task_delete_intent_candidate,
    is_explicit_task_creation_request,
    is_task_intent_candidate,
    parse_task_edit_output,
    parse_task_delete_output,
    pending_task_edit_request,
    pending_task_delete_request,
    parse_task_assistant_output,
    select_task_edit_candidates,
    task_agenda_scope,
)
from app.services.action_engine import parse_explicit_task_create
from app.services.chat_providers.gemini import ASSISTANT_IDENTITY_SYSTEM_INSTRUCTION
from app.services.task_store import UserWorkspaceStore
from app.services.tavily_search import TavilySearchResult

USER_A = UUID("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")
try:
    ZoneInfo("Asia/Kolkata")
    HAS_IANA_TZDATA = True
except Exception:
    HAS_IANA_TZDATA = False


def _post(payload):
    async def send():
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://testserver") as client:
            return await client.post(f"{settings.api_prefix}/chat", json=payload)
    return asyncio.run(send())


def _task_request(method, path, payload=None, headers=None):
    async def send():
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://testserver") as client:
            return await client.request(method, f"{settings.api_prefix}{path}", json=payload, headers=headers)
    return asyncio.run(send())


@pytest.fixture
def chat_env(monkeypatch, tmp_path):
    previous = app.dependency_overrides.get(get_current_user)
    app.dependency_overrides[get_current_user] = lambda: VerifiedUser(USER_A, False)
    store = UserWorkspaceStore(tmp_path / "workspace.sqlite3")
    monkeypatch.setattr(chat_route, "workspace_store", store)
    monkeypatch.setattr(chat_route, "guest_chat_quota_store", GuestChatQuotaStore(tmp_path / "quota.sqlite3"))
    monkeypatch.setattr(chat_route, "settings", replace(settings, gemini_api_key="mock-key", gemini_model="mock-model"))
    yield store
    if previous is None:
        app.dependency_overrides.pop(get_current_user, None)
    else:
        app.dependency_overrides[get_current_user] = previous


def _decision(action, **values):
    base = {
        "action": action,
        "title": None,
        "description": "",
        "local_date": None,
        "local_time": None,
        "clarification": None,
        "response": None,
    }
    return __import__("json").dumps({**base, **values})


def _edit_decision(action, **values):
    base = {
        "action": action,
        "task_id": None,
        "matched_task_ids": [],
        "title": None,
        "description": None,
        "change_due": False,
        "clear_due": False,
        "local_date": None,
        "local_time": None,
        "clarification": None,
        "response": None,
    }
    return __import__("json").dumps({**base, **values})


def _delete_decision(action, **values):
    base = {
        "action": action,
        "task_id": None,
        "matched_task_ids": [],
        "clarification": None,
        "response": None,
    }
    return __import__("json").dumps({**base, **values})


@pytest.mark.parametrize("message", [
    "Remind me to finish my assignment tomorrow at 6 PM.",
    "Add a task to practise C++ this weekend.",
    "Schedule my project work for Monday.",
    "I need to study mathematics at 7 PM.",
])
def test_explicit_task_phrases_are_candidates(message):
    assert is_task_intent_candidate(message)


def test_direct_task_creation_request_is_marked_as_explicit():
    message = "Create a task to practise DSA tomorrow at 6 PM."
    assert is_task_intent_candidate(message)
    assert is_explicit_task_creation_request(message)


@pytest.mark.parametrize("message", [
    # Live miss 2026-12-24: "make" was not in the intent gate and the
    # typo'd "tommarow" was not a relative day, so this fell to free chat.
    "make a task for tommarow give it a name as nexus launching process time should be 7 pm",
    "set a task called Gym session kal at 6 am",
    "create a task named Revision tomorrow time should be 8 pm",
    "could you make a task called Launch checklist for tomorrow at 9 am",
])
def test_make_set_task_variants_are_explicit_candidates(message):
    assert is_task_intent_candidate(message)
    assert is_explicit_task_creation_request(message)


@pytest.mark.parametrize("message,title,due", [
    (
        "make a task for tommarow give it a name as nexus launching process time should be 7 pm",
        "Nexus launching process", "2026-12-25T19:00:00+05:30",
    ),
    ("set a task called Gym session kal at 6 am",
     "Gym session", "2026-12-25T06:00:00+05:30"),
    ("create a task named Revision tomorrow time should be 8 pm",
     "Revision", "2026-12-25T20:00:00+05:30"),
    ("make a task for tommorow, name it DSA practice at 7 pm",
     "DSA practice", "2026-12-25T19:00:00+05:30"),
    ("could you make a task called Launch checklist for tomorrow at 9 am",
     "Launch checklist", "2026-12-25T09:00:00+05:30"),
])
@pytest.mark.skipif(not HAS_IANA_TZDATA, reason="IANA time-zone data is unavailable in this test environment")
def test_deterministic_task_create_named_title_and_typo_dates(message, title, due):
    now = datetime(2026, 12, 24, 18, 23, tzinfo=ZoneInfo("Asia/Kolkata"))
    result = parse_explicit_task_create(message, timezone_name="Asia/Kolkata", now=now)
    assert result is not None
    _response, decision, proposal = result
    assert decision == "proposal"
    assert proposal.title == title
    assert proposal.due_at.isoformat() == due


def test_system_prompt_never_denies_own_task_system():
    assert "never" in ASSISTANT_IDENTITY_SYSTEM_INSTRUCTION
    assert "no access to the user's task manager" in ASSISTANT_IDENTITY_SYSTEM_INSTRUCTION
    assert "built-in task system" in ASSISTANT_IDENTITY_SYSTEM_INSTRUCTION


@pytest.mark.parametrize("message", [
    "Change my DSA practice task to 7 PM.",
    "Move my assignment deadline to Friday.",
    "Rename my project task to NEXUS development.",
    "Change the title and time of my study task.",
])
def test_task_edit_phrases_are_detected_before_task_creation(message):
    assert is_task_edit_intent_candidate(message)
    assert not is_task_intent_candidate(message)


@pytest.mark.parametrize("message", [
    "How should I change my study routine?",
    "If I moved my deadline, what might happen?",
    "Explain how changing task priorities works.",
])
def test_ordinary_and_hypothetical_messages_do_not_trigger_task_edit(message):
    assert not is_task_edit_intent_candidate(message)


@pytest.mark.parametrize("message", [
    "What is a task scheduler?",
    "If I studied tomorrow, what should I read?",
    "Tell me about reminders in operating systems.",
])
def test_general_or_hypothetical_messages_do_not_enter_task_parser(message):
    assert not is_task_intent_candidate(message)


@pytest.mark.skipif(not HAS_IANA_TZDATA, reason="IANA time-zone data is unavailable in this test environment")
def test_valid_relative_date_and_time_become_timezone_aware_proposal():
    output = _decision(
        "proposal", title="Complete DSA practice", description="", local_date="2030-04-05",
        local_time="18:00",
    )
    response, action, proposal = parse_task_assistant_output(output, timezone_name="Asia/Kolkata")
    assert action == "proposal"
    assert proposal.title == "Complete DSA practice"
    assert proposal.due_at.isoformat() == "2030-04-05T18:00:00+05:30"
    assert proposal.timezone == "Asia/Kolkata"
    assert "confirm" in response.lower()


def test_date_only_and_time_only_ask_for_clarification_without_guessing():
    for local_date, local_time in (("2030-04-05", None), (None, "18:00")):
        output = _decision(
            "proposal", title="Study mathematics", local_date=local_date, local_time=local_time,
        )
        response, action, proposal = parse_task_assistant_output(output, timezone_name="UTC")
        assert action == "clarification"
        assert proposal is None
        assert "time" in response.lower() or "due date" in response.lower()


def test_unscheduled_task_is_allowed():
    response, action, proposal = parse_task_assistant_output(
        _decision("proposal", title="Review notes"), timezone_name="UTC"
    )
    assert action == "proposal" and proposal.due_at is None


@pytest.mark.skipif(not HAS_IANA_TZDATA, reason="IANA time-zone data is unavailable in this test environment")
def test_ambiguous_dst_time_is_not_guessed():
    response, action, proposal = parse_task_assistant_output(
        _decision("proposal", title="Review notes", local_date="2026-11-01", local_time="01:30"),
        timezone_name="America/New_York",
    )
    assert action == "clarification" and proposal is None
    assert "earlier or later" in response


@pytest.mark.parametrize("output", [
    "",
    '{"action":"proposal","title":"Missing fields"}',
    _decision("proposal", title=""),
    _decision("proposal", title="Bad date", local_date="2030-02-31", local_time="18:00"),
    _decision("proposal", title="Bad time", local_date="2030-04-05", local_time="25:00"),
    _decision("proposal", title="Extra owner", owner_user_id=str(UUID(int=1))),
])
def test_malformed_or_untrusted_structured_output_is_rejected(output):
    with pytest.raises(TaskAssistantParseError):
        parse_task_assistant_output(output, timezone_name="UTC")


def test_candidate_non_task_response_returns_normal_answer_without_proposal(chat_env, monkeypatch):
    from unittest.mock import Mock
    output = _decision("not_task", response="You might begin with a short mathematics exercise.")
    generator = Mock(return_value=output)
    monkeypatch.setattr(chat_route, "generate_chat_reply", generator)
    response = _post({"message": "I need to know how task queues work.", "timezone": "UTC"})
    assert response.status_code == 200
    assert response.json()["response"] == "You might begin with a short mathematics exercise."
    assert "task_proposal" not in response.json()
    assert chat_env.list_tasks(USER_A) == []


def test_proposal_is_returned_but_never_persisted_before_confirmation(chat_env, monkeypatch):
    from unittest.mock import Mock
    output = _decision(
        "proposal", title="Practise C++", description="", local_date="2030-04-05", local_time="18:00",
    )
    generator = Mock(return_value=output)
    monkeypatch.setattr(chat_route, "generate_chat_reply", generator)
    timezone_name = "Asia/Kolkata" if HAS_IANA_TZDATA else "UTC"
    response = _post({"message": "Remind me to practise C++ tomorrow at 6 PM.", "timezone": timezone_name})
    assert response.status_code == 200
    assert response.json()["task_proposal"]["title"] == "Practise C++"
    assert response.json()["task_proposal"]["timezone"] == timezone_name
    assert chat_env.list_tasks(USER_A) == []


def test_reported_dsa_request_returns_proposal_without_saving_until_confirmation(chat_env, monkeypatch):
    from unittest.mock import Mock

    generator = Mock(return_value=_decision(
        "proposal", title="Practise DSA", local_date="2030-04-05", local_time="18:00",
    ))
    monkeypatch.setattr(chat_route, "generate_chat_reply", generator)
    response = _post({
        "message": "Create a task to practise DSA tomorrow at 6 PM.",
        "timezone": "UTC",
        "model_id": "google_gemini:mock-model",
    })

    assert response.status_code == 200
    assert response.json()["task_proposal"]["title"] == "Practise DSA"
    assert "confirm" in response.json()["response"].lower()
    assert chat_env.list_tasks(USER_A) == []
    generator.assert_not_called()  # Phase 6.1: explicit create is deterministic


@pytest.mark.parametrize(
    ("request_kind", "web_search", "expected_timeout"),
    [
        ("chat", False, 60), ("create", False, 30), ("edit", False, 60),
        ("chat", True, 53), ("create", True, 23), ("edit", True, 53),
    ],
)
def test_chat_and_task_intents_use_only_the_remaining_provider_budget(
    chat_env, monkeypatch, request_kind, web_search, expected_timeout,
):
    from unittest.mock import Mock

    monkeypatch.setattr(
        chat_route,
        "settings",
        replace(
            chat_route.settings,
            openrouter_api_key="mock-openrouter-key",
            openrouter_model="openrouter/free",
            openrouter_timeout_seconds=30,
            tavily_api_key="mock-tavily-key",
            tavily_timeout_seconds=10,
        ),
    )
    if request_kind == "chat":
        message = "Hello"
        output = "Hi there."
    elif request_kind == "create":
        message = "Create a task to practise DSA."
        output = _decision("proposal", title="Practise DSA")
    else:
        task = _add_task(chat_env, "Practise DSA")
        message = "Change my DSA task title to Practise algorithms."
        output = _edit_decision(
            "proposal", task_id=task["id"], matched_task_ids=[task["id"]], title="Practise algorithms",
        )

    generator = Mock(return_value=output)
    monkeypatch.setattr(chat_route, "generate_chat_reply", generator)
    if web_search:
        monkeypatch.setattr(
            chat_route,
            "search_tavily",
            Mock(return_value=[TavilySearchResult(
                ChatSource(title="Test source", url="https://example.test/source"), "test excerpt",
            )]),
        )

    response = _post({
        "message": message,
        "timezone": "UTC",
        "web_search": web_search,
        "model_id": "openrouter:openrouter/free",
    })

    assert response.status_code == 200
    if request_kind == "create":
        generator.assert_not_called()  # deterministic explicit create, no provider budget used
    else:
        generator.assert_called_once()
        assert generator.call_args.kwargs["model_selection_id"] == "openrouter:openrouter/free"
        assert generator.call_args.kwargs["timeout_seconds"] == expected_timeout


def test_explicit_task_request_never_falls_back_to_false_saved_claim(chat_env, monkeypatch):
    from unittest.mock import Mock

    generator = Mock(return_value=(
        "Task logged! I've set a reminder for you to practise DSA tomorrow at 6:00 PM."
    ))
    monkeypatch.setattr(chat_route, "generate_chat_reply", generator)
    response = _post({
        "message": "Create a task to practise DSA tomorrow at 6 PM.",
        "timezone": "UTC",
    })

    assert response.status_code == 200
    body = response.json()
    # Deterministic explicit create: real proposal, no false saved claim.
    assert body["task_proposal"]["title"] == "Practise DSA"
    assert "task logged" not in body["response"].lower()
    assert generator.call_count == 0
    assert chat_env.list_tasks(USER_A) == []


def test_explicit_task_request_rejects_not_task_claim_that_says_saved(chat_env, monkeypatch):
    from unittest.mock import Mock

    generator = Mock(return_value=_decision(
        "not_task",
        response="Task logged! I've set a reminder for you to practise DSA tomorrow at 6:00 PM.",
    ))
    monkeypatch.setattr(chat_route, "generate_chat_reply", generator)
    response = _post({
        "message": "Create a task to practise DSA tomorrow at 6 PM.",
        "timezone": "UTC",
    })

    assert response.status_code == 200
    assert response.json()["task_proposal"]["title"] == "Practise DSA"
    assert "task logged" not in response.json()["response"].lower()
    assert chat_env.list_tasks(USER_A) == []


def test_invalid_proposal_output_falls_back_to_normal_chat(chat_env, monkeypatch):
    from unittest.mock import Mock
    generator = Mock(side_effect=["not json", "Here is a normal answer."])
    monkeypatch.setattr(chat_route, "generate_chat_reply", generator)
    response = _post({"message": "I need to learn how this feature works.", "timezone": "UTC"})
    assert response.status_code == 200
    assert response.json()["response"] == "Here is a normal answer."
    assert "task_proposal" not in response.json()
    assert generator.call_count == 2


def test_invalid_timezone_is_rejected_before_provider_call(chat_env, monkeypatch):
    from unittest.mock import Mock
    generator = Mock(return_value="Should not run")
    monkeypatch.setattr(chat_route, "generate_chat_reply", generator)
    response = _post({"message": "Remind me to practise today at 6 PM.", "timezone": "Mars/Crater"})
    assert response.status_code == 422
    assert response.json()["detail"]["code"] == "invalid_task_timezone"
    generator.assert_not_called()


def test_task_assistant_provider_timeout_is_safe(chat_env, monkeypatch):
    from unittest.mock import Mock
    from app.services.chat_providers.base import ChatProviderTimeoutError
    monkeypatch.setattr(chat_route, "generate_chat_reply", Mock(side_effect=ChatProviderTimeoutError()))
    response = _post({"message": "Remind me to practise today at 6 PM.", "timezone": "UTC"})
    # Deterministic explicit create needs no provider, so no timeout failure.
    assert response.status_code == 200
    assert response.json()["task_proposal"]["title"] == "Practise"
    assert chat_env.list_tasks(USER_A) == []


def _add_task(store, title, *, due_at=None, timezone_name="UTC", owner=USER_A):
    return store.create_task(owner, {
        "title": title,
        "description": "",
        "due_at": due_at,
        "timezone": timezone_name,
    })


def test_task_edit_proposal_validates_owned_target_and_preserves_unchanged_due_date():
    current = {
        "id": str(UUID("10000000-0000-4000-8000-000000000001")),
        "title": "Practise DSA",
        "description": "",
        "due_at": "2030-04-05T12:30:00Z",
        "timezone": "UTC",
        "status": "pending",
        "created_at": "2030-04-01T00:00:00Z",
        "updated_at": "2030-04-01T00:00:00Z",
        "completed_at": None,
    }
    output = _edit_decision(
        "proposal", task_id=current["id"], matched_task_ids=[current["id"]],
        change_due=True, local_time="19:00",
    )
    response, action, proposal = parse_task_edit_output(output, tasks=[current], timezone_name="UTC")
    assert action == "proposal"
    assert proposal.task_id == UUID(current["id"])
    assert proposal.updates.model_dump(exclude_unset=True) == {
        "due_at": datetime(2030, 4, 5, 19, 0, tzinfo=timezone.utc), "timezone": "UTC",
    }
    assert proposal.expected_updated_at.isoformat().startswith("2030-04-01T00:00:00")


def test_task_edit_asks_for_identification_when_multiple_tasks_match():
    tasks = [
        {"id": str(UUID(int=1)), "title": "DSA practice"},
        {"id": str(UUID(int=2)), "title": "DSA practice before class"},
    ]
    output = _edit_decision("ambiguous", matched_task_ids=[item["id"] for item in tasks])
    response, action, proposal = parse_task_edit_output(output, tasks=tasks, timezone_name="UTC")
    assert action == "ambiguous" and proposal is None
    assert "DSA practice" in response and "DSA practice before class" in response


def test_task_edit_not_found_and_foreign_or_invalid_task_id_fail_safely():
    response, action, proposal = parse_task_edit_output(
        _edit_decision("not_found"), tasks=[], timezone_name="UTC",
    )
    assert action == "not_found" and proposal is None
    owned = {"id": str(UUID(int=3)), "title": "My task"}
    for target in (str(UUID(int=4)), "not-a-uuid"):
        with pytest.raises(TaskAssistantParseError):
            parse_task_edit_output(
                _edit_decision("proposal", task_id=target, matched_task_ids=[target], title="Renamed"),
                tasks=[owned], timezone_name="UTC",
            )


def test_task_edit_rejects_invalid_fields_and_asks_when_partial_time_has_no_existing_schedule():
    task = {
        "id": str(UUID(int=5)), "title": "Study", "description": "", "due_at": None,
        "timezone": "UTC", "status": "pending", "created_at": "2030-04-01T00:00:00Z",
        "updated_at": "2030-04-01T00:00:00Z", "completed_at": None,
    }
    invalid = _edit_decision("proposal", task_id=task["id"], matched_task_ids=[task["id"]], title=" ")
    with pytest.raises(TaskAssistantParseError):
        parse_task_edit_output(invalid, tasks=[task], timezone_name="UTC")
    partial = _edit_decision(
        "proposal", task_id=task["id"], matched_task_ids=[task["id"]], change_due=True, local_time="19:00",
    )
    response, action, proposal = parse_task_edit_output(partial, tasks=[task], timezone_name="UTC")
    assert action == "clarification" and proposal is None
    assert "What date and time" in response


def test_task_edit_candidate_context_is_relevant_compact_and_bounded():
    target = {
        "id": str(UUID(int=50)), "title": "Practise DSA", "description": "Review arrays and graphs. " * 100,
        "due_at": "2030-04-05T12:30:00Z", "timezone": "Asia/Kolkata", "status": "pending",
        "updated_at": "2030-04-01T00:00:00Z",
    }
    unrelated = [
        {
            "id": str(UUID(int=100 + index)), "title": f"Read history chapter {index}",
            "description": f"Unrelated private description {index}", "due_at": None,
            "timezone": "UTC", "status": "pending", "updated_at": "2030-04-01T00:00:00Z",
        }
        for index in range(40)
    ]

    candidates = select_task_edit_candidates("Change my DSA practice task to 7 PM", [*unrelated, target])
    assert [item["id"] for item in candidates] == [target["id"]]
    context = build_task_edit_context(candidates)
    assert len(context) <= TASK_EDIT_CONTEXT_MAX_CHARS
    assert target["id"] in context and "Practise DSA" in context
    assert "Unrelated private description" not in context
    assert "updated_at" not in context and "timezone" not in context
    serialized = context.split(">\n", 1)[1].split("\n</authenticated_user_tasks_untrusted_json>", 1)[0]
    assert len(json.loads(serialized)[0]["description"]) == TASK_EDIT_MAX_DESCRIPTION_CHARS


def test_task_edit_ambiguous_candidates_request_clarification_without_model_selection(chat_env, monkeypatch):
    first = _add_task(chat_env, "DSA practice morning")
    second = _add_task(chat_env, "DSA practice evening")
    generator = __import__("unittest.mock", fromlist=["Mock"]).Mock()
    monkeypatch.setattr(chat_route, "generate_chat_reply", generator)

    response = _post({"message": "Change my DSA practice task to 7 PM", "timezone": "UTC"})

    assert response.status_code == 200
    assert "task_edit_proposal" not in response.json()
    assert "more than one task" in response.json()["response"]
    generator.assert_not_called()
    assert chat_env.get_task(USER_A, first["id"])["title"] == "DSA practice morning"
    assert chat_env.get_task(USER_A, second["id"])["title"] == "DSA practice evening"


def test_task_edit_route_returns_proposal_without_writing_then_confirmation_updates_once(chat_env, monkeypatch):
    from app.api.routes import tasks as task_route

    monkeypatch.setattr(task_route, "workspace_store", chat_env)
    unrelated = [_add_task(chat_env, f"Read history chapter {index}") for index in range(40)]
    task = _add_task(chat_env, "Practise DSA", due_at=datetime(2030, 4, 5, 12, 30, tzinfo=timezone.utc))
    seen_context = {}

    def provider_response(_message, **kwargs):
        seen_context["prompt"] = kwargs["additional_system_instruction"]
        return _edit_decision(
            "proposal", task_id=task["id"], matched_task_ids=[task["id"]], change_due=True, local_time="19:00",
        )

    generator = __import__("unittest.mock", fromlist=["Mock"]).Mock(side_effect=provider_response)
    monkeypatch.setattr(chat_route, "generate_chat_reply", generator)
    response = _post({"message": "Change my DSA practice task to 7 PM.", "timezone": "UTC"})
    assert response.status_code == 200
    proposal = response.json()["task_edit_proposal"]
    assert proposal["task_id"] == task["id"]
    assert task["id"] in seen_context["prompt"]
    assert "Read history chapter" not in seen_context["prompt"]
    assert proposal["updates"]["due_at"] == "2030-04-05T19:00:00Z"
    assert "title" not in proposal["updates"]
    assert chat_env.list_tasks(USER_A)[0]["due_at"] == "2030-04-05T12:30:00Z"

    headers = {
        "X-Task-Updated-At": proposal["expected_updated_at"],
        "Idempotency-Key": proposal["confirmation_key"],
    }
    first = _task_request("PATCH", f"/tasks/{task['id']}", proposal["updates"], headers)
    replay = _task_request("PATCH", f"/tasks/{task['id']}", proposal["updates"], headers)
    assert first.status_code == replay.status_code == 200
    assert first.json()["due_at"] == replay.json()["due_at"] == "2030-04-05T19:00:00Z"
    assert len(chat_env.list_tasks(USER_A)) == 41
    assert all(chat_env.get_task(USER_A, item["id"])["title"] == item["title"] for item in unrelated)


def test_task_edit_date_follow_up_resumes_pending_intent_and_requires_confirmation(chat_env, monkeypatch):
    from app.api.routes import tasks as task_route

    monkeypatch.setattr(task_route, "workspace_store", chat_env)
    timezone_name = "Asia/Kolkata" if HAS_IANA_TZDATA else "UTC"
    task = _add_task(
        chat_env, "DSA practice",
        due_at=datetime(2030, 12, 20, 12, 30, tzinfo=timezone.utc),
        timezone_name=timezone_name,
    )
    before = chat_env.get_task(USER_A, task["id"])
    calls = []

    def provider_response(message, **kwargs):
        calls.append((message, kwargs))
        return _edit_decision(
            "proposal", task_id=task["id"], matched_task_ids=[task["id"]],
            change_due=True, local_date="2030-12-21", local_time="19:00",
        )

    monkeypatch.setattr(chat_route, "generate_chat_reply", provider_response)
    response = _post({
        "message": "dec 21 ahould be good",
        "history": [
            {"role": "user", "content": "Change my DSA practice task to 7 PM."},
            {
                "role": "assistant",
                "content": "Which date should the time be set to, and should it use local time or UTC?",
                "task_edit_pending": True,
            },
        ],
        "timezone": timezone_name,
    })

    assert response.status_code == 200
    assert response.json().get("task_edit_pending") is None
    proposal = response.json()["task_edit_proposal"]
    assert proposal["task_id"] == task["id"]
    assert set(proposal["existing"]) == {
        "id", "title", "description", "due_at", "timezone", "status",
        "created_at", "updated_at", "completed_at",
    }
    assert isinstance(proposal["existing"]["id"], str)
    assert proposal["existing"]["due_at"] is None or isinstance(proposal["existing"]["due_at"], str)
    assert proposal["updates"]["due_at"] == (
        "2030-12-21T19:00:00+05:30" if timezone_name == "Asia/Kolkata" else "2030-12-21T19:00:00Z"
    )
    assert proposal["updates"]["timezone"] == timezone_name
    assert len(calls) == 1
    assert calls[0][0] == "dec 21 ahould be good"
    assert calls[0][1]["history"][0].content == "Change my DSA practice task to 7 PM."
    assert "task-edit request in conversation history" in calls[0][1]["additional_system_instruction"]
    assert "DSA practice" in calls[0][1]["additional_system_instruction"]
    assert chat_env.get_task(USER_A, task["id"]) == before

    headers = {
        "X-Task-Updated-At": proposal["expected_updated_at"],
        "Idempotency-Key": proposal["confirmation_key"],
    }
    confirmed = _task_request("PATCH", f"/tasks/{task['id']}", proposal["updates"], headers)
    assert confirmed.status_code == 200
    expected_utc = "2030-12-21T13:30:00Z" if timezone_name == "Asia/Kolkata" else "2030-12-21T19:00:00Z"
    assert confirmed.json()["due_at"] == expected_utc
    assert chat_env.get_task(USER_A, task["id"])["due_at"] == expected_utc


def test_task_edit_follow_up_that_still_needs_clarification_remains_pending(chat_env, monkeypatch):
    task = _add_task(chat_env, "Study plan")
    monkeypatch.setattr(
        chat_route, "generate_chat_reply",
        lambda *_args, **_kwargs: _edit_decision(
            "clarification", clarification="What time should I use?",
        ),
    )
    response = _post({
        "message": "December 21",
        "history": [
            {"role": "user", "content": "Change my Study plan task to 7 PM."},
            {"role": "assistant", "content": "Which date?", "task_edit_pending": True},
        ],
        "timezone": "UTC",
    })
    assert response.status_code == 200
    assert response.json()["task_edit_pending"] is True
    assert response.json().get("task_edit_proposal") is None
    assert chat_env.get_task(USER_A, task["id"])["due_at"] is None


def test_task_edit_clarification_response_marks_the_follow_up_as_pending(chat_env, monkeypatch):
    _add_task(chat_env, "Study plan", due_at=None)
    monkeypatch.setattr(
        chat_route, "generate_chat_reply",
        lambda *_args, **_kwargs: _edit_decision(
            "clarification", clarification="Which date should I use?",
        ),
    )
    response = _post({"message": "Change my Study plan task to 7 PM.", "timezone": "UTC"})
    assert response.status_code == 200
    assert response.json()["task_edit_pending"] is True
    assert response.json().get("task_edit_proposal") is None


def test_pending_edit_marker_requires_immediately_preceding_assistant_turn():
    from app.schemas.chat import ChatHistoryTurn

    original = ChatHistoryTurn(role="user", content="Change my DSA practice task to 7 PM.")
    pending = ChatHistoryTurn(role="assistant", content="Which date?", task_edit_pending=True)
    assert pending_task_edit_request([original, pending]) == original.content
    assert pending_task_edit_request([original, ChatHistoryTurn(role="assistant", content="Another topic")]) is None
    assert pending_task_edit_request([ChatHistoryTurn(role="user", content="Tell me about DSA"), pending]) is None


def test_task_edit_route_does_not_disclose_or_accept_another_users_task(chat_env, monkeypatch):
    _add_task(chat_env, "User A task")
    foreign = _add_task(chat_env, "Private foreign task", owner=UUID("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"))
    generator = __import__("unittest.mock", fromlist=["Mock"]).Mock(return_value=_edit_decision(
        "proposal", task_id=foreign["id"], matched_task_ids=[foreign["id"]], title="Changed",
    ))
    monkeypatch.setattr(chat_route, "generate_chat_reply", generator)
    response = _post({"message": "Rename my User A task to NEXUS development.", "timezone": "UTC"})
    assert response.status_code == 200
    assert "task_edit_proposal" not in response.json()
    assert "couldn't safely prepare" in response.json()["response"].lower()
    assert "Private foreign task" not in response.text
    assert chat_env.list_tasks(UUID("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"))[0]["title"] == "Private foreign task"


def test_stale_task_edit_confirmation_returns_conflict(chat_env, monkeypatch):
    from app.api.routes import tasks as task_route

    monkeypatch.setattr(task_route, "workspace_store", chat_env)
    task = _add_task(chat_env, "Study")
    chat_env.update_task(USER_A, task["id"], {"title": "Changed elsewhere"})
    response = _task_request(
        "PATCH", f"/tasks/{task['id']}", {"title": "AI proposal"},
        {"X-Task-Updated-At": task["updated_at"], "Idempotency-Key": "11111111-1111-4111-8111-111111111111"},
    )
    assert response.status_code == 409
    assert chat_env.get_task(USER_A, task["id"])["title"] == "Changed elsewhere"


@pytest.mark.parametrize("message", [
    "Delete my DSA practice task.",
    "Remove the assignment task please.",
    "Can you delete my study task?",
    "Please remove my DSA practice task",
])
def test_task_delete_phrases_are_detected(message):
    assert is_task_delete_intent_candidate(message)
    assert not is_task_edit_intent_candidate(message)


@pytest.mark.parametrize("message", [
    "How do I delete a task in this app?",
    "If I deleted my study task, what would happen?",
    "Explain how task deletion works.",
    "Delete this chat message.",
])
def test_ordinary_and_hypothetical_messages_do_not_trigger_task_delete(message):
    assert not is_task_delete_intent_candidate(message)


def _delete_task_dict(task_id=1, title="DSA practice"):
    return {
        "id": str(UUID(int=task_id)), "title": title, "description": "", "due_at": None,
        "timezone": "UTC", "status": "pending", "created_at": "2030-04-01T00:00:00Z",
        "updated_at": "2030-04-01T00:00:00Z", "completed_at": None,
    }


def test_task_delete_proposal_validates_owned_target():
    current = _delete_task_dict()
    response, action, proposal = parse_task_delete_output(
        _delete_decision("proposal", task_id=current["id"], matched_task_ids=[current["id"]]),
        tasks=[current],
    )
    assert action == "proposal"
    assert proposal.task_id == UUID(current["id"])
    assert proposal.existing.title == "DSA practice"
    assert "Nothing has been deleted yet" in response


def test_task_delete_ambiguous_not_found_and_foreign_id_fail_safely():
    tasks = [_delete_task_dict(1, "DSA practice"), _delete_task_dict(2, "DSA practice evening")]
    response, action, proposal = parse_task_delete_output(
        _delete_decision("ambiguous", matched_task_ids=[item["id"] for item in tasks]), tasks=tasks,
    )
    assert action == "ambiguous" and proposal is None
    assert "DSA practice evening" in response
    response, action, proposal = parse_task_delete_output(_delete_decision("not_found"), tasks=[])
    assert action == "not_found" and proposal is None
    foreign = str(UUID(int=99))
    with pytest.raises(TaskAssistantParseError):
        parse_task_delete_output(
            _delete_decision("proposal", task_id=foreign, matched_task_ids=[foreign]), tasks=tasks,
        )


def test_task_delete_route_returns_proposal_without_deleting_then_confirmation_deletes_once(chat_env, monkeypatch):
    from app.api.routes import tasks as task_route

    monkeypatch.setattr(task_route, "workspace_store", chat_env)
    task = _add_task(chat_env, "DSA practice", due_at=datetime(2030, 4, 5, 12, 30, tzinfo=timezone.utc))
    other = _add_task(chat_env, "Read history")
    monkeypatch.setattr(chat_route, "generate_chat_reply", lambda *_a, **_k: _delete_decision(
        "proposal", task_id=task["id"], matched_task_ids=[task["id"]],
    ))
    response = _post({"message": "Delete my DSA practice task", "timezone": "UTC"})
    assert response.status_code == 200
    proposal = response.json()["task_delete_proposal"]
    assert proposal["task_id"] == task["id"]
    assert proposal["existing"]["title"] == "DSA practice"
    # Nothing deleted before confirmation.
    assert chat_env.get_task(USER_A, task["id"]) is not None

    headers = {
        "X-Task-Updated-At": proposal["expected_updated_at"],
        "Idempotency-Key": proposal["confirmation_key"],
    }
    first = _task_request("DELETE", f"/tasks/{task['id']}", None, headers)
    replay = _task_request("DELETE", f"/tasks/{task['id']}", None, headers)
    assert first.status_code == replay.status_code == 204
    assert chat_env.get_task(USER_A, task["id"]) is None
    assert chat_env.get_task(USER_A, other["id"]) is not None


def test_task_delete_ambiguous_candidates_clarify_then_follow_up_resolves(chat_env, monkeypatch):
    first = _add_task(chat_env, "DSA practice morning")
    second = _add_task(chat_env, "DSA practice evening")
    generator = __import__("unittest.mock", fromlist=["Mock"]).Mock()
    monkeypatch.setattr(chat_route, "generate_chat_reply", generator)
    response = _post({"message": "Delete my DSA practice task", "timezone": "UTC"})
    assert response.status_code == 200
    assert response.json()["task_delete_pending"] is True
    assert "task_delete_proposal" not in response.json()
    assert "more than one task" in response.json()["response"]
    generator.assert_not_called()
    assert chat_env.get_task(USER_A, first["id"]) is not None
    assert chat_env.get_task(USER_A, second["id"]) is not None

    monkeypatch.setattr(chat_route, "generate_chat_reply", lambda *_a, **_k: _delete_decision(
        "proposal", task_id=second["id"], matched_task_ids=[second["id"]],
    ))
    follow_up = _post({
        "message": "DSA practice evening",
        "history": [
            {"role": "user", "content": "Delete my DSA practice task"},
            {"role": "assistant", "content": response.json()["response"], "task_delete_pending": True},
        ],
        "timezone": "UTC",
    })
    assert follow_up.status_code == 200
    assert follow_up.json()["task_delete_proposal"]["task_id"] == second["id"]
    assert chat_env.get_task(USER_A, second["id"]) is not None


def test_pending_delete_marker_requires_immediately_preceding_assistant_turn():
    from app.schemas.chat import ChatHistoryTurn

    original = ChatHistoryTurn(role="user", content="Delete my DSA practice task")
    pending = ChatHistoryTurn(role="assistant", content="Which one?", task_delete_pending=True)
    assert pending_task_delete_request([original, pending]) == original.content
    assert pending_task_delete_request([original, ChatHistoryTurn(role="assistant", content="Another topic")]) is None
    assert pending_task_delete_request([ChatHistoryTurn(role="user", content="Tell me about DSA"), pending]) is None


def test_task_delete_route_does_not_disclose_or_accept_another_users_task(chat_env, monkeypatch):
    _add_task(chat_env, "User A task")
    foreign = _add_task(chat_env, "Private foreign task", owner=UUID("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"))
    monkeypatch.setattr(chat_route, "generate_chat_reply", lambda *_a, **_k: _delete_decision(
        "proposal", task_id=foreign["id"], matched_task_ids=[foreign["id"]],
    ))
    response = _post({"message": "Delete my User A task", "timezone": "UTC"})
    assert response.status_code == 200
    assert "task_delete_proposal" not in response.json()
    assert "couldn't safely prepare" in response.json()["response"].lower()
    assert "Private foreign task" not in response.text
    assert chat_env.get_task(UUID("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"), foreign["id"]) is not None


def test_stale_task_delete_confirmation_returns_conflict_and_keeps_task(chat_env, monkeypatch):
    from app.api.routes import tasks as task_route

    monkeypatch.setattr(task_route, "workspace_store", chat_env)
    task = _add_task(chat_env, "Study")
    chat_env.update_task(USER_A, task["id"], {"title": "Changed elsewhere"})
    response = _task_request(
        "DELETE", f"/tasks/{task['id']}", None,
        {"X-Task-Updated-At": task["updated_at"], "Idempotency-Key": "11111111-1111-4111-8111-111111111111"},
    )
    assert response.status_code == 409
    assert chat_env.get_task(USER_A, task["id"])["title"] == "Changed elsewhere"


def test_task_agenda_scope_recognizes_read_only_questions_only():
    assert task_agenda_scope("What's due today?") == "today"
    assert task_agenda_scope("Show my upcoming tasks") == "upcoming"
    assert task_agenda_scope("What do I have tomorrow?") == "upcoming"
    assert task_agenda_scope("Delete my DSA practice task") is None
    assert task_agenda_scope("Remind me to call mom tomorrow") is None
    assert task_agenda_scope("How do I plan my day?") is None


def test_task_agenda_response_uses_real_tasks_and_excludes_completed():
    now = datetime(2026, 12, 23, 12, 0, tzinfo=timezone.utc)
    tasks = [
        {"title": "Old report", "due_at": "2026-12-22T09:00:00+00:00", "status": "pending"},
        {"title": "DSA practice", "due_at": "2026-12-23T19:00:00+00:00", "status": "pending"},
        {"title": "Done thing", "due_at": "2026-12-23T08:00:00+00:00", "status": "completed"},
        {"title": "Future plan", "due_at": "2026-12-25T10:00:00+00:00", "status": "pending"},
    ]
    today = build_task_agenda_response(tasks, timezone_name="UTC", now=now, scope="today")
    assert "Old report" in today and "DSA practice" in today
    assert "Done thing" not in today and "Future plan" not in today
    upcoming = build_task_agenda_response(tasks, timezone_name="UTC", now=now, scope="upcoming")
    assert "DSA practice" in upcoming and "Future plan" in upcoming
    empty = build_task_agenda_response([], timezone_name="UTC", now=now, scope="today")
    assert "Nothing is due today" in empty


def test_task_agenda_route_answers_without_calling_the_model(chat_env, monkeypatch):
    from datetime import timedelta

    def forbidden(*_args, **_kwargs):
        raise AssertionError("agenda answers must not call the model")

    monkeypatch.setattr(chat_route, "generate_chat_reply", forbidden)
    due = datetime.now(timezone.utc) + timedelta(hours=2)
    _add_task(chat_env, "Pay electricity bill", due_at=due)
    response = _post({"message": "What's due today?", "timezone": "UTC"})
    assert response.status_code == 200
    assert "Pay electricity bill" in response.json()["response"]
