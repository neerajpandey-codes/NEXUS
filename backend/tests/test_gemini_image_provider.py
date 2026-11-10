"""Mocked contract tests for the Gemini image provider adapter."""

import struct
import zlib
from types import SimpleNamespace
from unittest.mock import Mock

import httpx
import pytest
from google.genai import errors as genai_errors

from app.services.image_providers import gemini
from app.services.image_providers.base import (
    GeneratedImage,
    ImageGenerationAuthenticationError,
    ImageGenerationError,
    ImageGenerationRateLimitError,
    ImageGenerationTimeoutError,
    ImageProvider,
    InvalidGeneratedImageError,
    UnsupportedImageGenerationFeatureError,
)


def _png(width: int = 1024, height: int = 1024, idat_data: bytes | None = None) -> bytes:
    header = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)
    rows = (b"\x00" + b"\x00\x00\x00" * width) * height
    return (
        b"\x89PNG\r\n\x1a\n"
        + _chunk(b"IHDR", header)
        + _chunk(b"IDAT", zlib.compress(rows) if idat_data is None else idat_data)
        + _chunk(b"IEND", b"")
    )


def _chunk(name: bytes, data: bytes) -> bytes:
    return (
        struct.pack(">I", len(data))
        + name
        + data
        + struct.pack(">I", zlib.crc32(name + data) & 0xFFFFFFFF)
    )


def _custom_png(
    *,
    color_type: int = 2,
    bit_depth: int = 8,
    interlace: int = 0,
    raster: bytes | None = None,
    chunk_sequence: list[tuple[bytes, bytes]] | None = None,
) -> bytes:
    header = struct.pack(
        ">IIBBBBB", 1024, 1024, bit_depth, color_type, 0, 0, interlace
    )
    if raster is None:
        channels = {0: 1, 2: 3, 3: 1, 4: 2, 6: 4}[color_type]
        row_size = (1024 * channels * bit_depth + 7) // 8
        raster = (b"\x00" + bytes(row_size)) * 1024
    sequence = chunk_sequence or [
        (b"IDAT", zlib.compress(raster)),
        (b"IEND", b""),
    ]
    return (
        b"\x89PNG\r\n\x1a\n"
        + _chunk(b"IHDR", header)
        + b"".join(_chunk(name, data) for name, data in sequence)
    )


def _assert_png_fully_valid(png: bytes) -> tuple[int, int]:
    dimensions = gemini.read_png_dimensions(png)
    gemini._decode_png_raster(png)
    return dimensions


def _valid_png_for_color_type(color_type: int, bit_depth: int) -> bytes:
    channels = {0: 1, 2: 3, 3: 1, 4: 2, 6: 4}[color_type]
    row_size = (1024 * channels * bit_depth + 7) // 8
    raster = (b"\x00" + bytes(row_size)) * 1024
    chunks: list[tuple[bytes, bytes]] = []
    if color_type == 3:
        palette_size = min(1 << bit_depth, 256)
        chunks.append((b"PLTE", bytes(palette_size * 3)))
    chunks.extend(((b"IDAT", zlib.compress(raster)), (b"IEND", b"")))
    return _custom_png(
        color_type=color_type,
        bit_depth=bit_depth,
        raster=raster,
        chunk_sequence=chunks,
    )


def _response(data: bytes | None = None, mime_type: str = "image/png"):
    parts = [] if data is None else [
        SimpleNamespace(
            thought=False,
            inline_data=SimpleNamespace(data=data, mime_type=mime_type),
        )
    ]
    return SimpleNamespace(
        candidates=[SimpleNamespace(content=SimpleNamespace(parts=parts))]
    )


def _install_sdk_mock(monkeypatch: pytest.MonkeyPatch, response=None, error=None):
    sdk_client = Mock()
    sdk_client.__enter__ = Mock(return_value=sdk_client)
    sdk_client.__exit__ = Mock(return_value=False)
    if error is not None:
        sdk_client.models.generate_content.side_effect = error
    else:
        sdk_client.models.generate_content.return_value = response
    http_client = httpx.Client(
        transport=httpx.MockTransport(lambda request: httpx.Response(200))
    )
    monkeypatch.setattr(gemini, "_create_http_client", Mock(return_value=http_client))
    sdk_factory = Mock(return_value=sdk_client)
    monkeypatch.setattr(gemini.genai, "Client", sdk_factory)
    return sdk_client, sdk_factory, http_client


def test_provider_identity_and_image_request_configuration(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    png = _png()
    sdk_client, sdk_factory, _ = _install_sdk_mock(monkeypatch, _response(png))
    provider = gemini.GeminiImageProvider("test-key")

    assert isinstance(provider, ImageProvider)
    assert provider.provider_id == "google_gemini"
    assert provider.model_id == "gemini-3.1-flash-image"
    result = provider.generate("A glass city", timeout_seconds=37)

    assert isinstance(result, GeneratedImage)
    assert result.png_bytes == png
    assert (result.width, result.height) == (1024, 1024)
    sdk_factory.assert_called_once()
    options = sdk_factory.call_args.kwargs["http_options"]
    assert options.timeout == 37_000
    assert options.retry_options.attempts == 1
    sdk_client.models.generate_content.assert_called_once()
    request = sdk_client.models.generate_content.call_args.kwargs
    assert request["model"] == "gemini-3.1-flash-image"
    assert request["contents"] == "A glass city"
    config = request["config"]
    assert config.response_modalities == ["IMAGE"]
    assert config.image_config.aspect_ratio == "1:1"
    assert config.image_config.image_size == "1K"
    assert config.image_config.output_mime_type is None
    assert "output_mime_type" not in config.image_config.model_dump(exclude_none=True)


def test_model_id_can_be_configured_without_changing_provider_identity(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _install_sdk_mock(monkeypatch, _response(_png()))
    provider = gemini.GeminiImageProvider("test-key", model_id="configured-image-model")

    provider.generate("A city")

    assert provider.provider_id == "google_gemini"
    assert provider.model_id == "configured-image-model"


@pytest.mark.parametrize(
    ("response", "expected_type"),
    [
        (SimpleNamespace(candidates=[]), InvalidGeneratedImageError),
        (_response(None), InvalidGeneratedImageError),
        (_response(b"not an image"), InvalidGeneratedImageError),
        (_response(_png(), "image/jpeg"), InvalidGeneratedImageError),
        (_response(_png(512, 512)), InvalidGeneratedImageError),
    ],
)
def test_invalid_missing_mime_and_wrong_size_outputs_are_rejected(
    monkeypatch: pytest.MonkeyPatch,
    response,
    expected_type,
) -> None:
    _install_sdk_mock(monkeypatch, response)

    with pytest.raises(expected_type):
        gemini.GeminiImageProvider("test-key").generate("A city")


def test_thought_image_is_not_used_as_the_final_generated_image(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    response = _response(_png())
    thought_part = SimpleNamespace(
        thought=True,
        inline_data=SimpleNamespace(data=b"thought image", mime_type="image/png"),
    )
    response.candidates[0].content.parts.insert(0, thought_part)
    _install_sdk_mock(monkeypatch, response)

    result = gemini.GeminiImageProvider("test-key").generate("A city")

    assert result.png_bytes == _png()


def test_structurally_valid_png_with_invalid_compressed_idat_is_rejected(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    malformed_png = _png(idat_data=b"not a zlib-compressed raster")
    _install_sdk_mock(monkeypatch, _response(malformed_png))

    with pytest.raises(InvalidGeneratedImageError):
        gemini.GeminiImageProvider("test-key").generate("A city")


@pytest.mark.parametrize("filter_type", [1, 2, 3, 4])
def test_png_scanline_filters_one_through_four_are_reversed(filter_type: int) -> None:
    # Fixed vectors were calculated directly from the PNG filter definitions.
    # Row 1 uses filter 0; row 2 exercises the selected filter with row context.
    previous = gemini._unfilter_scanline(
        bytes([0, 10, 80, 30, 100, 40]), None, 1
    )
    expected_first_row = bytes([10, 80, 30, 100, 40])
    assert previous == expected_first_row

    vectors = {
        1: bytes([1, 100, 216, 140, 106, 200]),
        2: bytes([2, 90, 236, 170, 206, 210]),
        3: bytes([3, 95, 226, 155, 156, 205]),
        4: bytes([4, 90, 216, 170, 106, 210]),
    }
    expected_second_row = bytes([100, 60, 200, 50, 250])

    assert gemini._unfilter_scanline(vectors[filter_type], previous, 1) == expected_second_row


@pytest.mark.parametrize(
    ("left", "above", "upper_left", "expected"),
    [
        (10, 20, 30, 10),  # tie: left wins
        (10, 20, 15, 15),  # upper-left is the exact predictor
        (20, 10, 15, 15),
        (50, 10, 20, 50),
        (0, 40, 10, 40),
    ],
)
def test_paeth_predictor_matches_independent_fixed_vectors(
    left: int, above: int, upper_left: int, expected: int
) -> None:
    assert gemini._paeth_predictor(left, above, upper_left) == expected


def test_adam7_nonzero_rgb_raster_reconstructs_rows_across_all_passes(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    passes = (
        (0, 0, 8, 8), (4, 0, 8, 8), (0, 4, 4, 8),
        (2, 0, 4, 4), (0, 2, 2, 4), (1, 0, 2, 2), (0, 1, 1, 2),
    )
    raster = bytearray()
    expected_pass_rows: list[bytes] = []
    for x_start, y_start, x_step, y_step in passes:
        xs = range(x_start, 1024, x_step)
        ys = range(y_start, 1024, y_step)
        if not len(xs) or not len(ys):
            continue
        for y in ys:
            row = bytes(
                channel
                for x in xs
                for channel in (x % 256, y % 256, (x * 3 + y * 5) % 256)
            )
            expected_pass_rows.append(row)
            raster.extend(b"\x00" + row)

    png = _custom_png(interlace=1, raster=bytes(raster))
    decoded_rows: list[bytes] = []
    original_unfilter = gemini._unfilter_scanline

    def capture_unfiltered(encoded, previous, bytes_per_pixel):
        row = original_unfilter(encoded, previous, bytes_per_pixel)
        decoded_rows.append(bytes(row))
        return row

    monkeypatch.setattr(gemini, "_unfilter_scanline", capture_unfiltered)

    assert gemini.read_png_dimensions(png) == (1024, 1024)
    gemini._decode_png_raster(png)
    assert decoded_rows == expected_pass_rows


@pytest.mark.parametrize(
    ("color_type", "bit_depth"),
    [
        (0, 1), (0, 2), (0, 4), (0, 8), (0, 16),
        (2, 8), (2, 16),
        (3, 1), (3, 2), (3, 4), (3, 8),
        (4, 8), (4, 16),
        (6, 8), (6, 16),
    ],
)
def test_supported_png_color_type_and_depth_combinations_decode(
    color_type: int, bit_depth: int
) -> None:
    assert _assert_png_fully_valid(
        _valid_png_for_color_type(color_type, bit_depth)
    ) == (1024, 1024)


@pytest.mark.parametrize(
    ("color_type", "bit_depth"),
    [(0, 3), (2, 4), (3, 16), (4, 4), (6, 1), (7, 8)],
)
def test_invalid_png_color_type_and_depth_combinations_are_rejected(
    color_type: int, bit_depth: int
) -> None:
    header = struct.pack(">IIBBBBB", 1024, 1024, bit_depth, color_type, 0, 0, 0)
    png = (
        b"\x89PNG\r\n\x1a\n"
        + _chunk(b"IHDR", header)
        + _chunk(b"IDAT", zlib.compress(b"\x00"))
        + _chunk(b"IEND", b"")
    )

    with pytest.raises(InvalidGeneratedImageError):
        _assert_png_fully_valid(png)


def test_png_with_corrupted_chunk_crc_is_rejected() -> None:
    png = bytearray(_png())
    idat_type = png.index(b"IDAT")
    idat_length = struct.unpack(">I", png[idat_type - 4 : idat_type])[0]
    crc_offset = idat_type + 4 + idat_length
    png[crc_offset] ^= 0x01

    with pytest.raises(InvalidGeneratedImageError):
        _assert_png_fully_valid(bytes(png))


def test_png_with_truncated_chunk_header_is_rejected() -> None:
    valid = _png()
    without_iend = valid[:-12]

    with pytest.raises(InvalidGeneratedImageError):
        _assert_png_fully_valid(without_iend + b"\x00\x00\x00\x00ID")


@pytest.mark.parametrize("declared_length", [12, 0xFFFFFFFF])
def test_png_with_truncated_chunk_data_or_invalid_boundary_is_rejected(
    declared_length: int,
) -> None:
    ihdr = _chunk(b"IHDR", struct.pack(">IIBBBBB", 1024, 1024, 8, 2, 0, 0, 0))
    # Declared payload is longer than the bytes available before the PNG ends.
    malformed_idat = struct.pack(">I", declared_length) + b"IDAT" + b"\x78\x9c\x00"
    png = b"\x89PNG\r\n\x1a\n" + ihdr + malformed_idat

    with pytest.raises(InvalidGeneratedImageError):
        _assert_png_fully_valid(png)


@pytest.mark.parametrize(
    "iend_chunk",
    [None, (b"IEND", b"not empty")],
    ids=["missing", "nonempty"],
)
def test_missing_or_malformed_iend_is_rejected(iend_chunk) -> None:
    chunks = [(b"IDAT", zlib.compress((b"\x00" + bytes(1024 * 3)) * 1024))]
    if iend_chunk is not None:
        chunks.append(iend_chunk)
    png = _custom_png(chunk_sequence=chunks)

    with pytest.raises(InvalidGeneratedImageError):
        _assert_png_fully_valid(png)


def test_truncated_decompressed_raster_is_rejected() -> None:
    png = _custom_png(raster=b"\x00" + bytes(1024 * 3 - 1))

    with pytest.raises(InvalidGeneratedImageError):
        _assert_png_fully_valid(png)


def test_excess_decompressed_raster_is_rejected() -> None:
    expected_size = 1024 * (1 + 1024 * 3)
    png = _custom_png(raster=bytes(expected_size + 1))

    with pytest.raises(InvalidGeneratedImageError):
        _assert_png_fully_valid(png)


def test_invalid_png_filter_byte_is_rejected() -> None:
    expected_size = 1024 * (1 + 1024 * 3)
    raster = b"\x05" + bytes(expected_size - 1)
    png = _custom_png(raster=raster)

    with pytest.raises(InvalidGeneratedImageError):
        _assert_png_fully_valid(png)


@pytest.mark.parametrize(
    "sequence_factory",
    [
        lambda compressed: [
            (b"IDAT", compressed[: len(compressed) // 2]),
            (b"tEXt", b"note\x00valid ancillary"),
            (b"IDAT", compressed[len(compressed) // 2 :]),
            (b"IEND", b""),
        ],
    ],
)
def test_nonconsecutive_idat_chunks_are_rejected(sequence_factory) -> None:
    compressed = zlib.compress((b"\x00" + bytes(1024 * 3)) * 1024)
    png = _custom_png(chunk_sequence=sequence_factory(compressed))

    with pytest.raises(InvalidGeneratedImageError):
        gemini._decode_png_raster(png)


@pytest.mark.parametrize("plte_position", ["missing", "after_idat"])
def test_indexed_png_requires_plte_before_idat(plte_position: str) -> None:
    compressed = zlib.compress((b"\x00" + bytes(128)) * 1024)
    sequence = [(b"IDAT", compressed), (b"IEND", b"")]
    if plte_position == "after_idat":
        sequence.insert(1, (b"PLTE", b"\x00\x00\x00"))
    png = _custom_png(color_type=3, bit_depth=1, chunk_sequence=sequence)

    with pytest.raises(InvalidGeneratedImageError):
        gemini._decode_png_raster(png)


def test_indexed_png_rejects_palette_indexes_out_of_bounds() -> None:
    palette = b"\x00\x00\x00"
    compressed = zlib.compress((b"\x00" + bytes([1]) * 1024) * 1024)
    png = _custom_png(
        color_type=3,
        bit_depth=8,
        chunk_sequence=[
            (b"PLTE", palette),
            (b"IDAT", compressed),
            (b"IEND", b""),
        ],
    )

    with pytest.raises(InvalidGeneratedImageError):
        gemini._decode_png_raster(png)


def test_unknown_critical_png_chunk_is_rejected() -> None:
    png = _custom_png(
        chunk_sequence=[
            (b"ABCD", b"unknown critical data"),
            (b"IDAT", zlib.compress((b"\x00" + bytes(1024 * 3)) * 1024)),
            (b"IEND", b""),
        ]
    )

    with pytest.raises(InvalidGeneratedImageError):
        gemini._decode_png_raster(png)


def test_existing_valid_noninterlaced_png_behavior_is_preserved() -> None:
    png = _png()

    assert gemini.read_png_dimensions(png) == (1024, 1024)
    gemini._decode_png_raster(png)


def test_nonempty_negative_prompt_is_rejected_without_calling_provider(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _, sdk_factory, _ = _install_sdk_mock(monkeypatch, _response(_png()))

    with pytest.raises(UnsupportedImageGenerationFeatureError):
        gemini.GeminiImageProvider("test-key").generate(
            "A city", negative_prompt="no text"
        )
    sdk_factory.assert_not_called()


def test_missing_api_key_fails_safely_without_provider_call(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _, sdk_factory, _ = _install_sdk_mock(monkeypatch, _response(_png()))
    provider = gemini.GeminiImageProvider(None)

    with pytest.raises(ImageGenerationAuthenticationError) as raised:
        provider.generate("A city")

    assert "key" not in str(raised.value).lower()
    sdk_factory.assert_not_called()


def test_timeout_is_mapped_without_provider_details(monkeypatch: pytest.MonkeyPatch) -> None:
    _install_sdk_mock(monkeypatch, error=httpx.ReadTimeout("private connection detail"))

    with pytest.raises(ImageGenerationTimeoutError) as raised:
        gemini.GeminiImageProvider("test-key").generate("A city")

    assert "private connection detail" not in str(raised.value)


@pytest.mark.parametrize(
    ("status_code", "payload", "error_type", "expected_type"),
    [
        (400, {"error": {"code": 400, "status": "INVALID_ARGUMENT", "details": [
            {"@type": "type.googleapis.com/google.rpc.ErrorInfo", "reason": "API_KEY_INVALID"}
        ]}}, genai_errors.ClientError, ImageGenerationAuthenticationError),
        (400, {"error": {"code": 400, "status": "INVALID_ARGUMENT", "details": [
            {"@type": "type.googleapis.com/google.rpc.ErrorInfo", "reason": "INVALID_ARGUMENT"}
        ]}}, genai_errors.ClientError, ImageGenerationError),
        (401, {"error": {"code": 401, "status": "UNAUTHENTICATED"}},
         genai_errors.ClientError, ImageGenerationAuthenticationError),
        (403, {"error": {"code": 403, "status": "PERMISSION_DENIED", "details": [
            {"@type": "type.googleapis.com/google.rpc.ErrorInfo", "reason": "PERMISSION_DENIED"}
        ]}}, genai_errors.ClientError, ImageGenerationError),
        (403, {"error": {"code": 403, "status": "PERMISSION_DENIED", "details": [
            {"@type": "type.googleapis.com/google.rpc.ErrorInfo", "reason": "API_KEY_INVALID"}
        ]}}, genai_errors.ClientError, ImageGenerationAuthenticationError),
        (408, {"error": {"code": 408, "status": "REQUEST_TIMEOUT"}},
         genai_errors.ClientError, ImageGenerationTimeoutError),
        (429, {"error": {"code": 429, "status": "RESOURCE_EXHAUSTED"}},
         genai_errors.ClientError, ImageGenerationRateLimitError),
        (503, {"error": {"code": 503, "status": "UNAVAILABLE"}},
         genai_errors.ServerError, ImageGenerationError),
        (504, {"error": {"code": 504, "status": "DEADLINE_EXCEEDED"}},
         genai_errors.ServerError, ImageGenerationTimeoutError),
    ],
)
def test_provider_http_errors_are_safely_mapped(
    monkeypatch: pytest.MonkeyPatch,
    status_code: int,
    payload: dict,
    error_type,
    expected_type,
) -> None:
    response_headers = {"Retry-After": "19"} if status_code == 429 else None
    response = httpx.Response(status_code, json=payload, headers=response_headers)
    error = error_type(status_code, payload, response=response)
    _install_sdk_mock(monkeypatch, error=error)

    with pytest.raises(expected_type) as raised:
        gemini.GeminiImageProvider("test-key").generate("A city")

    assert "API_KEY_INVALID" not in str(raised.value)
    assert "RESOURCE_EXHAUSTED" not in str(raised.value)
    if status_code == 429:
        assert raised.value.retry_after_seconds == 19
