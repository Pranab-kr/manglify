# Verification and benchmarks

Phase files specify the commands to create and run. They describe future tooling. All commands start in the project root. Each gate records machine, versions, input IDs, command, outcome and outstanding limitations in `docs/results/phase-NN.md`. Use synthetic payloads for transport tests. Inspect real samples locally without committing source pages, exported pages, prompts or credentials.

## Fixture inventory

| ID | Controlled input | Required observation |
| --- | --- | --- |
| JA | Vertical Japanese, furigana, two panels and a narrow balloon | Correct dialogue grouping and right-to-left order. English stays inside the annotated safe area or uses an explicit caption. |
| KO | Korean strip with two neighboring balloons and one line crossing a tile boundary | Each dialogue group appears once in top-to-bottom order. |
| ZHS / ZHT | One Simplified and one Traditional Chinese page with distinct script characters | Record errors per script, including unsupported glyphs. |
| SEAM | One balloon split across two separate files and a negative pair with adjacent unrelated balloons | One logical translation for the positive pair, two for the negative. No neighboring request in page-only mode. |
| ART | Gradient, unboxed narration, sound effect and a blank page | Preserve artwork and leave the blank page unchanged. |
| ORDER | Three pages with an ambiguous pronoun, repeated term and edited earlier line | Context follows page order. Changed earlier text invalidates dependent results only. |

Use authorized representative pages for JA, KO, ZHS and ZHT plus reproducible synthetic versions for CI. Annotate source text, language, panel order, group membership, text bounds, safe areas and intended meaning. Include at least one ordinary enclosed bubble per script. Store synthetic fixtures and metadata only in source control.

## Measurements and acceptance

- Measure text detection precision and recall with one-to-one matching at IoU ≥ 0.5. Report grouping errors separately. Character error rate is edit distance divided by reference characters after Unicode NFC and whitespace normalization. Report each script separately and list corrections.
- Check that every required reference group has one final output, order matches the annotation, no unrelated border or art is covered and at least one enclosed bubble per script fits automatically. Report manual rescues separately. Phase 0 requires a complete result for each sample, with reviewed English meaning and any corrections recorded.
- Record first request after loading weights separately from repeated warm runs and cache hits. Time decode, OCR, translation and rendering independently. Take at least five warm runs per fixture for a median. Use at least 20 for a p95 and report sample counts. Record model versions, image dimensions, RAM, whole-device peak VRAM, concurrency and any local LLM running alongside the worker.
- **Hardware and OS baselines** — support both **Linux** (x86_64) and **Windows** (x86_64) hosts for CPU and optional CUDA worker runs. Use the RTX 2050 with 4 GB of physical VRAM as the initial GPU reference, plus CPU-only runs. Phase 0 records the measured safe workload, headroom, fallback behavior and quality thresholds in `docs/results/phase-00.md`. Distinguish CPU support from GPU qualification and record OS/distro, kernel or build, and driver versions. Do not infer performance from available VRAM. Rerun that profile after model or resolution changes.
- A candidate fails on crashes, unhandled memory exhaustion, silent data loss, incorrect ID placement, unapproved network traffic or persisted image data. Compare other metrics against the approved Phase 0 thresholds. Report regressions and their resolution before marking a phase complete.

## Automated and manual evidence

| Layer | Checks |
| --- | --- |
| Shared | Vitest, contract fixtures, deterministic fake providers, cancellation and stale results, cache key changes and expiry |
| Worker | pytest with small deterministic fixtures, CPU smoke, optional measured GPU profile, limits, temporary storage and log inspection |
| Browser | Playwright for reader and demo interactions, installed extensions on target browsers, device and version records, screenshots only from synthetic pages |
| Privacy | Monitor network requests, temporary file writes during the entire request, cache contents and exports. Include failures and cancellation. Check that local-only mode generates no external inference traffic. |
| Release | Run builds from lockfiles, verify permissions and artifacts, repeat the device matrix, record hashes and distribution limitations |

API mocks prove protocol behavior only. Record live local and consented cloud checks separately. Never treat a missing device, key or language sample as a passing test.
