"""Last-known AI provider outcomes, in memory only.

Honest status: this records what actually happened on recent requests in
this process. It is not a live probe and resets on restart; the UI labels
it "last known" accordingly. No secrets or message content are stored.
"""

import threading
from datetime import datetime, timezone

_lock = threading.Lock()
_outcomes: dict[str, dict] = {}


def record_provider_outcome(provider_id, *, ok, category=None, latency_ms=None, fallback_used=False):
    entry = {
        "last_status": "ok" if ok else "error",
        "last_category": None if ok else (category or "unavailable"),
        "last_latency_ms": latency_ms,
        "last_fallback_used": bool(fallback_used),
        "last_checked_at": datetime.now(timezone.utc).isoformat(),
    }
    with _lock:
        _outcomes[provider_id] = entry
    return entry


def provider_health_snapshot():
    with _lock:
        return {key: dict(value) for key, value in _outcomes.items()}


def reset_provider_health():
    with _lock:
        _outcomes.clear()
