"""Tests for the public health check endpoint."""

import asyncio
from dataclasses import replace

import httpx
import pytest

import app.api.routes.health as health_route
from app.main import app
from app.core.config import settings
from app.services.image_history import ImageHistoryStore


def test_health_returns_service_status() -> None:
    async def request_health() -> httpx.Response:
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
            return await client.get(f"{settings.api_prefix}/health")

    response = asyncio.run(request_health())

    assert response.status_code == 200
    assert response.json() == {
        "status": "ok",
        "service": settings.app_name,
        "version": settings.app_version,
    }


@pytest.mark.parametrize(
    "origin",
    ["http://localhost:5173", "http://127.0.0.1:5173"],
)
def test_health_allows_vite_frontend_origins(origin: str) -> None:
    async def send_preflight() -> httpx.Response:
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
            return await client.options(
                f"{settings.api_prefix}/health",
                headers={
                    "Origin": origin,
                    "Access-Control-Request-Method": "GET",
                },
            )

    response = asyncio.run(send_preflight())

    assert response.status_code == 200
    assert response.headers["access-control-allow-origin"] == origin
    allowed_methods = response.headers["access-control-allow-methods"]
    assert "GET" in allowed_methods
    assert "POST" in allowed_methods


def test_task_patch_preflight_allows_local_frontend_and_required_headers() -> None:
    async def send_requests() -> tuple[httpx.Response, httpx.Response]:
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
            path = f"{settings.api_prefix}/tasks/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
            preflight = await client.options(
                path,
                headers={
                    "Origin": "http://localhost:5173",
                    "Access-Control-Request-Method": "PATCH",
                    "Access-Control-Request-Headers": (
                        "authorization,content-type,idempotency-key,x-task-updated-at"
                    ),
                },
            )
            patch = await client.patch(
                path,
                headers={
                    "Origin": "http://localhost:5173",
                    "Content-Type": "application/json",
                    "X-Task-Updated-At": "2026-12-21T12:30:00Z",
                    "Idempotency-Key": "11111111-1111-4111-8111-111111111111",
                },
                json={"title": "Updated title"},
            )
            return preflight, patch

    response, patch = asyncio.run(send_requests())

    assert response.status_code == 200
    assert response.headers["access-control-allow-origin"] == "http://localhost:5173"
    assert "PATCH" in response.headers["access-control-allow-methods"]
    allowed_headers = response.headers["access-control-allow-headers"].lower()
    assert {"authorization", "content-type", "idempotency-key", "x-task-updated-at"}.issubset(
        {header.strip() for header in allowed_headers.split(",")}
    )
    assert patch.status_code == 401
    assert patch.headers["access-control-allow-origin"] == "http://localhost:5173"


def _request_readiness() -> httpx.Response:
    async def request() -> httpx.Response:
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
            return await client.get(f"{settings.api_prefix}/ready")

    return asyncio.run(request())


def _use_ready_test_storage(monkeypatch, tmp_path) -> None:
    store = ImageHistoryStore(tmp_path / "nexus-data")
    store.initialize()
    monkeypatch.setattr(health_route, "image_history_store", store)
    app.state.local_initialization_complete = True


def test_readiness_succeeds_after_local_initialization_and_storage_is_writable(monkeypatch, tmp_path) -> None:
    _use_ready_test_storage(monkeypatch, tmp_path)
    monkeypatch.setattr(health_route, "settings", replace(settings, environment="development"))

    response = _request_readiness()

    assert response.status_code == 200
    assert response.json() == {"status": "ready"}


def test_readiness_fails_safely_before_application_initialization(monkeypatch, tmp_path) -> None:
    _use_ready_test_storage(monkeypatch, tmp_path)
    app.state.local_initialization_complete = False

    response = _request_readiness()

    assert response.status_code == 503
    assert response.json() == {"detail": "NEXUS is not ready to serve requests."}
    assert str(tmp_path) not in response.text


def test_readiness_fails_safely_when_storage_is_not_writable(monkeypatch, tmp_path) -> None:
    _use_ready_test_storage(monkeypatch, tmp_path)
    monkeypatch.setattr(health_route, "_directory_is_writable", lambda _directory: False)

    response = _request_readiness()

    assert response.status_code == 503
    assert str(tmp_path) not in response.text


def test_production_readiness_requires_valid_local_configuration(monkeypatch, tmp_path) -> None:
    _use_ready_test_storage(monkeypatch, tmp_path)
    valid_production = replace(
        settings,
        environment="production",
        cors_origins=("https://app.example.com",),
        supabase_url="https://project.example.com",
        supabase_publishable_key="test-publishable-value",
        gemini_api_key="test-gemini-value",
        gemini_model="configured-chat-model",
        tavily_api_key=None,
        image_provider="ovhcloud",
        gemini_image_model="",
    )
    monkeypatch.setattr(health_route, "settings", valid_production)
    assert _request_readiness().status_code == 200

    missing_auth = replace(valid_production, supabase_url=None)
    monkeypatch.setattr(health_route, "settings", missing_auth)
    response = _request_readiness()
    assert response.status_code == 503
    assert response.json() == {"detail": "NEXUS is not ready to serve requests."}
    assert "test-publishable-value" not in response.text

    invalid_auth_url = replace(valid_production, supabase_url="http://supabase.example.com")
    monkeypatch.setattr(health_route, "settings", invalid_auth_url)
    assert _request_readiness().status_code == 503


def test_production_readiness_requires_mandatory_gemini_credentials(monkeypatch, tmp_path) -> None:
    _use_ready_test_storage(monkeypatch, tmp_path)
    invalid = replace(
        settings,
        environment="production",
        cors_origins=("https://app.example.com",),
        supabase_url="https://project.example.com",
        supabase_publishable_key="publishable-test-value",
        gemini_api_key=None,
        gemini_model="configured-chat-model",
        image_provider="ovhcloud",
    )
    monkeypatch.setattr(health_route, "settings", invalid)

    response = _request_readiness()

    assert response.status_code == 503
    assert response.json() == {"detail": "NEXUS is not ready to serve requests."}


def test_blank_gemini_image_model_uses_default_and_stays_ready(monkeypatch, tmp_path) -> None:
    _use_ready_test_storage(monkeypatch, tmp_path)
    common = replace(
        settings,
        environment="production",
        cors_origins=("https://app.example.com",),
        supabase_url="https://project.example.com",
        supabase_publishable_key="publishable-test-value",
        gemini_api_key="gemini-test-value",
        gemini_model="configured-chat-model",
        tavily_api_key=None,
    )

    monkeypatch.setattr(
        health_route,
        "settings",
        replace(common, image_provider="ovhcloud", gemini_image_model=""),
    )
    assert _request_readiness().status_code == 200

    monkeypatch.setattr(
        health_route,
        "settings",
        replace(common, image_provider="google_gemini", gemini_image_model=""),
    )
    # Blank GEMINI_IMAGE_MODEL falls back to the server default model.
    assert _request_readiness().status_code == 200

    monkeypatch.setattr(
        health_route,
        "settings",
        replace(common, image_provider="google_gemini", gemini_image_model="configured-image-model"),
    )
    assert _request_readiness().status_code == 200


def test_readiness_does_not_change_liveness_semantics() -> None:
    async def request() -> httpx.Response:
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
            return await client.get(f"{settings.api_prefix}/health")

    response = asyncio.run(request())
    assert response.status_code == 200
    assert response.json()["status"] == "ok"
