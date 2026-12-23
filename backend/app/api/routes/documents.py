"""PDF upload validation and text extraction endpoint."""

from uuid import uuid4
from functools import partial

import anyio
from fastapi import APIRouter, Depends, File, HTTPException, UploadFile, status

from app.core.config import settings
from app.core.dependencies import get_current_user
from app.core.rate_limiting import enforce_user_rate_limit
from app.core.supabase_auth import VerifiedUser
from app.schemas.documents import DocumentChunkInfo, DocumentExtractResponse, DocumentPageInfo
from app.services.pdf_extraction import PDFExtractionError, extract_pdf_document

router = APIRouter()

MAX_PDF_UPLOAD_BYTES = 10 * 1024 * 1024
MAX_PDF_PAGES = 100
UPLOAD_CHUNK_BYTES = 64 * 1024
PDF_PROCESSING_LIMITER = anyio.CapacityLimiter(2)


async def _read_upload_bounded(upload: UploadFile) -> bytes:
    chunks: list[bytes] = []
    total_bytes = 0
    while True:
        chunk = await upload.read(min(UPLOAD_CHUNK_BYTES, MAX_PDF_UPLOAD_BYTES + 1 - total_bytes))
        if not chunk:
            break
        total_bytes += len(chunk)
        if total_bytes > MAX_PDF_UPLOAD_BYTES:
            raise HTTPException(
                status_code=413,
                detail="PDF uploads are limited to 10 MB.",
            )
        chunks.append(chunk)
    return b"".join(chunks)


def _display_filename(filename: str | None) -> str:
    # Treat both slash styles as separators; this value is only returned for display.
    basename = (filename or "").replace("\\", "/").rsplit("/", 1)[-1]
    basename = "".join(character for character in basename if character.isprintable()).strip()
    return basename[:255] or "document.pdf"


@router.post("/documents/extract", response_model=DocumentExtractResponse, tags=["documents"])
async def extract_document(
    file: UploadFile = File(...),
    current_user: VerifiedUser = Depends(get_current_user),
) -> DocumentExtractResponse:
    """Extract selectable text and OCR scanned pages from a bounded PDF."""
    enforce_user_rate_limit(
        endpoint="document_extract",
        user_id=current_user.user_id,
        limit=settings.document_extract_rate_limit_requests,
        window_seconds=settings.document_extract_rate_limit_window_seconds,
    )
    try:
        filename = _display_filename(file.filename)
        content_type = (file.content_type or "").lower().split(";", 1)[0].strip()
        if content_type not in {"application/pdf", "application/octet-stream", ""}:
            raise HTTPException(
                status_code=status.HTTP_415_UNSUPPORTED_MEDIA_TYPE,
                detail="Upload a PDF file with an application/pdf content type.",
            )

        content = await _read_upload_bounded(file)
        try:
            extraction = partial(
                extract_pdf_document,
                content,
                max_pages=MAX_PDF_PAGES,
                max_characters=settings.pdf_max_extracted_characters,
                min_selectable_characters=settings.pdf_ocr_min_selectable_characters,
                max_processing_seconds=settings.pdf_max_processing_seconds,
                max_ocr_page_seconds=settings.pdf_ocr_page_timeout_seconds,
                tesseract_cmd=settings.tesseract_cmd,
                chunk_size=settings.pdf_chunk_size_characters,
                chunk_overlap=settings.pdf_chunk_overlap_characters,
                max_chunks=settings.pdf_max_chunks_per_document,
            )
            extracted = await anyio.to_thread.run_sync(extraction, limiter=PDF_PROCESSING_LIMITER)
        except PDFExtractionError as error:
            raise HTTPException(status_code=error.status_code, detail=error.message) from None

        document_id = str(uuid4())
        return DocumentExtractResponse(
            document_id=document_id,
            filename=filename,
            page_count=extracted.page_count,
            extracted_text=extracted.text,
            character_count=len(extracted.text),
            processing_status="ready",
            pages=[DocumentPageInfo(
                page_number=page.page_number,
                character_count=len(page.text),
                extraction_method=page.extraction_method,
            ) for page in extracted.pages],
            chunks=[DocumentChunkInfo(
                chunk_id=chunk.chunk_id,
                document_id=document_id,
                page_number=chunk.page_number,
                extraction_method=chunk.extraction_method,
                text=chunk.text,
            ) for chunk in extracted.chunks],
        )
    finally:
        await file.close()
