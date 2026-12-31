# NEXUS — Personal AI Execution Assistant

> **Not just an AI that answers. An AI that helps you get things done.**

NEXUS is a personal AI assistant I built as a student project. It chats, manages
your tasks, remembers what matters to you, reminds you on time, understands
voice, and reads your PDFs — and whenever it wants to
*change* something (create/edit/delete a task, save a memory), it shows you a
preview first and waits for your confirmation.

**🔗 Live demo:** https://nexus-staging-b2zl.onrender.com

> ⏳ **Please note:** the demo runs on free hosting, so the server sleeps when
> nobody is using it. The first load can take **about a minute** while it
> wakes up — after that it runs normally. Demo data may also reset when a new
> version is deployed. This is a student portfolio project, not a paid product.

You can try it as a guest, or sign in with Google / email.

---

## ✨ Features

### AI Assistant
- Large, clean chat interface with conversation history and a model selector
  in the side rail
- **Two AI providers with automatic fallback** — Google Gemini
  (`gemini-3.6-flash`) and OpenRouter free models; if one fails, the other
  answers, and the chat side rail shows each provider's last-known status
  from real requests
- Web search (Tavily) when a question needs current information
- Personalization: response style (concise / balanced / detailed), chat
  language (English / Hinglish), and preferred focus hours
- **Chat knows your study state**: recent Study Session scores, weak
  topics, study tasks due today/tomorrow, and study-related memories are
  part of the assistant's context, so *"what should I study today?"*
  answers from your real weak topics instead of guessing
- **Chat can start a Study Session**: say *"I want to study organic
  chemistry for 45 minutes"* (Roman Hinglish works too) and NEXUS shows
  a confirm-first proposal card; confirming creates the session and
  opens it ready to study. Nothing is created without confirmation
- **Weekly teacher report**: the dashboard shows your last 7 days —
  studied time, average score, daily trend, streak, weak and strong
  topics, revision tasks due/overdue, and teacher tips for what to fix
  next. Numbers are computed from your own saved sessions; AI tips are
  an enhancement and the report still works if a provider is down

### Tasks the AI can actually manage
- Say *"add a task to practise DSA tomorrow at 6 PM"* — NEXUS shows a
  **proposal card**, and only saves after you confirm
- Edit, delete, complete, and reopen tasks the same confirm-first way
- Multi-task plans from one request: *"Plan my exam week: maths revision
  Monday 7 AM, physics Tuesday 7 AM, mock test Wednesday"*
- *"What's due today?"* and *"What should I do next?"* answered from your
  real tasks, with reasons
- Dashboard agenda: overdue / today / due in the next 24 hours

### Reminders
- In-app bell with reminder count and list
- Browser notifications while the tab is open
- **Web Push** notifications (backend scheduler + service worker) with a
  test-notification button in Settings
- Configurable lead time (15 minutes / 1 hour / 1 day)

### AI Study Session
- Pick a topic (or start from a task) and a study time — NEXUS builds a
  **study pack**: revision notes plus a 5-question quiz
- A timer runs while you study (pause/resume, finish early); the session is
  saved server-side, so a refresh does not lose it
- Answer the quiz in your own words — the AI checks each answer, explains
  exactly what was wrong or missing, and shows the correct answer
- Every session ends with a **report**: score, weak topics, what to revise,
  and a suggested next step
- From the report you can confirm a revision task for tomorrow and save your
  weak topics to Personal Memory — both only after your explicit confirmation

### Personal Memory
- Tell NEXUS *"Remember that I prefer morning study"* — it proposes saving it,
  and only saves on confirmation. It never silently stores personal details
- Saved memories are used to personalize later chats, including weak topics
  saved from study-session reports

### Voice
- Push-to-talk mic in the chat composer (browser Web Speech API); the
  transcript lands in the editable composer and is **never auto-sent**
- Listen / Stop text-to-speech on any AI reply

### More tools
- **PDF Tools** — upload a PDF and chat with its contents (with OCR fallback)
- **Coding Assistant** and **Presentations** generators
- **Analytics** for usage and activity

---

## 📸 Screenshots

<!-- TODO (owner): add screenshots here, e.g.
![Dashboard](docs/screenshots/dashboard.png)
![AI Assistant](docs/screenshots/ai-assistant.png)
![Task proposal](docs/screenshots/task-proposal.png)
-->

_Screenshots coming soon — or just open the [live demo](https://nexus-staging-b2zl.onrender.com)._

---

## 🛠️ Tech stack

| Layer | Technology |
|---|---|
| Frontend | React 19, Vite, Tailwind CSS, Framer Motion, Lucide icons |
| Backend | Python, FastAPI, Uvicorn |
| Database | SQLite (single-file, additive migrations) |
| Auth | Supabase Auth — Google OAuth, email/password, guest sessions |
| AI providers | Google Gemini, OpenRouter (OpenAI-compatible adapter), Groq-ready |
| Web search | Tavily |
| Push | Web Push (pywebpush) + service worker, VAPID keys from env |
| Voice | Browser Web Speech API (recognition + synthesis) |
| PDF | PyMuPDF, pypdf, Tesseract OCR |
| Hosting | Render (Docker, free tier) — one service serves API + frontend |

## 🏗️ Architecture

```
Browser (React SPA)
   │  same-origin /api calls
   ▼
FastAPI backend ──► Supabase Auth (identity verification)
   │            ──► Gemini / OpenRouter (chat, with cross-provider fallback)
   │            ──► Tavily (web search)
   │            ──► Web Push services (reminders)
   ▼
SQLite (tasks, study sessions, memories, reminders, push subscriptions, audit log, image history)
```

- The Docker image builds the frontend and FastAPI serves it, so the whole
  app runs on **one origin** — no CORS chicken-and-egg.
- A background scheduler inside the backend claims due reminders and sends
  Web Push notifications (exactly-once claim, retries, missed-reminder grace
  window).
- Clear requests (explicit task lists, agenda questions, "what next") are
  parsed **deterministically without an AI call**, so they stay fast and
  reliable even when a free AI provider is slow.

## 🔐 Security & confirmation model

AI actions never change your data silently:

1. **Preview + explicit confirmation** — every AI-proposed create / edit /
   delete / complete / memory-save shows a proposal card. Nothing executes
   before you confirm; Cancel makes zero API calls.
2. **Verified ownership** — the backend derives your identity from Supabase
   auth; user IDs from the frontend are never trusted. Every query is
   owner-scoped.
3. **Expected-version checks** — edits/deletes carry the version you saw;
   if the task changed meanwhile, the action conflicts safely instead of
   overwriting.
4. **Idempotency** — confirmation keys make retries safe: replaying the same
   confirmation returns the stored result instead of duplicating work, and
   an audit table records executed actions.
5. **Secrets stay server-side** — API keys live only in environment
   variables; the VAPID private key never reaches the frontend.
6. **Rate limits + guest quota** protect the free AI provider quotas.

## 🚀 Run it locally (Windows / PowerShell)

Prerequisites: Node.js, Python 3.11+, and a free
[Supabase](https://supabase.com) project. AI keys: a free
[Google AI Studio](https://aistudio.google.com) key and/or a free
[OpenRouter](https://openrouter.ai) key; optional Tavily key for web search.

**1. Clone and install**

```powershell
git clone https://github.com/neerajpandey-codes/NEXUS.git
cd NEXUS
npm.cmd install
cd backend
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
cd ..
```

**2. Configure environment** — copy `backend\.env.example` to `backend\.env`
and `.env.example` to `.env`, then fill in your own values (names below).
Never commit real keys.

**3. Start the backend** (terminal 1)

```powershell
cd backend
.\.venv\Scripts\python.exe -m uvicorn app.main:app --reload --host 127.0.0.1 --port 8000
```

**4. Start the frontend** (terminal 2, repo root)

```powershell
npm.cmd run dev
```

Open http://localhost:5173 (backend API: http://127.0.0.1:8000).

### Environment variables (names only)

Frontend (`.env`): `VITE_API_BASE_URL`, `VITE_SUPABASE_URL`,
`VITE_SUPABASE_PUBLISHABLE_KEY`.

Backend (`backend\.env`) — the essentials: `SUPABASE_URL`,
`SUPABASE_PUBLISHABLE_KEY`, `CORS_ALLOWED_ORIGINS`, `GEMINI_API_KEY`,
`GEMINI_MODEL` (default `gemini-3.6-flash`), `OPENROUTER_API_KEY`,
`OPENROUTER_MODEL` (default `openrouter/free`), `TAVILY_API_KEY`,
`IMAGE_PROVIDER`, `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT`
(push is optional — without VAPID keys it disables gracefully).
See `backend\.env.example` for the full list with defaults.

## 🧪 Tests

- Backend: ~667 tests passing (`pytest` in `backend/`)
- Frontend: ~348/349 passing (`npm.cmd run test:frontend`; one known
  locale time-format failure)
- Every phase was live-tested on the deployed demo before being called done

## 🗺️ Roadmap

- [x] Tasks, AI create/edit/delete with confirmation
- [x] Personal Memory, personalization (incl. Hinglish replies)
- [x] Reminders: bell, browser notifications, Web Push scheduler
- [x] Voice input + text-to-speech
- [x] Action Engine: complete/reopen, multi-task plans, memory save
- [x] Provider reliability: fallback, health status, friendly retries
- [x] Final professional UI
- [x] AI Study Session: notes + timer + quiz + graded report + confirmed revision task
- [x] Chat connected to study: weak-topic-aware answers + confirm-first session proposals from chat
- [ ] Persistent storage + always-on hosting (paid tier, future)
- [ ] Cross-device preference sync
- [ ] Custom domain

## 👤 About

Built by **Neeraj Pandey**, a student at Graphic Era Hill University
(Haldwani, Uttarakhand) and backend developer in hackathon team **CredX**.
After AI integration failed me in two hackathons, I built NEXUS to learn how
to ship AI features that actually work end to end — with confirmation,
fallbacks, and honest testing.

- GitHub: https://github.com/neerajpandey-codes
- LinkedIn: https://www.linkedin.com/in/neeraj-pandey-a38786416

---

*If the live demo takes a minute to open, that's the free server waking up —
thanks for your patience!*
