"""Weekly study report aggregation (Phase C2).

Deterministic first: every number and the fallback tips are computed from
the owner's own saved sessions/tasks, so the dashboard is never empty or
broken when an AI provider is slow or down. The optional AI tips call is
compact (three short strings) and any failure simply keeps the
deterministic tips.
"""

import json
import re
from collections import Counter
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError


def resolve_zone(name: str | None):
    try:
        return ZoneInfo(name) if name else timezone.utc
    except (ZoneInfoNotFoundError, ValueError):
        return timezone.utc


def _parse(value):
    if not value:
        return None
    try:
        parsed = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    except ValueError:
        return None
    return parsed if parsed.tzinfo else parsed.replace(tzinfo=timezone.utc)


def _is_revision_task(task: dict) -> bool:
    title = (task.get("title") or "").strip().casefold()
    description = (task.get("description") or "").casefold()
    return title.startswith("revise ") or "revision from your study session" in description


def _deterministic_tips(summary: dict) -> list[str]:
    tips: list[str] = []
    weak = summary["weak_topics"]
    if weak:
        top = weak[0]
        tips.append(
            f"Start with {top['topic']} — it came up weak {top['count']} "
            f"{'time' if top['count'] == 1 else 'times'} this week. "
            "Re-read that part of your notes, then write the key idea in your own words before the quiz."
        )
    if summary["revision_overdue_count"]:
        tips.append(
            f"You have {summary['revision_overdue_count']} overdue revision "
            f"{'task' if summary['revision_overdue_count'] == 1 else 'tasks'}. "
            "Clear the oldest one first — a short 5-minute session beats waiting for a long one."
        )
    if summary["completed_sessions"] and summary["average_score"] is not None:
        if summary["average_score"] >= 4:
            tips.append(
                "Your scores are strong this week. Move to the next topic, or pick a harder chapter to keep the streak honest."
            )
        elif summary["average_score"] < 2.5:
            tips.append(
                "Scores are low this week, and that is useful information, not failure. "
                "Slow down: study one subtopic at a time and answer the quiz without looking back at the notes."
            )
    if summary["streak_days"] >= 2:
        tips.append(
            f"You have studied {summary['streak_days']} days in a row. "
            "One short session today keeps the streak alive."
        )
    elif summary["completed_sessions"] == 0:
        tips.append(
            "No completed session this week yet. Pick one topic, study for 5 minutes, "
            "and let the quiz show you exactly where you stand."
        )
    if not tips:
        tips.append("Keep the loop going: one session, one quiz, one revision task at a time.")
    return tips[:3]


def build_weekly_summary(sessions: list[dict], tasks: list[dict], *, zone, now=None) -> dict:
    """Aggregate the last 7 local days (including today) for one owner.

    ``sessions``/``tasks`` must already be owner-scoped by the caller.
    """
    now_local = (now or datetime.now(timezone.utc)).astimezone(zone)
    today = now_local.date()
    days = [today - timedelta(days=offset) for offset in range(6, -1, -1)]
    window_start = days[0]

    def local_date(session):
        moment = _parse(session.get("completed_at") or session.get("created_at"))
        return moment.astimezone(zone).date() if moment else None

    in_window = []
    for session in sessions:
        day = local_date(session)
        if day is not None and window_start <= day <= today:
            in_window.append((day, session))
    completed = [(day, s) for day, s in in_window if s.get("status") == "completed" and s.get("report")]

    total_studied = sum(max(0, int(s.get("studied_seconds") or 0)) for _day, s in in_window)
    scores = [s["report"]["score"] for _day, s in completed]
    totals = [s["report"].get("total_questions") or 5 for _day, s in completed]
    average_score = round(sum(scores) / len(scores), 2) if scores else None
    average_percent = (
        round(100 * sum(scores) / sum(totals)) if scores and sum(totals) else None
    )

    trend = []
    for day in days:
        day_completed = [s for d, s in completed if d == day]
        day_sessions = [s for d, s in in_window if d == day]
        trend.append({
            "date": day.isoformat(),
            "sessions": len(day_sessions),
            "completed_sessions": len(day_completed),
            "studied_seconds": sum(max(0, int(s.get("studied_seconds") or 0)) for s in day_sessions),
            "average_score": (
                round(sum(s["report"]["score"] for s in day_completed) / len(day_completed), 2)
                if day_completed else None
            ),
        })

    weak_counter: Counter = Counter()
    strong_counter: Counter = Counter()
    for _day, session in completed:
        for topic in session["report"].get("weak_topics") or []:
            if isinstance(topic, str) and topic.strip():
                weak_counter[topic.strip()] += 1
        for result in session.get("results") or []:
            subtopic = (result.get("subtopic") or "").strip()
            if not subtopic:
                continue
            if result.get("correct"):
                strong_counter[subtopic] += 1
    for topic in list(strong_counter):
        if topic in weak_counter:
            del strong_counter[topic]

    weak_topics = [
        {"topic": topic, "count": count}
        for topic, count in weak_counter.most_common(5)
    ]
    strong_topics = [
        {"topic": topic, "count": count}
        for topic, count in strong_counter.most_common(5)
    ]

    studied_days = {
        day for day, session in in_window
        if session.get("status") == "completed" or int(session.get("studied_seconds") or 0) > 0
    }
    streak = 0
    cursor = today if today in studied_days else today - timedelta(days=1)
    while cursor in studied_days:
        streak += 1
        cursor -= timedelta(days=1)

    revision_tasks = []
    overdue_count = 0
    due_today_count = 0
    for task in tasks:
        if task.get("status") == "completed" or not _is_revision_task(task):
            continue
        due = _parse(task.get("due_at"))
        due_day = due.astimezone(zone).date() if due else None
        state = "upcoming"
        if due_day is not None and due_day < today:
            state = "overdue"
            overdue_count += 1
        elif due_day == today:
            state = "due_today"
            due_today_count += 1
        revision_tasks.append({
            "id": task["id"],
            "title": task.get("title") or "",
            "due_at": task.get("due_at"),
            "state": state,
        })
    revision_tasks.sort(key=lambda item: item["due_at"] or "9999")

    unfinished = next(
        (s for _day, s in sorted(in_window, key=lambda pair: pair[1].get("created_at") or "", reverse=True)
         if s.get("status") != "completed"),
        None,
    )
    suggested_topic = (
        weak_topics[0]["topic"] if weak_topics
        else (completed[-1][1]["topic"] if completed else None)
    )

    summary = {
        "window_start": window_start.isoformat(),
        "window_end": today.isoformat(),
        "has_data": bool(in_window),
        "total_sessions": len(in_window),
        "completed_sessions": len(completed),
        "total_studied_seconds": total_studied,
        "average_score": average_score,
        "average_percent": average_percent,
        "streak_days": streak,
        "trend": trend,
        "weak_topics": weak_topics,
        "strong_topics": strong_topics,
        "revision_tasks": revision_tasks[:5],
        "revision_due_today_count": due_today_count,
        "revision_overdue_count": overdue_count,
        "unfinished_topic": unfinished["topic"] if unfinished else None,
        "suggested_next_topic": suggested_topic,
        "tips": [],
        "tips_source": "deterministic",
    }
    summary["tips"] = _deterministic_tips(summary)
    return summary


def build_tips_request(summary: dict) -> tuple[str, str]:
    """Compact AI tips request; the model only sees aggregated numbers."""
    facts = {
        "completed_sessions": summary["completed_sessions"],
        "studied_minutes": round(summary["total_studied_seconds"] / 60),
        "average_score_out_of_5": summary["average_score"],
        "streak_days": summary["streak_days"],
        "weak_topics": [item["topic"] for item in summary["weak_topics"]],
        "strong_topics": [item["topic"] for item in summary["strong_topics"]],
        "revision_overdue": summary["revision_overdue_count"],
    }
    message = (
        "A student studied with an AI teacher this week. Aggregated facts: "
        + json.dumps(facts)
        + ". Give exactly 3 short, specific study tips (max 25 words each): "
        "where the mistake pattern is, how to fix it, and what to do today. "
        'Reply with JSON only: {"tips": ["...", "...", "..."]}'
    )
    instruction = (
        "You are a supportive teacher. Be specific and honest, never invent "
        "facts beyond the given aggregates. JSON only, no markdown."
    )
    return message, instruction


def validate_tips(text: str) -> list[str]:
    """Validate compact AI tips; raises ValueError on anything unusable."""
    cleaned = re.sub(r"^```(?:json)?|```$", "", (text or "").strip(), flags=re.MULTILINE).strip()
    start, end = cleaned.find("{"), cleaned.rfind("}")
    if start < 0 or end <= start:
        raise ValueError("No JSON object in tips response.")
    payload = json.loads(cleaned[start:end + 1])
    tips = payload.get("tips") if isinstance(payload, dict) else None
    if not isinstance(tips, list) or not 1 <= len(tips) <= 3:
        raise ValueError("Tips must be a list of 1-3 strings.")
    result = []
    for tip in tips:
        if not isinstance(tip, str) or not tip.strip():
            raise ValueError("Each tip must be non-empty text.")
        result.append(tip.strip()[:240])
    return result
