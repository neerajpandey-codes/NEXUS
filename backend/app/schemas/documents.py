"""Response schemas for page-aware PDF extraction and retrieval chunks."""

from typing import Literal

from pydantic import BaseModel, Field


class DocumentPageInfo(BaseModel):
    page_number: int = Field(ge=1)
    character_count: int = Field(ge=0)
    extraction_method: Literal["selectable_text", "ocr", "mixed", "none"]


class DocumentChunkInfo(BaseModel):
    chunk_id: str
    document_id: str
    page_number: int = Field(ge=1)
    extraction_method: Literal["selectable_text", "ocr", "mixed"]
    text: str = Field(min_length=1, max_length=6000)


class DocumentExtractResponse(BaseModel):
    document_id: str
    filename: str
    page_count: int
    extracted_text: str
    character_count: int
    processing_status: Literal["ready"] = "ready"
    pages: list[DocumentPageInfo] = Field(default_factory=list, max_length=100)
    chunks: list[DocumentChunkInfo] = Field(default_factory=list, max_length=500)
