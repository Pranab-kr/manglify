# Manglify Release Notes — `v0.1.0` (`ai-worker v0.2.0`)

**Release Status**: Unsigned Release Candidate — source, web build, Docker/Compose self-hosting definitions, and Chrome/Firefox MV3 extension archives are packaged and verified on Windows 11 (`x64`) against synthetic fixtures, Playwright Chromium, and Microsoft Edge Desktop (`159.0.4402.55`), plus native Python `uvicorn` OCR execution. **Not yet published** to Chrome Web Store or Firefox Add-ons (AMO), and **blocked** on unavailable physical/system browser targets (see [Browser Matrix](results/browser-matrix.md) and [Phase 7 Results](results/phase-07.md)).

---

## Included Artifacts & Reproducibility

| Component | Package / Version | Distribution Artifact | Signing / Publication Status |
| --- | --- | --- | --- |
| Shared Core (`@manglify/shared`) | `0.1.0` | Built ESM (`packages/shared/dist/`) | Workspace library |
| Chrome MV3 Extension (`@manglify/extension`) | `0.1.0` | `apps/extension/.output/manglifyextension-0.1.0-chrome.zip` | **Unsigned release candidate** |
| Firefox MV3 Extension (`@manglify/extension`) | `0.1.0` | `apps/extension/.output/manglifyextension-0.1.0-firefox.zip` | **Unsigned release candidate** (`web-ext lint` passed: `0` errors) |
| Web Reader & Studio (`@manglify/web`) | `0.1.0` | `apps/web/.next/` (Node/Next.js or optional Docker profile) | Verified zero client secrets / zero external fonts |
| Python OCR Worker (`manglify-ai-worker`) | `0.2.0` | `services/ai-worker/Dockerfile` + `compose.yaml` | CPU default; pinned `uv.lock` + 5 Apache-2.0 models (`app.prepare`) |
| Monorepo Source Archive | `0.1.0` | `.release-output/manglify-v0.1.0-source.tar.gz` | Tracked sources only (excludes `.env`, weights, `node_modules`, `.venv`, private fixtures) |

Exact SHA-256 digests are generated during verification in `.release-output/SHA256SUMS.txt` and recorded for the audited build in [Phase 7 Results](results/phase-07.md).

## Key Capabilities Delivered

1. **Privacy-First Local & Paired Architecture**:
   - Mode A separates bounded OCR pixel processing (`16 MiB` / `32 MP`, zero disk retention, zero request-body logs) from dialogue text translation against any OpenAI-compatible endpoint (`Ollama`, `LM Studio`, OpenAI, OpenRouter, DeepSeek, Gemini, or custom).
   - Mode B (`translateWithDirectVision`) remains explicitly `experimental` behind separate `allowVision: true` image consent, verified `imageInput` capability probing, and zero automatic image fallback.
   - Network policy modes (`local-only`, `paired`, `online`) prevent unintended external traffic; credentials bind strictly to exact origins in memory by default and clear immediately if the origin changes.
   - Redacted Settings Transfer (`manglify-settings-transfer` v1) exports settings and glossaries across Web and Extension while stripping keys, worker tokens, headers, cookies, history, and consents, and resetting consents on every import.
2. **Manga, Manhwa & Manhua Pipeline**:
   - Offline Apache-2.0 OCR suite (`ch_PP-OCRv5_det_mobile`, `ch_PP-LCNet_x0_25_textline_ori_cls_mobile`, `manga-ocr-base-ONNX` for Japanese, `korean_PP-OCRv5_rec_mobile` for Korean, `ch_PP-OCRv5_rec_mobile` for Simplified/Traditional Chinese), 1400 px / 250 px overlap strip tiling, panel vs bubble interior segmentation, Sobel/scanline textness filtering, and opt-in padded-crop OpenCV Telea inpainting (`enable_inpainting=false` default).
   - Cross-file vertical-strip seam composition & clipping (`seams.ts`), deterministic chapter context windowing (`<= 3` prior pages), manual edit precedence over late replies, 3-way SFX controls (`preserve` default, `caption`, `clean-and-replace`), and bundled offline `@fontsource/comic-neue` rendering across both HTML overlays and Canvas exports (PNG / WebP / CBZ).
3. **Self-Hosting & Mobile Pairing**:
   - Hardened `services/ai-worker/Dockerfile` (non-root user, offline mode, zero runtime downloads) and `compose.yaml` (loopback port binding `127.0.0.1:8000:8000`, read-only root filesystem, `tmpfs`, read-only weights mount, optional Linux NVIDIA CUDA profile).
   - Setup, reverse-proxy anti-buffering, upgrade, rollback, deletion, and Tailscale/WireGuard Firefox Android pairing guides in [SELF_HOSTING.md](SELF_HOSTING.md) and [MOBILE_LOCAL_LLM_GUIDE.md](MOBILE_LOCAL_LLM_GUIDE.md).

## Excluded Platforms, Features & Unverified Caveats

- **Excluded features / components**:
  - **CBR / RAR archives**: Excluded to avoid bundling un-audited/restrictively licensed RAR decoders; convert `.cbr` files to `.cbz`/`.zip`.
  - **`comic-text-detector` (`GPL-3.0`)**: Excluded from production worker dependencies and weights.
  - **Safari extension, Kiwi browser, account sync, and Manglify-hosted translation proxy**: Outside this release.
- **Unverified / Blocked device & environment targets** (not claimed as supported until executed):
  - **System Chrome Desktop (Windows/Linux)** & **System Firefox Desktop (Windows/Linux)**: Absent in this environment (verified via Playwright Chromium, Microsoft Edge Desktop `159.0.4402.55` for Web + extension checks, WXT builds, and `web-ext lint`).
  - **Firefox Android (`142.0+`), Edge Android, iOS Safari, Brave Desktop, Lemur, Quetta**: No physical Android/iOS devices or ADB bridge available (`test:android` exited `1`).
  - **Clean-machine Docker Compose execution**: Local `docker` binary absent on Windows host; covered via added Linux CI Docker job pending GitHub Actions run.
  - **Real private manga/webtoon pages & live RTX 2050 CUDA Phase 6 inpainting run**: `experiments/feasibility/private/` not present; OCR/pipeline verification used synthetic JA/KO/ZHS/ZHT/SEAM/ART fixtures and CPU worker runs (live RTX 2050 baseline was measured in Phase 0).

## Build from Source (Reproducible Verification)

```bash
pnpm install --frozen-lockfile
pnpm contracts:check
pnpm typecheck
pnpm lint
pnpm test
pnpm build
pnpm --filter @manglify/extension zip:chrome
pnpm --filter @manglify/extension zip:firefox
pnpm --filter @manglify/extension lint:firefox
pnpm release:verify
uv sync --project services/ai-worker --locked
uv run --project services/ai-worker ruff check services/ai-worker
uv run --project services/ai-worker pytest services/ai-worker/tests -v
```
