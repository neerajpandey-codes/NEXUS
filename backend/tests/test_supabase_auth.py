"""Offline tests for Supabase JWT verification and safe error handling."""

import time
from dataclasses import replace
from types import SimpleNamespace
from uuid import UUID, uuid4

import httpx
import jwt
import pytest
from cryptography.hazmat.primitives.asymmetric import rsa
from cryptography.hazmat.primitives.asymmetric import ec
from jwt import PyJWKClient

from app.core.config import settings
from app.core.supabase_auth import (
    InvalidSupabaseAccessTokenError,
    SupabaseAuthConfigurationError,
    SupabaseAuthUnavailableError,
    VerifiedUser,
    verify_supabase_access_token,
)


ISSUER = "https://nexus-test.supabase.co/auth/v1"
TEST_PUBLISHABLE_KEY = "test-publishable-key"
TEST_HS_SIGNING_SECRET = "test-only-dummy-hmac-secret-not-used-by-verifier-0123456789abcdef"


@pytest.fixture
def auth_config():
    return replace(
        settings,
        supabase_url="https://nexus-test.supabase.co",
        supabase_publishable_key=TEST_PUBLISHABLE_KEY,
    )


def _claims(**overrides):
    return {
        "sub": str(UUID("a17440cf-49ac-4f26-b44a-9a8ca2c87a01")),
        "aud": "authenticated",
        "iss": ISSUER,
        "exp": int(time.time()) + 600,
        "iat": int(time.time()),
        "is_anonymous": False,
        **overrides,
    }


def _rsa_key_and_jwk(kid: str):
    private_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    public_jwk = jwt.algorithms.RSAAlgorithm.to_jwk(private_key.public_key(), as_dict=True)
    public_jwk.update({"kid": kid, "alg": "RS256", "use": "sig", "key_ops": ["verify"]})
    return private_key, public_jwk


def _rsa_token(private_key, kid="active-key", **claims):
    return jwt.encode(
        _claims(**claims),
        private_key,
        algorithm="RS256",
        headers={"kid": kid},
    )


class InMemoryJwksClient(PyJWKClient):
    """Use PyJWT's real key selection/cache with deterministic in-memory JWKS."""

    def __init__(self, jwks_responses):
        super().__init__(f"{ISSUER}/.well-known/jwks.json", timeout=1, lifespan=300)
        self.jwks_responses = list(jwks_responses)
        self.fetch_count = 0

    def fetch_data(self):
        index = min(self.fetch_count, len(self.jwks_responses) - 1)
        self.fetch_count += 1
        return self.jwks_responses[index]


def test_asymmetric_access_token_is_verified_with_project_jwks(auth_config):
    private_key, public_jwk = _rsa_key_and_jwk("active-key")
    token = _rsa_token(private_key)
    jwks_client = InMemoryJwksClient([{"keys": [public_jwk]}])

    principal = verify_supabase_access_token(token, config=auth_config, jwks_client=jwks_client)

    assert principal == VerifiedUser(user_id=UUID(_claims()["sub"]), is_anonymous=False)
    assert jwks_client.fetch_count == 1


def test_es256_access_token_is_verified_with_project_jwks(auth_config):
    private_key = ec.generate_private_key(ec.SECP256R1())
    public_jwk = jwt.algorithms.ECAlgorithm.to_jwk(private_key.public_key(), as_dict=True)
    public_jwk.update({"kid": "ec-active", "alg": "ES256", "use": "sig", "key_ops": ["verify"]})
    token = jwt.encode(_claims(), private_key, algorithm="ES256", headers={"kid": "ec-active"})

    principal = verify_supabase_access_token(
        token,
        config=auth_config,
        jwks_client=InMemoryJwksClient([{"keys": [public_jwk]}]),
    )

    assert principal.user_id == UUID(_claims()["sub"])
    assert principal.is_anonymous is False


@pytest.mark.parametrize("is_anonymous", [True, False])
def test_asymmetric_token_returns_verified_anonymous_status(auth_config, is_anonymous):
    private_key, public_jwk = _rsa_key_and_jwk("active-key")
    token = _rsa_token(private_key, is_anonymous=is_anonymous)

    principal = verify_supabase_access_token(
        token,
        config=auth_config,
        jwks_client=InMemoryJwksClient([{"keys": [public_jwk]}]),
    )

    assert principal.user_id == UUID(_claims()["sub"])
    assert principal.is_anonymous is is_anonymous


def test_asymmetric_token_rejects_missing_anonymous_claim(auth_config):
    private_key, public_jwk = _rsa_key_and_jwk("active-key")
    claims = _claims()
    del claims["is_anonymous"]
    token = jwt.encode(claims, private_key, algorithm="RS256", headers={"kid": "active-key"})

    with pytest.raises(InvalidSupabaseAccessTokenError):
        verify_supabase_access_token(
            token,
            config=auth_config,
            jwks_client=InMemoryJwksClient([{"keys": [public_jwk]}]),
        )


@pytest.mark.parametrize("malformed_value", [None, "true", 1, [], {}])
def test_asymmetric_token_rejects_malformed_anonymous_claim(auth_config, malformed_value):
    private_key, public_jwk = _rsa_key_and_jwk("active-key")
    token = _rsa_token(private_key, is_anonymous=malformed_value)

    with pytest.raises(InvalidSupabaseAccessTokenError):
        verify_supabase_access_token(
            token,
            config=auth_config,
            jwks_client=InMemoryJwksClient([{"keys": [public_jwk]}]),
        )


def test_asymmetric_rotation_refreshes_jwks_once_for_a_new_kid(auth_config):
    _old_private, old_public = _rsa_key_and_jwk("old-key")
    new_private, new_public = _rsa_key_and_jwk("rotated-key")
    token = _rsa_token(new_private, kid="rotated-key")
    jwks_client = InMemoryJwksClient([
        {"keys": [old_public]},
        {"keys": [old_public, new_public]},
    ])

    principal = verify_supabase_access_token(token, config=auth_config, jwks_client=jwks_client)

    assert principal.user_id == UUID(_claims()["sub"])
    assert jwks_client.fetch_count == 2


def test_invalid_signature_and_unknown_kid_are_rejected(auth_config):
    trusted_private, trusted_public = _rsa_key_and_jwk("trusted-key")
    attacker_private, _attacker_public = _rsa_key_and_jwk("trusted-key")
    invalid_signature = _rsa_token(attacker_private, kid="trusted-key")
    unknown_kid = _rsa_token(trusted_private, kid="unknown-key")

    with pytest.raises(InvalidSupabaseAccessTokenError):
        verify_supabase_access_token(
            invalid_signature,
            config=auth_config,
            jwks_client=InMemoryJwksClient([{"keys": [trusted_public]}]),
        )
    with pytest.raises(InvalidSupabaseAccessTokenError):
        verify_supabase_access_token(
            unknown_kid,
            config=auth_config,
            jwks_client=InMemoryJwksClient([{"keys": [trusted_public]}]),
        )


def test_jwks_network_or_invalid_jwks_errors_are_reported_as_unavailable(auth_config, monkeypatch, caplog):
    private_key, _public_jwk = _rsa_key_and_jwk("active-key")
    token = _rsa_token(private_key)
    network_client = InMemoryJwksClient([{"keys": []}])

    def network_failure():
        from jwt import PyJWKClientConnectionError

        raise PyJWKClientConnectionError("private network detail")

    caplog.set_level("WARNING", logger="app.core.supabase_auth")
    monkeypatch.setattr(network_client, "fetch_data", network_failure)
    with pytest.raises(SupabaseAuthUnavailableError):
        verify_supabase_access_token(token, config=auth_config, jwks_client=network_client)
    assert "category=connection_error" in caplog.text
    assert "exception_type=PyJWKClientConnectionError" in caplog.text
    assert "private network detail" not in caplog.text
    assert token not in caplog.text

    invalid_jwks_client = InMemoryJwksClient([{"invalid": "shape"}])
    with pytest.raises(SupabaseAuthUnavailableError):
        verify_supabase_access_token(token, config=auth_config, jwks_client=invalid_jwks_client)


def test_jwks_upstream_http_status_is_logged_without_response_details(auth_config, monkeypatch, caplog):
    from urllib.error import HTTPError
    from jwt import PyJWKClientConnectionError

    private_key, _public_jwk = _rsa_key_and_jwk("active-key")
    token = _rsa_token(private_key)
    client = InMemoryJwksClient([{"keys": []}])
    caplog.set_level("WARNING", logger="app.core.supabase_auth")

    def upstream_failure():
        cause = HTTPError("https://private.example/jwks", 503, "private upstream detail", {}, None)
        raise PyJWKClientConnectionError("private transport detail") from cause

    monkeypatch.setattr(client, "fetch_data", upstream_failure)
    with pytest.raises(SupabaseAuthUnavailableError):
        verify_supabase_access_token(token, config=auth_config, jwks_client=client)

    assert "stage=jwks" in caplog.text
    assert "exception_type=HTTPError" in caplog.text
    assert "upstream_status=503" in caplog.text
    assert "private" not in caplog.text
    assert token not in caplog.text


@pytest.mark.parametrize(
    "claims",
    [
        {"exp": int(time.time()) - 5},
        {"iss": "https://other-project.supabase.co/auth/v1"},
        {"aud": "anon"},
        {"sub": "not-a-user-uuid"},
        {"sub": None},
    ],
)
def test_asymmetric_tokens_with_invalid_standard_claims_are_rejected(auth_config, claims):
    private_key, public_jwk = _rsa_key_and_jwk("active-key")
    token = _rsa_token(private_key, **claims)

    with pytest.raises(InvalidSupabaseAccessTokenError):
        verify_supabase_access_token(
            token,
            config=auth_config,
            jwks_client=InMemoryJwksClient([{"keys": [public_jwk]}]),
        )


def test_unsupported_algorithm_and_malformed_tokens_are_rejected(auth_config):
    unsupported = jwt.encode(
        _claims(),
        TEST_HS_SIGNING_SECRET,
        algorithm="HS384",
    )
    for token in ("not-a-jwt", "", unsupported):
        with pytest.raises(InvalidSupabaseAccessTokenError):
            verify_supabase_access_token(token, config=auth_config)


def test_legacy_hs256_token_uses_supabase_user_endpoint(monkeypatch, auth_config):
    token = jwt.encode(_claims(), TEST_HS_SIGNING_SECRET, algorithm="HS256")
    request = SimpleNamespace(
        status_code=200,
        json=lambda: {"id": _claims()["sub"], "is_anonymous": False},
    )
    sent = {}

    def fake_get(url, **kwargs):
        sent["url"] = url
        sent.update(kwargs)
        return request

    monkeypatch.setattr("app.core.supabase_auth.httpx.get", fake_get)
    principal = verify_supabase_access_token(token, config=auth_config)

    assert principal.user_id == UUID(_claims()["sub"])
    assert principal.is_anonymous is False
    assert sent["url"] == f"{ISSUER}/user"
    assert sent["headers"] == {
        "apikey": TEST_PUBLISHABLE_KEY,
        "Authorization": f"Bearer {token}",
        "Accept": "application/json",
    }
    assert sent["timeout"] == 5


@pytest.mark.parametrize("is_anonymous", [True, False])
def test_legacy_hs256_uses_anonymous_status_from_verified_user_response(
    monkeypatch, auth_config, is_anonymous
):
    token = jwt.encode(_claims(is_anonymous=not is_anonymous), TEST_HS_SIGNING_SECRET, algorithm="HS256")
    monkeypatch.setattr(
        "app.core.supabase_auth.httpx.get",
        lambda *_args, **_kwargs: SimpleNamespace(
            status_code=200,
            json=lambda: {"id": _claims()["sub"], "is_anonymous": is_anonymous},
        ),
    )

    principal = verify_supabase_access_token(token, config=auth_config)

    assert principal.user_id == UUID(_claims()["sub"])
    # The JWT payload deliberately disagrees; only the successful Auth response
    # is authoritative for legacy HS256 account status.
    assert principal.is_anonymous is is_anonymous


@pytest.mark.parametrize("user_data", [
    {"id": _claims()["sub"]},
    {"id": _claims()["sub"], "is_anonymous": "false"},
    {"id": _claims()["sub"], "is_anonymous": 0},
    ["not", "an", "object"],
])
def test_legacy_hs256_rejects_malformed_verified_user_response(
    monkeypatch, auth_config, user_data
):
    token = jwt.encode(_claims(), TEST_HS_SIGNING_SECRET, algorithm="HS256")
    monkeypatch.setattr(
        "app.core.supabase_auth.httpx.get",
        lambda *_args, **_kwargs: SimpleNamespace(status_code=200, json=lambda: user_data),
    )

    with pytest.raises(SupabaseAuthUnavailableError):
        verify_supabase_access_token(token, config=auth_config)


@pytest.mark.parametrize("status_code", [401, 403])
def test_legacy_hs256_rejects_tokens_refused_by_auth(status_code, monkeypatch, auth_config):
    token = jwt.encode(_claims(), TEST_HS_SIGNING_SECRET, algorithm="HS256")
    monkeypatch.setattr(
        "app.core.supabase_auth.httpx.get",
        lambda *_args, **_kwargs: SimpleNamespace(status_code=status_code),
    )

    with pytest.raises(InvalidSupabaseAccessTokenError):
        verify_supabase_access_token(token, config=auth_config)


def test_legacy_hs256_rejects_subject_mismatch_and_expired_claims(monkeypatch, auth_config):
    token = jwt.encode(_claims(), TEST_HS_SIGNING_SECRET, algorithm="HS256")
    monkeypatch.setattr(
        "app.core.supabase_auth.httpx.get",
        lambda *_args, **_kwargs: SimpleNamespace(
            status_code=200,
            json=lambda: {"id": str(uuid4()), "is_anonymous": False},
        ),
    )
    with pytest.raises(InvalidSupabaseAccessTokenError):
        verify_supabase_access_token(token, config=auth_config)

    expired = jwt.encode(
        _claims(exp=int(time.time()) - 5), TEST_HS_SIGNING_SECRET, algorithm="HS256"
    )
    monkeypatch.setattr(
        "app.core.supabase_auth.httpx.get",
        lambda *_args, **_kwargs: SimpleNamespace(
            status_code=200,
            json=lambda: {"id": _claims()["sub"], "is_anonymous": False},
        ),
    )
    with pytest.raises(InvalidSupabaseAccessTokenError):
        verify_supabase_access_token(expired, config=auth_config)


@pytest.mark.parametrize("status_code", [429, 500, 503])
def test_legacy_auth_provider_errors_are_reported_as_unavailable(status_code, monkeypatch, auth_config, caplog):
    token = jwt.encode(_claims(), TEST_HS_SIGNING_SECRET, algorithm="HS256")
    caplog.set_level("WARNING", logger="app.core.supabase_auth")
    monkeypatch.setattr(
        "app.core.supabase_auth.httpx.get",
        lambda *_args, **_kwargs: SimpleNamespace(status_code=status_code),
    )

    with pytest.raises(SupabaseAuthUnavailableError):
        verify_supabase_access_token(token, config=auth_config)
    assert f"upstream_status={status_code}" in caplog.text
    assert token not in caplog.text
    assert TEST_PUBLISHABLE_KEY not in caplog.text


def test_network_failures_are_safe_and_do_not_log_tokens_or_keys(
    monkeypatch, caplog, auth_config
):
    token = jwt.encode(_claims(), TEST_HS_SIGNING_SECRET, algorithm="HS256")
    caplog.set_level("WARNING", logger="app.core.supabase_auth")

    def fail_request(*_args, **_kwargs):
        raise httpx.ConnectTimeout("request detail contains no credential")

    monkeypatch.setattr("app.core.supabase_auth.httpx.get", fail_request)
    with pytest.raises(SupabaseAuthUnavailableError) as raised:
        verify_supabase_access_token(token, config=auth_config)

    assert "request detail" not in str(raised.value)
    assert "category=connection_error" in caplog.text
    assert "exception_type=ConnectTimeout" in caplog.text
    assert "request detail" not in caplog.text
    assert token not in caplog.text
    assert TEST_PUBLISHABLE_KEY not in caplog.text


def test_missing_or_invalid_supabase_configuration_fails_closed():
    missing = replace(settings, supabase_url=None, supabase_publishable_key=None)
    with pytest.raises(SupabaseAuthConfigurationError):
        verify_supabase_access_token("malformed", config=missing)

    invalid = replace(
        settings,
        supabase_url="http://remote.example.test",
        supabase_publishable_key=TEST_PUBLISHABLE_KEY,
    )
    with pytest.raises(SupabaseAuthConfigurationError):
        verify_supabase_access_token("malformed", config=invalid)

    malformed = replace(
        settings,
        supabase_url="https://[invalid-host",
        supabase_publishable_key=TEST_PUBLISHABLE_KEY,
    )
    with pytest.raises(SupabaseAuthConfigurationError):
        verify_supabase_access_token("malformed", config=malformed)
