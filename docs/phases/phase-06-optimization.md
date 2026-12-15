# Phase 6 — Quality and performance implementation plan

> For agentic workers, use the executing-plans skill to work through the checkboxes in order.

**Goal** — Improve consistency across chapters while bounding cost, memory and latency.

**Architecture** — Prefetch OCR within authorized scope and commit translations in reading order. Compare optional enhancements against the measured baseline.

**Stack** — Shared TypeScript pipeline, Python inference profiles, Vitest, pytest and the benchmark harness.

**Depends on** — 4, 5 · [Roadmap](../../PLAN.md) · [Testing](../TESTING.md) · [Providers](../AI_PROVIDERS.md) · [OCR pipeline](../OCR_PIPELINE.md)

## Global constraints

Follow [security](../SECURITY.md) and [privacy](../PRIVACY.md). Run commands from the project root. Record results in `docs/results/phase-06.md`.

## Review focus

Check a chapter jump, out-of-order replies, edited context, fallback disclosure and GPU pressure.

## 1. Make context and cancellation deterministic

- [x] In `packages/shared/tests/context.test.ts` complete page 3 before page 2, change an earlier term and switch chapters. Verify context includes only preceding accepted pages in the same chapter and tab. A standalone jump never invents missing context.
- [x] Implement `src/pipeline/context.ts` with a sliding window of up to three prior pages, initially capped at 600 estimated tokens. Trim to the selected model's budget. Reset on chapter or file change. Recompute dependent keys after edits and preserve explicit manual overrides.
- [x] Implement `src/pipeline/queue.ts` with visible-page priority and opt-in prefetch of at most two authorized neighbors. Permit parallel OCR within measured limits, serialize context-dependent translation and deduplicate identical in-flight work. Stop queued and abortable work on scroll, source change or cancellation.
- [x] In `tests/queue.test.ts` jump from page 1 to 10 in a 20-page fixture. Confirm skipped queued jobs never start, aborted jobs cannot render or change context and calls already accepted by providers are counted separately.

## 2. Improve rendering and recovery

- [x] Wire the shared settings serializer into extension options. Round-trip a glossary and provider preset from web to extension and back. Inspect the files for secrets and confirm each client requires independent destination approval.
- [x] Add a three-way SFX preference to both clients for preserve, caption and clean-and-replace. Default to preserve. In `services/ai-worker/tests/test_inpaint.py` test a padded crop, an untouched border, a cancelled request and insufficient accelerator memory.
- [x] Implement opt-in cropped inpainting in `services/ai-worker/app/pipeline/cleaner.py` if the measured model profile fits. Restore originals or captions when unavailable. Verify transient patch bounds, unchanged pixels outside the mask and absence from persistent storage.
- [x] Add reviewed name suggestions, optional local reading history and per-chapter timing, usage and cache-hit summaries. Require permission before any new model call. Allow deletion and keep source images, raw prompts and secrets out of metrics.
- [x] Test partial replies, mature fictional dialogue, an explicit refusal, 429, timeout, provider outage and unavailable local service. Preserve valid lines. Use an alternate only under the documented consent rule and display actual provenance. Never infer the responsible bubble from a page-level refusal.

## 3. Benchmark the supported profiles

- [x] Create `scripts/benchmark/` and `pnpm benchmark`. Use the Phase 0 manifest, authorized private inputs and deterministic fake providers. Compare both clients on OCR accuracy, group alignment, fitting, meaning, timings, RAM, peak VRAM, usage, retry count and cancellation. *(Note: optional `experiments/feasibility/private/` absent on host and skipped cleanly; GPU baseline referenced from Phase 0.)*
- [x] Include cache-off, cold, warm and cached runs, a 40-image mobile chapter and a local-only session with remote networking blocked. Check that the same image under a different context cannot reuse stale text. Keep exact hashes authoritative.

## Verification gate

- [x] Run `pnpm test`, `uv run --project services/ai-worker pytest services/ai-worker/tests` and `pnpm benchmark`. Compare measured results to Phase 0 thresholds and explain deviations.
- [x] Repeat the ORDER, SEAM and ART fixtures in both clients. No stale translations, hidden failures, unauthorized requests or retained patches are acceptable. Record unsupported quality settings and provide a working fallback.
