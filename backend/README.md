# NEXUS Backend

This folder contains the FastAPI service for NEXUS. It provides chat, PDF,
health, and image-generation endpoints. Protected routes verify Supabase access
tokens; chat, PDF extraction, prompt enhancement, image generation, and prompt
variations have per-user limits.

## Requirements

- Python 3.10 or newer
- `pip`

## Create a virtual environment

Run these commands from the `backend` directory. The virtual environment keeps
Python packages for this backend separate from system Python and the frontend.

### Windows PowerShell

```powershell
python -m venv .venv
.\.venv\Scripts\Activate.ps1
python -m pip install --upgrade pip
pip install -r requirements.txt
```

If PowerShell blocks activation, you can run the environment's Python directly:

```powershell
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
```

## Run the API

From `backend`, with the virtual environment activated:

```powershell
python -m uvicorn app.main:app --reload
```

The local server listens at `http://127.0.0.1:8000`. Open
`http://127.0.0.1:8000/api/health` to see the status response, or
`http://127.0.0.1:8000/docs` for FastAPI's interactive API documentation.
`GET /api/health` is a lightweight liveness check. `GET /api/ready` checks
completed local startup, writable image-storage directories, and required
production configuration without contacting Supabase or AI providers. It
requires Supabase verification and Gemini chat configuration; it checks image
provider settings only for the selected provider. Tavily is optional, so a
missing Tavily key does not make the whole service unready. It returns HTTP
503 with a generic message when the service is not ready.

## Run the test

In a second terminal, from `backend`, activate the virtual environment and run:

```powershell
python -m pytest
```

## Configuration

### Development and production

For local development, copy the repository-root `.env.example` to
`.env.local`, and copy this directory's `.env.example` to `backend/.env`.
Backend process environment variables override `backend/.env`. Vite reads its
variables when the frontend is built or the dev server starts.

The frontend variables are:

| Variable | Purpose |
| --- | --- |
| `VITE_API_BASE_URL` | Public backend base URL. It may be omitted in development, where the frontend uses `http://127.0.0.1:8000`. Production requires an explicit HTTPS URL. |
| `VITE_SUPABASE_URL` | Supabase project URL used by the browser client. |
| `VITE_SUPABASE_PUBLISHABLE_KEY` | Supabase publishable key; this is intended for browser use. Never put a service-role/secret key in a `VITE_` variable. |
| `VITE_SUPABASE_EMAIL_LINK_EXPIRY_SECONDS` | Supabase email-link lifetime used by the guest conversion flow. |
| `VITE_NEXUS_EMAIL_LINK_TTL_SECONDS` | NEXUS metadata lifetime; it is bounded to at least provider expiry plus five minutes. |

The backend variables are:

| Variable | Purpose |
| --- | --- |
| `NEXUS_ENV` | `development` or `production`; defaults to `development`. |
| `CORS_ALLOWED_ORIGINS` | Comma-separated exact browser origins. Production requires one or more HTTPS origins, with no paths, wildcards, localhost, credentials, query, or fragment. Development keeps the two Vite localhost origins and may add HTTPS origins. |
| `NEXUS_APP_NAME`, `NEXUS_APP_VERSION`, `NEXUS_API_PREFIX` | API metadata and route prefix. |
| `SUPABASE_URL`, `SUPABASE_PUBLISHABLE_KEY` | Supabase project URL and publishable key used by backend access-token verification. They must refer to the same project as the frontend variables. |
| `GEMINI_API_KEY`, `GEMINI_MODEL`, `GEMINI_IMAGE_MODEL` | Backend-only Gemini credential and separate chat/image model identifiers. |
| `GEMINI_TIMEOUT_SECONDS`, `GEMINI_RETRY_ATTEMPTS`, `GEMINI_RETRY_BASE_DELAY_SECONDS` | Gemini request timeout and bounded retry configuration. |
| `GEMINI_MAX_WEB_CONTEXT_CHARACTERS`, `GEMINI_MAX_DOCUMENT_CONTEXT_CHARACTERS` | Bounds for retrieved web and PDF context sent to Gemini. |
| `TAVILY_API_KEY`, `TAVILY_TIMEOUT_SECONDS`, `TAVILY_MAX_RESULTS` | Backend-only Tavily credential, timeout, and search result count. |
| `PDF_MAX_EXTRACTED_CHARACTERS`, `PDF_MAX_REQUEST_BODY_BYTES` | PDF extracted-text and complete multipart request-body limits. |
| `IMAGE_PROVIDER`, `SDXL_TIMEOUT_SECONDS` | Server-side image provider selection (`ovhcloud` by default) and image request timeout. The current anonymous OVHcloud endpoint has no NEXUS credential setting. |
| `NEXUS_IMAGE_STORAGE_DIR` | Persistent directory for SQLite image metadata and generated image files. |
| `CHAT_RATE_LIMIT_REQUESTS`, `CHAT_RATE_LIMIT_WINDOW_SECONDS` | Per-user chat rate limit. |
| `DOCUMENT_EXTRACT_RATE_LIMIT_REQUESTS`, `DOCUMENT_EXTRACT_RATE_LIMIT_WINDOW_SECONDS` | Per-user PDF extraction rate limit. |
| `PROMPT_ENHANCE_RATE_LIMIT_REQUESTS`, `PROMPT_ENHANCE_RATE_LIMIT_WINDOW_SECONDS` | Per-user prompt enhancement rate limit. |
| `IMAGE_GENERATION_RATE_LIMIT_REQUESTS`, `IMAGE_GENERATION_RATE_LIMIT_WINDOW_SECONDS` | Per-user image generation rate limit. |
| `IMAGE_VARIATIONS_RATE_LIMIT_REQUESTS`, `IMAGE_VARIATIONS_RATE_LIMIT_WINDOW_SECONDS` | Per-user prompt variation rate limit. |

The full variable names and safe placeholders are listed in the two
`.env.example` files. Do not copy actual secrets into documentation, source
code, frontend variables, or logs. Keep backend `.env` private; production
secrets should be injected through the eventual hosting environment's secret
manager. No hosting-specific deployment settings are prescribed here.

For production, serve the frontend and API over HTTPS, set
`VITE_API_BASE_URL` to the HTTPS API base URL, set `NEXUS_ENV=production`, and
set `CORS_ALLOWED_ORIGINS` to the exact HTTPS frontend origin(s). Production
startup fails if the allowlist is missing or invalid; local origins are not
added automatically. CORS permits the Bearer `Authorization` header and does
not enable cross-origin cookies. Browser API configuration is public and must
not contain credentials or tokens.

The frontend API URL must point to the backend deployment, and the frontend
and backend Supabase variables must identify the same Supabase project. Gemini
and Tavily credentials remain backend-only. Image data is written under
`NEXUS_IMAGE_STORAGE_DIR`; use durable persistent storage for deployments and
back it up. Ephemeral container filesystems can lose this data on restart.
Provider credentials and image-generation behavior are not changed by these
connectivity settings.

Gemini chat defaults to `gemini-3.8-flash`, its image model is configured
separately, Gemini requests default to 60 seconds, and image generation
defaults to 120 seconds.

`POST /api/chat` accepts `{"message":"your prompt"}` and returns
`{"response":"the model response"}`. Messages must contain 1–8,000
non-whitespace characters. If the server key is missing, the route returns a
safe configuration error; provider details and prompts are not logged. Each
request sends one message; the frontend keeps its existing in-memory history.

Tests mock the Gemini provider and do not need a key. Run them from this folder:

```powershell
.\.venv\Scripts\python.exe -m pytest -q
```

## Per-user request limits

The backend applies independent sliding-window limits to authenticated users,
including anonymous guest users. Defaults per 60 seconds are 20 chat requests,
5 PDF extractions, 10 prompt enhancements, 2 image generations, and 5 image
prompt-variation requests. The image-generation limit is shared by normal image
generation and selected-variation image generation. A matching idempotency
replay returns its existing image without consuming another generation slot.
Override each policy with the corresponding `*_RATE_LIMIT_REQUESTS` and
`*_RATE_LIMIT_WINDOW_SECONDS` variables shown in `.env.example`. A limit
response is HTTP 429 and includes a `Retry-After` header.

Counters are process-local and bounded to 10,000 active user/endpoint buckets.
If that capacity is full, the limiter fails closed with a safe 503. Counts are
not shared between workers or hosts and reset on restart; this is not
distributed or production-grade global rate limiting. Multi-worker or
multi-host deployments need a shared atomic store, such as Redis, for global
limits.

## PDF request size and processing

`POST /api/documents/extract` keeps the existing 10 MiB PDF file limit and also
caps the complete request body, including multipart boundaries and headers.
`PDF_MAX_REQUEST_BODY_BYTES` defaults to 11 MiB and is clamped between 11 and
20 MiB so the default leaves 1 MiB for multipart overhead. The body cap is
applied before FastAPI parses the multipart form and is enforced from received
body chunks even when `Content-Length` is missing or invalid. Oversized bodies
receive a safe HTTP 413 response. PDF text extraction runs in Starlette's worker
thread pool so parsing does not block the async request event loop.

## Generated image history storage

Successfully generated PNG images are stored as files, while prompts, UUIDs,
timestamps, dimensions, and status are stored in SQLite. By default both are
kept under `backend/data/` (`images/<uuid>.png` and
`image_history.sqlite3`). Override this location with
`NEXUS_IMAGE_STORAGE_DIR` in `backend/.env` or the process environment. The
directory is created automatically. Keep it on persistent disk: deleting it
deletes the image history. The data directory is excluded from Git.

### Backup, verification, and restore

The backend includes a standard-library backup utility. It snapshots SQLite
using SQLite's online backup API (so committed WAL data is included), then
copies the image files referenced by the snapshot. The generated manifest
records the backup format version, SQLite schema fingerprint and version,
record count, and each file's byte size and SHA-256 checksum. Commands print
counts only; they do not print prompts, owner IDs, or image metadata.

Run commands from the `backend` directory. Choose a new destination whose parent
already exists; the destination itself must not exist.

```powershell
# Create a backup while the backend may still be running.
python -m app.services.image_history_backup backup `
  --source .\data `
  --destination D:\nexus-backups\images-2026-11-10

# Verify the database, exact file inventory, and every checksum.
python -m app.services.image_history_backup verify `
  --backup D:\nexus-backups\images-2026-11-10

# Restore only into a new, empty-by-absence destination.
python -m app.services.image_history_backup restore `
  --backup D:\nexus-backups\images-2026-11-10 `
  --destination D:\nexus-restore\image-storage
```

Restore never overwrites an existing path. First verify a backup, then restore
to a new directory and verify the restored copy. To use it, stop the backend,
make a separate copy of the current storage directory, point
`NEXUS_IMAGE_STORAGE_DIR` at the verified restore directory, and restart. Do
not use the restore command against the active storage directory. Keep the
original backup unchanged until the restored application has been checked.
Interrupted backup/restore destinations are intentionally left for inspection
and will fail verification until complete; do not treat them as valid backups.

These backups are local files, not off-site backups. Keep a second copy on
separate storage with appropriate access controls. Automated scheduling and
off-site retention depend on the eventual hosting provider and are not included
in this application. If deployed on ephemeral hosting, attach persistent
storage at `NEXUS_IMAGE_STORAGE_DIR`. This implementation uses local filesystem
storage and is intended for a single NEXUS backend instance.

Image history endpoints:

- `GET /api/images/history?limit=20&offset=0` lists newest entries first.
- `GET /api/images/history/{image_id}` returns one entry's metadata.
- `GET /api/images/history/{image_id}/content` serves its PNG bytes.
- `DELETE /api/images/history/{image_id}` removes metadata and image content.

## File guide

- `app/main.py` creates the FastAPI app and mounts the API router.
- `app/api/routes/health.py` defines `GET /api/health`.
- `app/api/routes/chat.py` validates and handles `POST /api/chat`.
- `app/schemas/health.py` validates the JSON returned by that endpoint.
- `app/schemas/chat.py` validates chat request and response bodies.
- `app/core/config.py` centralizes the small set of environment-based settings.
- `app/services/gemini_chat.py` contains the Google Gen AI SDK adapter.
- `tests/` covers health, CORS, chat validation and mocked provider behavior.
- `requirements.txt` lists the runtime and test packages for this backend only.
