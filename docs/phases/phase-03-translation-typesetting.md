# Phase 3 — Translation and typesetting implementation plan

> For agentic workers, use the executing-plans skill to work through the checkboxes in order.

**Goal** — Turn an image into an editable English overlay using the shared client and real OCR worker.

**Architecture** — Prove the full pipeline in a small browser harness. Reuse its rendering plan in the extension, web reader and exporter.

**Stack** — TypeScript, Vite, Vitest, Playwright, Canvas and browser font metrics.

**Depends on** — 2 · [Roadmap](../../PLAN.md) · [Testing](../TESTING.md) · [Architecture](../ARCHITECTURE.md) · [OCR pipeline](../OCR_PIPELINE.md) · [Reader behavior](../UI_UX.md)

## Global constraints

Follow [security](../SECURITY.md) and [privacy](../PRIVACY.md). Run commands from the project root. Record results in `docs/results/phase-03.md`.

## Review focus

Check cross-file clipping, wrong panel order, exhausted font space, stale edits and invalid vision coordinates.

## 1. Assemble page jobs

- [ ] In `packages/shared/tests/page.test.ts` simulate source replacement during OCR, cancellation during translation, an OCR correction and two pages with colliding region IDs. Require source-scoped identities and no stale writes.
- [ ] Implement `packages/shared/src/pipeline/page.ts` with `translateSource(source, settings, signal)`. Resolve consent, check OCR and translation caches independently, send only the selected input and return per-region results and progress. Snapshot generation and manual edit revisions.
- [ ] Add `tests/seams.test.ts` for the positive and negative SEAM cases, differently scaled files and page-only authorization. Assert one translation and two clipped fragments for the positive pair. Unit-test inverse mapping within one source pixel.
- [ ] Implement `src/pipeline/seams.ts` for bounded edge crops, coordinate mapping, logical IDs and deduplication. Add `order.ts` for panel-aware ordering, direction overrides and deterministic ties.

## 2. Fit and inspect text

- [ ] Use `tests/layout.test.ts` to check narrow balloons, long words, missing interiors, an unloaded font, dense paragraphs and unboxed narration. Require a caption when the minimum size overflows.
- [ ] Implement `src/layout/fit.ts` and `render-plan.ts`. Produce measured lines, positions, fill, ink, clipping and optional transient patches. Render only confirmed replacements. Preserve the source for failed lines.
- [ ] Add `src/ai/vision.ts` with explicit destination approval, verified image capability and bounded request size. In `tests/vision.test.ts` reject off-page geometry and verify transcript fallback and zero image forwarding on provider failure.

## 3. Prove the workflow in a local harness

- [ ] Create `apps/demo/` as `@manglify/demo` with a file picker, selection tool, provider settings, correction controls, compare switch and an overlay driven by the shared render plan. Bundle a licensed comic font with fallback metrics.
- [ ] Add `apps/demo/tests/reader.spec.ts` and a `test:e2e` script. Use synthetic workers to verify placement after resize, undo, line retry, no network calls on compare and correct behavior after a late response.

## Verification gate

- [ ] Run `pnpm --filter @manglify/shared test`, `pnpm --filter @manglify/demo build` and `pnpm --filter @manglify/demo test:e2e`. Confirm all assertions pass.
- [ ] Start the Phase 2 worker and `pnpm --filter @manglify/demo dev`. Complete JA, KO, ZHS, ZHT and SEAM runs in a browser. Review the approved cloud text and fully local routes separately. Report placement and translation against the baseline.
- [ ] Confirm correcting OCR reuses detection, retrying a region preserves neighboring lines and disabling consent leaves originals visible. Record direct vision as experimental until a live model passes placement review.
