# NEXUS — Project Context

Personal AI Execution Assistant. "Not just an AI that answers. An AI that helps you get things done."
Unified assistant: tasks, schedules, personal memory, documents, chat, and eventually approved action execution. For students, freelancers, developers, business owners, professionals.

## Architecture
- Repo: `D:\cprogramming\nexus`, branch `release/nexus-v1`
- Frontend: React 19, Vite, Tailwind CSS, JavaScript
- Backend: Python, FastAPI, Uvicorn, SQLite + local file storage
- Auth: Supabase Auth, Google OAuth, guest sessions; verified backend identity; user-scoped data isolation
- AI: Gemini + OpenAI-compatible adapters (OpenRouter), model registry/selection, Tavily web search
- Also: AI Study Session (Phase B), PDF extraction + contextual chat, Coding Assistant, Presentations, chat history, Personal Memory, task management. (Image Studio UI removed 2026-12-29, Phase A cleanup; backend image endpoints/history remain but are no longer surfaced in the UI.)

## Key files
- Backend: `backend/app/main.py`, `backend/app/api/routes/chat.py`, `backend/app/api/routes/tasks.py`, `backend/app/services/task_store.py`, `backend/app/services/task_assistant.py`, `backend/app/services/chat_completion.py`, `backend/app/services/chat_model_registry.py`, `backend/app/core/dependencies.py`, `backend/app/schemas/chat.py`
- Frontend: `src/App.jsx`, `src/components/chat/ChatPage.jsx`, `src/components/dashboard/TaskAgenda.jsx`, `src/pages/StudySessionPage.jsx`, `src/lib/api.js`, `src/lib/studySession.js`, `src/lib/chatStorage.js`, `src/lib/taskProposalFlow.js`, `src/data/chatData.js`, `src/context/AuthContext.js`
- Study Session (Phase B): `backend/app/api/routes/study.py`, `backend/app/services/study_store.py`, `backend/app/services/study_assistant.py`, `backend/app/schemas/study.py`. Additive `nexus_study_sessions` table, owner-scoped; AI pack/grading via existing provider fallback with structured-JSON validation; revision task and Personal Memory save only after explicit confirmation (idempotent).
- Chat + study connection (Phase C1): `backend/app/services/study_chat.py`. Deterministic study-intent parsing (English + Roman Hinglish, messy phrasing, no AI call) turns chat study intent into a confirm-first Study Session proposal card (`study_proposal` in chat response; confirmation creates via the existing study API with the proposal key as Idempotency-Key and opens the session). Vague intent asks clarification. Natural chat for the signed-in owner includes a compact bounded study context (recent sessions/scores, weak topics, study tasks due today/tomorrow, study-relevant memories); guests get none, and no study data means chat behaves exactly as before. Deterministic agenda/next-step answers append weak-topic revision guidance. Identity: NEXUS is an AI teacher that knows you; AI Study Session is the main feature.

## Navigation (preserve)
Primary: Dashboard, AI Assistant, My Tasks, Study Session, Personal Memory, PDF Tools, Settings.
More tools: Coding Assistant, Presentations, Analytics.
Never reintroduce: Multi-Agent Workspace, Research Assistant (removed for provider reliability), Image Studio or the sidebar Models page (removed by owner decision 2026-12-29; model selection lives in the AI Assistant chat side rail).

## Completed
- Phase 1: Task foundation — authenticated CRUD, due dates/timezone, user-scoped SQLite (additive migrations), Dashboard agenda (overdue/today/upcoming/unscheduled/completed). Ownership from verified auth only.
- Phase 2: Navigation restructure — 7 primary + More tools, responsive mobile nav, reuse existing chat/PDF flows.
- Phase 3A: Personal Memory in AI chat — max 8 memories, 4,000 chars, 40 candidates, verified UUID ownership, memory failure never blocks chat, memories are untrusted context. No second memory system; never silently save personal info.
- Phase 3B: AI task creation — intent → structured proposal → explicit confirmation → existing authenticated task API → Dashboard refresh. Owner-scoped confirmation keys, idempotency, timezone-aware dates, clarification for incomplete schedules. Live-verified with OpenRouter.
- Phase 3C: AI task editing — identify existing task, multi-turn clarification (pending-edit marker persisted in chat history), edit proposal (existing vs proposed, changed fields only), explicit confirmation, PATCH same task. Ownership, expected-version (`X-Task-Updated-At`), idempotency, cancel without writes, stale-version 409, pending proposal restoration after refresh.

## Phase 3C bug history (all fixed)
1. Provider timeouts (OpenRouter free routing, small budget) — bounded task context, remaining-budget timeout, OpenRouter IPv4 transport binding.
2. Clarification follow-up lost edit intent — pending-edit marker.
3. Nested nullable fields stripped by `response_model_exclude_none` — preserve explicit nulls.
4. Confusing shared task-list/task-update errors — separated messages.
5. CORS preflight 400 on PATCH — `X-Task-Updated-At` was missing from allowlist in `backend/app/main.py`; added + regression test (OPTIONS 200, unauthenticated PATCH 401).

## Providers
- OpenRouter: works for chat + Phase 3B; had response-body timeouts on complex 3C requests; IPv4 binding implemented.
- Gemini: HTTP 400 on some task workflows; unresolved model/task compatibility.
- Do not remove either provider or change default model without owner approval. No reliability claims from mocked tests.

## Mandatory rules
1. Never rebuild from scratch or replace architecture unnecessarily.
2. Preserve all working features (chat, history, PDF, auth, guest, memory, tasks, coding, presentations, in-chat model selection, settings). Image Studio and the sidebar Models page were removed from the UI by owner decision 2026-12-29; do not re-add either without owner approval. Backend model registry/status endpoints remain and power the in-chat selector.
3. Preserve data: never delete/reset SQLite DB, uploads, image history, user records. Additive migrations only.
4. Never weaken security: auth, ownership, UUID isolation, backend authorization, version checks, idempotency, explicit confirmation, validation. Never trust client-supplied user IDs.
5. Protect uncommitted work: no `git reset --hard`, `git clean`, `git stash`, discard, stage, commit, push, or deploy without explicit owner permission. Inspect git status/diff before editing.
6. No speculative fixes: reproduce → locate failing layer → inspect logs/request/response → root cause → smallest fix → regression test → relevant tests → live verification when possible. Never weaken validation to hide errors.
7. No repeated generic audits; investigate only the relevant subsystem.
8. Honest testing: distinguish unit/mocked/integration/browser/live-provider results.
9. One phase at a time.

## Roadmap
- Phase 3D: AI task deletion — identify, clarify if ambiguous, deletion proposal, explicit confirmation, backend ownership, duplicate/retry protection. Never delete on inferred intent alone.
- Phase 4A: In-app reminders complete and live-verified on staging 2026-12-23 (bell polls ~1/min; browser notifications permission-gated, tab-open only). Phase 4B scheduler/push: implemented 2026-12-24 per `docs/NEXUS_PHASE4B_SCHEDULER_PLAN.md` (additive reminder/subscription/preference tables, in-process asyncio scheduler, pywebpush + VAPID env keys, service worker from explicit Settings action); test notification live-verified on owner's laptop 2026-12-24 after VAPID keys set in Render (base64url raw key format); free-tier sleep/ephemeral storage can still delay/lose closed-tab reminders, on-time guarantee is Phase 10.
- Phase 5: Voice implemented 2026-12-23 (browser Web Speech API, push-to-talk, transcript editable before send, per-response TTS, Settings toggles; Chrome/Edge full, Firefox no SpeechRecognition). Live-verified by owner on staging 2026-12-24 (mic transcript + Listen TTS). Reuses existing AI/task workflows; text input unchanged.
- Phase 6: Action Engine implemented 2026-12-24 (inspection copy; live test pending) — preview card + explicit Confirm/Cancel, execution status, additive `nexus_action_audit`, idempotent retries, ownership/expected-version re-validated at execute. Actions: task complete/reopen, multi-task plan (2–10 tasks, one confirmation), Personal Memory save. No unrestricted execution.
- Phase 7: Personalization implemented 2026-12-24 (live test pending) — relevance+recency memory ranking within existing caps; Settings response style/language (English/Hinglish)/focus hours applied to chat context; deterministic "What should I do next?" task ranking; durable-preference statements become confirm-first memory proposals (never silent saves); dashboard name/next-task/focus tip. Explicit user control stays. UI design deferred to the end by owner: AI Assistant section near Muse-interface size, model selector to the side.
- Phase 8: Reliability/performance — provider fallback, timeouts, observability, persistence.
- Phase 9: Final design implemented 2026-12-24 (live check pending) — AI Assistant near Muse-interface size: full-viewport chat, collapsible history left rail, model selector + provider status + personalization summary in collapsible right rail (drawers below xl), 880px message column at 16px/1.7, narrower sidebar/slim topbar, muted professional theme, no neon. Frontend-only, features/flows preserved.
- Design refresh (2026-12-29 night, owner complaint all-black/flat, own vs AI messages indistinguishable): dark theme kept, central CSS tokens stepped for elevation (page/sidebar/cards/inputs distinct, visible borders/shadows), brighter mint identity accent (active nav, primary buttons, selected states, chat user bubble vs AI surface, study score/weak-topic chips), secondary text contrast raised, sidebar 232px (tagline truncation fixed), Connected pill in flow, header email wider. No feature/nav/copy changes. Visual check is owner's localhost run.
- Phase 10: Deployment — full tests/build, auth/guest/isolation/CRUD/AI/PDF/image/provider/persistence checks. SQLite needs persistent disk; single backend instance assumed. Deploy only with owner approval.

## Priority order
Stability > correctness > security > reliable execution > UX > new capabilities > performance > release.
