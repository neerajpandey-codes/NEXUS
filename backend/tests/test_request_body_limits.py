"""Tests for the PDF-only ASGI request-body limit middleware."""

import asyncio

import httpx
from fastapi import FastAPI, File, Request, UploadFile

from app.api.routes.documents import MAX_PDF_UPLOAD_BYTES
from app.core.config import settings
from app.core.request_body_limits import PdfRequestBodyLimitMiddleware
from app.main import app


def _limited_app(max_body_bytes: int = 10):
    inner = FastAPI()
    calls: list[bytes] = []

    @inner.post("/api/documents/extract")
    async def extract(request: Request):
        body = await request.body()
        calls.append(body)
        return {"body_size": len(body)}

    @inner.post("/api/chat")
    async def chat(request: Request):
        body = await request.body()
        calls.append(body)
        return {"body_size": len(body)}

    return PdfRequestBodyLimitMiddleware(
        inner,
        path="/api/documents/extract",
        max_body_bytes=max_body_bytes,
    ), calls


def test_declared_oversized_pdf_body_is_rejected_before_downstream_processing() -> None:
    limited_app, calls = _limited_app()

    async def send():
        transport = httpx.ASGITransport(app=limited_app)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
            return await client.post(
                "/api/documents/extract",
                content=b"x",
                headers={"Content-Length": "11"},
            )

    response = asyncio.run(send())

    assert response.status_code == 413
    assert response.json() == {"detail": "PDF upload request body is too large."}
    assert calls == []


def test_main_app_rejects_oversized_pdf_before_fastapi_parsing_and_keeps_cors() -> None:
    async def send():
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
            return await client.post(
                f"{settings.api_prefix}/documents/extract",
                content=b"x",
                headers={
                    "Content-Length": str(settings.pdf_max_request_body_bytes + 1),
                    "Origin": "http://localhost:5173",
                },
            )

    response = asyncio.run(send())

    assert response.status_code == 413
    assert response.json() == {"detail": "PDF upload request body is too large."}
    assert response.headers["access-control-allow-origin"] == "http://localhost:5173"


def test_missing_or_invalid_content_length_is_enforced_from_streamed_body() -> None:
    for headers in ({}, {"Content-Length": "not-a-number"}):
        limited_app, calls = _limited_app()

        async def chunks():
            yield b"123456"
            yield b"78901"

        async def send():
            transport = httpx.ASGITransport(app=limited_app)
            async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
                return await client.post(
                    "/api/documents/extract",
                    content=chunks(),
                    headers=headers,
                )

        response = asyncio.run(send())

        assert response.status_code == 413
        assert calls == []


def test_multipart_file_limit_plus_overhead_fits_default_request_cap() -> None:
    inner = FastAPI()

    @inner.post("/api/documents/extract")
    async def receive_file(file: UploadFile = File(...)):
        return {"size": file.size}

    limited_app = PdfRequestBodyLimitMiddleware(
        inner,
        path="/api/documents/extract",
        max_body_bytes=11 * 1024 * 1024,
    )

    async def send():
        transport = httpx.ASGITransport(app=limited_app)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
            return await client.post(
                "/api/documents/extract",
                files={"file": ("limit.pdf", b"x" * MAX_PDF_UPLOAD_BYTES, "application/pdf")},
            )

    response = asyncio.run(send())

    assert response.status_code == 200
    assert response.json()["size"] == MAX_PDF_UPLOAD_BYTES


def test_other_api_routes_are_not_subject_to_pdf_body_limit() -> None:
    limited_app, calls = _limited_app()

    async def send():
        transport = httpx.ASGITransport(app=limited_app)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
            return await client.post("/api/chat", content=b"x" * 100)

    response = asyncio.run(send())

    assert response.status_code == 200
    assert response.json() == {"body_size": 100}
    assert calls == [b"x" * 100]
