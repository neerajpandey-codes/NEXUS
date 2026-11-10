"""Bounded, process-local per-user sliding-window rate limiting."""

from collections import deque
from dataclasses import dataclass, field
import math
import threading
import time
from typing import Callable
from uuid import UUID

from fastapi import HTTPException, status

MAX_TRACKED_USER_BUCKETS = 10_000
CLEANUP_INTERVAL_SECONDS = 30


class RateLimitExceeded(Exception):
    """Raised when a user has exhausted one endpoint's request allowance."""

    def __init__(self, retry_after_seconds: int) -> None:
        self.retry_after_seconds = max(1, retry_after_seconds)


class RateLimitCapacityExceeded(Exception):
    """Raised when the bounded in-memory limiter cannot track another user."""


@dataclass
class _Bucket:
    window_seconds: int
    timestamps: deque[float] = field(default_factory=deque)


class UserRateLimiter:
    """Thread-safe sliding window keyed by endpoint and verified user UUID.

    This state belongs to one Python process and is intentionally bounded. It
    is not shared between workers or hosts.
    """

    def __init__(
        self,
        *,
        max_buckets: int = MAX_TRACKED_USER_BUCKETS,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        if max_buckets < 1:
            raise ValueError("max_buckets must be positive")
        self._max_buckets = max_buckets
        self._clock = clock
        self._buckets: dict[tuple[str, UUID], _Bucket] = {}
        self._next_cleanup = 0.0
        self._lock = threading.Lock()

    def clear(self) -> None:
        """Clear state; primarily useful for deterministic test isolation."""
        with self._lock:
            self._buckets.clear()
            self._next_cleanup = 0.0

    def _prune(self, now: float) -> None:
        expired_keys: list[tuple[str, UUID]] = []
        for key, bucket in self._buckets.items():
            cutoff = now - bucket.window_seconds
            while bucket.timestamps and bucket.timestamps[0] <= cutoff:
                bucket.timestamps.popleft()
            if not bucket.timestamps:
                expired_keys.append(key)
        for key in expired_keys:
            self._buckets.pop(key, None)

    def check(self, endpoint: str, user_id: UUID, *, limit: int, window_seconds: int) -> None:
        if limit < 1 or window_seconds < 1:
            raise ValueError("Rate-limit settings must be positive")
        now = self._clock()
        key = (endpoint, user_id)
        with self._lock:
            if now >= self._next_cleanup or len(self._buckets) >= self._max_buckets:
                self._prune(now)
                self._next_cleanup = now + CLEANUP_INTERVAL_SECONDS

            bucket = self._buckets.get(key)
            if bucket is not None:
                bucket.window_seconds = window_seconds
                cutoff = now - window_seconds
                while bucket.timestamps and bucket.timestamps[0] <= cutoff:
                    bucket.timestamps.popleft()
                if not bucket.timestamps:
                    self._buckets.pop(key, None)
                    bucket = None

            if bucket is None:
                if len(self._buckets) >= self._max_buckets:
                    raise RateLimitCapacityExceeded
                bucket = _Bucket(window_seconds=window_seconds)
                self._buckets[key] = bucket

            if len(bucket.timestamps) >= limit:
                retry_after = math.ceil(bucket.timestamps[0] + window_seconds - now)
                raise RateLimitExceeded(retry_after)
            bucket.timestamps.append(now)


user_rate_limiter = UserRateLimiter()


def enforce_user_rate_limit(
    *, endpoint: str, user_id: UUID, limit: int, window_seconds: int
) -> None:
    """Apply one policy and translate limiter outcomes into safe HTTP errors."""
    try:
        user_rate_limiter.check(
            endpoint, user_id, limit=limit, window_seconds=window_seconds
        )
    except RateLimitExceeded as error:
        raise HTTPException(
            status_code=status.HTTP_429_TOO_MANY_REQUESTS,
            detail="Too many requests. Please wait before trying again.",
            headers={"Retry-After": str(error.retry_after_seconds)},
        ) from None
    except RateLimitCapacityExceeded:
        # Fail closed rather than evicting active identities and allowing a
        # caller to bypass a limit by churning user IDs.
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Request limiting is temporarily unavailable. Please try again.",
        ) from None
