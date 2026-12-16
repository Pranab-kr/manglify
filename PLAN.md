# Manglify implementation plan

**Goal** — Let a reader translate Japanese manga, Korean manhwa and Simplified or Traditional Chinese manhua into English, with each line placed back in its speech bubble. Readers can activate the extension on a page or open their own files in the web reader.

**Start with [Phase 0](docs/phases/phase-00-feasibility.md).** The workspace contains plans only. No model, speed, memory budget or browser combination has passed a test yet.

## Roadmap

This table owns phase status. Each phase has its own checklist, verification commands and evidence requirements. The order below is the recommended delivery sequence. The web and extension clients share the same prerequisite.

| Phase | Plan | Depends on | Status | Evidence required to finish |
| --- | --- | --- | --- | --- |
| 0 | [Feasibility](docs/phases/phase-00-feasibility.md) | None | Blocked | Synthetic JA/KO/ZHS/ZHT/SEAM/ART fixtures, CPU + RTX 2050 CUDA offline benchmarks, CPU fallback, and loopback mock protocol passed ([phase-00 results](docs/results/phase-00.md)). Missing evidence: live local OpenAI-compatible LLM run, live `--provider cloud` run (no API key configured), and user-authorized real samples under `experiments/feasibility/private/`. |
| 1 | [Shared core](docs/phases/phase-01-shared-core.md) | 0 | Done | Phase 1 verification gate passed ([phase-01 results](docs/results/phase-01.md)): `pnpm install --frozen-lockfile`, `pnpm contracts:check` (9 JSON Schemas, 11 valid & 12 invalid fixtures), `pnpm typecheck`, `pnpm lint`, `pnpm test` (36 Vitest cases with fake fetch, fake clock, and `fake-indexeddb`), and `pnpm build` emitting ESM + `.d.ts` exports. Phase 0 external-endpoint/live-model caveat remains tracked in Phase 0. |
| 2 | [Detection and OCR](docs/phases/phase-02-ocr-detection.md) | 1 | Done | Phase 2 CPU verification gate passed ([phase-02 results](docs/results/phase-02.md)): `uv sync --locked`, `ruff check`, `app.prepare` (5 SHA-256 verified Apache-2.0 models), `pytest` (20/20 passed covering v1 contract parity, streaming ingress, 1400 px tiling, panel vs bubble interior segmentation, textness filtering raising `ART_SCENE` precision to `1.0000`, JA/KO/ZHS/ZHT/ambiguous Han/blank OCR, `auto` vertical JA probe caching, CUDA->CPU fallback, zero temp-file/log retention), live `uvicorn /health`, and `app.smoke` CPU run (peak RSS `789.43 MiB`). Linux CI runner, live `services/ai-worker` `gpu` extra CUDA run, and real manga pages remain tracked caveats. |
| 3 | [Translation and typesetting](docs/phases/phase-03-translation-typesetting.md) | 2 | Done | Phase 3 verification gate passed ([phase-03 results](docs/results/phase-03.md)): `pnpm install --frozen-lockfile`, `pnpm contracts:check`, `pnpm typecheck`, `pnpm lint`, `pnpm --filter @manglify/shared test` (59 Vitest cases across 7 files including `page`, `seams`, `layout`, `vision`), `pnpm build`, ESM export checks (`./pipeline`, `./layout`, `./ai`, `./cache`, `./contracts`), `pnpm --filter @manglify/demo test:e2e` (4/4 Playwright Chromium tests), and real Phase 2 `uvicorn` worker + browser verification across `JA`, `KO`, `ZHS`, `ZHT`, `SEAM_POSITIVE`, `SEAM_NEGATIVE`, `ART_SCENE`, and `ART_BLANK`. Live local Ollama/LM Studio, live cloud text/vision endpoints, and real manga pages remain tracked caveats. |
| 4 | [Browser extension](docs/phases/phase-04-extension.md) | 3 | Blocked | Phase 4 code, tests, builds, `web-ext lint`, and unpacked Chrome MV3 Playwright verification pass ([phase-04 results](docs/results/phase-04.md)): `pnpm install --frozen-lockfile`, `pnpm contracts:check`, `pnpm typecheck`, `pnpm lint` (114 files), `pnpm test` (`@manglify/shared` 59 tests + `@manglify/extension` 21 tests across `permissions`, `capture`, `jobs`, `overlay`), `pnpm build` (`chrome-mv3` + `firefox-mv3`), `pnpm --filter @manglify/extension lint:firefox` (`0` errors, `0` notices), and `pnpm --filter @manglify/extension test:e2e` (Chromium `160.0.8195.19`). Blocked on missing Windows/Linux system Chrome & Firefox desktop installs and missing ADB / physical Firefox Android device (`test:android` exited `1`: no `adb` executable found). |
| 5 | [Web reader and editor](docs/phases/phase-05-web-app.md) | 3 | Blocked | Shared transfer serializer, `@manglify/web` routes/archive/studio/export/glossaries/settings/privacy and automated Chromium E2E, unit, typecheck, build, contracts and lint gates pass ([phase-05 results](docs/results/phase-05.md)); blocked on untested desktop Firefox, Android, and iOS browsers plus live endpoints and device limit tuning |
| 6 | [Quality and performance](docs/phases/phase-06-optimization.md) | 4, 5 | Blocked | Phase 6 code, `@manglify/shared` (`83` tests), `@manglify/extension` (`25` tests), `@manglify/web` (`16` tests), Python worker (`26` tests incl. `test_inpaint.py`), `pnpm benchmark`, `contracts:check`, `typecheck`, `lint` (`0` errors, `0` warnings), `build`, `lint:firefox`, Chromium Playwright E2E (`demo`, `extension`, `web`), and a live cloud text endpoint smoke test pass ([phase-06 results](docs/results/phase-06.md)). Blocked on absent `experiments/feasibility/private/` real-page inputs, live RTX 2050 CUDA inpainting / live local LLM runs, and inherited Phase 4/5 Desktop Firefox, Firefox Android, and iOS Safari targets. |
| 7 | [Release](docs/phases/phase-07-release.md) | 6 | Blocked | Phase 7 packaging (`zip:chrome`/`zip:firefox`), `pnpm release:verify` (manifest, secret-free web bundle, privacy, `THIRD_PARTY_NOTICES.md`, source tarball, `.release-output/SHA256SUMS.txt`), extracted Chrome zip E2E, Microsoft Edge Desktop `159.0.4402.55` Web + Extension E2E, native `uvicorn` `/health` + `ja_page.png` OCR + paired auth (`401`/`200`) + `0` temp files, Docker/Compose/self-hosting/mobile-pairing guides, local Windows gates, and **GitHub Actions Linux CI (`ubuntu-latest`, run `49735245462`: `shared-core`, `ai-worker`, `ai-worker-docker`)** passed ([phase-07 results](docs/results/phase-07.md), [browser matrix](docs/results/browser-matrix.md)). Blocked on absent required Chrome/Firefox desktop installs, physical Firefox Android (`adb`), iOS Safari, and clean-machine containerized OCR run with mounted prepared weights. |

## Product scope

- **First usable flow** — Select a page or region, choose source language or Auto, review OCR, translate, compare with the original and retry or edit one line. A failed translation leaves the source visible.
- **Default route** — The client sends selected pixels to a user-chosen OCR worker. The client sends only dialogue and relevant text context to a separately chosen OpenAI-compatible text endpoint. Users can run both locally. No Manglify account or billing service is required.
- **Optional routes** — Direct vision sends pixels to a vision provider with separate consent. A fallback provider requires explicit destination consent. A local-only setting disallows cloud routing. Provider restrictions and missing capabilities must be visible.
- **Reading** — Support right-to-left pages, left-to-right pages and vertical strips. Begin with one page. Prefetch and automatic site activation are opt-in. Include accessible manual selection for missed regions.
- **Web files** — Images, folders and CBZ/ZIP form the baseline. CBR support depends on a tested browser decoder. Display a useful unsupported-format message otherwise.
- **Host OS targets** — Support **Linux** (x86_64) and **Windows** (x86_64) for the local Python OCR worker (CPU baseline + optional NVIDIA CUDA), desktop browser extensions, web reader, and local LLM pairing (Ollama / LM Studio). CI runs on Linux (`ubuntu-latest`) and self-hosting ships as Linux containers via Docker Compose.
- **Later work** — Safari extension packaging, native apps, account sync and a managed translation proxy are outside this release. Keep provider credentials out of settings transfers.

## Browser targets

| Priority | Targets | Acceptance rule |
| --- | --- | --- |
| Required | Chrome desktop (Windows and Linux), Firefox desktop (Windows and Linux), Firefox Android | Test each in Phase 4 and repeat with release builds. Record tested OS and browser versions. A resized desktop window cannot establish Android support. |
| Secondary | Edge desktop, Brave desktop, Edge Android | Record installation method and tested versions. Claim support only after a successful device run. |
| Experimental | Lemur, Quetta | Publish limitations per tested build. Keep failures separate from required targets. |
| Web reader | Desktop Chromium and Firefox, Android and iOS browsers | Test local file selection, reading, correction and export on real mobile browsers. |

Compatibility depends on the reader site, permissions and access to rendered images. Explain unavailable pages and preserve the original. See [browser decisions](docs/DECISIONS.md).

## How to work through a phase

1. Read its linked specifications. Move the row to **In progress** when its prerequisites pass. Use **Blocked** with the missing evidence if a required test cannot run.
2. For each task, add the named failing check, implement the smallest working change, rerun that check and tick verified steps. Keep changes independently reviewable.
3. Run the phase gate from the repository root. Record command results, device or model versions, limitations and links to sanitized evidence in `docs/results/phase-NN.md`. Keep personal pages and secrets out of evidence.
4. Mark **Done** only after the gate passes. If a target fails, document the trade-off in [decisions](docs/DECISIONS.md) and rerun affected checks before claiming support.

## Engineering references

| Question | Source of truth |
| --- | --- |
| Which component owns each operation? | [Architecture](docs/ARCHITECTURE.md) |
| What crosses a process or cache boundary? | [API contracts](docs/API_CONTRACTS.md) |
| How do local, cloud and vision routes behave? | [AI providers](docs/AI_PROVIDERS.md) |
| How are text, bubbles and split strips handled? | [OCR pipeline](docs/OCR_PIPELINE.md) |
| What can be requested, sent or retained? | [Security](docs/SECURITY.md) and [privacy](docs/PRIVACY.md) |
| What does the reader see? | [Interaction design](docs/UI_UX.md) |
| What proves a phase works? | [Testing and benchmarks](docs/TESTING.md) |
| How should future changes be coordinated? | [Contributor guide](AGENTS.md) |
