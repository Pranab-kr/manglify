"""Safe bubble interior cleaning hints and opt-in bounded cropped inpainting."""

from __future__ import annotations

import base64
import io
import re
import threading
from collections.abc import Callable
from dataclasses import dataclass

import cv2
import numpy as np
import psutil
from PIL import Image

from app.pipeline import InferenceCancelledError
from app.pipeline.association import GroupedRegion, normalize_pixel_box
from app.schemas import MAX_PATCH_BYTES, MAX_PATCH_PIXELS, CleaningMode

_HEX_COLOR_RE = re.compile(r"^#[0-9A-Fa-f]{6}$")

DEFAULT_INPAINT_PADDING_PX = 8
DEFAULT_PROTECTED_BORDER_PX = 2
DEFAULT_INPAINT_MIN_FREE_MEMORY_MB = 256
DEFAULT_INPAINT_MAX_PATCH_DIM = 1600


@dataclass(frozen=True)
class CleaningHint:
    """Safe placement/cleaning output for one grouped text region."""

    inner_box: tuple[int, int, int, int] | None
    fill_hex: str | None
    ink_hex: str | None


@dataclass(frozen=True)
class InpaintPatchResult:
    """Transient cropped inpainting patch encoded strictly in memory."""

    id: str
    bounds: dict[str, float]
    webp_base64: str
    mask: np.ndarray


def estimate_available_inpaint_memory_mb() -> float:
    """Estimate currently available system RAM (and CUDA VRAM if queried) in MiB."""
    return float(psutil.virtual_memory().available) / (1024.0 * 1024.0)


def _check_cancelled(cancel_event: threading.Event | None) -> None:
    if cancel_event is not None and cancel_event.is_set():
        raise InferenceCancelledError("Inpainting cancelled")


def _compute_text_stroke_mask(
    crop_rgb: np.ndarray,
    region: GroupedRegion,
    crop_origin: tuple[int, int],
    *,
    protected_border_px: int,
) -> np.ndarray:
    """Build a strict interior binary stroke mask leaving border and background untouched."""
    crop_h, crop_w = crop_rgb.shape[:2]
    crop_x1, crop_y1 = crop_origin
    mask = np.zeros((crop_h, crop_w), dtype=np.uint8)

    if crop_w <= 2 * protected_border_px or crop_h <= 2 * protected_border_px:
        return mask

    # Estimate surrounding paper/art tone from the outer protected ring so strokes stand out.
    ring_mask = np.zeros((crop_h, crop_w), dtype=bool)
    ring_border = max(1, min(protected_border_px, 4))
    ring_mask[:ring_border, :] = True
    ring_mask[-ring_border:, :] = True
    ring_mask[:, :ring_border] = True
    ring_mask[:, -ring_border:] = True

    ring_pixels = crop_rgb[ring_mask]
    bg_median = np.median(ring_pixels.astype(np.int16), axis=0)
    rgb_diff = np.max(np.abs(crop_rgb.astype(np.int16) - bg_median), axis=2)

    det_boxes = [det.box for det in region.detections] if region.detections else [region.text_box]
    allowed_zone = np.zeros((crop_h, crop_w), dtype=bool)
    for bx1, by1, bx2, by2 in det_boxes:
        lx1 = max(protected_border_px, (bx1 - crop_x1) - 1)
        ly1 = max(protected_border_px, (by1 - crop_y1) - 1)
        lx2 = min(crop_w - protected_border_px, (bx2 - crop_x1) + 1)
        ly2 = min(crop_h - protected_border_px, (by2 - crop_y1) + 1)
        if lx2 > lx1 and ly2 > ly1:
            allowed_zone[ly1:ly2, lx1:lx2] = True

    if not np.any(allowed_zone):
        return mask

    stroke_pixels = (rgb_diff >= 32) & allowed_zone
    if not np.any(stroke_pixels):
        return mask

    raw_mask = stroke_pixels.astype(np.uint8) * 255
    kernel = np.ones((3, 3), dtype=np.uint8)
    dilated = cv2.dilate(raw_mask, kernel, iterations=1)

    # Strictly zero out pixels outside the protected border & outside permitted stroke neighborhood.
    dilated[:protected_border_px, :] = 0
    dilated[-protected_border_px:, :] = 0
    dilated[:, :protected_border_px] = 0
    dilated[:, -protected_border_px:] = 0
    dilated[~allowed_zone] = 0
    return dilated


def _encode_bounded_webp(
    patch_rgb: np.ndarray,
    *,
    max_bytes: int = MAX_PATCH_BYTES,
) -> str | None:
    """Encode an RGB patch to WebP in memory (preferring lossless so masks stay bit-exact)."""
    buf = io.BytesIO()
    pil_img = Image.fromarray(patch_rgb, mode="RGB")
    pil_img.save(buf, format="WEBP", lossless=True, method=4)
    raw = buf.getvalue()
    if len(raw) <= max_bytes:
        return base64.b64encode(raw).decode("ascii")

    # Fall back to high-quality WebP if lossless exceeds contract size ceiling.
    for quality in (92, 80, 65):
        buf = io.BytesIO()
        pil_img.save(buf, format="WEBP", quality=quality, method=4)
        raw = buf.getvalue()
        if len(raw) <= max_bytes:
            return base64.b64encode(raw).decode("ascii")
    return None


def generate_cropped_inpaint_patch(
    rgb: np.ndarray,
    region: GroupedRegion,
    *,
    bubble_id: str,
    padding_px: int = DEFAULT_INPAINT_PADDING_PX,
    protected_border_px: int = DEFAULT_PROTECTED_BORDER_PX,
    min_free_memory_mb: int = DEFAULT_INPAINT_MIN_FREE_MEMORY_MB,
    max_patch_dim: int = DEFAULT_INPAINT_MAX_PATCH_DIM,
    max_patch_pixels: int = MAX_PATCH_PIXELS,
    free_memory_mb_provider: Callable[[], float] | None = None,
    cancel_event: threading.Event | None = None,
) -> InpaintPatchResult | None:
    """Generate a transient cropped OpenCV Telea inpaint patch with strict bounds and memory guard.

    Returns ``None`` cleanly without crashing when free memory is below ``min_free_memory_mb``,
    when no text strokes are detected, or when memory allocation fails so callers can fall back to
    non-destructive captions or original artwork.
    """
    _check_cancelled(cancel_event)

    probe = free_memory_mb_provider or estimate_available_inpaint_memory_mb
    if probe() < float(min_free_memory_mb):
        return None

    img_h, img_w = rgb.shape[:2]
    if img_h <= 0 or img_w <= 0:
        return None

    x1, y1, x2, y2 = region.text_box
    pad = max(protected_border_px, padding_px)
    crop_x1 = max(0, x1 - pad)
    crop_y1 = max(0, y1 - pad)
    crop_x2 = min(img_w, x2 + pad)
    crop_y2 = min(img_h, y2 + pad)
    crop_w = crop_x2 - crop_x1
    crop_h = crop_y2 - crop_y1
    if crop_w < 4 or crop_h < 4:
        return None

    effective_border = max(1, min(protected_border_px, (crop_w - 2) // 2, (crop_h - 2) // 2))
    try:
        src_crop = rgb[crop_y1:crop_y2, crop_x1:crop_x2].copy()
        mask = _compute_text_stroke_mask(
            src_crop,
            region,
            (crop_x1, crop_y1),
            protected_border_px=effective_border,
        )
        _check_cancelled(cancel_event)

        if not np.any(mask > 0):
            return None

        # Enforce decoded dimension & pixel limits before allocating OpenCV output.
        bounded_max_dim = max(8, max_patch_dim)
        scale = 1.0
        if max(crop_w, crop_h) > bounded_max_dim:
            scale = min(scale, bounded_max_dim / float(max(crop_w, crop_h)))
        if crop_w * crop_h > max_patch_pixels:
            scale = min(scale, float(np.sqrt(max_patch_pixels / float(crop_w * crop_h))))

        if scale < 1.0:
            target_w = max(4, int(round(crop_w * scale)))
            target_h = max(4, int(round(crop_h * scale)))
            work_rgb = cv2.resize(src_crop, (target_w, target_h), interpolation=cv2.INTER_AREA)
            work_mask = cv2.resize(mask, (target_w, target_h), interpolation=cv2.INTER_NEAREST)
            work_mask[:effective_border, :] = 0
            work_mask[-effective_border:, :] = 0
            work_mask[:, :effective_border] = 0
            work_mask[:, -effective_border:] = 0
        else:
            work_rgb = src_crop
            work_mask = mask

        if not np.any(work_mask > 0):
            return None

        work_bgr = cv2.cvtColor(work_rgb, cv2.COLOR_RGB2BGR)
        inpainted_bgr = cv2.inpaint(work_bgr, work_mask, inpaintRadius=3, flags=cv2.INPAINT_TELEA)
        _check_cancelled(cancel_event)

        inpainted_rgb = cv2.cvtColor(inpainted_bgr, cv2.COLOR_BGR2RGB)
        composited_rgb = np.where(work_mask[:, :, None] > 0, inpainted_rgb, work_rgb)
        encoded = _encode_bounded_webp(composited_rgb, max_bytes=MAX_PATCH_BYTES)
        if encoded is None:
            return None
    except MemoryError:
        return None

    return InpaintPatchResult(
        id=bubble_id,
        bounds=normalize_pixel_box((crop_x1, crop_y1, crop_x2, crop_y2), img_w, img_h),
        webp_base64=encoded,
        mask=work_mask,
    )


def compute_bubble_cleaning(
    region: GroupedRegion,
    cleaning: CleaningMode,
) -> CleaningHint:
    """Return safe innerBox and 6-digit fillHex only for verified enclosed uniform interiors.

    Unboxed, textured, or gradient regions always omit innerBox and fillHex so the client
    renders non-destructive adjacent captions instead of covering artwork. Opt-in transient
    inpaint patches are produced separately only when enabled and ``cleaning == "inpaint"``.
    """
    if not region.enclosed or region.inner_box is None:
        return CleaningHint(inner_box=None, fill_hex=None, ink_hex=None)

    fill_hex: str | None = None
    if cleaning != "none" and region.fill_hex and _HEX_COLOR_RE.fullmatch(region.fill_hex):
        fill_hex = region.fill_hex.upper()

    return CleaningHint(
        inner_box=region.inner_box,
        fill_hex=fill_hex,
        ink_hex=region.ink_hex,
    )
