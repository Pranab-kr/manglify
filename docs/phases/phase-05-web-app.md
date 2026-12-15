# Phase 5 — Web reader and editor implementation plan

> For agentic workers, use the executing-plans skill to work through the checkboxes in order.

**Goal** — Read local chapters, correct translations and export rendered pages from desktop or mobile.

**Architecture** — The Next.js app hosts a browser-side reader. The shared client handles translation and the same layout plan feeds preview and export.

**Stack** — Next.js App Router, React, Tailwind, browser workers, IndexedDB and Canvas.

**Depends on** — 3 · [Roadmap](../../PLAN.md) · [Testing](../TESTING.md) · [Reader behavior](../UI_UX.md) · [Contracts](../API_CONTRACTS.md)

## Global constraints

Follow [security](../SECURITY.md) and [privacy](../PRIVACY.md). Run commands from the project root. Record results in `docs/results/phase-05.md`.

## Review focus

Check archive expansion limits, file order, mobile memory, private settings transfer and preview-to-export alignment.

## 1. Read files safely

- [x] Create `apps/web/` as `@manglify/web` and the routes in [interaction design](../UI_UX.md). Add `tests/archive.test.ts` for natural file order, duplicates, corrupt images, nested archives and excessive expansion.
- [x] Implement `src/lib/archive.ts` and `src/workers/unpack.ts`. Accept JPEG, PNG, WebP and supported AVIF images, folders where available, ZIP and CBZ. Check file count, running expanded bytes and decoded pixels. Start with 500 entries and 256 MiB total expansion, then tune from device tests. Stop before allocating an oversized raster.
- [x] Decode only visible pages and a bounded neighbor window. Release object URLs and worker buffers on navigation. Test a CBR decoder separately for licensing and memory. Show a format notice if unavailable.
- [x] Build `src/app/reader/` for single pages, RTL spreads and gapless strips. Wire selection, page and chapter scopes, touch, keyboard, progress, SFX controls, compare and retry. Confirm no archive or file contents reach the Next.js server.

## 2. Edit and export

- [x] In `tests/studio.spec.ts` verify a corrected source line, an edited English line, a new region, removal, undo and a split balloon. Assert user edits survive delayed completion and remain attached after reselecting the same file.
- [x] Implement `src/app/studio/` and `src/lib/export.ts`. Use normalized edits and the shared render plan. Wait for fonts, clip seam fragments and stream pages into PNG/WebP or CBZ output. Bound export memory, report failures and release buffers on cancel.
- [x] Compare synthetic overlay and export positions within one source pixel at native size. When a patch has expired, preview the caption fallback or regenerate after authorization before export.

## 3. Manage settings and terminology

- [x] Implement `src/app/glossaries/` for series terms, notes, tone and overrides. Re-translate a page after a glossary change and assert a translation miss with an OCR hit.
- [x] Implement `src/app/settings/` with local and cloud connection tests, manual model entry, custom prompts, cache controls and blocked-origin help. Reuse the shared route policy. Supply a redacted JSON settings and glossary export with explicit import review. Implement the web side and shared serializer here. Complete the extension integration in Phase 6 once both clients exist.
- [x] Test a synthetic secret and untrusted profile import in `tests/settings.test.ts`. Ensure secrets and permissions never transfer, a new endpoint cannot reuse a key and a blocked HTTPS-to-LAN connection receives actionable setup advice.

## Verification gate

- [x] Create and run `pnpm --filter @manglify/web test`, `pnpm --filter @manglify/web test:e2e`, `pnpm --filter @manglify/web typecheck` and `pnpm --filter @manglify/web build`. Require successful archive, editing, settings and export tests.
- [ ] On desktop Chromium and Firefox, Android and iOS browsers open an image and CBZ, translate, correct, compare, export and reopen. Record memory behavior and unsupported file features. Verify local reading without network access after the app is loaded.
