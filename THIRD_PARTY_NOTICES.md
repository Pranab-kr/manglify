# Third-Party Notices and Model Licenses

This notice covers all runtime assets, JavaScript/TypeScript dependencies, Python worker dependencies, and pinned ONNX OCR models distributed or referenced by Manglify (`v0.1.0` / `ai-worker v0.2.0`), along with explicit exclusions.

## 1. Bundled Offline Fonts

| Asset | Package / Source | License | Distribution |
| --- | --- | --- | --- |
| Comic Neue (`400` and `700`) | `@fontsource/comic-neue` `5.3.1` (Craig Rozynski / Comic Neue Project Authors; Fontsource packaging) | SIL Open Font License 1.1 (`OFL-1.1`) for font software; `MIT` for `@fontsource` CSS/packaging | Bundled directly inside `@manglify/extension` (`content-scripts/content.css` inlined WOFF2) and `@manglify/web` (`.next/static/media/`); zero external font CDN calls. |

## 2. Core JavaScript / TypeScript Dependencies (`pnpm-lock.yaml`)

| Package | Pinned Version | License | Scope |
| --- | --- | --- | --- |
| `zod` | `4.6.7` | `MIT` | `@manglify/shared` runtime schema validation |
| `next` | `16.5.1` | `MIT` | `@manglify/web` application framework |
| `react` / `react-dom` | `19.3.1` | `MIT` | `@manglify/web`, `@manglify/extension` UI |
| `fflate` | `0.8.4` | `MIT` | `@manglify/web` browser-local ZIP/CBZ unpacking & export |
| `tailwindcss` | `4.3.5` | `MIT` | Styling (build-time CSS generation) |
| `wxt` | `0.21.5` | `MIT` | `@manglify/extension` MV3 build & zip toolchain |
| `@wxt-dev/module-react` | `1.2.2` | `MIT` | `@manglify/extension` WXT React integration |
| `vite` | `8.4.4` | `MIT` | Build bundler |
| `web-ext` | `10.10.0` | `MPL-2.0` | Firefox AMO manifest/bundle linting (dev/CI tool) |
| `typescript` | `7.0.2` | `Apache-2.0` | Typechecking & compilation |
| `@biomejs/biome` | `2.6.11` | `MIT OR Apache-2.0` | Linting and formatting |
| `turbo` | `2.11.14` | `MIT` | Monorepo task orchestration |
| `vitest` | `5.1.2` | `MIT` | Unit/integration test runner |
| `@playwright/test` | `1.66.0` | `Apache-2.0` | Automated browser E2E runner |

## 3. Core Python Worker Dependencies (`services/ai-worker/uv.lock`)

| Package | Locked Version | License | Scope |
| --- | --- | --- | --- |
| `fastapi` | `0.168.1` | `MIT` | Worker HTTP v1 application |
| `starlette` | `1.10.0` | `BSD-3-Clause` | ASGI framework (FastAPI dependency) |
| `uvicorn` | `0.57.0` | `BSD-3-Clause` | ASGI HTTP server |
| `anyio` | `4.16.0` | `MIT` | Async concurrency primitives |
| `pydantic` | `2.14.4` | `MIT` | Strict wire/contract models |
| `pydantic-settings` | `2.16.4` | `MIT` | Environment configuration validation |
| `Pillow` | `13.0.0` | `MIT-CMU` | Bounded raster image header & pixel decoding |
| `opencv-python-headless` | `5.1.0.95` | `Apache-2.0` | Contour segmentation, preprocessing, optional Telea inpainting |
| `numpy` | `2.4.6` | `BSD-3-Clause AND 0BSD AND MIT AND Zlib AND CC0-1.0` | Numerical image array operations |
| `rapidocr` | `3.10.1` | `Apache-2.0` | ONNX Runtime PaddleOCR wrapper |
| `onnxruntime` | `1.26.0` | `MIT` | Default CPU inference runtime (optional `gpu` extra uses `onnxruntime-gpu` under `MIT` + NVIDIA CUDA/cuDNN redistributable runtime) |
| `pyyaml` | `6.0.5` | `MIT` | RapidOCR configuration parsing |
| `shapely` | `2.2.0` | `BSD-3-Clause` | Polygon geometry operations |
| `pyclipper` | `1.4.0` | `MIT` | Polygon offsetting |
| `httpx` | `0.29.0` | `BSD-3-Clause` | Explicit `app.prepare` downloads & tests |
| `psutil` | `7.2.2` | `BSD-3-Clause` | Memory headroom guard for optional inpainting |

## 4. Pinned Apache-2.0 OCR Models (`services/ai-worker/app/prepare.py`)

Model weights are NOT committed to Git or bundled into browser extensions; operators fetch and SHA-256 verify them explicitly via `uv run --directory services/ai-worker python -m app.prepare`.

| Model ID | Source & Revision | License | Artifact & Expected SHA-256 |
| --- | --- | --- | --- |
| `rapidocr_ppocrv5_det_mobile` | `RapidAI/RapidOCR` (`v3.10.0`) | `Apache-2.0` | `det/ch_PP-OCRv5_det_mobile.onnx`: `4d97c44a20d30a81aad087d6a396b08f786c4635742afc391f6621f5c6ae78ae` |
| `rapidocr_ppocrv5_cls_mobile` | `RapidAI/RapidOCR` (`v3.10.0`) | `Apache-2.0` | `cls/ch_PP-LCNet_x0_25_textline_ori_cls_mobile.onnx`: `54379ae5174d026780215fc748a7f31910dee36818e63d49e17dc598ecc82df7` |
| `manga_ocr_base_onnx` | `onnx-community/manga-ocr-base-ONNX` (`f9023406bb2f6b17df67bc4a327c56ecd20611f0`) + `kha-white/manga-ocr-base` (`aa6573bd10b0d446cbf622e29c3e084914df9741`) | `Apache-2.0` | `rec_ja_manga_ocr/encoder_model.onnx`: `df35f64c2400ea860c70a2d06f2a1f99892374a78c89fcf35308076557a3863f`<br>`rec_ja_manga_ocr/decoder_model.onnx`: `31ca14d6dee6b3966144e128d0481d5a91f5083cbced81fe7a9571713fa50cd4`<br>`rec_ja_manga_ocr/vocab.txt`: `344fbb6b8bf18c57839e924e2c9365434697e0227fac00b88bb4899b78aa594d` |
| `rapidocr_korean_ppocrv5_rec_mobile` | `RapidAI/RapidOCR` (`v3.10.0`) | `Apache-2.0` | `rec/korean_PP-OCRv5_rec_mobile.onnx`: `cd6e2ea50f6943ca7271eb8c56a877a5a90720b7047fe9c41a2e541a25773c9b`<br>`rec/ppocrv5_korean_dict.txt`: `a88071c68c01707489baa79ebe0405b7beb5cca229f4fc94cc3ef992328802d7` |
| `rapidocr_ch_ppocrv5_rec_mobile` | `RapidAI/RapidOCR` (`v3.10.0`) | `Apache-2.0` | `rec/ch_PP-OCRv5_rec_mobile.onnx`: `5825fc7ebf84ae7a412be049820b4d86d77620f204a041697b0494669b1742c5`<br>`rec/ppocrv5_dict.txt`: `d1979e9f794c464c0d2e0b70a7fe14dd978e9dc644c0e71f14158cdf8342af1b` |

## 5. Explicitly Excluded Components

- **`comic-text-detector` (`dmMaze/comic-text-detector`, `GPL-3.0`)**: Excluded from runtime code and `services/ai-worker/app/prepare.py` due to upstream `GPL-3.0` licensing (evaluated only in Phase 0 feasibility under `experiments/feasibility/`).
- **CBR / RAR Archive Decoder (`unrar` / WASM RAR)**: Excluded from `@manglify/web` (`apps/web/src/lib/archive.ts` returns an explicit `unsupported_cbr` format notice with CBZ conversion guidance rather than bundling un-audited or restrictive RAR codecs).
- **Kiwi Browser (`kiwibrowser/src.next`)**: Excluded from browser targets because upstream maintenance is archived.
