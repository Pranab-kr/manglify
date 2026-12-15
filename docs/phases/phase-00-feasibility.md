# Phase 0 — Feasibility implementation plan

> For agentic workers, use the executing-plans skill to work through the checkboxes in order.

**Goal** — Prove that representative pages can be read in English before building production packages.

**Architecture** — Use a disposable local script to process user-authorized images and preview overlays in memory. Keep reference annotations separate from private samples.

**Stack** — Python 3.11, uv, Pillow, ONNX Runtime, candidate recognizers and an HTTP client.

**Depends on** — None · [Roadmap](../../PLAN.md) · [Testing](../TESTING.md) · [OCR pipeline](../OCR_PIPELINE.md) · [Providers](../AI_PROVIDERS.md)

## Global constraints

Follow [security](../SECURITY.md) and [privacy](../PRIVACY.md). Run commands from the project root. Record results in `docs/results/phase-00.md`.

## Review focus

Check vertical text, both Chinese scripts, split balloons, failed placement and memory exhaustion.

## 1. Prepare a reproducible experiment

- [x] Check `node --version`, `pnpm --version`, `uv --version` and `nvidia-smi`. The previous Windows check found Node 26, pnpm 12 and a 4 GB RTX 2050. Verify the Python executable, since a Windows Store alias can exist without an interpreter. Install uv and run `uv python install 3.11` if needed.
- [x] Create `experiments/feasibility/pyproject.toml`, `run.py`, `tests/test_samples.py` and a root `.gitignore` covering private fixtures, reports with source data, secrets, model weights and environments. Lock compatible CPU dependencies and a separate optional GPU profile across both `win32` (AMD64) and `linux` (x86_64).
- [ ] Add a failing fixture check for missing JA, KO, ZHS, ZHT, SEAM or ART annotations. Create synthetic inputs plus a local manifest under `experiments/feasibility/private/` for authorized representative samples. Validate IDs, expected dialogue and safe areas before loading models. *(Synthetic fixtures, validator, and failing annotation tests passed; no user-authorized real samples exist in `experiments/feasibility/private/`, so `test_optional_private_manifest_validates_when_present` skipped.)*
- [x] Record candidate source, license, checksum, runtime and script coverage. Prepare weights explicitly. Run `uv run --project experiments/feasibility pytest experiments/feasibility/tests` and confirm the valid manifest passes and an incomplete one fails. *(21 passed, 1 skipped on optional private manifest.)*

## 2. Prove placement and translation

- [x] Create `probe.py` with `process_sample(sample, device, endpoint)`. First assert a split synthetic line produces one logical region and two neighboring balloons stay distinct.
- [x] Compare detector masks with a contour-based interior estimate. Try manga-ocr for JA and suitable PaddleOCR models for KO, ZHS and ZHT. Record misses, incorrect associations and manual rescues per script. Render English using a measured font and a safe solid fill or adjacent caption.
- [x] Implement `run.py` options `--device cpu|cuda`, `--provider local|cloud` and `--offline`. Read keys from the environment. Test that offline plus cloud is rejected before opening a socket. Keep originals and preview rasters in memory.
- [ ] Review the page output locally. Send only approved sample text to a cloud endpoint for comparison. Test the same region IDs on a local OpenAI-compatible model. Check meaning, position, overflow and preservation of the original when a line is missing. *(Local layout/position/overflow/missing-ID preservation and local loopback mock `/chat/completions` protocol test passed; live local Ollama/LM Studio and live `--provider cloud` endpoints remain unverified without a running local LLM server or API keys.)*

## 3. Measure the usable workload

- [x] Run `uv run --project experiments/feasibility python experiments/feasibility/run.py --device cpu --provider local --offline` with prepared weights and external networking blocked.
- [ ] Repeat with `--device cuda --provider local --offline` on the reference machine and `--device cpu --provider cloud` on approved text. Measure stage timings, peak RAM/VRAM and behavior with concurrent local model residency. Force an unavailable accelerator and verify CPU retry or an explicit limit. *(`--device cuda --provider local --offline` on RTX 2050 4 GB and forced-unavailable CPU fallback passed; live `--device cpu --provider cloud` run remains unverified because no provider API key is configured.)*
- [x] Record input sizes, viable model revisions, safe queue depth, CPU fallback, per-script quality thresholds and warm-latency targets. Explain any excluded GPU workload. Select the smallest profile that meets the reviewed quality bar. *(Recorded in [phase-00 results](../results/phase-00.md).)*

## Verification gate

- [x] All four scripts produce reviewed English results with at least one automatically placed balloon each. Both seam cases pass. No artwork is erased on an uncertain region. *(Verified on synthetic fixtures with reference/mock English translations; real private pages and live LLM outputs remain unverified.)*
- [ ] Document actual local and cloud outcomes, resource measurements and repeatable commands. A missing endpoint remains unverified. A GPU failure can qualify a CPU-only baseline only after a measured CPU pass and documented scope change. *(Measurements, repeatable commands, CPU+RTX 2050 CUDA benchmarks, and explicit unverified endpoint list documented in [phase-00 results](../results/phase-00.md); gate stays open pending live local LLM, live cloud comparison, and private sample checks.)*
- [x] Update [decisions](../DECISIONS.md) with the selected baseline. If a required script or placement test fails, record the failure and retry the experiment before production work.
