"""Backward-compatible imports for the Gemini chat provider adapter."""

import time

from google import genai
from google.genai import types

from app.services.chat_providers.gemini import (
    ASSISTANT_IDENTITY_SYSTEM_INSTRUCTION,
    DOCUMENT_CONTEXT_SYSTEM_INSTRUCTION,
    GEMINI_IPV4_LOCAL_ADDRESS,
    PERSONAL_MEMORY_SYSTEM_INSTRUCTION,
    WEB_SEARCH_SYSTEM_INSTRUCTION,
    GeminiChatProvider,
    GeminiProviderError,
    GeminiTimeoutError,
    _build_gemini_contents,
    _create_gemini_http_client,
    _safe_provider_error,
    generate_gemini_reply,
)

__all__ = [
    "ASSISTANT_IDENTITY_SYSTEM_INSTRUCTION",
    "DOCUMENT_CONTEXT_SYSTEM_INSTRUCTION",
    "GEMINI_IPV4_LOCAL_ADDRESS",
    "PERSONAL_MEMORY_SYSTEM_INSTRUCTION",
    "WEB_SEARCH_SYSTEM_INSTRUCTION",
    "GeminiChatProvider",
    "GeminiProviderError",
    "GeminiTimeoutError",
    "_build_gemini_contents",
    "_create_gemini_http_client",
    "_safe_provider_error",
    "generate_gemini_reply",
    "genai",
    "time",
    "types",
]
