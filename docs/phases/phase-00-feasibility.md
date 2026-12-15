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

- [ ] Check `node --version`, `pnpm --version`, `uv --version` and `nvidia-smi`. The previous Windows check found Node 26, pnpm 12 and a 4 GB RTX 2050. Verify the Python executable, since a Windows Store alias can exist without an interpreter. Install uv and run `uv python install 3.11` if needed.
- [ ] Create `experiments/feasibility/pyproject.toml`, `run.py`, `tests/test_samples.py` and a root `.gitignore` covering private fixtures, reports with source data, secrets, model weights and environments. Lock compatible CPU dependencies and a separate optional GPU profile.
- [ ] Add a failing fixture check for missing JA, KO, ZHS, ZHT, SEAM or ART annotations. Create synthetic inputs plus a local manifest under `experiments/feasibility/private/` for authorized representative samples. Validate IDs, expected dialogue and safe areas before loading models.
- [ ] Record candidate source, license, checksum, runtime and script coverage. Prepare weights explicitly. Run `uv run --project experiments/feasibility pytest experiments/feasibility/tests` and confirm the valid manifest passes and an incomplete one fails.

## 2. Prove placement and translation

- [ ] Create `probe.py` with `process_sample(sample, device, endpoint)`. First assert a split synthetic line produces one logical region and two neighboring balloons stay distinct.
- [ ] Compare detector masks with a contour-based interior estimate. Try manga-ocr for JA and suitable PaddleOCR models for KO, ZHS and ZHT. Record misses, incorrect associations and manual rescues per script. Render English using a measured font and a safe solid fill or adjacent caption.
- [ ] Implement `run.py` options `--device cpu|cuda`, `--provider local|cloud` and `--offline`. Read keys from the environment. Test that offline plus cloud is rejected before opening a socket. Keep originals and preview rasters in memory.
- [ ] Review the page output locally. Send only approved sample text to a cloud endpoint for comparison. Test the same region IDs on a local OpenAI-compatible model. Check meaning, position, overflow and preservation of the original when a line is missing.

## 3. Measure the usable workload

- [ ] Run `uv run --project experiments/feasibility python experiments/feasibility/run.py --device cpu --provider local --offline` with prepared weights and external networking blocked.
- [ ] Repeat with `--device cuda --provider local --offline` on the reference machine and `--device cpu --provider cloud` on approved text. Measure stage timings, peak RAM/VRAM and behavior with concurrent local model residency. Force an unavailable accelerator and verify CPU retry or an explicit limit.
- [ ] Record input sizes, viable model revisions, safe queue depth, CPU fallback, per-script quality thresholds and warm-latency targets. Explain any excluded GPU workload. Select the smallest profile that meets the reviewed quality bar.

## Verification gate

- [ ] All four scripts produce reviewed English results with at least one automatically placed balloon each. Both seam cases pass. No artwork is erased on an uncertain region.
- [ ] Document actual local and cloud outcomes, resource measurements and repeatable commands. A missing endpoint remains unverified. A GPU failure can qualify a CPU-only baseline only after a measured CPU pass and documented scope change.
- [ ] Update [decisions](../DECISIONS.md) with the selected baseline. If a required script or placement test fails, record the failure and retry the experiment before production work.
