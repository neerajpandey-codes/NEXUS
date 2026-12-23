# NEXUS Phase 4B — Scheduler & Reminder Delivery Plan

Status: **plan only, not implemented** (2026-12-23). Phase 4A in-app
reminders stay intact until 4B is built and live-tested. Nothing in this
plan claims closed-browser/closed-app notifications work today — they do
not, and will not until the push infrastructure below exists and is tested.

## Current state (inspected 2026-12-23)

- Tasks: SQLite `nexus_tasks` (`backend/app/services/task_store.py`) with
  `due_at` stored as UTC ISO text (`_to_utc` requires an offset) plus a
  `timezone` IANA name column. Ownership by `owner_user_id` (verified UUID).
  Additive tables exist for edit/delete confirmations. **No reminder table,
  no scheduler, no job queue, no worker process** anywhere in the backend.
- Bell: `src/hooks/useTaskReminders.js` polls `fetchUserTasks()` every
  60 s, plus refresh on task-change events and window focus. Reminder
  window/dedupe/labels are pure helpers in `src/lib/taskReminders.js`.
  Live-verified on staging 2026-12-23: badge/list appeared after ~46 s
  poll for a task due in ~10 min with 15-min lead.
- Browser notifications: `Notification` API fired from the open tab only,
  permission-gated, deduped per `taskId:dueAt:leadMinutes` in
  account-scoped localStorage. Live test showed no popup because the
  browser permission was **Blocked** — permission state, not a code defect.
- Preferences: account-scoped localStorage (`settingsStorage.js`):
  reminders on/off + lead 15 m / 1 h / 1 d. Not stored server-side.
- Deployment: single Docker service on Render free tier (staging).
  Sleeps when idle, SQLite filesystem is ephemeral there. Single backend
  instance is the current assumption everywhere.

## Goals

1. Reminder becomes due at the correct wall-clock moment for the user.
2. Delivery survives tab close (push), server restart, and missed windows.
3. Exactly-once *visible* notification per reminder window (dedupe).
4. No paid service required; no Redis/Celery unless justified (below).

## Design

### 1. Server-side reminder records (additive migration)

New table `nexus_task_reminders` (additive only, no changes to
`nexus_tasks`):

| column | purpose |
|---|---|
| `reminder_id` PK | UUID |
| `owner_user_id` | verified owner, same isolation as tasks |
| `task_id` FK | task it belongs to |
| `fire_at` | UTC instant = `due_at − lead` |
| `lead_minutes` | snapshot of preference at creation |
| `status` | `pending` / `sent` / `missed` / `cancelled` / `failed` |
| `dedupe_key` UNIQUE | `task_id:due_at:lead_minutes` (same key shape as 4A) |
| `attempts`, `last_error`, `sent_at`, `created_at`, `updated_at` | delivery audit |

Rows are created/updated whenever a task with `due_at` is created or its
schedule/lead changes, and cancelled when the task completes/deletes.
Old rows for a changed schedule are cancelled, never edited in place, so
the audit trail stays honest. Index `(status, fire_at)`.

Preferences move server-side additively: `nexus_user_preferences`
(owner UUID PK, reminders enabled, lead minutes, timezone) so the
scheduler knows each user's lead without a browser. localStorage remains
the UI cache; server value wins on conflict after first sync.

### 2. Scheduler loop (no new infrastructure)

A single asyncio background task inside the existing FastAPI process
(started in lifespan, cancelled on shutdown):

- Every 30 s: `SELECT ... WHERE status='pending' AND fire_at <= now`
  ordered by `fire_at`, bounded batch (e.g. 100).
- Claim each row atomically: `UPDATE ... SET status='sent', sent_at=now
  WHERE reminder_id=? AND status='pending'`; only the winner delivers.
  With the single-instance assumption this is belt-and-braces, but it
  makes a future second instance safe without a queue.
- Deliver via Web Push (below); record result. Transient failure →
  `status='failed'`, `attempts+1`, retry with backoff (1 m, 5 m, 15 m,
  max 3), then `missed`.

Why not Redis/Celery/APScheduler: one process, one SQLite file, low
volume (personal assistant). A 30 s poll over an indexed table is
simpler, has no new dependency or paid service, and restarts cleanly.
Revisit only if NEXUS goes multi-instance or reminder volume grows by
orders of magnitude; the claim-by-UPDATE design already tolerates that.

### 3. Delivery: Web Push (the closed-app piece)

- Service worker (`public/sw.js`) + Push API + VAPID keys (generated
  once, private key only in server env, never in repo/frontend).
- `nexus_push_subscriptions` table: owner UUID, endpoint (unique),
  p256dh/auth keys, user agent, created/last-seen. Subscribe/unsubscribe
  endpoints behind the same verified auth; a subscription belongs to
  exactly one owner and is deleted on 404/410 from the push service.
- Payload is minimal: task title + due label + deep link to My Tasks.
  No task description or personal data beyond the title the user wrote.
- Permission UX: request only from an explicit Settings action (never on
  load), show granted/denied/unsupported states exactly like the current
  browser-notification setting. Denied → bell-only fallback, no nagging.
- The 4A in-tab Notification path stays as fallback when push is
  unavailable; shared dedupe key prevents double-notifying when both
  could fire (server marks `sent`; tab checks the same key locally).

### 4. Missed reminders & restart recovery

- On startup and each tick, pending rows with `fire_at` in the past are
  still delivered if within a grace window (proposed: 24 h) and the task
  is still open — labelled "Missed reminder" if `fire_at` passed by more
  than the lead window. Older than grace, or task completed/deleted →
  `missed`/`cancelled` without notifying.
- Render free tier sleeps: a sleeping instance cannot fire on time.
  Honest limitation — on free tier, delivery happens at next wake within
  the grace window. On-time closed-app delivery needs an always-on
  instance (paid Render tier or equivalent); that is a deployment
  decision for the owner, not a code change. Do not market on-time push
  until the deployment actually stays awake and it is live-tested.

### 5. Timezone correctness

- `due_at` is already stored UTC; `fire_at = due_at − lead` is pure UTC
  arithmetic, immune to DST. The task's `timezone` column is used only
  for display labels in the notification body. Changing device timezone
  never shifts a reminder. Tests must cover a DST-boundary due date.

### 6. Duplicate prevention

- DB unique `dedupe_key` + atomic claim + push `tag` = dedupe key
  (browser collapses repeats) + existing 4A localStorage dedupe.
  Schedule change creates a new key (new window may notify again — same
  semantics as 4A, already live-verified).

### 7. Errors & observability

- `attempts`/`last_error` per reminder; structured log line per delivery
  (reminder id, status, no task content). Settings shows last delivery
  status per user ("Last reminder sent … / failed: permission revoked")
  so failures are visible instead of silent.

### 8. Persistent storage requirement

- SQLite must live on a persistent disk (Render disk or a hosted DB)
  before 4B ships anywhere real; ephemeral staging storage would lose
  reminder/subscription rows on redeploy. Staging can still validate the
  flow end-to-end, with that caveat recorded.

## Implementation steps (when approved)

1. Additive tables + preference sync API + tests (ownership isolation).
2. Reminder row lifecycle wired into task create/update/delete/complete.
3. Scheduler loop + claim/retry/missed logic + unit tests with fake clock.
4. Service worker + subscribe/unsubscribe + VAPID env + Settings UI states.
5. Push delivery + dedupe with 4A fallback + delivery status in Settings.
6. Live test on staging: subscribe, close tab, reminder arrives; restart
   recovery; missed-window label; duplicate check. Only then claim
   closed-app notifications work, with the free-tier sleep caveat.

## Explicit non-goals

- No email/SMS reminders, no native mobile push, no Redis/Celery,
  no paid service as a hard dependency, no change to 4A behaviour until
  4B delivery is proven live.
