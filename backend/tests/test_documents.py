"""Tests for bounded PDF upload and text extraction."""

import asyncio
from io import BytesIO
import threading
from uuid import UUID
import zlib

import httpx
import pytest
from pypdf import PdfReader, PdfWriter

from app.api.routes import documents as documents_route
from app.core.config import settings
from app.core.dependencies import get_current_user
from app.main import app
from app.core.supabase_auth import VerifiedUser
from app.services.pdf_extraction import ExtractedChunk, ExtractedPage, ExtractedPdf, extract_pdf_document, PDFExtractionError


@pytest.fixture(autouse=True)
def authenticated_document_requests():
    previous = app.dependency_overrides.get(get_current_user)
    app.dependency_overrides[get_current_user] = lambda: VerifiedUser(
        user_id=UUID("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"), is_anonymous=True
    )
    yield
    if previous is None:
        app.dependency_overrides.pop(get_current_user, None)
    else:
        app.dependency_overrides[get_current_user] = previous


def _text_pdf(text: str = "Hello from this PDF.") -> bytes:
    escaped = text.replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)")
    stream = f"BT /F1 12 Tf 72 720 Td ({escaped}) Tj ET".encode("ascii")
    objects = [
        b"<< /Type /Catalog /Pages 2 0 R >>",
        b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>",
        b"<< /Length " + str(len(stream)).encode() + b" >>\nstream\n" + stream + b"\nendstream",
        b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    ]
    content = bytearray(b"%PDF-1.4\n")
    offsets = [0]
    for index, obj in enumerate(objects, start=1):
        offsets.append(len(content))
        content.extend(f"{index} 0 obj\n".encode() + obj + b"\nendobj\n")
    xref_offset = len(content)
    content.extend(f"xref\n0 {len(offsets)}\n".encode())
    content.extend(b"0000000000 65535 f \n")
    for offset in offsets[1:]:
        content.extend(f"{offset:010d} 00000 n \n".encode())
    content.extend(
        f"trailer\n<< /Size {len(offsets)} /Root 1 0 R >>\nstartxref\n{xref_offset}\n%%EOF\n".encode()
    )
    return bytes(content)


def _blank_pdf(page_count: int = 1, password: str | None = None) -> bytes:
    writer = PdfWriter()
    for _ in range(page_count):
        writer.add_blank_page(width=612, height=792)
    if password:
        writer.encrypt(password)
    output = BytesIO()
    writer.write(output)
    return output.getvalue()


def _image_pdf() -> bytes:
    image = zlib.compress(b"\xff\x00\x00")
    objects = [
        b"<< /Type /Catalog /Pages 2 0 R >>",
        b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /XObject << /Im0 5 0 R >> >> /Contents 4 0 R >>",
        b"<< /Length 29 >>\nstream\nq 10 0 0 10 0 0 cm /Im0 Do Q\nendstream",
        b"<< /Type /XObject /Subtype /Image /Width 1 /Height 1 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /FlateDecode /Length "
        + str(len(image)).encode() + b" >>\nstream\n" + image + b"\nendstream",
    ]
    content = bytearray(b"%PDF-1.4\n")
    offsets = [0]
    for index, obj in enumerate(objects, start=1):
        offsets.append(len(content))
        content.extend(f"{index} 0 obj\n".encode() + obj + b"\nendobj\n")
    xref_offset = len(content)
    content.extend(f"xref\n0 {len(offsets)}\n".encode() + b"0000000000 65535 f \n")
    for offset in offsets[1:]:
        content.extend(f"{offset:010d} 00000 n \n".encode())
    content.extend(f"trailer\n<< /Size {len(offsets)} /Root 1 0 R >>\nstartxref\n{xref_offset}\n%%EOF\n".encode())
    return bytes(content)


def _combine_pdfs(*documents: bytes) -> bytes:
    writer = PdfWriter()
    for document_bytes in documents:
        reader = PdfReader(BytesIO(document_bytes))
        for page in reader.pages:
            writer.add_page(page)
    output = BytesIO()
    writer.write(output)
    return output.getvalue()


def _post_document(
    content: bytes,
    *,
    filename: str = "sample.pdf",
    content_type: str = "application/pdf",
) -> httpx.Response:
    async def send_request() -> httpx.Response:
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
            return await client.post(
                f"{settings.api_prefix}/documents/extract",
                files={"file": (filename, content, content_type)},
            )

    return asyncio.run(send_request())


def test_extracts_text_from_valid_pdf() -> None:
    response = _post_document(_text_pdf())

    assert response.status_code == 200
    result = response.json()
    assert result["document_id"]
    assert result["filename"] == "sample.pdf"
    assert result["page_count"] == 1
    assert result["extracted_text"] == "Hello from this PDF."
    assert result["character_count"] == len(result["extracted_text"])
    assert result["processing_status"] == "ready"
    assert result["pages"] == [{
        "page_number": 1,
        "character_count": len(result["extracted_text"]),
        "extraction_method": "selectable_text",
    }]
    assert result["chunks"][0]["page_number"] == 1
    assert result["chunks"][0]["document_id"] == result["document_id"]
    assert result["chunks"][0]["text"] == result["extracted_text"]


def test_scanned_pdf_page_uses_mocked_ocr_and_records_method_and_page():
    calls = []

    def ocr(content, page_number, timeout, _command):
        calls.append((content, page_number, timeout))
        return "Recognized text from the scanned page."

    result = extract_pdf_document(_image_pdf(), max_pages=100, max_characters=10_000, ocr_page=ocr)

    assert result.text == "Recognized text from the scanned page."
    assert len(calls) == 1
    assert calls[0][1] == 1
    assert calls[0][2] <= 20
    assert result.pages[0].extraction_method == "ocr"
    assert result.chunks[0].page_number == 1
    assert result.chunks[0].extraction_method == "ocr"


def test_mixed_pdf_uses_selectable_text_and_ocr_on_its_scanned_page():
    ocr_pages = []
    result = extract_pdf_document(
        _combine_pdfs(_text_pdf("Selectable page content."), _image_pdf()),
        max_pages=100,
        max_characters=10_000,
        ocr_page=lambda _content, page_number, _timeout, _command: ocr_pages.append(page_number) or "Scanned page content.",
    )

    assert result.page_count == 2
    assert [page.page_number for page in result.pages] == [1, 2]
    assert [page.extraction_method for page in result.pages] == ["selectable_text", "ocr"]
    assert ocr_pages == [2]
    assert [(chunk.page_number, chunk.extraction_method) for chunk in result.chunks] == [
        (1, "selectable_text"), (2, "ocr"),
    ]


def test_page_chunking_is_bounded_overlapping_and_keeps_page_references():
    large_text = "Revenue increased in the region. " * 300
    result = extract_pdf_document(
        _combine_pdfs(_text_pdf(large_text), _text_pdf("Second page evidence.")),
        max_pages=100,
        max_characters=20_000,
        chunk_size=900,
        chunk_overlap=120,
    )

    first_page_chunks = [chunk for chunk in result.chunks if chunk.page_number == 1]
    assert len(first_page_chunks) > 5
    assert all(len(chunk.text) <= 900 for chunk in result.chunks)
    assert {chunk.page_number for chunk in result.chunks} == {1, 2}
    assert first_page_chunks[0].text[-120:] in first_page_chunks[1].text
    assert len({chunk.chunk_id for chunk in result.chunks}) == len(result.chunks)


def test_scanned_page_ocr_timeouts_are_reported_safely():
    def timeout(*_args):
        raise PDFExtractionError(504, "OCR exceeded the per-page processing time limit.")

    with pytest.raises(PDFExtractionError) as raised:
        extract_pdf_document(_image_pdf(), max_pages=100, max_characters=10_000, ocr_page=timeout)
    assert raised.value.status_code == 504
    assert "time limit" in raised.value.message


def test_pdf_extraction_runs_outside_the_async_event_loop_thread(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    event_loop_thread_id = threading.get_ident()
    extraction_thread_ids: list[int] = []

    def extract_in_worker(*args, **kwargs):
        extraction_thread_ids.append(threading.get_ident())
        return ExtractedPdf("Extracted in worker", 1, (ExtractedPage(1, "Extracted in worker", "selectable_text"),), (ExtractedChunk("chunk-1", 1, "selectable_text", "Extracted in worker"),))

    monkeypatch.setattr(documents_route, "extract_pdf_document", extract_in_worker)
    response = _post_document(_text_pdf())

    assert response.status_code == 200
    assert response.json()["extracted_text"] == "Extracted in worker"
    assert extraction_thread_ids
    assert extraction_thread_ids[0] != event_loop_thread_id


def test_rejects_invalid_pdf_signature() -> None:
    response = _post_document(b"not a PDF", content_type="application/pdf")

    assert response.status_code == 400
    assert "signature" in response.json()["detail"]


def test_rejects_incorrect_mime_type() -> None:
    response = _post_document(_text_pdf(), content_type="text/plain")

    assert response.status_code == 415


def test_rejects_oversized_upload() -> None:
    response = _post_document(b"%PDF-" + b"x" * documents_route.MAX_PDF_UPLOAD_BYTES)

    assert response.status_code == 413


def test_rejects_pdf_over_page_limit() -> None:
    response = _post_document(_blank_pdf(documents_route.MAX_PDF_PAGES + 1))

    assert response.status_code == 413
    assert "pages" in response.json()["detail"]


def test_rejects_malformed_pdf() -> None:
    response = _post_document(b"%PDF-1.4\nnot a valid PDF structure")

    assert response.status_code == 422
    assert "malformed" in response.json()["detail"]


def test_rejects_encrypted_pdf() -> None:
    response = _post_document(_blank_pdf(password="test-password"))

    assert response.status_code == 422
    assert "Password-protected" in response.json()["detail"]


def test_rejects_pdf_without_selectable_text() -> None:
    response = _post_document(_blank_pdf())

    assert response.status_code == 422
    assert "No readable text" in response.json()["detail"]


def test_rejects_extracted_text_over_configured_limit(monkeypatch: pytest.MonkeyPatch) -> None:
    from dataclasses import replace

    monkeypatch.setattr(
        documents_route,
        "settings",
        replace(settings, pdf_max_extracted_characters=8),
    )
    response = _post_document(_text_pdf("This text is too long."))

    assert response.status_code == 413
    assert "characters" in response.json()["detail"]


def test_sanitizes_filename_without_using_it_as_a_path() -> None:
    response = _post_document(_text_pdf(), filename="../../private/report.pdf")

    assert response.status_code == 200
    assert response.json()["filename"] == "report.pdf"
