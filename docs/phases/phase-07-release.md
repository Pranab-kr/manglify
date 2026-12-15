# Phase 7 — Release implementation plan

> For agentic workers, use the executing-plans skill to work through the checkboxes in order.

**Goal** — Produce tested extension packages, web builds and self-hosting instructions with accurate support claims.

**Architecture** — Build from locked dependencies. Verify release artifacts and deployment settings against observed traffic and supported hardware.

**Stack** — GitHub Actions, WXT, web-ext, Docker Compose and Next.js.

**Depends on** — 6 · [Roadmap](../../PLAN.md) · [Testing](../TESTING.md) · [Browser targets](../../PLAN.md) · [Architecture](../ARCHITECTURE.md)

## Global constraints

Follow [security](../SECURITY.md) and [privacy](../PRIVACY.md). Run commands from the project root. Record results in `docs/results/phase-07.md`.

## Review focus

Check unexpected permissions, missing Android installation evidence, cold-start failures, data disclosures and deployment buffering.

## 1. Build and inspect artifacts

- [ ] Extend `.github/workflows/ci.yml` to run pinned TypeScript and Python checks, browser tests using synthetic fixtures, and production web and extension builds. Keep live model and real-device qualification separate from secret-free CI.
- [ ] Add `zip:chrome` and `zip:firefox` scripts in `apps/extension/package.json`, run Firefox lint on the generated build and inspect both packaged manifests. Check icons, version, permissions, data declarations, bundled fonts, model licenses, dependency notices, source archive and reproducible build instructions.
- [ ] Produce versioned archives and SHA-256 checksums. Record the exact signed or unsigned status. Test installed release candidates and repeat the relevant tests if signing or packaging changes them.

## 2. Verify devices and privacy

- [ ] Create `docs/results/browser-matrix.md` with browser version, OS (Windows, Linux, Android, iOS), device, artifact hash, installation route, permission outcome, overlay accuracy, memory behavior and known limitations. Repeat Phase 4 on Chrome desktop (Windows and Linux), Firefox desktop (Windows and Linux) and Firefox Android. Include restart, revocation, offline inference and a long chapter.
- [ ] Test Edge desktop, Brave desktop and Edge Android where available. Report Lemur and Quetta separately as experimental. Record missing coverage explicitly. Repeat the Phase 5 web reader and export checks on desktop, iOS and Android.
- [ ] Compare actual requests, permissions, temporary storage, diagnostics, caches and deletion controls to [privacy requirements](../PRIVACY.md). Verify first-run consent, changed destinations and revoked permissions. Confirm hosted ingress never buffers private images to disk before making a memory-only claim.
- [ ] Draft `apps/web/src/app/privacy/` and release listings from observed behavior. Include route-specific disclosures, limitations, support contacts and deletion steps. Use authorized sample artwork for screenshots.

## 3. Package local and paired deployments

- [ ] Add `services/ai-worker/Dockerfile`, `compose.yaml` and `docs/SELF_HOSTING.md`. Document both native Linux/Windows `uv` execution and Docker Compose self-hosting, with a CPU profile, loopback binding, explicit model preparation, health check, bounded streams and recovery instructions. Include CUDA only for qualified profiles (noting NVIDIA Container Toolkit on Linux). Keep external GPU hosting optional pending retention and authentication checks.
- [ ] Create `docs/MOBILE_LOCAL_LLM_GUIDE.md` for Firefox Android connecting to a paired PC using a private network such as Tailscale, authenticated services and restricted origins. Test loss of connectivity and removal of pairing. Document that phone loopback refers to the phone.
- [ ] Document a production web deployment with no provider secrets in client bundles and an explicit destination policy. Include upgrade, cache migration, rollback and deletion procedures. Prepare distribution artifacts separately from any public submission.

## Verification gate

- [ ] From a clean checkout run `pnpm install --frozen-lockfile`, `pnpm contracts:check`, `pnpm typecheck`, `pnpm lint`, `pnpm test`, `pnpm build` and the Phase 2 Python and Phase 3/5 browser gates. Require passing CI.
- [ ] Run `pnpm --filter @manglify/extension zip:chrome` and `pnpm --filter @manglify/extension zip:firefox`. Verify contents and checksums against the tested artifacts.
- [ ] Follow the self-hosting guide on a clean machine, run `docker compose up --build`, request `GET /health` and submit a synthetic page. Verify CPU OCR, authenticated pairing, recovery and deletion.
- [ ] Require passing evidence for every required target. List excluded platforms and optional features in the release notes. Do not claim store acceptance or publish artifacts based on local tests alone.
