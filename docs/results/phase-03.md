# Phase 3 Translation and Typesetting Results

- Date: 2026-12-15
- Roadmap: [PLAN.md](../../PLAN.md)
- Phase checklist: [Phase 3 plan](../phases/phase-03-translation-typesetting.md)
- Architecture & Contracts: [ARCHITECTURE.md](../ARCHITECTURE.md), [API_CONTRACTS.md](../API_CONTRACTS.md), [AI_PROVIDERS.md](../AI_PROVIDERS.md), [OCR_PIPELINE.md](../OCR_PIPELINE.md), [UI_UX.md](../UI_UX.md)
- Phase 2 baseline: [phase-02 results](phase-02.md)

> [!IMPORTANT]
> End-to-end browser verification in Phase 3 exercised the **real Phase 2 OCR worker** (`uvicorn app.main:app` with CPU ONNX models) together with a **local loopback mock OpenAI-compatible `/v1/chat/completions` HTTP server** (`127.0.0.1`) inside Chromium (`@playwright/test`). Live local LLM servers (Ollama / LM Studio), live cloud text/vision endpoints, and user-authorized real manga pages remain unverified (tracked in [Phase 0 results](phase-00.md) and [Caveats and Deferred Verification](#caveats-and-deferred-verification)).

## Machine Environment & Pinned Toolchain

| Component | Measured / Pinned Value |
| --- | --- |
| OS | Microsoft Windows 11 (`10.0.26300`, PowerShell 5.1) |
| Node.js / pnpm | `v26.12.1` / `12.21.0` |
| TypeScript / Turborepo / Biome | `7.0.2` / `2.11.14` / `2.6.11` |
| Bundler / Test | `vite==8.4.4`, `vitest==5.1.2`, `@playwright/test==1.66.0` (Chromium `160.0.8195.19` headless shell `v1259`) |
| Bundled offline comic font | `@fontsource/comic-neue==5.3.1` (SIL Open Font License 1.1; 400/700 `.woff2`/`.woff` assets bundled into `apps/demo/dist/assets/`) |
| Python worker (`services/ai-worker`) | `uv 0.13.15` / Python `3.11.18`, 5 SHA-256 verified Apache-2.0 ONNX models on CPU (`pipelineVersion="2.0.0"`) |

## Implemented Architecture & Deliverables

1. **Shared Pipeline, Seam Assembly, and Reading Order (`@manglify/shared/pipeline`)**:
   - Exported `./pipeline` and `./layout` subpaths in [packages/shared/package.json](../../packages/shared/package.json) and [packages/shared/src/index.ts](../../packages/shared/src/index.ts).
   - [page.ts](../../packages/shared/src/pipeline/page.ts): `translateSource`, `retryRegion`, `requestWorkerOcr`, `checkWorkerHealth`, `resolveOcrWorkerPolicy`, `buildSourceRegionId`. Enforces OCR worker and translation provider consent + network policy prior to any outbound request; checks OCR and translation caches independently via `buildOcrKey` / `buildTranslationKey`; transmits only selected crop bytes and maps crop boxes back to source coordinates (`mapCropToSource`); scopes worker region IDs (`${sourceId}::${workerRegionId}`); snapshots `sourceId`, `generation`, and per-region edit revisions to discard stale replies and protect manual English edits; emits structured progress (`queued`, `recognizing`, `translating`, `rendering`, `completed`, `failed`, `cancelled`).
   - [seams.ts](../../packages/shared/src/pipeline/seams.ts): `planSeamStrip` (`DEFAULT_SEAM_BAND_HEIGHT_PX = 480`), `authorizeAndPlanNeighborSeam` (blocks neighbor loading in page-only mode), `resolveSeamPair`, `assembleSeamTranslation`, and `composeSeamStripPngBytes`. Maps split vertical-strip bubbles to one logical translation with two clipped fragments via `mapStripBoxToSourceSegment` and suppresses duplicate partial page detections.
   - [order.ts](../../packages/shared/src/pipeline/order.ts): `sortRegionsInReadingOrder` implementing recursive XY-cut panel-aware ordering (`rtl`, `ltr`, `vertical-strip`), page/panel direction overrides, `explicitOrder` / `readingOrderOverride`, and deterministic tie-breakers.
2. **Text Fitting, Shared Render Plan, and Experimental Direct Vision (`@manglify/shared/layout`, `@manglify/shared/ai`)**:
   - [fit.ts](../../packages/shared/src/layout/fit.ts): `createCanvasTextMeasurer`, `createFallbackTextMeasurer`, `wrapTextToWidth` (word-boundary wrap + hyphenation/char-wrap fallback), `fitTextToRegion` (binary search within `[minFontSizePx, maxFontSizePx]`, switching to expandable caption on overflow or missing `innerBox`).
   - [render-plan.ts](../../packages/shared/src/layout/render-plan.ts): `computeContainedContentRect` (letterboxing + scale), `computeContrastingInkHex`, `buildPageRenderPlan` (emitting `PageRenderPlan` with bubble fills only for verified interiors, non-destructive captions for unboxed/overflow regions, seam `clipRectPx`, and strict original artwork preservation for failed/unconfirmed lines), and `renderPlanToCanvas`.
   - [vision.ts](../../packages/shared/src/ai/vision.ts): `translateWithDirectVision` and `inspectVisionImageBounds` enforcing `allowVision: true` consent, `capabilities.imageInput === "verified"`, bounded byte/pixel headers before fetch, off-page normalized geometry rejection, crop-to-source mapping, single-region transcript fallback, full-page geometry review flagging, zero fallback forwarding, and explicit `experimental: true` metadata.
3. **Local Browser Integration Harness (`@manglify/demo`)**:
   - [apps/demo/](../../apps/demo/package.json), [index.html](../../apps/demo/index.html), [styles.css](../../apps/demo/src/styles.css), [main.ts](../../apps/demo/src/main.ts), [state.ts](../../apps/demo/src/state.ts), [canvas-helper.ts](../../apps/demo/src/canvas-helper.ts), [seam-helper.ts](../../apps/demo/src/seam-helper.ts).
   - Offline bundled Comic Neue font with automatic `document.fonts.ready` recomputation from fallback metrics to real Canvas metrics.
   - Single-image and multi-image SEAM file picker, drag/keyboard region crop selector, network & endpoint settings with memory-only `OriginBoundCredentialStore`, explicit consent checkboxes, progress/cancel controls, persistent and hold-to-compare switches (zero network calls), inspect/edit panel (OCR text edit reusing cached OCR, manual English edit, single-region retry preserving neighbors, undo/redo history, reading order nudge), resize-responsive shared render plan overlays, and full-resolution Canvas PNG preview/export.
4. **CI Updates**:
   - [.github/workflows/ci.yml](../../.github/workflows/ci.yml) updated to verify `./pipeline` and `./layout` ESM exports, build `@manglify/demo`, and install Chromium + run `pnpm --filter @manglify/demo test:e2e`.

## Verification Gate Output

All commands below were executed from repository root `C:\Users\prana\Downloads\coding\Manglify` after final code edits with exit code `0`:

| Command | Outcome | Observed Summary |
| --- | --- | --- |
| `pnpm install --frozen-lockfile` | **Passed** (`58ms`) | Supply-chain policy check passed; lockfile synchronized with `@manglify/demo`. |
| `pnpm contracts:check` | **Passed** | `contracts:check passed (9 schemas, 11 valid fixtures, 12 invalid fixtures).` |
| `pnpm typecheck` | **Passed** (`1.37s`) | `@manglify/shared` (`types: []` browser-only + test tsconfig) and `@manglify/demo` typechecks passed. |
| `pnpm lint` | **Passed** (`53ms`) | `biome check .`: **87 files checked**, 0 errors, 0 warnings. |
| `pnpm --filter @manglify/shared test` | **Passed** (`769ms`) | Vitest `5.1.2`: **7 test files, 59 tests passed** (`contracts`: 10, `provider`: 13, `cache`: 13, `page`: 6, `seams`: 5, `layout`: 6, `vision`: 6). |
| `pnpm --filter @manglify/demo build` | **Passed** (`240ms`) | Built `apps/demo/dist/` with bundled `.woff2`/`.woff` Comic Neue fonts (zero external font URLs). |
| `pnpm --filter @manglify/demo test:e2e` | **Passed** (`6.8s`) | Playwright Chromium: **4 / 4 E2E tests passed** covering end-to-end translate, resize recompute, Canvas export, undo/redo, single-region retry, cached OCR edit, zero-network compare, late/stale response + manual-edit precedence, disabled consent (`0` requests), crop-only dimensions (`400x480` out of `800x1200`), and cancel abort. |
| `pnpm build` | **Passed** (`752ms`) | Built `@manglify/shared` and `@manglify/demo` cleanly via Turborepo. |
| Node ESM export smoke check | **Passed** | Imported `.`, `./contracts`, `./ai`, `./cache`, `./pipeline`, `./layout` (`125` root, `18` pipeline, `13` layout exports). |
| `pnpm --filter @manglify/demo run verify:worker` | **Passed** (`22s`) | Real Phase 2 `uvicorn` CPU worker (`http://127.0.0.1:8000`) + Vite dev server + loopback mock LLM (`http://127.0.0.1:64522/v1`) in Chromium across all 8 Phase 0 synthetic fixtures + edit/retry/consent checks (`12` real worker OCR calls, `9` mock LLM calls). |
| `uv run --project services/ai-worker pytest services/ai-worker/tests -v` | **Passed** (`20.51s`) | Worker suite unchanged and green: **20 / 20 passed**. |

## Real Phase 2 Worker + Chromium Browser Integration Results

Executed via [verify-real-worker.mjs](../../apps/demo/scripts/verify-real-worker.mjs) against `services/ai-worker` (`device="cpu"`, `pipelineVersion="2.0.0"`) and a local loopback mock OpenAI-compatible `/v1/chat/completions` endpoint returning fixture-aligned English strings:

| Fixture (`ID`) | Overlays Rendered | Worker `/api/v1/ocr` Calls | Loopback Mock LLM Calls | Browser E2E Time (ms) | Placement & Behavior vs Phase 2 / Phase 0 Baseline |
| --- | --- | --- | --- | --- | --- |
| `JA_PAGE` (`JA`) | `2` (`bubble`) | `1` | `1` | `5,185` *(cold ONNX load)* | RTL reading order verified (`x_0 > x_1`); both enclosed bubbles rendered cleanly in `bubble` mode. |
| `JA_PAGE` (OCR edit) | `2` (`bubble`) | **`0`** *(cache hit)* | `1` | — | Editing OCR text reused cached OCR (`0` new worker calls) and updated only the edited bubble via `retryRegion`. |
| `JA_PAGE` (region retry) | `2` (`bubble`) | **`0`** *(cache hit)* | `1` | — | Retrying region 2 preserved neighboring region 1's translated text identically. |
| `JA_PAGE` (consent off) | `0` | **`0`** | **`0`** | — | Disabling consent produced `failed` policy status, `0` outbound requests, and left original pixels completely visible. |
| `KO_STRIP` (`KO`) | `4` (`bubble`) | `1` | `1` | `1,651` | 4 top-to-bottom bubble overlays across the 1400 px tile seam (`y` strictly non-decreasing), matching Phase 2/0 grouping. |
| `ZHS_PAGE` (`ZHS`) | `2` (`bubble`) | `1` | `1` | `808` | 2 LTR enclosed bubble overlays matching Phase 2/0 regions. |
| `ZHT_PAGE` (`ZHT`) | `2` (`bubble`) | `1` | `1` | `781` | 2 LTR enclosed bubble overlays matching Phase 2/0 regions. |
| `SEAM_POSITIVE` (`SEAM`) | `2` clipped (`bubble`) | `3` *(top, bot, 480 px strip)* | **`1`** *(1 logical line)* | `1,334` | **Resolved Phase 2 page-only seam gap** (`grouping_errors: 1 -> 0`): 1 logical translation (`"오늘밤에 출발한다!"`) mapped to 2 clipped overlays (`data-clipped="true"`, shared `data-seam-logical-id`) across both files. |
| `SEAM_NEGATIVE` (`SEAM`) | `2` (`bubble`) | `3` | **`1`** *(2 distinct lines)* | `1,071` | 2 separate translations kept distinct (`0` clipped/merged seam overlays), matching Phase 0 baseline. |
| `ART_SCENE` (`ART`) | `2` (`caption`) | `1` | `1` | `1,060` | Both unboxed narration (`夜が明ける`) and SFX (`ドゴォッ`) rendered in non-destructive `caption` mode with zero opaque bubble fill over artwork. |
| `ART_BLANK` (`ART`) | `0` | `1` | **`0`** | `373` | Zero overlays and zero LLM requests; blank page untouched. |

## Caveats and Deferred Verification

1. **Loopback mock LLM vs live local / cloud endpoints**: In this environment no Ollama, LM Studio, or cloud provider API key is configured. Browser integration therefore verified the exact OpenAI-compatible HTTP `/v1/chat/completions` wire protocol against a local loopback mock server (`127.0.0.1`), while approved cloud text routes and live local Ollama/LM Studio models remain unverified live (mock protocol behavior is not equivalent to live model translation quality).
2. **Direct vision remains `experimental: true`**: `packages/shared/src/ai/vision.ts` and the demo toggle enforce destination approval, `allowVision: true` consent, `imageInput === "verified"` probing, bounded payloads, off-page box rejection, and zero fallback forwarding under Vitest mocks; direct vision stays explicitly marked `experimental: true` until a live vision model passes placement review.
3. **Phase 2 `segmenter.py` `innerBox` offset on `SEAM_POSITIVE`**: Using `DEFAULT_SEAM_BAND_HEIGHT_PX = 480` enabled the unmodified Phase 2 worker to recognize the cross-file `SEAM_POSITIVE` balloon as one enclosed speech group (`오늘밤에 출발한다!`, `fillHex: #FFFFFF`), though Phase 2's `_max_inscribed_rect` placed `innerBox` slightly right of center inside the wide balloon (`x=0.610`) due to the multi-line text cutout; this Phase 2 segmentation heuristic can be refined independently in Phase 6 without changing the Phase 3 seam/render contracts.
4. **Real manga/webtoon pages & Linux CI execution**: Validation used the Phase 0 synthetic fixtures under [manifest.json](../../experiments/feasibility/fixtures/manifest.json); real screentoned manga pages and GitHub Actions `ubuntu-latest` CI execution remain pending push/user samples.
