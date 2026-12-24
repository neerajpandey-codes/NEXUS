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


def test_pollinations_402_is_rate_limit_with_retry_after(monkeypatch):
    response = httpx.Response(402, headers={"retry-after": "45"}, content=b"{}")
    _mock_client(monkeypatch, response)
    with pytest.raises(ImageGenerationRateLimitError) as caught:
        pollinations.PollinationsImageProvider().generate("cat")
    assert caught.value.retry_after_seconds == 45
    assert caught.value.fallback_eligible is True
    assert caught.value.provider_status == 402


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
