"""Phase 4B scheduler/Web Push tests.

Push delivery is always a mocked sender here — no live push service, no
real VAPID keys. Times are injected into run_reminder_tick so retry,
grace, and DST behaviour are deterministic.
"""

import asyncio
import sqlite3
from datetime import datetime, timedelta, timezone
from uuid import UUID

import httpx
import pytest

from app.api.routes import reminders as reminder_route
from app.api.routes import tasks as task_route
from app.core.config import settings
from app.core.dependencies import get_current_user
from app.core.supabase_auth import VerifiedUser
from app.main import app
from app.services import reminders as reminder_service
from app.services.reminders import PushSendError
from app.services.task_store import UserWorkspaceStore

USER_A = UUID("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")
USER_B = UUID("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb")
NOW = datetime(2026, 12, 24, 12, 0, tzinfo=timezone.utc)


def iso(value: datetime) -> str:
    return value.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")


@pytest.fixture
def store(tmp_path):
    workspace = UserWorkspaceStore(tmp_path / "workspace.sqlite3")
    workspace.initialize()
    return workspace


@pytest.fixture
def api(monkeypatch, store):
    previous = app.dependency_overrides.get(get_current_user)
    identity = {"user": VerifiedUser(USER_A, False)}
    app.dependency_overrides[get_current_user] = lambda: identity["user"]
    monkeypatch.setattr(task_route, "workspace_store", store)
    monkeypatch.setattr(reminder_route, "workspace_store", store)
    yield identity, store
    if previous is None:
        app.dependency_overrides.pop(get_current_user, None)
    else:
        app.dependency_overrides[get_current_user] = previous


def request(method: str, path: str, payload: dict | None = None) -> httpx.Response:
    async def send():
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://testserver"
        ) as client:
            return await client.request(method, f"{settings.api_prefix}{path}", json=payload)
    return asyncio.run(send())


def make_task(store, *, due: datetime | None, title="Prepare demo", user=USER_A, tz="Asia/Kolkata"):
    return store.create_task(user, {
        "title": title,
        "description": "",
        "due_at": iso(due) if due else None,
        "timezone": tz,
    })


def subscribe(store, user=USER_A, endpoint="https://push.example.com/sub/1"):
    return reminder_service.save_subscription(
        store.database_path, user,
        endpoint=endpoint, p256dh="BPublicKeyMaterialForTests0123456789abcd",
        auth="AuthSecretMaterial0123", user_agent="test",
    )


class RecordingSender:
    def __init__(self, error: PushSendError | None = None):
        self.calls = []
        self.error = error

    def __call__(self, subscription, payload, ttl_seconds):
        self.calls.append((subscription, payload, ttl_seconds))
        if self.error is not None:
            raise self.error


# ---------------------------------------------------------------- lifecycle

def test_create_task_creates_pending_reminder_with_default_lead(store):
    due = NOW + timedelta(hours=2)
    task = make_task(store, due=due)
    rows = reminder_service.list_reminders(store.database_path, USER_A)
    assert len(rows) == 1
    row = rows[0]
    assert row["status"] == "pending"
    assert row["lead_minutes"] == 60
    assert row["fire_at"] == iso(due - timedelta(minutes=60))
    assert row["dedupe_key"] == f"{task['id']}:{iso(due)}:60"


def test_task_without_due_date_has_no_reminder(store):
    make_task(store, due=None)
    assert reminder_service.list_reminders(store.database_path, USER_A) == []


def test_due_change_cancels_old_window_and_creates_new(store):
    task = make_task(store, due=NOW + timedelta(hours=2))
    new_due = NOW + timedelta(hours=5)
    store.update_task(USER_A, task["id"], {"due_at": iso(new_due)})
    rows = reminder_service.list_reminders(store.database_path, USER_A)
    by_status = {row["status"]: row for row in rows}
    assert by_status["cancelled"]["due_at"] == iso(NOW + timedelta(hours=2))
    assert by_status["pending"]["due_at"] == iso(new_due)
    assert by_status["pending"]["fire_at"] == iso(new_due - timedelta(minutes=60))


def test_clearing_due_date_cancels_reminder(store):
    task = make_task(store, due=NOW + timedelta(hours=2))
    store.update_task(USER_A, task["id"], {"due_at": None})
    rows = reminder_service.list_reminders(store.database_path, USER_A)
    assert [row["status"] for row in rows] == ["cancelled"]


def test_complete_cancels_and_reopen_resurrects_unsent_window(store):
    task = make_task(store, due=NOW + timedelta(hours=2))
    store.update_task(USER_A, task["id"], {"status": "completed"})
    assert reminder_service.list_reminders(store.database_path, USER_A)[0]["status"] == "cancelled"
    store.update_task(USER_A, task["id"], {"status": "pending"})
    rows = reminder_service.list_reminders(store.database_path, USER_A)
    assert len(rows) == 1
    assert rows[0]["status"] == "pending"


def test_delete_cancels_reminder_and_keeps_audit_row(store):
    task = make_task(store, due=NOW + timedelta(hours=2))
    assert store.delete_task(USER_A, task["id"]) is True
    rows = reminder_service.list_reminders(store.database_path, USER_A)
    assert [row["status"] for row in rows] == ["cancelled"]


def test_sent_window_is_never_resurrected_by_complete_reopen(store):
    subscribe(store)
    due = NOW + timedelta(minutes=30)  # fire_at already passed (lead 60)
    task = make_task(store, due=due)
    sender = RecordingSender()
    summary = reminder_service.run_reminder_tick(store.database_path, sender, now=NOW)
    assert summary["sent"] == 1
    store.update_task(USER_A, task["id"], {"status": "completed"})
    store.update_task(USER_A, task["id"], {"status": "pending"})
    rows = reminder_service.list_reminders(store.database_path, USER_A)
    assert [row["status"] for row in rows] == ["sent"]
    summary = reminder_service.run_reminder_tick(store.database_path, sender, now=NOW)
    assert summary["sent"] == 0
    assert len(sender.calls) == 1


def test_disabled_preferences_cancel_and_block_reminders(store):
    task = make_task(store, due=NOW + timedelta(hours=2))
    reminder_service.save_preferences(
        store.database_path, USER_A,
        reminders_enabled=False, lead_minutes=60, timezone_name="Asia/Kolkata",
    )
    assert reminder_service.list_reminders(store.database_path, USER_A)[0]["status"] == "cancelled"
    make_task(store, due=NOW + timedelta(hours=3), title="Another")
    pending = [r for r in reminder_service.list_reminders(store.database_path, USER_A)
               if r["status"] == "pending"]
    assert pending == []
    # Re-enabling resyncs open tasks.
    reminder_service.save_preferences(
        store.database_path, USER_A,
        reminders_enabled=True, lead_minutes=15, timezone_name="Asia/Kolkata",
    )
    pending = [r for r in reminder_service.list_reminders(store.database_path, USER_A)
               if r["status"] == "pending"]
    assert len(pending) == 2
    assert all(row["lead_minutes"] == 15 for row in pending)
    assert task["id"] in {row["task_id"] for row in pending}


def test_lead_change_resyncs_pending_rows_to_new_window(store):
    make_task(store, due=NOW + timedelta(days=2))
    reminder_service.save_preferences(
        store.database_path, USER_A,
        reminders_enabled=True, lead_minutes=1440, timezone_name="UTC",
    )
    rows = reminder_service.list_reminders(store.database_path, USER_A)
    pending = [row for row in rows if row["status"] == "pending"]
    cancelled = [row for row in rows if row["status"] == "cancelled"]
    assert len(pending) == 1 and pending[0]["lead_minutes"] == 1440
    assert len(cancelled) == 1 and cancelled[0]["lead_minutes"] == 60


def test_action_engine_plan_and_status_paths_sync_reminders(store):
    from uuid import uuid4
    result = store.execute_action(USER_A, {
        "kind": "task_plan",
        "summary": "Plan",
        "confirmation_key": str(uuid4()),
        "tasks": [{
            "title": "Planned", "description": "",
            "due_at": iso(NOW + timedelta(hours=3)), "timezone": "UTC",
        }],
    })
    task_id = result["tasks"][0]["id"]
    assert reminder_service.list_reminders(store.database_path, USER_A)[0]["status"] == "pending"
    store.execute_action(USER_A, {
        "kind": "task_status",
        "summary": "Complete",
        "confirmation_key": str(uuid4()),
        "task_id": task_id,
        "target_status": "completed",
        "expected_updated_at": result["tasks"][0]["updated_at"],
    })
    assert reminder_service.list_reminders(store.database_path, USER_A)[0]["status"] == "cancelled"


# ---------------------------------------------------------------- scheduler

def test_tick_delivers_once_with_shared_dedupe_tag(store):
    subscribe(store)
    due = NOW + timedelta(minutes=30)
    task = make_task(store, due=due)
    sender = RecordingSender()
    first = reminder_service.run_reminder_tick(store.database_path, sender, now=NOW)
    second = reminder_service.run_reminder_tick(store.database_path, sender, now=NOW)
    assert first["sent"] == 1 and second["sent"] == 0
    assert len(sender.calls) == 1
    _sub, payload, ttl = sender.calls[0]
    assert payload["tag"] == f"{task['id']}:{iso(due)}:60"
    assert payload["dedupeKey"] == payload["tag"]
    assert payload["url"] == "/?page=tasks"
    assert "Prepare demo" in payload["title"]
    assert 0 < ttl <= 86400
    row = reminder_service.list_reminders(store.database_path, USER_A)[0]
    assert row["status"] == "sent" and row["attempts"] == 1 and row["sent_at"] == iso(NOW)
    status = reminder_service.push_status_for_user(store.database_path, USER_A)
    assert status["last_delivery_status"] == "sent"


def test_tick_does_not_fire_before_fire_at(store):
    subscribe(store)
    make_task(store, due=NOW + timedelta(hours=3))  # fires in 2 h
    sender = RecordingSender()
    summary = reminder_service.run_reminder_tick(store.database_path, sender, now=NOW)
    assert summary["sent"] == 0 and sender.calls == []


def test_atomic_claim_second_caller_loses(store):
    subscribe(store)
    make_task(store, due=NOW + timedelta(minutes=30))
    # Simulate a competing scheduler that already claimed the row.
    with sqlite3.connect(store.database_path) as connection:
        connection.execute(
            "UPDATE nexus_task_reminders SET status = 'sent', attempts = 1"
        )
    sender = RecordingSender()
    summary = reminder_service.run_reminder_tick(store.database_path, sender, now=NOW)
    assert summary["claimed"] == 0 and sender.calls == []


def test_transient_failure_retries_with_backoff_then_missed_after_max(store):
    subscribe(store)
    make_task(store, due=NOW + timedelta(minutes=30))
    sender = RecordingSender(error=PushSendError("push_service_error", 500))

    summary = reminder_service.run_reminder_tick(store.database_path, sender, now=NOW)
    assert summary["failed"] == 1
    row = reminder_service.list_reminders(store.database_path, USER_A)[0]
    assert row["status"] == "failed" and row["attempts"] == 1
    assert row["next_attempt_at"] == iso(NOW + timedelta(seconds=60))
    assert row["last_error"] == "push_service_error"

    # Not retried before backoff expires.
    summary = reminder_service.run_reminder_tick(
        store.database_path, sender, now=NOW + timedelta(seconds=30))
    assert summary["claimed"] == 0

    summary = reminder_service.run_reminder_tick(
        store.database_path, sender, now=NOW + timedelta(seconds=61))
    assert summary["failed"] == 1
    row = reminder_service.list_reminders(store.database_path, USER_A)[0]
    assert row["attempts"] == 2
    assert row["next_attempt_at"] == iso(NOW + timedelta(seconds=61 + 300))

    summary = reminder_service.run_reminder_tick(
        store.database_path, sender, now=NOW + timedelta(seconds=362))
    assert summary["missed"] == 1
    row = reminder_service.list_reminders(store.database_path, USER_A)[0]
    assert row["status"] == "missed" and row["attempts"] == 3
    assert len(sender.calls) == 3


def test_retry_can_succeed_after_transient_failure(store):
    subscribe(store)
    make_task(store, due=NOW + timedelta(minutes=30))
    failing = RecordingSender(error=PushSendError("push_service_error", 503))
    reminder_service.run_reminder_tick(store.database_path, failing, now=NOW)
    working = RecordingSender()
    summary = reminder_service.run_reminder_tick(
        store.database_path, working, now=NOW + timedelta(seconds=61))
    assert summary["sent"] == 1
    row = reminder_service.list_reminders(store.database_path, USER_A)[0]
    assert row["status"] == "sent" and row["attempts"] == 2 and row["last_error"] is None


def test_beyond_grace_marked_missed_without_sending(store):
    subscribe(store)
    # fire_at = due - 60m; 25 h past fire_at is beyond the 24 h grace.
    make_task(store, due=NOW - timedelta(hours=24))
    sender = RecordingSender()
    summary = reminder_service.run_reminder_tick(store.database_path, sender, now=NOW)
    assert summary["missed"] == 1 and sender.calls == []
    row = reminder_service.list_reminders(store.database_path, USER_A)[0]
    assert row["status"] == "missed" and row["last_error"] == "grace_window_passed"


def test_within_grace_after_due_delivers_labelled_missed(store):
    subscribe(store)
    make_task(store, due=NOW - timedelta(hours=2))  # restart-recovery case
    sender = RecordingSender()
    summary = reminder_service.run_reminder_tick(store.database_path, sender, now=NOW)
    assert summary["sent"] == 1
    payload = sender.calls[0][1]
    assert payload["title"].startswith("Missed reminder: ")


def test_no_subscription_defers_without_burning_attempts_then_delivers(store):
    make_task(store, due=NOW + timedelta(minutes=30))
    sender = RecordingSender()
    summary = reminder_service.run_reminder_tick(store.database_path, sender, now=NOW)
    assert summary["deferred"] == 1 and sender.calls == []
    row = reminder_service.list_reminders(store.database_path, USER_A)[0]
    assert row["status"] == "pending" and row["attempts"] == 0
    assert row["last_error"] == "no_push_subscription"
    # User enables push within the grace window: next tick delivers.
    subscribe(store)
    summary = reminder_service.run_reminder_tick(
        store.database_path, sender, now=NOW + timedelta(minutes=16))
    assert summary["sent"] == 1


def test_push_not_configured_defers_and_never_claims_sent(store):
    subscribe(store)
    make_task(store, due=NOW + timedelta(minutes=30))
    summary = reminder_service.run_reminder_tick(store.database_path, None, now=NOW)
    assert summary["deferred"] == 1 and summary["sent"] == 0
    row = reminder_service.list_reminders(store.database_path, USER_A)[0]
    assert row["status"] == "pending" and row["last_error"] == "push_not_configured"


def test_gone_subscription_deleted_on_410(store):
    subscribe(store)
    make_task(store, due=NOW + timedelta(minutes=30))
    sender = RecordingSender(error=PushSendError("subscription_gone", 410))
    reminder_service.run_reminder_tick(store.database_path, sender, now=NOW)
    assert reminder_service.list_subscriptions(store.database_path, USER_A) == []
    row = reminder_service.list_reminders(store.database_path, USER_A)[0]
    assert row["status"] == "failed" and row["last_error"] == "subscription_gone"


def test_one_working_subscription_is_enough(store):
    subscribe(store, endpoint="https://push.example.com/sub/dead")
    subscribe(store, endpoint="https://push.example.com/sub/live")

    def sender(subscription, payload, ttl):
        if subscription["endpoint"].endswith("/dead"):
            raise PushSendError("subscription_gone", 404)

    make_task(store, due=NOW + timedelta(minutes=30))
    summary = reminder_service.run_reminder_tick(store.database_path, sender, now=NOW)
    assert summary["sent"] == 1
    remaining = reminder_service.list_subscriptions(store.database_path, USER_A)
    assert [s["endpoint"] for s in remaining] == ["https://push.example.com/sub/live"]


def test_tick_cancels_reminder_for_task_completed_behind_its_back(store):
    subscribe(store)
    task = make_task(store, due=NOW + timedelta(minutes=30))
    with sqlite3.connect(store.database_path) as connection:
        connection.execute(
            "UPDATE nexus_tasks SET status = 'completed' WHERE task_id = ?", (task["id"],))
    sender = RecordingSender()
    summary = reminder_service.run_reminder_tick(store.database_path, sender, now=NOW)
    assert summary["cancelled"] == 1 and sender.calls == []


def test_dst_spring_forward_fire_at_is_utc_arithmetic_and_label_uses_edt(store):
    subscribe(store)
    # 2026-03-08: America/New_York springs forward 02:00 -> 03:00.
    # Due 03:30 EDT = 07:30 UTC; lead 60m -> fire 06:30 UTC (01:30 EST wall).
    task = store.create_task(USER_A, {
        "title": "DST task", "description": "",
        "due_at": "2026-03-08T03:30:00-04:00", "timezone": "America/New_York",
    })
    row = reminder_service.list_reminders(store.database_path, USER_A)[0]
    assert task["due_at"] == "2026-03-08T07:30:00Z"
    assert row["fire_at"] == "2026-03-08T06:30:00Z"
    sender = RecordingSender()
    tick_now = datetime(2026, 3, 8, 6, 30, tzinfo=timezone.utc)
    summary = reminder_service.run_reminder_tick(store.database_path, sender, now=tick_now)
    assert summary["sent"] == 1
    assert "03:30 AM (America/New_York)" in sender.calls[0][1]["body"]


def test_dst_fall_back_label_uses_correct_offset_side(store):
    # 2026-11-01 01:30 occurs twice; the -05:00 (EST) occurrence is 06:30 UTC.
    label = reminder_service.format_due_label(
        "2026-11-01T06:30:00Z", "America/New_York")
    assert "01:30 AM" in label
    fire = reminder_service.compute_fire_at("2026-11-01T06:30:00Z", 60)
    assert fire == "2026-11-01T05:30:00Z"


# ------------------------------------------------------------------- API

def test_preferences_api_defaults_then_sync_round_trip(api):
    response = request("GET", "/reminders/preferences")
    assert response.status_code == 200
    assert response.json() == {
        "reminders_enabled": True, "lead_minutes": 60,
        "timezone": "UTC", "synced": False,
    }
    response = request("PUT", "/reminders/preferences", {
        "reminders_enabled": True, "lead_minutes": 15, "timezone": "Asia/Kolkata",
    })
    assert response.status_code == 200
    assert response.json()["synced"] is True
    assert response.json()["lead_minutes"] == 15
    assert request("GET", "/reminders/preferences").json()["lead_minutes"] == 15


def test_preferences_api_rejects_invalid_lead_and_owner_field(api):
    assert request("PUT", "/reminders/preferences", {
        "reminders_enabled": True, "lead_minutes": 30, "timezone": "UTC",
    }).status_code == 422
    assert request("PUT", "/reminders/preferences", {
        "reminders_enabled": True, "lead_minutes": 15, "timezone": "UTC",
        "owner_user_id": str(USER_B),
    }).status_code == 422


def test_preferences_and_subscriptions_isolated_between_users(api):
    identity, store = api
    request("PUT", "/reminders/preferences", {
        "reminders_enabled": False, "lead_minutes": 1440, "timezone": "Asia/Kolkata",
    })
    created = request("POST", "/push/subscriptions", {
        "endpoint": "https://push.example.com/sub/a",
        "keys": {"p256dh": "BPublicKeyMaterialForTests0123456789abcd",
                 "auth": "AuthSecretMaterial0123"},
        "user_agent": "test",
    })
    assert created.status_code == 201
    assert created.json() == {"subscribed": True, "subscription_count": 1}

    identity["user"] = VerifiedUser(USER_B, False)
    prefs = request("GET", "/reminders/preferences").json()
    assert prefs["synced"] is False and prefs["reminders_enabled"] is True
    status = request("GET", "/push/status").json()
    assert status["subscription_count"] == 0
    # B cannot delete A's subscription.
    assert request("DELETE", "/push/subscriptions", {
        "endpoint": "https://push.example.com/sub/a",
    }).status_code == 204
    assert len(reminder_service.list_subscriptions(store.database_path, USER_A)) == 1

    identity["user"] = VerifiedUser(USER_A, False)
    assert request("DELETE", "/push/subscriptions", {
        "endpoint": "https://push.example.com/sub/a",
    }).status_code == 204
    assert reminder_service.list_subscriptions(store.database_path, USER_A) == []


def test_subscription_endpoint_transfers_on_account_switch(api):
    identity, store = api
    payload = {
        "endpoint": "https://push.example.com/sub/shared",
        "keys": {"p256dh": "BPublicKeyMaterialForTests0123456789abcd",
                 "auth": "AuthSecretMaterial0123"},
    }
    assert request("POST", "/push/subscriptions", payload).status_code == 201
    identity["user"] = VerifiedUser(USER_B, False)
    assert request("POST", "/push/subscriptions", payload).status_code == 201
    assert reminder_service.list_subscriptions(store.database_path, USER_A) == []
    assert len(reminder_service.list_subscriptions(store.database_path, USER_B)) == 1


def test_subscription_validation_rejects_http_endpoint_and_bad_keys(api):
    assert request("POST", "/push/subscriptions", {
        "endpoint": "http://push.example.com/sub/a",
        "keys": {"p256dh": "BPublicKeyMaterialForTests0123456789abcd",
                 "auth": "AuthSecretMaterial0123"},
    }).status_code == 422
    assert request("POST", "/push/subscriptions", {
        "endpoint": "https://push.example.com/sub/a",
        "keys": {"p256dh": "not base64!!", "auth": "AuthSecretMaterial0123"},
    }).status_code == 422


def test_push_status_honest_when_vapid_not_configured(api, monkeypatch):
    monkeypatch.setattr(reminder_route, "push_configured", lambda: False)
    status = request("GET", "/push/status").json()
    assert status["configured"] is False
    assert status["public_key"] is None
    assert status["subscription_count"] == 0
    assert status["last_delivery_status"] is None


def test_test_push_requires_configuration_and_subscription(api, monkeypatch):
    monkeypatch.setattr(reminder_route, "get_push_sender", lambda: None)
    response = request("POST", "/push/test")
    assert response.status_code == 409
    assert "not configured" in response.json()["detail"]

    sender = RecordingSender()
    monkeypatch.setattr(reminder_route, "get_push_sender", lambda: sender)
    response = request("POST", "/push/test")
    assert response.status_code == 409
    assert "Enable push" in response.json()["detail"]
    assert sender.calls == []


def test_test_push_sends_only_to_callers_subscriptions(api, monkeypatch):
    identity, store = api
    subscribe(store, user=USER_A, endpoint="https://push.example.com/sub/a")
    subscribe(store, user=USER_B, endpoint="https://push.example.com/sub/b")
    sender = RecordingSender()
    monkeypatch.setattr(reminder_route, "get_push_sender", lambda: sender)
    response = request("POST", "/push/test")
    assert response.status_code == 200
    assert response.json() == {
        "sent": 1, "failed": 0, "removed": 0, "subscription_count": 1,
    }
    assert [call[0]["endpoint"] for call in sender.calls] == [
        "https://push.example.com/sub/a"
    ]
    assert sender.calls[0][1]["title"] == "NEXUS test notification"
    status = reminder_service.push_status_for_user(store.database_path, USER_A)
    assert status["last_delivery_status"] == "sent"


def test_reminder_endpoints_require_authentication(api):
    previous = app.dependency_overrides.pop(get_current_user, None)
    try:
        assert request("GET", "/reminders/preferences").status_code == 401
        assert request("GET", "/push/status").status_code == 401
        assert request("POST", "/push/test").status_code == 401
    finally:
        if previous is not None:
            app.dependency_overrides[get_current_user] = previous
