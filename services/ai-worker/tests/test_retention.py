"""Phase 2 retention, temp-file, log-redaction, disconnect, and queue-release tests."""

from __future__ import annotations

import asyncio
import gc
import io
import json
import logging
import tempfile
import threading
import time
import weakref
from pathlib import Path
from typing import Any

import httpx
import pytest
from PIL import Image, PngImagePlugin

WORKER_ROOT = Path(__file__).resolve().parents[1]
REPO_ROOT = WORKER_ROOT.parent.parent
WEIGHTS_DIR = WORKER_ROOT / "weights"
MANIFEST_PATH = REPO_ROOT / "experiments" / "feasibility" / "fixtures" / "manifest.json"

SECRET_TOKEN = "pair-secret-token-retention-999"
SECRET_TEXT = "SECRET_SOURCE_TEXT_DO_NOT_LOG_42"
SECRET_PIXEL_MARKER = "UNIQUE_PNG_CHUNK_SECRET_777"


def _make_marked_png(width: int = 120, height: int = 100) -> bytes:
    img = Image.new("RGB", (width, height), (255, 255, 255))
    meta = PngImagePlugin.PngInfo()
    meta.add_text("Comment", SECRET_PIXEL_MARKER)
    buf = io.BytesIO()
    img.save(buf, format="PNG", pnginfo=meta)
    return buf.getvalue()


def _weights_present() -> bool:
    required = (
        WEIGHTS_DIR / "models.json",
        WEIGHTS_DIR / "det" / "ch_PP-OCRv5_det_mobile.onnx",
        WEIGHTS_DIR / "cls" / "ch_PP-LCNet_x0_25_textline_ori_cls_mobile.onnx",
        WEIGHTS_DIR / "rec_ja_manga_ocr" / "encoder_model.onnx",
        WEIGHTS_DIR / "rec_ja_manga_ocr" / "decoder_model.onnx",
        WEIGHTS_DIR / "rec_ja_manga_ocr" / "vocab.txt",
        WEIGHTS_DIR / "rec" / "korean_PP-OCRv5_rec_mobile.onnx",
        WEIGHTS_DIR / "rec" / "ppocrv5_korean_dict.txt",
        WEIGHTS_DIR / "rec" / "ch_PP-OCRv5_rec_mobile.onnx",
        WEIGHTS_DIR / "rec" / "ppocrv5_dict.txt",
    )
    return all(p.is_file() for p in required)


class _RetentionProbePipeline:
    """Pipeline stub recording weakrefs to decoded PIL Images to verify memory release."""

    def __init__(
        self,
        *,
        mode: str = "success",
        gate: threading.Event | None = None,
    ) -> None:
        self.mode = mode
        self.gate = gate
        self.started = threading.Event()
        self.cancelled = threading.Event()
        self.image_refs: list[weakref.ref[Image.Image]] = []

    def resolved_device(self) -> str:
        return "cpu"

    def process_image(
        self,
        image: Image.Image,
        options: Any,
        cancel_event: threading.Event | None = None,
    ) -> dict[str, Any]:
        self.image_refs.append(weakref.ref(image))
        self.started.set()

        if self.mode == "timeout":
            deadline = time.monotonic() + 0.4
            while time.monotonic() < deadline:
                if cancel_event is not None and cancel_event.is_set():
                    self.cancelled.set()
                    raise RuntimeError(f"cancelled sourceText={SECRET_TEXT}")
                time.sleep(0.01)
            raise RuntimeError(f"timed out sourceText={SECRET_TEXT}")

        if self.mode == "wait_cancel":
            while not (self.gate and self.gate.wait(timeout=0.01)):
                if cancel_event is not None and cancel_event.is_set():
                    self.cancelled.set()
                    raise RuntimeError(f"cancelled sourceText={SECRET_TEXT}")

        if self.mode == "fail":
            raise RuntimeError(f"internal secret={SECRET_TOKEN} sourceText={SECRET_TEXT}")

        return {
            "detectedLanguage": "ja",
            "bubbles": [
                {
                    "id": "b1",
                    "textBox": {"x": 0.1, "y": 0.1, "width": 0.4, "height": 0.2},
                    "kind": "speech",
                    "vertical": False,
                    "sourceText": SECRET_TEXT,
                    "confidence": None,
                }
            ],
            "patches": [],
        }


def _assert_clean_tmp_and_logs(tmp_watch: Path, log_text: str) -> None:
    entries = list(tmp_watch.rglob("*"))
    assert entries == [], f"Unexpected temporary files written during request: {entries}"
    for secret in (SECRET_TOKEN, SECRET_TEXT, SECRET_PIXEL_MARKER, "IHDR", "Traceback"):
        assert secret not in log_text, f"Sensitive marker {secret!r} leaked in logs!"


@pytest.mark.anyio
async def test_retention_zero_temp_files_logs_and_slot_release_across_exits(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """Monitor temp dirs, logs, weakrefs, and queue slots on success, timeout, failure, cancel."""
    from app.main import create_app
    from app.settings import WorkerSettings

    tmp_watch = tmp_path / "isolated_tmp"
    tmp_watch.mkdir()
    monkeypatch.setenv("TMPDIR", str(tmp_watch))
    monkeypatch.setenv("TEMP", str(tmp_watch))
    monkeypatch.setenv("TMP", str(tmp_watch))
    monkeypatch.setattr(tempfile, "tempdir", str(tmp_watch))
    assert Path(tempfile.gettempdir()) == tmp_watch

    caplog.set_level(logging.DEBUG)
    png_bytes = _make_marked_png()
    headers = {
        "Content-Type": "image/png",
        "Authorization": f"Bearer {SECRET_TOKEN}",
    }

    # 1. Success path
    caplog.clear()
    p_ok = _RetentionProbePipeline(mode="success")
    app_ok = create_app(
        settings=WorkerSettings(
            host="0.0.0.0",
            auth_token=SECRET_TOKEN,
            weights_dir=tmp_path / "weights",
        ),
        pipeline=p_ok,
    )
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app_ok, client=("192.168.1.25", 50000)),
        base_url="http://192.168.1.10:8000",
    ) as client:
        r_ok = await client.post(
            "/api/v1/ocr?sourceLang=ja&readingDirection=rtl&cleaning=solid",
            content=png_bytes,
            headers=headers,
        )
        assert r_ok.status_code == 200
        assert app_ok.state.queue_gate.active == 0
        assert app_ok.state.queue_gate.queued == 0
    gc.collect()
    assert all(ref() is None for ref in p_ok.image_refs)
    _assert_clean_tmp_and_logs(tmp_watch, caplog.text)

    # 2. Inference timeout path
    caplog.clear()
    p_to = _RetentionProbePipeline(mode="timeout")
    app_to = create_app(
        settings=WorkerSettings(
            host="0.0.0.0",
            auth_token=SECRET_TOKEN,
            weights_dir=tmp_path / "weights",
            inference_timeout_s=0.05,
        ),
        pipeline=p_to,
    )
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app_to, client=("192.168.1.25", 50001)),
        base_url="http://192.168.1.10:8000",
    ) as client:
        r_to = await client.post(
            "/api/v1/ocr?sourceLang=ja&readingDirection=rtl&cleaning=solid",
            content=png_bytes,
            headers=headers,
        )
        assert r_to.status_code == 500
        assert r_to.json() == {"version": 1, "code": "internal_error", "retryable": False}
        assert p_to.cancelled.is_set()
        assert app_to.state.queue_gate.active == 0
        assert app_to.state.queue_gate.queued == 0
    gc.collect()
    assert all(ref() is None for ref in p_to.image_refs)
    _assert_clean_tmp_and_logs(tmp_watch, caplog.text)

    # 3. Internal failure path
    caplog.clear()
    p_fail = _RetentionProbePipeline(mode="fail")
    app_fail = create_app(
        settings=WorkerSettings(
            host="0.0.0.0",
            auth_token=SECRET_TOKEN,
            weights_dir=tmp_path / "weights",
        ),
        pipeline=p_fail,
    )
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app_fail, client=("192.168.1.25", 50002)),
        base_url="http://192.168.1.10:8000",
    ) as client:
        r_fail = await client.post(
            "/api/v1/ocr?sourceLang=ja&readingDirection=rtl&cleaning=solid",
            content=png_bytes,
            headers=headers,
        )
        assert r_fail.status_code == 500
        assert r_fail.json() == {"version": 1, "code": "internal_error", "retryable": False}
        assert app_fail.state.queue_gate.active == 0
        assert app_fail.state.queue_gate.queued == 0
    gc.collect()
    assert all(ref() is None for ref in p_fail.image_refs)
    _assert_clean_tmp_and_logs(tmp_watch, caplog.text)

    # 4a. Client disconnect via ASGI http.disconnect during active inference
    caplog.clear()
    gate = threading.Event()
    p_dc = _RetentionProbePipeline(mode="wait_cancel", gate=gate)
    app_dc = create_app(
        settings=WorkerSettings(
            host="0.0.0.0",
            auth_token=SECRET_TOKEN,
            weights_dir=tmp_path / "weights",
        ),
        pipeline=p_dc,
    )
    scope = {
        "type": "http",
        "asgi": {"version": "3.0"},
        "http_version": "1.1",
        "method": "POST",
        "scheme": "http",
        "path": "/api/v1/ocr",
        "raw_path": b"/api/v1/ocr",
        "query_string": b"sourceLang=ja&readingDirection=rtl&cleaning=solid",
        "headers": [
            (b"content-type", b"image/png"),
            (b"authorization", f"Bearer {SECRET_TOKEN}".encode("ascii")),
            (b"content-length", str(len(png_bytes)).encode("ascii")),
        ],
        "client": ("192.168.1.25", 50003),
        "server": ("192.168.1.10", 8000),
    }
    sent_status: list[int] = []
    body_sent = False

    async def receive_then_disconnect() -> dict[str, Any]:
        nonlocal body_sent
        if not body_sent:
            body_sent = True
            return {"type": "http.request", "body": png_bytes, "more_body": False}
        if p_dc.started.is_set():
            return {"type": "http.disconnect"}
        await asyncio.sleep(0.05)
        return {"type": "http.disconnect"}

    async def capture_send(message: dict[str, Any]) -> None:
        if message["type"] == "http.response.start":
            sent_status.append(int(message["status"]))

    await app_dc(scope, receive_then_disconnect, capture_send)
    assert sent_status == [499]
    assert p_dc.cancelled.is_set()
    assert app_dc.state.queue_gate.active == 0
    assert app_dc.state.queue_gate.queued == 0
    gc.collect()
    assert all(ref() is None for ref in p_dc.image_refs)
    _assert_clean_tmp_and_logs(tmp_watch, caplog.text)

    # 4b. Client cancellation via asyncio task abort while waiting in queue & streaming
    caplog.clear()
    gate2 = threading.Event()
    p_cancel = _RetentionProbePipeline(mode="wait_cancel", gate=gate2)
    app_cancel = create_app(
        settings=WorkerSettings(
            host="0.0.0.0",
            auth_token=SECRET_TOKEN,
            weights_dir=tmp_path / "weights",
            max_concurrent=1,
            max_queue=2,
        ),
        pipeline=p_cancel,
    )
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app_cancel, client=("192.168.1.25", 50004)),
        base_url="http://192.168.1.10:8000",
    ) as client:
        req_task = asyncio.create_task(
            client.post(
                "/api/v1/ocr?sourceLang=ja&readingDirection=rtl&cleaning=solid",
                content=png_bytes,
                headers=headers,
            )
        )
        await asyncio.to_thread(p_cancel.started.wait, 2.0)
        req_task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await req_task
        assert p_cancel.cancelled.is_set()
        assert app_cancel.state.queue_gate.active == 0
        assert app_cancel.state.queue_gate.queued == 0
    gc.collect()
    assert all(ref() is None for ref in p_cancel.image_refs)
    _assert_clean_tmp_and_logs(tmp_watch, caplog.text)

    # 4c. Client disconnect during chunked streaming & while waiting in queue
    caplog.clear()
    gate3 = threading.Event()
    p_q = _RetentionProbePipeline(mode="wait_cancel", gate=gate3)
    app_q = create_app(
        settings=WorkerSettings(
            host="0.0.0.0",
            auth_token=SECRET_TOKEN,
            weights_dir=tmp_path / "weights",
            max_concurrent=1,
            max_queue=2,
        ),
        pipeline=p_q,
    )
    stream_step = 0

    async def stream_then_disconnect() -> dict[str, Any]:
        nonlocal stream_step
        stream_step += 1
        if stream_step == 1:
            return {"type": "http.request", "body": png_bytes[:20], "more_body": True}
        return {"type": "http.disconnect"}

    stream_status: list[int] = []

    async def capture_stream_send(message: dict[str, Any]) -> None:
        if message["type"] == "http.response.start":
            stream_status.append(int(message["status"]))

    stream_scope = dict(scope)
    stream_scope["headers"] = [
        (b"content-type", b"image/png"),
        (b"authorization", f"Bearer {SECRET_TOKEN}".encode("ascii")),
    ]
    await app_q(stream_scope, stream_then_disconnect, capture_stream_send)
    assert stream_status == [499]
    assert app_q.state.queue_gate.active == 0
    assert app_q.state.queue_gate.queued == 0

    # Hold active slot with req1, then disconnect req2 while waiting in queue
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app_q, client=("192.168.1.25", 50005)),
        base_url="http://192.168.1.10:8000",
    ) as client:
        t_hold = asyncio.create_task(
            client.post(
                "/api/v1/ocr?sourceLang=ja&readingDirection=rtl&cleaning=solid",
                content=png_bytes,
                headers=headers,
            )
        )
        await asyncio.to_thread(p_q.started.wait, 2.0)

        q_sent_body = False
        q_status: list[int] = []

        async def queued_disconnect() -> dict[str, Any]:
            nonlocal q_sent_body
            if not q_sent_body:
                q_sent_body = True
                return {"type": "http.request", "body": png_bytes, "more_body": False}
            return {"type": "http.disconnect"}

        async def capture_q_send(message: dict[str, Any]) -> None:
            if message["type"] == "http.response.start":
                q_status.append(int(message["status"]))

        await app_q(scope, queued_disconnect, capture_q_send)
        assert q_status == [499]
        assert app_q.state.queue_gate.active == 1
        assert app_q.state.queue_gate.queued == 0

        gate3.set()
        r_hold = await t_hold
        assert r_hold.status_code == 200
        assert app_q.state.queue_gate.active == 0
        assert app_q.state.queue_gate.queued == 0
    _assert_clean_tmp_and_logs(tmp_watch, caplog.text)


@pytest.mark.skipif(
    not _weights_present() or not MANIFEST_PATH.is_file(),
    reason="Prepared ONNX weights or Phase 0 fixture manifest not present on disk.",
)
@pytest.mark.anyio
async def test_real_pipeline_writes_zero_temp_files_or_sensitive_logs(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """After weight preparation, real ONNX OCR requests write zero temp files or dialogue logs."""
    from app.main import create_app
    from app.pipeline.ocr import OcrPipeline
    from app.settings import WorkerSettings

    tmp_watch = tmp_path / "real_tmp"
    tmp_watch.mkdir()
    monkeypatch.setenv("TMPDIR", str(tmp_watch))
    monkeypatch.setenv("TEMP", str(tmp_watch))
    monkeypatch.setenv("TMP", str(tmp_watch))
    monkeypatch.setattr(tempfile, "tempdir", str(tmp_watch))

    manifest = json.loads(MANIFEST_PATH.read_text(encoding="utf-8"))
    ja_sample = next(s for s in manifest["samples"] if s["sample_id"] == "JA_PAGE")
    ja_path = MANIFEST_PATH.parent / ja_sample["images"][0]["path"]

    pipeline = OcrPipeline(device="cpu", weights_dir=WEIGHTS_DIR)
    app = create_app(
        settings=WorkerSettings(device="cpu", weights_dir=WEIGHTS_DIR),
        pipeline=pipeline,
    )

    caplog.set_level(logging.DEBUG)
    caplog.clear()
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app),
        base_url="http://127.0.0.1:8000",
    ) as client:
        resp = await client.post(
            "/api/v1/ocr?sourceLang=ja&readingDirection=rtl&cleaning=solid",
            content=ja_path.read_bytes(),
            headers={"Content-Type": "image/png"},
        )
        assert resp.status_code == 200
        data = resp.json()
        assert len(data["bubbles"]) == 2
        assert app.state.queue_gate.active == 0
        assert app.state.queue_gate.queued == 0

    assert list(tmp_watch.rglob("*")) == []
    for bubble in data["bubbles"]:
        assert bubble["sourceText"] not in caplog.text
