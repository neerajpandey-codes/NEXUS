"""Small environment-based settings object for the first backend phase."""

import os
import ipaddress
from dataclasses import dataclass, field
from pathlib import Path
from urllib.parse import urlsplit

from dotenv import load_dotenv

# Load backend/.env when present; real environment variables take precedence.
load_dotenv(Path(__file__).resolve().parents[2] / ".env")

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
    gemini_api_key: str | None = os.getenv("GEMINI_API_KEY")
    gemini_model: str = os.getenv("GEMINI_MODEL", "gemini-3.8-flash")
    gemini_image_model: str = os.getenv("GEMINI_IMAGE_MODEL", "gemini-3.1-flash-image")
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
    pdf_max_request_body_bytes: int = max(
        11 * 1024 * 1024,
        min(20 * 1024 * 1024, int(os.getenv("PDF_MAX_REQUEST_BODY_BYTES", str(11 * 1024 * 1024)))),
    )
    gemini_max_document_context_characters: int = max(
        1, int(os.getenv("GEMINI_MAX_DOCUMENT_CONTEXT_CHARACTERS", "150000"))
    )
    chat_rate_limit_requests: int = max(1, min(10_000, int(os.getenv("CHAT_RATE_LIMIT_REQUESTS", "20"))))
    chat_rate_limit_window_seconds: int = max(1, min(86_400, int(os.getenv("CHAT_RATE_LIMIT_WINDOW_SECONDS", "60"))))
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
    image_generation_timeout_seconds: int = max(
        1, int(os.getenv("SDXL_TIMEOUT_SECONDS", "120"))
    )
    image_storage_dir: Path = Path(
        os.getenv("NEXUS_IMAGE_STORAGE_DIR", "").strip()
        or str(Path(__file__).resolve().parents[2] / "data")
    ).expanduser().resolve()


settings = Settings()
