"""Tavily web search adapter with bounded, validated results."""

from dataclasses import dataclass
from typing import Any

import httpx

from app.schemas.chat import ChatSource

TAVILY_SEARCH_URL = "https://api.tavily.com/search"
MAX_RESULTS = 5
MAX_RESULT_CONTENT_CHARACTERS = 3000


@dataclass(frozen=True)
class TavilySearchResult:
    source: ChatSource
    content: str


class TavilySearchError(Exception):
    """Safe provider failure; never includes provider body or credentials."""

    def __init__(self, category: str, provider_status: int | None = None) -> None:
        super().__init__(category)
        self.category = category
        self.provider_status = provider_status


class TavilySearchTimeoutError(TavilySearchError):
    """Tavily did not respond within the configured timeout."""

    def __init__(self) -> None:
        super().__init__("timeout")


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
    seen_urls: set[str] = set()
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
        except (ValueError, TypeError):
            continue
        if source.url in seen_urls:
            continue

        bounded_content = clean_content[:min(MAX_RESULT_CONTENT_CHARACTERS, remaining_characters)]
        if not bounded_content:
            continue
        seen_urls.add(source.url)
        normalized.append(TavilySearchResult(source=source, content=bounded_content))
        remaining_characters -= len(bounded_content)

    return normalized


def search_tavily(
    query: str,
    *,
    api_key: str,
    timeout_seconds: int,
    max_results: int = MAX_RESULTS,
    max_context_characters: int = 12_000,
) -> list[TavilySearchResult]:
    """Search the web; only validated and bounded results leave this adapter."""
    try:
        transport = httpx.HTTPTransport(local_address="0.0.0.0")
        with httpx.Client(
            transport=transport,
            timeout=max(1, timeout_seconds),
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
                    "search_depth": "basic",
                    "max_results": max(1, min(MAX_RESULTS, max_results)),
                    "include_answer": False,
                    "include_raw_content": False,
                    "safe_search": True,
                },
            )
    except httpx.TimeoutException as error:
        raise TavilySearchTimeoutError() from error
    except httpx.HTTPError as error:
        raise TavilySearchError("connection_error") from error

    if not response.is_success:
        raise TavilySearchError("provider_error", response.status_code)
    try:
        payload = response.json()
    except ValueError as error:
        raise TavilySearchError("invalid_response", response.status_code) from error

    results = _normalize_results(
        payload,
        max_results=max_results,
        max_context_characters=max_context_characters,
    )
    if not results:
        raise TavilyNoResultsError()
    return results
