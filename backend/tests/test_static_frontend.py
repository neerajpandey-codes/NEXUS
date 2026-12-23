"""Single-service staging: FastAPI serves built frontend when dist exists."""

import asyncio
from pathlib import Path

import httpx
from fastapi import FastAPI

from app.core.config import settings
from app.main import mount_frontend


def _make_dist(tmp_path: Path) -> Path:
    dist = tmp_path / "dist"
    (dist / "assets").mkdir(parents=True)
    (dist / "index.html").write_text("<html><body>NEXUS staging</body></html>", encoding="utf-8")
    (dist / "assets" / "app.js").write_text("console.log('nexus')", encoding="utf-8")
    (dist / "favicon.ico").write_bytes(b"icon")
    return dist


def _get(app: FastAPI, path: str) -> httpx.Response:
    async def request() -> httpx.Response:
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
            return await client.get(path)

    return asyncio.run(request())


def test_mount_frontend_noop_without_dist(tmp_path: Path) -> None:
    app = FastAPI()
    assert mount_frontend(app, tmp_path / "missing") is False


def test_serves_index_assets_and_spa_fallback(tmp_path: Path) -> None:
    app = FastAPI()

    @app.get(f"{settings.api_prefix}/health")
    def health() -> dict[str, str]:
        return {"status": "ok"}

    assert mount_frontend(app, _make_dist(tmp_path)) is True

    root = _get(app, "/")
    assert root.status_code == 200
    assert "NEXUS staging" in root.text

    asset = _get(app, "/assets/app.js")
    assert asset.status_code == 200
    assert "nexus" in asset.text

    static_file = _get(app, "/favicon.ico")
    assert static_file.status_code == 200

    spa = _get(app, "/my-tasks/some/deep/route")
    assert spa.status_code == 200
    assert "NEXUS staging" in spa.text


def test_api_routes_not_swallowed_by_spa_fallback(tmp_path: Path) -> None:
    app = FastAPI()

    @app.get(f"{settings.api_prefix}/health")
    def health() -> dict[str, str]:
        return {"status": "ok"}

    assert mount_frontend(app, _make_dist(tmp_path)) is True

    assert _get(app, f"{settings.api_prefix}/health").json() == {"status": "ok"}
    missing_api = _get(app, f"{settings.api_prefix}/does-not-exist")
    assert missing_api.status_code == 404
    assert "NEXUS staging" not in missing_api.text
