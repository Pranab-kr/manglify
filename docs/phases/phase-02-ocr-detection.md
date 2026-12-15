# Phase 2 — Detection and OCR implementation plan

> For agentic workers, use the executing-plans skill to work through the checkboxes in order.

**Goal** — Return validated text regions and safe placement hints without retaining pages.

**Architecture** — A bounded FastAPI service handles one image per request. The client assembles cross-file seam crops in Phase 3.

**Stack** — Python 3.11, uv, FastAPI, Pydantic, Pillow, OpenCV, pytest and the models selected in Phase 0.

**Depends on** — 1 · [Roadmap](../../PLAN.md) · [Testing](../TESTING.md) · [Contracts](../API_CONTRACTS.md) · [OCR pipeline](../OCR_PIPELINE.md)

## Global constraints

Follow [security](../SECURITY.md) and [privacy](../PRIVACY.md). Run commands from the project root. Record results in `docs/results/phase-02.md`.

## Review focus

Check disk spooling, compressed oversized images, false bubble merges, unknown script and cancelled inference.

## 1. Bound the worker

- [x] Create `services/ai-worker/pyproject.toml`, cross-platform lockfile (`linux` x86_64 and `win32` AMD64) and `app/settings.py`. Configure device, model directory, queue and pixel limits, allowed origins and pairing credentials. Use the measured profile and keep CPU installation independent of CUDA.
- [x] Write `tests/test_api.py` against `contracts/v1/`. Send valid, chunked oversized, mislabeled and corrupt bodies, disallowed origins and unauthorized remote requests. Expect the documented status codes and sanitized responses.
- [x] Implement `app/main.py`, `schemas.py` and `ingress.py`. Read a bounded [request stream](https://www.starlette.io/requests/) directly. Avoid multipart spooling, since [FastAPI UploadFile](https://fastapi.tiangolo.com/tutorial/request-files/) may use disk. Enforce bytes while reading, verify dimensions before full decode and release buffers on every exit.
- [x] Implement `GET /health`, `POST /api/v1/ocr` and explicit model preparation in `app/prepare.py`. Disable automatic network downloads during requests. Return overload promptly when the queue fills. Do not accept provider settings.

## 2. Detect, segment and recognize

- [x] In `tests/test_regions.py` require a single logical group for a line near a tile seam, two groups for neighboring balloons and no destructive fill on unboxed text.
- [x] Implement `app/pipeline/slicer.py` and `detector.py` for tile mapping, text masks and deduplication. Add `segmenter.py` for interior detection and `association.py` for line grouping. Map upright bounds to normalized coordinates after merging.
- [x] Add `tests/test_ocr.py` for vertical JA, KO, ZHS, ZHT, ambiguous Han-only input, punctuation and an empty page. Verify source overrides and the documented unknown-language path.
- [x] Implement `app/pipeline/ocr.py` with lazy loading, measured concurrency and CPU fallback. Implement `cleaner.py` for safe uniform fills and caption hints. Advertise inpainting as disabled until Phase 6.
- [x] In `tests/test_retention.py` monitor temporary writes and logs during success, timeout, failure and disconnect after model preparation. Confirm buffers and queue slots are released. Add CPU fixture checks and Ruff to CI.

## Verification gate

- [x] Run `uv sync --project services/ai-worker --locked`, `uv run --project services/ai-worker ruff check services/ai-worker` and `uv run --project services/ai-worker pytest services/ai-worker/tests`. Confirm contract parity, correct grouping and no retained images.
- [x] From the root run `uv run --directory services/ai-worker python -m app.prepare` followed by `uv run --directory services/ai-worker uvicorn app.main:app --host 127.0.0.1 --port 8000`. Verify `GET /health` in another terminal (`curl -fsS http://127.0.0.1:8000/health` on Linux/macOS or `Invoke-RestMethod http://127.0.0.1:8000/health` in PowerShell).
- [x] Run the Phase 0 samples against the real worker using `uv run --directory services/ai-worker python -m app.smoke`, implemented alongside the API tests. Compare per-script accuracy, memory and timings with the recorded baseline. Include the supported CPU profile.
