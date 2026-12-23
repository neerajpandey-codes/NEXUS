"""Mocked contract tests for the Cloudflare Workers AI FLUX.2-dev adapter."""

import base64
from io import BytesIO
import json
import logging
import struct
import zlib
from unittest.mock import MagicMock, Mock

import httpx
import pytest
from PIL import Image

from app.services.image_providers import cloudflare_flux
from app.services.image_providers.base import (
    ImageGenerationAuthenticationError,
    ImageGenerationDailyQuotaExhaustedError,
    ImageGenerationError,
    ImageGenerationRateLimitError,
    ImageGenerationTimeoutError,
    ImageGenerationUnavailableError,
    InvalidGeneratedImageError,
    UnsupportedImageGenerationFeatureError,
)


def _chunk(kind: bytes, data: bytes) -> bytes:
    return (
        struct.pack(">I", len(data))
        + kind
        + data
        + struct.pack(">I", zlib.crc32(kind + data) & 0xFFFFFFFF)
    )


def _png(width: int = 1024, height: int = 1024, compressed: bytes | None = None) -> bytes:
    ihdr = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)
    raster = (b"\x00" + b"\x00\x00\x00" * width) * height
    return (
        b"\x89PNG\r\n\x1a\n"
        + _chunk(b"IHDR", ihdr)
        + _chunk(b"IDAT", zlib.compress(raster) if compressed is None else compressed)
        + _chunk(b"IEND", b"")
    )


def _provider() -> cloudflare_flux.CloudflareFlux2DevProvider:
    return cloudflare_flux.CloudflareFlux2DevProvider(
        account_id="a" * 32,
        api_token="test-cloudflare-token",
    )


def _mock_response(monkeypatch: pytest.MonkeyPatch, status: int, body: bytes, content_type: str, headers=None):
    response = Mock()
    response.status_code = status
    response.is_success = 200 <= status < 300
    response.headers = {"content-type": content_type, **(headers or {})}
    response.iter_bytes.return_value = iter([body])
    client = MagicMock()
    client.stream.return_value.__enter__.return_value = response
    client.stream.return_value.__exit__.return_value = False
    client_context = MagicMock()
    client_context.__enter__.return_value = client
    client_context.__exit__.return_value = False
    client_ctor = Mock(return_value=client_context)
    monkeypatch.setattr(cloudflare_flux.httpx, "Client", client_ctor)
    return client_ctor, client, response


def test_identity_and_multipart_request_use_documented_parameters(monkeypatch):
    png = _png()
    payload = json.dumps({
        "success": True,
        "errors": [],
        "messages": [],
        "result": {"image": base64.b64encode(png).decode("ascii")},
    }).encode()
    _, client, _ = _mock_response(monkeypatch, 200, payload, "application/json")

    result = _provider().generate("A luminous forest")

    assert result.png_bytes == png
    assert result.width == result.height == 1024
    assert _provider().provider_id == "cloudflare_workers_ai"
    assert _provider().model_id == "@cf/black-forest-labs/flux-2-dev"
    args, kwargs = client.stream.call_args
    assert args == ("POST", "https://api.cloudflare.com/client/v4/accounts/" + "a" * 32 + "/ai/run/@cf/black-forest-labs/flux-2-dev")
    assert kwargs["headers"]["Authorization"] == "Bearer test-cloudflare-token"
    assert "Content-Type" not in kwargs["headers"]
    assert kwargs["files"] == {
        "prompt": (None, "A luminous forest"),
        "steps": (None, "25"),
        "width": (None, "1024"),
        "height": (None, "1024"),
    }
    assert client.stream.call_count == 1


def _encoded_image(image_format: str) -> bytes:
    output = BytesIO()
    Image.new("RGB", (1024, 1024), (24, 118, 204)).save(output, format=image_format)
    return output.getvalue()


def test_cloudflare_documented_base64_image_envelope_normalizes_jpeg_to_png(monkeypatch):
    jpeg = _encoded_image("JPEG")
    payload = json.dumps({
        "success": True,
        "errors": [],
        "messages": [],
        "result": {"image": base64.b64encode(jpeg).decode("ascii")},
    }).encode()
    _mock_response(monkeypatch, 200, payload, "application/json; charset=utf-8")

    result = _provider().generate("A private user prompt")

    assert result.png_bytes.startswith(b"\x89PNG\r\n\x1a\n")
    assert result.width == result.height == 1024
    with Image.open(BytesIO(result.png_bytes)) as decoded:
        assert decoded.format == "PNG"
        assert decoded.size == (1024, 1024)


def test_base64_data_uri_and_raw_jpeg_are_detected_and_normalized(monkeypatch):
    jpeg = _encoded_image("JPEG")
    encoded = base64.b64encode(jpeg).decode("ascii").rstrip("=")
    payload = json.dumps({"success": True, "result": {"image": f"data:image/jpeg;base64,{encoded}"}}).encode()
    _mock_response(monkeypatch, 200, payload, "application/json")
    result = _provider().generate("A scene")
    assert result.png_bytes.startswith(b"\x89PNG\r\n\x1a\n")

    _mock_response(monkeypatch, 200, jpeg, "image/jpeg")
    raw_result = _provider().generate("A scene")
    assert raw_result.png_bytes.startswith(b"\x89PNG\r\n\x1a\n")


def test_response_diagnostics_include_shape_only_not_sensitive_payload(caplog, monkeypatch):
    caplog.set_level(logging.INFO, logger=cloudflare_flux.__name__)
    png = _png()
    encoded = base64.b64encode(png).decode("ascii")
    payload = json.dumps({"success": True, "result": {"image": encoded}}).encode()
    _mock_response(monkeypatch, 200, payload, "application/json")

    _provider().generate("Do not log this user prompt")

    log_text = " ".join(record.getMessage() for record in caplog.records)
    assert "status=200" in log_text
    assert "content_type=application/json" in log_text
    assert "result.image" in log_text
    assert "image_field_type=str" in log_text
    assert f"decoded_byte_length={len(png)}" in log_text
    assert encoded not in log_text
    assert "Do not log this user prompt" not in log_text
    assert "test-cloudflare-token" not in log_text


def test_invalid_response_diagnostics_never_log_base64_or_provider_body(caplog, monkeypatch):
    caplog.set_level(logging.INFO, logger=cloudflare_flux.__name__)
    encoded = "THIS_IS_NOT_IMAGE_BASE64_SECRET"
    payload = json.dumps({
        "success": True,
        "errors": [],
        "result": {"image": encoded},
        "private_response_detail": "must not appear in logs",
    }).encode()
    _mock_response(monkeypatch, 200, payload, "application/json")

    with pytest.raises(InvalidGeneratedImageError):
        _provider().generate("Private prompt")

    log_text = " ".join(record.getMessage() for record in caplog.records)
    assert "status=200" in log_text
    assert "structure_keys=errors,private_response_detail,result,result.image,success" in log_text
    assert "image_field_type=str" in log_text
    assert "decoded_byte_length=unknown" in log_text
    assert encoded not in log_text
    assert "must not appear in logs" not in log_text
    assert "Private prompt" not in log_text
    assert "test-cloudflare-token" not in log_text


def test_raw_png_response_is_accepted(monkeypatch):
    png = _png()
    _mock_response(monkeypatch, 200, png, "image/png")
    assert _provider().generate("A scene").png_bytes == png


def test_nonempty_negative_prompt_is_rejected_before_request(monkeypatch):
    client_ctor = Mock()
    monkeypatch.setattr(cloudflare_flux.httpx, "Client", client_ctor)
    with pytest.raises(UnsupportedImageGenerationFeatureError):
        _provider().generate("A scene", negative_prompt="no text")
    client_ctor.assert_not_called()


@pytest.mark.parametrize("account_id,token", [(None, "secret"), ("bad", "secret"), ("a" * 32, None), ("a" * 32, "  ")])
def test_missing_or_invalid_credentials_fail_without_disclosing_them(monkeypatch, account_id, token):
    client_ctor = Mock()
    monkeypatch.setattr(cloudflare_flux.httpx, "Client", client_ctor)
    with pytest.raises(ImageGenerationAuthenticationError) as raised:
        cloudflare_flux.CloudflareFlux2DevProvider(account_id=account_id, api_token=token).generate("A scene")
    assert "secret" not in str(raised.value)
    client_ctor.assert_not_called()


@pytest.mark.parametrize("status,error", [
    (401, ImageGenerationAuthenticationError),
    (403, ImageGenerationAuthenticationError),
    (402, ImageGenerationRateLimitError),
    (429, ImageGenerationRateLimitError),
    (500, ImageGenerationUnavailableError),
    (502, ImageGenerationUnavailableError),
    (503, ImageGenerationUnavailableError),
    (504, ImageGenerationUnavailableError),
    (529, ImageGenerationUnavailableError),
])
def test_http_errors_are_mapped_safely_without_retry(monkeypatch, status, error):
    _, client, response = _mock_response(monkeypatch, status, b"provider private details", "application/json")
    if status == 429:
        response.headers["retry-after"] = "7"
    with pytest.raises(error) as raised:
        _provider().generate("A scene")
    assert "provider private details" not in str(raised.value)
    assert client.stream.call_count == 1
    if status == 429:
        assert raised.value.retry_after_seconds == 7


def test_only_documented_daily_free_quota_signature_gets_distinct_error(monkeypatch):
    quota_body = b'{"success":false,"errors":[{"code":3036,"message":"You have used up your daily free allocation of 10,000 neurons."}]}'
    _mock_response(monkeypatch, 429, quota_body, "application/json")
    with pytest.raises(ImageGenerationDailyQuotaExhaustedError):
        _provider().generate("A scene")

    capacity_body = b'{"success":false,"errors":[{"code":3040,"message":"Capacity temporarily exceeded, please try again."}]}'
    _mock_response(monkeypatch, 429, capacity_body, "application/json")
    with pytest.raises(ImageGenerationUnavailableError):
        _provider().generate("A scene")

    for body in (
        b'{"success":false,"errors":[{"code":9999,"message":"daily free allocation exhausted"}]}',
        b'{"success":false,"errors":[{"code":3036,"message":"account limit reached"}]}',
        b'{"success":false,"errors":[{"code":"3036","message":"You have used up your daily free allocation."}]}',
    ):
        _mock_response(monkeypatch, 429, body, "application/json")
        with pytest.raises(ImageGenerationRateLimitError) as raised:
            _provider().generate("A scene")
        assert not isinstance(raised.value, ImageGenerationDailyQuotaExhaustedError)


def test_documented_quota_error_carries_only_safe_diagnostic_metadata(monkeypatch):
    body = b'{"success":false,"errors":[{"code":3036,"message":"You have used up your daily free allocation of 10,000 neurons."}]}'
    _mock_response(monkeypatch, 429, body, "application/json")
    with pytest.raises(ImageGenerationDailyQuotaExhaustedError) as raised:
        _provider().generate("Secret prompt that must not be logged")
    assert raised.value.provider_status == 429
    assert raised.value.provider_error_codes == (3036,)
    assert raised.value.category == "daily_free_quota_exhausted"


def test_capacity_and_server_errors_log_safe_categories_with_fallback_eligibility(caplog, monkeypatch):
    caplog.set_level(logging.WARNING, logger=cloudflare_flux.__name__)
    capacity = b'{"success":false,"errors":[{"code":3040,"message":"Capacity temporarily exceeded; private detail"}]}'
    _mock_response(monkeypatch, 429, capacity, "application/json")
    with pytest.raises(ImageGenerationUnavailableError) as capacity_error:
        _provider().generate("Secret prompt")
    assert capacity_error.value.fallback_eligible is True
    assert capacity_error.value.provider_error_codes == (3040,)

    capacity_503 = b'{"success":false,"errors":[{"code":3040,"message":"Capacity temporarily exceeded."}]}'
    _mock_response(monkeypatch, 503, capacity_503, "application/json")
    with pytest.raises(ImageGenerationUnavailableError) as capacity_503_error:
        _provider().generate("Secret prompt")
    assert capacity_503_error.value.fallback_eligible is True
    assert capacity_503_error.value.outcome_uncertain is False

    server_body = b'{"success":false,"errors":[{"code":5000,"message":"private response body"}]}'
    _mock_response(monkeypatch, 500, server_body, "application/json")
    with pytest.raises(ImageGenerationUnavailableError) as server_error:
        _provider().generate("Secret prompt")
    assert server_error.value.fallback_eligible is False
    assert server_error.value.outcome_uncertain is True

    _mock_response(monkeypatch, 503, b'{"success":false,"errors":[]}', "application/json")
    with pytest.raises(ImageGenerationUnavailableError) as plain_503:
        _provider().generate("Secret prompt")
    assert plain_503.value.fallback_eligible is True
    assert plain_503.value.outcome_uncertain is True

    logs = " ".join(record.getMessage() for record in caplog.records)
    assert "provider=cloudflare_workers_ai" in logs
    assert "http_status=429" in logs and "cloudflare_error_codes=3040" in logs
    assert "category=provider_capacity" in logs
    assert "fallback_attempted=false fallback_succeeded=false" in logs
    assert "http_status=500" in logs and "cloudflare_error_codes=5000" in logs
    assert "category=provider_unavailable" in logs
    assert "Secret prompt" not in logs
    assert "private response body" not in logs
    assert "private detail" not in logs


def test_http_429_code_4006_logs_sanitized_diagnostics_and_is_fallback_eligible(caplog, monkeypatch):
    caplog.set_level(logging.WARNING, logger=cloudflare_flux.__name__)
    prompt = "PRIVATE PROMPT THAT MUST NOT BE LOGGED"
    token = "Bearer cf_secret_token_should_not_appear"
    raw_message = f"rate limit exceeded for {prompt}; credential {token}"
    body = json.dumps({
        "success": False,
        "errors": [{"code": 4006, "message": raw_message}],
    }).encode()
    _, client, _ = _mock_response(
        monkeypatch,
        429,
        body,
        "application/json",
        headers={"retry-after": "17", "cf-ray": "9f86d081884c7a1a-BOM"},
    )

    with pytest.raises(ImageGenerationRateLimitError) as raised:
        _provider().generate(prompt)

    assert not isinstance(raised.value, ImageGenerationDailyQuotaExhaustedError)
    assert raised.value.fallback_eligible is True
    assert raised.value.provider_status == 429
    assert raised.value.provider_error_codes == (4006,)
    assert raised.value.retry_after_seconds == 17
    assert client.stream.call_count == 1
    logs = " ".join(record.getMessage() for record in caplog.records)
    assert "provider=cloudflare_workers_ai" in logs
    assert "http_status=429" in logs
    assert "cloudflare_error_codes=4006" in logs
    assert "sanitized_provider_message=Cloudflare error code 4006; upstream message omitted." in logs
    assert "retry_after=17" in logs
    assert "cloudflare_ray_id=9f86d081884c7a1a-BOM" in logs
    assert "category=rate_limited" in logs
    assert "fallback_attempted=false fallback_succeeded=false" in logs
    assert raw_message not in logs
    assert prompt not in logs
    assert token not in logs
    assert body.decode() not in logs


def test_429_diagnostics_sanitize_invalid_retry_after_and_ray_id(caplog, monkeypatch):
    caplog.set_level(logging.WARNING, logger=cloudflare_flux.__name__)
    body = b'{"errors":[{"code":4006,"message":"private provider text"}]}'
    _mock_response(
        monkeypatch,
        429,
        body,
        "application/json",
        headers={"retry-after": "private\nvalue", "cf-ray": "bad\nray"},
    )

    with pytest.raises(ImageGenerationRateLimitError):
        _provider().generate("Private user prompt")

    logs = " ".join(record.getMessage() for record in caplog.records)
    assert "retry_after=invalid" in logs
    assert "cloudflare_ray_id=invalid" in logs
    assert "private provider text" not in logs
    assert "Private user prompt" not in logs
    assert "bad" not in logs


def test_timeout_and_network_errors_are_mapped_without_retry(monkeypatch):
    client_context = MagicMock()
    client_context.__enter__.side_effect = httpx.ReadTimeout("private detail")
    monkeypatch.setattr(cloudflare_flux.httpx, "Client", Mock(return_value=client_context))
    with pytest.raises(ImageGenerationTimeoutError):
        _provider().generate("A scene")

    client_context = MagicMock()
    client = MagicMock()
    client.stream.side_effect = httpx.ConnectError("private detail")
    client_context.__enter__.return_value = client
    monkeypatch.setattr(cloudflare_flux.httpx, "Client", Mock(return_value=client_context))
    with pytest.raises(ImageGenerationError) as raised:
        _provider().generate("A scene")
    assert "private detail" not in str(raised.value)
    assert client.stream.call_count == 1


@pytest.mark.parametrize("body,content_type", [
    (b"not json", "application/json"),
    (b'{"success":true,"result":{"image":"%%%"}}', "application/json"),
    (b'{"success":false,"errors":["secret"]}', "application/json"),
    (b"bad image", "image/png"),
])
def test_malformed_image_response_is_rejected(monkeypatch, body, content_type):
    _mock_response(monkeypatch, 200, body, content_type)
    with pytest.raises(InvalidGeneratedImageError):
        _provider().generate("A scene")


def test_wrong_dimensions_and_malformed_compressed_data_are_rejected(monkeypatch):
    for png in (_png(512, 512), _png(compressed=b"not-zlib")):
        body = b'{"result":{"image":"' + base64.b64encode(png) + b'"}}'
        _mock_response(monkeypatch, 200, body, "application/json")
        with pytest.raises(InvalidGeneratedImageError):
            _provider().generate("A scene")
