# NEXUS — Staging Deployment (Render)

Purpose: one public staging URL where Muse can live-test each phase with a
separate test account, instead of the owner testing everything on localhost.

Architecture: single Render Docker web service (free plan) serving the built
React frontend and the FastAPI API from one origin. The frontend calls the API
same-origin (`VITE_API_BASE_URL` empty), so there is no URL chicken-and-egg.

## Owner steps

1. Apply the staging zip/patch to `D:\cprogramming\nexus`, review
   `git status`, then commit and push branch `release/nexus-v1`:
   ```powershell
   git add -A
   git commit -m "Staging: single-service Render deploy (Docker, static frontend)"
   git push
   ```
2. In Render: **New → Blueprint**, connect the `neerajpandey-codes/NEXUS`
   repo, branch `release/nexus-v1`. Render reads `render.yaml` and creates
   the `nexus-staging` free Docker web service.
3. When Render prompts for `sync: false` env vars, enter values **in Render
   only — never in chat, never in the repo**:
   - `CORS_ALLOWED_ORIGINS` — this service's own URL, e.g.
     `https://nexus-staging.onrender.com` (if Render assigns a different
     name/URL, update this value after first deploy and redeploy).
   - `SUPABASE_URL` and `VITE_SUPABASE_URL` — same Supabase project URL as
     local `backend/.env` / root `.env`.
   - `SUPABASE_PUBLISHABLE_KEY` and `VITE_SUPABASE_PUBLISHABLE_KEY` — the
     publishable (public) key, same value in both.
   - `OPENROUTER_API_KEY`, `GEMINI_API_KEY`, `TAVILY_API_KEY` — copy from
     local `backend/.env` directly into Render.
   - Leave `VITE_API_BASE_URL` empty (same-origin). Model vars already have
     defaults in `render.yaml`.
4. Deploy. First build takes a few minutes. Verify:
   - `https://<service>.onrender.com/` shows NEXUS.
   - `https://<service>.onrender.com/api/health` returns `{"status":"ok",...}`.
5. Supabase dashboard → Authentication → URL Configuration: add the staging
   origin to **Redirect URLs** (`https://<service>.onrender.com/**`) so
   Google OAuth and email links work on staging. Keep localhost entries.
6. Create a **separate test account** for Muse on staging (sign up with an
   email you control, e.g. a `+nexus-test` alias). Do not share your personal
   account. Share the test credentials with Muse only through the secure
   entry card when asked — never as plain chat text.
7. Tell Muse the staging URL. Muse then live-tests: login, task
   create/edit/delete with confirmation, reminders bell, AI agenda, chat.

## Free-tier limits (expected, not bugs)

- The service sleeps when idle; first request can take ~1 minute to wake.
- SQLite storage is **ephemeral**: staging tasks/data reset on redeploy or
  restart. Fine for testing; real persistence needs a paid persistent disk
  (Phase 10 decision). Supabase accounts themselves persist.
- Single instance only; do not scale out with SQLite.
- Anyone with the URL can open staging and spend AI quota via guest/chat
  within existing rate limits. Keep the URL unlisted; rotate keys if abused.

## Local development unchanged

Without a `dist/` folder next to the backend, FastAPI serves API only and
Vite serves the frontend on `http://localhost:5173` as before.
