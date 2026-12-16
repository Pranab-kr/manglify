"""FastAPI worker application with bounded streaming ingress, auth/origin guards, and queue."""

from __future__ import annotations

import asyncio
import functools
import ipaddress
import logging
import re
import secrets
import threading
import time
import traceback
from typing import Any, Protocol

import anyio
from fastapi import FastAPI, HTTPException, Request, Response
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from PIL import Image
from starlette.datastructures import Headers, MutableHeaders
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from app.ingress import (
    ClientDisconnectedError,
    WorkerApiError,
    decode_bounded_image,
    read_bounded_image_stream,
)
from app.prepare import MissingWeightsError, verify_prepared_weights
from app.schemas import (
    CONTRACT_VERSION,
    OcrOptions,
    OcrPage,
    WorkerErrorResponse,
    WorkerHealthResponse,
    WorkerLimits,
)
from app.settings import WorkerSettings, is_loopback_host

logger = logging.getLogger("manglify.worker")

_ALLOWED_OCR_QUERY_KEYS = frozenset({"sourceLang", "readingDirection", "cleaning"})
_FORBIDDEN_HEADER_PROXIES = ("x-forwarded-for", "forwarded", "x-real-ip")
_EXTENSION_ORIGIN_RE = re.compile(
    r"^(?:chrome-extension://[a-p]{32}|moz-extension://[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$"
)


def _is_valid_extension_origin(origin: str) -> bool:
    return bool(_EXTENSION_ORIGIN_RE.match(origin))


class OcrPipelineProtocol(Protocol):
    """Protocol implemented by the real OCR pipeline and test stubs."""

    def process_image(
        self,
        image: Image.Image,
        options: OcrOptions,
        cancel_event: threading.Event | None = None,
    ) -> dict[str, Any]:
        """Process one decoded upright RGB image and return detectedLanguage/bubbles/patches."""


class BoundedQueueGate:
    """Async admission gate enforcing maxConcurrent and maxQueue without leaking slots."""

    def __init__(self, max_concurrent: int, max_queue: int) -> None:
        self.max_concurrent = max_concurrent
        self.max_queue = max_queue
        self._semaphore = asyncio.Semaphore(max_concurrent)
        self._lock = asyncio.Lock()
        self.active = 0
        self.queued = 0

    async def admit_queue(self) -> None:
        """Reserve a queue slot or fail immediately with 429 queue_full."""
        async with self._lock:
            if self.active + self.queued >= self.max_concurrent + self.max_queue:
                raise WorkerApiError(429, "queue_full", retryable=True)
            self.queued += 1

    async def release_queued_only(self) -> None:
        """Release a queued reservation before acquiring an active execution slot."""
        async with self._lock:
            if self.queued > 0:
                self.queued -= 1

    async def wait_for_active_slot(self, request: Request) -> None:
        """Wait for execution semaphore while polling for client disconnect."""
        while True:
            if await request.is_disconnected():
                raise ClientDisconnectedError()
            try:
                await asyncio.wait_for(self._semaphore.acquire(), timeout=0.03)
                break
            except TimeoutError:
                continue

        async with self._lock:
            if self.queued > 0:
                self.queued -= 1
            self.active += 1

    async def release_active_slot(self) -> None:
        """Release the active execution slot back to the semaphore."""
        async with self._lock:
            if self.active > 0:
                self.active -= 1
        self._semaphore.release()


def _is_permitted_client_host(host: str | None) -> bool:
    if not host:
        return False
    lowered = host.strip().lower()
    if lowered in {"localhost", "testclient"}:
        return True
    try:
        return ipaddress.ip_address(lowered.strip("[]")).is_loopback
    except ValueError:
        return False


def _extract_token_from_headers(headers: Headers) -> str:
    auth = headers.get("authorization", "").strip()
    if auth:
        parts = auth.split(None, 1)
        if len(parts) == 2 and parts[0].lower() == "bearer":
            return parts[1].strip()
        return ""
    return headers.get("x-manglify-token", "").strip()


class _SecurityAndOriginMiddleware:
    """Pure ASGI middleware enforcing exact Origin allowlist and loopback/pairing auth.

    Avoids BaseHTTPMiddleware stream wrapping so streaming ingress and disconnect checks
    operate directly on the underlying ASGI receive channel without deadlocks or buffering.
    """

    def __init__(self, app: ASGIApp, cfg: WorkerSettings) -> None:
        self.app = app
        self.cfg = cfg
        self.allowed_origins = frozenset(cfg.allowed_origins)

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        headers = Headers(scope=scope)
        origin = headers.get("origin")
        matched_origin: str | None = None
        if origin is not None:
            allow_ext = is_loopback_host(self.cfg.host) or bool(
                self.cfg.auth_token and self.cfg.auth_token.get_secret_value().strip()
            )
            if origin in self.allowed_origins or (allow_ext and _is_valid_extension_origin(origin)):
                matched_origin = origin
            else:
                resp = _sanitize_error_response(403, "forbidden")
                await resp(scope, receive, send)
                return

        if scope.get("method") == "OPTIONS":
            resp_headers = {
                "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
                "Access-Control-Allow-Headers": "Authorization, Content-Type, X-Manglify-Token",
                "Vary": "Origin",
            }
            if matched_origin:
                resp_headers["Access-Control-Allow-Origin"] = matched_origin
            resp = Response(status_code=204, headers=resp_headers)
            await resp(scope, receive, send)
            return

        client = scope.get("client")
        client_host = client[0] if client else None
        expected_token = self.cfg.auth_token.get_secret_value() if self.cfg.auth_token else ""
        if expected_token:
            supplied = _extract_token_from_headers(headers)
            if not supplied or not secrets.compare_digest(supplied, expected_token):
                resp = _sanitize_error_response(
                    401, "unauthorized", allowed_origin=matched_origin
                )
                await resp(scope, receive, send)
                return
        else:
            if not is_loopback_host(self.cfg.host):
                resp = _sanitize_error_response(403, "forbidden", allowed_origin=matched_origin)
                await resp(scope, receive, send)
                return
            if not _is_permitted_client_host(client_host):
                resp = _sanitize_error_response(403, "forbidden", allowed_origin=matched_origin)
                await resp(scope, receive, send)
                return
            if any(h in headers for h in _FORBIDDEN_HEADER_PROXIES):
                resp = _sanitize_error_response(403, "forbidden", allowed_origin=matched_origin)
                await resp(scope, receive, send)
                return

        if not matched_origin:
            await self.app(scope, receive, send)
            return

        async def send_with_cors(message: Message) -> None:
            if message["type"] == "http.response.start":
                mutable = MutableHeaders(scope=message)
                mutable["Access-Control-Allow-Origin"] = matched_origin
                mutable["Vary"] = "Origin"
            await send(message)

        await self.app(scope, receive, send_with_cors)


def _sanitize_error_response(
    status_code: int,
    code: str,
    *,
    retryable: bool = False,
    allowed_origin: str | None = None,
) -> JSONResponse:
    payload = WorkerErrorResponse(version=CONTRACT_VERSION, code=code, retryable=retryable)  # type: ignore[arg-type]
    headers: dict[str, str] = {}
    if allowed_origin:
        headers["Access-Control-Allow-Origin"] = allowed_origin
        headers["Vary"] = "Origin"
    return JSONResponse(
        status_code=status_code,
        content=payload.model_dump(mode="json"),
        headers=headers,
    )


def _parse_ocr_options(request: Request) -> OcrOptions:
    items = request.query_params.multi_items()
    seen: dict[str, str] = {}
    for key, value in items:
        if key not in _ALLOWED_OCR_QUERY_KEYS:
            raise WorkerApiError(400, "invalid_options")
        if key in seen:
            raise WorkerApiError(400, "invalid_options")
        seen[key] = value
    if set(seen.keys()) != _ALLOWED_OCR_QUERY_KEYS:
        raise WorkerApiError(400, "invalid_options")
    try:
        return OcrOptions.model_validate(seen)
    except Exception as exc:
        raise WorkerApiError(400, "invalid_options") from exc


class _DefaultLazyPipeline:
    """Lazy wrapper verifying offline weights and delegating to OcrPipeline."""

    def __init__(self, settings: WorkerSettings) -> None:
        self._settings = settings
        self._lock = threading.Lock()
        self._inner: Any = None

    def resolved_device(self) -> str:
        if self._inner is not None:
            return str(self._inner.effective_device)
        if self._settings.device == "cpu" or self._settings.simulate_cuda_unavailable:
            return "cpu"
        try:
            import onnxruntime as ort

            return "cuda" if "CUDAExecutionProvider" in ort.get_available_providers() else "cpu"
        except Exception:
            return "cpu"

    def inpainting_enabled(self) -> bool:
        return bool(self._settings.enable_inpainting)

    def _ensure_loaded(self) -> Any:
        if self._inner is not None:
            return self._inner
        with self._lock:
            if self._inner is not None:
                return self._inner
            try:
                verify_prepared_weights(
                    self._settings.weights_dir,
                    self._settings.resolved_registry_path,
                )
            except MissingWeightsError as exc:
                raise WorkerApiError(503, "model_unavailable", retryable=False) from exc

            from app.pipeline.ocr import OcrPipeline

            self._inner = OcrPipeline(
                device=self._settings.device,
                weights_dir=self._settings.weights_dir,
                registry_path=self._settings.resolved_registry_path,
                simulate_cuda_unavailable=self._settings.simulate_cuda_unavailable,
                enable_inpainting=self._settings.enable_inpainting,
                inpaint_min_free_memory_mb=self._settings.inpaint_min_free_memory_mb,
                inpaint_max_patch_dim=self._settings.inpaint_max_patch_dim,
            )
            return self._inner

    def process_image(
        self,
        image: Image.Image,
        options: OcrOptions,
        cancel_event: threading.Event | None = None,
    ) -> dict[str, Any]:
        pipeline = self._ensure_loaded()
        return pipeline.process_image(image, options, cancel_event=cancel_event)


def create_app(
    settings: WorkerSettings | None = None,
    *,
    pipeline: OcrPipelineProtocol | None = None,
) -> FastAPI:
    """Create a configured, bounded Manglify OCR worker FastAPI app."""
    cfg = settings or WorkerSettings()
    app = FastAPI(
        title="Manglify AI Worker",
        version=cfg.pipeline_version,
        docs_url=None,
        redoc_url=None,
    )
    gate = BoundedQueueGate(cfg.max_concurrent, cfg.max_queue)
    resolved_pipeline = pipeline if pipeline is not None else _DefaultLazyPipeline(cfg)

    app.state.settings = cfg
    app.state.queue_gate = gate
    app.state.pipeline = resolved_pipeline
    allowed_origins_set = frozenset(cfg.allowed_origins)
    app.add_middleware(_SecurityAndOriginMiddleware, cfg=cfg)

    @app.exception_handler(WorkerApiError)
    async def handle_worker_api_error(request: Request, exc: WorkerApiError) -> JSONResponse:
        origin = request.headers.get("origin")
        allowed = origin if origin in allowed_origins_set else None
        return _sanitize_error_response(
            exc.status_code, exc.code, retryable=exc.retryable, allowed_origin=allowed
        )

    @app.exception_handler(RequestValidationError)
    async def handle_validation_error(
        request: Request,
        exc: RequestValidationError,
    ) -> JSONResponse:
        origin = request.headers.get("origin")
        allowed = origin if origin in allowed_origins_set else None
        return _sanitize_error_response(400, "invalid_options", allowed_origin=allowed)

    @app.exception_handler(HTTPException)
    async def handle_http_exception(request: Request, exc: HTTPException) -> JSONResponse:
        origin = request.headers.get("origin")
        allowed = origin if origin in allowed_origins_set else None
        code_map = {
            400: "invalid_options",
            401: "unauthorized",
            403: "forbidden",
            413: "payload_too_large",
            415: "unsupported_media_type",
            422: "undecodable_image",
            429: "queue_full",
            503: "model_unavailable",
        }
        code = code_map.get(exc.status_code, "internal_error")
        return _sanitize_error_response(
            exc.status_code, code, retryable=(exc.status_code == 429), allowed_origin=allowed
        )

    @app.exception_handler(Exception)
    async def handle_unexpected_error(request: Request, exc: Exception) -> JSONResponse:
        logger.error("Unhandled worker error: %s", type(exc).__name__)
        origin = request.headers.get("origin")
        allowed = origin if origin in allowed_origins_set else None
        return _sanitize_error_response(500, "internal_error", allowed_origin=allowed)

    @app.get("/health", response_model=WorkerHealthResponse)
    async def health() -> JSONResponse:
        device_label = (
            resolved_pipeline.resolved_device()
            if hasattr(resolved_pipeline, "resolved_device")
            else ("cpu" if cfg.device == "cpu" else cfg.device)
        )
        inpainting_ready = (
            bool(resolved_pipeline.inpainting_enabled())
            if hasattr(resolved_pipeline, "inpainting_enabled")
            else bool(cfg.enable_inpainting)
        )
        payload = WorkerHealthResponse(
            version=CONTRACT_VERSION,
            device=device_label,
            languages=["ja", "ko", "zh"],
            pipelineVersion=cfg.pipeline_version,
            inpainting=inpainting_ready,
            limits=WorkerLimits(
                maxBytes=cfg.max_bytes,
                maxPixels=cfg.max_pixels,
                maxConcurrent=cfg.max_concurrent,
                maxQueue=cfg.max_queue,
            ),
        )
        return JSONResponse(status_code=200, content=payload.model_dump(mode="json"))

    @app.post("/api/v1/ocr")
    async def ocr_page(request: Request) -> Response:
        options = _parse_ocr_options(request)

        # Read and decode image only when queue admission is available
        await gate.admit_queue()
        img: Image.Image | None = None
        acquired_active = False
        cancel_event = threading.Event()
        try:
            raw_buf, media_type = await read_bounded_image_stream(request, cfg.max_bytes)
            img = decode_bounded_image(raw_buf, media_type, cfg.max_pixels)
            del raw_buf

            await gate.wait_for_active_slot(request)
            acquired_active = True

            if await request.is_disconnected():
                raise ClientDisconnectedError()

            t0 = time.perf_counter()
            width, height = img.size

            run_fn = functools.partial(
                resolved_pipeline.process_image,
                cancel_event=cancel_event,
            )

            async def _run_inference() -> dict[str, Any]:
                return await anyio.to_thread.run_sync(
                    run_fn,
                    img,
                    options,
                    abandon_on_cancel=False,
                )

            task: asyncio.Task[dict[str, Any]] | None = asyncio.create_task(_run_inference())
            deadline = time.monotonic() + cfg.inference_timeout_s
            try:
                while not task.done():
                    if await request.is_disconnected():
                        cancel_event.set()
                        try:
                            await task
                        except Exception as exc:
                            traceback.clear_frames(exc.__traceback__)
                        raise ClientDisconnectedError()
                    if time.monotonic() >= deadline:
                        cancel_event.set()
                        try:
                            await task
                        except Exception as exc:
                            traceback.clear_frames(exc.__traceback__)
                        raise WorkerApiError(500, "internal_error", retryable=False)
                    await asyncio.wait({task}, timeout=0.03)
                result = await task
            except asyncio.CancelledError:
                cancel_event.set()
                with anyio.CancelScope(shield=True):
                    try:
                        await asyncio.wait_for(asyncio.shield(task), timeout=2.0)
                    except Exception as exc:
                        traceback.clear_frames(exc.__traceback__)
                raise
            except ClientDisconnectedError:
                raise
            except WorkerApiError:
                raise
            except Exception as exc:
                traceback.clear_frames(exc.__traceback__)
                logger.error("OCR pipeline execution failed: %s", type(exc).__name__)
                raise WorkerApiError(500, "internal_error", retryable=False) from exc
            finally:
                task = None

            elapsed_ms = round((time.perf_counter() - t0) * 1000.0, 2)
            page = OcrPage.model_validate(
                {
                    "version": CONTRACT_VERSION,
                    "width": width,
                    "height": height,
                    "pipelineVersion": cfg.pipeline_version,
                    "detectedLanguage": result["detectedLanguage"],
                    "bubbles": result["bubbles"],
                    "patches": result["patches"],
                    "timingMs": elapsed_ms,
                }
            )
            return JSONResponse(status_code=200, content=page.model_dump(mode="json"))
        except ClientDisconnectedError:
            cancel_event.set()
            return Response(status_code=499)
        finally:
            if img is not None:
                img.close()
                del img
            with anyio.CancelScope(shield=True):
                if acquired_active:
                    await gate.release_active_slot()
                else:
                    await gate.release_queued_only()

    return app


app = create_app()
