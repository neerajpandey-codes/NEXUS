"""Shared isolation for process-local rate-limit state in backend tests."""

import pytest

from app.core.rate_limiting import user_rate_limiter


@pytest.fixture(autouse=True)
def reset_user_rate_limits():
    user_rate_limiter.clear()
    yield
    user_rate_limiter.clear()
