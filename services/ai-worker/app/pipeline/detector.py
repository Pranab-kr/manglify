"""Text detection wrapper and geometric/textness filtering against illustration false positives."""

from __future__ import annotations

import math
import threading
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path

import cv2
import numpy as np

from app.pipeline.slicer import (
    DEFAULT_TILE_HEIGHT,
    DEFAULT_TILE_OVERLAP,
    TileDetection,
    detect_tiled,
)
from app.prepare import MissingWeightsError


@dataclass(frozen=True)
class TextnessMetrics:
    """Local stroke/edge statistics used to distinguish text lines from artwork shapes."""

    edge_ratio: float
    fg_ratio: float
    p90_transitions: float


def compute_textness_metrics(
    rgb: np.ndarray,
    box: tuple[int, int, int, int],
) -> TextnessMetrics | None:
    """Measure local Sobel edge density, high-pass stroke ratio, and scanline transitions."""
    img_h, img_w = rgb.shape[:2]
    x1 = max(0, min(img_w, int(box[0])))
    y1 = max(0, min(img_h, int(box[1])))
    x2 = max(0, min(img_w, int(box[2])))
    y2 = max(0, min(img_h, int(box[3])))
    cw = x2 - x1
    ch = y2 - y1
    if cw < 6 or ch < 6 or cw * ch < 48:
        return None

    crop = rgb[y1:y2, x1:x2]
    gray = cv2.cvtColor(crop, cv2.COLOR_RGB2GRAY)

    sx = cv2.Sobel(gray, cv2.CV_32F, 1, 0, ksize=3)
    sy = cv2.Sobel(gray, cv2.CV_32F, 0, 1, ksize=3)
    grad = np.hypot(sx, sy)
    edge_ratio = float(np.mean(grad > 45.0))

    sigma = max(7.0, min(25.0, min(cw, ch) * 0.18))
    blur = cv2.GaussianBlur(gray, (0, 0), sigmaX=sigma)
    hp = np.abs(gray.astype(np.float32) - blur.astype(np.float32))
    fg = (hp > 20.0).astype(np.uint8)
    fg_ratio = float(np.mean(fg))

    gx = np.abs(np.diff(fg.astype(np.int8), axis=1)).sum(axis=1)
    gy = np.abs(np.diff(fg.astype(np.int8), axis=0)).sum(axis=0)
    p90_x = float(np.percentile(gx, 90)) if len(gx) else 0.0
    p90_y = float(np.percentile(gy, 90)) if len(gy) else 0.0
    return TextnessMetrics(
        edge_ratio=edge_ratio,
        fg_ratio=fg_ratio,
        p90_transitions=max(p90_x, p90_y),
    )


def is_text_candidate(
    rgb: np.ndarray,
    box: tuple[int, int, int, int],
    score: float = 1.0,
) -> bool:
    """Return True when a candidate crop shows glyph stroke density rather than sparse art edges."""
    if score <= 0.0:
        return False
    cw = max(0, int(box[2]) - int(box[0]))
    ch = max(0, int(box[3]) - int(box[1]))
    metrics = compute_textness_metrics(rgb, box)
    if metrics is None:
        return False
    if metrics.edge_ratio < 0.025:
        return False
    if metrics.edge_ratio < 0.055 and (metrics.p90_transitions < 8.0 or metrics.fg_ratio < 0.30):
        return False
    if min(cw, ch) >= 70 and metrics.edge_ratio < 0.12 and metrics.p90_transitions < 6.0:
        return False
    return True


def filter_text_candidates(rgb: np.ndarray, dets: list[TileDetection]) -> list[TileDetection]:
    """Filter out sparse geometric illustration false positives while keeping text boxes."""
    return [det for det in dets if is_text_candidate(rgb, det.box, det.score)]


class RapidOcrDetector:
    """Offline RapidOCR DBNet detector bound strictly to prepared local ONNX weights."""

    def __init__(self, model_path: Path, *, use_cuda: bool = False) -> None:
        if not model_path.is_file():
            raise MissingWeightsError(f"Missing detector weight: {model_path}")

        import rapidocr
        from rapidocr.ch_ppocr_det import TextDetector
        from rapidocr.utils.log import logger as rapid_logger
        from rapidocr.utils.parse_parameters import ParseParams

        rapid_logger.setLevel("ERROR")
        cfg_path = Path(rapidocr.__file__).resolve().parent / "config.yaml"
        cfg = ParseParams.load(cfg_path)
        cfg = ParseParams.update_batch(
            cfg,
            {
                "Global.log_level": "error",
                "EngineConfig.onnxruntime.use_cuda": use_cuda,
                "EngineConfig.onnxruntime.cuda_ep_cfg.arena_extend_strategy": "kSameAsRequested",
                "EngineConfig.onnxruntime.cuda_ep_cfg.cudnn_conv_algo_search": "HEURISTIC",
                "Det.model_path": str(model_path),
                "Det.limit_side_len": 960,
                "Det.limit_type": "max",
                "Det.thresh": 0.3,
                "Det.box_thresh": 0.50,
                "Det.unclip_ratio": 1.5,
            },
        )
        cfg.Det.engine_cfg = cfg.EngineConfig.onnxruntime
        cfg.Det.model_root_dir = str(model_path.parent)
        self._detector = TextDetector(cfg.Det)
        self.active_providers: list[str] = list(self._detector.session.session.get_providers())

    def detect(
        self, rgb: np.ndarray
    ) -> tuple[list[tuple[int, int, int, int]], list[np.ndarray], list[float]]:
        """Detect upright text line polygons/boxes on an RGB image tile (thread-safe)."""
        h, w = rgb.shape[:2]
        bgr = cv2.cvtColor(rgb, cv2.COLOR_RGB2BGR)
        # Keep preprocess_op local so concurrent inference threads never race on detector state
        preprocess_op = self._detector.get_preprocess()
        prepro_img = preprocess_op(bgr)
        if prepro_img is None:
            return [], [], []
        preds = self._detector.session(prepro_img)
        raw_boxes, raw_scores_arr = self._detector.postprocess_op(preds, (h, w))
        if raw_boxes is None or len(raw_boxes) == 0:
            return [], [], []
        sorted_boxes = self._detector.sorted_boxes(raw_boxes)
        raw_scores = (
            list(raw_scores_arr) if raw_scores_arr is not None else [1.0] * len(sorted_boxes)
        )
        boxes: list[tuple[int, int, int, int]] = []
        polys: list[np.ndarray] = []
        scores: list[float] = []

        for idx, raw_poly in enumerate(sorted_boxes):
            poly = np.asarray(raw_poly, dtype=np.float32)
            xs = poly[:, 0]
            ys = poly[:, 1]
            x1 = max(0, min(w - 1, int(math.floor(float(np.min(xs))))))
            y1 = max(0, min(h - 1, int(math.floor(float(np.min(ys))))))
            x2 = max(x1 + 1, min(w, int(math.ceil(float(np.max(xs))))))
            y2 = max(y1 + 1, min(h, int(math.ceil(float(np.max(ys))))))
            boxes.append((x1, y1, x2, y2))
            polys.append(poly)
            scores.append(float(raw_scores[idx]) if idx < len(raw_scores) else 1.0)
        return boxes, polys, scores


def detect_text_regions(
    rgb: np.ndarray,
    detect_fn: Callable[
        [np.ndarray],
        tuple[list[tuple[int, int, int, int]], list[np.ndarray], list[float]],
    ],
    *,
    tile_height: int = DEFAULT_TILE_HEIGHT,
    overlap: int = DEFAULT_TILE_OVERLAP,
    apply_textness_filter: bool = True,
    cancel_event: threading.Event | None = None,
) -> list[TileDetection]:
    """Detect tiled text boxes, deduplicate seams, and suppress non-text art contours."""
    dets = detect_tiled(
        rgb,
        detect_fn,
        tile_height=tile_height,
        overlap=overlap,
        skip_blank_tiles=True,
        cancel_event=cancel_event,
    )
    if not apply_textness_filter:
        return dets
    return filter_text_candidates(rgb, dets)
