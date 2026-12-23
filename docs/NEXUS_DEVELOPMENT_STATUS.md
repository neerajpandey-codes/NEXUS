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
- Phase 3D AI task deletion: **implemented 2026-12-23, live verification pending owner.** Delete intent detection reusing 3C candidate selection; ambiguous match asks clarification with pending-delete marker (exact-title follow-up resolves); `TaskDeleteProposalCard` shows task/schedule/status, nothing deleted before explicit Confirm delete, Cancel makes zero API calls. Confirm uses existing authenticated DELETE with expected-version (`X-Task-Updated-At`) + idempotency key; new additive `nexus_task_delete_confirmations` table makes exact replay return 204, same key for a different task 409, stale version 409. Pending proposal restores after refresh (saving → pending, same confirmation key).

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

## Next step
1. Owner applies Phase 3D patch, restarts backend + frontend, live-verifies: create DSA Practice task → "Delete my DSA practice task" → proposal card → Confirm delete → task gone, no error; Cancel path leaves task; ambiguous titles ask clarification.
2. Owner commits/pushes only after live verification passes.
