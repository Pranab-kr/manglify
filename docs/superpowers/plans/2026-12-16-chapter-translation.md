# Chapter translation implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Start reading quickly, reduce provider calls and enable a no-key Chrome test.

**Architecture:** Keep the chapter queue in the extension, batch compatible text at the shared page translation boundary, and run Chrome translation in a document, not the background worker.

**Tech Stack:** TypeScript, WXT, React, Vitest, Playwright.

**Spec:** [Fast chapter translation](../specs/2026-12-16-chapter-design.md)

## Global constraints

Keep credentials in the trusted background, enforce existing permissions, and test with synthetic panels. Never switch from local to remote without consent.

## Review focus

- Lazy-loaded panels join once.
- Repeated bubble IDs stay attached to the correct panel.
- Long rate limits pause subsequent batches.
- Reload and cancel discard late work.
- Missing Chrome packs produce actionable guidance without provider calls.

### 1. Chapter queue and lifecycle

- [x] Extend `apps/extension/e2e/extension.spec.ts` to require offscreen translation without scrolling, lazy insertion, cancellation and stale-session cleanup. Run `pnpm --filter @manglify/extension test:e2e` and confirm the current one-panel lookahead fails.
- [x] Update `apps/extension/entrypoints/{popup/App,content/index}.tsx`, `apps/extension/src/overlay.tsx` and `browser-adapter.ts`. Start chapter work with visible images first, limit outstanding scans, display panel counts, and stop on invalid context or cancel.
- [x] Rebuild, rerun the extension test and commit.

### 2. Provider batching and recovery

- [ ] In `apps/extension/tests/jobs.test.ts`, require two compatible panels with identical local bubble IDs to share a request and receive distinct results. Simulate 429 with Retry-After, 503 and denied credentials. Run `pnpm --filter @manglify/extension test` and confirm missing batching.
- [ ] Add a dispatch hook in `packages/shared/src/pipeline/page.ts` and coordinate requests in `apps/extension/src/jobs.ts`. Group by session, provider settings, language and glossary, namespace IDs, respect token budgets and split replies by panel. Overlap scanning with translation. Share provider cooldowns, bound retries and distinguish permanent failures in `packages/shared/src/ai/client.ts`.
- [ ] Rerun tests, check request counts and commit.

### 3. Chrome on-device translation

- [ ] Add tests in `apps/extension/tests/translator.test.ts` for absent API, downloadable packs, successful sample, failed download and no remote calls. Run the extension tests before implementation.
- [ ] Implement `apps/extension/src/translator.ts`, expose a user-activated sample in `apps/extension/entrypoints/options/App.tsx` and handle local text in the active document through `apps/extension/src/protocol.ts` and `jobs.ts`. Separate translation caches. Keep existing provider selections.
- [ ] Run `pnpm typecheck`, `pnpm lint`, `pnpm test`, `pnpm build` and extension E2E. Verify real Chrome when available, record skipped checks and commit.
