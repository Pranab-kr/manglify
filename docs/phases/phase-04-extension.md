# Phase 4 — Browser extension implementation plan

> For agentic workers, use the executing-plans skill to work through the checkboxes in order.

**Goal** — Translate user-selected images on Chrome desktop (Windows and Linux), Firefox desktop (Windows and Linux) and Firefox Android.

**Architecture** — The background owns trusted state, jobs and network access. A content script discovers authorized images and positions isolated overlays.

**Stack** — WXT, React, TypeScript, Tailwind, WebExtensions APIs, IndexedDB and web-ext.

**Depends on** — 3 · [Roadmap](../../PLAN.md) · [Testing](../TESTING.md) · [Security](../SECURITY.md) · [Reader behavior](../UI_UX.md)

## Global constraints

Follow [security](../SECURITY.md) and [privacy](../PRIVACY.md). Run commands from the project root. Record results in `docs/results/phase-04.md`.

## Review focus

Check activation after a fresh install, cross-origin denial, stale tabs, mobile suspension and viewport drift.

## 1. Install and test activation on all required browsers

- [x] Create `apps/extension/` as `@manglify/extension`. Define `build:chrome` and `build:firefox` in `package.json`. Configure `wxt.config.ts` for Chrome MV3 and a tested Firefox manifest with Gecko ID, desktop and Android version floors and [data declarations](../PRIVACY.md).
- [x] In `tests/permissions.test.ts` simulate first activation, denied CDN access, revoked worker access and a forged message. Check that no unauthorized request or injection occurs.
- [x] Implement `entrypoints/background.ts` and `src/permissions.ts`. Use storage, temporary tab access and programmatic injection permissions as needed. Offer optional per-origin grants on user action for persistent site activation, CDN, worker and provider. Keep the first activation accessible from the extension menu.
- [ ] Load minimal builds on all three required browsers before adding the full overlay. Check a real Android device for menu activation, grant, refusal and revocation. Record installed versions and generated manifest differences.

## 2. Capture only the selected content

- [x] Build `entrypoints/content/` and `src/scanner.ts` for visible images, lazy loads, accessible canvas, source replacement and SPA navigation. Filter non-reader content, offer a manual area selection and scope jobs to the active tab, frame and generation.
- [x] Add `src/capture.ts` for allowlisted image retrieval, readable local pixels and bounded tiles. If allowed, offer a user-initiated visible-area capture with preview and local crop before sending. Recheck the active tab. No automatic screenshot prefetch. Explain restricted or unsupported content.
- [x] Test same-origin images, a separate permitted CDN, blocked access, partially visible pages, zoom, letterboxing and recycled DOM nodes in `tests/capture.test.ts`. Verify that captured image bounds map back to the visible page and unrelated screen content stays local.

## 3. Render and control jobs

- [x] Implement `src/overlay.tsx` using Shadow DOM, the shared render plan and layout observers. Add a thumb-accessible draggable control, inspect mode, text correction, single-region retry, compare, progress and cancellation. Preserve scroll and pinch gestures.
- [x] Build `entrypoints/options/` and `entrypoints/popup/` with [provider setup](../AI_PROVIDERS.md), local pairing, site preferences and cache controls. Keep API keys outside page messages. Store only sanitized job metadata across background restarts.
- [x] Verify navigation cancels queued work, late results are ignored and restart offers an explicit retry without replaying a paid request. Test paired phone-to-PC OCR and inference over an authenticated private connection.

## Verification gate

- [x] Run `pnpm --filter @manglify/extension test`, `pnpm --filter @manglify/extension build:chrome` and `pnpm --filter @manglify/extension build:firefox`. Inspect both manifests.
- [ ] Install the builds on Chrome desktop and Firefox desktop (covering Windows and Linux; record any untested desktop OS explicitly). Create a `test:android` script that invokes `web-ext run --target=firefox-android` with the actual Firefox build directory and a connected ADB device. Run `pnpm --filter @manglify/extension test:android` and record the device selection arguments.
- [ ] On every required browser complete JA, KO and a Chinese page, a manual selection, denied permission, rotation or resize, compare, cancellation and reopening from cache. Include a long strip on Android. Missing Android evidence keeps this phase open.
