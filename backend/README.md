# NEXUS Backend

This folder contains the FastAPI service for NEXUS. It provides chat, PDF,
health, and image-generation endpoints. Protected routes verify Supabase access
tokens; chat, PDF extraction, prompt enhancement, image generation, and prompt
variations have per-user limits.

## Personal tasks and memory

Dashboard tasks and user-approved personal-memory entries are stored in the
existing SQLite database at the configured image-storage location. Startup
creates the additive `nexus_tasks` and `nexus_personal_memory` tables if they
are absent; existing tables and image-history records are not rebuilt or
rewritten. Every read and mutation is scoped to the verified Supabase user UUID.
Task timestamps are stored as UTC instants and retain the supplied IANA time
zone for display. Personal-memory entries are saved only after an explicit user
action; they are not automatically inferred or added to AI prompts in this
phase. Keep the SQLite file on persistent storage when deploying the backend.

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
| `GEMINI_API_KEY`, `GEMINI_MODEL`, `GEMINI_IMAGE_MODEL` | Backend-only Gemini credential and separate chat/image model identifiers. `GEMINI_MODEL` remains the default chat model. |
| `OPENAI_API_KEY`, `OPENAI_BASE_URL`, `OPENAI_MODEL`, `OPENAI_TIMEOUT_SECONDS` | Optional server-only OpenAI Chat Completions-compatible provider settings. Leave `OPENAI_MODEL` empty to keep it unavailable. `OPENAI_BASE_URL` defaults to the OpenAI API and must use HTTPS except for loopback development endpoints. |
| `GROQ_API_KEY`, `GROQ_MODEL`, `GROQ_TIMEOUT_SECONDS`, `GROQ_FREE_TIER_CONFIRMED`, `GROQ_FALLBACK_ENABLED` | Optional server-only Groq provider. NEXUS permits only `openai/gpt-oss-20b`, and only after `GROQ_FREE_TIER_CONFIRMED=true`; verify in Groq Console that the account remains on its Free tier. Automatic fallback additionally requires `GROQ_FALLBACK_ENABLED=true`. Both flags default false. This is an operator assertion because the API key cannot establish account billing tier. |
| `OPENROUTER_API_KEY`, `OPENROUTER_MODEL`, `OPENROUTER_TIMEOUT_SECONDS` | Optional server-only OpenRouter provider. Defaults to the free-only `openrouter/free` router. NEXUS also accepts explicit free model IDs ending in `:free`; other model IDs are unavailable and never requested. |
| `GEMINI_TIMEOUT_SECONDS`, `GEMINI_RETRY_ATTEMPTS`, `GEMINI_RETRY_BASE_DELAY_SECONDS` | Gemini request timeout and bounded retry configuration. |
| `GEMINI_MAX_WEB_CONTEXT_CHARACTERS`, `GEMINI_MAX_DOCUMENT_CONTEXT_CHARACTERS` | Bounds for retrieved web and PDF context sent to Gemini. |
| `TAVILY_API_KEY`, `TAVILY_TIMEOUT_SECONDS`, `TAVILY_MAX_RESULTS` | Backend-only Tavily credential, timeout, and search result count. |
| `PDF_MAX_EXTRACTED_CHARACTERS`, `PDF_MAX_REQUEST_BODY_BYTES` | PDF extracted-text and complete multipart request-body limits. |
| `PDF_OCR_MIN_SELECTABLE_CHARACTERS`, `PDF_MAX_PROCESSING_SECONDS`, `PDF_OCR_PAGE_TIMEOUT_SECONDS` | Per-page OCR detection threshold and PDF/OCR processing time limits. |
| `PDF_CHUNK_SIZE_CHARACTERS`, `PDF_CHUNK_OVERLAP_CHARACTERS`, `PDF_MAX_CHUNKS_PER_DOCUMENT` | Bounds for page-aware retrieval chunk creation. |
| `TESSERACT_CMD` | Optional path to the Tesseract executable when it is not available on `PATH`. |
| `IMAGE_PROVIDER`, `SDXL_TIMEOUT_SECONDS` | Server-side image provider selection (`ovhcloud` by default) and image request timeout. Supported image provider IDs are `ovhcloud`, `google_gemini`, and `cloudflare_workers_ai`. Cloudflare's explicitly documented daily free-allocation exhaustion response may trigger one OVHcloud generation; other failures never trigger fallback. |
| `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN` | Optional backend-only Cloudflare Workers AI credentials. Required only to select `IMAGE_PROVIDER=cloudflare_workers_ai`; use an account token with the Workers AI permission required by Cloudflare. FLUX.2-dev has no separate negative-prompt input, so NEXUS rejects a non-empty negative prompt for this provider. Credentials being present does not verify live access, quota, or account billing. |
| `NEXUS_IMAGE_STORAGE_DIR` | Persistent directory for SQLite image metadata and generated image files. |
| `CHAT_RATE_LIMIT_REQUESTS`, `CHAT_RATE_LIMIT_WINDOW_SECONDS` | Per-user chat rate limit. |
| `GUEST_CHAT_MESSAGE_LIMIT` | Lifetime number of successfully completed chat responses allowed to each anonymous Supabase user; defaults to 10. |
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

Chat requests prefer the server-configured Gemini model (`GEMINI_MODEL`). If Gemini is not configured, the default is the first configured provider in this order: Groq, then a free-only OpenRouter model. The existing OpenAI-compatible provider remains explicitly selectable but is not an automatic fallback target. The authenticated `/api/models/registry` endpoint reports safe model metadata; only configured entries can be selected, and configuration does not prove live availability.

When a selected Gemini model fails with a retryable quota/rate-limit or temporary availability/network/timeout error, NEXUS tries Groq only if its model is the allowlisted `openai/gpt-oss-20b`, the account Free tier has been confirmed, and `GROQ_FALLBACK_ENABLED=true`; it then tries OpenRouter's free-only route. The Groq account tier cannot be inferred from the API key, so those settings are false by default. Without the confirmation, fallback skips Groq and proceeds to OpenRouter. A selected Groq model can fall back only to OpenRouter; a selected OpenRouter or existing OpenAI-compatible model has no later fallback. Authentication, permission, malformed request/model, and invalid response errors stop immediately. Groq and OpenRouter are each requested at most once per fallback chain; Gemini retains its existing bounded retry behavior. Fallback is not a guarantee of exactly-once provider billing when an upstream times out after processing a request. Safe backend logs include only provider ID, failure category and upstream status. No provider key or raw error is logged or returned.

Groq lists `openai/gpt-oss-20b` as a supported chat model. Its Developer-tier price is non-zero; Groq documents that a Free-tier account returns to Free-tier rate limits and usage charges stop on downgrade. Therefore NEXUS will not expose Groq as configured unless `GROQ_MODEL=openai/gpt-oss-20b` and the operator sets `GROQ_FREE_TIER_CONFIRMED=true` after checking the account's tier in Groq Console. The flag is an explicit attestation, not a live tier check. Set `GROQ_FALLBACK_ENABLED=true` separately only if that Free-tier account should be used automatically after Gemini failures. If Free-tier status cannot be confirmed, leave both flags false and Groq will not be selected or used as fallback. OpenRouter is configured with `OPENROUTER_MODEL=openrouter/free`, a router documented to select only free models; explicit `:free` variants are also allowed. The free catalog and limits change over time. These integrations have not been live-tested by the automated tests. Gemini chat defaults to `gemini-3.6-flash` (live-verified on the owner's key 2026-12-24; `gemini-3.8-flash` failed there with invalid/overloaded/timeout errors), its image model is configured separately, Gemini requests default to 60 seconds, Groq/OpenRouter requests default to 30 seconds, and image generation defaults to 120 seconds.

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

Guest accounts also have a separate lifetime allowance of 10 successfully completed
assistant responses by default (`GUEST_CHAT_MESSAGE_LIMIT`). It is stored in additional
tables in the existing SQLite image-history database, keyed only by the verified
Supabase user UUID. The tables are created automatically and idempotently at backend
startup; existing image-history rows and files are unchanged. SQLite `BEGIN IMMEDIATE`
transactions reserve a guest slot before provider work and count it only after a valid
assistant response completes. Failed requests release their reservation. Expired
in-flight reservations are cleaned during subsequent quota operations. Permanent
users are not subject to the quota, and converting a guest keeps the same user ID and
history while removing the guest-only restriction.

`GET /api/chat/quota` returns authenticated quota status without returning a user ID.
Guest chat responses include `guest_messages_remaining`; exhausted guests receive
HTTP 429 with the `guest_chat_quota_exhausted` error code. This quota is independent
of the existing request rate limit, which continues to apply to all accounts. Quota
data shares the local SQLite file, so a deployment must use the same durable database
file across backend workers/instances. Separate local disks across multiple hosts do
not share quota state and require a future shared database implementation.

## PDF request size and processing

`POST /api/documents/extract` keeps the existing 10 MiB PDF file limit and also
caps the complete request body, including multipart boundaries and headers.
`PDF_MAX_REQUEST_BODY_BYTES` defaults to 11 MiB and is clamped between 11 and
20 MiB so the default leaves 1 MiB for multipart overhead. The body cap is
applied before FastAPI parses the multipart form and is enforced from received
body chunks even when `Content-Length` is missing or invalid. Oversized bodies
receive a safe HTTP 413 response. PDF parsing and OCR run in a bounded worker
pool so they do not block the async request event loop. Text is normalized
page-by-page; pages with fewer than `PDF_OCR_MIN_SELECTABLE_CHARACTERS`
selectable characters are OCRed only when they contain an embedded image.
Pages with both selectable and OCR text are marked `mixed`. Upload responses
retain the original `extracted_text` field and add per-page extraction metadata
and overlapping retrieval chunks. Chunk text is stored with the existing
extracted text in user- and conversation-scoped IndexedDB; it is not stored in
LocalStorage or on the backend.

OCR uses PyMuPDF to render at up to 150 DPI (capped at 12 megapixels per page)
and `pytesseract` to call the local Tesseract OCR engine. The Python packages
are installed by `pip install -r requirements.txt`; Tesseract itself is a
separate system installation and is not bundled with the Python wrapper. Install
Tesseract with English language data using the [official installation guide](https://tesseract-ocr.github.io/tessdoc/Installation.html).
On Windows, set `TESSERACT_CMD` to the executable path only when it is not on
`PATH`. If OCR components are unavailable, selectable-text PDFs still work;
scanned-page uploads return a safe setup error instead of silently accepting
empty text. The default total processing limit is 120 seconds, each OCR page is
limited to 20 seconds, and at most two PDF jobs run concurrently per backend
process. Limits are local to one process.

Chat retrieves relevant page-aware chunks from only the currently selected
conversation's IndexedDB records, using a bounded lexical BM25-style ranker.
It sends up to 30,000 retrieved characters through the existing authenticated
chat API and configured provider. The model instructions treat PDF content as
untrusted reference data, require page citations when page metadata is present,
and direct it to say when supplied passages do not support an answer. The
“Summarize PDFs” action uses the normal chat flow and guest quota; for long files
it samples chunks across the document rather than sending the entire PDF.
Retrieval and PDFs remain browser-local and are unavailable on another device
or after browser storage is cleared. Existing pre-chunking records continue to
work using bounded text chunks with no fabricated page numbers.

## Generated image history storage

Successfully generated PNG images are stored as files, while prompts, UUIDs,
timestamps, dimensions, and status are stored in SQLite. By default both are
kept under `backend/data/` (`images/<uuid>.png` and
`image_history.sqlite3`). Override this location with
`NEXUS_IMAGE_STORAGE_DIR` in `backend/.env` or the process environment. The
directory is created automatically. Keep it on persistent disk: deleting it
deletes the image history. The data directory is excluded from Git.

## Owner identity and creator context

The optional owner profile is bound only by `NEXUS_OWNER_USER_ID`, which must
be the UUID of the creator's permanent Supabase account. It is checked against
the verified bearer-token principal on the backend; display names, emails,
request fields, and guest identities never grant owner access. Leave the
setting empty to disable owner recognition and creator context. To enable it,
confirm the intended account's UUID in the Supabase dashboard, set that UUID in
the backend environment, and restart FastAPI. Do not use the frontend to set
or submit the owner UUID.

The authenticated owner can read and update the profile in Settings. Profile
fields are stored in the existing persistent `image_history.sqlite3` database
in the `nexus_owner_profiles` table, so the existing SQLite backup procedure
includes them. The profile API returns 404 to guests and every other account.
AI Chat receives these fields only for a verified, non-anonymous request from
the configured UUID. The values are supplied as factual context and are not
used as credentials or instructions. Invalid or missing owner UUID
configuration disables this feature safely.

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
- `app/api/routes/coding.py` handles authenticated Coding Assistant requests through the shared provider-neutral chat completion service.
- `app/api/routes/presentations.py` generates authenticated slide outlines and PowerPoint files through the shared provider-neutral chat completion service.
- `app/schemas/health.py` validates the JSON returned by that endpoint.
- `app/schemas/chat.py` validates chat request and response bodies.
- `app/core/config.py` centralizes the small set of environment-based settings.
- `app/services/gemini_chat.py` contains the Google Gen AI SDK adapter.
- `tests/` covers health, CORS, chat validation and mocked provider behavior.
- Coding Assistant uses `POST /api/coding/assist`, the configured chat model registry, and its own per-user sliding-window rate limit. The default is 10 requests per 60 seconds; configure `CODING_ASSISTANT_RATE_LIMIT_REQUESTS` and `CODING_ASSISTANT_RATE_LIMIT_WINDOW_SECONDS`. Request bodies are capped at 200 KiB by default (`CODING_ASSISTANT_MAX_REQUEST_BODY_BYTES`) in addition to field limits. Guest coding responses share the existing durable successful-response quota with chat. No submitted code is executed.
- Presentation Generator uses authenticated `POST /api/presentations/generate` and the configured chat model. It accepts either a topic or text extracted from a PDF by the existing authenticated PDF extraction endpoint. Source text is bounded to 60,000 characters, request bodies default to 512 KiB, and the endpoint defaults to 3 requests per user per 300 seconds. Configure `PRESENTATION_RATE_LIMIT_REQUESTS`, `PRESENTATION_RATE_LIMIT_WINDOW_SECONDS`, and `PRESENTATION_MAX_REQUEST_BODY_BYTES`. Generated PPTX files are returned to the caller and are not persisted. Successful guest presentations count against the existing successful guest AI-response quota.
- `requirements.txt` lists the runtime and test packages for this backend only.
