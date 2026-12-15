# Phase 5 Verification Results — Web Reader and Editor

**Status:** Blocked on multi-browser and mobile device targets (core implementation and automated Chromium/workspace gates pass).

See [PLAN.md](../../PLAN.md), [Phase 5 plan](../phases/phase-05-web-app.md), [Testing](../TESTING.md), [API Contracts](../API_CONTRACTS.md), [Security](../SECURITY.md), [Privacy](../PRIVACY.md), and [UI/UX](../UI_UX.md).

## Environment & Toolchain

- **OS:** Microsoft Windows (`10.0.26300`)
- **Node.js / pnpm:** `v26.12.1` / `12.21.0`
- **Build & QA:** Turborepo `2.11.14`, Biome `2.6.11`, Vitest `5.1.2`, Playwright Test `1.66.0` (bundled headless Chromium)
- **Web Stack:** Next.js `16.5.1` (App Router + Turbopack), React `19.3.1`, Tailwind CSS `4.3.5`, `@fontsource/comic-neue` `5.3.1`, `fflate` `0.8.4`

## Implemented Deliverables

1. **Shared redacted transfer serializer (`@manglify/shared`):**
   - Added [transfer.ts](../../packages/shared/src/ai/transfer.ts) re-exported from `@manglify/shared` and `@manglify/shared/ai`.
   - `exportRedactedTransferPayload` and `buildRedactedTransferPayload` export versioned JSON (`manglify-settings-transfer`, v1) containing sanitized provider/worker configs, translation prompt/quality/network preferences, and `SeriesGlossary[]` while stripping API keys, worker auth tokens, custom headers, cookies, reading history, and consent grants.
   - `parseAndReviewTransferPayload` recursively rejects secret/credential/header/consent fields, rejects embedded URL credentials or disallowed schemes, validates schemas strictly, produces a destination review summary, and resets consent flags on import (`TransferValidationError`).
   - Added unit coverage in [transfer.test.ts](../../packages/shared/tests/transfer.test.ts).

2. **Web reader, studio & local intake (`apps/web/` as `@manglify/web`):**
   - **Intake & bounded unpacking:** [archive-core.ts](../../apps/web/src/lib/archive-core.ts), [archive.ts](../../apps/web/src/lib/archive.ts), and Web Worker [unpack.ts](../../apps/web/src/workers/unpack.ts) handle JPEG, PNG, WebP, supported AVIF images, folder uploads (`webkitdirectory`), and ZIP/CBZ archives strictly in the browser. Enforces natural page ordering, duplicate entry rejection, zip-slip path rejection, nested archive rejection, non-raster/active payload rejection, explicit `unsupported_cbr` format notice with conversion guidance (no unrar/CBR decoder bundled), `MAX_ARCHIVE_ENTRIES` (`500`), `MAX_ARCHIVE_EXPANDED_BYTES` (`256 MiB`), pre-allocation image header checks against `MAX_DECODED_IMAGE_PIXELS` (`32,000,000` px), and `BoundedPageWindow` URL/buffer cleanup.
   - **App Router routes:**
     - `/` ([page.tsx](../../apps/web/src/app/page.tsx)) — Dropzone, image/CBZ/ZIP & folder pickers, format support/limits summary, CBR notice, and extension pairing notes.
     - `/reader` ([reader/page.tsx](../../apps/web/src/app/reader/page.tsx)) — Single page, RTL spread, and gapless vertical strip with cross-file seam joining (`@manglify/shared/pipeline`), region/page/chapter translation scopes, keyboard & touch navigation, progress indicators, SFX toggle, zero-network compare switch + hold-to-compare, and single-region retry.
     - `/studio` ([studio/page.tsx](../../apps/web/src/app/studio/page.tsx) & [export.ts](../../apps/web/src/lib/export.ts)) — Uses `@manglify/shared/layout` (`buildPageRenderPlan` / `renderPlanToCanvas` after `document.fonts.ready` with bundled Comic Neue), source/translation/region/style editing, undo/redo, split-seam clipping (`clipRectPx`), expired temporary patch caption fallback & authorized regeneration before export, and bounded-memory PNG, WebP, or streamed CBZ export honoring `AbortSignal`.
     - `/glossaries` ([glossaries/page.tsx](../../apps/web/src/app/glossaries/page.tsx) & [glossaries.ts](../../apps/web/src/lib/glossaries.ts)) — Local series terms, aliases, register/tone, notes, and proposed term review persisted in IndexedDB; edits bump translation cache keys while keeping OCR cache hits.
     - `/settings` ([settings/page.tsx](../../apps/web/src/app/settings/page.tsx) & [settings.ts](../../apps/web/src/lib/settings.ts)) — Worker & provider setup with `OriginBoundCredentialStore` (memory-only default; endpoint origin change clears key binding and consent), manual model entry + model fetch + `testConnection`, network mode (`local-only` / `paired` / `online`), cache controls, mixed-content HTTPS-to-LAN actionable setup guidance without lowering browser protections, and redacted export + explicit review import.
     - `/privacy` ([privacy/page.tsx](../../apps/web/src/app/privacy/page.tsx) & [web-db.ts](../../apps/web/src/lib/web-db.ts)) — Manglify vs provider disclosures, reselection requirement note for local chapters, and independent clear controls over IndexedDB namespaces `manglify-web-store` (`IndexedDbCacheStore`) and `manglify-web-workspace`.

   - **Orchestrator review hardening:**
     - Added vertical-strip `IntersectionObserver` tracking in [reader/page.tsx](../../apps/web/src/app/reader/page.tsx) so scrolling through multi-page strips advances `BoundedPageWindow` automatically and releases off-screen object URLs.
     - Returned fresh regenerated regions from `regenerateExpiredPatches` in [workspace-context.tsx](../../apps/web/src/lib/workspace-context.tsx) so single-page and CBZ exports in [studio/page.tsx](../../apps/web/src/app/studio/page.tsx) never read stale React state closures, and ensured [export.ts](../../apps/web/src/lib/export.ts) always falls back to non-destructive caption rendering whenever a patch is expired until regenerated.
     - Reconciled live manual edits after async `runWebSeamPairTranslation` completion in [workspace-context.tsx](../../apps/web/src/lib/workspace-context.tsx), normalized Windows backslash folder paths in [archive.ts](../../apps/web/src/lib/archive.ts), unified alias note formatting in `serializeGlossariesForTransfer` ([web-db.ts](../../apps/web/src/lib/web-db.ts)), fixed an optimistic-checkbox reload race in extension [options/App.tsx](../../apps/extension/entrypoints/options/App.tsx) surfaced during regression testing, and added unit coverage in [export.test.ts](../../apps/web/tests/export.test.ts).

## Observed Verification Gate Output

All checks below were run from the repository root after the final code/config edit (`NEXT_TELEMETRY_DISABLED=1` set for `pnpm build`):

| Command | Result | Observed Details |
| --- | --- | --- |
| `pnpm install --frozen-lockfile` | Passed | 5 workspace projects verified; lockfile supply-chain policies passed (`118ms`) |
| `pnpm contracts:check` | Passed | `contracts:check passed (9 schemas, 11 valid fixtures, 12 invalid fixtures).` |
| `pnpm typecheck` | Passed | 5/5 Turbo tasks (`@manglify/shared`, `@manglify/web` `next typegen && tsc --noEmit`, `@manglify/demo`, `@manglify/extension`) in `8.754s` |
| `pnpm lint` | Passed | `biome check .` — `Checked 145 files` (0 errors, 0 warnings) |
| `pnpm test` | Passed | `@manglify/shared` 8 files / 63 tests (`tests/transfer.test.ts` 4/4); `@manglify/extension` 4 files / 21 tests; `@manglify/web` 3 files / 13 tests (`tests/archive.test.ts` 7/7, `tests/settings.test.ts` 3/3, `tests/export.test.ts` 3/3) |
| `pnpm build` | Passed | 4/4 Turbo tasks in `6.409s`; Next.js `16.5.1` statically prerendered `/`, `/_not-found`, `/glossaries`, `/privacy`, `/reader`, `/settings`, `/studio` |
| Node ESM smoke check | Passed | Verified `TransferValidationError`, `buildRedactedTransferPayload`, `exportRedactedTransferPayload`, `parseAndReviewTransferPayload` in `packages/shared/dist/` |
| `pnpm --filter @manglify/web test:e2e` | Passed | Playwright Chromium: 3/3 scenarios in [studio.spec.ts](../../apps/web/tests/studio.spec.ts) (`11.3s`) |
| `pnpm --filter @manglify/demo test:e2e` | Passed | Playwright Chromium: 4/4 regression scenarios (`4.6s`) |
| `pnpm --filter @manglify/extension test:e2e` | Passed | Playwright Chromium MV3: 1/1 regression scenario (`5.4s`) |

### What Playwright E2E Verified (`apps/web/tests/studio.spec.ts`)

Using built `@manglify/web` served via Next.js alongside local mock HTTP OCR worker and OpenAI-compatible LLM endpoints (no live models, no secret logs):

1. Image and CBZ local intake verifies zero archive/file bytes are sent to the Next.js server, zero external font requests occur, and `.cbr` files show the unsupported-format rejection banner cleanly.
2. Reading across single-page, desktop RTL spread, and vertical strip modes, SFX toggle, compare toggle (`0` outbound requests), and offline reading (`context.setOffline(true)` after load).
3. Vertical-strip split seam balloon (`data-clipped="true"` fragments across adjacent pages), glossary update producing an OCR cache HIT (`hit`) paired with a translation cache MISS, redacted transfer export + explicit import review dialog resetting consents, and privacy clear-all verification.
4. Studio edits (OCR source edit retaining OCR cache HIT, English translation edit, add/remove region, undo/redo), delayed LLM response overridden cleanly by manual English edits, expired patch caption fallback and authorized regeneration before export, overlay-to-export source-pixel coordinate parity (`<= 1` source pixel at native size), PNG/WebP/CBZ export downloads + `AbortSignal` cancellation cleanup, and SHA-256 edit manifest re-attachment after page reload and file reselection.

## Skipped / Untested & Blocked Targets

Per [Testing](../TESTING.md), the following Phase 5 verification items were **not** executed on this machine and remain open:

- **Desktop Firefox:** Firefox browser binary / Playwright Firefox engine was not installed or run.
- **Android Mobile Browser:** No physical Android device or browser run (touch gestures, folder/file picker quirks, and mobile memory tuning for the `500` entries / `256 MiB` defaults remain unmeasured).
- **iOS Safari Mobile Browser:** No macOS/iOS hardware or Safari browser available on this host.
- **Standalone CBR decoder licensing & memory benchmark:** Intentionally not integrated; Phase 5 displays an explicit unsupported-format notice and conversion advice instead of shipping an unverified native/WASM RAR decoder.
- **Live local/cloud AI endpoints and real manga chapters:** E2E checks used deterministic mock local HTTP endpoints and synthetic PNG fixtures only.
