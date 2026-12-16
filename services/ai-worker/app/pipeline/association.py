"""Line-to-bubble grouping, panel assignment, reading order, and coordinate normalization."""

from __future__ import annotations

import math
from dataclasses import dataclass
from typing import Any

import cv2
import numpy as np

from app.pipeline.segmenter import (
    BubbleInterior,
    PanelRegion,
    box_iou,
    compute_bubble_inner_box,
    estimate_bubble_interior,
)
from app.pipeline.slicer import TileDetection
from app.schemas import ReadingDirection


@dataclass
class GroupedRegion:
    """Logical dialogue/caption/SFX region ready for OCR and contract serialization."""

    text_box: tuple[int, int, int, int]
    inner_box: tuple[int, int, int, int] | None
    contour_box: tuple[int, int, int, int] | None
    enclosed: bool
    fill_hex: str | None
    ink_hex: str | None
    vertical: bool
    panel_id: str | None
    detections: list[TileDetection]


def normalize_pixel_box(
    box: tuple[int, int, int, int],
    img_w: int,
    img_h: int,
) -> dict[str, float]:
    """Map pixel box (x1, y1, x2, y2) to strict normalized [0, 1] upright coordinates."""
    if img_w <= 0 or img_h <= 0:
        raise ValueError("Image dimensions must be positive")

    x1 = max(0, min(img_w - 1, int(box[0])))
    y1 = max(0, min(img_h - 1, int(box[1])))
    x2 = max(x1 + 1, min(img_w, int(box[2])))
    y2 = max(y1 + 1, min(img_h, int(box[3])))

    nx = round(x1 / img_w, 6)
    ny = round(y1 / img_h, 6)
    if nx >= 1.0:
        nx = max(0.0, min(math.nextafter(1.0, 0.0), round((img_w - 1) / img_w, 6)))
    if ny >= 1.0:
        ny = max(0.0, min(math.nextafter(1.0, 0.0), round((img_h - 1) / img_h, 6)))

    nw = round(max(1e-6, min(1.0 - nx, (x2 - x1) / img_w)), 6)
    nh = round(max(1e-6, min(1.0 - ny, (y2 - y1) / img_h)), 6)

    if nx + nw > 1.0:
        nw = math.nextafter(1.0 - nx, 0.0)
    if ny + nh > 1.0:
        nh = math.nextafter(1.0 - ny, 0.0)

    return {
        "x": nx,
        "y": ny,
        "width": nw,
        "height": nh,
    }


def _box_in_mask_ratio(
    box: tuple[int, int, int, int],
    interior: BubbleInterior,
) -> float:
    if interior.mask_roi is None:
        return 0.0
    ox, oy = interior.roi_origin
    mh, mw = interior.mask_roi.shape[:2]
    lx1 = max(0, min(mw, box[0] - ox))
    ly1 = max(0, min(mh, box[1] - oy))
    lx2 = max(0, min(mw, box[2] - ox))
    ly2 = max(0, min(mh, box[3] - oy))
    if lx2 <= lx1 or ly2 <= ly1:
        return 0.0
    box_area = float(max(1, (box[2] - box[0]) * (box[3] - box[1])))
    inside = float(np.sum(interior.mask_roi[ly1:ly2, lx1:lx2] > 0))
    return inside / box_area


def _mask_overlap_stats(a: BubbleInterior, b: BubbleInterior) -> tuple[float, float]:
    """Return (iou, containment_of_smaller) between two BubbleInterior masks."""
    if a.mask_roi is None or b.mask_roi is None:
        return 0.0, 0.0
    ax1, ay1 = a.roi_origin
    ah, aw = a.mask_roi.shape[:2]
    ax2, ay2 = ax1 + aw, ay1 + ah

    bx1, by1 = b.roi_origin
    bh, bw = b.mask_roi.shape[:2]
    bx2, by2 = bx1 + bw, by1 + bh

    ix1, iy1 = max(ax1, bx1), max(ay1, by1)
    ix2, iy2 = min(ax2, bx2), min(ay2, by2)
    if ix2 <= ix1 or iy2 <= iy1:
        return 0.0, 0.0

    sub_a = a.mask_roi[iy1 - ay1 : iy2 - ay1, ix1 - ax1 : ix2 - ax1] > 0
    sub_b = b.mask_roi[iy1 - by1 : iy2 - by1, ix1 - bx1 : ix2 - bx1] > 0
    inter = float(np.sum(sub_a & sub_b))
    if inter <= 0.0:
        return 0.0, 0.0
    area_a = float(np.sum(a.mask_roi > 0))
    area_b = float(np.sum(b.mask_roi > 0))
    union = area_a + area_b - inter
    return inter / max(1.0, union), inter / max(1.0, min(area_a, area_b))


def _mask_iou(a: BubbleInterior, b: BubbleInterior) -> float:
    return _mask_overlap_stats(a, b)[0]


def assign_panel_id(
    box: tuple[int, int, int, int],
    panels: list[PanelRegion] | None,
) -> str | None:
    """Assign the enclosing panel ID when the region center falls within a detected panel."""
    if not panels:
        return None
    cx = (box[0] + box[2]) / 2.0
    cy = (box[1] + box[3]) / 2.0
    for panel in panels:
        px1, py1, px2, py2 = panel.box
        if px1 <= cx <= px2 and py1 <= cy <= py2:
            return panel.panel_id
    return None


def _box_center_in_mask(
    box: tuple[int, int, int, int],
    interior: BubbleInterior,
) -> bool:
    if interior.mask_roi is None:
        return False
    ox, oy = interior.roi_origin
    mh, mw = interior.mask_roi.shape[:2]
    cx = int(round((box[0] + box[2]) / 2.0)) - ox
    cy = int(round((box[1] + box[3]) / 2.0)) - oy
    if cx < 0 or cx >= mw or cy < 0 or cy >= mh:
        return False
    return bool(interior.mask_roi[cy, cx] > 0)


def _is_same_bubble(
    item_box: tuple[int, int, int, int],
    item_est: BubbleInterior,
    grp_est: BubbleInterior,
) -> bool:
    if not grp_est.enclosed or grp_est.contour_box is None:
        return False

    if item_est.enclosed and item_est.contour_box is not None:
        iou, containment = _mask_overlap_stats(item_est, grp_est)
        if iou >= 0.55:
            return True
        if containment >= 0.80 and _box_in_mask_ratio(item_box, grp_est) >= 0.70:
            return True
        if box_iou(item_est.contour_box, grp_est.contour_box) >= 0.72:
            return _box_in_mask_ratio(item_box, grp_est) >= 0.50
        return False

    # Sibling line or fragment inside an enclosed bubble whose own seed didn't resolve independently
    ratio = _box_in_mask_ratio(item_box, grp_est)
    if ratio >= 0.50:
        return True
    return _box_center_in_mask(item_box, grp_est) and ratio >= 0.30


def _is_borderless_multiline_pair(
    rgb: np.ndarray,
    box_a: tuple[int, int, int, int],
    box_b: tuple[int, int, int, int],
    panels: list[PanelRegion] | None,
) -> bool:
    """Group stacked horizontal borderless lines on a uniform background with no divider."""
    if assign_panel_id(box_a, panels) != assign_panel_id(box_b, panels):
        return False

    wa = max(1, box_a[2] - box_a[0])
    ha = max(1, box_a[3] - box_a[1])
    wb = max(1, box_b[2] - box_b[0])
    hb = max(1, box_b[3] - box_b[1])

    # Only horizontal line pairs
    if ha > wa * 1.35 or hb > wb * 1.35:
        return False

    height_ratio = ha / float(hb)
    upper, lower = (box_a, box_b) if box_a[1] <= box_b[1] else (box_b, box_a)
    gap_y = lower[1] - upper[3]
    min_h = min(ha, hb)
    max_h = max(ha, hb)

    overlap_x = min(upper[2], lower[2]) - max(upper[0], lower[0])
    cx_u = (upper[0] + upper[2]) / 2.0
    cx_l = (lower[0] + lower[2]) / 2.0
    centered_pair = (
        overlap_x >= 0.40 * min(wa, wb) and abs(cx_u - cx_l) <= 0.25 * max(wa, wb)
    )
    if centered_pair:
        # Allow a 1-line box to merge with an adjacent multi-line DBNet block in the same bubble
        if height_ratio < 0.22 or height_ratio > 4.5:
            return False
        if gap_y < -int(0.25 * min_h) or gap_y > int(0.95 * min_h):
            return False
    else:
        if height_ratio < 0.55 or height_ratio > 1.85:
            return False
        if gap_y < -int(0.25 * min_h) or gap_y > int(0.95 * max_h):
            return False
        if overlap_x < 0.35 * min(wa, wb) and abs(cx_u - cx_l) > 0.30 * max(wa, wb):
            return False

    img_h, img_w = rgb.shape[:2]
    # Verify uniform matching background and absence of dark border/divider line in the gap
    u_patch = rgb[max(0, upper[1]) : min(img_h, upper[3]), max(0, upper[0]) : min(img_w, upper[2])]
    l_patch = rgb[max(0, lower[1]) : min(img_h, lower[3]), max(0, lower[0]) : min(img_w, lower[2])]
    if u_patch.size == 0 or l_patch.size == 0:
        return False
    u_gray = cv2.cvtColor(u_patch, cv2.COLOR_RGB2GRAY)
    l_gray = cv2.cvtColor(l_patch, cv2.COLOR_RGB2GRAY)
    # Median luma captures true background polarity for both dark-on-light and light-on-dark text
    bg_u = float(np.percentile(u_gray, 50))
    bg_l = float(np.percentile(l_gray, 50))
    if abs(bg_u - bg_l) > 30.0:
        return False

    sx1 = max(0, min(upper[0], lower[0]))
    sx2 = min(img_w, max(upper[2], lower[2]))
    gy1 = max(0, min(upper[3], lower[1]))
    gy2 = min(img_h, max(upper[3], lower[1]))
    if gy2 > gy1 + 1 and sx2 > sx1 + 4:
        gap_patch = rgb[gy1:gy2, sx1:sx2]
        gap_gray = cv2.cvtColor(gap_patch, cv2.COLOR_RGB2GRAY)
        if bg_u >= 128.0 and bg_l >= 128.0:
            # On light backgrounds, reject if any row in the gap has a dark border/divider line
            dark_per_row = np.mean(gap_gray < 110, axis=1)
            if float(np.max(dark_per_row)) >= 0.45:
                return False
        elif bg_u < 128.0 and bg_l < 128.0:
            # On dark backgrounds (e.g. white text on solid black), reject bright divider lines
            light_per_row = np.mean(gap_gray > 145, axis=1)
            if float(np.max(light_per_row)) >= 0.45:
                return False
        # Require clean uniform gap background (rejects textured/gradient artwork)
        if float(np.mean(np.std(gap_patch, axis=(0, 1)))) > 22.0:
            return False

    return True


def _clamp_overlapping_inner_boxes(groups: list[GroupedRegion]) -> None:
    """Trim any bubble's inner_box that encroaches on another distinct group's text_box."""
    pad = 2
    for i, grp in enumerate(groups):
        if grp.inner_box is None:
            continue
        ax1, ay1, ax2, ay2 = grp.inner_box
        tx1, ty1, tx2, ty2 = grp.text_box
        t_area = float(max(1, (tx2 - tx1) * (ty2 - ty1)))
        for j, other in enumerate(groups):
            if i == j:
                continue
            bx1, by1, bx2, by2 = other.text_box
            px1, py1, px2, py2 = bx1 - pad, by1 - pad, bx2 + pad, by2 + pad
            if ax1 >= px2 or ax2 <= px1 or ay1 >= py2 or ay2 <= py1:
                continue
            candidates = (
                (ax1, ay1, min(ax2, px1), ay2),
                (max(ax1, px2), ay1, ax2, ay2),
                (ax1, ay1, ax2, min(ay2, py1)),
                (ax1, max(ay1, py2), ax2, ay2),
            )
            best: tuple[int, int, int, int] | None = None
            best_key = (-1.0, -1)
            for cx1, cy1, cx2, cy2 in candidates:
                if cx2 - cx1 < 12 or cy2 - cy1 < 12:
                    continue
                ix1, iy1 = max(cx1, tx1), max(cy1, ty1)
                ix2, iy2 = min(cx2, tx2), min(cy2, ty2)
                cov = float(max(0, ix2 - ix1) * max(0, iy2 - iy1)) / t_area
                area = (cx2 - cx1) * (cy2 - cy1)
                key = (round(cov, 2), area)
                if key > best_key:
                    best_key = key
                    best = (cx1, cy1, cx2, cy2)
            if best is not None and best_key[0] >= 0.45:
                ax1, ay1, ax2, ay2 = best
        grp.inner_box = (ax1, ay1, ax2, ay2)


def _sort_groups(
    groups: list[GroupedRegion],
    img_w: int,
    img_h: int,
    reading_direction: ReadingDirection,
    panels: list[PanelRegion] | None,
) -> list[GroupedRegion]:
    panel_rank: dict[str, tuple[int, int, int]] = {}
    if panels:
        if reading_direction == "rtl":
            ordered_panels = sorted(
                panels,
                key=lambda p: (
                    ((p.box[1] + p.box[3]) // 2) // max(1, img_h // 3),
                    -((p.box[0] + p.box[2]) // 2),
                    p.box[1],
                ),
            )
        elif reading_direction == "vertical-strip":
            ordered_panels = sorted(panels, key=lambda p: (p.box[1], p.box[0]))
        else:
            ordered_panels = sorted(
                panels,
                key=lambda p: (
                    ((p.box[1] + p.box[3]) // 2) // max(1, img_h // 3),
                    p.box[0],
                    p.box[1],
                ),
            )
        for rank, panel in enumerate(ordered_panels):
            panel_rank[panel.panel_id] = (rank, panel.box[1], panel.box[0])

    def _key(grp: GroupedRegion) -> tuple[Any, ...]:
        x1, y1, x2, y2 = grp.text_box
        cx = (x1 + x2) / 2.0
        p_idx = panel_rank[grp.panel_id][0] if grp.panel_id in panel_rank else 10**6
        if reading_direction == "rtl":
            half_band = 0 if cx >= img_w * 0.5 else 1
            return (p_idx, half_band, y1, -x1)
        if reading_direction == "vertical-strip":
            return (p_idx, y1, x1)
        row_band = y1 // max(1, img_h // 2)
        return (p_idx, row_band, x1, y1)

    return sorted(groups, key=_key)


def group_detections(
    rgb: np.ndarray,
    dets: list[TileDetection],
    reading_direction: ReadingDirection,
    *,
    panels: list[PanelRegion] | None = None,
) -> list[GroupedRegion]:
    """Group detections belonging to the same verified bubble interior without false merges."""
    if not dets:
        return []
    img_h, img_w = rgb.shape[:2]

    all_boxes = [d.box for d in dets]
    # Process larger text boxes first so sibling lines inside an already-resolved enclosed bubble
    # reuse its verified split lobe mask instead of running full segmentation repeatedly.
    ordered_dets = sorted(
        dets,
        key=lambda d: -((d.box[2] - d.box[0]) * (d.box[3] - d.box[1])),
    )
    known_enclosed: list[BubbleInterior] = []
    enriched: list[tuple[TileDetection, BubbleInterior]] = []
    for det in ordered_dets:
        reused: BubbleInterior | None = None
        for known in known_enclosed:
            if known.border_ratio > 0.80 and _box_in_mask_ratio(det.box, known) >= 0.72:
                reused = known
                break
        if reused is not None:
            enriched.append((det, reused))
            continue
        est = estimate_bubble_interior(
            rgb, det.box, panels=panels, other_text_boxes=all_boxes
        )
        if est.enclosed and est.mask_roi is not None:
            known_enclosed.append(est)
        enriched.append((det, est))

    # Enclosed bubbles establish interiors before unenclosed fragments/lines so sibling lines inside
    # the same bubble never get stranded as overlapping dark caption boxes.
    def _sort_key(item: tuple[TileDetection, BubbleInterior]) -> tuple[int, int, int]:
        det, est = item
        contour_area = 0
        if est.enclosed and est.contour_box is not None:
            contour_area = (est.contour_box[2] - est.contour_box[0]) * (
                est.contour_box[3] - est.contour_box[1]
            )
        det_area = (det.box[2] - det.box[0]) * (det.box[3] - det.box[1])
        return (0 if est.enclosed else 1, -contour_area, -det_area)

    enriched.sort(key=_sort_key)

    clusters: list[tuple[list[TileDetection], BubbleInterior]] = []
    for det, est in enriched:
        placed = False
        for idx, (c_dets, c_est) in enumerate(clusters):
            if _is_same_bubble(det.box, est, c_est):
                c_dets.append(det)
                placed = True
                break
            if (
                est.enclosed
                and not c_est.enclosed
                and any(_is_same_bubble(prev.box, c_est, est) for prev in c_dets)
            ):
                c_dets.append(det)
                clusters[idx] = (c_dets, est)
                placed = True
                break
        if not placed and not est.enclosed:
            for c_dets, c_est in clusters:
                if (not c_est.enclosed or c_est.border_ratio <= 0.80) and any(
                    _is_borderless_multiline_pair(rgb, det.box, prev.box, panels)
                    for prev in c_dets
                ):
                    c_dets.append(det)
                    placed = True
                    break
        if not placed:
            clusters.append(([det], est))

    groups: list[GroupedRegion] = []
    for c_dets, c_est in clusters:
        tb = (
            min(d.box[0] for d in c_dets),
            min(d.box[1] for d in c_dets),
            max(d.box[2] for d in c_dets),
            max(d.box[3] for d in c_dets),
        )
        # Re-evaluate combined multi-line block when individual lines didn't resolve or
        # when an open-sided bubble absorbed an extra line extending past its initial slice.
        if len(c_dets) > 1 and (
            not c_est.enclosed
            or (
                c_est.border_ratio <= 0.80
                and _box_in_mask_ratio(tb, c_est) < 0.90
            )
        ):
            combined_est = estimate_bubble_interior(
                rgb, tb, panels=panels, other_text_boxes=all_boxes
            )
            if combined_est.enclosed:
                c_est = combined_est
        is_vertical = ((tb[3] - tb[1]) > (tb[2] - tb[0]) * 1.4) or any(
            (d.box[3] - d.box[1]) > (d.box[2] - d.box[0]) * 1.4 for d in c_dets
        )
        resolved_inner_box = c_est.inner_box if c_est.enclosed else None
        if c_est.enclosed and c_est.mask_roi is not None:
            ox, oy = c_est.roi_origin
            local_tb = (tb[0] - ox, tb[1] - oy, tb[2] - ox, tb[3] - oy)
            recomputed = compute_bubble_inner_box(c_est.mask_roi, local_tb)
            if recomputed is not None:
                resolved_inner_box = (
                    ox + recomputed[0],
                    oy + recomputed[1],
                    ox + recomputed[2],
                    oy + recomputed[3],
                )
        groups.append(
            GroupedRegion(
                text_box=tb,
                inner_box=resolved_inner_box,
                contour_box=c_est.contour_box if c_est.enclosed else None,
                enclosed=c_est.enclosed,
                fill_hex=c_est.fill_hex if c_est.enclosed else None,
                ink_hex=c_est.ink_hex if c_est.enclosed else None,
                vertical=is_vertical,
                panel_id=assign_panel_id(tb, panels),
                detections=c_dets,
            )
        )

    _clamp_overlapping_inner_boxes(groups)
    return _sort_groups(groups, img_w, img_h, reading_direction, panels)
