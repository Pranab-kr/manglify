"""Vertical strip/page tiling and full-image seam deduplication before OCR recognition."""

from __future__ import annotations

import threading
from collections.abc import Callable
from dataclasses import dataclass, field

import numpy as np

from app.pipeline import InferenceCancelledError

DEFAULT_TILE_HEIGHT = 1400
DEFAULT_TILE_OVERLAP = 250


@dataclass(frozen=True)
class TileWindow:
    """Vertical crop window [y_start, y_end) in full-image pixels."""

    tile_idx: int
    y_start: int
    y_end: int


@dataclass(frozen=True)
class TileDetection:
    """Text detection mapped into full-image pixel coordinates."""

    box: tuple[int, int, int, int]
    poly: np.ndarray | None
    score: float
    tile_idx: int
    tile_y_start: int = 0
    tile_y_end: int = 0


@dataclass
class _MergedEntry:
    box: tuple[int, int, int, int]
    poly: np.ndarray | None
    score: float
    source_tiles: set[int] = field(default_factory=set)
    tile_y_start: int = 0
    tile_y_end: int = 0


def compute_tile_windows(
    image_height: int,
    tile_height: int = DEFAULT_TILE_HEIGHT,
    overlap: int = DEFAULT_TILE_OVERLAP,
) -> list[TileWindow]:
    """Split tall images into overlapping vertical tile windows (1400 px / 250 px default)."""
    if image_height <= 0:
        raise ValueError("image_height must be positive")
    if tile_height <= 0:
        raise ValueError("tile_height must be positive")
    if overlap < 0 or overlap >= tile_height:
        raise ValueError("overlap must satisfy 0 <= overlap < tile_height")

    if image_height <= tile_height:
        return [TileWindow(tile_idx=0, y_start=0, y_end=image_height)]

    step = tile_height - overlap
    windows: list[TileWindow] = []
    y = 0
    tile_idx = 0
    while y < image_height:
        y_end = min(image_height, y + tile_height)
        # Absorb tiny trailing slivers (<= overlap) into the current tile instead of running an
        # entire extra DBNet pass for a few dozen pixels at the bottom of a webtoon strip.
        if y_end < image_height and (image_height - y_end) <= overlap:
            y_end = image_height
        windows.append(TileWindow(tile_idx=tile_idx, y_start=y, y_end=y_end))
        if y_end == image_height:
            break
        y += step
        tile_idx += 1
    return windows


def _near_tile_seam(
    box_a: tuple[int, int, int, int],
    box_b: tuple[int, int, int, int],
    edges_a: tuple[int, int],
    edges_b: tuple[int, int],
    tolerance_px: int,
) -> bool:
    """Return True if a vertical seam split lies near either tile's top/bottom boundary."""
    _, ay1, _, ay2 = box_a
    _, by1, _, by2 = box_b
    cand_edges = [e for e in (*edges_a, *edges_b) if e > 0]
    if not cand_edges:
        return True
    return any(
        abs(ay2 - edge) <= tolerance_px or abs(by1 - edge) <= tolerance_px
        for edge in cand_edges
    )


def deduplicate_tile_detections(
    raw_dets: list[TileDetection],
    *,
    overlap_ratio_threshold: float = 0.4,
    seam_gap_px: int = 12,
    seam_tolerance_px: int = 24,
) -> list[TileDetection]:
    """Merge duplicate or seam-clipped detections across distinct tiles in full-image pixels."""
    if not raw_dets:
        return []

    merged: list[_MergedEntry] = []
    for det in sorted(raw_dets, key=lambda d: (d.box[1], d.box[0])):
        bx1, by1, bx2, by2 = det.box
        placed = False
        for existing in merged:
            if det.tile_idx in existing.source_tiles:
                continue
            ex1, ey1, ex2, ey2 = existing.box
            ix1 = max(bx1, ex1)
            iy1 = max(by1, ey1)
            ix2 = min(bx2, ex2)
            iy2 = min(by2, ey2)
            if ix2 > ix1 and iy2 > iy1:
                inter = (ix2 - ix1) * (iy2 - iy1)
                area_b = max(1, (bx2 - bx1) * (by2 - by1))
                area_e = max(1, (ex2 - ex1) * (ey2 - ey1))
                min_area = min(area_b, area_e)
                if inter / min_area >= overlap_ratio_threshold:
                    existing.box = (min(bx1, ex1), min(by1, ey1), max(bx2, ex2), max(by2, ey2))
                    existing.score = max(existing.score, det.score)
                    existing.source_tiles.add(det.tile_idx)
                    existing.tile_y_start = min(existing.tile_y_start, det.tile_y_start)
                    existing.tile_y_end = max(existing.tile_y_end, det.tile_y_end)
                    placed = True
                    break

            x_overlap = max(0, min(bx2, ex2) - max(bx1, ex1))
            min_w = max(1, min(bx2 - bx1, ex2 - ex1))
            if (
                x_overlap / min_w >= 0.6
                and -seam_gap_px <= (by1 - ey2) <= seam_gap_px
                and _near_tile_seam(
                    existing.box,
                    det.box,
                    (existing.tile_y_start, existing.tile_y_end),
                    (det.tile_y_start, det.tile_y_end),
                    seam_tolerance_px,
                )
            ):
                existing.box = (min(bx1, ex1), min(by1, ey1), max(bx2, ex2), max(by2, ey2))
                existing.score = max(existing.score, det.score)
                existing.source_tiles.add(det.tile_idx)
                existing.tile_y_start = min(existing.tile_y_start, det.tile_y_start)
                existing.tile_y_end = max(existing.tile_y_end, det.tile_y_end)
                placed = True
                break

        if not placed:
            merged.append(
                _MergedEntry(
                    box=det.box,
                    poly=det.poly,
                    score=det.score,
                    source_tiles={det.tile_idx},
                    tile_y_start=det.tile_y_start,
                    tile_y_end=det.tile_y_end,
                )
            )

    return [
        TileDetection(
            box=entry.box,
            poly=entry.poly,
            score=entry.score,
            tile_idx=min(entry.source_tiles),
            tile_y_start=entry.tile_y_start,
            tile_y_end=entry.tile_y_end,
        )
        for entry in merged
    ]


def _is_blank_tile(tile_rgb: np.ndarray) -> bool:
    """Fast O(pixels/16) check for uniform solid-color gutter tiles with no text strokes."""
    sample = tile_rgb[::4, ::4]
    if sample.size == 0:
        return True
    return int(sample.max()) - int(sample.min()) < 24


def detect_tiled(
    rgb: np.ndarray,
    detect_fn: Callable[
        [np.ndarray],
        tuple[list[tuple[int, int, int, int]], list[np.ndarray], list[float]],
    ],
    *,
    tile_height: int = DEFAULT_TILE_HEIGHT,
    overlap: int = DEFAULT_TILE_OVERLAP,
    skip_blank_tiles: bool = False,
    cancel_event: threading.Event | None = None,
) -> list[TileDetection]:
    """Run text detection over overlapping vertical windows and deduplicate across seams."""
    height, width = rgb.shape[:2]
    windows = compute_tile_windows(height, tile_height=tile_height, overlap=overlap)
    raw_dets: list[TileDetection] = []

    for win in windows:
        if cancel_event is not None and cancel_event.is_set():
            raise InferenceCancelledError("Detection cancelled between tiles")
        tile_rgb = rgb[win.y_start : win.y_end, :]
        if skip_blank_tiles and _is_blank_tile(tile_rgb):
            continue
        boxes, polys, scores = detect_fn(tile_rgb)
        for idx, box in enumerate(boxes):
            x1 = max(0, min(width - 1, int(box[0])))
            y1 = max(0, min(height - 1, int(box[1]) + win.y_start))
            x2 = max(x1 + 1, min(width, int(box[2])))
            y2 = max(y1 + 1, min(height, int(box[3]) + win.y_start))
            poly = None
            if idx < len(polys) and polys[idx] is not None:
                poly = np.asarray(polys[idx], dtype=np.float32).copy()
                poly[:, 1] += win.y_start
            score = float(scores[idx]) if idx < len(scores) else 1.0
            raw_dets.append(
                TileDetection(
                    box=(x1, y1, x2, y2),
                    poly=poly,
                    score=score,
                    tile_idx=win.tile_idx,
                    tile_y_start=win.y_start,
                    tile_y_end=win.y_end,
                )
            )

    if len(windows) == 1:
        return raw_dets
    return deduplicate_tile_detections(raw_dets)
