"""Server-side verification for Supabase Auth access tokens."""

from dataclasses import dataclass
from functools import lru_cache
import logging
import math
import re
import time
from typing import Any
from urllib.parse import urlsplit
from uuid import UUID

import httpx
import jwt
from jwt import PyJWKClient, PyJWKClientConnectionError, PyJWKClientError
from jwt.exceptions import PyJWTError, PyJWKSetError

from app.core.config import Settings, settings

JWKS_CACHE_SECONDS = 300
JWKS_REQUEST_TIMEOUT_SECONDS = 5
AUTH_USER_REQUEST_TIMEOUT_SECONDS = 5
MAX_ACCESS_TOKEN_CHARACTERS = 16_384
EXPECTED_AUDIENCE = "authenticated"
ASYMMETRIC_ALGORITHMS = frozenset({"ES256", "RS256"})
logger = logging.getLogger(__name__)


def _log_upstream_verification_failure(
    *, stage: str, category: str, exception_type: str | None = None,
    upstream_status: int | None = None,
) -> None:
    """Log safe transport diagnostics only, never tokens, keys, URLs, or bodies."""
    safe_type = re.sub(r"[^A-Za-z0-9_.]", "", exception_type or "")[:80] or "none"
    safe_status = upstream_status if isinstance(upstream_status, int) and 100 <= upstream_status <= 599 else None
    logger.warning(
        "Supabase verification upstream failure stage=%s category=%s exception_type=%s upstream_status=%s",
        stage,
        category,
        safe_type,
        safe_status if safe_status is not None else "none",
    )


@dataclass(frozen=True)
class VerifiedUser:
    """Identity established by a cryptographic or Supabase Auth verification."""

    user_id: UUID
    is_anonymous: bool


class SupabaseAuthVerificationError(Exception):
    """Base class with a safe status for a future FastAPI auth dependency."""

    status_code = 401
    public_message = "The access token is invalid or expired."


class SupabaseAuthConfigurationError(SupabaseAuthVerificationError):
    status_code = 503
    public_message = "Supabase token verification is not configured on the server."


class SupabaseAuthUnavailableError(SupabaseAuthVerificationError):
    status_code = 503
    public_message = "Supabase authentication could not be reached. Please try again."


class InvalidSupabaseAccessTokenError(SupabaseAuthVerificationError):
    status_code = 401
    public_message = "The access token is invalid or expired."


def _configured_values(config: Settings) -> tuple[str, str, str]:
    base_url = (config.supabase_url or "").strip().rstrip("/")
    publishable_key = (config.supabase_publishable_key or "").strip()
    if not base_url or not publishable_key:
        raise SupabaseAuthConfigurationError

    local_hosts = {"localhost", "127.0.0.1", "::1"}
    try:
        parsed = urlsplit(base_url)
        hostname = parsed.hostname
        parsed.port
    except ValueError:
        raise SupabaseAuthConfigurationError from None
    if (
        parsed.scheme not in {"https", "http"}
        or not hostname
        or parsed.username
        or parsed.password
        or parsed.query
        or parsed.fragment
        or (parsed.scheme != "https" and hostname not in local_hosts)
    ):
        raise SupabaseAuthConfigurationError

    issuer = f"{base_url}/auth/v1"
    return base_url, issuer, publishable_key


def validate_supabase_configuration(config: Settings = settings) -> None:
    """Validate the local Supabase verifier settings without making a request."""
    _configured_values(config)


@lru_cache(maxsize=8)
def _make_jwks_client(jwks_url: str) -> PyJWKClient:
    """Cache a bounded JWKS set; PyJWKClient refreshes once on an unknown kid."""
    return PyJWKClient(
        jwks_url,
        cache_jwk_set=True,
        lifespan=JWKS_CACHE_SECONDS,
        cache_keys=False,
        timeout=JWKS_REQUEST_TIMEOUT_SECONDS,
    )


def _extract_header_and_unverified_claims(token: str) -> tuple[dict[str, Any], dict[str, Any]]:
    if not isinstance(token, str) or not token or len(token) > MAX_ACCESS_TOKEN_CHARACTERS:
        raise InvalidSupabaseAccessTokenError
    try:
        header = jwt.get_unverified_header(token)
        claims = jwt.decode(
            token,
            options={
                "verify_signature": False,
                "verify_exp": False,
                "verify_aud": False,
                "verify_iss": False,
            },
        )
    except (PyJWTError, TypeError, ValueError):
        raise InvalidSupabaseAccessTokenError from None
    if not isinstance(header, dict) or not isinstance(claims, dict):
        raise InvalidSupabaseAccessTokenError
    return header, claims


def _validate_verified_subject(claims: dict[str, Any]) -> UUID:
    """Return a UUID subject from claims whose authority is established separately."""
    try:
        subject = claims["sub"]
        if not isinstance(subject, str):
            raise ValueError
        return UUID(subject)
    except (KeyError, TypeError, ValueError, AttributeError):
        raise InvalidSupabaseAccessTokenError from None


def _validate_anonymous_claim(claims: dict[str, Any]) -> bool:
    """Require an explicit boolean account status from verified token claims."""
    try:
        is_anonymous = claims["is_anonymous"]
        if not isinstance(is_anonymous, bool):
            raise ValueError
        return is_anonymous
    except (KeyError, TypeError, ValueError):
        raise InvalidSupabaseAccessTokenError from None


def _verify_asymmetric(
    token: str,
    *,
    algorithm: str,
    issuer: str,
    jwks_client: PyJWKClient,
) -> VerifiedUser:
    try:
        signing_key = jwks_client.get_signing_key_from_jwt(token)
    except PyJWKClientConnectionError as error:
        cause = error.__cause__
        upstream_status = getattr(cause, "code", None)
        _log_upstream_verification_failure(
            stage="jwks", category="connection_error",
            exception_type=type(cause or error).__name__, upstream_status=upstream_status,
        )
        raise SupabaseAuthUnavailableError from None
    except PyJWKClientError:
        # PyJWKClient refreshes the JWKS once when kid is absent; unresolved kids
        # are rejected instead of being treated as identities.
        raise InvalidSupabaseAccessTokenError from None
    except PyJWKSetError as error:
        _log_upstream_verification_failure(
            stage="jwks", category="invalid_key_set", exception_type=type(error).__name__,
        )
        raise SupabaseAuthUnavailableError from None

    try:
        claims = jwt.decode(
            token,
            signing_key.key,
            algorithms=[algorithm],
            audience=EXPECTED_AUDIENCE,
            issuer=issuer,
            options={"require": ["exp", "sub", "aud", "iss"]},
        )
    except PyJWTError:
        raise InvalidSupabaseAccessTokenError from None
    return VerifiedUser(
        user_id=_validate_verified_subject(claims),
        is_anonymous=_validate_anonymous_claim(claims),
    )


def _verify_legacy_hs256(
    token: str,
    *,
    claims: dict[str, Any],
    issuer: str,
    auth_user_url: str,
    publishable_key: str,
) -> VerifiedUser:
    """Ask Supabase Auth to validate legacy symmetric tokens; never hold its secret."""
    try:
        response = httpx.get(
            auth_user_url,
            headers={
                "apikey": publishable_key,
                "Authorization": f"Bearer {token}",
                "Accept": "application/json",
            },
            timeout=AUTH_USER_REQUEST_TIMEOUT_SECONDS,
        )
    except httpx.RequestError as error:
        _log_upstream_verification_failure(
            stage="auth_user", category="connection_error", exception_type=type(error).__name__,
        )
        raise SupabaseAuthUnavailableError from None

    if response.status_code in (401, 403):
        raise InvalidSupabaseAccessTokenError
    if response.status_code == 429 or response.status_code >= 500:
        _log_upstream_verification_failure(
            stage="auth_user", category="upstream_unavailable", upstream_status=response.status_code,
        )
        raise SupabaseAuthUnavailableError
    if response.status_code != 200:
        _log_upstream_verification_failure(
            stage="auth_user", category="unexpected_status", upstream_status=response.status_code,
        )
        raise SupabaseAuthUnavailableError

    try:
        user_data = response.json()
        if not isinstance(user_data, dict):
            raise ValueError
        verified_subject = UUID(user_data["id"])
        is_anonymous = user_data["is_anonymous"]
        if not isinstance(is_anonymous, bool):
            raise ValueError
    except (ValueError, TypeError, KeyError, AttributeError) as error:
        _log_upstream_verification_failure(
            stage="auth_user", category="invalid_response", exception_type=type(error).__name__,
            upstream_status=response.status_code,
        )
        raise SupabaseAuthUnavailableError from None

    # The Auth endpoint has validated this token. Its returned user ID is the
    # identity authority; claims are checked for consistency only afterwards.
    claim_subject = _validate_verified_subject(claims)
    if verified_subject != claim_subject:
        raise InvalidSupabaseAccessTokenError
    _validate_standard_claims(claims, issuer)
    return VerifiedUser(user_id=verified_subject, is_anonymous=is_anonymous)


def _validate_standard_claims(claims: dict[str, Any], issuer: str) -> None:
    """Validate the claims that the remote Auth endpoint has already signed off."""
    try:
        audience = claims["aud"]
        audience_matches = (
            audience == EXPECTED_AUDIENCE
            or isinstance(audience, list) and EXPECTED_AUDIENCE in audience
        )
        expiration = claims["exp"]
        if (
            claims["iss"] != issuer
            or not audience_matches
            or isinstance(expiration, bool)
            or not isinstance(expiration, (int, float))
            or not math.isfinite(expiration)
            or expiration <= time.time()
        ):
            raise ValueError
    except (KeyError, TypeError, ValueError):
        raise InvalidSupabaseAccessTokenError from None


def verify_supabase_access_token(
    access_token: str,
    *,
    config: Settings = settings,
    jwks_client: PyJWKClient | None = None,
) -> VerifiedUser:
    """Verify a Supabase access JWT without trusting decoded claims prematurely.

    ES256 and RS256 are verified locally against the project's cached JWKS.
    Legacy HS256 tokens are sent to Supabase's authenticated `/auth/v1/user`
    endpoint; this service never reads or stores the JWT signing secret.
    """
    _base_url, issuer, publishable_key = _configured_values(config)
    header, claims = _extract_header_and_unverified_claims(access_token)
    algorithm = header.get("alg")

    if algorithm == "HS256":
        return _verify_legacy_hs256(
            access_token,
            claims=claims,
            issuer=issuer,
            auth_user_url=f"{issuer}/user",
            publishable_key=publishable_key,
        )
    if algorithm not in ASYMMETRIC_ALGORITHMS:
        raise InvalidSupabaseAccessTokenError

    resolved_jwks_client = jwks_client or _make_jwks_client(
        f"{issuer}/.well-known/jwks.json"
    )
    return _verify_asymmetric(
        access_token,
        algorithm=algorithm,
        issuer=issuer,
        jwks_client=resolved_jwks_client,
    )
