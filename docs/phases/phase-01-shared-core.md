# Phase 1 — Shared core implementation plan

> For agentic workers, use the executing-plans skill to work through the checkboxes in order.

**Goal** — Give all clients the same validated contracts, provider rules and storage behavior.

**Architecture** — Create the pnpm workspace and use an injected fetch transport and storage adapter. Test synthetic worker and provider exchanges before integrating either service.

**Stack** — TypeScript, pnpm, Turborepo, Zod, Vitest, Biome and WebCrypto.

**Depends on** — 0 · [Roadmap](../../PLAN.md) · [Testing](../TESTING.md) · [Contracts](../API_CONTRACTS.md) · [Providers](../AI_PROVIDERS.md)

## Global constraints

Follow [security](../SECURITY.md) and [privacy](../PRIVACY.md). Run commands from the project root. Record results in `docs/results/phase-01.md`.

## Review focus

Check custom base paths, partial replies, consent revocation, cache invalidation and accidental persistence of image content.

## 1. Bootstrap and define contracts

- [x] Create root `package.json`, `pnpm-workspace.yaml`, `turbo.json`, `tsconfig.base.json`, `biome.json` and `packages/shared/package.json`. Pin verified versions. Include `apps/*` and `packages/*`. Expose root `typecheck`, `lint`, `test` and `build` scripts, plus ESM and type exports for `@manglify/shared`.
- [x] In `packages/shared/tests/contracts.test.ts` reject unknown versions, invalid boxes, duplicates, orphan patches and missing output IDs. Run `pnpm --filter @manglify/shared test` to observe the missing contract failures.
- [x] Implement `src/contracts/index.ts` in the shared package. Export the schemas, inferred types, `parseOcrPage` and coordinate helpers. Add `pnpm contracts:check` to compare generated schemas with committed `contracts/v1/` fixtures. Include empty pages and both Chinese scripts.

## 2. Build provider and consent handling

- [x] Add `tests/provider.test.ts` with a fake fetch transport. Assert correct paths for bare origins, custom prefixes and trailing slashes, manual model entry on discovery failure and absent Authorization for an empty key.
- [x] Implement `src/ai/client.ts`, `presets.ts` and `policy.ts`. Expose `fetchModels`, `testConnection` and `translatePage`. Resolve provider credentials only after checking destination, mode, permission and cancellation. Follow the documented capability and retry limits.
- [x] Add parser tests for reordered, missing, repeated and foreign IDs, fenced JSON, leading reasoning blocks, literal apologies, truncation, auth errors and explicit refusals. Assert no retries after abort and no outbound cloud request on an unapproved route.
- [x] Implement `src/ai/parser.ts`, `prompts.ts` and `router.ts`. Preserve successful lines, classify failures and report the actual provider. Run the provider suite again and inspect the mock request bodies for image or key leakage.

## 3. Separate stored data from rendering assets

- [x] In `tests/cache.test.ts` inject a temporary WebP patch and sentinel secret. Assert neither reaches serialized storage. Change one prompt, model, direction, context or corrected line at a time and verify the appropriate key changes.
- [x] Implement `src/cache/keys.ts` and `records.ts` with `buildOcrKey`, `buildTranslationKey` and strict record constructors. Add IndexedDB and memory adapters, profile isolation, expiry, byte-limited eviction and clearing. Use a fake clock and a fake IndexedDB for unit tests.
- [x] Create `.github/workflows/ci.yml` to install from the lockfile and run contract, type, lint, test and build checks without live credentials.

## Verification gate

- [x] Run `pnpm install --frozen-lockfile` after generating the lockfile, then `pnpm contracts:check`, `pnpm typecheck`, `pnpm lint`, `pnpm test` and `pnpm build`. All must exit successfully and emit importable shared ESM and types.
- [x] Verify an OCR hit survives a model change, a translation hit does not, expired data is removed and revoked consent prevents any new request.
