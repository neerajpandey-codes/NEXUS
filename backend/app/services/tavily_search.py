"""Tavily web search adapter with bounded, validated results."""

from dataclasses import dataclass
from datetime import date, datetime
import math
import socket
import ssl
from typing import Any
from urllib.parse import urlsplit

import httpx

from app.schemas.chat import ChatSource

TAVILY_SEARCH_URL = "https://api.tavily.com/search"
MAX_RESULTS = 5
MAX_RESULT_CONTENT_CHARACTERS = 3000


@dataclass(frozen=True)
class TavilySearchResult:
    source: ChatSource
    content: str
    score: float = 0.0
    published_date: str | None = None


def _validated_publication_date(value: Any) -> str | None:
    """Keep provider-supplied ISO dates only; never infer dates from page text."""
    if not isinstance(value, str):
        return None
    candidate = value.strip()
    if not candidate or len(candidate) > 40:
        return None
    try:
        date.fromisoformat(candidate[:10])
        if len(candidate) > 10:
            datetime.fromisoformat(candidate.replace("Z", "+00:00"))
    except ValueError:
        return None
    return candidate


class TavilySearchError(Exception):
    """Safe provider failure; never includes provider body or credentials."""

    def __init__(
        self,
        category: str,
        provider_status: int | None = None,
        *,
        exception_type: str | None = None,
    ) -> None:
        super().__init__(category)
        self.category = category
        self.provider_status = provider_status
        self.exception_type = exception_type


class TavilySearchTimeoutError(TavilySearchError):
    """Tavily did not respond within the configured timeout."""

    def __init__(
        self, *, provider_status: int | None = None, exception_type: str | None = None,
    ) -> None:
        super().__init__("timeout", provider_status, exception_type=exception_type)


class TavilyNoResultsError(TavilySearchError):
    """Tavily returned no usable results for the query."""

    def __init__(self) -> None:
        super().__init__("no_results")


def _normalize_results(
    payload: Any,
    *,
    max_results: int,
    max_context_characters: int,
) -> list[TavilySearchResult]:
    if not isinstance(payload, dict) or not isinstance(payload.get("results"), list):
        return []

    result_limit = max(1, min(MAX_RESULTS, max_results))
    context_limit = max(1, max_context_characters)
    remaining_characters = context_limit
    seen_urls: set[tuple[str, str, int | None, str, str]] = set()
    normalized: list[TavilySearchResult] = []

    for item in payload["results"]:
        if len(normalized) >= result_limit or remaining_characters <= 0:
            break
        if not isinstance(item, dict):
            continue

        title = item.get("title")
        url = item.get("url")
        content = item.get("content")
        if not all(isinstance(value, str) for value in (title, url, content)):
            continue
        clean_title = title.strip()[:300]
        clean_content = content.strip()
        if not clean_title or not clean_content:
            continue

        try:
            source = ChatSource(title=clean_title, url=url.strip())
            parsed = urlsplit(source.url)
            canonical_url = (
                parsed.scheme.lower(),
                (parsed.hostname or "").lower(),
                parsed.port,
                (parsed.path or "/").rstrip("/") or "/",
                parsed.query,
            )
        except (ValueError, TypeError):
            continue
        if canonical_url in seen_urls:
            continue

        bounded_content = clean_content[:min(MAX_RESULT_CONTENT_CHARACTERS, remaining_characters)]
        if not bounded_content:
            continue
        seen_urls.add(canonical_url)
        raw_score = item.get("score", 0.0)
        try:
            score = float(raw_score) if isinstance(raw_score, (int, float)) else 0.0
        except (OverflowError, TypeError, ValueError):
            score = 0.0
        if not math.isfinite(score):
            score = 0.0
        normalized.append(TavilySearchResult(
            source=source,
            content=bounded_content,
            score=score,
            published_date=_validated_publication_date(item.get("published_date")),
        ))
        remaining_characters -= len(bounded_content)

    return normalized


def search_tavily(
    query: str,
    *,
    api_key: str,
    timeout_seconds: int,
    max_results: int = MAX_RESULTS,
    max_context_characters: int = 12_000,
    search_depth: str = "basic",
) -> list[TavilySearchResult]:
    """Search the web; only validated and bounded results leave this adapter."""
    if search_depth not in {"basic", "advanced"}:
        raise ValueError("Unsupported Tavily search depth")
    try:
        transport = httpx.HTTPTransport(local_address="0.0.0.0")
        bounded_read_timeout = max(1, timeout_seconds)
        with httpx.Client(
            transport=transport,
            timeout=httpx.Timeout(
                bounded_read_timeout,
                connect=min(3, bounded_read_timeout),
                pool=min(1, bounded_read_timeout),
                write=min(2, bounded_read_timeout),
            ),
        ) as client:
            response = client.post(
                TAVILY_SEARCH_URL,
                headers={
                    "Authorization": f"Bearer {api_key}",
                    "Accept": "application/json",
                    "Content-Type": "application/json",
                },
                json={
                    "query": query,
                    "search_depth": search_depth,
                    "max_results": max(1, min(MAX_RESULTS, max_results)),
                    "include_answer": False,
                    "include_raw_content": False,
                    "safe_search": True,
                },
            )
    except httpx.TimeoutException as error:
        raise TavilySearchTimeoutError(exception_type=type(error).__name__) from error
    except httpx.ConnectError as error:
        cause = error.__cause__ or error.__context__
        cause_depth = 0
        category = "connection_error"
        while cause is not None and cause_depth < 5:
            if isinstance(cause, socket.gaierror):
                category = "dns_error"
                break
            if isinstance(cause, ssl.SSLError):
                category = "tls_error"
                break
            cause = cause.__cause__ or cause.__context__
            cause_depth += 1
        raise TavilySearchError(category, exception_type=type(error).__name__) from error
    except httpx.HTTPError as error:
        raise TavilySearchError("transport_error", exception_type=type(error).__name__) from error

    if not response.is_success:
        if response.status_code in (408, 504):
            raise TavilySearchTimeoutError(provider_status=response.status_code, exception_type="HTTPResponse")
        raise TavilySearchError("provider_error", response.status_code, exception_type="HTTPResponse")
    try:
        payload = response.json()
    except ValueError as error:
        raise TavilySearchError(
            "invalid_response", response.status_code, exception_type=type(error).__name__,
        ) from error

    try:
        results = _normalize_results(
            payload,
            max_results=max_results,
            max_context_characters=max_context_characters,
        )
    except Exception as error:
        # Malformed provider payloads should be classified and logged safely by
        # the route, not leak parser details or become an unclassified 502.
        raise TavilySearchError(
            "invalid_response", response.status_code, exception_type=type(error).__name__,
        ) from error
    if not results:
        raise TavilyNoResultsError()
    return results
