# Phase 4 Results: Browser Extension (`@manglify/extension`)

Status summary: Phase 4 implementation, unit/integration suites, Chrome MV3 and Firefox MV3 builds, Firefox `web-ext lint` validation, and unpacked Chrome MV3 Playwright Chromium verification passed. Phase 4 remains `Blocked` in [PLAN.md](../../PLAN.md) because system Chrome desktop (Windows and Linux), system Firefox desktop (Windows and Linux), and a physical Firefox Android device over ADB (`test:android`) were unavailable in this environment.

## Machine Environment & Pinned Toolchain

- **OS**: `Microsoft Windows 11 Home Single Language`, Version `10.0.26300`, `64-bit` (Windows PowerShell `5.1`)
- **Node.js**: `v26.12.1`
- **pnpm**: `12.21.0` (`559` lockfile entries; verified with `pnpm install --frozen-lockfile`)
- **Workspace tooling**: `typescript` `7.0.2`, `biome` `2.6.11`, `turbo` `2.11.14`, `vitest` `5.1.2`
- **Extension stack**: `wxt` `0.21.5`, `vite` `8.4.4`, `@wxt-dev/module-react` `1.2.2`, `react` `19.3.1`, `tailwindcss` `4.3.5`, `@tailwindcss/vite` `4.3.5`, `@fontsource/comic-neue` `5.3.1`, `web-ext` `10.10.0`
- **Test stack**: `@playwright/test` `1.66.0` (Chromium `160.0.8195.19` headless shell `v1259`), `happy-dom` `21.0.4`, `fake-indexeddb` `6.2.9`
- **Host browser / ADB probes**:
  - `C:\Program Files\Google\Chrome\Application\chrome.exe`: absent (`False`)
  - `C:\Program Files\Mozilla Firefox\firefox.exe`: absent (`False`)
  - `adb` / `firefox` / `chrome` on `PATH`: absent

## Implemented Architecture & Deliverables

All shared contracts, AI transport/routing, cache namespace logic, seam resolution, page orchestration, and render geometry continue to live in `@manglify/shared` without duplication:

- **Package & Build Configuration**:
  - [package.json](../../apps/extension/package.json), [tsconfig.json](../../apps/extension/tsconfig.json), [vitest.config.ts](../../apps/extension/vitest.config.ts), [playwright.config.ts](../../apps/extension/playwright.config.ts), and [wxt.config.ts](../../apps/extension/wxt.config.ts)
  - Generated icons in `apps/extension/public/icon/` (`16.png`, `32.png`, `48.png`, `128.png`)
  - Workspace build/lint/CI updates in [.gitignore](../../.gitignore), [biome.json](../../biome.json), [turbo.json](../../turbo.json), [pnpm-workspace.yaml](../../pnpm-workspace.yaml), and [.github/workflows/ci.yml](../../.github/workflows/ci.yml)
- **Security, Permissions & Background Orchestration**:
  - [protocol.ts](../../apps/extension/src/protocol.ts): typed runtime message schema, opaque image ID registration shape, and error/status types excluding credentials
  - [browser-adapter.ts](../../apps/extension/src/browser-adapter.ts): WebExtensions API adapter across Chrome MV3 and Firefox MV3 (`storage`, `permissions`, `scripting`, `tabs`, `contextMenus`, `runtime`)
  - [permissions.ts](../../apps/extension/src/permissions.ts): per-origin site activation, CDN host permission, OCR worker authorization, AI provider consent, sender/origin verification (`isTrustedExtensionPageSender`, tab/frame/generation checks), URL scheme & credential stripping rejection, and origin-bound credential re-binding cleanup
  - [jobs.ts](../../apps/extension/src/jobs.ts) and [background.ts](../../apps/extension/entrypoints/background.ts): trusted background job runner invoking `@manglify/shared` (`translateSource`, `retryRegion`, `resolveSeamPair`, `IndexedDbCacheStore`, `OriginBoundCredentialStore`), sanitizing persisted job state across worker restarts (never auto-replaying paid requests), enforcing `AbortController` cancellation on navigation/tab close/user cancel, and validating paired phone-to-PC authenticated routes
- **Content Discovery, Capture & Shadow DOM Overlay**:
  - [scanner.ts](../../apps/extension/src/scanner.ts) and [content/index.tsx](../../apps/extension/entrypoints/content/index.tsx): explicit programmatic activation scoped to `(tabId, frameId, generation)`, reader `<img>`/`<canvas>` discovery with `IntersectionObserver` + `MutationObserver`, non-reader UI filtering, SPA/source-replacement detection, and manual selection handling
  - [capture.ts](../../apps/extension/src/capture.ts): same-origin / permitted-CDN image capture, `object-fit: contain` geometry mapping (`computeContainedContentRect`), visible-area screenshot preview & local crop coordinate projection (`mapCropToSource`) with zero automatic prefetch, and bounded tiling/downscaling within worker `16 MiB` / `32 MP` limits
  - [overlay.css](../../apps/extension/src/overlay.css) and [overlay.tsx](../../apps/extension/src/overlay.tsx): isolated Shadow DOM renderer bundling offline `@fontsource/comic-neue` (400/700 inlined data-URLs; zero external font CDNs), `buildPageRenderPlan` layout updates on `ResizeObserver`/`IntersectionObserver`/scroll/zoom, `pointer-events: none` passthrough outside inspect mode, draggable FAB & quick drawer, hold-to-compare and Original/English toggle with zero network calls, inspect mode OCR/translation overrides with manual edit precedence, single-region retry preserving neighbors, and ARIA/keyboard accessibility
- **Popup & Options UI**:
  - [popup/App.tsx](../../apps/extension/entrypoints/popup/App.tsx): active origin permission state, worker/provider origin & data category summary, explicit retry banner for interrupted jobs, and quick Translate Page / Select Region / Options / Revoke actions
  - [options/App.tsx](../../apps/extension/entrypoints/options/App.tsx): provider presets, base URL normalization, `fetchModels` + manual model ID, `testConnection` synthetic payload preview prior to sending, `local-only` / `paired` / `online` network modes, paired PC auth setup (memory-only default + explicit remember-on-device warning), fallback confirmation, per-origin grant revocation, cache disable toggle, and granular local data clear controls
- **Automated Tests**:
  - Unit/integration specs in [permissions.test.ts](../../apps/extension/tests/permissions.test.ts) (7 tests), [capture.test.ts](../../apps/extension/tests/capture.test.ts) (6 tests), [jobs.test.ts](../../apps/extension/tests/jobs.test.ts) (5 tests), and [overlay.test.tsx](../../apps/extension/tests/overlay.test.tsx) (3 tests)
  - Unpacked Chrome MV3 Playwright verification in [extension.spec.ts](../../apps/extension/e2e/extension.spec.ts) (1 end-to-end scenario)
- **Orchestrator Review Hardening**:
  - Passed `tab?.url` on `tabs.onUpdated` `status === "complete"` so persistent site opt-in auto-activation works across Chrome and Firefox
  - Disambiguated shared-origin provider resolution so active/consented/tested providers take priority over unconsented profiles sharing a host
  - Projected confirmed visible-area capture boxes back into the best-overlapping reader element's content rect via `mapVisibleCaptureBoxToSource` with boundary clamping
  - Made background image fetches cancellable with `AbortController`, allowed same-origin active-session image fetch via bounded `same_origin` guard, persisted browser host-permission tracking across restarts, and wired `?cdnOrigin=...` pre-fill + Grant CDN Origin control in Options
  - Added recursive rejection of nested secrets, custom headers, and consent flags plus allowlisted provider construction in `importSanitizedSettings`
  - Added pointer capture for FAB dragging and pointer/touch move + corner-resize handles on the manual selection box

## Generated Manifest Comparison (Chrome MV3 vs. Firefox MV3)

Both builds are generated cleanly from [wxt.config.ts](../../apps/extension/wxt.config.ts) with zero static `host_permissions` and zero static `content_scripts` auto-injection:

| Field | Chrome MV3 (`apps/extension/.output/chrome-mv3/manifest.json`, `737` bytes, bundle `954.97 kB`) | Firefox MV3 (`apps/extension/.output/firefox-mv3/manifest.json`, `930` bytes, bundle `955.16 kB`) |
| --- | --- | --- |
| `manifest_version` | `3` | `3` |
| `permissions` | `["storage", "activeTab", "scripting", "contextMenus"]` | `["storage", "activeTab", "scripting", "contextMenus"]` |
| `optional_host_permissions` | `["https://*/*", "http://localhost/*", "http://127.0.0.1/*"]` | `["https://*/*", "http://localhost/*", "http://127.0.0.1/*"]` |
| `host_permissions` | None (omitted) | None (omitted) |
| `content_scripts` | None (programmatic `scripting.executeScript` only) | None (programmatic `scripting.executeScript` only) |
| `web_accessible_resources` | `resources: ["content-scripts/*", "assets/*"]`, `matches: ["https://*/*", "http://*/*"]`, `use_dynamic_url: true` | `resources: ["content-scripts/*", "assets/*"]`, `matches: ["https://*/*", "http://*/*"]` (`use_dynamic_url` omitted for `addons-linter`) |
| `background` | `{ "service_worker": "background.js" }` | `{ "scripts": ["background.js"] }` |
| `browser_specific_settings` | Not applicable | `gecko.id: "manglify@manglify.app"`, `gecko.strict_min_version: "140.0"`, `gecko.data_collection_permissions: { "required": ["websiteContent"], "optional": [] }`, `gecko_android.strict_min_version: "142.0"` |

Bundled offline fonts live inside `content-scripts/content.css` (`112.70 kB`, inline `data:font/woff2;base64,...` for `@fontsource/comic-neue` 400 and 700), ensuring offline Shadow DOM rendering with zero external font requests.

## Verification Gate Output

| Check | Command | Exit Code | Observed Result |
| --- | --- | --- | --- |
| Lockfile install | `pnpm install --frozen-lockfile` | `0` | Clean lockfile sync (`559` entries, `76ms`). |
| Wire contracts | `pnpm contracts:check` | `0` | `contracts:check passed (9 schemas, 11 valid fixtures, 12 invalid fixtures).` |
| Workspace typecheck | `pnpm typecheck` | `0` | Passed all packages (`2.304s`), including `wxt prepare && tsc -p tsconfig.json --noEmit` in `@manglify/extension`. |
| Workspace lint | `pnpm lint` | `0` | `biome check .` checked `114` files with `0` errors and `0` warnings. |
| Workspace unit/integration tests | `pnpm test` | `0` | Passed: `@manglify/shared` (`7` files, `59` tests) and `@manglify/extension` (`4` files, `21` tests: `permissions` `7`, `capture` `6`, `jobs` `5`, `overlay` `3`). |
| Chrome & Firefox builds | `pnpm build` (`build:chrome` + `build:firefox`) | `0` | Passed: built `.output/chrome-mv3` (`954.97 kB`) and `.output/firefox-mv3` (`955.16 kB`). |
| Firefox AMO linter | `pnpm --filter @manglify/extension lint:firefox` | `0` | `web-ext lint --source-dir=.output/firefox-mv3`: `0` errors, `0` notices (`6` warnings in minified Vite/React/Zod vendor chunks). |
| Unpacked Chrome MV3 E2E | `pnpm --filter @manglify/extension test:e2e` | `0` | `1` passed (`5.3s` runner / `4.7s` test) in Playwright Chromium `160.0.8195.19` loading `.output/chrome-mv3`: verified zero pre-click injection, CDP toolbar `activeTab` trigger, Options worker `/health` & model fetch & preview-then-send probe, secret-free export, JA/KO/ZH page overlays with Comic Neue & `pointer-events: none` passthrough, resize recomputation, zero-network compare, inspect manual edit, cache reload hit, manual region crop `< 800x1200`, job cancellation, and denied CDN origin with `0` outbound requests. |
| Demo E2E regression check | `pnpm --filter @manglify/demo test:e2e` | `0` | `4` passed (`6.6s`). |
| Firefox Android ADB launch | `pnpm --filter @manglify/extension test:android --adb-discovery-timeout 1500` | `1` | Failed as expected without hardware/ADB: `UsageError: No adb executable has been found. You can Use --adb-bin, --adb-host/--adb-port to configure it manually if needed.` |

## Skipped Targets & Tracked Caveats

- **Windows & Linux Chrome desktop installs**: System Chrome binary was not installed on this Windows host and no Linux runner session was executed here; Chrome MV3 behavior was exercised only via Playwright Chromium `160.0.8195.19` headless shell with `--load-extension`.
- **Windows & Linux Firefox desktop installs**: System Firefox (`140.0+`) was not installed on this Windows host and no Linux runner session was executed here; Firefox MV3 output was validated via `wxt build -b firefox --mv3`, manifest inspection, and `web-ext lint` only.
- **Real Firefox Android device (`142.0+`) via ADB**: Neither `adb` nor an attached Android device was present (`test:android` exited `1` reporting missing `adb`); menu activation, per-origin grant/refusal/revocation, JA/KO/ZH pages, manual region selection, rotation/resize, compare, cancellation, cache reopen, and long-strip scrolling on physical Android remain unexecuted.
- **Live local/cloud AI endpoints & real manga sources**: Automated unit and Playwright E2E checks used local mock worker/AI servers and synthetic JA/KO/ZH fixtures.
