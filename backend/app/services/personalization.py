"""Phase 7 personalization: preferences, next-task ranking, memory suggestions.

Deterministic and read-only except for returning a memory *suggestion* that the
existing Action Engine turns into a confirm-first proposal. Nothing here saves
anything silently.
"""

from __future__ import annotations

import re
from datetime import datetime, timezone as utc_timezone

from app.services.task_assistant import resolve_user_timezone

_NEXT_TASK_PATTERNS = (
    re.compile(r"\bwhat should i (?:do|work on|start|focus on)(?: next| now| first)?\b", re.I),
    re.compile(r"\bwhat(?:'s| is) (?:my )?next(?: task)?\b", re.I),
    re.compile(r"\bwhich task should i (?:do|start|pick)(?: next| first)?\b", re.I),
    re.compile(r"\b(?:suggest|recommend) (?:my )?next task\b", re.I),
    re.compile(r"\bab (?:kya|konsa task) kar(?:u|un|na chahiye)\b", re.I),
    re.compile(r"\bnext task (?:kya|konsa) hai\b", re.I),
    # Phase C1: study-flavoured "what next" questions answer from real
    # tasks + weak topics instead of a model guess.
    re.compile(r"\baaj kya (?:padhu|padhna chahiye|karu|karun)\b", re.I),
    re.compile(r"\bkya padhna chahiye\b", re.I),
    re.compile(r"\bwhat should i study\b", re.I),
    re.compile(r"\bwhich (?:topic|subject|chapter) should i study\b", re.I),
)

# Conservative durable-preference statements. Questions and one-off/temporary
# statements are excluded by the guards in durable_preference_content().
_PREFERENCE_PATTERNS = (
    re.compile(r"^\s*i (?:really )?(?:prefer|like|love|enjoy) (?P<rest>.{3,160}?)\s*[.!]?\s*$", re.I),
    re.compile(r"^\s*i usually (?P<rest>.{3,160}?)\s*[.!]?\s*$", re.I),
    re.compile(r"^\s*i (?:study|work|wake up|sleep|exercise|practise|practice) (?P<rest>(?:at|in|every|daily|on).{2,120}?)\s*[.!]?\s*$", re.I),
    re.compile(r"^\s*my (?:favourite|favorite|preferred) (?P<rest>.{3,160}?)\s*[.!]?\s*$", re.I),
    re.compile(r"^\s*i(?:'m| am) (?:preparing|studying) for (?P<rest>.{3,160}?)\s*[.!]?\s*$", re.I),
    re.compile(r"^\s*mujhe (?P<rest>.{3,140}?) pasand hai\s*[.!]?\s*$", re.I),
    re.compile(r"^\s*main (?:roz|daily|usually) (?P<rest>.{3,140}?)\s*[.!]?\s*$", re.I),
)
_TEMPORARY_MARKERS = re.compile(
    r"\b(?:today|tonight|right now|now|this time|for now|tomorrow|yesterday)\b", re.I
)


def preference_instruction(preferences) -> str | None:
    """System-context instruction from validated user preferences, or None."""
    if preferences is None:
        return None
    parts = []
    style = getattr(preferences, "response_style", "balanced")
    if style == "concise":
        parts.append("Keep natural-language answers concise and to the point.")
    elif style == "detailed":
        parts.append("Give detailed, well-structured natural-language answers with examples where helpful.")
    language = getattr(preferences, "language", "english")
    if language == "hinglish":
        parts.append(
            "Reply in Roman Hinglish (Hindi written in Roman script mixed with English), "
            "warm and informal, unless the user asks for another language."
        )
    start = getattr(preferences, "focus_start_hour", None)
    end = getattr(preferences, "focus_end_hour", None)
    if isinstance(start, int) and isinstance(end, int):
        parts.append(
            f"The user's preferred focus hours are {start:02d}:00-{end:02d}:00 local time; "
            "prefer scheduling suggestions inside that window."
        )
    if not parts:
        return None
    return (
        "User preferences (apply to natural-language replies only; never change any "
        "requested structured/JSON output format): " + " ".join(parts)
    )


def is_next_task_request(message: str) -> bool:
    return any(pattern.search(message or "") for pattern in _NEXT_TASK_PATTERNS)


def _due(task: dict) -> datetime | None:
    raw = task.get("due_at")
    if not raw:
        return None
    try:
        parsed = datetime.fromisoformat(str(raw).replace("Z", "+00:00"))
    except ValueError:
        return None
    return parsed if parsed.tzinfo is not None else parsed.replace(tzinfo=utc_timezone.utc)


def rank_next_tasks(tasks: list[dict], *, now: datetime) -> list[tuple[int, datetime | None, dict, str]]:
    """Overdue first (most overdue), then due today, upcoming, unscheduled."""
    ranked = []
    for task in tasks:
        if str(task.get("status") or "") == "completed":
            continue
        due = _due(task)
        if due is None:
            ranked.append((3, None, task, "no due date set, so it is easy to forget"))
        elif due < now:
            ranked.append((0, due, task, "it is overdue"))
        elif due.date() == now.date():
            ranked.append((1, due, task, "it is due today"))
        else:
            ranked.append((2, due, task, "it is your next scheduled task"))
    ranked.sort(key=lambda item: (item[0], item[1] is None, item[1]))
    return ranked


def build_next_task_response(
    tasks: list[dict], *, timezone_name: str, now: datetime, preferences=None,
    study_note: str | None = None,
) -> str:
    zone = resolve_user_timezone(timezone_name)
    local_now = now.astimezone(zone)
    ranked = rank_next_tasks(tasks, now=local_now)
    hinglish = getattr(preferences, "language", "english") == "hinglish"
    if not ranked:
        base = (
            "Abhi koi open task nahi hai bhai. Ek task add karo, phir main bata dunga pehle kya karna hai."
            if hinglish else
            "You have no open tasks. Add one in My Tasks or ask me to create a task, "
            "and I will help you pick what to do first."
        )
        return f"{base}\n\n{study_note}" if study_note else base
    _, due, task, reason = ranked[0]
    due_label = ""
    if due is not None:
        local_due = due.astimezone(zone)
        due_label = f" ({local_due.strftime('%a %d %b, %I:%M %p').replace(' 0', ' ')})"
    if hinglish:
        lines = [f"Pehle **{task['title']}**{due_label} karo — kyunki {reason}."]
    else:
        lines = [f"Do **{task['title']}**{due_label} next — because {reason}."]
    if len(ranked) > 1:
        following = ", ".join(str(item[2]["title"]) for item in ranked[1:4])
        lines.append((f"Uske baad: {following}." if hinglish else f"After that: {following}."))
    start = getattr(preferences, "focus_start_hour", None)
    end = getattr(preferences, "focus_end_hour", None)
    if isinstance(start, int) and isinstance(end, int):
        if start <= local_now.hour < end:
            lines.append(
                f"Ye tumhare focus hours ({start:02d}:00-{end:02d}:00) ke andar hai, sahi time hai."
                if hinglish else
                f"You are inside your preferred focus hours ({start:02d}:00-{end:02d}:00), so this is a good time to start."
            )
        else:
            lines.append(
                f"Tumhare focus hours {start:02d}:00-{end:02d}:00 hain; chaho toh wahi schedule kar lo."
                if hinglish else
                f"Your preferred focus hours are {start:02d}:00-{end:02d}:00 if you would rather schedule it then."
            )
    if study_note:
        lines.append(study_note)
    return "\n\n".join(lines)


def durable_preference_content(message: str) -> str | None:
    """Return a memory suggestion for a durable preference statement, else None.

    Conservative by design: questions, temporary statements and commands never
    become suggestions, and a suggestion is only ever a confirm-first proposal.
    """
    text = " ".join((message or "").split()).strip()
    if not text or text.endswith("?") or _TEMPORARY_MARKERS.search(text):
        return None
    if re.search(r"\b(?:add|create|delete|remove|schedule|remind|complete|mark)\b", text, re.I):
        return None
    for pattern in _PREFERENCE_PATTERNS:
        if pattern.search(text):
            content = text.rstrip(".!").strip()
            if content and content[0].islower():
                content = content[0].upper() + content[1:]
            return content[:500] if len(content) >= 8 else None
    return None
