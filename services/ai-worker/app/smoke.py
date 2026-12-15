"""Phase 2 end-to-end FastAPI worker smoke runner against Phase 0 synthetic fixtures."""

from __future__ import annotations

import argparse
import asyncio
import json
import platform
import statistics
import sys
import time
import unicodedata
from pathlib import Path
from typing import Any

import httpx
import psutil

from app.main import create_app
from app.prepare import MissingWeightsError
from app.schemas import OcrPage, WorkerHealthResponse
from app.settings import DEFAULT_WEIGHTS_DIR, WORKER_ROOT, WorkerSettings

REPO_ROOT = WORKER_ROOT.parent.parent
DEFAULT_MANIFEST_PATH = REPO_ROOT / "experiments" / "feasibility" / "fixtures" / "manifest.json"

# Phase 0 CPU baseline from docs/results/phase-00.md for side-by-side comparison.
PHASE0_CPU_BASELINE: dict[str, dict[str, float]] = {
    "JA_PAGE": {"precision": 1.0, "recall": 1.0, "mean_cer": 0.1056, "warm_ms": 939.27},
    "KO_STRIP": {"precision": 1.0, "recall": 1.0, "mean_cer": 0.0469, "warm_ms": 818.33},
    "ZHS_PAGE": {"precision": 1.0, "recall": 1.0, "mean_cer": 0.0, "warm_ms": 522.96},
    "ZHT_PAGE": {"precision": 1.0, "recall": 1.0, "mean_cer": 0.0, "warm_ms": 503.0},
    "SEAM_NEGATIVE": {"precision": 1.0, "recall": 1.0, "mean_cer": 0.0, "warm_ms": 272.15},
    "ART_SCENE": {"precision": 0.3333, "recall": 1.0, "mean_cer": 0.0, "warm_ms": 1715.53},
    "ART_BLANK": {"precision": 1.0, "recall": 1.0, "mean_cer": 0.0, "warm_ms": 253.37},
}


def _current_rss_mib() -> float:
    return round(psutil.Process().memory_info().rss / (1024 * 1024), 2)


def _peak_rss_mib() -> float:
    mi = psutil.Process().memory_info()
    peak_bytes = max(mi.rss, getattr(mi, "peak_wset", mi.rss))
    if sys.platform.startswith("linux"):
        try:
            import resource

            ru_max = int(resource.getrusage(resource.RUSAGE_SELF).ru_maxrss) * 1024
            peak_bytes = max(peak_bytes, ru_max)
        except Exception:
            pass
    return round(peak_bytes / (1024 * 1024), 2)


def _normalize_text(text: str) -> str:
    return "".join(unicodedata.normalize("NFC", text).split())


def _compute_cer(pred_text: str, ref_text: str) -> float:
    p = _normalize_text(pred_text)
    r = _normalize_text(ref_text)
    if not r:
        return 0.0 if not p else 1.0
    dp = list(range(len(r) + 1))
    for i, ch_p in enumerate(p, start=1):
        prev = dp[0]
        dp[0] = i
        for j, ch_r in enumerate(r, start=1):
            cur = dp[j]
            dp[j] = min(dp[j] + 1, dp[j - 1] + 1, prev + (0 if ch_p == ch_r else 1))
            prev = cur
    return dp[-1] / len(r)


def _box_iou(a: tuple[int, int, int, int], b: tuple[int, int, int, int]) -> float:
    ix1, iy1 = max(a[0], b[0]), max(a[1], b[1])
    ix2, iy2 = min(a[2], b[2]), min(a[3], b[3])
    if ix2 <= ix1 or iy2 <= iy1:
        return 0.0
    inter = float((ix2 - ix1) * (iy2 - iy1))
    area_a = float(max(1, (a[2] - a[0]) * (a[3] - a[1])))
    area_b = float(max(1, (b[2] - b[0]) * (b[3] - b[1])))
    return inter / (area_a + area_b - inter)


def _norm_to_px(box: dict[str, float], w: int, h: int) -> tuple[int, int, int, int]:
    x1 = max(0, min(w, int(round(box["x"] * w))))
    y1 = max(0, min(h, int(round(box["y"] * h))))
    x2 = max(x1 + 1, min(w, int(round((box["x"] + box["width"]) * w))))
    y2 = max(y1 + 1, min(h, int(round((box["y"] + box["height"]) * h))))
    return x1, y1, x2, y2


def _match_boxes(
    pred_boxes: list[tuple[int, int, int, int]],
    gt_boxes: list[tuple[int, int, int, int]],
    iou_threshold: float = 0.5,
) -> dict[str, Any]:
    if not gt_boxes and not pred_boxes:
        return {"tp": 0, "fp": 0, "fn": 0, "precision": 1.0, "recall": 1.0, "matches": []}
    pairs: list[tuple[float, int, int]] = []
    for pi, pb in enumerate(pred_boxes):
        for gi, gb in enumerate(gt_boxes):
            iou = _box_iou(pb, gb)
            if iou >= iou_threshold:
                pairs.append((iou, pi, gi))
    pairs.sort(reverse=True)
    used_p: set[int] = set()
    used_g: set[int] = set()
    matches: list[tuple[int, int, float]] = []
    for iou, pi, gi in pairs:
        if pi not in used_p and gi not in used_g:
            used_p.add(pi)
            used_g.add(gi)
            matches.append((pi, gi, iou))
    tp = len(matches)
    fp = len(pred_boxes) - tp
    fn = len(gt_boxes) - tp
    precision = tp / len(pred_boxes) if pred_boxes else (1.0 if not gt_boxes else 0.0)
    recall = tp / len(gt_boxes) if gt_boxes else (1.0 if not pred_boxes else 0.0)
    return {
        "tp": tp,
        "fp": fp,
        "fn": fn,
        "precision": round(precision, 4),
        "recall": round(recall, 4),
        "matches": matches,
    }


def _map_source_lang(sample_lang: str) -> str:
    if sample_lang in {"zhs", "zht"}:
        return "zh"
    if sample_lang in {"ja", "ko", "zh"}:
        return sample_lang
    return "auto"


async def run_smoke(
    *,
    device: str = "cpu",
    runs: int = 5,
    manifest_path: Path = DEFAULT_MANIFEST_PATH,
    weights_dir: Path = DEFAULT_WEIGHTS_DIR,
    base_url: str | None = None,
    simulate_cuda_unavailable: bool = False,
) -> dict[str, Any]:
    """Run Phase 0 fixtures through the FastAPI OCR worker and compare with baseline."""
    if not manifest_path.is_file():
        raise FileNotFoundError(f"Manifest not found: {manifest_path}")
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))

    rss_before = _current_rss_mib()
    app = None
    if base_url is None:
        settings = WorkerSettings(
            device=device,  # type: ignore[arg-type]
            weights_dir=weights_dir,
            simulate_cuda_unavailable=simulate_cuda_unavailable,
        )
        app = create_app(settings=settings)
        transport: httpx.AsyncBaseTransport | None = httpx.ASGITransport(app=app)
        effective_url = "http://127.0.0.1:8000"
    else:
        transport = None
        effective_url = base_url.rstrip("/")

    sample_reports: dict[str, Any] = {}
    rss_after_load = rss_before

    client_kwargs: dict[str, Any] = {"base_url": effective_url, "timeout": 120.0}
    if transport is not None:
        client_kwargs["transport"] = transport

    async with httpx.AsyncClient(**client_kwargs) as client:
        health_resp = await client.get("/health")
        health_resp.raise_for_status()
        health = WorkerHealthResponse.model_validate(health_resp.json())

        for sample_idx, sample in enumerate(manifest["samples"]):
            sid = sample["sample_id"]
            src_lang = _map_source_lang(sample["language"])
            reading_dir = sample["reading_direction"]
            query = f"sourceLang={src_lang}&readingDirection={reading_dir}&cleaning=solid"

            image_payloads = [
                (img, (manifest_path.parent / img["path"]).read_bytes())
                for img in sample["images"]
            ]

            # Cold pass (first image triggers lazy model load inside worker)
            cold_roundtrip_ms = 0.0
            cold_worker_ms = 0.0
            for img_meta, raw_bytes in image_payloads:
                t0 = time.perf_counter()
                resp = await client.post(
                    f"/api/v1/ocr?{query}",
                    content=raw_bytes,
                    headers={"Content-Type": "image/png"},
                )
                cold_roundtrip_ms += (time.perf_counter() - t0) * 1000.0
                if resp.status_code == 503:
                    raise MissingWeightsError(
                        "Worker returned 503 model_unavailable. Run 'python -m app.prepare' first."
                    )
                resp.raise_for_status()
                page = OcrPage.model_validate(resp.json())
                cold_worker_ms += page.timingMs
            if sample_idx == 0:
                rss_after_load = _current_rss_mib()

            warm_roundtrips: list[float] = []
            warm_worker_times: list[float] = []
            last_pages: list[OcrPage] = []

            for _ in range(max(1, runs)):
                run_rt = 0.0
                run_wk = 0.0
                run_pages: list[OcrPage] = []
                for _, raw_bytes in image_payloads:
                    t0 = time.perf_counter()
                    resp = await client.post(
                        f"/api/v1/ocr?{query}",
                        content=raw_bytes,
                        headers={"Content-Type": "image/png"},
                    )
                    resp.raise_for_status()
                    run_rt += (time.perf_counter() - t0) * 1000.0
                    page = OcrPage.model_validate(resp.json())
                    run_wk += page.timingMs
                    run_pages.append(page)
                warm_roundtrips.append(run_rt)
                warm_worker_times.append(run_wk)
                last_pages = run_pages

            # Evaluate detection, grouping, and CER across images in sample
            gt_boxes_all: list[tuple[int, int, int, int]] = []
            pred_boxes_all: list[tuple[int, int, int, int]] = []
            gt_texts_by_idx: list[str] = []
            pred_texts_by_idx: list[str] = []
            for img_idx, (img_meta, _) in enumerate(image_payloads):
                page = last_pages[img_idx]
                offset_y = img_idx * 10000
                for reg in img_meta["regions"]:
                    bx1, by1, bx2, by2 = _norm_to_px(
                        reg["text_box"], img_meta["width"], img_meta["height"]
                    )
                    gt_boxes_all.append((bx1, by1 + offset_y, bx2, by2 + offset_y))
                    gt_texts_by_idx.append(reg["source_text"])
                for bubble in page.bubbles:
                    pbx1, pby1, pbx2, pby2 = _norm_to_px(
                        bubble.textBox.model_dump(), page.width, page.height
                    )
                    pred_boxes_all.append((pbx1, pby1 + offset_y, pbx2, pby2 + offset_y))
                    pred_texts_by_idx.append(bubble.sourceText)

            det_metrics = _match_boxes(pred_boxes_all, gt_boxes_all, iou_threshold=0.5)
            cers: list[float] = []
            for pi, gi, _ in det_metrics["matches"]:
                cers.append(_compute_cer(pred_texts_by_idx[pi], gt_texts_by_idx[gi]))
            for _ in range(det_metrics["fn"]):
                cers.append(1.0)
            mean_cer = round(sum(cers) / len(cers), 4) if cers else 0.0

            # Also check auto language detection once per non-SEAM sample
            auto_detected = None
            if sid not in {"SEAM_POSITIVE", "SEAM_NEGATIVE"} and image_payloads:
                _, first_bytes = image_payloads[0]
                auto_resp = await client.post(
                    f"/api/v1/ocr?sourceLang=auto&readingDirection={reading_dir}&cleaning=solid",
                    content=first_bytes,
                    headers={"Content-Type": "image/png"},
                )
                auto_resp.raise_for_status()
                auto_detected = OcrPage.model_validate(auto_resp.json()).detectedLanguage

            expected_count = len(gt_boxes_all)
            predicted_count = len(pred_boxes_all)
            grouping_errors = abs(predicted_count - expected_count)

            sample_reports[sid] = {
                "sample_id": sid,
                "fixture_id": sample["fixture_id"],
                "page_only_note": (
                    "Single-image worker path; cross-file strip assembly runs in Phase 3 client."
                    if sid == "SEAM_POSITIVE"
                    else None
                ),
                "auto_detected_language": auto_detected,
                "expected_regions": expected_count,
                "predicted_bubbles": predicted_count,
                "grouping_errors": grouping_errors,
                "detection": {k: v for k, v in det_metrics.items() if k != "matches"},
                "mean_cer": mean_cer,
                "cold_worker_ms": round(cold_worker_ms, 2),
                "cold_roundtrip_ms": round(cold_roundtrip_ms, 2),
                "warm_median_worker_ms": round(float(statistics.median(warm_worker_times)), 2),
                "warm_median_roundtrip_ms": round(float(statistics.median(warm_roundtrips)), 2),
                "warm_runs": len(warm_worker_times),
                "phase0_baseline": PHASE0_CPU_BASELINE.get(sid),
            }

    return {
        "python_version": platform.python_version(),
        "os": f"{platform.system()} {platform.release()}",
        "requested_device": device,
        "health_device": health.device,
        "pipeline_version": health.pipelineVersion,
        "inpainting": health.inpainting,
        "memory_mib": {
            "rss_before_load": rss_before,
            "rss_after_load": rss_after_load,
            "rss_peak_process": _peak_rss_mib(),
        },
        "samples": sample_reports,
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Run Manglify Phase 2 worker smoke benchmark.")
    parser.add_argument("--device", choices=("cpu", "cuda", "auto"), default="cpu")
    parser.add_argument("--runs", type=int, default=5)
    parser.add_argument("--manifest", type=Path, default=DEFAULT_MANIFEST_PATH)
    parser.add_argument("--weights-dir", type=Path, default=DEFAULT_WEIGHTS_DIR)
    parser.add_argument("--base-url", default=None)
    parser.add_argument("--simulate-cuda-unavailable", action="store_true")
    parser.add_argument("--output-json", type=Path, default=None)
    args = parser.parse_args(argv)

    try:
        report = asyncio.run(
            run_smoke(
                device=args.device,
                runs=args.runs,
                manifest_path=args.manifest,
                weights_dir=args.weights_dir,
                base_url=args.base_url,
                simulate_cuda_unavailable=args.simulate_cuda_unavailable,
            )
        )
    except (MissingWeightsError, FileNotFoundError, httpx.HTTPError, ValueError) as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        return 1

    if args.output_json:
        args.output_json.parent.mkdir(parents=True, exist_ok=True)
        args.output_json.write_text(
            json.dumps(report, indent=2, ensure_ascii=False) + "\n",
            encoding="utf-8",
        )

    print(json.dumps(report, indent=2, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
