"""Web Push delivery via pywebpush (VAPID + RFC 8291 payload encryption).

Keys come only from server environment variables:
``VAPID_PUBLIC_KEY``, ``VAPID_PRIVATE_KEY``, ``VAPID_SUBJECT``. The private
key never leaves the server; the public key is served to authenticated
clients so the browser can subscribe. When any value is absent, push is
disabled gracefully and status endpoints say so honestly instead of
pretending closed-app notifications work.
"""

from __future__ import annotations

import json
import logging

from app.core.config import settings
from app.services.reminders import PushSendError

logger = logging.getLogger(__name__)


def vapid_configuration() -> dict:
    """Which VAPID settings are present (names only, never values)."""
    public = (settings.vapid_public_key or "").strip()
    private = (settings.vapid_private_key or "").strip()
    subject = (settings.vapid_subject or "").strip()
    missing = [
        name
        for name, value in (
            ("VAPID_PUBLIC_KEY", public),
            ("VAPID_PRIVATE_KEY", private),
            ("VAPID_SUBJECT", subject),
        )
        if not value
    ]
    return {
        "configured": not missing,
        "missing": missing,
        "public_key": public or None,
    }


def _pywebpush_available() -> bool:
    try:
        import pywebpush  # noqa: F401
    except ImportError:
        return False
    return True


def push_configured() -> bool:
    return vapid_configuration()["configured"] and _pywebpush_available()


def make_push_sender():
    """Return a sender callable, or None when push is not configured.

    Sender protocol (see reminders.run_reminder_tick):
    ``sender(subscription, payload, ttl_seconds) -> None`` raising
    PushSendError on failure; 404/410 mark the subscription as gone.
    """
    config = vapid_configuration()
    if not config["configured"]:
        return None
    if not _pywebpush_available():
        logger.warning("web_push_disabled category=pywebpush_missing")
        return None
    private_key = (settings.vapid_private_key or "").strip()
    subject = (settings.vapid_subject or "").strip()

    def send(subscription: dict, payload: dict, ttl_seconds: int) -> None:
        from pywebpush import WebPushException, webpush

        try:
            webpush(
                subscription_info={
                    "endpoint": subscription["endpoint"],
                    "keys": {
                        "p256dh": subscription["p256dh"],
                        "auth": subscription["auth"],
                    },
                },
                data=json.dumps(payload),
                vapid_private_key=private_key,
                vapid_claims={"sub": subject},
                ttl=max(0, int(ttl_seconds)),
                timeout=10,
            )
        except WebPushException as error:
            status_code = getattr(getattr(error, "response", None), "status_code", None)
            if status_code in {404, 410}:
                raise PushSendError("subscription_gone", status_code) from None
            if status_code in {401, 403}:
                # VAPID rejected by the push service: operator config issue,
                # retrying the same keys will not help within this window.
                raise PushSendError("vapid_rejected", status_code) from None
            raise PushSendError("push_service_error", status_code) from None
        except Exception:
            raise PushSendError("push_send_failed") from None

    return send
