# Phase 6 Verification Results — Quality and Performance

**Status:** All automated Phase 6 code deliverables, shared/client unit & integration tests, Python worker inpainting tests, cross-client benchmark suite, builds, lint (`0` errors, `0` warnings), Firefox `web-ext lint`, Chromium Playwright E2E gates, and a live OpenAI-compatible cloud text endpoint smoke test **passed** on Windows 11 (`v26.12.1`, Python `3.11.18`). Real private manga samples (`experiments/feasibility/private/`), live local LLM (Ollama/LM Studio) & live RTX 2050 CUDA inpainting profiling, and cross-browser/mobile targets (Desktop Firefox, Firefox Android, iOS Safari) remain **skipped/blocked** (see [Skipped, Blocked & Unverified Caveats](#skipped-blocked--unverified-caveats)).

See [PLAN.md](../../PLAN.md), [Phase 6 plan](../phases/phase-06-optimization.md), [Phase 0 results](phase-00.md), [Testing](../TESTING.md), [AI Providers](../AI_PROVIDERS.md), [OCR Pipeline](../OCR_PIPELINE.md), [Security](../SECURITY.md), and [Privacy](../PRIVACY.md).

## Environment & Toolchain

| Component | Measured Value |
| --- | --- |
| OS | Microsoft Windows 11 (`10.0.26300`, x64) |
| Node.js / pnpm | `v26.12.1` / `12.21.0` |
| Python / `uv` | Python `3.11.18` (`services/ai-worker/.venv`), `pytest 9.2.0`, `ruff`, `opencv-python-headless`, `pillow`, `numpy`, `psutil` |
| JS Tooling | Turborepo `2.11.14`, TypeScript `7.0.2`, Biome `2.6.11`, Vitest `5.1.2`, Playwright `1.66.0` (Chromium), WXT `0.21.5`, Next.js `16.5.1` |
| Hardware / GPU note | Node benchmark harness ran CPU-only (`peakVramMb = 0`); RTX 2050 (4096 MiB VRAM) live OCR baseline remains recorded in [phase-00.md](phase-00.md). |

## Implemented Deliverables

1. **Deterministic Context Windowing & Cancellation (`packages/shared`):**
   - [context.ts](../../packages/shared/src/pipeline/context.ts) (`ChapterContextManager`) tracks accepted pages by `(chapterId, tabId)` scope, restricts context strictly to preceding accepted pages (`<= 3` prior pages, `<= 600` estimated tokens, trimmed downward to `modelMaxInputTokens - reservedOverheadTokens`), never synthesizes missing pages on jumps, resets on chapter/file/tab changes, recomputes dependent translation keys after earlier edits (`getDependentPages`, `recomputeDependentTranslationKey`), and preserves explicit `manualOverride` lines across machine reconciliations (`reconcileMachineTranslation`).
   - [queue.ts](../../packages/shared/src/pipeline/queue.ts) (`BoundedPageQueue`) prioritizes visible pages, enforces opt-in neighbor prefetch capped at `<= 2` neighbors (`maxPrefetchNeighbors <= 2`, default disabled), bounds parallel OCR (`maxOcrConcurrency`), serializes context-dependent translation in reading order, deduplicates identical in-flight work, aborts/skips superseded work on `jumpToPage` / `switchChapter` / `changeSource` / `cancelAll`, blocks late renders/context commits, and tracks `providerAcceptedCalls` separately from `skippedBeforeStart` and `abortedInFlight`.
   - Verified in [context.test.ts](../../packages/shared/tests/context.test.ts) (4 tests) and [queue.test.ts](../../packages/shared/tests/queue.test.ts) (3 tests).

2. **Cross-Client Redacted Transfer, 3-Way SFX, Suggestions, History, Metrics & Recovery:**
   - **Extension transfer & local glossaries:** [permissions.ts](../../apps/extension/src/permissions.ts), [jobs.ts](../../apps/extension/src/jobs.ts), [protocol.ts](../../apps/extension/src/protocol.ts), and [App.tsx](../../apps/extension/entrypoints/options/App.tsx) wire `@manglify/shared/ai`'s `exportRedactedTransferPayload` and `parseAndReviewTransferPayload`, add persisted local glossaries, enforce explicit review confirmation before applying imports, reset all destination consents on import, and keep secrets/tokens/headers/history/consents out of exported payloads. Verified round-trip `Web <-> Extension` in [phase6.test.ts](../../apps/web/tests/phase6.test.ts) and [phase6.test.ts](../../apps/extension/tests/phase6.test.ts).
   - **Three-way SFX preference (`"preserve" | "caption" | "clean-and-replace"`, default `"preserve"`):** Implemented in [render-plan.ts](../../packages/shared/src/layout/render-plan.ts) (`SfxPreference`, `DEFAULT_SFX_PREFERENCE`), extension ([permissions.ts](../../apps/extension/src/permissions.ts), [overlay.tsx](../../apps/extension/src/overlay.tsx), [content/index.tsx](../../apps/extension/entrypoints/content/index.tsx)), and web ([settings.ts](../../apps/web/src/lib/settings.ts), [export.ts](../../apps/web/src/lib/export.ts), [settings/page.tsx](../../apps/web/src/app/settings/page.tsx), [reader/page.tsx](../../apps/web/src/app/reader/page.tsx), [studio/page.tsx](../../apps/web/src/app/studio/page.tsx)).
   - **Opt-in cropped inpainting (`services/ai-worker`):** [cleaner.py](../../services/ai-worker/app/pipeline/cleaner.py), [ocr.py](../../services/ai-worker/app/pipeline/ocr.py), [main.py](../../services/ai-worker/app/main.py), and [settings.py](../../services/ai-worker/app/settings.py) implement opt-in (`enable_inpainting=False` default, `cleaning="inpaint"`) OpenCV Telea padded-crop stroke-mask inpainting with zero runtime downloads, protected outer border, memory headroom guard (`inpaint_min_free_memory_mb`), bounded decoded patch dimensions (`inpaint_max_patch_dim` & `MAX_PATCH_PIXELS`), `cancel_event` checks, accurate `/health.inpainting` reporting, and zero disk/cache retention (`OcrRecord` omits `patches`). Verified by 6 tests in [test_inpaint.py](../../services/ai-worker/tests/test_inpaint.py).
   - **Reviewed name suggestions, optional reading history, and per-chapter metrics:** Implemented in [suggestions.ts](../../packages/shared/src/pipeline/suggestions.ts) and [metrics.ts](../../packages/shared/src/pipeline/metrics.ts), wired into both Web ([glossaries.ts](../../apps/web/src/lib/glossaries.ts), [web-db.ts](../../apps/web/src/lib/web-db.ts), [workspace-context.tsx](../../apps/web/src/lib/workspace-context.tsx), [privacy/page.tsx](../../apps/web/src/app/privacy/page.tsx)) and Extension ([permissions.ts](../../apps/extension/src/permissions.ts), [jobs.ts](../../apps/extension/src/jobs.ts), [App.tsx](../../apps/extension/entrypoints/options/App.tsx)), keeping history off by default, requiring explicit consent for any model-assisted suggestions, requiring manual review before glossary insertion, sanitizing URLs/tokens/secrets out of labels (`sanitizeOpaqueLabel`), and providing independent delete/reset controls. Verified in [suggestions-metrics.test.ts](../../packages/shared/tests/suggestions-metrics.test.ts).
   - **Recovery, refusal & sequential parameter fallback:** [client.ts](../../packages/shared/src/ai/client.ts) and [recovery.test.ts](../../packages/shared/tests/recovery.test.ts) (9 tests) verify partial replies, mature fictional dialogue without false refusal, page-level refusal marking all lines `"refused"` without blaming one bubble, HTTP 429 `Retry-After`, timeout, 5xx outage, unavailable local service, explicit pair+trigger fallback consent routing with per-line provenance, and sequential stripping of unsupported optional parameters + `response_format` in `jsonMode: "auto"`.
   - **Web seam pipeline fix:** [reader-pipeline.ts](../../apps/web/src/lib/reader-pipeline.ts) now forwards `providerContext.fetchImpl` to `getOrRequestCachedOcr` inside `runWebSeamPairTranslation` (previously passed `undefined`) and accepts an optional `composeStripBytes` hook for headless/Node verification without DOM canvas. [web-db.ts](../../apps/web/src/lib/web-db.ts) accepts an optional `CacheStoreAdapter` for deterministic Node/test runs.
   - **Orchestrator review hardening:**
     - Fixed source-file replacement override isolation in [context.ts](../../packages/shared/src/pipeline/context.ts) (`acceptPage`) so replacing a page with a different `sourceId` resets chapter context without leaking prior-file manual overrides (regression test in [context.test.ts](../../packages/shared/tests/context.test.ts)).
     - Fixed Canvas export rendering of `clean-and-replace` transient inpaint patches in [export.ts](../../apps/web/src/lib/export.ts) and [render-plan.ts](../../packages/shared/src/layout/render-plan.ts) by passing decoded `patchImages` directly into `renderPlanToCanvas` (preventing a dark caption box from overwriting the inpainted patch) and enforcing `#F8FAFC` fallback ink when no decoded patch is supplied (regression test in [layout.test.ts](../../packages/shared/tests/layout.test.ts)).
     - Reset extension `ChapterContextManager` state on tab navigation (`onTabUpdated`), re-activation (`activateTab`), tab close (`onTabRemoved`), and `clearData("history" | "all")` in [jobs.ts](../../apps/extension/src/jobs.ts), and passed `session.origin` directly into `recordChapterMetricSample` so `sanitizeOpaqueLabel` hashes the origin without persisting hostnames or URLs in diagnostics (regression test in [apps/extension/tests/phase6.test.ts](../../apps/extension/tests/phase6.test.ts)).
     - Resolved all 49 Biome lint warnings and 7 infos across [run.ts](../../scripts/benchmark/run.ts), [queue.ts](../../packages/shared/src/pipeline/queue.ts), [PageStage.tsx](../../apps/web/src/components/PageStage.tsx), and Phase 6 test suites.

## Verification Gate Commands & Observed Results

All commands below ran from the repository root after the final code edit:

| Command | Outcome | Observed Output / Notes |
| --- | --- | --- |
| `pnpm install --frozen-lockfile` | Passed | 5 workspace projects verified; lockfile up to date (`69ms`) |
| `pnpm contracts:check` | Passed | `contracts:check passed (9 schemas, 11 valid fixtures, 12 invalid fixtures).` |
| `pnpm typecheck` | Passed | 5/5 Turbo tasks (`@manglify/shared`, `@manglify/extension`, `@manglify/demo`, `@manglify/web` `next typegen && tsc --noEmit`) in `2.738s` |
| `pnpm lint` | Passed | `biome check .` checked `157` files (`0` errors, `0` warnings, `0` infos) |
| `pnpm test` | Passed | `124` tests across `21` files: `@manglify/shared` 12 files / 83 tests (`context` 4, `queue` 3, `recovery` 9, `suggestions-metrics` 3, `layout` 7, `transfer` 4, `seams` 5, `page` 6, `provider` 13, `vision` 6, `cache` 13, `contracts` 10); `@manglify/extension` 5 files / 25 tests (`phase6` 4); `@manglify/web` 4 files / 16 tests (`phase6` 3) |
| `pnpm build` | Passed | 4/4 Turbo tasks: `@manglify/shared` tsc, `@manglify/demo` Vite, `@manglify/web` Next.js 16.5.1 (7 static routes), `@manglify/extension` `chrome-mv3` + `firefox-mv3` |
| `uv run --project services/ai-worker ruff check services/ai-worker` | Passed | `All checks passed!` |
| `uv run --project services/ai-worker pytest services/ai-worker/tests -v` | Passed | `26 passed` (including `6/6` in [test_inpaint.py](../../services/ai-worker/tests/test_inpaint.py)) |
| `pnpm benchmark` | Passed | Ran [scripts/benchmark/run.ts](../../scripts/benchmark/run.ts) against [manifest.json](../../experiments/feasibility/fixtures/manifest.json); wrote gitignored `.benchmark-output/phase-06-report.json` |
| `pnpm --filter @manglify/extension lint:firefox` | Passed | `web-ext lint --source-dir=.output/firefox-mv3`: `0` errors, `0` notices, `6` warnings (Vite/React runtime bundle strings) |
| `pnpm --filter @manglify/demo test:e2e` | Passed | Playwright Chromium: `4 passed (5.9s)` |
| `pnpm --filter @manglify/extension test:e2e` | Passed | Playwright Chromium MV3: `1 passed (3.7s)` |
| `pnpm --filter @manglify/web test:e2e` | Passed | Playwright Chromium: `3 passed (8.9s)` ([studio.spec.ts](../../apps/web/tests/studio.spec.ts)) |
| Live cloud text endpoint smoke (`@manglify/shared/ai`) | Passed | Verified `testConnection` (`ok: true`, `1972.5 ms`) and `translatePageWithDiagnostics` (`1725.3 ms`, `1` attempt, `2/2` synthetic `JA_PAGE` lines matched by ID, `0` failures, `0` stripped params, `807` total tokens, `costEstimate: "unavailable"`) against `https://api.xkiro.com` (`deepseek/deepseek-v4.1-flash-free`); credentials read strictly from gitignored `.env` and never logged. |

## Benchmark Measurements (`pnpm benchmark`) vs Phase 0 Baseline

Both clients (`@manglify/web` via `runWebPageTranslation` + `WebWorkspaceDatabase`/`MemoryCacheStore` + `buildStudioPageRenderPlan`, and `@manglify/extension` via `BackgroundOrchestrator.startTranslationJob` + `PermissionRegistry` + `MemoryCacheStore` + `buildPageRenderPlan`) were benchmarked across all 8 Phase 0 synthetic fixtures (10 pages, 15 non-blank regions, 11 groups):

| Client | Scenario | Pages | CER | P / R | Group Align | Meaning ID Parity | Fit Rate | OCR Hits / Misses | TR Hits / Misses | Tokens | Retries | Total (ms) | Warm Median / p95 (n=200) | Process RSS (MiB) |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `web` | `cache-off` | 10 | `0.0000` | `1.0` / `1.0` | `1.0000` | `1.0000` | `1.0000` | `0 / 10` | `0 / 10` | `906` | `0` | `33.34` | — | `92.20` |
| `extension` | `cache-off` | 10 | `0.0000` | `1.0` / `1.0` | `1.0000` | `1.0000` | `1.0000` | `0 / 10` | `0 / 10` | `906` | `0` | `5.67` | — | `92.65` |
| `web` | `cold` | 10 | `0.0000` | `1.0` / `1.0` | `1.0000` | `1.0000` | `1.0000` | `0 / 10` | `0 / 10` | `906` | `1` | `4.74` | — | `97.71` |
| `extension` | `cold` | 10 | `0.0000` | `1.0` / `1.0` | `1.0000` | `1.0000` | `1.0000` | `0 / 10` | `0 / 10` | `906` | `1` | `4.66` | — | `98.84` |
| `web` | `warm` | 10 | `0.0000` | `1.0` / `1.0` | `1.0000` | `1.0000` | `1.0000` | `10 / 0` | `0 / 10` | `906` | `0` | `3.30` | `0.725 ms` / `1.097 ms` | `113.41` |
| `extension` | `warm` | 10 | `0.0000` | `1.0` / `1.0` | `1.0000` | `1.0000` | `1.0000` | `10 / 0` | `0 / 10` | `906` | `0` | `2.38` | `1.372 ms` / `1.851 ms` | `118.07` |
| `web` | `cached` | 10 | `0.0000` | `1.0` / `1.0` | `1.0000` | `1.0000` | `1.0000` | `10 / 0` | `9 / 1` *(ART_BLANK)* | `0` | `0` | `0.66` | — | `118.07` |
| `extension` | `cached` | 10 | `0.0000` | `1.0` / `1.0` | `1.0000` | `1.0000` | `1.0000` | `10 / 0` | `9 / 1` *(ART_BLANK)* | `0` | `0` | `0.64` | — | `118.44` |

### Stress, Security, Context, and ORDER / SEAM / ART Cross-Client Verification

- **40-image mobile chapter (`BoundedPageWindow` + `BoundedPageQueue` jump `1 -> 10`):**
  - Web object URL window (`neighborRadius = 2`): `peakActiveObjectUrls = 5`, `createdObjectUrls = 17`, `revokedObjectUrls = 17` after `dispose()` (`3` active at final index `39`).
  - Queue cancellation across both clients: `39` enqueued -> `36` skipped before start (`skippedBeforeStart = 36`), `2` in-flight aborted (`abortedInFlight = 2`), `startedOcr = 3`, `providerAcceptedCalls = 2`, `committedToContext = 1` (only page `10` committed; `0` failures).
- **Local-only network isolation:** Attempting a cloud provider under `network = "local-only"` rejected cleanly at policy check in both Web (`webPolicyRejected = true`) and Extension (`extensionPolicyRejected = true`) with `externalRequestsAttempted = 0`.
- **Context key authority & patch hygiene:** Reusing the same image under different prior-page context hit OCR cache (`sameOcrKeyReused = true`), produced distinct `translationKey`s (`translationKeysDistinct = true`), missed translation cache (`translationCacheHitOnChangedContext = false`), never reused stale text (`staleTextReused = false`), and `OcrRecord` cache entries retained zero image patches (`ocrRecordRetainsPatches = false`).
- **ORDER (3-page pronoun + repeated-term + edit sequence):** Both Web and Extension recomputed dependent pages `[1, 2]` after editing page `0` (`staleTranslationOrCacheHit = false`), preserved page `0`'s manual override (`manualOverridePreserved = true`), and kept RTL panel reading order (`rtlOrderMatched = true`).
- **SEAM (`SEAM_POSITIVE` & `SEAM_NEGATIVE` + page-only isolation):** Web (`runWebSeamPairTranslation`) and Extension (`authorizeAndPlanNeighborSeam` + `assembleSeamTranslation`) merged `SEAM_POSITIVE` (`1`) and kept `SEAM_NEGATIVE` separate (`0`), while page-only mode made `1` OCR call (`webPageOnlyOcrCalls = 1`, `extSeamPageOnlyBlocked = true`).
- **ART (`ART_SCENE` & `ART_BLANK`):** Both clients left SFX untouched under `"preserve"` (`preserveOriginal = true`), placed non-destructive `"caption"` (`fillHex = null`), fell back safely from `"clean-and-replace"` when no patch/solid fill existed (`mode = "caption"`), and kept `ART_BLANK` at `0` overlay items.

### Comparison vs Phase 0 Thresholds & Deviations

- **Accuracy comparison (`Phase 0` vs `Phase 6`):**
  - Phase 0 baseline ONNX runs on CPU/RTX 2050 recorded `CER = 0.1056` (JA punctuation `!` vs `！`), `0.0469` (KO), `0.0000` (ZHS/ZHT/SEAM), `ART_SCENE` precision `0.3333` -> `1.0000` after Phase 2 textness filtering (`services/ai-worker/tests/test_regions.py::test_real_detector_precision_and_seam_grouping_on_phase0_fixtures` passed in `pytest`), and recall `1.0000`.
  - Deviation in `pnpm benchmark`: Node benchmark harness replays Phase 0 manifest OCR ground-truth bubbles and mock provider replies (`CER = 0.0000`, `precision = 1.0`, `recall = 1.0`) to isolate TypeScript client orchestration, caching, layout fitting (`fitRate = 1.0`), token usage (`906` cold/warm -> `0` cached), and cancellation overhead (`< 2 ms` per page warm orchestration/layout).
- **Latency & memory comparison:**
  - Phase 0 measured warm ONNX worker latencies of `272–939 ms`/page on CPU (`772.53 MiB` peak RSS) and `190–469 ms`/page (`842.27 ms` 2-tile KO strip) on RTX 2050 CUDA (`1,613 MiB` peak VRAM).
  - Phase 6 client orchestration + layout fitting adds `0.725 ms` median / `1.097 ms` p95 (`web`) and `1.372 ms` median / `1.851 ms` p95 (`extension`) in Node (`92.2–118.4 MiB` RSS, `0` extra GPU memory in default `"solid"`/`"preserve"` mode).
  - Phase 6 opt-in cropped OpenCV Telea inpainting runs strictly on CPU within small padded stroke crops without adding any neural model weights to the `1,613 MiB` / `4,096 MiB` RTX 2050 VRAM budget, and aborts cleanly to `None` when `free_memory < min_free_memory_mb` (`256 MiB` default).

### Unsupported Quality Settings & Verified Fallbacks

1. **Unsupported `optionalParameters` and `response_format` (`jsonMode: "auto"`):**
   - Verified in both `recovery.test.ts` (Test 9) and `pnpm benchmark` (`unsupportedQualityFallbacks`): when an endpoint rejects `top_p` and then `response_format` with HTTP `400`, `translatePageWithDiagnostics` strips `["top_p", "response_format"]` sequentially and recovers (`recoveredLines = 1`, `failures = 0`).
2. **Quality preset context ceiling (`quality: "quality"`):**
   - `QUALITY_PRESETS.quality` specifies `contextWindowPages: 6` (`maxInputTokens: 8192`), which `ChapterContextManager` deterministically caps at `<= 3` prior pages and `<= 600` estimated tokens (further trimmed to `modelMaxInputTokens - reservedOverheadTokens` on smaller local models).
3. **Unavailable worker inpainting or low memory (`sfxPreference: "clean-and-replace"`):**
   - When the worker runs with default `enable_inpainting=False` (`/health.inpainting === false`), low free memory, or unenclosed non-solid SFX, `buildPageRenderPlan` / `buildStudioPageRenderPlan` safely falls back to `"caption"` (`fillHex = null`) or `"preserve"` (`sfxCleanFallback`) without obscuring artwork or throwing.

## Skipped, Blocked & Unverified Caveats

1. **Private / real manga & webtoon samples (`experiments/feasibility/private/`):** Not present in workspace (`privateSamples.skipped = true`). Real screentones, stylized hand-lettered SFX, and live Telea inpainting visual quality on real scans remain unverified until user-authorized samples are tested.
2. **Live GPU worker + live local LLM endpoints:** No live RTX 2050 CUDA worker run with `enable_inpainting=True` or live local Ollama/LM Studio server was executed in Phase 6 (`gpuStatus: "cpu-only-harness"`). (A sanitized live OpenAI-compatible cloud text smoke test against `https://api.xkiro.com` / `deepseek/deepseek-v4.1-flash-free` passed; live vision endpoint testing remains unexecuted.)
3. **Non-Chromium browsers & mobile devices (inherited Phase 4 & 5 caveats):** Desktop Firefox, Firefox Android (`adb`), and iOS Safari were not installed or executed on this Windows host (only `web-ext lint` for `firefox-mv3` and Playwright Chromium ran).
