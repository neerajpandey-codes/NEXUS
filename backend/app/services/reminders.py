"""Phase 4B server-side task reminders: records, lifecycle, scheduler tick.

Design (docs/NEXUS_PHASE4B_SCHEDULER_PLAN.md): additive tables in the same
SQLite database as tasks, an in-process asyncio scheduler polling every
30 s, atomic claim-by-UPDATE for exactly-once visible delivery, Web Push
for closed-tab delivery, 24 h missed-reminder grace, and the same dedupe
key shape as the Phase 4A in-tab notifications
(``task_id:due_at:lead_minutes``) so the two paths collapse instead of
double-notifying.

Honest limits: delivery is only as reliable as the process running this
loop. A sleeping free-tier instance cannot fire on time; pending rows are
delivered at next wake within the grace window and marked missed after
it. Nothing here guarantees closed-app delivery.
"""

from __future__ import annotations

import asyncio
import logging
import sqlite3
from datetime import datetime, timedelta, timezone
from pathlib import Path
from uuid import UUID, uuid4
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

logger = logging.getLogger(__name__)

ALLOWED_LEAD_MINUTES = (15, 60, 1440)
DEFAULT_REMINDERS_ENABLED = True
DEFAULT_LEAD_MINUTES = 60
DEFAULT_TIMEZONE = "UTC"

SCHEDULER_TICK_SECONDS = 30
SCHEDULER_BATCH_LIMIT = 100
MISSED_GRACE = timedelta(hours=24)
MAX_DELIVERY_ATTEMPTS = 3
# Backoff after attempt 1, 2, 3 (the third failure exhausts retries).
RETRY_BACKOFF_SECONDS = (60, 300, 900)
# When there is nowhere to deliver yet (no subscription / push not
# configured) re-check periodically instead of burning delivery attempts,
# so enabling push within the grace window still delivers.
DEFER_SECONDS = 15 * 60


class PushSendError(Exception):
    """One push delivery attempt failed.

    ``status_code`` is the push service HTTP status when known (404/410
    mean the subscription is gone and must be deleted); ``category`` is a
    short machine-readable reason safe to store and show in Settings.
    """

    def __init__(self, category: str, status_code: int | None = None) -> None:
        super().__init__(category)
        self.category = category
        self.status_code = status_code

    @property
    def subscription_gone(self) -> bool:
        return self.status_code in {404, 410}


# --------------------------------------------------------------------------
# Time helpers. All stored instants are UTC ISO text with a Z suffix, the
# same format task_store writes for due_at, so text comparison is also
# chronological comparison.
# --------------------------------------------------------------------------

def _format_utc(value: datetime) -> str:
    return value.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")


def _parse_utc(value: str) -> datetime:
    parsed = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return parsed.astimezone(timezone.utc)


def _now() -> datetime:
    return datetime.now(timezone.utc)


def dedupe_key(task_id: str, due_at: str, lead_minutes: int) -> str:
    """Shared with Phase 4A (src/lib/taskReminders.js reminderNotificationKey)."""
    return f"{task_id}:{due_at}:{lead_minutes}"


def compute_fire_at(due_at: str, lead_minutes: int) -> str:
    """fire_at = due_at - lead, pure UTC arithmetic (DST-immune)."""
    return _format_utc(_parse_utc(due_at) - timedelta(minutes=lead_minutes))


def format_due_label(due_at: str, timezone_name: str | None) -> str:
    """Human due label in the task's timezone; display only, never scheduling."""
    instant = _parse_utc(due_at)
    zone = timezone.utc
    label = "UTC"
    if timezone_name:
        try:
            zone = ZoneInfo(timezone_name)
            label = timezone_name
        except (ZoneInfoNotFoundError, ValueError):
            zone, label = timezone.utc, "UTC"
    local = instant.astimezone(zone)
    return f"{local.strftime('%d %b %Y, %I:%M %p')} ({label})"


# --------------------------------------------------------------------------
# Schema (additive only; created inside task_store.initialize's transaction
# and lazily by every entry point here so older databases upgrade in place).
# --------------------------------------------------------------------------

def ensure_reminder_tables(connection: sqlite3.Connection) -> None:
    connection.execute(
        """CREATE TABLE IF NOT EXISTS nexus_user_preferences (
            owner_user_id TEXT PRIMARY KEY,
            reminders_enabled INTEGER NOT NULL DEFAULT 1
                CHECK(reminders_enabled IN (0, 1)),
            lead_minutes INTEGER NOT NULL DEFAULT 60
                CHECK(lead_minutes IN (15, 60, 1440)),
            timezone TEXT NOT NULL DEFAULT 'UTC',
            last_delivery_status TEXT,
            last_delivery_at TEXT,
            last_delivery_error TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        )"""
    )
    # No FOREIGN KEY on task_id: reminder rows are the delivery audit trail
    # and must survive task deletion as 'cancelled' rows.
    connection.execute(
        """CREATE TABLE IF NOT EXISTS nexus_task_reminders (
            reminder_id TEXT PRIMARY KEY,
            owner_user_id TEXT NOT NULL,
            task_id TEXT NOT NULL,
            fire_at TEXT NOT NULL,
            due_at TEXT NOT NULL,
            lead_minutes INTEGER NOT NULL CHECK(lead_minutes IN (15, 60, 1440)),
            status TEXT NOT NULL DEFAULT 'pending'
                CHECK(status IN ('pending', 'sent', 'missed', 'cancelled', 'failed')),
            dedupe_key TEXT NOT NULL UNIQUE,
            attempts INTEGER NOT NULL DEFAULT 0,
            next_attempt_at TEXT,
            last_error TEXT,
            sent_at TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        )"""
    )
    connection.execute(
        "CREATE INDEX IF NOT EXISTS nexus_task_reminders_due "
        "ON nexus_task_reminders(status, fire_at)"
    )
    connection.execute(
        "CREATE INDEX IF NOT EXISTS nexus_task_reminders_owner_task "
        "ON nexus_task_reminders(owner_user_id, task_id, status)"
    )
    connection.execute(
        """CREATE TABLE IF NOT EXISTS nexus_push_subscriptions (
            subscription_id TEXT PRIMARY KEY,
            owner_user_id TEXT NOT NULL,
            endpoint TEXT NOT NULL UNIQUE,
            p256dh TEXT NOT NULL,
            auth TEXT NOT NULL,
            user_agent TEXT NOT NULL DEFAULT '',
            created_at TEXT NOT NULL,
            last_seen_at TEXT NOT NULL
        )"""
    )
    connection.execute(
        "CREATE INDEX IF NOT EXISTS nexus_push_subscriptions_owner "
        "ON nexus_push_subscriptions(owner_user_id)"
    )


def _connect(database_path: Path | str) -> sqlite3.Connection:
    connection = sqlite3.connect(Path(database_path).expanduser().resolve(), timeout=15)
    connection.row_factory = sqlite3.Row
    connection.execute("PRAGMA busy_timeout = 15000")
    return connection


def _owner(user_id: str | UUID) -> str:
    return str(UUID(str(user_id)))


# --------------------------------------------------------------------------
# Preferences
# --------------------------------------------------------------------------

def _preferences_from_row(row: sqlite3.Row | None) -> dict:
    if row is None:
        return {
            "reminders_enabled": DEFAULT_REMINDERS_ENABLED,
            "lead_minutes": DEFAULT_LEAD_MINUTES,
            "timezone": DEFAULT_TIMEZONE,
            "synced": False,
        }
    return {
        "reminders_enabled": bool(row["reminders_enabled"]),
        "lead_minutes": int(row["lead_minutes"]),
        "timezone": row["timezone"],
        "synced": True,
    }


def _read_preferences(connection: sqlite3.Connection, owner: str) -> dict:
    row = connection.execute(
        "SELECT * FROM nexus_user_preferences WHERE owner_user_id = ?", (owner,)
    ).fetchone()
    return _preferences_from_row(row)


def get_preferences(database_path: Path | str, user_id: str | UUID) -> dict:
    owner = _owner(user_id)
    with _connect(database_path) as connection:
        ensure_reminder_tables(connection)
        return _read_preferences(connection, owner)


def save_preferences(
    database_path: Path | str,
    user_id: str | UUID,
    *,
    reminders_enabled: bool,
    lead_minutes: int,
    timezone_name: str,
) -> dict:
    """Upsert preferences and resync every open task's reminder row.

    A lead/enabled change cancels pending rows for the old window and
    creates rows for the new one, in the same transaction.
    """
    if lead_minutes not in ALLOWED_LEAD_MINUTES:
        raise ValueError("Unsupported reminder lead time.")
    owner = _owner(user_id)
    now = _format_utc(_now())
    with _connect(database_path) as connection:
        ensure_reminder_tables(connection)
        connection.execute("BEGIN IMMEDIATE")
        connection.execute(
            """INSERT INTO nexus_user_preferences
               (owner_user_id, reminders_enabled, lead_minutes, timezone, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?)
               ON CONFLICT(owner_user_id) DO UPDATE SET
                   reminders_enabled = excluded.reminders_enabled,
                   lead_minutes = excluded.lead_minutes,
                   timezone = excluded.timezone,
                   updated_at = excluded.updated_at""",
            (owner, 1 if reminders_enabled else 0, lead_minutes, timezone_name, now, now),
        )
        tasks = connection.execute(
            "SELECT * FROM nexus_tasks WHERE owner_user_id = ? AND status = 'pending'",
            (owner,),
        ).fetchall()
        for task in tasks:
            sync_reminder_for_task(connection, owner, dict(task), now=now)
        return _read_preferences(connection, owner)


def _record_last_delivery(
    connection: sqlite3.Connection, owner: str, status: str, error: str | None, at: str
) -> None:
    connection.execute(
        """INSERT INTO nexus_user_preferences
           (owner_user_id, reminders_enabled, lead_minutes, timezone,
            last_delivery_status, last_delivery_at, last_delivery_error,
            created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(owner_user_id) DO UPDATE SET
               last_delivery_status = excluded.last_delivery_status,
               last_delivery_at = excluded.last_delivery_at,
               last_delivery_error = excluded.last_delivery_error,
               updated_at = excluded.updated_at""",
        (
            owner,
            1 if DEFAULT_REMINDERS_ENABLED else 0,
            DEFAULT_LEAD_MINUTES,
            DEFAULT_TIMEZONE,
            status,
            at,
            error,
            at,
            at,
        ),
    )


def record_last_delivery(
    database_path: Path | str, user_id: str | UUID, status: str, error: str | None
) -> None:
    owner = _owner(user_id)
    with _connect(database_path) as connection:
        ensure_reminder_tables(connection)
        connection.execute("BEGIN IMMEDIATE")
        _record_last_delivery(connection, owner, status, error, _format_utc(_now()))


# --------------------------------------------------------------------------
# Reminder lifecycle. sync_reminder_for_task runs inside the caller's
# transaction (task create/update/complete/reopen/plan) so a task change
# and its reminder change commit or roll back together.
# --------------------------------------------------------------------------

def sync_reminder_for_task(
    connection: sqlite3.Connection, owner: str, task: dict, *, now: str | None = None
) -> None:
    """Make pending reminder rows match the task's current schedule.

    Old windows are cancelled, never edited, keeping the audit trail
    honest. A window already delivered ('sent') is never resurrected, so
    completing and reopening a task cannot re-notify the same window.
    """
    ensure_reminder_tables(connection)
    now = now or _format_utc(_now())
    task_id = str(task["task_id"] if "task_id" in task else task["id"])
    preferences = _read_preferences(connection, owner)
    due_at = task.get("due_at")
    eligible = (
        preferences["reminders_enabled"]
        and task.get("status", "pending") == "pending"
        and bool(due_at)
    )
    if not eligible:
        connection.execute(
            "UPDATE nexus_task_reminders SET status = 'cancelled', updated_at = ? "
            "WHERE owner_user_id = ? AND task_id = ? AND status IN ('pending', 'failed')",
            (now, owner, task_id),
        )
        return
    lead = preferences["lead_minutes"]
    key = dedupe_key(task_id, due_at, lead)
    connection.execute(
        "UPDATE nexus_task_reminders SET status = 'cancelled', updated_at = ? "
        "WHERE owner_user_id = ? AND task_id = ? AND status IN ('pending', 'failed') "
        "AND dedupe_key != ?",
        (now, owner, task_id, key),
    )
    existing = connection.execute(
        "SELECT status FROM nexus_task_reminders WHERE dedupe_key = ?", (key,)
    ).fetchone()
    if existing is None:
        connection.execute(
            """INSERT INTO nexus_task_reminders
               (reminder_id, owner_user_id, task_id, fire_at, due_at, lead_minutes,
                status, dedupe_key, attempts, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, 0, ?, ?)""",
            (
                str(uuid4()), owner, task_id, compute_fire_at(due_at, lead),
                due_at, lead, key, now, now,
            ),
        )
    elif existing["status"] in {"cancelled", "missed"}:
        # Reopened/rescheduled back into a window that never delivered.
        # The tick still applies the grace rule before notifying.
        connection.execute(
            "UPDATE nexus_task_reminders SET status = 'pending', attempts = 0, "
            "next_attempt_at = NULL, last_error = NULL, updated_at = ? "
            "WHERE dedupe_key = ?",
            (now, key),
        )
    # 'pending'/'failed' already scheduled; 'sent' already delivered.


def cancel_reminders_for_task(
    connection: sqlite3.Connection, owner: str, task_id: str, *, now: str | None = None
) -> None:
    ensure_reminder_tables(connection)
    connection.execute(
        "UPDATE nexus_task_reminders SET status = 'cancelled', updated_at = ? "
        "WHERE owner_user_id = ? AND task_id = ? AND status IN ('pending', 'failed')",
        (now or _format_utc(_now()), owner, str(task_id)),
    )


def list_reminders(database_path: Path | str, user_id: str | UUID) -> list[dict]:
    """Owner-scoped reminder rows (diagnostics/tests; not an API surface)."""
    owner = _owner(user_id)
    with _connect(database_path) as connection:
        ensure_reminder_tables(connection)
        rows = connection.execute(
            "SELECT * FROM nexus_task_reminders WHERE owner_user_id = ? "
            "ORDER BY created_at, reminder_id",
            (owner,),
        ).fetchall()
    return [dict(row) for row in rows]


# --------------------------------------------------------------------------
# Push subscriptions. An endpoint belongs to exactly one owner; presenting
# the same endpoint while signed in as another account (shared browser,
# account switch) transfers it to the current verified owner.
# --------------------------------------------------------------------------

def save_subscription(
    database_path: Path | str,
    user_id: str | UUID,
    *,
    endpoint: str,
    p256dh: str,
    auth: str,
    user_agent: str = "",
) -> dict:
    owner = _owner(user_id)
    now = _format_utc(_now())
    with _connect(database_path) as connection:
        ensure_reminder_tables(connection)
        connection.execute("BEGIN IMMEDIATE")
        connection.execute(
            """INSERT INTO nexus_push_subscriptions
               (subscription_id, owner_user_id, endpoint, p256dh, auth,
                user_agent, created_at, last_seen_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT(endpoint) DO UPDATE SET
                   owner_user_id = excluded.owner_user_id,
                   p256dh = excluded.p256dh,
                   auth = excluded.auth,
                   user_agent = excluded.user_agent,
                   last_seen_at = excluded.last_seen_at""",
            (str(uuid4()), owner, endpoint, p256dh, auth, user_agent[:300], now, now),
        )
        row = connection.execute(
            "SELECT subscription_id, created_at, last_seen_at FROM nexus_push_subscriptions "
            "WHERE endpoint = ? AND owner_user_id = ?",
            (endpoint, owner),
        ).fetchone()
    return dict(row)


def delete_subscription(database_path: Path | str, user_id: str | UUID, endpoint: str) -> bool:
    """Delete only the caller's own subscription; False if not theirs."""
    owner = _owner(user_id)
    with _connect(database_path) as connection:
        ensure_reminder_tables(connection)
        connection.execute("BEGIN IMMEDIATE")
        deleted = connection.execute(
            "DELETE FROM nexus_push_subscriptions WHERE endpoint = ? AND owner_user_id = ?",
            (endpoint, owner),
        ).rowcount
    return deleted == 1


def list_subscriptions(database_path: Path | str, user_id: str | UUID) -> list[dict]:
    owner = _owner(user_id)
    with _connect(database_path) as connection:
        ensure_reminder_tables(connection)
        rows = connection.execute(
            "SELECT * FROM nexus_push_subscriptions WHERE owner_user_id = ? "
            "ORDER BY created_at, subscription_id",
            (owner,),
        ).fetchall()
    return [dict(row) for row in rows]


def push_status_for_user(database_path: Path | str, user_id: str | UUID) -> dict:
    owner = _owner(user_id)
    with _connect(database_path) as connection:
        ensure_reminder_tables(connection)
        count = connection.execute(
            "SELECT COUNT(*) FROM nexus_push_subscriptions WHERE owner_user_id = ?",
            (owner,),
        ).fetchone()[0]
        row = connection.execute(
            "SELECT last_delivery_status, last_delivery_at, last_delivery_error "
            "FROM nexus_user_preferences WHERE owner_user_id = ?",
            (owner,),
        ).fetchone()
    return {
        "subscription_count": int(count),
        "last_delivery_status": row["last_delivery_status"] if row else None,
        "last_delivery_at": row["last_delivery_at"] if row else None,
        "last_delivery_error": row["last_delivery_error"] if row else None,
    }


# --------------------------------------------------------------------------
# Delivery + scheduler tick.
# sender(subscription, payload, ttl_seconds) -> None, raising PushSendError.
# sender=None means push is not configured on this server.
# --------------------------------------------------------------------------

def build_reminder_payload(task: dict, reminder: dict, *, now: datetime) -> dict:
    due_at = reminder["due_at"]
    # fire_at passed by more than the lead window <=> the due time itself
    # has passed: label it a missed reminder instead of pretending on time.
    missed = now > _parse_utc(due_at)
    title = task["title"]
    return {
        "title": f"Missed reminder: {title}" if missed else f"NEXUS reminder: {title}",
        "body": f"Due {format_due_label(due_at, task.get('timezone'))}. Open My Tasks to review.",
        "tag": reminder["dedupe_key"],
        "dedupeKey": reminder["dedupe_key"],
        "taskId": reminder["task_id"],
        "dueAt": due_at,
        "url": "/?page=tasks",
    }


def _deliver_to_subscriptions(
    connection: sqlite3.Connection,
    owner: str,
    subscriptions: list[sqlite3.Row],
    payload: dict,
    ttl_seconds: int,
    sender,
) -> tuple[int, int, str | None]:
    """Send to every subscription. Returns (delivered, removed, last_error)."""
    delivered = 0
    removed = 0
    last_error: str | None = None
    for subscription in subscriptions:
        try:
            sender(dict(subscription), payload, ttl_seconds)
            delivered += 1
        except PushSendError as error:
            last_error = error.category
            if error.subscription_gone:
                connection.execute(
                    "DELETE FROM nexus_push_subscriptions "
                    "WHERE endpoint = ? AND owner_user_id = ?",
                    (subscription["endpoint"], owner),
                )
                removed += 1
        except Exception:  # sender bug / network stack: treat as transient
            last_error = "push_send_failed"
            logger.exception("reminder_push_send_unexpected owner=%s", owner)
    return delivered, removed, last_error


def run_reminder_tick(
    database_path: Path | str,
    sender,
    *,
    now: datetime | None = None,
    batch_limit: int = SCHEDULER_BATCH_LIMIT,
) -> dict:
    """One scheduler pass. Safe to call concurrently: the atomic claim
    UPDATE means only one caller delivers a given reminder window."""
    now = (now or _now()).astimezone(timezone.utc)
    now_text = _format_utc(now)
    grace_cutoff = _format_utc(now - MISSED_GRACE)
    summary = {"claimed": 0, "sent": 0, "failed": 0, "missed": 0, "cancelled": 0, "deferred": 0}
    with _connect(database_path) as connection:
        ensure_reminder_tables(connection)
        candidates = connection.execute(
            """SELECT * FROM nexus_task_reminders
               WHERE status IN ('pending', 'failed') AND fire_at <= ?
                 AND (next_attempt_at IS NULL OR next_attempt_at <= ? OR fire_at < ?)
               ORDER BY fire_at, reminder_id LIMIT ?""",
            (now_text, now_text, grace_cutoff, max(1, batch_limit)),
        ).fetchall()
        for candidate in candidates:
            reminder = dict(candidate)
            owner = reminder["owner_user_id"]
            task_row = connection.execute(
                "SELECT * FROM nexus_tasks WHERE owner_user_id = ? AND task_id = ?",
                (owner, reminder["task_id"]),
            ).fetchone()
            if task_row is None or task_row["status"] != "pending" or not task_row["due_at"]:
                # Deleted/completed after scheduling (lifecycle normally
                # cancels first; this is the restart/race backstop).
                connection.execute(
                    "UPDATE nexus_task_reminders SET status = 'cancelled', updated_at = ? "
                    "WHERE reminder_id = ? AND status IN ('pending', 'failed')",
                    (now_text, reminder["reminder_id"]),
                )
                summary["cancelled"] += 1
                continue
            if reminder["fire_at"] < grace_cutoff:
                connection.execute(
                    "UPDATE nexus_task_reminders SET status = 'missed', "
                    "last_error = 'grace_window_passed', updated_at = ? "
                    "WHERE reminder_id = ? AND status IN ('pending', 'failed')",
                    (now_text, reminder["reminder_id"]),
                )
                _record_last_delivery(connection, owner, "missed", "grace_window_passed", now_text)
                summary["missed"] += 1
                continue
            subscriptions = connection.execute(
                "SELECT * FROM nexus_push_subscriptions WHERE owner_user_id = ?",
                (owner,),
            ).fetchall()
            if sender is None or not subscriptions:
                # Nowhere to deliver yet. Defer without burning an attempt;
                # the grace rule above still bounds how long this can wait.
                reason = "push_not_configured" if sender is None else "no_push_subscription"
                connection.execute(
                    "UPDATE nexus_task_reminders SET next_attempt_at = ?, "
                    "last_error = ?, updated_at = ? "
                    "WHERE reminder_id = ? AND status IN ('pending', 'failed')",
                    (
                        _format_utc(now + timedelta(seconds=DEFER_SECONDS)),
                        reason,
                        now_text,
                        reminder["reminder_id"],
                    ),
                )
                summary["deferred"] += 1
                continue
            # Atomic claim: only the caller whose UPDATE flips the row out
            # of pending/failed delivers it. attempts counts claims.
            claimed = connection.execute(
                "UPDATE nexus_task_reminders SET status = 'sent', sent_at = ?, "
                "attempts = attempts + 1, next_attempt_at = NULL, updated_at = ? "
                "WHERE reminder_id = ? AND status IN ('pending', 'failed') "
                "AND (next_attempt_at IS NULL OR next_attempt_at <= ?)",
                (now_text, now_text, reminder["reminder_id"], now_text),
            ).rowcount
            if claimed != 1:
                continue
            summary["claimed"] += 1
            attempts = int(reminder["attempts"]) + 1
            payload = build_reminder_payload(dict(task_row), reminder, now=now)
            ttl = int(max(60, min(86400, (_parse_utc(reminder["due_at"]) + MISSED_GRACE - now).total_seconds())))
            delivered, _removed, last_error = _deliver_to_subscriptions(
                connection, owner, subscriptions, payload, ttl, sender
            )
            if delivered:
                connection.execute(
                    "UPDATE nexus_task_reminders SET last_error = NULL, updated_at = ? "
                    "WHERE reminder_id = ?",
                    (now_text, reminder["reminder_id"]),
                )
                _record_last_delivery(connection, owner, "sent", None, now_text)
                summary["sent"] += 1
                logger.info(
                    "reminder_delivery reminder_id=%s status=sent attempts=%s",
                    reminder["reminder_id"], attempts,
                )
            elif attempts >= MAX_DELIVERY_ATTEMPTS:
                connection.execute(
                    "UPDATE nexus_task_reminders SET status = 'missed', sent_at = NULL, "
                    "last_error = ?, updated_at = ? WHERE reminder_id = ?",
                    (last_error or "push_send_failed", now_text, reminder["reminder_id"]),
                )
                _record_last_delivery(
                    connection, owner, "missed", last_error or "push_send_failed", now_text
                )
                summary["missed"] += 1
                logger.info(
                    "reminder_delivery reminder_id=%s status=missed attempts=%s error=%s",
                    reminder["reminder_id"], attempts, last_error,
                )
            else:
                backoff = RETRY_BACKOFF_SECONDS[min(attempts - 1, len(RETRY_BACKOFF_SECONDS) - 1)]
                connection.execute(
                    "UPDATE nexus_task_reminders SET status = 'failed', sent_at = NULL, "
                    "next_attempt_at = ?, last_error = ?, updated_at = ? "
                    "WHERE reminder_id = ?",
                    (
                        _format_utc(now + timedelta(seconds=backoff)),
                        last_error or "push_send_failed",
                        now_text,
                        reminder["reminder_id"],
                    ),
                )
                _record_last_delivery(
                    connection, owner, "failed", last_error or "push_send_failed", now_text
                )
                summary["failed"] += 1
                logger.info(
                    "reminder_delivery reminder_id=%s status=failed attempts=%s error=%s",
                    reminder["reminder_id"], attempts, last_error,
                )
        connection.commit()
    return summary


def send_test_notification(database_path: Path | str, user_id: str | UUID, sender) -> dict:
    """Deliver a test push to the caller's own subscriptions only."""
    owner = _owner(user_id)
    payload = {
        "title": "NEXUS test notification",
        "body": "Push notifications are working on this device.",
        "tag": "nexus-push-test",
        "url": "/?page=tasks",
    }
    with _connect(database_path) as connection:
        ensure_reminder_tables(connection)
        subscriptions = connection.execute(
            "SELECT * FROM nexus_push_subscriptions WHERE owner_user_id = ?", (owner,)
        ).fetchall()
        if not subscriptions:
            return {"sent": 0, "failed": 0, "removed": 0, "subscription_count": 0}
        delivered, removed, last_error = _deliver_to_subscriptions(
            connection, owner, subscriptions, payload, 300, sender
        )
        failed = len(subscriptions) - delivered - removed
        _record_last_delivery(
            connection,
            owner,
            "sent" if delivered else "failed",
            None if delivered else last_error,
            _format_utc(_now()),
        )
        connection.commit()
    return {
        "sent": delivered,
        "failed": failed,
        "removed": removed,
        "subscription_count": len(subscriptions),
    }


async def scheduler_loop(
    database_path: Path | str,
    sender_factory,
    *,
    interval_seconds: float = SCHEDULER_TICK_SECONDS,
) -> None:
    """Background loop started from the FastAPI lifespan.

    The first tick runs immediately, which is the restart-recovery path:
    pending rows whose fire_at passed while the process was down are
    delivered (labelled missed when past due) or marked missed beyond
    the 24 h grace window. Tick errors are logged, never fatal.
    """
    while True:
        try:
            await asyncio.to_thread(run_reminder_tick, database_path, sender_factory())
        except asyncio.CancelledError:
            raise
        except Exception:
            logger.exception("reminder_scheduler_tick_failed")
        await asyncio.sleep(interval_seconds)
