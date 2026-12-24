# NEXUS Phase 4B — Scheduler & Reminder Delivery Plan

Status: **implemented 2026-12-24, live test pending.** Built per this
plan in the inspection copy with mocked push delivery in tests; closed-tab
push has **not** been live-verified yet and must not be claimed working
until the live-test steps at the bottom pass on staging with real VAPID
keys. Phase 4A in-app reminders remain intact as the fallback. See
"Implementation record" at the end of this document.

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

## Implementation record (2026-12-24)

Implemented as planned, with these concrete choices:

- Tables (additive, same SQLite DB): `nexus_task_reminders`,
  `nexus_push_subscriptions`, `nexus_user_preferences` (the last also
  carries last-delivery status/error for Settings). `task_id` has no
  FOREIGN KEY on purpose: reminder rows are the audit trail and survive
  task deletion as `cancelled` rows.
- Lifecycle runs inside the existing task transactions
  (`backend/app/services/task_store.py` calls
  `app/services/reminders.py:sync_reminder_for_task`): create, schedule
  edit, complete, reopen, delete, and Action Engine task-status/plan
  paths all cancel the old window and create the new
  `task_id:due_at:lead_minutes` dedupe row. A `sent` window is never
  resurrected by complete/reopen.
- Scheduler: asyncio loop in the FastAPI lifespan, 30 s tick, first tick
  immediately (restart recovery), batch 100, atomic claim
  (`UPDATE ... WHERE status IN ('pending','failed')`), retry backoff
  1 m / 5 m / 15 m, max 3 attempts then `missed`. No subscription or
  unconfigured push defers without burning attempts. Past-due delivery
  within the 24 h grace is labelled "Missed reminder"; beyond grace the
  row is marked `missed` without notifying.
- Delivery: `pywebpush` (added to `backend/requirements.txt`) via
  `app/services/push_delivery.py`. Subscriptions returning 404/410 are
  deleted. Payload is title + due label in the task timezone + deep link
  `/?page=tasks` + shared dedupe tag; the service worker also posts the
  dedupe key to open tabs so the 4A in-tab path stays quiet.
- API (verified auth, owner-scoped, rate-limited):
  `GET/PUT /api/reminders/preferences`, `GET /api/push/status`,
  `POST/DELETE /api/push/subscriptions`, `POST /api/push/test`.
  Preference sync: server wins after first sync; local 4A values upload
  once. A lead/enabled change resyncs all open tasks server-side.
- Frontend: `public/sw.js` (push + notification-click deep link; no asset
  caching), registered **only** from the Settings "Enable push
  notifications" button. Settings shows permission/configured/subscribed
  states, test button, last delivery, and honest free-tier limits copy.
  Dockerfile now copies `public/` so `sw.js` reaches `dist/`.

### Owner setup: VAPID keys (names only — never commit values)

Set in Render (or `backend/.env` locally): `VAPID_PUBLIC_KEY`,
`VAPID_PRIVATE_KEY`, `VAPID_SUBJECT` (a contact URI such as
`mailto:you@example.com`). Without all three, push is disabled
gracefully and Settings says so. Generate a pair once, locally:

```powershell
.\.venv\Scripts\python.exe - <<'PY'
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives import serialization
import base64
k = ec.generate_private_key(ec.SECP256R1())
b64 = lambda b: base64.urlsafe_b64encode(b).rstrip(b'=').decode()
print('VAPID_PUBLIC_KEY=' + b64(k.public_key().public_bytes(
    serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint)))
print('VAPID_PRIVATE_KEY=' + b64(
    k.private_numbers().private_value.to_bytes(32, 'big')))
PY
```

Paste the values only into Render env settings / `backend/.env`. The
private key must never go in the repo, frontend env, or chat. Rotating
keys invalidates existing subscriptions (users re-enable push).

### Honest limits (unchanged from the plan)

- Free-tier sleep: a sleeping instance cannot fire on time; delivery
  happens at next wake within the 24 h grace, labelled missed when past
  due. Ephemeral staging storage can lose reminder/subscription rows on
  redeploy. On-time closed-app delivery needs an always-on instance and
  persistent disk — deployment decisions, not code.
- Tests use a mocked push sender; no live push service was contacted.

### Live-test steps (staging, after owner sets VAPID env vars)

1. Deploy, sign in, Settings → Task reminders: push section shows
   "Enable push notifications" (not "not configured").
2. Enable push, grant permission, "Send test notification" → notification
   arrives; click → My Tasks opens.
3. Create a task due in ~16 minutes with 15-minute lead; close the tab;
   reminder arrives around fire time; click deep-links to My Tasks.
4. Duplicate check: reopen tab before fire time — only one visible
   notification for the window (bell still lists the task).
5. Missed check: create a task already past due within 24 h, wait a
   tick → "Missed reminder" label. Complete a task before its window →
   no notification.
6. Restart/sleep check: note delivery time vs fire time after the free
   instance sleeps; confirm Settings last-delivery status matches.
Only after these pass may closed-tab notifications be claimed working,
with the free-tier sleep caveat.
