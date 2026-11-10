"""Production URL and CORS configuration checks."""

import asyncio

import httpx
import pytest
from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

from app.core.config import LOCAL_DEVELOPMENT_ORIGINS, resolve_cors_origins


def test_development_cors_keeps_local_vite_origins_and_adds_configured_https() -> None:
    origins = resolve_cors_origins("development", "https://preview.example.com")
    assert origins == (*LOCAL_DEVELOPMENT_ORIGINS, "https://preview.example.com")


def test_production_cors_requires_explicit_https_allowlist() -> None:
    with pytest.raises(ValueError, match="CORS_ALLOWED_ORIGINS"):
        resolve_cors_origins("production", None)
    assert resolve_cors_origins("production", "https://app.example.com") == (
        "https://app.example.com",
    )


@pytest.mark.parametrize(
    "origins",
    [
        "*",
        "http://app.example.com",
        "http://localhost:5173",
        "https://app.example.com/path",
        "https://user:password@app.example.com",
        "https://app.example.com?key=value",
    ],
)
def test_production_cors_rejects_unsafe_or_non_origin_entries(origins: str) -> None:
    with pytest.raises(ValueError):
        resolve_cors_origins("production", origins)


def test_production_cors_preflight_and_authorization_header_are_allowed_only_for_allowlisted_origin() -> None:
    allowed_origins = resolve_cors_origins("production", "https://app.example.com")
    test_app = FastAPI()

    @test_app.get("/protected")
    async def protected() -> dict[str, bool]:
        return {"ok": True}

    test_app.add_middleware(
        CORSMiddleware,
        allow_origins=list(allowed_origins),
        allow_methods=["GET", "POST", "DELETE"],
        allow_headers=["*"],
        allow_credentials=False,
    )

    async def exercise() -> tuple[httpx.Response, httpx.Response, httpx.Response]:
        transport = httpx.ASGITransport(app=test_app)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
            preflight = await client.options(
                "/protected",
                headers={
                    "Origin": "https://app.example.com",
                    "Access-Control-Request-Method": "GET",
                    "Access-Control-Request-Headers": "authorization",
                },
            )
            authenticated = await client.get(
                "/protected",
                headers={"Origin": "https://app.example.com", "Authorization": "Bearer test-token"},
            )
            rejected = await client.options(
                "/protected",
                headers={
                    "Origin": "https://other.example.com",
                    "Access-Control-Request-Method": "GET",
                },
            )
            return preflight, authenticated, rejected

    preflight, authenticated, rejected = asyncio.run(exercise())
    assert preflight.status_code == 200
    assert preflight.headers["access-control-allow-origin"] == "https://app.example.com"
    assert "authorization" in preflight.headers["access-control-allow-headers"].lower()
    assert "access-control-allow-credentials" not in preflight.headers
    assert authenticated.status_code == 200
    assert authenticated.headers["access-control-allow-origin"] == "https://app.example.com"
    assert rejected.status_code == 400
    assert "access-control-allow-origin" not in rejected.headers
