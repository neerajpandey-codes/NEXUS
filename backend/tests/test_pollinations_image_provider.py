"""Mocked-HTTP tests for the free no-key Pollinations fallback adapter."""

from io import BytesIO
from unittest.mock import Mock

import httpx
import pytest
from PIL import Image

from app.services.image_providers import pollinations
from app.services.image_providers.base import (
    ImageGenerationRateLimitError,
    ImageProvider,
    InvalidGeneratedImageError,
    read_png_dimensions,
)


def _jpeg_768() -> bytes:
    output = BytesIO()
    Image.new("RGB", (768, 768), (240, 200, 40)).save(output, format="JPEG")
    return output.getvalue()


def _mock_client(monkeypatch: pytest.MonkeyPatch, response: httpx.Response) -> Mock:
    stream = Mock()
    stream.__enter__ = Mock(return_value=response)
    stream.__exit__ = Mock(return_value=False)
    client = Mock()
    client.stream.return_value = stream
    context = Mock()
    context.__enter__ = Mock(return_value=client)
    context.__exit__ = Mock(return_value=False)
    monkeypatch.setattr(pollinations.httpx, "Client", Mock(return_value=context))
    return client


def test_pollinations_jpeg_converts_to_canonical_png(monkeypatch):
    response = httpx.Response(
        200, headers={"content-type": "image/jpeg"}, content=_jpeg_768()
    )
    client = _mock_client(monkeypatch, response)
    provider = pollinations.PollinationsImageProvider()

    assert isinstance(provider, ImageProvider)
    result = provider.generate("a yellow mouse in a meadow", timeout_seconds=30)

    assert read_png_dimensions(result.png_bytes) == (1024, 1024)
    args, kwargs = client.stream.call_args
    assert args[0] == "GET"
    assert args[1].startswith("https://image.pollinations.ai/prompt/a%20yellow%20mouse")
    assert kwargs["params"]["width"] == 768
    assert kwargs["params"]["safe"] == "true"
    assert "Authorization" not in kwargs["headers"]


def _mock_client_sequence(monkeypatch, responses):
    streams = []
    for response in responses:
        stream = Mock()
        stream.__enter__ = Mock(return_value=response)
        stream.__exit__ = Mock(return_value=False)
        streams.append(stream)
    client = Mock()
    client.stream.side_effect = streams
    context = Mock()
    context.__enter__ = Mock(return_value=client)
    context.__exit__ = Mock(return_value=False)
    monkeypatch.setattr(pollinations.httpx, "Client", Mock(return_value=context))
    sleeps = []
    monkeypatch.setattr(pollinations.time, "sleep", sleeps.append)
    return client, sleeps


def test_pollinations_503_transient_retries_then_succeeds(monkeypatch):
    # Live shape: 503 "Classic API is at its limit right now. Retry after 10s",
    # then 200 JPEG on retry.
    busy = httpx.Response(503, headers={"retry-after": "10"}, content=b"{}")
    ok = httpx.Response(200, headers={"content-type": "image/jpeg"}, content=_jpeg_768())
    client, sleeps = _mock_client_sequence(monkeypatch, [busy, ok])
    result = pollinations.PollinationsImageProvider().generate("cat", timeout_seconds=120)
    assert read_png_dimensions(result.png_bytes) == (1024, 1024)
    assert client.stream.call_count == 2
    assert sleeps == [10]


def test_pollinations_retry_waits_are_capped(monkeypatch):
    busy = lambda: httpx.Response(429, headers={"retry-after": "45"}, content=b"{}")
    ok = httpx.Response(200, headers={"content-type": "image/jpeg"}, content=_jpeg_768())
    client, sleeps = _mock_client_sequence(monkeypatch, [busy(), busy(), ok])
    pollinations.PollinationsImageProvider().generate("cat", timeout_seconds=120)
    assert client.stream.call_count == 3
    assert sleeps == [12, 25]


def test_pollinations_402_is_transient_rate_limit_after_retries(monkeypatch):
    busy = lambda: httpx.Response(402, headers={"retry-after": "45"}, content=b"{}")
    client, sleeps = _mock_client_sequence(monkeypatch, [busy(), busy(), busy()])
    with pytest.raises(ImageGenerationRateLimitError) as caught:
        pollinations.PollinationsImageProvider().generate("cat", timeout_seconds=120)
    assert client.stream.call_count == 3
    assert sleeps == [12, 25]
    assert caught.value.retry_after_seconds == 45
    assert caught.value.fallback_eligible is True
    assert caught.value.provider_status == 402
    assert caught.value.transient_busy is True


def test_pollinations_retry_respects_small_budget(monkeypatch):
    busy = httpx.Response(503, headers={"retry-after": "10"}, content=b"{}")
    client, sleeps = _mock_client_sequence(monkeypatch, [busy])
    with pytest.raises(ImageGenerationRateLimitError) as caught:
        pollinations.PollinationsImageProvider().generate("cat", timeout_seconds=8)
    # 10s wait would leave no attempt budget, so no retry is attempted.
    assert client.stream.call_count == 1
    assert sleeps == []
    assert caught.value.transient_busy is True


def test_pollinations_rejects_non_image_content(monkeypatch):
    response = httpx.Response(
        200, headers={"content-type": "application/json"}, content=b"{}"
    )
    _mock_client(monkeypatch, response)
    with pytest.raises(InvalidGeneratedImageError):
        pollinations.PollinationsImageProvider().generate("cat")


def test_pollinations_is_last_in_every_fallback_chain():
    from app.api.routes.images import _FALLBACK_ORDER

    for selected, chain in _FALLBACK_ORDER.items():
        if selected != "pollinations":
            assert chain[-1] == "pollinations"
