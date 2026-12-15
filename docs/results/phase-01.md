# Phase 1 Shared Core Results

- Date: 2026-12-15
- Roadmap: [PLAN.md](../../PLAN.md)
- Phase checklist: [Phase 1 plan](../phases/phase-01-shared-core.md)
- Contracts spec: [API_CONTRACTS.md](../API_CONTRACTS.md)
- AI providers spec: [AI_PROVIDERS.md](../AI_PROVIDERS.md)
- OCR geometry spec: [OCR_PIPELINE.md](../OCR_PIPELINE.md)
- Security & privacy specs: [SECURITY.md](../SECURITY.md), [PRIVACY.md](../PRIVACY.md)

> [!NOTE]
> All Phase 1 automated checks run strictly offline with synthetic v1 contract fixtures, injected fake `fetch` transports, a fake clock, and `fake-indexeddb`. No live provider credentials or live local/cloud endpoints were used (see [Phase 0 results](phase-00.md) for the remaining live LLM endpoint and private-sample evidence items).

## Machine Environment & Pinned Toolchain

| Component | Measured / Pinned Version |
| --- | --- |
| OS | Microsoft Windows 11 Home Single Language (PowerShell 5.1) |
| Node.js | `v26.12.1` |
| pnpm | `12.21.0` (pinned via `packageManager: "pnpm@12.21.0"`) |
| TypeScript | `7.0.2` (`tsc` native build & strict browser-only `types: []` for `src/`) |
| Turborepo | `2.11.14` |
| Biome | `2.6.11` |
| Zod | `4.6.7` |
| Vitest / Vite | `5.1.2` / `8.4.4` |
| `fake-indexeddb` | `6.2.9` |
| `ajv` / `ajv-formats` / `tsx` | `8.20.0` / `3.0.1` / `4.23.16` |

## Implemented Architecture & Deliverables

1. **Workspace & Package Exports**:
   - Root configuration: [package.json](../../package.json), [pnpm-workspace.yaml](../../pnpm-workspace.yaml), [pnpm-lock.yaml](../../pnpm-lock.yaml), [turbo.json](../../turbo.json), [tsconfig.base.json](../../tsconfig.base.json), [biome.json](../../biome.json).
   - Shared package `@manglify/shared`: [packages/shared/package.json](../../packages/shared/package.json), [tsconfig.json](../../packages/shared/tsconfig.json) (`types: []` enforcing browser-only runtime globals), [tsconfig.test.json](../../packages/shared/tsconfig.test.json), [vitest.config.ts](../../packages/shared/vitest.config.ts).
   - ESM + `.d.ts` exports verified for `.`, `./contracts`, `./ai`, and `./cache`.
2. **Version 1 Contracts, Fixtures, and Geometry Helpers**:
   - [schemas.ts](../../packages/shared/src/contracts/schemas.ts) and [coordinates.ts](../../packages/shared/src/contracts/coordinates.ts) exported via [contracts/index.ts](../../packages/shared/src/contracts/index.ts).
   - Strict Zod v4 schemas (`z.strictObject`), version `1` literal enforcement, bounded finite normalized boxes (`0 <= x,y`, `width,height > 0`, `x+width <= 1`, `y+height <= 1`), 6-digit `#RRGGBB` hex colors, `0..1 | null` confidence, unique bubble/patch/line IDs, orphan patch prevention, raw WebP base64 RIFF/VP8/VP8L/VP8X header + 4 MiB / 32 MP bounds inspection, `validateTranslationCoverage`, and seam strip coordinate inversion (`sourceY = cropTop + (stripY - offset) / scale` + horizontal transform).
   - 9 JSON Schemas and 23 fixtures (11 valid including empty, JA, KO, ZHS, ZHT; 12 invalid) committed under [contracts/v1/](../../contracts/v1/) and verified via [check-contracts.ts](../../packages/shared/scripts/check-contracts.ts).
3. **Browser-Safe AI Client, Policy, Prompts, Parser, and Router**:
   - [types.ts](../../packages/shared/src/ai/types.ts), [presets.ts](../../packages/shared/src/ai/presets.ts), [policy.ts](../../packages/shared/src/ai/policy.ts), [prompts.ts](../../packages/shared/src/ai/prompts.ts), [parser.ts](../../packages/shared/src/ai/parser.ts), [client.ts](../../packages/shared/src/ai/client.ts), and [router.ts](../../packages/shared/src/ai/router.ts).
   - URL normalization (bare origin `/v1`, trailing slashes, preserved prefixes like `/api/v1` and `/v1beta/openai`, custom path overrides), URL credential rejection, plain HTTP rejection on non-loopback endpoints, `redirect: "error"`, network policy independent of `provider.route`, origin-bound credentials + consent grants, mid-job consent revocation check, forbidden `optionalParameters` blocking, auto-mode single parameter-strip retry, `<think>` and code-fence stripping, literal apology preservation (`"I'm sorry"`), explicit refusal separation, truncated JSON line salvage, 4-attempt per-destination batch cap / 2 transient `Retry-After` retries, immediate abort cancellation, oldest-context pruning + region-boundary batching, and single-hop consented fallback with separate per-destination `TranslatePageResponse` provenance.
4. **Canonical WebCrypto Hashing & Isolated Local Stores**:
   - [keys.ts](../../packages/shared/src/cache/keys.ts), [records.ts](../../packages/shared/src/cache/records.ts), and [store.ts](../../packages/shared/src/cache/store.ts).
   - Canonical sorted-key JSON + WebCrypto `crypto.subtle.digest("SHA-256", ...)`, omitted vs empty value distinction, OCR key isolation from model/prompt changes, field-by-field strict record constructors stripping `TemporaryPatch.webpBase64` and extra secrets, separate `ocr` / `translation` / `edits` stores, profile isolation, cache-off mode, 30-day default expiry enforced on lookup + startup sweep, and combined byte-budget LRU eviction implemented in both `MemoryCacheStore` and `IndexedDbCacheStore`.
5. **Continuous Integration**:
   - [.github/workflows/ci.yml](../../.github/workflows/ci.yml) runs `pnpm install --frozen-lockfile`, `pnpm contracts:check`, `pnpm typecheck`, `pnpm lint`, `pnpm test`, `pnpm build`, and ESM export verification without live credentials.

## Verification Gate Output

All commands below were executed from repository root `C:\Users\prana\Downloads\coding\Manglify` with exit code `0`:

| Command | Outcome | Observed Scope & Summary |
| --- | --- | --- |
| `pnpm install` | **Passed** (`34ms`) | Workspace lockfile synced (`pnpm@12.21.0`). |
| `pnpm install --frozen-lockfile` | **Passed** (`50ms`) | Supply-chain policy check passed (139 entries); lockfile clean. |
| `pnpm contracts:check` | **Passed** | `contracts:check passed (9 schemas, 11 valid fixtures, 12 invalid fixtures).` |
| `pnpm typecheck` | **Passed** (`978ms`) | `@manglify/shared`: `tsc -p tsconfig.json --noEmit` (browser-only `types: []`) + `tsc -p tsconfig.test.json --noEmit`. |
| `pnpm lint` | **Passed** (`23ms`) | `biome check .`: 62 files checked, 0 errors, 0 warnings. |
| `pnpm test` | **Passed** (`1.21s`) | Vitest `5.1.2`: 3 test files, **36 tests passed** (`contracts.test.ts`: 10, `provider.test.ts`: 13, `cache.test.ts`: 13). |
| `pnpm build` | **Passed** (`268ms`) | Emitted ESM `.js` + `.d.ts` + `.map` artifacts under `packages/shared/dist/`. |
| Node ESM import smoke check | **Passed** | Imported `./packages/shared/dist/index.js`, `./contracts/index.js`, `./ai/index.js`, `./cache/index.js` (`89 / 52 / 24 / 13` exports). |

## Limitations & Deferred Verification

- **Synthetic/Mock Scope**: HTTP transport tests in [provider.test.ts](../../packages/shared/tests/provider.test.ts) use an injected fake `fetch`; IndexedDB tests in [cache.test.ts](../../packages/shared/tests/cache.test.ts) use `fake-indexeddb`. Live browser IndexedDB storage quota behavior and real OpenAI-compatible local/cloud endpoints are not exercised in Phase 1 (Phase 0 retains its `Blocked` note for live LLM runs and real private manga pages).
- **CI Execution**: [.github/workflows/ci.yml](../../.github/workflows/ci.yml) has been authored and locally mirrored command-for-command; GitHub Actions runner execution will occur on push/PR.
- **No Node Runtime Dependencies**: Verified via TypeScript `types: []` build constraint and source inspection that `packages/shared/src/` uses WebCrypto, standard `fetch`/`URL`/`AbortController`, and standard `IndexedDB` with zero `node:*` imports.
