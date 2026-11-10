"""Contract tests for the active OVHcloud image-provider adapter."""

import struct
import zlib
from unittest.mock import Mock

import httpx
import pytest

from app.services.image_providers.base import (
    GeneratedImage,
    ImageGenerationError,
    ImageGenerationRateLimitError,
    ImageGenerationTimeoutError,
    ImageProvider,
    InvalidGeneratedImageError,
)
from app.services.image_providers import ovhcloud


def _png_1024() -> bytes:
    def chunk(name: bytes, data: bytes) -> bytes:
        return struct.pack(">I", len(data)) + name + data + struct.pack(">I", zlib.crc32(name + data))

    header = struct.pack(">IIBBBBB", 1024, 1024, 8, 2, 0, 0, 0)
    raw_pixels = (b"\x00" + b"\x00\x00\x00" * 1024) * 1024
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", header) + chunk(
        b"IDAT", zlib.compress(raw_pixels)
    ) + chunk(b"IEND", b"")


def _mock_http_client(monkeypatch: pytest.MonkeyPatch, response: httpx.Response) -> Mock:
    stream = Mock()
    stream.__enter__ = Mock(return_value=response)
    stream.__exit__ = Mock(return_value=False)
    client = Mock()
    client.stream.return_value = stream
    client_context = Mock()
    client_context.__enter__ = Mock(return_value=client)
    client_context.__exit__ = Mock(return_value=False)
    monkeypatch.setattr(ovhcloud.httpx, "Client", Mock(return_value=client_context))
    return client


def test_ovhcloud_provider_implements_common_contract_and_preserves_request(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    response = httpx.Response(200, headers={"content-type": "image/png"}, content=_png_1024())
    client = _mock_http_client(monkeypatch, response)
    provider = ovhcloud.OVHcloudSDXLProvider()

    assert isinstance(provider, ImageProvider)
    result = provider.generate(" A test prompt ", negative_prompt=" blurry, watermark ", timeout_seconds=7)

    assert isinstance(result, GeneratedImage)
    assert result.png_bytes == _png_1024()
    assert (result.width, result.height) == (1024, 1024)
    client.stream.assert_called_once_with(
        "POST",
        ovhcloud.OVH_SDXL_ENDPOINT,
        headers={"Accept": "image/png, application/octet-stream", "Content-Type": "application/json"},
        json={"prompt": "A test prompt", "negative_prompt": "blurry, watermark"},
    )
    assert "Authorization" not in client.stream.call_args.kwargs["headers"]
    ovhcloud.httpx.Client.assert_called_once_with(timeout=7)


@pytest.mark.parametrize(
    ("negative_prompt", "expected_payload"),
    [
        (None, {"prompt": "A test prompt"}),
        ("   ", {"prompt": "A test prompt"}),
    ],
)
def test_ovhcloud_omits_missing_or_blank_negative_prompt(
    monkeypatch: pytest.MonkeyPatch,
    negative_prompt: str | None,
    expected_payload: dict[str, str],
) -> None:
    client = _mock_http_client(
        monkeypatch,
        httpx.Response(200, headers={"content-type": "image/png"}, content=_png_1024()),
    )

    ovhcloud.OVHcloudSDXLProvider().generate("A test prompt", negative_prompt=negative_prompt)

    assert client.stream.call_args.kwargs["json"] == expected_payload


def test_ovhcloud_maps_timeout_to_safe_provider_error(monkeypatch: pytest.MonkeyPatch) -> None:
    client = Mock()
    client.stream.side_effect = httpx.ReadTimeout("private transport detail")
    client_context = Mock()
    client_context.__enter__ = Mock(return_value=client)
    client_context.__exit__ = Mock(return_value=False)
    monkeypatch.setattr(ovhcloud.httpx, "Client", Mock(return_value=client_context))

    with pytest.raises(ImageGenerationTimeoutError) as raised:
        ovhcloud.OVHcloudSDXLProvider().generate("A test prompt", timeout_seconds=9)

    assert "private transport detail" not in str(raised.value)
    assert raised.value.category == "timeout"
    ovhcloud.httpx.Client.assert_called_once_with(timeout=9)


def test_ovhcloud_maps_rate_limit_and_provider_errors_without_response_body(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    rate_limited = _mock_http_client(
        monkeypatch,
        httpx.Response(429, headers={"Retry-After": "23"}, text="private provider details"),
    )
    with pytest.raises(ImageGenerationRateLimitError) as raised:
        ovhcloud.OVHcloudSDXLProvider().generate("A test prompt")
    assert raised.value.retry_after_seconds == 23
    assert "private provider details" not in str(raised.value)
    rate_limited.stream.assert_called_once()

    _mock_http_client(monkeypatch, httpx.Response(503, text="private provider details"))
    with pytest.raises(ImageGenerationError) as raised:
        ovhcloud.OVHcloudSDXLProvider().generate("A test prompt")
    assert "private provider details" not in str(raised.value)


def test_ovhcloud_rejects_invalid_image_response(monkeypatch: pytest.MonkeyPatch) -> None:
    _mock_http_client(
        monkeypatch,
        httpx.Response(200, headers={"content-type": "image/png"}, content=b"not a png"),
    )

    with pytest.raises(InvalidGeneratedImageError):
        ovhcloud.OVHcloudSDXLProvider().generate("A test prompt")
