# Phase 0 Feasibility Results

- Date: 2026-12-15
- Roadmap: [PLAN.md](../../PLAN.md)
- Phase checklist: [Phase 0 plan](../phases/phase-00-feasibility.md)
- Decisions baseline: [DECISIONS.md](../DECISIONS.md)

> [!IMPORTANT]
> All OCR accuracy, detection, seam, placement, and timing measurements in this report come from deterministic synthetic fixtures generated under [generate_fixtures.py](../../experiments/feasibility/fixtures/generate_fixtures.py) and [manifest.json](../../experiments/feasibility/fixtures/manifest.json) plus local loopback HTTP mocks. Live local LLM inference, live cloud API comparison, and real user-authorized manga pages remain **unverified** (see [Unverified and Blocked Items](#unverified-and-blocked-items)).

## Machine Environment & Toolchain

| Component | Measured Value |
| --- | --- |
| OS | Microsoft Windows 11 Home Single Language 10.0.26300 (64-bit) |
| CPU | 11th Gen Intel(R) Core(TM) i5-11400H @ 2.70GHz (6 cores / 12 logical processors) |
| System RAM | 16,904,388,608 bytes (15.74 GB / ~16 GiB) |
| GPU | NVIDIA GeForce RTX 2050 (4096 MiB VRAM, WDDM) |
| NVIDIA Driver / CUDA | Driver 555.97 / CUDA 12.5 |
| Node / pnpm | `v26.12.1` / `12.21.0` |
| `uv` / Python | `uv 0.13.15 (4beab0863 2026-12-12 x86_64-pc-windows-msvc)` / Python `3.11.18` |
| CPU environment ([pyproject.toml](../../experiments/feasibility/pyproject.toml), [uv.lock](../../experiments/feasibility/uv.lock)) | `onnxruntime==1.26.0`, `rapidocr==3.10.1`, `opencv-python-headless==5.1.0.95`, `pillow==13.0.0`, `numpy==2.4.6`, `httpx==0.29.0`, `psutil==7.2.2`, `pytest==9.2.0`, `shapely==2.2.0`, `pyclipper==1.4.0` |
| GPU profile (`gpu` dependency group / extra) | `onnxruntime-gpu==1.26.0` (CUDA 12 wheel, pinned `<1.27.0` for CUDA 12.5 driver compatibility), `nvidia-cudnn-cu12==9.29.0.40`, `nvidia-cublas-cu12==12.9.2.10` (`win32` AMD64) / `12.9.3.13` (`linux` x86_64), `nvidia-cuda-runtime-cu12==12.9.79`, `nvidia-cuda-nvrtc-cu12==12.9.86`, `nvidia-cufft-cu12==11.4.1.4`, `nvidia-curand-cu12==10.3.10.19`, `nvidia-nvjitlink-cu12==12.9.86` |

### Windows GPU Packaging Note

- `onnxruntime-gpu>=1.27` targets CUDA 13 and is incompatible with NVIDIA driver 555.97 (CUDA 12.5). Locking `>=1.24.0,<1.27.0` selects `onnxruntime-gpu==1.26.0`.
- On Windows, `onnxruntime.preload_dlls()` does not register `site-packages/nvidia/*/bin` for `cudnn_engines_tensor_ir64_9.dll` lookup unless those wheel `bin/` folders are explicitly added via `os.add_dll_directory()` and `PATH`. [probe.py](../../experiments/feasibility/probe.py) performs this registration before initializing `InferenceSession` so `CUDAExecutionProvider` activates on both RapidOCR models and `manga-ocr-base-ONNX` (with `arena_extend_strategy="kSameAsRequested"` and `cudnn_conv_algo_search="HEURISTIC"`).

## Candidate Model Registry

All weights are prepared via [prepare_weights.py](../../experiments/feasibility/prepare_weights.py) into gitignored `experiments/feasibility/weights/` and verified offline via SHA-256 in [models.json](../../experiments/feasibility/models.json):

| ID | Role | Source & Revision | License | File(s) & Bytes | SHA-256 | Runtime | Scripts / Role |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `rapidocr_ppocrv5_det_mobile` | Text detector (selected CPU+GPU baseline) | `RapidAI/RapidOCR` (`v3.10.0`) | Apache-2.0 | `det/ch_PP-OCRv5_det_mobile.onnx` (4,819,576 B) | `4d97c44a20d30a81aad087d6a396b08f786c4635742afc391f6621f5c6ae78ae` | `rapidocr` (`onnxruntime`) | JA, KO, ZHS, ZHT, SEAM, ART |
| `comic_text_detector_onnx` | Comic detector candidate (GPU comparison only) | `mayocream/comic-text-detector-onnx` (`a5d67ec772adef819ef5b0e7aa701fcf4c8bf74a`; upstream `dmMaze/comic-text-detector`) | GPL-3.0 (upstream `dmMaze/comic-text-detector`; HF repo metadata says Apache-2.0) | `det/comic-text-detector.onnx` (94,669,756 B) | `1a86ace74961413cbd650002e7bb4dcec4980ffa21b2f19b86933372071d718f` | `onnxruntime` | JA, KO, ZHS, ZHT, SEAM, ART |
| `rapidocr_ppocrv5_cls_mobile` | Orientation classifier | `RapidAI/RapidOCR` (`v3.10.0`) | Apache-2.0 | `cls/ch_PP-LCNet_x0_25_textline_ori_cls_mobile.onnx` (1,018,508 B) | `54379ae5174d026780215fc748a7f31910dee36818e63d49e17dc598ecc82df7` | `rapidocr` (`onnxruntime`) | All scripts |
| `manga_ocr_base_onnx` | JA recognizer (selected) | `onnx-community/manga-ocr-base-ONNX` (`f9023406bb2f6b17df67bc4a327c56ecd20611f0`) + `kha-white/manga-ocr-base` (`aa6573bd10b0d446cbf622e29c3e084914df9741`) | Apache-2.0 | `encoder_model.onnx` (343,377,067 B), `decoder_model.onnx` (117,445,718 B), `vocab.txt` (24,072 B) | enc: `df35f64c2400ea860c70a2d06f2a1f99892374a78c89fcf35308076557a3863f`<br>dec: `31ca14d6dee6b3966144e128d0481d5a91f5083cbced81fe7a9571713fa50cd4`<br>vocab: `344fbb6b8bf18c57839e924e2c9365434697e0227fac00b88bb4899b78aa594d` | `onnxruntime` | JA (vertical, furigana, narration, SFX) |
| `rapidocr_japan_ppocrv4_rec_mobile` | JA recognizer (rejected in ablation) | `RapidAI/RapidOCR` (`v3.10.0`) | Apache-2.0 | `rec/japan_PP-OCRv4_rec_mobile.onnx` (9,753,335 B), `japan_dict.txt` (17,332 B) | rec: `e1075a67dba758ecfc7ebc78a10ae61c95ac8fb66a9c86fab5541e33f085cb7a`<br>dict: `1dcfcb41eec90576a945b3084f22ade11ced506e24f14879245b071698f308e8` | `rapidocr` (`onnxruntime`) | Tested & rejected for multi-column vertical JA + furigana |
| `rapidocr_korean_ppocrv5_rec_mobile` | KO recognizer (selected) | `RapidAI/RapidOCR` (`v3.10.0`) | Apache-2.0 | `rec/korean_PP-OCRv5_rec_mobile.onnx` (13,488,748 B), `ppocrv5_korean_dict.txt` (47,451 B) | rec: `cd6e2ea50f6943ca7271eb8c56a877a5a90720b7047fe9c41a2e541a25773c9b`<br>dict: `a88071c68c01707489baa79ebe0405b7beb5cca229f4fc94cc3ef992328802d7` | `rapidocr` (`onnxruntime`) | KO, SEAM |
| `rapidocr_ch_ppocrv5_rec_mobile` | ZHS & ZHT recognizer (selected) | `RapidAI/RapidOCR` (`v3.10.0`) | Apache-2.0 | `rec/ch_PP-OCRv5_rec_mobile.onnx` (16,631,306 B), `ppocrv5_dict.txt` (74,012 B) | rec: `5825fc7ebf84ae7a412be049820b4d86d77620f204a041697b0494669b1742c5`<br>dict: `d1979e9f794c464c0d2e0b704a7fe14dd978e9dc644c0e71f14158cdf8342af1b` | `rapidocr` (`onnxruntime`) | ZHS, ZHT |
| `rapidocr_chinese_cht_ppocrv3_rec_mobile` | ZHT recognizer (secondary ablation) | `RapidAI/RapidOCR` (`v3.10.0`) | Apache-2.0 | `rec/chinese_cht_PP-OCRv3_rec_mobile.onnx` (11,152,536 B), `chinese_cht_dict.txt` (33,443 B) | rec: `779656d044ce388045e02ea9244724616194e63928606436cdfc6dc3c9528cc6`<br>dict: `832551fee1f2fbc97508772d81ebdc8dba12c00de97a35c71c9ddf43ddac1a83` | `rapidocr` (`onnxruntime`) | Tested; redundant because `ch_PP-OCRv5` scored 0.000 CER on both ZHS & ZHT |

### Recognizer Ablations (Why These Recognizers Won)

- **JA (`manga_ocr_base_onnx` vs `rapidocr_japan_ppocrv4_rec_mobile`)**: `manga_ocr` scored mean CER **0.1056** (`0.1000` on `ja-g1`, `0.1111` on `ja-g2`) solely due to half-width `!` vs full-width `！` normalization (`今日の作戦を話そう!` vs `今日の作戦を話そう！`; all kanji/kana were exact). By contrast, `japan_PP-OCRv4_rec_mobile` failed multi-column vertical Japanese with furigana (`ja-g1`: `[('花8', 0.14476)]`) and misread single-column `ja-g2` (`時間が無いぞ急げ-`, conf `0.76375`).
- **ZHS / ZHT (`rapidocr_ch_ppocrv5_rec_mobile` vs `rapidocr_chinese_cht_ppocrv3_rec_mobile`)**: `ch_PP-OCRv5_rec_mobile` scored **0.0000** mean CER on **both** `ZHS_PAGE` and `ZHT_PAGE`, including distinct Simplified (`开门`, `这本龙书`, `听见东边`, `声音`, `学习`) and Traditional (`開門`, `這本龍書`, `聽見東邊`, `聲音`, `學習`) forms. `chinese_cht_PP-OCRv3_rec_mobile` matched `0.0000` CER on `ZHT_PAGE` but misread Simplified-only characters on `ZHS_PAGE` (CER `0.538` / `0.583`). Selecting `ch_PP-OCRv5_rec_mobile` for both ZHS and ZHT saves loading an extra model session.
- **KO (`rapidocr_korean_ppocrv5_rec_mobile`)**: Stacked multi-line Korean balloon crops must be split into single-line strips (`_split_multiline_crop` + tiled detection deduplication across 1400 px / 250 px overlap tiles) before calling the CTC recognizer. Doing so achieved **0.0000** CER on `SEAM_POSITIVE` and `SEAM_NEGATIVE`, and **0.0469** CER with RapidOCR (`0.0156` with `comic-text-detector` crops) on `KO_STRIP`.

## Commands Run & Status

All automated and offline checks below were executed from repository root `C:\Users\prana\Downloads\coding\Manglify` after final edits to [probe.py](../../experiments/feasibility/probe.py) and [run.py](../../experiments/feasibility/run.py):

| Command | Outcome | Notes |
| --- | --- | --- |
| `uv run --project experiments/feasibility pytest experiments/feasibility/tests` | **21 passed, 1 skipped** (26.83s) | Verified manifest validation, offline weight refusal, seam merge/isolation, interior estimation & artwork preservation, typesetting & missing-translation preservation, pre-socket `--offline --provider cloud` rejection, direct `socket.connect` offline blocking, HTTPS enforcement for `--provider cloud`, local/cloud API-key isolation, and local OpenAI-compatible mock HTTP `/chat/completions`. Skipped: `test_optional_private_manifest_validates_when_present` (`experiments/feasibility/private/manifest.json` absent). |
| `uv run --project experiments/feasibility python experiments/feasibility/prepare_weights.py --offline` | **Passed** | Verified all 8 models on disk against pinned SHA-256 checksums with zero downloads. |
| `uv run --project experiments/feasibility python experiments/feasibility/run.py --device cpu --provider local --offline --runs 5 --output-json experiments/feasibility/reports/cpu_rapidocr_reviewed.json` | **Passed** | `active_providers=["CPUExecutionProvider"]`, `manga_ocr_providers=["CPUExecutionProvider"]`, external networking blocked; `ModelBundle` shares `ch_PP-OCRv5` across ZHS/ZHT without eagerly loading rejected ablation models (`772.53 MiB` peak RAM). |
| `uv run --project experiments/feasibility python experiments/feasibility/run.py --device cuda --provider local --offline --runs 5 --output-json experiments/feasibility/reports/cuda_rapidocr.json` | **Passed** (`gpu` env synced) | `active_providers=["CUDAExecutionProvider", "CPUExecutionProvider"]` on both RapidOCR and `manga-ocr`, RTX 2050 peak VRAM `1613 MiB`. |
| `uv run --project experiments/feasibility python experiments/feasibility/run.py --device cuda --detector comic_text_detector --provider local --offline --runs 5 --output-json experiments/feasibility/reports/cuda_comic_det.json` | **Passed with detection miss** (`gpu` env synced) | Peak VRAM `2013 MiB`; `P=1.0, R=1.0` on `ART_SCENE`, but `R=0.5` (`fn=1`) on `SEAM_NEGATIVE`. |
| `uv run --project experiments/feasibility python experiments/feasibility/run.py --device cpu --detector comic_text_detector --provider local --offline --runs 1 --output-json experiments/feasibility/reports/cpu_comic_det_1run.json` | **Excluded from CPU baseline** | Warm latency ~`19.2–19.7s` per page and `38.63s` on 2-tile `KO_STRIP` (~`1.7–2.3 GiB` RAM); too slow for CPU interactive reader use. |
| `uv run --project experiments/feasibility python experiments/feasibility/run.py --device cuda --provider local --offline --simulate-cuda-unavailable --runs 5 --output-json experiments/feasibility/reports/cuda_fallback.json` | **Passed** | Clean fallback: `effective_device="cpu"`, `accelerator_fallback=true`, `fallback_reason="CUDAExecutionProvider unavailable; falling back to CPUExecutionProvider"`, all 8 samples `ok`. |
| Synthetic high-res CPU stress probe (`12MP_page_3000x4000`, `24MP_strip_1200x20000`, `32MP_4000x8000` with `rapidocr`) | **Passed** | Bounded memory (`654.3–711.6 MiB` steady RSS, `831.5 MiB` peak) up to 32 MP (`397.6ms` 12MP, `3832.2ms` 24MP 18-tile strip, `542.5ms` 32MP). |

## Per-Fixture Quality, Detection, Grouping, Seam & Placement Metrics

All runs match predictions one-to-one against ground truth at `IoU >= 0.5` and compute `CER = edit_distance(NFC+whitespace_norm(pred), NFC+whitespace_norm(ref)) / len(ref)` per [TESTING.md](../TESTING.md).

### Baseline Profile (`rapidocr` Detector: `ch_PP-OCRv5_det_mobile.onnx`)

Metrics are deterministic and identical across CPU (`cpu_rapidocr.json`), RTX 2050 CUDA (`cuda_rapidocr.json`), and simulated CUDA->CPU fallback (`cuda_fallback.json`):

| Sample (`Fixture ID`) | Expected / Pred Groups | Grouping Errors | Det TP / FP / FN | Precision / Recall | Mean CER | Placement / Artwork Status |
| --- | --- | --- | --- | --- | --- | --- |
| `JA_PAGE` (`JA`) | 2 / 2 | 0 | 2 / 0 / 0 | 1.0000 / 1.0000 | **0.1056** | 2 enclosed bubbles filled (`23 px` / 4 lines; `21 px` / 6 lines); borders untouched |
| `KO_STRIP` (`KO`) | 4 / 4 | 0 | 4 / 0 / 0 | 1.0000 / 1.0000 | **0.0469** | 4 enclosed bubbles filled (`26 px` / 3L, `23 px` / 3L, `22 px` / 4L, `26 px` / 2L); 1400 px tile seam preserved |
| `ZHS_PAGE` (`ZHS`) | 2 / 2 | 0 | 2 / 0 / 0 | 1.0000 / 1.0000 | **0.0000** | 2 enclosed bubbles filled (`17 px` / 4L; `18 px` / 4L); Simplified chars 100% exact |
| `ZHT_PAGE` (`ZHT`) | 2 / 2 | 0 | 2 / 0 / 0 | 1.0000 / 1.0000 | **0.0000** | 2 enclosed bubbles filled (`18 px` / 5L; `18 px` / 4L); Traditional chars 100% exact |
| `SEAM_POSITIVE` (`SEAM`) | 1 / 1 | 0 | 2 / 0 / 0 | 1.0000 / 1.0000 | **0.0000** | 1 cross-file split balloon merged to 1 logical group (`오늘 밤에 출발한다!` -> `오늘밤에 출발한다!`, CER 0.0), rendered at `26 px` / 2L |
| `SEAM_NEGATIVE` (`SEAM`) | 2 / 2 | 0 | 2 / 0 / 0 | 1.0000 / 1.0000 | **0.0000** | 2 adjacent cross-file balloons kept distinct (`첫 번째 대화`, `두 번째 대화`), both rendered at `26 px` / 3L |
| `ART_SCENE` (`ART`) | 2 / 6 | 4 (det FPs) | 2 / 4 / 0 | **0.3333** / 1.0000 | **0.0000** | Both GT unboxed regions (`夜が明ける`, `ドゴォッ`) classified unboxed -> `caption` (`14 px` / 1L); 4 geometric FPs marked `missing` translation & **100% original artwork preserved** |
| `ART_BLANK` (`ART`) | 0 / 0 | 0 | 0 / 0 / 0 | 1.0000 / 1.0000 | **0.0000** | Zero detections; blank canvas unchanged |

### Comparison Candidate (`comic-text-detector.onnx`, GPU)

Run in `cuda_comic_det.json` (RTX 2050 CUDA):

| Sample (`Fixture ID`) | Expected / Pred Groups | Grouping Errors | Det TP / FP / FN | Precision / Recall | Mean CER | Delta vs `rapidocr` |
| --- | --- | --- | --- | --- | --- | --- |
| `JA_PAGE` (`JA`) | 2 / 2 | 0 | 2 / 0 / 0 | 1.0000 / 1.0000 | 0.1056 | Identical OCR; higher bbox IoU (`0.858 / 0.773` vs `0.737 / 0.588`) |
| `KO_STRIP` (`KO`) | 4 / 4 | 0 | 4 / 0 / 0 | 1.0000 / 1.0000 | **0.0156** | Better crop on `ko-g2` (`0.0` vs `0.125` CER) |
| `ZHS_PAGE` (`ZHS`) | 2 / 2 | 0 | 2 / 0 / 0 | 1.0000 / 1.0000 | 0.0000 | Parity |
| `ZHT_PAGE` (`ZHT`) | 2 / 2 | 0 | 2 / 0 / 0 | 1.0000 / 1.0000 | 0.0000 | Parity |
| `SEAM_POSITIVE` (`SEAM`) | 1 / 1 | 0 | 2 / 0 / 0 | 1.0000 / 1.0000 | 0.0000 | Parity |
| `SEAM_NEGATIVE` (`SEAM`) | 2 / **1** | **1** | 1 / 0 / **1** | 1.0000 / **0.5000** | 0.1000 | **Regression**: `blk` head missed `seam_neg_top` (`tp=1, fn=1`) |
| `ART_SCENE` (`ART`) | 2 / 2 | 0 | 2 / **0** / 0 | **1.0000** / 1.0000 | 0.0000 | **Improvement**: 0 false positives on moon/mountain illustration |
| `ART_BLANK` (`ART`) | 0 / 0 | 0 | 0 / 0 / 0 | 1.0000 / 1.0000 | 0.0000 | Parity |

### Notable Detection & Accuracy Observations

- **`ART_SCENE` geometric false positives on `ch_PP-OCRv5_det_mobile`**: The text detector triggered 4 false boxes on high-contrast synthetic horizon/moon/ridge shapes (`fp=4`, `P=0.3333`). Crucially, contour interior estimation rejected solid-fill masking on all unenclosed boxes (`mode="caption"` instead of painting white rectangles) and missing translations kept original source pixels intact, satisfying the Phase 0 zero-artwork-destruction rule. Phase 2 should add geometric/textness filtering (stroke width / variance / classifier score) before translation calls to save tokens.
- **`comic-text-detector` trade-off**: Eliminated illustration false positives on `ART_SCENE` (`P=1.0, R=1.0`), but missed the top half of `SEAM_NEGATIVE` (`fn=1`), uses ~2.0 GiB VRAM at `1024x1024`, takes ~19.5s/page on CPU, and carries upstream GPL-3.0 licensing.
- **Punctuation normalization gap on `JA_PAGE`**: `manga_ocr` outputs ASCII `!` where the ground-truth string uses full-width `！`, producing 10.56% CER despite 100% character recognition accuracy.

## Performance, Memory & Concurrency Measurements

All warm numbers below are **medians across `warm_run_count = 5`** following 1 cold run per fixture (`cpu_rapidocr.json` & `cuda_rapidocr.json` & `cuda_comic_det.json`), except `cpu_comic_det_1run.json` (`1` cold + `1` warm).

### Process Memory, VRAM & Cold Load Times

| Run Profile | Model Load (ms) | RAM Before Load (MiB) | RAM After Load (MiB) | Peak Process RAM (MiB) | Peak Device VRAM (MiB of 4096) |
| --- | --- | --- | --- | --- | --- |
| CPU Baseline (`rapidocr`, trimmed selected sessions) | 1,851.25 | 76.82 | 585.64 | **772.53** | 0 |
| CUDA->CPU Forced Fallback (`rapidocr`, pre-trim) | 2,194.81 | 76.88 | 614.80 | **802.11** | 0 |
| RTX 2050 CUDA (`rapidocr`, pre-trim) | 2,940.90 | 77.10 | 471.14 | **1,405.31** | **1,613** |
| RTX 2050 CUDA (`comic_text_detector`, pre-trim) | 2,697.41 | 76.67 | 471.80 | **1,391.11** | **2,013** |

### Stage Latencies (Cold / Warm Median, ms)

#### 1. CPU Baseline (`rapidocr`, 1 cold + 5 warm runs)

| Sample | Cold Total | Warm Median `decode` | Warm Median `detect_segment` | Warm Median `ocr` | Warm Median `render` | Warm Median `total` |
| --- | --- | --- | --- | --- | --- | --- |
| `JA_PAGE` | 1,005.00 | 7.93 | 481.38 | 432.22 | 16.51 | **939.27** |
| `KO_STRIP` (2 tiles) | 943.91 | 12.61 | 696.01 | 82.44 | 24.12 | **818.33** |
| `ZHS_PAGE` | 497.96 | 7.74 | 440.74 | 52.63 | 18.24 | **522.96** |
| `ZHT_PAGE` | 514.70 | 7.54 | 425.03 | 53.19 | 16.18 | **503.00** |
| `SEAM_POSITIVE` | 489.87 | 7.56 | 355.79 | 31.07 | 12.66 | **401.27** |
| `SEAM_NEGATIVE` | 322.10 | 6.06 | 229.32 | 25.73 | 10.18 | **272.15** |
| `ART_SCENE` | 1,721.33 | 12.29 | 464.55 | 1,213.59 | 7.05 | **1,715.53** *(4 `manga_ocr` FPs)* |
| `ART_BLANK` | 294.74 | 3.97 | 246.16 | 0.00 | 1.88 | **253.37** |

#### 2. RTX 2050 CUDA (`rapidocr`, 1 cold + 5 warm runs)

| Sample | Cold Total | Warm Median `decode` | Warm Median `detect_segment` | Warm Median `ocr` | Warm Median `render` | Warm Median `total` | Speedup vs CPU |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `JA_PAGE` | 1,587.64 | 8.49 | 281.82 | 111.73 | 14.96 | **417.75** | **2.20x** |
| `KO_STRIP` (2 tiles) | 1,242.17 | 13.11 | 600.61 | 182.56 | 24.37 | **842.27** | 0.94x |
| `ZHS_PAGE` | 530.02 | 8.46 | 283.05 | 46.33 | 16.08 | **362.51** | **1.36x** |
| `ZHT_PAGE` | 482.38 | 7.66 | 278.65 | 28.13 | 17.33 | **343.42** | **1.37x** |
| `SEAM_POSITIVE` | 357.48 | 7.01 | 225.08 | 27.99 | 11.87 | **271.32** | **1.48x** |
| `SEAM_NEGATIVE` | 255.34 | 7.64 | 137.40 | 35.64 | 10.86 | **190.37** | **1.38x** |
| `ART_SCENE` | 717.04 | 9.17 | 232.38 | 222.17 | 5.31 | **469.48** | **3.48x** |
| `ART_BLANK` | 117.82 | 3.44 | 51.03 | 0.00 | 1.66 | **57.36** | **4.15x** |

#### 3. RTX 2050 CUDA (`comic_text_detector`) vs Excluded CPU Workload

| Sample | CUDA Warm Median `total` (ms) | CPU Warm `total` (ms, `1run`) | Verdict |
| --- | --- | --- | --- |
| `JA_PAGE` | 336.75 | 19,573.90 | CPU excluded (~58x slower on CPU) |
| `KO_STRIP` | 567.42 | 38,625.54 | CPU excluded (2 tiles @ ~19.3s/tile) |
| `ZHS_PAGE` | 291.74 | 19,498.71 | CPU excluded |
| `ZHT_PAGE` | 235.98 | 19,327.00 | CPU excluded |
| `SEAM_POSITIVE` | 198.58 | 19,322.49 | CPU excluded |
| `SEAM_NEGATIVE` | 156.99 | 19,241.74 | CPU excluded + `fn=1` miss |
| `ART_SCENE` | 211.77 | 19,682.33 | CPU excluded |
| `ART_BLANK` | 116.26 | 19,219.92 | CPU excluded |

### High-Resolution & Strip Tiling Probe (CPU, `rapidocr`)

| Synthetic Input | Tiles | Latency (ms) | Steady RSS (MiB) | Peak Process RSS (MiB) |
| --- | --- | --- | --- | --- |
| `12MP_page_3000x4000` | tiled/page | 397.6 | 654.3 | 741.0 |
| `24MP_strip_1200x20000` | 18 | 3,832.2 | 688.0 | 831.5 |
| `32MP_4000x8000` | page | 542.5 | 711.6 | 831.5 |

## Recommended Production Baseline & Targets

1. **Smallest Viable Profile**:
   - Detector: `ch_PP-OCRv5_det_mobile.onnx` + `ch_PP-LCNet_x0_25_textline_ori_cls_mobile.onnx` (Apache-2.0, CPU & CUDA).
   - Recognizers: `manga-ocr-base-ONNX` for JA, `korean_PP-OCRv5_rec_mobile` for KO, `ch_PP-OCRv5_rec_mobile` for both ZHS and ZHT (all Apache-2.0).
   - Exclude `comic-text-detector.onnx` from the CPU profile and default distribution (19.5s/page CPU latency + upstream GPL-3.0 license). If revisited in Phase 2, gate strictly behind GPU availability + license clearance + seam recall fix.
2. **Input Limits & Queue Depth**:
   - Keep initial guardrails from [SECURITY.md](../SECURITY.md): **16 MiB** compressed image size, **32 MP** decoded pixel ceiling, and **client-side slice pre-tiling** (`1400 px` height / `250 px` overlap) on strips `>= ~4000 px` so per-request worker batches stay bounded (~6-8 tiles).
   - Keep **concurrent active jobs = 1** with **queue depth = 2** per worker host. Concurrent ONNX model residency in a single process uses `1,613 MiB` of `4,096 MiB` VRAM on RTX 2050 (`773 MiB` RAM on CPU with trimmed sessions), leaving safe headroom when serialized.
3. **CPU Fallback**:
   - Failed or missing CUDA initialization cleanly falls back to `CPUExecutionProvider` (verified in `cuda_fallback.json` at `802.11 MiB` peak RAM).
4. **Optional Inpainting & Direct Vision Defaults**:
   - Both start **disabled**. Contour-based interior fill inside enclosed bubbles (`mode="bubble"`) + artwork-preserving caption fallback (`mode="caption"`) meets Phase 0 visual placement goals with `< 25 ms` CPU render cost and zero extra GPU model memory.
5. **Recommended Quality Thresholds & Warm-Latency Targets (OCR + Local Layout Only)**:
   - Synthetic / clean-bubble quality bar (to preserve in Phase 1–2 regressions):
     - Detection IoU >= 0.5 recall `>= 0.98` across JA/KO/ZHS/ZHT dialogue balloons, grouping errors `= 0` on SEAM positive/negative.
     - Synthetic CER `<= 0.05` for KO/ZHS/ZHT and `<= 0.12` (or `<= 0.02` after full-width punctuation NFKC normalization) for JA. Phase 2 must re-measure real scanned pages and refine ART geometric-FP filtering (`precision >= 0.85`).
   - Warm-latency targets per standard page (excluding external LLM translation RTT):
     - CPU (`rapidocr` profile): `<= 1,000 ms` per page (`<= 940 ms` measured on non-FP pages).
     - RTX 2050 CUDA (`rapidocr` profile): `<= 450 ms` per page (`<= 420 ms` measured on pages, `~840 ms` on 2-tile KO strip).

## Unverified and Blocked Items

1. **Live Local OpenAI-Compatible LLM Endpoint**: Neither Ollama (`127.0.0.1:11434`) nor LM Studio (`127.0.0.1:1234`) is installed or running in this workspace. OpenAI-compatible `/chat/completions` formatting, text-only payload redaction (no pixels, no secrets in prompts/logs), ordered region ID round-tripping, and missing-ID source preservation were verified strictly against a local loopback mock HTTP server in [test_run.py](../../experiments/feasibility/tests/test_run.py).
2. **Live Cloud LLM Endpoint Comparison**: No provider API keys (`OPENAI_API_KEY`, `OPENROUTER_API_KEY`, `GEMINI_API_KEY`, `DEEPSEEK_API_KEY`, `MANGLIFY_API_KEY`) are present in this environment, so `--provider cloud` translation quality and latency remain unverified. Pre-socket rejection of `--offline --provider cloud` is automatically tested in [test_run.py](../../experiments/feasibility/tests/test_run.py).
3. **Real User-Authorized Manga / Webtoon Samples (`experiments/feasibility/private/`)**: No private/real manga or webtoon pages exist in this workspace; `test_optional_private_manifest_validates_when_present` skipped cleanly. Real screentones, stylized hand lettering, angled tails, and photographic SFX remain unverified until user-authorized samples are tested.
4. **Native Linux Host Execution**: [pyproject.toml](../../experiments/feasibility/pyproject.toml), [uv.lock](../../experiments/feasibility/uv.lock), [generate_fixtures.py](../../experiments/feasibility/fixtures/generate_fixtures.py), [probe.py](../../experiments/feasibility/probe.py), and [run.py](../../experiments/feasibility/run.py) target both Windows (`win32` AMD64) and Linux (`linux` x86_64) with cross-platform font lookup, CUDA library discovery, and `resource.getrusage` peak RAM measurement, but benchmarks so far ran only on Windows 11; a native Linux host run remains to be recorded.
