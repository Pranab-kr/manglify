"""Panel frame detection and enclosed speech-bubble interior estimation."""

from __future__ import annotations

from dataclasses import dataclass

import cv2
import numpy as np


@dataclass(frozen=True)
class PanelRegion:
    """Detected rectangular comic/webtoon panel bounds in full-image pixels."""

    panel_id: str
    box: tuple[int, int, int, int]


@dataclass
class BubbleInterior:
    """Estimated bubble interior result excluding balloon borders, tails, and panel frames."""

    enclosed: bool
    inner_box: tuple[int, int, int, int] | None = None
    contour_box: tuple[int, int, int, int] | None = None
    fill_hex: str | None = None
    ink_hex: str | None = None
    border_ratio: float = 0.0
    interior_std: float = 0.0
    mask_roi: np.ndarray | None = None
    roi_origin: tuple[int, int] = (0, 0)


def box_iou(a: tuple[int, int, int, int], b: tuple[int, int, int, int]) -> float:
    """Compute IoU between two (x1, y1, x2, y2) pixel boxes."""
    ix1 = max(a[0], b[0])
    iy1 = max(a[1], b[1])
    ix2 = min(a[2], b[2])
    iy2 = min(a[3], b[3])
    if ix2 <= ix1 or iy2 <= iy1:
        return 0.0
    inter = float((ix2 - ix1) * (iy2 - iy1))
    area_a = float(max(1, (a[2] - a[0]) * (a[3] - a[1])))
    area_b = float(max(1, (b[2] - b[0]) * (b[3] - b[1])))
    return inter / (area_a + area_b - inter)


def _rgb_to_hex(rgb_vals: np.ndarray) -> str:
    r, g, b = [max(0, min(255, int(round(float(v))))) for v in rgb_vals[:3]]
    return f"#{r:02X}{g:02X}{b:02X}"


def detect_panels(rgb: np.ndarray) -> list[PanelRegion]:
    """Detect rectangular enclosed comic panel frames distinct from speech bubbles."""
    h, w = rgb.shape[:2]
    page_area = float(max(1, w * h))
    gray = cv2.cvtColor(rgb, cv2.COLOR_RGB2GRAY)

    # Panel frames have strong dark rectangular outlines separated by page gutters.
    border_ink = (gray < 95).astype(np.uint8)
    contours, _ = cv2.findContours(border_ink, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)

    candidates: list[tuple[int, int, int, int]] = []
    for cnt in contours:
        bx, by, bw, bh = cv2.boundingRect(cnt)
        if bw < int(w * 0.25) or bh < int(h * 0.16):
            continue
        bbox_area = float(bw * bh)
        if bbox_area < 0.08 * page_area or bbox_area > 0.94 * page_area:
            continue
        cnt_area = float(cv2.contourArea(cnt))
        if cnt_area / max(1.0, bbox_area) < 0.78:
            continue
        candidates.append((bx, by, bx + bw, by + bh))

    # Deduplicate overlapping frames, preserving outer frames first
    candidates.sort(key=lambda b: -((b[2] - b[0]) * (b[3] - b[1])))
    unique: list[tuple[int, int, int, int]] = []
    for cand in candidates:
        if any(box_iou(cand, prev) >= 0.75 for prev in unique):
            continue
        unique.append(cand)

    # Deterministic top-to-bottom, left-to-right ordering for panel IDs
    unique.sort(key=lambda b: (b[1] // max(1, h // 4), b[0], b[1]))
    return [PanelRegion(panel_id=f"panel-{idx}", box=b) for idx, b in enumerate(unique, start=1)]


def _max_inscribed_rect(mask: np.ndarray) -> tuple[int, int, int, int] | None:
    """Compute a safe interior rectangle inside an arbitrary bubble mask via distance transform."""
    _, xs = np.where(mask > 0)
    if len(xs) < 64:
        return None
    dist = cv2.distanceTransform(mask.astype(np.uint8), cv2.DIST_L2, 5)
    max_idx = int(np.argmax(dist))
    cy, cx = divmod(max_idx, mask.shape[1])
    max_r = float(dist[cy, cx])
    if max_r < 8.0:
        return None

    half = max(4, int(max_r * 0.65))
    x1 = max(0, cx - half)
    x2 = min(mask.shape[1], cx + half)
    y1 = max(0, cy - half)
    y2 = min(mask.shape[0], cy + half)
    while not np.all(mask[y1:y2, x1:x2] > 0) and (x2 - x1 > 12 and y2 - y1 > 12):
        x1 += 1
        x2 -= 1
        y1 += 1
        y2 -= 1

    if not np.all(mask[y1:y2, x1:x2] > 0):
        return None

    changed = True
    while changed:
        changed = False
        if x1 > 0 and np.all(mask[y1:y2, x1 - 1] > 0):
            x1 -= 1
            changed = True
        if x2 < mask.shape[1] and np.all(mask[y1:y2, x2] > 0):
            x2 += 1
            changed = True
        if y1 > 0 and np.all(mask[y1 - 1, x1:x2] > 0):
            y1 -= 1
            changed = True
        if y2 < mask.shape[0] and np.all(mask[y2, x1:x2] > 0):
            y2 += 1
            changed = True

    pad_x = max(4, int((x2 - x1) * 0.06))
    pad_y = max(4, int((y2 - y1) * 0.06))
    if (x2 - x1) - 2 * pad_x >= 16 and (y2 - y1) - 2 * pad_y >= 16:
        return (x1 + pad_x, y1 + pad_y, x2 - pad_x, y2 - pad_y)
    return (x1, y1, x2, y2)


def _split_joined_bubble_lobe(
    comp_mask: np.ndarray,
    local_text_box: tuple[int, int, int, int],
) -> tuple[np.ndarray, np.ndarray | None]:
    """Split figure-8 / overlapping double bubbles at a pinched neck via watershed."""
    mh, mw = comp_mask.shape[:2]
    if mh < 32 or mw < 32 or not np.any(comp_mask == 0):
        return comp_mask, None

    dist = cv2.distanceTransform(comp_mask.astype(np.uint8), cv2.DIST_L2, 5)
    raw_max_dist = float(np.max(dist))
    if not np.isfinite(raw_max_dist) or raw_max_dist < 18.0:
        return comp_mask, None
    max_dist = min(raw_max_dist, float(max(mh, mw)))

    smooth = cv2.GaussianBlur(dist, (9, 9), 0)
    # Non-maximum suppression using separable MORPH_RECT (~100x faster than giant MORPH_ELLIPSE)
    nms_radius = min(101, max(11, int(max_dist * 0.45))) | 1
    nms_kernel = cv2.getStructuringElement(cv2.MORPH_RECT, (nms_radius, nms_radius))
    local_max = (smooth >= cv2.dilate(smooth, nms_kernel) - 1e-4) & (
        dist >= max(16.0, 0.35 * max_dist)
    )
    ys, xs = np.where(local_max)
    if len(xs) < 2:
        return comp_mask, None

    # Sort candidate peaks descending by distance value and filter overlapping peaks
    order = np.argsort(-dist[ys, xs])
    raw_peaks: list[tuple[int, int, float]] = []
    for idx in order:
        px = int(xs[idx])
        py = int(ys[idx])
        pr = float(dist[py, px])
        too_close = False
        for ox, oy, orad in raw_peaks:
            sep = float(np.hypot(px - ox, py - oy))
            if sep < 0.70 * (pr + orad):
                too_close = True
                break
        if not too_close:
            raw_peaks.append((px, py, pr))
            if len(raw_peaks) >= 6:
                break

    if len(raw_peaks) < 2:
        return comp_mask, None

    # Confirm a pinched neck valley exists between distinct lobes (never split one oval/rect)
    def _has_valley(p1: tuple[int, int, float], p2: tuple[int, int, float]) -> bool:
        x1, y1, r1 = p1
        x2, y2, r2 = p2
        steps = 32
        min_d = min(r1, r2)
        for s in range(1, steps):
            t = s / float(steps)
            sx = int(round(x1 + (x2 - x1) * t))
            sy = int(round(y1 + (y2 - y1) * t))
            if sy < 0 or sy >= mh or sx < 0 or sx >= mw or comp_mask[sy, sx] == 0:
                return True
            d_val = float(dist[sy, sx])
            if d_val < min_d:
                min_d = d_val
        return min_d <= 0.82 * min(r1, r2)

    confirmed_peaks: list[tuple[int, int, float]] = [raw_peaks[0]]
    for cand in raw_peaks[1:]:
        if all(_has_valley(cand, kept) for kept in confirmed_peaks):
            confirmed_peaks.append(cand)

    if len(confirmed_peaks) < 2:
        return comp_mask, None

    # Partition foreground pixels cleanly across the exact pinch chord using the
    # Laguerre / power diagram: argmin_i ((x - px_i)^2 + (y - py_i)^2 - r_i^2).
    # Every pixel of comp_mask stays assigned to a lobe with zero outer-border shrinkage.
    fg_ys, fg_xs = np.where(comp_mask > 0)
    if len(fg_xs) < 64:
        return comp_mask, None

    fx = fg_xs.astype(np.float32)
    fy = fg_ys.astype(np.float32)
    best_dist = np.full(len(fg_xs), np.inf, dtype=np.float32)
    best_idx = np.zeros(len(fg_xs), dtype=np.int32)
    for lobe_idx, (px, py, pr) in enumerate(confirmed_peaks):
        power_d = (fx - float(px)) ** 2 + (fy - float(py)) ** 2 - float(pr) ** 2
        better = power_d < best_dist
        best_dist[better] = power_d[better]
        best_idx[better] = lobe_idx

    lobe_map = np.full((mh, mw), -1, dtype=np.int32)
    lobe_map[fg_ys, fg_xs] = best_idx

    lx1, ly1, lx2, ly2 = local_text_box
    tb_slice = lobe_map[ly1:ly2, lx1:lx2]
    tb_lobes = tb_slice[tb_slice >= 0]
    if len(tb_lobes) == 0:
        return comp_mask, None

    vals, counts = np.unique(tb_lobes, return_counts=True)
    chosen_label = int(vals[int(np.argmax(counts))])
    lobe_mask = (lobe_map == chosen_label).astype(np.uint8)
    if np.sum(lobe_mask) < 64:
        return comp_mask, None

    sibling_mask = ((comp_mask > 0) & (lobe_mask == 0)).astype(np.uint8)
    return lobe_mask, sibling_mask


def compute_bubble_inner_box(
    comp_mask: np.ndarray,
    target_box: tuple[int, int, int, int] | None = None,
) -> tuple[int, int, int, int] | None:
    """Compute a safe interior rectangle inside comp_mask that maximizes text coverage.

    Uses morphological opening to sever thin speech-bubble tails without shrinking the
    main bubble body, then erodes gently to stay clear of the bubble outline before
    selecting the inscribed rectangle that covers the target text box most completely.
    """
    mh, mw = comp_mask.shape[:2]
    if mh < 12 or mw < 12 or int(np.sum(comp_mask > 0)) < 64:
        return None

    # Sever thin protruding tails while keeping the main bubble radius intact
    open_k = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (13, 13))
    body_mask = cv2.morphologyEx(comp_mask, cv2.MORPH_OPEN, open_k)
    if int(np.sum(body_mask > 0)) < 64:
        small_open = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (7, 7))
        body_mask = cv2.morphologyEx(comp_mask, cv2.MORPH_OPEN, small_open)
        if int(np.sum(body_mask > 0)) < 64:
            body_mask = comp_mask

    # Gentle interior clearance so solid fill never overlaps dark bubble borders,
    # without eroding away flat top/bottom webtoon seam edges where split bubbles touch the border.
    erode_k = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (7, 7))
    pad_top = 4 if np.any(body_mask[0, :] > 0) else 0
    pad_bot = 4 if np.any(body_mask[-1, :] > 0) else 0
    if pad_top or pad_bot:
        padded_body = cv2.copyMakeBorder(
            body_mask, pad_top, pad_bot, 0, 0, cv2.BORDER_REPLICATE
        )
        safe_mask = cv2.erode(padded_body, erode_k)[pad_top : pad_top + mh, :]
    else:
        safe_mask = cv2.erode(body_mask, erode_k)
    if int(np.sum(safe_mask > 0)) < 64:
        safe_mask = body_mask

    if target_box is None:
        return _max_inscribed_rect(safe_mask)

    ys, xs = np.where(safe_mask > 0)
    if len(xs) < 64:
        return None
    min_y, max_y = int(np.min(ys)), int(np.max(ys)) + 1
    max_mask_w = float(max(1, int(np.max(xs)) - int(np.min(xs)) + 1))
    safe_area = float(len(xs))
    mask_h = max(1, max_y - min_y)

    tx1 = max(0, min(mw - 1, int(target_box[0])))
    ty1 = max(0, min(mh - 1, int(target_box[1])))
    tx2 = max(tx1 + 1, min(mw, int(target_box[2])))
    ty2 = max(ty1 + 1, min(mh, int(target_box[3])))
    t_cx = (tx1 + tx2) // 2
    t_cy = (ty1 + ty2) // 2
    t_area = float(max(1, (tx2 - tx1) * (ty2 - ty1)))

    # Candidate Y boundaries anchored around the actual text span plus wide oval midsections
    top_candidates = sorted(
        {
            max(min_y, min(max_y - 8, y))
            for y in (
                min_y,
                min_y + mask_h // 10,
                min_y + int(mask_h * 0.15),
                min_y + mask_h // 5,
                min_y + mask_h // 4,
                min_y + int(mask_h * 0.30),
                ty1 - 28,
                ty1 - 18,
                ty1 - 10,
                ty1 - 4,
                ty1,
                ty1 + 4,
                ty1 + 10,
                ty1 + 18,
            )
            if y < max_y - 8
        }
    )
    bot_candidates = sorted(
        {
            max(min_y + 8, min(max_y, y))
            for y in (
                ty2 - 18,
                ty2 - 10,
                ty2 - 4,
                ty2,
                ty2 + 4,
                ty2 + 10,
                ty2 + 18,
                ty2 + 28,
                max_y - int(mask_h * 0.30),
                max_y - mask_h // 4,
                max_y - mask_h // 5,
                max_y - int(mask_h * 0.15),
                max_y - mask_h // 10,
                max_y,
            )
            if y > min_y + 8
        }
    )

    best_rect: tuple[int, int, int, int] | None = None
    best_score = -1.0
    # Prefix sum of zero (unsafe) pixels per column turns each [y1, y2) check into O(width)
    zero_cumsum = np.zeros((safe_mask.shape[0] + 1, safe_mask.shape[1]), dtype=np.int32)
    np.cumsum(safe_mask == 0, axis=0, out=zero_cumsum[1:])

    for y1 in top_candidates:
        for y2 in bot_candidates:
            if y2 - y1 < 14:
                continue
            col_ok = (zero_cumsum[y2] - zero_cumsum[y1]) == 0
            if not np.any(col_ok):
                continue

            # Find contiguous horizontal runs where every row in [y1, y2) is inside safe_mask
            padded = np.concatenate(([False], col_ok, [False]))
            edges = np.diff(padded.astype(np.int8))
            starts = np.where(edges == 1)[0]
            ends = np.where(edges == -1)[0]

            chosen: tuple[int, int] | None = None
            best_run_overlap = -1
            for s, e in zip(starts, ends, strict=True):
                si, ei = int(s), int(e)
                if ei - si < 16:
                    continue
                if si <= t_cx < ei:
                    chosen = (si, ei)
                    break
                ov = min(ei, tx2) - max(si, tx1)
                if ov > best_run_overlap:
                    best_run_overlap = ov
                    chosen = (si, ei)

            if chosen is None:
                continue
            x1, x2 = chosen
            # Balance text coverage with wide comfortable layout area (textBoxPx also gets filled)
            ix1, iy1 = max(x1, tx1), max(y1, ty1)
            ix2, iy2 = min(x2, tx2), min(y2, ty2)
            inter = float(max(0, ix2 - ix1) * max(0, iy2 - iy1))
            coverage = inter / t_area
            area_frac = float((x2 - x1) * (y2 - y1)) / max(1.0, safe_area)
            width_frac = float(x2 - x1) / max_mask_w
            cov_term = min(coverage, 0.90) * 1.50 + max(0.0, coverage - 0.90) * 0.35
            narrow_penalty = max(0.0, 0.62 - width_frac) * 2.40
            bx_c = (x1 + x2) * 0.5
            by_c = (y1 + y2) * 0.5
            drift = (abs(bx_c - t_cx) / max_mask_w) + (abs(by_c - t_cy) / float(max(1, mask_h)))
            score = cov_term + area_frac * 1.35 + width_frac * 0.65 - narrow_penalty - drift * 0.45
            if score > best_score:
                best_score = score
                best_rect = (x1, y1, x2, y2)

    if best_rect is not None:
        return best_rect
    return _max_inscribed_rect(safe_mask)


def estimate_bubble_interior(
    rgb: np.ndarray,
    text_box: tuple[int, int, int, int],
    *,
    panels: list[PanelRegion] | None = None,
    other_text_boxes: list[tuple[int, int, int, int]] | None = None,
) -> BubbleInterior:
    """Estimate safe enclosed speech-bubble interior via contour and uniformity checks."""
    h, w = rgb.shape[:2]
    tx1 = max(0, min(w, int(text_box[0])))
    ty1 = max(0, min(h, int(text_box[1])))
    tx2 = max(0, min(w, int(text_box[2])))
    ty2 = max(0, min(h, int(text_box[3])))
    if tx2 <= tx1 + 2 or ty2 <= ty1 + 2:
        return BubbleInterior(enclosed=False)

    pad_w = max(260, int((tx2 - tx1) * 2.5))
    pad_h = max(280, int((ty2 - ty1) * 2.5))
    rx1 = max(0, tx1 - pad_w)
    ry1 = max(0, ty1 - pad_h)
    rx2 = min(w, tx2 + pad_w)
    ry2 = min(h, ty2 + pad_h)
    roi = rgb[ry1:ry2, rx1:rx2]
    roi_gray = cv2.cvtColor(roi, cv2.COLOR_RGB2GRAY)

    t_patch = roi[ty1 - ry1 : ty2 - ry1, tx1 - rx1 : tx2 - rx1]
    t_gray = cv2.cvtColor(t_patch, cv2.COLOR_RGB2GRAY)
    # Use the 60th percentile so sparse white text strokes over dark art never mimic a white bubble
    bg_luma = float(np.percentile(t_gray, 60))
    is_light_bubble = bg_luma >= 180.0
    local_tx1, local_ty1 = tx1 - rx1, ty1 - ry1
    local_tx2, local_ty2 = tx2 - rx1, ty2 - ry1
    page_area = float(max(1, w * h))
    text_area = float(max(1, (tx2 - tx1) * (ty2 - ty1)))

    if not is_light_bubble:
        dark_bg = float(np.percentile(t_gray, 20))
        if dark_bg > 50.0:
            return BubbleInterior(enclosed=False)
        bg_mask = (roi_gray <= 55).astype(np.uint8)
        bg_rgb_ref = (
            np.median(t_patch[t_gray <= 55], axis=0)
            if np.any(t_gray <= 55)
            else np.array([15.0, 15.0, 15.0])
        )
        diff_i16 = roi.astype(np.int16) - np.rint(bg_rgb_ref).astype(np.int16)
        color_dist2 = (
            diff_i16[:, :, 0].astype(np.int32) ** 2
            + diff_i16[:, :, 1].astype(np.int32) ** 2
            + diff_i16[:, :, 2].astype(np.int32) ** 2
        )
        uniform_mask = ((color_dist2 <= 784) & (bg_mask > 0)).astype(np.uint8)
        kernel_close = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (9, 9))
        filled_base = cv2.morphologyEx(uniform_mask, cv2.MORPH_CLOSE, kernel_close)
        filled_pass1 = filled_base
        tb_mask = np.zeros_like(filled_base)
    else:
        light_pixels = t_patch[t_gray >= 205]
        if len(light_pixels) < 10:
            return BubbleInterior(enclosed=False)
        bg_rgb_ref = np.median(light_pixels, axis=0)
        diff_i16 = roi.astype(np.int16) - np.rint(bg_rgb_ref).astype(np.int16)
        color_dist2 = (
            diff_i16[:, :, 0].astype(np.int32) ** 2
            + diff_i16[:, :, 1].astype(np.int32) ** 2
            + diff_i16[:, :, 2].astype(np.int32) ** 2
        )
        uniform_mask = ((color_dist2 <= 625) & (roi_gray >= 200)).astype(np.uint8)
        kernel_close = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (9, 9))
        filled_base = cv2.morphologyEx(uniform_mask, cv2.MORPH_CLOSE, kernel_close)
        tb_mask = np.zeros_like(filled_base)
        tb_mask[local_ty1:local_ty2, local_tx1:local_tx2] = 1
        # Preserve thin 1-2px dark or colored/pink speech-bubble borders outside the seed box
        outline = ((roi_gray < 185) | (color_dist2 > 1296)) & (tb_mask == 0)
        filled_pass1 = filled_base.copy()
        filled_pass1[outline] = 0

    def _evaluate_candidate(
        filled_mask: np.ndarray,
        *,
        spiky_barrier: np.ndarray | None = None,
    ) -> BubbleInterior:
        # 4-connectivity keeps thin 1px diagonal bubble borders from leaking into margins
        _, labels, stats, _ = cv2.connectedComponentsWithStats(filled_mask, connectivity=4)
        tb_labels = labels[local_ty1:local_ty2, local_tx1:local_tx2]
        nonzero = tb_labels[tb_labels > 0]
        if len(nonzero) == 0:
            return BubbleInterior(enclosed=False)

        vals, counts = np.unique(nonzero, return_counts=True)
        comp_id = int(vals[int(np.argmax(counts))])
        raw_comp_area = int(stats[comp_id, cv2.CC_STAT_AREA])
        # Reject blatantly huge page backgrounds before neck-splitting
        if raw_comp_area > 0.45 * page_area:
            return BubbleInterior(enclosed=False)

        raw_comp_mask = (labels == comp_id).astype(np.uint8)
        # Fill internal text-stroke holes so sibling lines inside the same speech bubble
        # never create false distance-transform valleys or carve out inner_box.
        ext_contours, _ = cv2.findContours(
            raw_comp_mask, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE
        )
        solid_comp_mask = np.zeros_like(raw_comp_mask)
        if ext_contours:
            cv2.drawContours(solid_comp_mask, ext_contours, -1, 1, thickness=-1)
        else:
            solid_comp_mask = raw_comp_mask

        comp_mask, sibling_mask = _split_joined_bubble_lobe(
            solid_comp_mask, (local_tx1, local_ty1, local_tx2, local_ty2)
        )

        comp_ys, comp_xs = np.where(comp_mask > 0)
        if len(comp_xs) < 64:
            return BubbleInterior(enclosed=False)
        comp_area = int(len(comp_xs))
        cx = int(np.min(comp_xs))
        cy = int(np.min(comp_ys))
        cw = int(np.max(comp_xs)) - cx + 1
        ch = int(np.max(comp_ys)) - cy + 1

        rectangularity = float(comp_area) / float(max(1, cw * ch))
        contour_box = (rx1 + cx, ry1 + cy, rx1 + cx + cw, ry1 + cy + ch)

        # Reject open page background, full panels, and tiny fragments smaller than the text itself
        if comp_area > 0.25 * page_area:
            return BubbleInterior(enclosed=False)
        if (
            comp_area < 1.10 * text_area
            or cw < int((tx2 - tx1) * 0.88)
            or ch < int((ty2 - ty1) * 0.88)
        ):
            return BubbleInterior(enclosed=False)

        touches_left = cx == 0 and rx1 == 0
        touches_top = cy == 0 and ry1 == 0
        touches_right = cx + cw >= roi.shape[1] and rx2 == w
        touches_bottom = cy + ch >= roi.shape[0] and ry2 == h
        edges_touched = (
            int(touches_left) + int(touches_top) + int(touches_right) + int(touches_bottom)
        )
        # Reject components touching 2+ image borders (page margins) or spanning most of an edge
        if edges_touched >= 2:
            return BubbleInterior(enclosed=False)
        if (touches_top or touches_bottom) and cw >= int(w * 0.82):
            return BubbleInterior(enclosed=False)
        if (touches_left or touches_right) and ch >= int(h * 0.82):
            return BubbleInterior(enclosed=False)
        if (
            cx == 0 or cy == 0 or cx + cw >= roi.shape[1] or cy + ch >= roi.shape[0]
        ) and comp_area > 0.12 * page_area:
            return BubbleInterior(enclosed=False)
        if (
            rectangularity >= 0.86
            and comp_area >= 0.10 * page_area
            and comp_area / text_area >= 7.0
        ):
            return BubbleInterior(enclosed=False)
        if comp_area >= 0.08 * page_area and comp_area / text_area >= 18.0:
            return BubbleInterior(enclosed=False)
        if panels and any(box_iou(contour_box, p.box) >= 0.72 for p in panels):
            return BubbleInterior(enclosed=False)

        # Use a 1-pixel outer boundary ring so thin 1-2px outlines over white pages are not diluted
        dilated = cv2.dilate(comp_mask, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (3, 3)))
        ring = (dilated - comp_mask) > 0
        sibling_seam: np.ndarray | None = None
        if sibling_mask is not None:
            # Exclude the synthetic cut seam shared with a joined sibling bubble lobe
            sibling_seam = cv2.dilate(
                sibling_mask, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (7, 7))
            )
            ring = ring & (sibling_seam == 0)
        if not np.any(ring):
            return BubbleInterior(enclosed=False)

        if spiky_barrier is not None:
            closed_ratio = float(np.mean(spiky_barrier[ring] > 0))
            if closed_ratio < 0.70:
                return BubbleInterior(enclosed=False)
            # Confirm genuine unclosed radial-burst / dashed strokes surround >= 3 sides
            band_dilated = cv2.dilate(
                comp_mask, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (11, 11))
            )
            band = (band_dilated - comp_mask) > 0
            if sibling_seam is not None:
                band = band & (sibling_seam == 0)
            if not np.any(band):
                return BubbleInterior(enclosed=False)
            raw_contrast = (roi_gray < 210) | (color_dist2 > 1024)
            raw_band_ratio = float(np.mean(raw_contrast[band]))
            if raw_band_ratio < 0.14:
                return BubbleInterior(enclosed=False)
            by, bx = np.where(band)
            mid_x = cx + cw * 0.5
            mid_y = cy + ch * 0.5
            dx = bx.astype(np.float32) - mid_x
            dy = by.astype(np.float32) - mid_y
            horiz = np.abs(dx) >= np.abs(dy)
            sectors = (
                (~horiz) & (dy < 0),
                (~horiz) & (dy >= 0),
                horiz & (dx < 0),
                horiz & (dx >= 0),
            )
            band_hits = raw_contrast[by, bx]
            covered_sectors = 0
            for sec in sectors:
                if int(np.sum(sec)) >= 8 and float(np.mean(band_hits[sec])) >= 0.12:
                    covered_sectors += 1
            if covered_sectors < 3:
                return BubbleInterior(enclosed=False)
            border_ratio = closed_ratio
        else:
            ring_gray = roi_gray[ring]
            if is_light_bubble:
                ring_dist2 = color_dist2[ring]
                border_ratio = float(np.mean((ring_gray < 190) | (ring_dist2 > 1024)))
            else:
                border_ratio = float(np.mean(ring_gray > 140))
            if border_ratio < 0.60:
                return BubbleInterior(enclosed=False)

        comp_bg_mask = (comp_mask > 0) & (uniform_mask > 0)
        if np.sum(comp_bg_mask) < 50:
            return BubbleInterior(enclosed=False)
        comp_std = float(np.mean(np.std(roi[comp_bg_mask], axis=0)))
        if comp_std > 16.0:
            return BubbleInterior(enclosed=False)

        fill_rgb = np.median(roi[comp_bg_mask], axis=0)
        fill_chroma = float(np.max(fill_rgb) - np.min(fill_rgb))
        comp_cx = cx + cw * 0.5
        comp_cy = cy + ch * 0.5
        seed_cx = (local_tx1 + local_tx2) * 0.5
        seed_cy = (local_ty1 + local_ty2) * 0.5
        off_center = (
            abs(seed_cx - comp_cx) > 0.28 * cw or abs(seed_cy - comp_cy) > 0.28 * ch
        )
        # Reject large colored artwork/SFX panels (e.g. pink heart backgrounds) and huge
        # empty panels with tiny edge text so solid fills never paint over artwork.
        if fill_chroma > 22.0 and (
            comp_area / text_area > 12.0
            or comp_area > 0.06 * page_area
            or (off_center and comp_area / text_area > 5.0)
        ):
            return BubbleInterior(enclosed=False)
        if comp_area / text_area > 24.0 and (comp_area >= 40_000 or off_center):
            return BubbleInterior(enclosed=False)

        local_inner = compute_bubble_inner_box(
            comp_mask, (local_tx1, local_ty1, local_tx2, local_ty2)
        )
        if local_inner is None:
            return BubbleInterior(enclosed=False)

        # Ensure the inscribed inner box outside the text strokes is genuinely uniform bubble
        # interior and did not swallow dark artwork or outer spikes via contour hole-filling.
        li_x1, li_y1, li_x2, li_y2 = local_inner
        inner_non_text = tb_mask[li_y1:li_y2, li_x1:li_x2] == 0
        if int(np.sum(inner_non_text)) >= 64:
            inner_uni = float(np.mean(uniform_mask[li_y1:li_y2, li_x1:li_x2][inner_non_text] > 0))
            if inner_uni < 0.78:
                return BubbleInterior(enclosed=False)

        ix1 = rx1 + local_inner[0]
        iy1 = ry1 + local_inner[1]
        ix2 = rx1 + local_inner[2]
        iy2 = ry1 + local_inner[3]

        fill_hex = _rgb_to_hex(fill_rgb)
        ink_hex = "#111111" if float(np.mean(fill_rgb)) >= 128.0 else "#FFFFFF"

        return BubbleInterior(
            enclosed=True,
            inner_box=(ix1, iy1, ix2, iy2),
            contour_box=contour_box,
            fill_hex=fill_hex,
            ink_hex=ink_hex,
            border_ratio=round(border_ratio, 3),
            interior_std=round(comp_std, 3),
            mask_roi=comp_mask,
            roi_origin=(rx1, ry1),
        )

    pass1 = _evaluate_candidate(filled_pass1)
    if pass1.enclosed or not is_light_bubble:
        return pass1

    # Pass 2/3: seal gaps between radial spikes (13-19px) or decorative hearts/stars (up to 29px)
    # Restricted to neutral near-white interiors so colored/pink artwork never closes as a bubble.
    if float(np.min(bg_rgb_ref)) < 225.0 or float(np.max(bg_rgb_ref) - np.min(bg_rgb_ref)) > 22.0:
        return BubbleInterior(enclosed=False)
    spiky_text_mask = tb_mask.copy()
    if other_text_boxes:
        for ob in other_text_boxes:
            ox1 = max(0, min(roi.shape[1], int(ob[0]) - rx1))
            oy1 = max(0, min(roi.shape[0], int(ob[1]) - ry1))
            ox2 = max(0, min(roi.shape[1], int(ob[2]) - rx1))
            oy2 = max(0, min(roi.shape[0], int(ob[3]) - ry1))
            if ox2 > ox1 and oy2 > oy1:
                spiky_text_mask[oy1:oy2, ox1:ox2] = 1
    raw_spiky_outline = (
        ((roi_gray < 210) | (color_dist2 > 1024)) & (spiky_text_mask == 0)
    ).astype(np.uint8)
    for ksize in (13, 19, 29):
        spiky_close_k = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (ksize, ksize))
        closed_spiky = cv2.morphologyEx(raw_spiky_outline, cv2.MORPH_CLOSE, spiky_close_k)
        closed_spiky[spiky_text_mask > 0] = 0
        filled_pass2 = filled_base.copy()
        filled_pass2[closed_spiky > 0] = 0
        pass2 = _evaluate_candidate(filled_pass2, spiky_barrier=closed_spiky)
        if pass2.enclosed:
            return pass2

    # Pass 3b: open-bottom / 3-sided curved speech bubble over STRICT neutral near-white interior
    # (never peach skin, colored panels, or soft artwork gradients)
    bg_samples = t_patch[t_gray >= 220]
    if len(bg_samples) < 16:
        return BubbleInterior(enclosed=False)
    median_bg_rgb = np.median(bg_samples, axis=0)
    bg_min_ch = float(np.min(median_bg_rgb))
    bg_chroma = float(np.max(median_bg_rgb) - bg_min_ch)
    if (
        bg_min_ch < 242.0
        or bg_chroma > 10.0
        or float(np.mean(np.std(bg_samples, axis=0))) > 8.0
    ):
        return BubbleInterior(enclosed=False)

    # Seal thin spike gaps before raycasting so Pass 3b stops INSIDE spiky walls instead of
    # shooting through spike gaps into dark artwork or white gutters.
    crisp_dark_outline = ((roi_gray < 140) & (spiky_text_mask == 0)).astype(np.uint8)
    closed_crisp = cv2.morphologyEx(
        crisp_dark_outline,
        cv2.MORPH_CLOSE,
        cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (13, 13)),
    )
    closed_crisp[spiky_text_mask > 0] = 0
    max_ray = 145
    rh, rw = roi.shape[:2]
    tb_h = max(1, local_ty2 - local_ty1)
    tb_w = max(1, local_tx2 - local_tx1)

    def _ray_distances(direction: str) -> list[int]:
        hits: list[int] = []
        if direction == "left":
            y_samples = np.linspace(
                max(0, local_ty1 + tb_h * 0.15),
                min(rh - 1, local_ty2 - tb_h * 0.15),
                9,
            )
            for yf in y_samples:
                y = int(round(float(yf)))
                limit = min(max_ray, local_tx1)
                for step in range(4, limit):
                    if closed_crisp[y, local_tx1 - step] > 0:
                        hits.append(step)
                        break
        elif direction == "right":
            y_samples = np.linspace(
                max(0, local_ty1 + tb_h * 0.15),
                min(rh - 1, local_ty2 - tb_h * 0.15),
                9,
            )
            for yf in y_samples:
                y = int(round(float(yf)))
                limit = min(max_ray, rw - local_tx2)
                for step in range(4, limit):
                    if closed_crisp[y, local_tx2 + step - 1] > 0:
                        hits.append(step)
                        break
        elif direction == "up":
            x_samples = np.linspace(
                max(0, local_tx1 + tb_w * 0.15),
                min(rw - 1, local_tx2 - tb_w * 0.15),
                9,
            )
            for xf in x_samples:
                x = int(round(float(xf)))
                limit = min(max_ray, local_ty1)
                for step in range(4, limit):
                    if closed_crisp[local_ty1 - step, x] > 0:
                        hits.append(step)
                        break
        else:
            x_samples = np.linspace(
                max(0, local_tx1 + tb_w * 0.15),
                min(rw - 1, local_tx2 - tb_w * 0.15),
                9,
            )
            for xf in x_samples:
                x = int(round(float(xf)))
                limit = min(max_ray, rh - local_ty2)
                for step in range(4, limit):
                    if closed_crisp[local_ty2 + step - 1, x] > 0:
                        hits.append(step)
                        break
        return hits

    hits_left = _ray_distances("left")
    hits_right = _ray_distances("right")
    hits_up = _ray_distances("up")
    hits_down = _ray_distances("down")

    bounded_sides = sum(
        1 for h_list in (hits_left, hits_right, hits_up, hits_down) if len(h_list) >= 4
    )
    if bounded_sides < 3:
        return BubbleInterior(enclosed=False)

    margin_arc = 2
    open_pad = 8
    max_expand_x = min(125, max(44, int(tb_w * 0.85)))
    max_expand_y = min(115, max(40, int(tb_h * 0.95)))
    outer_x1 = (
        max(0, local_tx1 - min(max_expand_x, int(np.percentile(hits_left, 70))) - margin_arc)
        if len(hits_left) >= 4
        else max(0, local_tx1 - open_pad)
    )
    outer_x2 = (
        min(rw, local_tx2 + min(max_expand_x, int(np.percentile(hits_right, 70))) + margin_arc)
        if len(hits_right) >= 4
        else min(rw, local_tx2 + open_pad)
    )
    outer_y1 = (
        max(0, local_ty1 - min(max_expand_y, int(np.percentile(hits_up, 70))) - margin_arc)
        if len(hits_up) >= 4
        else max(0, local_ty1 - open_pad)
    )
    outer_y2 = (
        min(rh, local_ty2 + min(max_expand_y, int(np.percentile(hits_down, 70))) + margin_arc)
        if len(hits_down) >= 4
        else min(rh, local_ty2 + open_pad)
    )

    open_filled = np.zeros((rh, rw), dtype=np.uint8)
    open_filled[outer_y1:outer_y2, outer_x1:outer_x2] = filled_base[
        outer_y1:outer_y2, outer_x1:outer_x2
    ]
    open_filled[(raw_spiky_outline > 0) | (closed_crisp > 0)] = 0
    # Carve out distinct neighboring text boxes (with margin) so an open-bottom bubble
    # never expands into a nearby speech bubble's text.
    if other_text_boxes:
        for ob in other_text_boxes:
            if (
                int(ob[0]) == tx1
                and int(ob[1]) == ty1
                and int(ob[2]) == tx2
                and int(ob[3]) == ty2
            ):
                continue
            # Do not carve out vertically stacked sibling lines that belong inside the same bubble
            ob_x1, ob_y1, ob_x2, ob_y2 = int(ob[0]), int(ob[1]), int(ob[2]), int(ob[3])
            horiz_ov = min(tx2, ob_x2) - max(tx1, ob_x1)
            vert_gap = max(ob_y1 - ty2, ty1 - ob_y2)
            min_w = max(1, min(tx2 - tx1, ob_x2 - ob_x1))
            min_h = max(1, min(ty2 - ty1, ob_y2 - ob_y1))
            if horiz_ov >= 0.35 * min_w and vert_gap <= int(1.1 * min_h):
                continue
            cx1 = max(0, min(rw, ob_x1 - rx1 - 8))
            cy1 = max(0, min(rh, ob_y1 - ry1 - 8))
            cx2 = max(0, min(rw, ob_x2 - rx1 + 8))
            cy2 = max(0, min(rh, ob_y2 - ry1 + 8))
            if cx2 > cx1 and cy2 > cy1:
                open_filled[cy1:cy2, cx1:cx2] = 0
    _, open_labels, _, _ = cv2.connectedComponentsWithStats(open_filled, connectivity=4)
    tb_lbls = open_labels[local_ty1:local_ty2, local_tx1:local_tx2]
    tb_nz = tb_lbls[tb_lbls > 0]
    if len(tb_nz) == 0:
        return BubbleInterior(enclosed=False)
    o_vals, o_counts = np.unique(tb_nz, return_counts=True)
    o_cid = int(o_vals[int(np.argmax(o_counts))])
    raw_open_comp = (open_labels == o_cid).astype(np.uint8)
    o_contours, _ = cv2.findContours(raw_open_comp, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    # Fill internal text-stroke holes ONLY inside text_box so external spikes/art are never erased
    open_mask = raw_open_comp.copy()
    if o_contours:
        filled_holes = np.zeros_like(raw_open_comp)
        cv2.drawContours(filled_holes, o_contours, -1, 1, thickness=-1)
        open_mask[local_ty1:local_ty2, local_tx1:local_tx2] = np.maximum(
            open_mask[local_ty1:local_ty2, local_tx1:local_tx2],
            filled_holes[local_ty1:local_ty2, local_tx1:local_tx2],
        )

    open_area = int(np.sum(open_mask > 0))
    if open_area < max(64, int(text_area * 1.05)) or open_area > int(0.22 * page_area):
        return BubbleInterior(enclosed=False)

    open_bg_mask = (open_mask > 0) & (spiky_text_mask == 0) & (uniform_mask > 0)
    if int(np.sum(open_bg_mask)) < 50:
        return BubbleInterior(enclosed=False)
    open_std = float(np.mean(np.std(roi[open_bg_mask], axis=0)))
    if open_std > 12.0:
        return BubbleInterior(enclosed=False)

    local_inner = compute_bubble_inner_box(open_mask, (local_tx1, local_ty1, local_tx2, local_ty2))
    if local_inner is None:
        return BubbleInterior(enclosed=False)

    li_x1, li_y1, li_x2, li_y2 = local_inner
    open_non_text = spiky_text_mask[li_y1:li_y2, li_x1:li_x2] == 0
    if int(np.sum(open_non_text)) >= 64:
        open_uni = float(np.mean(uniform_mask[li_y1:li_y2, li_x1:li_x2][open_non_text] > 0))
        if open_uni < 0.85:
            return BubbleInterior(enclosed=False)
    # Keep Pass 3b inner box centered around the original text instead of drifting into gutters
    tb_cx = (local_tx1 + local_tx2) * 0.5
    tb_cy = (local_ty1 + local_ty2) * 0.5
    ib_cx = (li_x1 + li_x2) * 0.5
    ib_cy = (li_y1 + li_y2) * 0.5
    if (
        abs(ib_cx - tb_cx) > max(48.0, tb_w * 0.32)
        or abs(ib_cy - tb_cy) > max(48.0, tb_h * 0.45)
    ):
        return BubbleInterior(enclosed=False)

    oys, oxs = np.where(open_mask > 0)
    contour_box = (
        rx1 + int(np.min(oxs)),
        ry1 + int(np.min(oys)),
        rx1 + int(np.max(oxs)) + 1,
        ry1 + int(np.max(oys)) + 1,
    )
    inner_box = (
        rx1 + local_inner[0],
        ry1 + local_inner[1],
        rx1 + local_inner[2],
        ry1 + local_inner[3],
    )
    fill_rgb = np.median(roi[open_bg_mask], axis=0)
    fill_hex = _rgb_to_hex(fill_rgb)
    ink_hex = "#111111" if float(np.mean(fill_rgb)) >= 128.0 else "#FFFFFF"
    return BubbleInterior(
        enclosed=True,
        inner_box=inner_box,
        contour_box=contour_box,
        fill_hex=fill_hex,
        ink_hex=ink_hex,
        border_ratio=round(bounded_sides / 4.0, 3),
        interior_std=round(open_std, 3),
        mask_roi=open_mask,
        roi_origin=(rx1, ry1),
    )
