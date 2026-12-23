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

- Phase 4A In-app reminders: **complete, live-verified on staging 2026-12-23** (Muse live test, signed in via owner's Google takeover after fixing placeholder Supabase URL/key in Render env and adding the staging redirect URL in Supabase Auth; CORS to the -b2zl origin verified). Task create, AI edit 7→8 PM proposal/confirm/no duplicate (Gemini timed out ~60 s; openrouter/free worked — owner directed OpenRouter use), AI agenda today/upcoming, reminder bell badge/list after ~46 s poll (15-min lead, task due ~10 min), AI delete with clarification + confirm, cancel path, cleanup — all pass. Browser notification popup did not show because permission was Blocked in that browser; bell itself works. Known limitation: bell polls ~once per minute. Implemented: Dashboard compact agenda shows Overdue / Today / Due in next 24 hours; Topbar bell shows real reminder count + list (demo notification removed); browser Notification API alerts while the tab is open, permission-gated, deduped per task+due+lead and persisted per account; Settings reminder toggle + lead time (15m/1h/1d, default 1h) persisted in account-scoped settings; AI Assistant answers "What's due today?" / "Show my upcoming tasks" deterministically from the authenticated user's real tasks (no model call). No scheduler/push — closed-app notifications remain Phase 4B/deployment work.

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

- Phase 4B Scheduler: **plan documented 2026-12-23** in `docs/NEXUS_PHASE4B_SCHEDULER_PLAN.md` (additive reminder table, in-process asyncio scheduler — no Redis/Celery, Web Push + service worker for closed-app delivery, missed/duplicate/timezone/restart handling, persistent-disk requirement, free-tier sleep caveat). Not implemented; no closed-app notification claims until built and live-tested.
- Phase 5 Voice assistant: **implemented 2026-12-23 (inspection copy), live mic test pending owner.** Browser-native Web Speech API only — no paid API, no keys in frontend. 5A: push-to-talk mic button in AI Assistant composer (SpeechRecognition/webkit), interim preview, transcript lands in the editable composer and is **never auto-sent**, permission/unsupported/no-speech error states. 5B: per-response Listen/Stop via speechSynthesis, markdown stripped, long responses chunked, single-speaker (new speech cancels old), never auto-speaks, Settings toggles for voice input/output. 5C: voice text goes through the exact existing chat/task proposal flows, so create/edit/delete confirmations, ownership, version and idempotency checks are unchanged. Browser support: Chrome/Edge full; Firefox has no SpeechRecognition (mic shows unsupported error, typing unaffected); Safari partial/prefixed. Chrome sends audio to the browser vendor's speech service — disclosed in the composer UI. Tests: `src/lib/voice.test.js` 11 mocked-API unit tests pass; relevant frontend set 34/35 (1 known Linux locale failure); production build passes. **Not live-verified: real microphone/speaker behaviour needs owner's Chrome test.**

## Next step
1. Owner applies Phase 5 zip/patch, commits/pushes (staging auto-deploys), live-tests voice in Chrome: mic permission, dictation edit-before-send, task create/edit/delete by voice with confirmations, Listen/Stop, Settings toggles.
2. Then Phase 4B implementation per plan, or next roadmap phase per owner.
