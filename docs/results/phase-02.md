# Phase 2 Detection and OCR Results

- Date: 2026-12-15
- Roadmap: [PLAN.md](../../PLAN.md)
- Phase checklist: [Phase 2 plan](../phases/phase-02-ocr-detection.md)
- Contracts spec: [API_CONTRACTS.md](../API_CONTRACTS.md)
- OCR geometry spec: [OCR_PIPELINE.md](../OCR_PIPELINE.md)
- Security & privacy specs: [SECURITY.md](../SECURITY.md), [PRIVACY.md](../PRIVACY.md)
- Phase 0 baseline: [phase-00 results](phase-00.md)

> [!IMPORTANT]
> All Phase 2 smoke accuracy, detection, grouping, timing, and memory measurements below ran on the default CPU profile (`onnxruntime==1.26.0`) against the deterministic Phase 0 synthetic fixtures under [manifest.json](../../experiments/feasibility/fixtures/manifest.json) and `contracts/v1/`. See [Caveats and Deferred Verification](#caveats-and-deferred-verification) for Linux CI, `gpu` extra live CUDA execution inside `services/ai-worker`, and real manga pages.

## Machine Environment & Pinned Toolchain

| Component | Measured / Pinned Value |
| --- | --- |
| OS | Windows 10 (`Windows-10-10.0.26300-SP0`, Windows 11 64-bit host) |
| `uv` / Python | `uv 0.13.15 (4beab0863 2026-12-12 x86_64-pc-windows-msvc)` / Python `3.11.18` |
| Worker environment ([pyproject.toml](../../services/ai-worker/pyproject.toml), [uv.lock](../../services/ai-worker/uv.lock)) | `fastapi==0.168.1`, `uvicorn==0.57.0`, `pydantic==2.14.4`, `pydantic-settings==2.16.4`, `onnxruntime==1.26.0`, `rapidocr==3.10.1`, `opencv-python-headless==5.1.0.95`, `pillow==13.0.0`, `numpy==2.4.6`, `httpx==0.29.0`, `psutil==7.2.2`, `pytest==9.2.0`, `ruff==0.17.7`, `shapely==2.2.0`, `pyclipper==1.4.0` |
| Prepared offline weights ([prepare.py](../../services/ai-worker/app/prepare.py)) | 5 SHA-256 verified Apache-2.0 models in gitignored `services/ai-worker/weights/`: `ch_PP-OCRv5_det_mobile.onnx`, `ch_PP-LCNet_x0_25_textline_ori_cls_mobile.onnx`, `manga-ocr-base-ONNX`, `korean_PP-OCRv5_rec_mobile.onnx`, `ch_PP-OCRv5_rec_mobile.onnx` |

## Implemented Architecture & Deliverables

1. **Bounded Streaming Ingress, Auth, Origin Allowlist & Queue Gate**:
   - [settings.py](../../services/ai-worker/app/settings.py), [schemas.py](../../services/ai-worker/app/schemas.py), [ingress.py](../../services/ai-worker/app/ingress.py), [main.py](../../services/ai-worker/app/main.py), [prepare.py](../../services/ai-worker/app/prepare.py).
   - Pure ASGI `_SecurityAndOriginMiddleware` enforces exact `allowed_origins` allowlist, loopback binding (requiring `auth_token` on non-loopback hosts), and `authorization` / `x-manglify-token` pairing checks without `BaseHTTPMiddleware` stream deadlocks.
   - `read_bounded_image_stream` enforces `16 MiB` while streaming (including chunked requests without `Content-Length`); `decode_bounded_image` validates magic bytes and image header dimensions (`<= 32 MP`) before `Image.load()`, then transposes upright via EXIF and composites alpha to opaque RGB.
   - `BoundedQueueGate` bounds execution to `maxConcurrent=1`, `maxQueue=2` (`429 queue_full` when full), sets `cancel_event` and clears exception traceback frames on client disconnect/timeout/cancellation, and releases queue slots and `PIL.Image` buffers on every exit.
   - `GET /health` reports `version=1`, `inpainting=false`, `languages=["ja", "ko", "zh"]`, `pipelineVersion="2.0.0"`, and resource limits without eager model loading or runtime downloads (`503 model_unavailable` when offline weights are missing).

2. **Tiling, Textness Filtering, Bubble/Panel Segmentation & OCR Pipeline**:
   - [slicer.py](../../services/ai-worker/app/pipeline/slicer.py): `1400 px` vertical windows with `250 px` overlap (`compute_tile_windows`, `detect_tiled`), full-image pixel deduplication across tile seams prior to recognition, and `cancel_event` checks between tiles.
   - [detector.py](../../services/ai-worker/app/pipeline/detector.py): `RapidOcrDetector` (`ch_PP-OCRv5_det_mobile.onnx`) + Sobel edge density and multi-scale scanline transition textness filtering (`compute_textness_metrics`, `is_text_candidate`), eliminating sparse geometric illustration false positives on `ART_SCENE`.
   - [segmenter.py](../../services/ai-worker/app/pipeline/segmenter.py): rectangular panel frame detection (`detect_panels`) distinct from speech bubbles (`estimate_bubble_interior`), uniform interior verification (`comp_std <= 16.0`, `border_ratio >= 0.60`), and morphological erosion + distance-transform inscribed rectangle calculation excluding balloon borders and protruding tails.
   - [association.py](../../services/ai-worker/app/pipeline/association.py): mask-IoU bubble grouping (preventing false merges between neighboring balloons while grouping multi-column/furigana text within one bubble), reading-direction sorting (`rtl` / `ltr` / `vertical-strip`), and strict IEEE-754 bounded `[0, 1]` coordinate normalization (`normalize_pixel_box`).
   - [cleaner.py](../../services/ai-worker/app/pipeline/cleaner.py): sets 6-digit `#RRGGBB` `fillHex` only on verified uniform enclosed interiors when `cleaning != "none"`, omits `innerBox`/`fillHex` on unboxed/textured regions (caption hints), and keeps `patches=[]`.
   - [ocr.py](../../services/ai-worker/app/pipeline/ocr.py): `OcrPipeline` with Windows/Linux NVIDIA DLL discovery (`register_nvidia_cuda_libs`), automatic CUDA->CPU fallback, PP-OCRv5 orientation classification (`ch_PP-LCNet_x0_25_textline_ori_cls_mobile.onnx`), Kana/Hangul/ZH-exclusive `sourceLang="auto"` probing returning `"unknown"` on ambiguous Han-only text, `manga-ocr-base-ONNX` (`confidence=None` without manufactured scores) for JA, `korean_PP-OCRv5` for KO, and `ch_PP-OCRv5` for ZHS/ZHT/unknown, preserving meaningful punctuation via NFC.

3. **Smoke Runner, Retention Tests & CI**:
   - [smoke.py](../../services/ai-worker/app/smoke.py), [test_api.py](../../services/ai-worker/tests/test_api.py), [test_regions.py](../../services/ai-worker/tests/test_regions.py), [test_ocr.py](../../services/ai-worker/tests/test_ocr.py), [test_retention.py](../../services/ai-worker/tests/test_retention.py), and [ci.yml](../../.github/workflows/ci.yml) (`ai-worker` job).

## Verification Gate Output

All commands below were executed from repository root `C:\Users\prana\Downloads\coding\Manglify` with exit code `0`:

| Command | Outcome | Observed Summary |
| --- | --- | --- |
| `uv sync --project services/ai-worker --locked` | **Passed** | `Resolved 54 packages in 1ms`, `Checked 44 packages in 3ms`. |
| `uv run --project services/ai-worker ruff check services/ai-worker` | **Passed** | `All checks passed!` (0 lint/formatting errors). |
| `uv run --directory services/ai-worker python -m app.prepare` | **Passed** | `Verified 5 models in C:\Users\prana\Downloads\coding\Manglify\services\ai-worker\weights` (SHA-256 matched). |
| `uv run --project services/ai-worker pytest services/ai-worker/tests -v` | **20 passed** (`14.24s`) | All unit, contract parity (`9` schemas, `11` valid & `12` invalid fixtures), region/seam/panel, OCR/script/probe-cache/fallback, retention/tempdir/log/disconnect, and real-ONNX model tests passed (`0` skipped locally). |
| Live `uvicorn app.main:app --host 127.0.0.1 --port 8000` + `Invoke-RestMethod http://127.0.0.1:8000/health` | **Passed** | Returned `200` valid `WorkerHealthResponse` JSON (`version=1, device="cpu", inpainting=false, maxBytes=16777216, maxPixels=32000000, maxConcurrent=1, maxQueue=2`); stopped cleanly. |
| `uv run --directory services/ai-worker python -m app.smoke` | **Passed** | CPU worker benchmark across all 8 Phase 0 samples (`1` cold + `5` warm runs per sample); peak RSS `789.43 MiB`. |
| `pnpm contracts:check` | **Passed** | `contracts:check passed (9 schemas, 11 valid fixtures, 12 invalid fixtures).` |
| `pnpm lint` | **Passed** | `biome check .`: `Checked 62 files in 34ms. No fixes applied.` |
| `pnpm test` | **Passed** | `@manglify/shared:test`: 3 test files, `36` Vitest cases passed. |

## Smoke Metrics vs Phase 0 CPU Baseline

Memory on CPU (`uv run --directory services/ai-worker python -m app.smoke`):
- Process RSS before model load: `52.02 MiB`
- Process RSS after lazy model load: `636.44 MiB`
- Peak process RSS: **`789.43 MiB`** (vs Phase 0 CPU baseline `772.53 MiB`, +`16.90 MiB` including FastAPI/httpx and orientation classifier)

| Sample | Auto Lang | Det P / R (Phase 2 vs Phase 0) | Grouping Errors | Mean CER (Phase 2 vs Phase 0) | Warm Worker Median (ms) | Warm Roundtrip Median (ms) | Phase 0 CPU Warm Median (ms) |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `JA_PAGE` | `ja` | `1.0000 / 1.0000` (vs `1.0 / 1.0`) | `0` | `0.1056` (vs `0.1056`) | **783.37** | 793.20 | 939.27 |
| `KO_STRIP` (2 tiles) | `ko` | `1.0000 / 1.0000` (vs `1.0 / 1.0`) | `0` | `0.0469` (vs `0.0469`) | **694.27** | 708.34 | 818.33 |
| `ZHS_PAGE` | `zh` | `1.0000 / 1.0000` (vs `1.0 / 1.0`) | `0` | `0.0000` (vs `0.0000`) | **416.75** | 426.25 | 522.96 |
| `ZHT_PAGE` | `zh` | `1.0000 / 1.0000` (vs `1.0 / 1.0`) | `0` | `0.0000` (vs `0.0000`) | **423.42** | 432.83 | 503.00 |
| `SEAM_NEGATIVE` (2 files) | — | `1.0000 / 1.0000` (vs `1.0 / 1.0`) | `0` | `0.0000` (vs `0.0000`) | 448.94 | 460.85 | 272.15 *(offline probe)* |
| `SEAM_POSITIVE` (page-only) | — | `0.6667 / 1.0000` *(page-only)* | `1` *(cut seam)* | `0.7778` *(cut seam)* | 546.86 | 557.73 | — *(assembled in Phase 3)* |
| `ART_SCENE` | `ja` | **`1.0000 / 1.0000`** (vs **`0.3333`** / `1.0`) | **`0`** (vs `4` FPs) | `0.0000` (vs `0.0000`) | **659.62** | 676.47 | 1,715.53 |
| `ART_BLANK` | `unknown` | `1.0000 / 1.0000` (vs `1.0 / 1.0`) | `0` | `0.0000` (vs `0.0000`) | **206.27** | 211.03 | 253.37 |

## Retention, Logging & Cancellation Verification

- Verified in [test_retention.py](../../services/ai-worker/tests/test_retention.py) with isolated `TMPDIR`/`TEMP`/`TMP`/`tempfile.tempdir` monitoring and `DEBUG` log capture:
  - **Zero temp files** written during requests (both stubbed exit paths and real ONNX inference on `JA_PAGE` after `app.prepare`).
  - **Zero sensitive leaks** (`auth_token`, `sourceText`, raw PNG chunks/markers, tracebacks) in logs or sanitized HTTP error payloads; Pillow chunk debug logging suppressed (`PIL` logger at `WARNING`).
  - **Clean buffer & slot release**: `app.state.queue_gate.active == 0` and `queued == 0`, and `weakref` to every decoded `PIL.Image` cleared (`None`) after `200` success, `500` inference timeout, `500` internal failure, ASGI `http.disconnect` during chunked streaming / queued wait / active inference, and `asyncio.Task` cancellation.

## Caveats and Deferred Verification

1. **Cross-file `SEAM_POSITIVE` assembly**: The Phase 2 worker strictly handles one image per request (`POST /api/v1/ocr`). Sending `seam_pos_top.png` and `seam_pos_bot.png` separately without client strip composition clips the mid-word boundary (`출발한다!`), producing `grouping_errors=1` and `CER=0.7778` in page-only `smoke.py`; cross-file strip assembly and inverse mapping (`seams.ts`) are scheduled for Phase 3.
2. **Real-world manga/webtoon pages & live `gpu` extra inside `services/ai-worker`**: Real screentoned manga pages remain unverified (same gap tracked in Phase 0). Phase 2 ran on the default `cpu` dependency profile (`onnxruntime==1.26.0`) plus simulated CUDA->CPU fallback (`simulate_cuda_unavailable=True`); live RTX 2050 CUDA inference using `services/ai-worker`'s optional `gpu` extra was not re-run separately in Phase 2 (previously qualified on the identical `onnxruntime-gpu==1.26.0` + model suite in [Phase 0](phase-00.md)).
3. **CI runner execution**: [ci.yml](../../.github/workflows/ci.yml) `ai-worker` job is authored and mirrored locally (`uv sync --locked`, `ruff check`, `pytest` skipping weight-dependent tests when weights are absent); GitHub Actions Linux `ubuntu-latest` execution happens on push/PR.
