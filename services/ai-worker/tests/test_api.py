"""Phase 2 API, security, contract parity, ingress, and bounded-queue tests."""

from __future__ import annotations

import asyncio
import io
import json
import threading
import time
from pathlib import Path
from typing import Any

import httpx
import pytest
from PIL import Image, ImageDraw
from pydantic import ValidationError

REPO_ROOT = Path(__file__).resolve().parents[3]
CONTRACTS_DIR = REPO_ROOT / "contracts" / "v1"
VALID_FIXTURES_DIR = CONTRACTS_DIR / "fixtures" / "valid"
INVALID_FIXTURES_DIR = CONTRACTS_DIR / "fixtures" / "invalid"


def _make_png_bytes(width: int = 120, height: int = 100, *, text: str | None = None) -> bytes:
    img = Image.new("RGB", (width, height), (255, 255, 255))
    if text:
        draw = ImageDraw.Draw(img)
        draw.text((10, 10), text, fill=(10, 10, 10))
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return buf.getvalue()


def _make_jpeg_bytes(
    width: int = 120,
    height: int = 100,
    *,
    orientation: int | None = None,
) -> bytes:
    img = Image.new("RGB", (width, height), (245, 245, 245))
    buf = io.BytesIO()
    if orientation is not None:
        exif = Image.Exif()
        exif[0x0112] = orientation
        img.save(buf, format="JPEG", exif=exif)
    else:
        img.save(buf, format="JPEG")
    return buf.getvalue()


def _make_webp_bytes(width: int = 120, height: int = 100) -> bytes:
    img = Image.new("RGB", (width, height), (240, 240, 240))
    buf = io.BytesIO()
    img.save(buf, format="WEBP")
    return buf.getvalue()


class _StubPipeline:
    """Deterministic in-memory pipeline stub for API transport and queue tests."""

    def __init__(
        self,
        *,
        delay_s: float = 0.0,
        gate: threading.Event | None = None,
        fail: bool = False,
    ) -> None:
        self.delay_s = delay_s
        self.gate = gate
        self.fail = fail
        self.calls: list[dict[str, Any]] = []
        self.started_event = threading.Event()

    def process_image(
        self,
        image: Image.Image,
        options: Any,
        cancel_event: threading.Event | None = None,
    ) -> dict[str, Any]:
        self.started_event.set()
        if self.gate is not None:
            while not self.gate.wait(timeout=0.02):
                if cancel_event is not None and cancel_event.is_set():
                    raise RuntimeError("cancelled")
        if self.delay_s > 0:
            time.sleep(self.delay_s)
        if self.fail:
            raise RuntimeError("secret-internal-failure-token-xyz123 sourceText=PRIVATE")
        self.calls.append({"size": image.size, "options": options})
        lang = options.sourceLang if options.sourceLang != "auto" else "unknown"
        return {
            "detectedLanguage": lang,
            "bubbles": [],
            "patches": [],
        }


def test_pydantic_strict_parity_with_all_v1_schemas_and_fixtures() -> None:
    """All 9 JSON Schemas and valid/invalid v1 fixtures must match Pydantic validation."""
    from app.schemas import (
        EditRecord,
        OcrBubble,
        OcrOptions,
        OcrPage,
        OcrRecord,
        TranslatePageRequest,
        TranslatePageResponse,
        TranslationRecord,
        WorkerErrorResponse,
        WorkerHealthResponse,
        parse_contract_by_kind,
    )

    schema_files = sorted(p.name for p in CONTRACTS_DIR.glob("*.schema.json"))
    expected_schemas = {
        "edit-record.schema.json",
        "ocr-options.schema.json",
        "ocr-page.schema.json",
        "ocr-record.schema.json",
        "translate-page-request.schema.json",
        "translate-page-response.schema.json",
        "translation-record.schema.json",
        "worker-error.schema.json",
        "worker-health.schema.json",
    }
    assert set(schema_files) == expected_schemas

    kind_models = {
        "edit-record": EditRecord,
        "ocr-options": OcrOptions,
        "ocr-page": OcrPage,
        "ocr-record": OcrRecord,
        "translate-page-request": TranslatePageRequest,
        "translate-page-response": TranslatePageResponse,
        "translation-record": TranslationRecord,
        "worker-error": WorkerErrorResponse,
        "worker-health": WorkerHealthResponse,
    }
    assert len(kind_models) == 9

    valid_files = sorted(VALID_FIXTURES_DIR.glob("*.json"))
    assert len(valid_files) >= 11
    for path in valid_files:
        kind = path.name.split(".", 1)[0]
        raw = json.loads(path.read_text(encoding="utf-8"))
        parsed = parse_contract_by_kind(kind, raw)
        assert parsed is not None, f"Failed to parse valid fixture {path.name}"

    invalid_files = sorted(INVALID_FIXTURES_DIR.glob("*.json"))
    assert len(invalid_files) >= 12
    for path in invalid_files:
        kind = path.name.split(".", 1)[0]
        raw = json.loads(path.read_text(encoding="utf-8"))
        with pytest.raises((ValidationError, ValueError)):
            parse_contract_by_kind(kind, raw)

    # Wire serialization keeps confidence=None while omitting absent optional fields
    bubble = OcrBubble(
        id="b1",
        textBox={"x": 0.1, "y": 0.1, "width": 0.2, "height": 0.2},
        kind="sfx",
        vertical=False,
        sourceText="ドゴォッ",
        confidence=None,
    )
    dumped = bubble.model_dump(mode="json")
    assert "confidence" in dumped and dumped["confidence"] is None
    assert "innerBox" not in dumped
    assert "fillHex" not in dumped
    assert "groupId" not in dumped
    assert "panelId" not in dumped

    # Explicit null on optional non-nullable fields and bool-as-int version traps must fail
    with pytest.raises((ValidationError, ValueError)):
        OcrBubble.model_validate(
            {
                "id": "b1",
                "textBox": {"x": 0.1, "y": 0.1, "width": 0.2, "height": 0.2},
                "innerBox": None,
                "kind": "speech",
                "vertical": True,
                "sourceText": "hi",
                "confidence": None,
            }
        )
    with pytest.raises((ValidationError, ValueError)):
        WorkerErrorResponse.model_validate(
            {"version": True, "code": "queue_full", "retryable": True}
        )


@pytest.mark.anyio
async def test_health_and_valid_ocr_formats_and_exif_upright(tmp_path: Path) -> None:
    """GET /health and POST /api/v1/ocr work for PNG, EXIF JPEG, WebP, and cleaning=inpaint."""
    from app.main import create_app
    from app.schemas import OcrPage, WorkerHealthResponse
    from app.settings import WorkerSettings

    stub = _StubPipeline()
    settings = WorkerSettings(weights_dir=tmp_path / "weights")
    app = create_app(settings=settings, pipeline=stub)

    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://127.0.0.1:8000") as client:
        h_resp = await client.get("/health")
        assert h_resp.status_code == 200
        health = WorkerHealthResponse.model_validate(h_resp.json())
        assert health.version == 1
        assert health.inpainting is False
        assert health.limits.maxBytes == 16 * 1024 * 1024
        assert health.limits.maxPixels == 32_000_000
        assert health.limits.maxConcurrent == 2
        assert health.limits.maxQueue == 4

        # PNG
        r_png = await client.post(
            "/api/v1/ocr?sourceLang=auto&readingDirection=rtl&cleaning=solid",
            content=_make_png_bytes(140, 200),
            headers={"Content-Type": "image/png"},
        )
        assert r_png.status_code == 200
        p_png = OcrPage.model_validate(r_png.json())
        assert (p_png.width, p_png.height) == (140, 200)

        # EXIF orientation=6 (90 deg CW): stored 120x200 -> upright 200x120
        r_jpg = await client.post(
            "/api/v1/ocr?sourceLang=ja&readingDirection=rtl&cleaning=inpaint",
            content=_make_jpeg_bytes(120, 200, orientation=6),
            headers={"Content-Type": "image/jpeg"},
        )
        assert r_jpg.status_code == 200
        p_jpg = OcrPage.model_validate(r_jpg.json())
        assert (p_jpg.width, p_jpg.height) == (200, 120)
        assert p_jpg.detectedLanguage == "ja"

        # WebP
        r_webp = await client.post(
            "/api/v1/ocr?sourceLang=ko&readingDirection=vertical-strip&cleaning=none",
            content=_make_webp_bytes(160, 90),
            headers={"Content-Type": "image/webp"},
        )
        assert r_webp.status_code == 200
        p_webp = OcrPage.model_validate(r_webp.json())
        assert (p_webp.width, p_webp.height) == (160, 90)


@pytest.mark.anyio
async def test_chunked_oversized_mislabeled_corrupt_and_pixel_bomb_rejection(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Reject oversized chunks, mislabeled media, corrupt data, and pixel bombs."""
    from app.main import create_app
    from app.schemas import WorkerErrorResponse
    from app.settings import WorkerSettings

    stub = _StubPipeline()
    settings = WorkerSettings(
        weights_dir=tmp_path / "weights",
        max_bytes=1024,
        max_pixels=10_000,
    )
    app = create_app(settings=settings, pipeline=stub)

    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://127.0.0.1:8000") as client:
        # 1. Chunked oversized stream (NO Content-Length header)
        async def oversized_chunks():
            for _ in range(5):
                yield b"A" * 300

        r_big = await client.post(
            "/api/v1/ocr?sourceLang=auto&readingDirection=rtl&cleaning=solid",
            content=oversized_chunks(),
            headers={"Content-Type": "image/png"},
        )
        assert r_big.status_code == 413
        err_big = WorkerErrorResponse.model_validate(r_big.json())
        assert err_big.code == "payload_too_large"
        assert err_big.retryable is False

        # 2. Mislabeled Content-Type vs magic bytes (JPEG body labeled image/png)
        r_mis = await client.post(
            "/api/v1/ocr?sourceLang=auto&readingDirection=rtl&cleaning=solid",
            content=_make_jpeg_bytes(40, 40),
            headers={"Content-Type": "image/png"},
        )
        assert r_mis.status_code == 415
        err_mis = WorkerErrorResponse.model_validate(r_mis.json())
        assert err_mis.code == "unsupported_media_type"

        # 3. Multipart form-data / unsupported format rejected
        r_multi = await client.post(
            "/api/v1/ocr?sourceLang=auto&readingDirection=rtl&cleaning=solid",
            content=b"--boundary\r\n",
            headers={"Content-Type": "multipart/form-data; boundary=boundary"},
        )
        assert r_multi.status_code == 415
        assert WorkerErrorResponse.model_validate(r_multi.json()).code == "unsupported_media_type"

        # 4. Corrupt PNG body
        r_corrupt = await client.post(
            "/api/v1/ocr?sourceLang=auto&readingDirection=rtl&cleaning=solid",
            content=b"\x89PNG\r\n\x1a\ncorrupt-payload-truncated",
            headers={"Content-Type": "image/png"},
        )
        assert r_corrupt.status_code == 422
        assert WorkerErrorResponse.model_validate(r_corrupt.json()).code == "undecodable_image"

        # 5. Compressed pixel bomb (200x200 = 40,000 px > max_pixels=10,000, small byte size)
        # Verify Image.load() is NOT called when dimensions exceed max_pixels
        bomb_png = _make_png_bytes(200, 200)
        assert len(bomb_png) <= 1024
        load_called = False
        orig_load = Image.Image.load

        def guarded_load(self: Image.Image) -> Any:
            nonlocal load_called
            load_called = True
            return orig_load(self)

        monkeypatch.setattr(Image.Image, "load", guarded_load)
        r_bomb = await client.post(
            "/api/v1/ocr?sourceLang=auto&readingDirection=rtl&cleaning=solid",
            content=bomb_png,
            headers={"Content-Type": "image/png"},
        )
        monkeypatch.undo()
        assert r_bomb.status_code == 413
        assert WorkerErrorResponse.model_validate(r_bomb.json()).code == "payload_too_large"
        assert load_called is False, "Pixel bomb triggered full pixel decode!"


@pytest.mark.anyio
async def test_origin_allowlist_remote_auth_forbidden_params_and_sanitized_errors(
    tmp_path: Path,
) -> None:
    """Enforce exact Origin checks, pairing auth, query param validation, and sanitized errors."""
    from app.main import create_app
    from app.schemas import WorkerErrorResponse
    from app.settings import WorkerSettings

    # Non-loopback host without auth_token must fail configuration validation
    with pytest.raises(ValueError):
        WorkerSettings(host="0.0.0.0", weights_dir=tmp_path / "weights")

    # Loopback app with exact origin allowlist and auth check
    stub = _StubPipeline()
    loopback_app = create_app(
        settings=WorkerSettings(
            host="127.0.0.1",
            weights_dir=tmp_path / "weights",
            allowed_origins=["http://localhost:3000"],
        ),
        pipeline=stub,
    )
    png = _make_png_bytes(64, 64)

    transport = httpx.ASGITransport(app=loopback_app)
    async with httpx.AsyncClient(transport=transport, base_url="http://127.0.0.1:8000") as client:
        # Disallowed browser/non-browser origins -> 403 forbidden without ACAO header
        for bad_origin in ("https://evil.example", "http://localhost:9999", "null"):
            r_bad = await client.post(
                "/api/v1/ocr?sourceLang=auto&readingDirection=rtl&cleaning=solid",
                content=png,
                headers={"Content-Type": "image/png", "Origin": bad_origin},
            )
            assert r_bad.status_code == 403
            assert "access-control-allow-origin" not in {k.lower() for k in r_bad.headers}
            assert WorkerErrorResponse.model_validate(r_bad.json()).code == "forbidden"

        # Allowed exact origin -> 200 + ACAO header
        r_ok_origin = await client.post(
            "/api/v1/ocr?sourceLang=auto&readingDirection=rtl&cleaning=solid",
            content=png,
            headers={"Content-Type": "image/png", "Origin": "http://localhost:3000"},
        )
        assert r_ok_origin.status_code == 200
        assert r_ok_origin.headers.get("access-control-allow-origin") == "http://localhost:3000"

        # Valid browser extension origins on loopback -> 200 + exact echoed ACAO header
        for ext_origin in (
            "chrome-extension://abcdefghijklmnopabcdefghijklmnop",
            "moz-extension://12345678-1234-4123-8123-123456789abc",
        ):
            r_ext = await client.post(
                "/api/v1/ocr?sourceLang=auto&readingDirection=rtl&cleaning=solid",
                content=png,
                headers={"Content-Type": "image/png", "Origin": ext_origin},
            )
            assert r_ext.status_code == 200
            assert r_ext.headers.get("access-control-allow-origin") == ext_origin

        # Malformed extension origin -> 403 forbidden
        r_bad_ext = await client.post(
            "/api/v1/ocr?sourceLang=auto&readingDirection=rtl&cleaning=solid",
            content=png,
            headers={"Content-Type": "image/png", "Origin": "chrome-extension://evil-origin"},
        )
        assert r_bad_ext.status_code == 403

        # Extra / forbidden provider query params -> 400 invalid_options
        for query in (
            "sourceLang=auto&readingDirection=rtl&cleaning=solid&apiKey=sk-secret",
            "sourceLang=auto&readingDirection=rtl&cleaning=solid&provider=openai",
            "sourceLang=auto&readingDirection=rtl&cleaning=solid&extra=1",
            "sourceLang=fr&readingDirection=rtl&cleaning=solid",
            "sourceLang=auto&readingDirection=rtl",
        ):
            r_opt = await client.post(
                f"/api/v1/ocr?{query}",
                content=png,
                headers={"Content-Type": "image/png"},
            )
            assert r_opt.status_code == 400
            assert WorkerErrorResponse.model_validate(r_opt.json()).code == "invalid_options"

    # Remote client IP against unauthenticated loopback worker -> 403 forbidden
    remote_transport = httpx.ASGITransport(app=loopback_app, client=("203.0.113.10", 54321))
    async with httpx.AsyncClient(
        transport=remote_transport, base_url="http://127.0.0.1:8000"
    ) as rclient:
        r_unpaired_remote = await rclient.post(
            "/api/v1/ocr?sourceLang=auto&readingDirection=rtl&cleaning=solid",
            content=png,
            headers={"Content-Type": "image/png"},
        )
        assert r_unpaired_remote.status_code == 403
        assert WorkerErrorResponse.model_validate(r_unpaired_remote.json()).code == "forbidden"

    # Paired remote worker requires exact Bearer token
    paired_app = create_app(
        settings=WorkerSettings(
            host="0.0.0.0",
            auth_token="pair-secret-token-xyz",
            weights_dir=tmp_path / "weights",
        ),
        pipeline=stub,
    )
    paired_transport = httpx.ASGITransport(app=paired_app, client=("203.0.113.10", 54321))
    async with httpx.AsyncClient(
        transport=paired_transport, base_url="http://192.168.1.50:8000"
    ) as pclient:
        r_no_auth = await pclient.post(
            "/api/v1/ocr?sourceLang=auto&readingDirection=rtl&cleaning=solid",
            content=png,
            headers={"Content-Type": "image/png"},
        )
        assert r_no_auth.status_code == 401
        assert WorkerErrorResponse.model_validate(r_no_auth.json()).code == "unauthorized"

        r_bad_auth = await pclient.post(
            "/api/v1/ocr?sourceLang=auto&readingDirection=rtl&cleaning=solid",
            content=png,
            headers={"Content-Type": "image/png", "Authorization": "Bearer wrong-token"},
        )
        assert r_bad_auth.status_code == 401
        assert WorkerErrorResponse.model_validate(r_bad_auth.json()).code == "unauthorized"

        r_good_auth = await pclient.post(
            "/api/v1/ocr?sourceLang=auto&readingDirection=rtl&cleaning=solid",
            content=png,
            headers={"Content-Type": "image/png", "Authorization": "Bearer pair-secret-token-xyz"},
        )
        assert r_good_auth.status_code == 200

    # Internal failure returns sanitized WorkerErrorResponse without leaking exception details
    failing_app = create_app(
        settings=WorkerSettings(weights_dir=tmp_path / "weights"),
        pipeline=_StubPipeline(fail=True),
    )
    fail_transport = httpx.ASGITransport(app=failing_app)
    async with httpx.AsyncClient(
        transport=fail_transport, base_url="http://127.0.0.1:8000"
    ) as fclient:
        r_err = await fclient.post(
            "/api/v1/ocr?sourceLang=auto&readingDirection=rtl&cleaning=solid",
            content=png,
            headers={"Content-Type": "image/png"},
        )
        assert r_err.status_code == 500
        body_text = r_err.text
        assert "secret-internal-failure" not in body_text
        assert "PRIVATE" not in body_text
        assert "Traceback" not in body_text
        err_obj = WorkerErrorResponse.model_validate(r_err.json())
        assert err_obj.code == "internal_error"
        assert err_obj.retryable is False


@pytest.mark.anyio
async def test_bounded_queue_returns_429_and_missing_weights_returns_503(tmp_path: Path) -> None:
    """1 active + 2 queued jobs return 429 on 4th; missing weights return 503 offline."""
    from app.main import create_app
    from app.schemas import WorkerErrorResponse
    from app.settings import WorkerSettings

    gate = threading.Event()
    stub = _StubPipeline(gate=gate)
    settings = WorkerSettings(
        weights_dir=tmp_path / "weights",
        max_concurrent=1,
        max_queue=2,
    )
    app = create_app(settings=settings, pipeline=stub)
    png = _make_png_bytes(80, 80)

    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://127.0.0.1:8000") as client:
        url = "/api/v1/ocr?sourceLang=auto&readingDirection=rtl&cleaning=solid"
        headers = {"Content-Type": "image/png"}

        # Start 1 active + 2 queued requests
        t1 = asyncio.create_task(client.post(url, content=png, headers=headers))
        await asyncio.to_thread(stub.started_event.wait, 2.0)
        t2 = asyncio.create_task(client.post(url, content=png, headers=headers))
        t3 = asyncio.create_task(client.post(url, content=png, headers=headers))
        await asyncio.sleep(0.05)

        # 4th concurrent request must fail promptly with 429 queue_full
        r4 = await client.post(url, content=png, headers=headers)
        assert r4.status_code == 429
        err4 = WorkerErrorResponse.model_validate(r4.json())
        assert err4.code == "queue_full"
        assert err4.retryable is True

        # Unblock worker; active + queued complete cleanly
        gate.set()
        results = await asyncio.gather(t1, t2, t3)
        assert all(r.status_code == 200 for r in results)

    # Real pipeline without prepared weights must return 503 model_unavailable with zero downloads
    no_weights_app = create_app(
        settings=WorkerSettings(weights_dir=tmp_path / "missing_weights"),
    )
    nw_transport = httpx.ASGITransport(app=no_weights_app)
    async with httpx.AsyncClient(
        transport=nw_transport, base_url="http://127.0.0.1:8000"
    ) as nw_client:
        r_503 = await nw_client.post(
            "/api/v1/ocr?sourceLang=auto&readingDirection=rtl&cleaning=solid",
            content=png,
            headers={"Content-Type": "image/png"},
        )
        assert r_503.status_code == 503
        err_503 = WorkerErrorResponse.model_validate(r_503.json())
        assert err_503.code == "model_unavailable"
