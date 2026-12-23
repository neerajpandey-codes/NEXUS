# NEXUS — Development Status

Last updated: 2026-12-23

## Current state
- Branch: `release/nexus-v1`
- Phase 1–3C committed by owner as `5dbebd0` on `release/nexus-v1` and pushed to github.com/neerajpandey-codes/NEXUS (2026-12-23). Docs added after that commit.
- Local run: backend `.\.venv\Scripts\python.exe -m uvicorn app.main:app --reload --host 127.0.0.1 --port 8000` from `backend\`; frontend `npm.cmd run dev` from repo root. Frontend http://localhost:5173, backend http://127.0.0.1:8000.

## Phase status
- Phase 1 Task foundation: complete.
- Phase 2 Navigation: complete.
- Phase 3A Personal Memory AI integration: complete.
- Phase 3B AI task creation: complete, live-verified with OpenRouter.
- Phase 3C AI task editing: **complete, live-verified by owner on 2026-12-23** — edit proposal appeared, confirmation was requested, task updated. CORS fix (`X-Task-Updated-At` in allowlist, `backend/app/main.py`) verified: OPTIONS preflight 200 on a live local copy, unauthenticated PATCH 401.
- Phase 3D AI task deletion: **complete, live-verified by owner and pushed as `f81ca0d` on 2026-12-23.** Delete intent detection reusing 3C candidate selection; ambiguous match asks clarification with pending-delete marker (exact-title follow-up resolves); `TaskDeleteProposalCard` shows task/schedule/status, nothing deleted before explicit Confirm delete, Cancel makes zero API calls. Confirm uses existing authenticated DELETE with expected-version (`X-Task-Updated-At`) + idempotency key; new additive `nexus_task_delete_confirmations` table makes exact replay return 204, same key for a different task 409, stale version 409. Pending proposal restores after refresh (saving → pending, same confirmation key).

- Phase 4A In-app reminders: **implemented 2026-12-23, live verification pending owner.** Dashboard compact agenda shows Overdue / Today / Due in next 24 hours; Topbar bell shows real reminder count + list (demo notification removed); browser Notification API alerts while the tab is open, permission-gated, deduped per task+due+lead and persisted per account; Settings reminder toggle + lead time (15m/1h/1d, default 1h) persisted in account-scoped settings; AI Assistant answers "What's due today?" / "Show my upcoming tasks" deterministically from the authenticated user's real tasks (no model call). No scheduler/push — closed-app notifications remain Phase 4B/deployment work.

## Test evidence
- Phase 3C (2026-12-23): backend relevant 76 passed; frontend 310/311 (1 Linux locale time-format failure); build passed; live browser confirmation done by owner.
- Phase 3D (2026-12-23, inspection copy): backend relevant (`test_task_assistant.py`, `test_tasks.py`, `test_health.py`) 92 passed, 0 failed. Full backend suite 585 passed, 1 failed — `test_chat_route_fallback_preserves_context_and_counts_one_guest_response`, verified pre-existing by running it on the pristine pre-3D copy (same failure; provider-fallback/guest-quota area, unrelated to tasks). Frontend 316/317 passed; the 1 failure is the same pre-existing Linux locale time-format test (`12:30 pm` vs `12:30 PM`). Production build passed (chunk-size warning only). All unit/integration with mocked provider; **no live browser/provider verification of 3D yet.**

## Known issues / notes
- Gemini HTTP 400 on some task workflows (provider-specific, unresolved).
- OpenRouter free routing can be slow on complex task requests; no guarantee every free route is fast.
- PATCH version/idempotency headers are optional at API level (UI always sends them; ownership always enforced). Design note, not a proven bug.
- Idempotency replay returns current task state; replay after deletion would 404. Edge case.
- No scheduler/job queue/notification/push infrastructure yet (Phase 4 design first).
- SQLite deployment needs persistent disk; single-instance assumption.

- Phase 4A (2026-12-23, inspection copy): backend relevant 95 passed; full backend 588 passed, 1 failed (same pre-existing guest-fallback test). Frontend relevant (reminders/settings/topbar/settings page) 16 passed; full frontend run 327 passed with 1 known Linux locale failure plus 2 disk-full infra failures in /tmp that passed on rerun (ChatPage 5/5, DashboardWorkspace 4/4). Production build passed.

- Staging deploy prep (2026-12-23): owner approved a Render staging service so Muse can live-test with a separate test account. Added `Dockerfile` (Node build + Python runtime, one origin), `.dockerignore`, `render.yaml` (free Docker web service `nexus-staging`, branch `release/nexus-v1`, secrets `sync: false`), FastAPI static serving of `dist/` with SPA fallback (no-op without dist, API routes never swallowed), and same-origin API support (empty `VITE_API_BASE_URL` in production). Guide: `docs/NEXUS_STAGING_DEPLOY.md`. Owner applies, commits/pushes, deploys on Render entering secrets there, adds Supabase redirect URL, creates test account. Free tier: sleeps when idle, SQLite ephemeral (staging data resets on redeploy).

## Next step
1. Owner applies staging zip, commits/pushes, deploys Blueprint on Render, enters env values there, adds Supabase redirect URL, creates Muse test account, shares staging URL.
2. Muse live-tests Phase 4A on staging (login, reminders bell/notification, AI agenda, task create/edit/delete). Then Phase 4B design (backend scheduler) or next roadmap phase per owner.
