"""Small environment-based settings object for the first backend phase."""

import os
import ipaddress
from dataclasses import dataclass, field
from pathlib import Path
from urllib.parse import urlsplit

from dotenv import load_dotenv

# Load backend/.env when present; real environment variables take precedence.
load_dotenv(Path(__file__).resolve().parents[2] / ".env")

def _clean_env_value(value: str | None) -> str:
    """Strip whitespace and one pair of surrounding quotes from an env value.

    Render/dashboard values are sometimes pasted quoted or left blank; a blank
    GEMINI_IMAGE_MODEL must not silently disable Gemini image fallback.
    """
    cleaned = (value or "").strip()
    if len(cleaned) >= 2 and cleaned[0] == cleaned[-1] and cleaned[0] in {"'", '"'}:
        cleaned = cleaned[1:-1].strip()
    return cleaned


def _env_or_default(name: str, default: str) -> str:
    return _clean_env_value(os.getenv(name)) or default


LOCAL_DEVELOPMENT_ORIGINS = (
    "http://localhost:5173",
    "http://127.0.0.1:5173",
)


def _is_loopback(hostname: str) -> bool:
    normalized = hostname.strip("[]").lower()
    if normalized == "localhost" or normalized.endswith(".localhost"):
        return True
    try:
        return ipaddress.ip_address(normalized).is_loopback
    except ValueError:
        return False


def resolve_cors_origins(environment: str, configured_origins: str | None) -> tuple[str, ...]:
    """Return validated exact origins, with localhost defaults only in development."""
    environment = environment.strip().lower()
    if environment not in {"development", "production"}:
        raise ValueError("NEXUS_ENV must be either 'development' or 'production'.")

    configured = [origin.strip() for origin in (configured_origins or "").split(",") if origin.strip()]
    if environment == "production" and not configured:
        raise ValueError("CORS_ALLOWED_ORIGINS must list the production frontend origin(s).")

    origins = list(LOCAL_DEVELOPMENT_ORIGINS) if environment == "development" else []
    for origin in configured:
        if origin == "*":
            raise ValueError("CORS_ALLOWED_ORIGINS must contain explicit origins, not '*'.")
        try:
            parsed = urlsplit(origin)
            hostname = parsed.hostname
            port = parsed.port
        except ValueError:
            raise ValueError("CORS_ALLOWED_ORIGINS contains an invalid origin.") from None

        if (
            parsed.scheme.lower() not in {"http", "https"}
            or not hostname
            or parsed.username is not None
            or parsed.password is not None
            or parsed.path not in {"", "/"}
            or parsed.query
            or parsed.fragment
        ):
            raise ValueError("CORS_ALLOWED_ORIGINS must contain origin-only HTTP(S) URLs.")
        scheme = parsed.scheme.lower()
        if environment == "production" and (scheme != "https" or _is_loopback(hostname)):
            raise ValueError("Production CORS origins must use HTTPS and must not be localhost.")
        if scheme == "http" and not _is_loopback(hostname):
            raise ValueError("HTTP CORS origins are allowed only for local development hosts.")

        normalized_host = hostname.lower()
        if ":" in normalized_host and not normalized_host.startswith("["):
            normalized_host = f"[{normalized_host}]"
        if port and not (scheme == "http" and port == 80) and not (scheme == "https" and port == 443):
            normalized_host = f"{normalized_host}:{port}"
        normalized = f"{scheme}://{normalized_host}"
        if normalized not in origins:
            origins.append(normalized)
    return tuple(origins)


@dataclass(frozen=True)
class Settings:
    """Configuration values that can be overridden with environment variables."""

    app_name: str = os.getenv("NEXUS_APP_NAME", "NEXUS API")
    app_version: str = os.getenv("NEXUS_APP_VERSION", "0.1.0")
    api_prefix: str = os.getenv("NEXUS_API_PREFIX", "/api")
    environment: str = field(
        default_factory=lambda: os.getenv("NEXUS_ENV", "development").strip().lower()
    )
    cors_origins: tuple[str, ...] = field(
        default_factory=lambda: resolve_cors_origins(
            os.getenv("NEXUS_ENV", "development"), os.getenv("CORS_ALLOWED_ORIGINS")
        )
    )
    supabase_url: str | None = os.getenv("SUPABASE_URL")
    supabase_publishable_key: str | None = os.getenv("SUPABASE_PUBLISHABLE_KEY")
    # Owner recognition is pinned to a permanent Supabase UUID by the operator.
    # Names and emails are never used to grant owner access.
    nexus_owner_user_id: str | None = os.getenv("NEXUS_OWNER_USER_ID")
    gemini_api_key: str | None = field(default_factory=lambda: _clean_env_value(os.getenv("GEMINI_API_KEY")) or None)
    gemini_model: str = os.getenv("GEMINI_MODEL", "gemini-3.6-flash")
    openai_api_key: str | None = os.getenv("OPENAI_API_KEY")
    openai_base_url: str = os.getenv("OPENAI_BASE_URL", "https://api.openai.com/v1")
    openai_model: str = os.getenv("OPENAI_MODEL", "").strip()
    openai_timeout_seconds: int = max(1, int(os.getenv("OPENAI_TIMEOUT_SECONDS", os.getenv("GEMINI_TIMEOUT_SECONDS", "60"))))
    groq_api_key: str | None = os.getenv("GROQ_API_KEY")
    groq_model: str = os.getenv("GROQ_MODEL", "").strip()
    groq_timeout_seconds: int = max(1, int(os.getenv("GROQ_TIMEOUT_SECONDS", "30")))
    # Groq model calls are only eligible for zero-cost fallback when an operator
    # has verified this account is on the Free tier; the key alone cannot prove tier.
    groq_free_tier_confirmed: bool = os.getenv("GROQ_FREE_TIER_CONFIRMED", "false").strip().lower() in {"1", "true", "yes", "on"}
    groq_fallback_enabled: bool = os.getenv("GROQ_FALLBACK_ENABLED", "false").strip().lower() in {"1", "true", "yes", "on"}
    openrouter_api_key: str | None = os.getenv("OPENROUTER_API_KEY")
    openrouter_model: str = os.getenv("OPENROUTER_MODEL", "openrouter/free").strip()
    openrouter_timeout_seconds: int = max(1, int(os.getenv("OPENROUTER_TIMEOUT_SECONDS", "30")))
    gemini_image_model: str = field(default_factory=lambda: _env_or_default("GEMINI_IMAGE_MODEL", "gemini-3.1-flash-image"))
    gemini_timeout_seconds: int = max(1, int(os.getenv("GEMINI_TIMEOUT_SECONDS", "60")))
    gemini_retry_attempts: int = max(1, min(3, int(os.getenv("GEMINI_RETRY_ATTEMPTS", "3"))))
    gemini_retry_base_delay_seconds: float = max(
        0.0, float(os.getenv("GEMINI_RETRY_BASE_DELAY_SECONDS", "1"))
    )
    tavily_api_key: str | None = os.getenv("TAVILY_API_KEY")
    tavily_timeout_seconds: int = max(1, int(os.getenv("TAVILY_TIMEOUT_SECONDS", "10")))
    tavily_max_results: int = max(1, min(5, int(os.getenv("TAVILY_MAX_RESULTS", "5"))))
    gemini_max_web_context_characters: int = max(
        1, int(os.getenv("GEMINI_MAX_WEB_CONTEXT_CHARACTERS", "12000"))
    )
    pdf_max_extracted_characters: int = max(
        1, int(os.getenv("PDF_MAX_EXTRACTED_CHARACTERS", "100000"))
    )
    pdf_ocr_min_selectable_characters: int = max(
        0, min(10_000, int(os.getenv("PDF_OCR_MIN_SELECTABLE_CHARACTERS", "80")))
    )
    pdf_max_processing_seconds: int = max(
        1, min(900, int(os.getenv("PDF_MAX_PROCESSING_SECONDS", "120")))
    )
    pdf_ocr_page_timeout_seconds: int = max(
        1, min(120, int(os.getenv("PDF_OCR_PAGE_TIMEOUT_SECONDS", "20")))
    )
    pdf_chunk_size_characters: int = max(
        500, min(6000, int(os.getenv("PDF_CHUNK_SIZE_CHARACTERS", "1600")))
    )
    pdf_chunk_overlap_characters: int = max(
        0, min(1000, int(os.getenv("PDF_CHUNK_OVERLAP_CHARACTERS", "200")))
    )
    pdf_max_chunks_per_document: int = max(
        1, min(500, int(os.getenv("PDF_MAX_CHUNKS_PER_DOCUMENT", "100")))
    )
    tesseract_cmd: str | None = os.getenv("TESSERACT_CMD")
    pdf_max_request_body_bytes: int = max(
        11 * 1024 * 1024,
        min(20 * 1024 * 1024, int(os.getenv("PDF_MAX_REQUEST_BODY_BYTES", str(11 * 1024 * 1024)))),
    )
    gemini_max_document_context_characters: int = max(
        1, int(os.getenv("GEMINI_MAX_DOCUMENT_CONTEXT_CHARACTERS", "150000"))
    )
    chat_rate_limit_requests: int = max(1, min(10_000, int(os.getenv("CHAT_RATE_LIMIT_REQUESTS", "20"))))
    chat_rate_limit_window_seconds: int = max(1, min(86_400, int(os.getenv("CHAT_RATE_LIMIT_WINDOW_SECONDS", "60"))))
    coding_assistant_rate_limit_requests: int = max(
        1, min(10_000, int(os.getenv("CODING_ASSISTANT_RATE_LIMIT_REQUESTS", "10")))
    )
    coding_assistant_rate_limit_window_seconds: int = max(
        1, min(86_400, int(os.getenv("CODING_ASSISTANT_RATE_LIMIT_WINDOW_SECONDS", "60")))
    )
    coding_assistant_max_request_body_bytes: int = max(
        32 * 1024, min(1024 * 1024, int(os.getenv("CODING_ASSISTANT_MAX_REQUEST_BODY_BYTES", str(200 * 1024))))
    )
    presentation_rate_limit_requests: int = max(
        1, min(10_000, int(os.getenv("PRESENTATION_RATE_LIMIT_REQUESTS", "3")))
    )
    presentation_rate_limit_window_seconds: int = max(
        1, min(86_400, int(os.getenv("PRESENTATION_RATE_LIMIT_WINDOW_SECONDS", "300")))
    )
    presentation_max_request_body_bytes: int = max(
        64 * 1024, min(1024 * 1024, int(os.getenv("PRESENTATION_MAX_REQUEST_BODY_BYTES", str(512 * 1024))))
    )
    guest_chat_message_limit: int = max(
        1, min(10_000, int(os.getenv("GUEST_CHAT_MESSAGE_LIMIT", "10")))
    )
    document_extract_rate_limit_requests: int = max(
        1, min(10_000, int(os.getenv("DOCUMENT_EXTRACT_RATE_LIMIT_REQUESTS", "5")))
    )
    document_extract_rate_limit_window_seconds: int = max(
        1, min(86_400, int(os.getenv("DOCUMENT_EXTRACT_RATE_LIMIT_WINDOW_SECONDS", "60")))
    )
    prompt_enhance_rate_limit_requests: int = max(
        1, min(10_000, int(os.getenv("PROMPT_ENHANCE_RATE_LIMIT_REQUESTS", "10")))
    )
    prompt_enhance_rate_limit_window_seconds: int = max(
        1, min(86_400, int(os.getenv("PROMPT_ENHANCE_RATE_LIMIT_WINDOW_SECONDS", "60")))
    )
    image_generation_rate_limit_requests: int = max(
        1, min(10_000, int(os.getenv("IMAGE_GENERATION_RATE_LIMIT_REQUESTS", "2")))
    )
    image_generation_rate_limit_window_seconds: int = max(
        1, min(86_400, int(os.getenv("IMAGE_GENERATION_RATE_LIMIT_WINDOW_SECONDS", "60")))
    )
    image_variations_rate_limit_requests: int = max(
        1, min(10_000, int(os.getenv("IMAGE_VARIATIONS_RATE_LIMIT_REQUESTS", "5")))
    )
    image_variations_rate_limit_window_seconds: int = max(
        1, min(86_400, int(os.getenv("IMAGE_VARIATIONS_RATE_LIMIT_WINDOW_SECONDS", "60")))
    )
    image_provider: str = field(
        default_factory=lambda: os.getenv("IMAGE_PROVIDER", "ovhcloud").strip().lower()
    )
    cloudflare_account_id: str | None = field(default_factory=lambda: _clean_env_value(os.getenv("CLOUDFLARE_ACCOUNT_ID")) or None)
    cloudflare_api_token: str | None = field(default_factory=lambda: _clean_env_value(os.getenv("CLOUDFLARE_API_TOKEN")) or None)
    # Free no-key Pollinations Classic last-resort image fallback (default on).
    pollinations_fallback_enabled: bool = field(default_factory=lambda: os.getenv(
        "NEXUS_POLLINATIONS_FALLBACK_ENABLED", "true"
    ).strip().lower() in {"1", "true", "yes", "on"})
    image_generation_timeout_seconds: int = max(
        1, int(os.getenv("SDXL_TIMEOUT_SECONDS", "120"))
    )
    image_storage_dir: Path = Path(
        os.getenv("NEXUS_IMAGE_STORAGE_DIR", "").strip()
        or str(Path(__file__).resolve().parents[2] / "data")
    ).expanduser().resolve()
    # Built frontend (Vite dist) served by FastAPI in single-service staging.
    # Absent in local dev, where Vite serves the frontend separately.
    frontend_dist_dir: Path = Path(
        os.getenv("NEXUS_FRONTEND_DIST_DIR", "").strip()
        or str(Path(__file__).resolve().parents[3] / "dist")
    ).expanduser().resolve()
    # Phase 4B Web Push (VAPID). All three must be set for push delivery;
    # absent values disable push gracefully. The private key is server-only
    # and must never be committed or sent to the frontend.
    vapid_public_key: str | None = os.getenv("VAPID_PUBLIC_KEY")
    vapid_private_key: str | None = os.getenv("VAPID_PRIVATE_KEY")
    vapid_subject: str | None = os.getenv("VAPID_SUBJECT")
    # In-process reminder scheduler loop (30 s tick). Disable only for
    # debugging; reminders then wait until a later process run.
    reminder_scheduler_enabled: bool = os.getenv(
        "NEXUS_REMINDER_SCHEDULER_ENABLED", "true"
    ).strip().lower() in {"1", "true", "yes", "on"}


settings = Settings()
