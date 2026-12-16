# Phase 7 Verification Results — Release

**Status:** Phase 7 packaging, release verification tooling (`pnpm release:verify`), extracted Chrome MV3 release zip Playwright checks, Microsoft Edge Desktop (`159.0.4402.55`) Web & Extension E2E verification, privacy disclosures, third-party notices, Docker/Compose definitions, self-hosting & mobile pairing guides, live native `uvicorn` OCR + pairing auth verification, local Windows JS/Python/benchmark gates, and **GitHub Actions Linux CI (`ubuntu-latest`, run `49735245462`)** across `shared-core`, `ai-worker`, and `ai-worker-docker` **passed**. Phase 7 remains **Blocked** in [PLAN.md](../../PLAN.md) on missing required Chrome desktop (Windows/Linux), Firefox desktop (Windows/Linux), Firefox Android physical device (`adb`), and full clean-machine Docker synthetic OCR page submission with prepared weights.

See [PLAN.md](../../PLAN.md), [Phase 7 plan](../phases/phase-07-release.md), [Browser Matrix](browser-matrix.md), [Self-Hosting Guide](../SELF_HOSTING.md), [Mobile Local LLM Guide](../MOBILE_LOCAL_LLM_GUIDE.md), [Release Listings](../RELEASE_LISTINGS.md), [Release Notes](../RELEASE_NOTES.md), and [Third-Party Notices](../../THIRD_PARTY_NOTICES.md).

---

## Machine Environment & Pinned Toolchain

| Component | Observed Value |
| --- | --- |
| Host OS | Microsoft Windows 11 Home Single Language (`10.0.26300`, x64) |
| Node.js / pnpm | `v26.12.1` / `12.21.0` |
| Python / `uv` | Python `3.11.18` / `uv 0.13.15` (`services/ai-worker/.venv`) |
| Workspace Tooling | Turborepo `2.11.14`, Biome `2.6.11`, TypeScript `7.0.2`, Vitest `5.1.2`, Playwright `1.66.0` |
| Browser Binaries Present | Microsoft Edge Desktop `159.0.4402.55` (`C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe`), Playwright Chromium `160.0.8195.19` |
| Absent Tools / Devices | System Google Chrome (`chrome.exe`: `False`), System Mozilla Firefox (`firefox.exe`: `False`), `docker` (`ABSENT`), `adb` (`ABSENT`), physical Android/iOS devices (`ABSENT`) |

---

## Implemented Deliverables

1. **Extension Packaging, Release Verifier, Notices & Checksums**:
   - Added `zip:chrome` (`wxt zip -b chrome`), `zip:firefox` (`wxt zip -b firefox --mv3`), and `test:e2e:release` in [apps/extension/package.json](../../apps/extension/package.json), plus `release:verify` in [package.json](../../package.json) and ignore rules for `.release-output/`, `*.zip`, and `*.tar.gz` in [.gitignore](../../.gitignore).
   - Created [scripts/release/zip-utils.ts](../../scripts/release/zip-utils.ts), [scripts/release/verify-release.ts](../../scripts/release/verify-release.ts), and [scripts/release/run-zip-e2e.ts](../../scripts/release/run-zip-e2e.ts):
     - Audits Chrome MV3 and Firefox MV3 manifests directly from the packaged `.zip` archives (`manifest_version === 3`, exact version `0.1.0`, icons `16`/`32`/`48`/`128` present & non-empty, exact `permissions: ["activeTab", "contextMenus", "scripting", "storage"]`, exact `optional_host_permissions`, zero static `host_permissions`, zero static `content_scripts`, Firefox `browser_specific_settings.gecko.data_collection_permissions.required: ["websiteContent"]` & `optional: []`, Chrome `use_dynamic_url: true` / omitted on Firefox, bundled `@fontsource/comic-neue` data WOFF2, and zero external Google Fonts URLs).
     - Audits `apps/web/.next/static/` for zero leaked `.env` secrets, zero API key literals, zero server-only env names, bundled Comic Neue font assets, and zero external font CDNs.
     - Audits [privacy/page.tsx](../../apps/web/src/app/privacy/page.tsx) and [THIRD_PARTY_NOTICES.md](../../THIRD_PARTY_NOTICES.md) (verifying all 5 Apache-2.0 OCR models and SHA-256 checksums against [prepare.py](../../services/ai-worker/app/prepare.py), plus explicit exclusion of GPL-3.0 `comic-text-detector` and CBR/RAR).
     - Generates deterministic source archive `.release-output/manglify-v0.1.0-source.tar.gz` from repository sources (verified `0` unsafe `.env`/weights/`node_modules`/`.venv`/private entries) and writes `.release-output/SHA256SUMS.txt` + `.release-output/release-audit.json`.
   - Added Vitest release audit coverage in [release-verify.test.ts](../../apps/extension/tests/release-verify.test.ts) (`4` tests).

2. **Paired PC Connectivity Recovery & UI Revocation Hardening**:
   - Updated [permissions.ts](../../apps/extension/src/permissions.ts) (`revokePairingOrigin`) to clear bound worker tokens, clear paired provider credentials, and revoke paired provider consents for the revoked origin immediately.
   - Updated [options/App.tsx](../../apps/extension/entrypoints/options/App.tsx) to list approved/revoked paired origins with a **Revoke Pairing** control (`data-testid="options-revoke-pairing"`).
   - Added automated tests in [jobs.test.ts](../../apps/extension/tests/jobs.test.ts) (connectivity drop without caching failed state, clean retry recovery, and post-revocation fetch blocking) and [options-pairing.test.tsx](../../apps/extension/tests/options-pairing.test.tsx).

3. **Privacy Disclosures, Store Listings, Release Notes & Browser Matrix**:
   - Updated [privacy/page.tsx](../../apps/web/src/app/privacy/page.tsx) (preserving all existing `data-testid` hooks) with route-specific disclosures for Local File Reading, Mode A OCR, Mode A Text Translation, Mode B Direct Vision (`experimental` / `allowVision`), Redacted Settings Transfer, extension MV3 & Firefox `websiteContent` declarations, `local-only` isolation, CBR/unsigned limitations, operator/support contact guidance, and step-by-step local deletion instructions.
   - Fixed an E2E race condition discovered while running on Microsoft Edge Desktop in [studio.spec.ts](../../apps/web/tests/studio.spec.ts) (waiting for `header-chapter-badge` to reflect `offline-chapter.cbz` before clicking `reader-next-page`).
   - Created [RELEASE_LISTINGS.md](../RELEASE_LISTINGS.md), [RELEASE_NOTES.md](../RELEASE_NOTES.md), and [browser-matrix.md](browser-matrix.md).

4. **Docker, Compose, Self-Hosting, Mobile Pairing & CI**:
   - Created [services/ai-worker/Dockerfile](../../services/ai-worker/Dockerfile), [services/ai-worker/.dockerignore](../../services/ai-worker/.dockerignore), [apps/web/Dockerfile](../../apps/web/Dockerfile), [.dockerignore](../../.dockerignore), [compose.yaml](../../compose.yaml), and optional `NEXT_OUTPUT_STANDALONE=1` support in [next.config.ts](../../apps/web/next.config.ts).
   - Authored [SELF_HOSTING.md](../SELF_HOSTING.md) and [MOBILE_LOCAL_LLM_GUIDE.md](../MOBILE_LOCAL_LLM_GUIDE.md).
   - Extended [.github/workflows/ci.yml](../../.github/workflows/ci.yml) on `ubuntu-latest` to run `benchmark`, `zip:chrome`, `zip:firefox`, `lint:firefox`, `test:e2e:release`, `release:verify`, Python `ruff`/`pytest`, and the new `ai-worker-docker` job (`docker compose config`, Docker build, loopback `/health` `401`/`200` v1 schema verification).
5. **Orchestrator Review Hardening**:
   - Copied `apps/demo/package.json` and `apps/extension/package.json` into [apps/web/Dockerfile](../../apps/web/Dockerfile) prior to `pnpm install --frozen-lockfile --filter @manglify/web...` so all workspace importers in `pnpm-lock.yaml` are present during Docker builds.
   - Updated `revokePairingOrigin` in [permissions.ts](../../apps/extension/src/permissions.ts) to also revoke `worker.consentGranted` / `consents.workerGranted` when the paired OCR worker matches the revoked origin (verified in [jobs.test.ts](../../apps/extension/tests/jobs.test.ts)).
   - Replaced raw markdown backticks in JSX prose with proper `<code>` elements in [privacy/page.tsx](../../apps/web/src/app/privacy/page.tsx) and extended the CI ESM export check in [.github/workflows/ci.yml](../../.github/workflows/ci.yml) to verify Phase 6 exports (`ChapterContextManager`, `BoundedPageQueue`, `DEFAULT_SFX_PREFERENCE`).
   - Verified `WorkerSettings()` parses the exact `compose.yaml` environment variable values cleanly under Python `3.11.18`.

---

## Packaged Release Artifacts & Checksums

| Artifact | Path | Size (Bytes) | SHA-256 | Status |
| --- | --- | --- | --- | --- |
| Chrome MV3 Zip | `apps/extension/.output/manglifyextension-0.1.0-chrome.zip` | `337209` | `cb8465bc038b58beccdfbdd47df0a8f0a746241c6766ab017e381d7dd0523caa` | **Unsigned** |
| Firefox MV3 Zip | `apps/extension/.output/manglifyextension-0.1.0-firefox.zip` | `337291` | `a3990145ce298cc37a5feafc83e06f5daac9275e6cf44d8ba0ce9321c27b3631` | **Unsigned** |
| Source Tarball | `.release-output/manglify-v0.1.0-source.tar.gz` | See `.release-output/SHA256SUMS.txt` (`252` tracked source entries) | See `.release-output/SHA256SUMS.txt` | Sanitized (`0` `.env`/weights/`node_modules`/private entries) |

---

## Verification Gate Output

All checks below ran from the repository root after the final code/config changes:

| Check | Command | Outcome | Observed Details |
| --- | --- | --- | --- |
| Lockfile install | `pnpm install --frozen-lockfile` | **Passed** | All 5 workspace projects synced (`69ms`, pnpm `12.21.0`). |
| Wire contracts | `pnpm contracts:check` | **Passed** | `contracts:check passed (9 schemas, 11 valid fixtures, 12 invalid fixtures).` |
| Typecheck | `pnpm typecheck` | **Passed** | `5/5` Turbo tasks (`2.107s`), including `next typegen` & `wxt prepare`. |
| Lint | `pnpm lint` | **Passed** | `biome check .` checked `164` files (`0` errors, `0` warnings, `0` infos). |
| Workspace unit/integration tests | `pnpm test` | **Passed** | `130` tests across `23` files: `@manglify/shared` `12` files / `83` tests; `@manglify/extension` `7` files / `31` tests (`release-verify` `4`, `options-pairing` `1`, `jobs` `6`, `permissions` `7`, `capture` `6`, `overlay` `3`, `phase6` `4`); `@manglify/web` `4` files / `16` tests. |
| Production build + ESM check | `pnpm build` + Node ESM import check | **Passed** | `4/4` Turbo build tasks; Next.js `16.5.1` prerendered 7 routes; `chrome-mv3` + `firefox-mv3`; ESM exports verified. |
| Extension packaging | `pnpm --filter @manglify/extension zip:chrome` & `zip:firefox` | **Passed** | Generated `.output/manglifyextension-0.1.0-chrome.zip` (`337209` B) and `.output/manglifyextension-0.1.0-firefox.zip` (`337291` B). |
| Firefox AMO lint | `pnpm --filter @manglify/extension lint:firefox` | **Passed** | `0` errors, `0` notices (`6` minified Vite/React vendor warnings). |
| Release audit & checksums | `pnpm release:verify` | **Passed** | Chrome & Firefox manifests, icons, permissions, `websiteContent`, offline Comic Neue, zero web secrets/fonts, privacy disclosures, `THIRD_PARTY_NOTICES.md`, and source archive (`252` entries) passed. |
| Python worker lint & tests | `uv run --project services/ai-worker ruff check services/ai-worker` & `pytest` | **Passed** | Ruff: `All checks passed!`; Pytest: `26 passed` (real ONNX models + retention + inpainting). |
| Cross-client benchmark | `pnpm benchmark` | **Passed** | Synthetic Phase 0 suite: `CER=0`, `P=1/R=1`, `fit=1`, `warmMedian=0.659ms` (web) / `1.227ms` (ext), `peakUrls=5`, `local-only` `externalAttempts=0`, `patchesRetained=false`. |
| Demo E2E | `pnpm --filter @manglify/demo test:e2e` | **Passed** | Playwright Chromium: `4 passed` (`8.2s`). |
| Extension E2E (unpacked & zip) | `pnpm --filter @manglify/extension test:e2e` & `test:e2e:release` | **Passed** | Unpacked `.output/chrome-mv3`: `1 passed` (`4.7s`); extracted `.zip` temp dir: `1 passed` (`4.3s`). |
| Web E2E (Chromium) | `pnpm --filter @manglify/web test:e2e` | **Passed** | Playwright Chromium: `3 passed` (`11.1s`). |
| **Microsoft Edge Desktop `159.0.4402.55` Web E2E** | `$env:MANGLIFY_PLAYWRIGHT_CHANNEL="msedge"; pnpm --filter @manglify/web test:e2e` | **Passed** | Real system `msedge.exe`: `3 passed` (`10.0s`). |
| **Microsoft Edge Desktop `159.0.4402.55` Extension E2E** | `$env:MANGLIFY_PLAYWRIGHT_CHANNEL="msedge"; pnpm --filter @manglify/extension test:e2e:release` | **Passed** | Real system `msedge.exe` with extracted Chrome MV3 `.zip` (`cb8465bc...`): `1 passed` (`4.9s`). |
| **Live native `uvicorn` + paired auth + zero temp files** | Live `uvicorn app.main:app` (`MANGLIFY_WORKER_AUTH_TOKEN` set, isolated `TMPDIR`) | **Passed** | `/health` `401` without token, `200` valid v1 schema with Bearer token (`device="cpu"`, `inpainting=false`); `POST /api/v1/ocr` on `ja_page.png` `401` without token, `200` (`detectedLanguage="ja"`, `2` bubbles, `5348.4ms` cold load) with token; `tempFilesWritten=0`. |
| **GitHub Actions Linux CI (`ubuntu-latest`)** | Push to `origin/main` (commit `0214b96`, run [`49735245462`](https://github.com/Pranab-kr/manglify/actions/runs/49735245462)) | **Passed** | All 3 jobs passed in `1m53s`: `Workspace checks, release builds, and Playwright E2E` (`1m50s` — frozen lockfile, contracts, typecheck, lint, `130` tests, builds, ESM exports, benchmark, `zip:chrome`/`zip:firefox`/`lint:firefox`, Chromium E2E across `demo`, `extension` unpacked + zip, `web`, and `release:verify`), `AI worker checks` (`10s` — `uv sync --locked`, `ruff`, `26` pytest cases), and `AI worker Docker build and /health smoke` (`1m4s` — `docker compose config -q`, `docker compose up --build -d ai-worker`, loopback `/health` `401` unauthenticated & `200` v1 schema with Bearer token). *(CI surfaced and fixed two timing flakes on 2-vCPU runners: deterministic promise latches in [page.test.ts](../../packages/shared/tests/page.test.ts) & [run.ts](../../scripts/benchmark/run.ts), and a `30s` timeout for the 272 MiB zip-bomb test in [archive.test.ts](../../apps/web/tests/archive.test.ts).)* |

---

## Skipped, Blocked & Pending Items

1. **Required browsers & physical devices**: System Google Chrome (Windows/Linux), Mozilla Firefox Desktop (`140.0+`, Windows/Linux), and physical Firefox Android (`142.0+` over `adb`), along with Brave Desktop, Edge Android, iOS Safari, Lemur, and Quetta remain **Untested / Blocked** (see [browser-matrix.md](browser-matrix.md)).
2. **Clean-machine Docker Compose OCR submission**: `docker` binary is absent on this Windows host; `docker compose config -q`, `docker compose up --build -d ai-worker`, and loopback `/health` (`401`/`200` v1 schema) passed in GitHub Actions Linux CI (`ai-worker-docker`, run `49735245462`), while submitting a live synthetic page to the containerized worker with mounted prepared weights and Linux NVIDIA Container Toolkit GPU execution remain to be run on a host with weights + Docker.
3. **Real private manga artwork & live LLM/VLM review**: `experiments/feasibility/private/` is not present; OCR/pipeline verification used synthetic fixtures and local mock servers.
4. **Store publication & extension signing**: Both MV3 zips remain unsigned release candidates; Chrome Web Store and Firefox AMO submissions have not been run.
