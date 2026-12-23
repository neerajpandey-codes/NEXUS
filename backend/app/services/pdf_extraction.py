"""Bounded PDF text extraction, selective OCR, and page-aware chunking."""

from __future__ import annotations

from dataclasses import dataclass
from io import BytesIO
import re
import time
from typing import Callable
from uuid import uuid4

from pypdf import PdfReader


class PDFExtractionError(Exception):
    def __init__(self, status_code: int, message: str) -> None:
        super().__init__(message)
        self.status_code = status_code
        self.message = message


@dataclass(frozen=True)
class ExtractedPage:
    page_number: int
    text: str
    extraction_method: str


@dataclass(frozen=True)
class ExtractedChunk:
    chunk_id: str
    page_number: int
    extraction_method: str
    text: str


@dataclass(frozen=True)
class ExtractedPdf:
    text: str
    page_count: int
    pages: tuple[ExtractedPage, ...]
    chunks: tuple[ExtractedChunk, ...]


def _normalize_page_text(value: str) -> str:
    value = value.replace("\r\n", "\n").replace("\r", "\n").replace("\u00ad", "")
    value = re.sub(r"(?<=\w)-\n(?=\w)", "", value)
    lines = [re.sub(r"[\t\f\v ]+", " ", line).strip() for line in value.split("\n")]
    paragraphs: list[str] = []
    current: list[str] = []
    for line in lines:
        if line:
            current.append(line)
        elif current:
            paragraphs.append(" ".join(current))
            current = []
    if current:
        paragraphs.append(" ".join(current))
    return "\n\n".join(paragraphs).strip()


def _page_has_embedded_image(page) -> bool:
    try:
        resources = page.get("/Resources")
        resources = resources.get_object() if hasattr(resources, "get_object") else resources
        visited: set[int] = set()

        def contains_image(resource_dictionary, depth: int) -> bool:
            if depth > 4 or not resource_dictionary:
                return False
            xobjects = resource_dictionary.get("/XObject")
            xobjects = xobjects.get_object() if hasattr(xobjects, "get_object") else xobjects
            if not xobjects or len(xobjects) > 500:
                return False
            for reference in xobjects.values():
                identifier = getattr(reference, "idnum", id(reference))
                if identifier in visited:
                    continue
                visited.add(identifier)
                obj = reference.get_object() if hasattr(reference, "get_object") else reference
                subtype = obj.get("/Subtype")
                if subtype == "/Image":
                    return True
                if subtype == "/Form":
                    nested = obj.get("/Resources")
                    nested = nested.get_object() if hasattr(nested, "get_object") else nested
                    if contains_image(nested, depth + 1):
                        return True
            return False

        return contains_image(resources, 0)
    except Exception:
        # An unreadable resource tree is handled by the PDF parser, not guessed as OCR.
        return False


def _ocr_page(pdf_content: bytes, page_number: int, timeout_seconds: float, tesseract_cmd: str | None) -> str:
    """Render one bounded page and run local Tesseract OCR; no network is used."""
    try:
        import pymupdf
        from PIL import Image
        import pytesseract
    except (ImportError, OSError):
        raise PDFExtractionError(
            503,
            "This PDF contains scanned pages, but OCR is not installed on the server. Install the documented PDF OCR requirements and Tesseract runtime, then retry.",
        ) from None

    if tesseract_cmd:
        pytesseract.pytesseract.tesseract_cmd = tesseract_cmd
    try:
        with pymupdf.open(stream=pdf_content, filetype="pdf") as rendered_pdf:
            page = rendered_pdf.load_page(page_number - 1)
            rect = page.rect
            if rect.width <= 0 or rect.height <= 0:
                return ""
            # Cap rendered pages at 12 megapixels while targeting 150 DPI.
            scale = min(150 / 72, (12_000_000 / (rect.width * rect.height)) ** 0.5)
            pixmap = page.get_pixmap(matrix=pymupdf.Matrix(scale, scale), alpha=False, colorspace=pymupdf.csRGB)
            with Image.open(BytesIO(pixmap.tobytes("png"))) as image:
                return pytesseract.image_to_string(image, timeout=max(0.1, timeout_seconds))
    except PDFExtractionError:
        raise
    except RuntimeError as error:
        if "timeout" in str(error).lower():
            raise PDFExtractionError(504, "OCR exceeded the per-page processing time limit. Reduce the PDF size or try fewer pages.") from None
        raise PDFExtractionError(422, "A scanned PDF page could not be processed safely.") from None
    except Exception:
        # Tesseract executable and rendering errors are deliberately sanitized.
        raise PDFExtractionError(503, "OCR is unavailable. Install Tesseract and verify the server OCR configuration.") from None


def _split_page(page: ExtractedPage, *, chunk_size: int, overlap: int, maximum_chunks: int) -> list[ExtractedChunk]:
    text = page.text
    chunks: list[ExtractedChunk] = []
    overlap = min(max(0, overlap), max(0, chunk_size // 2))
    start = 0
    while start < len(text) and len(chunks) < maximum_chunks:
        end = min(len(text), start + chunk_size)
        if end < len(text):
            boundary = max(text.rfind("\n\n", start, end), text.rfind(". ", start, end), text.rfind(" ", start, end))
            if boundary > start + chunk_size // 2:
                end = min(end, boundary + (2 if text[boundary:boundary + 2] == ". " else 0))
        body = text[start:end].strip()
        if body:
            chunks.append(ExtractedChunk(str(uuid4()), page.page_number, page.extraction_method, body))
        if end >= len(text):
            break
        start = max(start + 1, end - overlap)
    return chunks


def extract_pdf_document(
    content: bytes,
    *,
    max_pages: int,
    max_characters: int,
    min_selectable_characters: int = 80,
    max_processing_seconds: int = 120,
    max_ocr_page_seconds: int = 20,
    ocr_page: Callable[[bytes, int, float, str | None], str] = _ocr_page,
    tesseract_cmd: str | None = None,
    chunk_size: int = 1600,
    chunk_overlap: int = 200,
    max_chunks: int = 100,
) -> ExtractedPdf:
    """Extract selectable text and OCR only pages with insufficient text."""
    if not content.startswith(b"%PDF-"):
        raise PDFExtractionError(400, "The uploaded file does not have a valid PDF signature.")
    deadline = time.monotonic() + max(1, max_processing_seconds)
    try:
        with BytesIO(content) as stream:
            reader = PdfReader(stream, strict=False)
            if reader.is_encrypted:
                raise PDFExtractionError(422, "Password-protected PDFs are not supported.")
            page_count = len(reader.pages)
            if time.monotonic() >= deadline:
                raise PDFExtractionError(504, "PDF processing exceeded the configured time limit. Reduce the PDF size or try fewer pages.")
            if page_count == 0:
                raise PDFExtractionError(422, "The PDF does not contain any pages.")
            if page_count > max_pages:
                raise PDFExtractionError(413, f"PDFs are limited to {max_pages} pages.")

            pages: list[ExtractedPage] = []
            chunks: list[ExtractedChunk] = []
            total_characters = 0
            total_chunks = 0
            for page_index, page in enumerate(reader.pages):
                if time.monotonic() >= deadline:
                    raise PDFExtractionError(504, "PDF processing exceeded the configured time limit. Reduce the PDF size or try fewer pages.")
                selectable = _normalize_page_text(page.extract_text() or "")
                if time.monotonic() >= deadline:
                    raise PDFExtractionError(504, "PDF processing exceeded the configured time limit. Reduce the PDF size or try fewer pages.")
                method = "selectable_text" if selectable else "none"
                page_text = selectable
                if len(selectable) < min_selectable_characters and _page_has_embedded_image(page):
                    remaining = deadline - time.monotonic()
                    if remaining <= 0:
                        raise PDFExtractionError(504, "PDF processing exceeded the configured time limit. Reduce the PDF size or try fewer pages.")
                    scanned = _normalize_page_text(
                        ocr_page(content, page_index + 1, min(remaining, max(1, max_ocr_page_seconds)), tesseract_cmd)
                    )
                    if time.monotonic() >= deadline:
                        raise PDFExtractionError(504, "PDF processing exceeded the configured time limit. Reduce the PDF size or try fewer pages.")
                    if selectable and scanned:
                        page_text = _normalize_page_text(f"{selectable}\n\n{scanned}")
                        method = "mixed"
                    elif scanned:
                        page_text = scanned
                        method = "ocr"
                    elif selectable:
                        method = "selectable_text"

                total_characters += len(page_text)
                if total_characters > max_characters:
                    raise PDFExtractionError(413, f"Extracted PDF text is limited to {max_characters} characters.")
                pages.append(ExtractedPage(page_index + 1, page_text, method))
                if page_text and total_chunks < max_chunks:
                    page_chunks = _split_page(
                        pages[-1], chunk_size=chunk_size, overlap=chunk_overlap,
                        maximum_chunks=max_chunks - total_chunks,
                    )
                    total_chunks += len(page_chunks)
                    chunks.extend(page_chunks)
            text = "\n\n".join(page.text for page in pages if page.text).strip()
            if time.monotonic() >= deadline:
                raise PDFExtractionError(504, "PDF processing exceeded the configured time limit. Reduce the PDF size or try fewer pages.")
            if not text:
                raise PDFExtractionError(422, "No readable text was found in the PDF. The file may be blank or unsupported.")
            return ExtractedPdf(text, page_count, tuple(pages), tuple(chunks))
    except PDFExtractionError:
        raise
    except Exception:
        raise PDFExtractionError(422, "The PDF is malformed or could not be read.") from None


def extract_pdf_text(content: bytes, *, max_pages: int, max_characters: int) -> tuple[str, int]:
    """Backward-compatible text-only helper for existing internal callers."""
    result = extract_pdf_document(
        content, max_pages=max_pages, max_characters=max_characters,
        min_selectable_characters=0,
    )
    return result.text, result.page_count
