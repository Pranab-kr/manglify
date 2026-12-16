"""Phase 2 TDD tests for tiling, textness filtering, bubble/panel segmentation, and grouping."""

from __future__ import annotations

from pathlib import Path

import numpy as np
import pytest
from PIL import Image, ImageDraw, ImageFont

WORKER_ROOT = Path(__file__).resolve().parents[1]
REPO_ROOT = WORKER_ROOT.parent.parent
WEIGHTS_DIR = WORKER_ROOT / "weights"
MANIFEST_PATH = REPO_ROOT / "experiments" / "feasibility" / "fixtures" / "manifest.json"


def _weights_present() -> bool:
    return (WEIGHTS_DIR / "models.json").is_file() and (
        WEIGHTS_DIR / "det" / "ch_PP-OCRv5_det_mobile.onnx"
    ).is_file()


def _load_cjk_or_default_font(size: int) -> ImageFont.FreeTypeFont | ImageFont.ImageFont:
    candidates = (
        Path("C:/Windows/Fonts/malgunbd.ttf"),
        Path("C:/Windows/Fonts/YuGothB.ttc"),
        Path("C:/Windows/Fonts/arialbd.ttf"),
        Path("/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf"),
        Path("/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf"),
    )
    for path in candidates:
        if path.is_file():
            return ImageFont.truetype(str(path), size=size)
    return ImageFont.load_default(size=size)


def test_slicer_deduplicates_seam_crossing_line_without_merging_distinct_lines() -> None:
    """1400px/250px tiling merges seam-split/overlapping detections into 1 group."""
    from app.pipeline.slicer import TileDetection, compute_tile_windows, detect_tiled

    windows = compute_tile_windows(2400, tile_height=1400, overlap=250)
    assert [(w.y_start, w.y_end) for w in windows] == [(0, 1400), (1150, 2400)]

    rgb = np.full((2400, 900, 3), 255, dtype=np.uint8)
    call_ranges: list[tuple[int, int]] = []

    def fake_detect(
        tile_rgb: np.ndarray,
    ) -> tuple[list[tuple[int, int, int, int]], list[np.ndarray], list[float]]:
        th = tile_rgb.shape[0]
        call_ranges.append((tile_rgb.shape[0], tile_rgb.shape[1]))
        if th == 1400:
            # Tile 0 [0..1400): top distinct line + line clipped right at seam y=1400
            boxes = [(200, 1200, 600, 1250), (250, 1378, 650, 1400)]
        else:
            # Tile 1 [1150..2400): matching line y=1200..1250 + full seam line (228..280)
            boxes = [(202, 50, 598, 100), (248, 228, 652, 280)]
        polys = [
            np.array([[x1, y1], [x2, y1], [x2, y2], [x1, y2]], dtype=np.float32)
            for x1, y1, x2, y2 in boxes
        ]
        return boxes, polys, [0.92] * len(boxes)

    merged = detect_tiled(rgb, fake_detect, tile_height=1400, overlap=250)
    assert len(call_ranges) == 2
    assert len(merged) == 2
    assert all(isinstance(d, TileDetection) for d in merged)
    # First distinct line at y~1200..1250
    assert merged[0].box[1] == 1200 and merged[0].box[3] == 1250
    # Second line crossing y=1400 seam merged to full span [1378..1430]
    assert merged[1].box[1] == 1378 and merged[1].box[3] == 1430


def test_neighboring_balloons_stay_two_distinct_groups() -> None:
    """Neighboring enclosed speech bubbles must never be falsely merged even at similar Y."""
    from app.pipeline.association import group_detections
    from app.pipeline.slicer import TileDetection

    img = Image.new("RGB", (900, 600), (230, 232, 238))
    draw = ImageDraw.Draw(img)
    # Neighboring bubbles close horizontally with overlapping Y ranges
    draw.ellipse((60, 140, 420, 400), fill=(255, 255, 255), outline=(15, 15, 15), width=4)
    draw.ellipse((450, 170, 840, 430), fill=(255, 255, 255), outline=(15, 15, 15), width=4)
    font = _load_cjk_or_default_font(30)
    draw.text((150, 240), "HELLO 1", font=font, fill=(15, 15, 15))
    draw.text((550, 270), "HELLO 2", font=font, fill=(15, 15, 15))

    rgb = np.asarray(img)
    dets = [
        TileDetection(box=(145, 235, 310, 290), poly=None, score=0.9, tile_idx=0),
        TileDetection(box=(545, 265, 710, 320), poly=None, score=0.9, tile_idx=0),
    ]
    groups = group_detections(rgb, dets, "vertical-strip")
    assert len(groups) == 2
    assert groups[0].enclosed is True
    assert groups[1].enclosed is True
    assert groups[0].inner_box is not None
    assert groups[1].inner_box is not None
    assert groups[0].inner_box[2] < 430
    assert groups[1].inner_box[0] > 440


def test_unboxed_text_and_gradient_art_never_get_destructive_fill() -> None:
    """Unboxed text over smooth gradients or illustration art omits innerBox and fillHex."""
    from app.pipeline.association import group_detections
    from app.pipeline.cleaner import compute_bubble_cleaning
    from app.pipeline.slicer import TileDetection

    w, h = 800, 600
    yg = np.linspace(0.0, 1.0, h, dtype=np.float32)[:, None]
    xg = np.linspace(0.0, 1.0, w, dtype=np.float32)[None, :]
    arr = np.stack(
        [
            np.broadcast_to(np.clip(50 + 160 * yg, 0, 255).astype(np.uint8), (h, w)),
            np.broadcast_to(np.clip(60 + 90 * xg, 0, 255).astype(np.uint8), (h, w)),
            np.broadcast_to(np.clip(140 + 50 * (1 - yg), 0, 255).astype(np.uint8), (h, w)),
        ],
        axis=-1,
    )
    img = Image.fromarray(arr, mode="RGB")
    draw = ImageDraw.Draw(img)
    font = _load_cjk_or_default_font(36)
    draw.text((100, 120), "DAWN BREAKS", font=font, fill=(252, 252, 250))

    rgb = np.asarray(img)
    dets = [TileDetection(box=(95, 115, 360, 170), poly=None, score=0.88, tile_idx=0)]
    groups = group_detections(rgb, dets, "ltr")
    assert len(groups) == 1
    grp = groups[0]
    assert grp.enclosed is False
    assert grp.inner_box is None
    assert grp.fill_hex is None

    clean = compute_bubble_cleaning(grp, cleaning="solid")
    assert clean.inner_box is None
    assert clean.fill_hex is None


def test_textness_filter_suppresses_illustration_shapes_and_preserves_text() -> None:
    """Geometric/textness filter rejects moon/mountain artwork shapes while keeping text."""
    from app.pipeline.detector import filter_text_candidates
    from app.pipeline.slicer import TileDetection

    w, h = 900, 900
    yg = np.linspace(0.0, 1.0, h, dtype=np.float32)[:, None]
    arr = np.stack(
        [
            np.broadcast_to(np.clip(40 + 160 * yg, 0, 255).astype(np.uint8), (h, w)),
            np.broadcast_to(np.clip(55 + 80 * yg, 0, 255).astype(np.uint8), (h, w)),
            np.broadcast_to(np.clip(125 + 45 * (1 - yg), 0, 255).astype(np.uint8), (h, w)),
        ],
        axis=-1,
    )
    img = Image.fromarray(arr, mode="RGB")
    draw = ImageDraw.Draw(img)
    # Moon & mountain shapes (non-text illustration contours)
    draw.ellipse((580, 100, 760, 280), fill=(250, 232, 175), outline=(255, 245, 205), width=3)
    draw.polygon([(40, 900), (260, 480), (480, 900)], fill=(35, 40, 70))
    # Actual text over gradient
    font = _load_cjk_or_default_font(38)
    draw.text((90, 120), "RUMBLE BOOM!", font=font, fill=(255, 240, 120))

    rgb = np.asarray(img)
    candidates = [
        TileDetection(box=(85, 115, 380, 175), poly=None, score=0.75, tile_idx=0),
        TileDetection(box=(575, 95, 765, 285), poly=None, score=0.80, tile_idx=0),
        TileDetection(box=(45, 470, 470, 895), poly=None, score=0.82, tile_idx=0),
    ]
    kept = filter_text_candidates(rgb, candidates)
    assert len(kept) == 1
    assert kept[0].box == (85, 115, 380, 175)


def test_distinguishes_panels_from_bubbles_and_excludes_borders_and_tails() -> None:
    """Large blank panels are not misclassified as bubbles; innerBox excludes borders/tails."""
    from app.pipeline.association import group_detections
    from app.pipeline.segmenter import detect_panels
    from app.pipeline.slicer import TileDetection

    w, h = 1000, 1200
    img = Image.new("RGB", (w, h), (242, 242, 242))
    draw = ImageDraw.Draw(img)

    # Panel 1 (top): white rectangular panel with unboxed floating text inside
    draw.rectangle((40, 40, 960, 560), fill=(255, 255, 255), outline=(15, 15, 15), width=5)
    font = _load_cjk_or_default_font(34)
    draw.text((380, 260), "UNBOXED LINE", font=font, fill=(15, 15, 15))

    # Panel 2 (bottom): panel containing an enclosed speech bubble with a long downward tail
    draw.rectangle((40, 610, 960, 1160), fill=(235, 237, 242), outline=(15, 15, 15), width=5)
    bubble_box = (260, 680, 740, 960)
    tail_pts = [(460, 945), (500, 1110), (545, 945)]
    draw.polygon(tail_pts, fill=(255, 255, 255), outline=(15, 15, 15), width=5)
    draw.ellipse(bubble_box, fill=(255, 255, 255), outline=(15, 15, 15), width=5)
    draw.ellipse((267, 687, 733, 953), fill=(255, 255, 255))
    draw.text((385, 795), "SPEECH TEXT", font=font, fill=(15, 15, 15))

    rgb = np.asarray(img)
    panels = detect_panels(rgb)
    assert len(panels) == 2

    dets = [
        TileDetection(box=(375, 255, 645, 310), poly=None, score=0.91, tile_idx=0),
        TileDetection(box=(380, 790, 635, 845), poly=None, score=0.93, tile_idx=0),
    ]
    groups = group_detections(rgb, dets, "ltr", panels=panels)
    assert len(groups) == 2

    # Panel 1 unboxed line must NOT treat the whole white rectangular panel as a speech bubble
    unboxed_grp = groups[0]
    assert unboxed_grp.enclosed is False
    assert unboxed_grp.inner_box is None
    assert unboxed_grp.panel_id is not None

    # Panel 2 speech bubble must be enclosed with inner_box clear of border and tail
    speech_grp = groups[1]
    assert speech_grp.enclosed is True
    assert speech_grp.inner_box is not None
    assert speech_grp.panel_id is not None
    assert speech_grp.panel_id != unboxed_grp.panel_id
    ix1, iy1, ix2, iy2 = speech_grp.inner_box
    assert ix1 >= bubble_box[0] + 6
    assert iy1 >= bubble_box[1] + 6
    assert ix2 <= bubble_box[2] - 6
    assert iy2 <= bubble_box[3] - 6  # strictly excludes the tail protruding down to y=1110


def test_edge_cropped_multiline_speech_bubble_detected_and_grouped() -> None:
    """An outlined speech bubble clipped at the top edge still detects and groups its lines."""
    from app.pipeline.association import group_detections
    from app.pipeline.slicer import TileDetection

    img = Image.new("RGB", (800, 1200), (255, 255, 255))
    draw = ImageDraw.Draw(img)
    # Dark panel art starting below the speech bubble area
    draw.rectangle((0, 380, 800, 1200), fill=(195, 180, 210), outline=(15, 15, 15), width=4)
    # Speech bubble clipped at y=0 (top edge of strip)
    draw.ellipse((140, -45, 500, 220), fill=(255, 255, 255), outline=(18, 18, 18), width=4)
    font = _load_cjk_or_default_font(30)
    draw.text((220, 60), "TOP LINE", font=font, fill=(18, 18, 18))
    draw.text((235, 115), "SECOND LINE", font=font, fill=(18, 18, 18))

    rgb = np.asarray(img)
    dets = [
        TileDetection(box=(215, 55, 415, 102), poly=None, score=0.95, tile_idx=0),
        TileDetection(box=(230, 110, 445, 158), poly=None, score=0.94, tile_idx=0),
    ]
    groups = group_detections(rgb, dets, "vertical-strip")
    assert len(groups) == 1
    grp = groups[0]
    assert grp.enclosed is True
    assert grp.inner_box is not None
    assert grp.fill_hex == "#FFFFFF"
    assert len(grp.detections) == 2


def test_joined_double_speech_bubbles_split_into_two_distinct_grouped_bubbles() -> None:
    """Two connected figure-8 speech bubbles (one edge-clipped) separate into 2 speech groups."""
    from app.pipeline.association import group_detections
    from app.pipeline.slicer import TileDetection

    img = Image.new("RGB", (800, 1200), (255, 255, 255))
    draw = ImageDraw.Draw(img)
    # Lower illustrated panel
    draw.rectangle((0, 460, 800, 1200), fill=(185, 170, 200), outline=(20, 20, 20), width=4)

    # Draw figure-8 overlapping double bubble (top touches y=0, open neck to bottom bubble)
    tail_pts = [(460, 460), (495, 600), (525, 460)]
    draw.polygon(tail_pts, fill=(255, 255, 255), outline=(20, 20, 20), width=4)
    draw.ellipse((110, -40, 450, 240), fill=(255, 255, 255), outline=(20, 20, 20), width=4)
    draw.ellipse((265, 175, 655, 475), fill=(255, 255, 255), outline=(20, 20, 20), width=4)
    # Erase interior outlines so both bubbles share an open white neck (double balloon)
    draw.ellipse((116, -34, 444, 234), fill=(255, 255, 255))
    draw.ellipse((271, 181, 649, 469), fill=(255, 255, 255))

    font = _load_cjk_or_default_font(28)
    draw.text((195, 65), "FIRST TOP", font=font, fill=(18, 18, 18))
    draw.text((205, 120), "FIRST BOT", font=font, fill=(18, 18, 18))
    draw.text((370, 290), "SECOND TOP", font=font, fill=(18, 18, 18))
    draw.text((350, 345), "SECOND BOT", font=font, fill=(18, 18, 18))

    rgb = np.asarray(img)
    dets = [
        TileDetection(box=(190, 60, 365, 102), poly=None, score=0.95, tile_idx=0),
        TileDetection(box=(200, 115, 370, 158), poly=None, score=0.94, tile_idx=0),
        TileDetection(box=(365, 285, 565, 327), poly=None, score=0.95, tile_idx=0),
        TileDetection(box=(345, 340, 570, 383), poly=None, score=0.95, tile_idx=0),
    ]
    groups = group_detections(rgb, dets, "vertical-strip")
    assert len(groups) == 2
    assert all(g.enclosed for g in groups)
    assert all(g.inner_box is not None for g in groups)
    assert all(g.fill_hex == "#FFFFFF" for g in groups)
    assert len(groups[0].detections) == 2
    assert len(groups[1].detections) == 2
    # Top bubble comes first and its inner_box stays above the bottom bubble's text
    assert groups[0].text_box[1] < groups[1].text_box[1]
    assert groups[0].inner_box is not None and groups[1].inner_box is not None
    assert groups[0].inner_box[3] < groups[1].text_box[1]
    assert groups[1].inner_box[1] > groups[0].text_box[3]


def test_borderless_multiline_text_groups_only_without_divider() -> None:
    """Stacked unboxed lines merge on uniform background, but never across a dark divider line."""
    from app.pipeline.association import group_detections
    from app.pipeline.slicer import TileDetection

    img = Image.new("RGB", (800, 700), (255, 255, 255))
    draw = ImageDraw.Draw(img)
    font = _load_cjk_or_default_font(28)
    # Pair 1: uniform background, close vertical gap -> should group into 1 unboxed caption
    draw.text((120, 80), "BORDERLESS ONE", font=font, fill=(20, 20, 20))
    draw.text((130, 132), "BORDERLESS TWO", font=font, fill=(20, 20, 20))

    # Pair 2: separated by a dark horizontal panel divider -> must stay 2 distinct groups
    draw.text((120, 400), "ABOVE DIVIDER", font=font, fill=(20, 20, 20))
    draw.line((40, 456, 760, 456), fill=(15, 15, 15), width=5)
    draw.text((120, 472), "BELOW DIVIDER", font=font, fill=(20, 20, 20))

    rgb = np.asarray(img)
    dets = [
        TileDetection(box=(115, 76, 390, 118), poly=None, score=0.92, tile_idx=0),
        TileDetection(box=(125, 128, 400, 170), poly=None, score=0.91, tile_idx=0),
        TileDetection(box=(115, 396, 370, 438), poly=None, score=0.92, tile_idx=0),
        TileDetection(box=(115, 468, 370, 510), poly=None, score=0.92, tile_idx=0),
    ]
    groups = group_detections(rgb, dets, "vertical-strip")
    assert len(groups) == 3
    assert len(groups[0].detections) == 2
    assert groups[0].enclosed is False
    assert groups[0].inner_box is None
    assert len(groups[1].detections) == 1
    assert len(groups[2].detections) == 1


def _box_coverage_ratio(
    inner: tuple[int, int, int, int],
    target: tuple[int, int, int, int],
) -> float:
    ix1, iy1 = max(inner[0], target[0]), max(inner[1], target[1])
    ix2, iy2 = min(inner[2], target[2]), min(inner[3], target[3])
    if ix2 <= ix1 or iy2 <= iy1:
        return 0.0
    inter = float((ix2 - ix1) * (iy2 - iy1))
    t_area = float(max(1, (target[2] - target[0]) * (target[3] - target[1])))
    return inter / t_area


def test_thin_jpeg_double_bubble_inner_box_covers_grouped_text_without_peeking() -> None:
    """Thin 2px JPEG figure-8 bubbles compute inner_box covering >=90% of grouped text."""
    import io

    from app.pipeline.association import group_detections
    from app.pipeline.slicer import TileDetection

    img = Image.new("RGB", (720, 1200), (255, 255, 255))
    draw = ImageDraw.Draw(img)
    draw.rectangle((0, 440, 720, 1200), fill=(180, 165, 195), outline=(25, 25, 25), width=2)
    tail_pts = [(420, 420), (450, 560), (475, 420)]
    draw.polygon(tail_pts, fill=(255, 255, 255), outline=(40, 40, 40), width=2)
    draw.ellipse((90, -40, 410, 220), fill=(255, 255, 255), outline=(40, 40, 40), width=2)
    draw.ellipse((230, 160, 600, 440), fill=(255, 255, 255), outline=(40, 40, 40), width=2)
    draw.ellipse((93, -37, 407, 217), fill=(255, 255, 255))
    draw.ellipse((233, 163, 597, 437), fill=(255, 255, 255))

    font = _load_cjk_or_default_font(30)
    draw.text((155, 45), "WIDE LINE ONE", font=font, fill=(20, 20, 20))
    draw.text((150, 100), "WIDE LINE TWO", font=font, fill=(20, 20, 20))
    draw.text((310, 260), "LOWER ONE", font=font, fill=(20, 20, 20))
    draw.text((305, 315), "LOWER LINE TWO", font=font, fill=(20, 20, 20))

    buf = io.BytesIO()
    img.save(buf, format="JPEG", quality=75)
    buf.seek(0)
    rgb = np.asarray(Image.open(buf).convert("RGB"))

    dets = [
        TileDetection(box=(150, 42, 378, 86), poly=None, score=0.95, tile_idx=0),
        TileDetection(box=(146, 97, 382, 145), poly=None, score=0.95, tile_idx=0),
        TileDetection(box=(305, 256, 495, 300), poly=None, score=0.95, tile_idx=0),
        TileDetection(box=(300, 312, 545, 358), poly=None, score=0.95, tile_idx=0),
    ]
    groups = group_detections(rgb, dets, "vertical-strip")
    assert len(groups) == 2
    for grp in groups:
        assert grp.enclosed is True
        assert grp.inner_box is not None
        assert grp.fill_hex is not None
        assert len(grp.detections) == 2
        cov = _box_coverage_ratio(grp.inner_box, grp.text_box)
        assert cov >= 0.90, f"inner_box {grp.inner_box} only covers {cov:.2f} of {grp.text_box}"


def test_thin_1px_outline_bubble_over_white_background_does_not_leak() -> None:
    """A 1px anti-aliased JPEG speech bubble over white page background stays enclosed."""
    import io

    from app.pipeline.association import group_detections
    from app.pipeline.slicer import TileDetection

    img = Image.new("RGB", (720, 900), (255, 255, 255))
    draw = ImageDraw.Draw(img)
    draw.ellipse((150, 120, 560, 400), fill=(255, 255, 255), outline=(70, 70, 70), width=1)
    font = _load_cjk_or_default_font(28)
    draw.text((230, 210), "THIN BORDER", font=font, fill=(20, 20, 20))
    draw.text((220, 265), "STILL ENCLOSED", font=font, fill=(20, 20, 20))

    buf = io.BytesIO()
    img.save(buf, format="JPEG", quality=80)
    buf.seek(0)
    rgb = np.asarray(Image.open(buf).convert("RGB"))

    dets = [
        TileDetection(box=(225, 206, 465, 250), poly=None, score=0.94, tile_idx=0),
        TileDetection(box=(215, 262, 485, 306), poly=None, score=0.94, tile_idx=0),
    ]
    groups = group_detections(rgb, dets, "vertical-strip")
    assert len(groups) == 1
    grp = groups[0]
    assert grp.enclosed is True
    assert grp.inner_box is not None
    assert _box_coverage_ratio(grp.inner_box, grp.text_box) >= 0.90


def test_spiky_radial_burst_bubble_detected_and_grouped() -> None:
    """Spiky radial-line shout/thought bubbles (even top-clipped) enclose and group all lines."""
    import io
    import math

    from app.pipeline.association import group_detections
    from app.pipeline.slicer import TileDetection

    img = Image.new("RGB", (760, 1100), (255, 255, 255))
    draw = ImageDraw.Draw(img)
    # Pale pink illustrated panel band at top + horizontal panel divider
    draw.rectangle((0, 0, 760, 260), fill=(252, 224, 234))
    draw.line((0, 260, 760, 260), fill=(35, 35, 35), width=3)

    def _draw_spiky_bubble(
        cx: int, cy: int, rx: int, ry: int, spike_len: int, n_spikes: int
    ) -> None:
        # Draw white oval interior first so spikes radiate from its perimeter
        draw.ellipse((cx - rx, cy - ry, cx + rx, cy + ry), fill=(255, 255, 255))
        for i in range(n_spikes):
            angle = (2.0 * math.pi * i) / float(n_spikes)
            cos_a = math.cos(angle)
            sin_a = math.sin(angle)
            x0 = cx + int(round((rx - 2) * cos_a))
            y0 = cy + int(round((ry - 2) * sin_a))
            x1 = cx + int(round((rx + spike_len) * cos_a))
            y1 = cy + int(round((ry + spike_len) * sin_a))
            draw.line((x0, y0, x1, y1), fill=(95, 98, 122), width=2)
        draw.ellipse((cx - rx + 2, cy - ry + 2, cx + rx - 2, cy + ry - 2), fill=(255, 255, 255))

    # Bubble 1: full spiky radial burst crossing panel line into white margin
    _draw_spiky_bubble(390, 250, 155, 115, spike_len=34, n_spikes=110)
    # Bubble 2: top-edge-clipped spiky burst at y=0 (like top of a cropped webtoon strip)
    # Drawn at bottom-edge clipped instead on this canvas so it doesn't collide with Bubble 1:
    _draw_spiky_bubble(360, 1020, 185, 145, spike_len=34, n_spikes=120)

    font = _load_cjk_or_default_font(28)
    draw.text((315, 200), "NO WAY.", font=font, fill=(22, 22, 22))
    draw.text((325, 258), "TODAY?", font=font, fill=(22, 22, 22))

    draw.text((240, 935), "EARLIER NUN", font=font, fill=(22, 22, 22))
    draw.text((225, 992), "SAID SHE WOULD", font=font, fill=(22, 22, 22))
    draw.text((245, 1048), "USE THIS...", font=font, fill=(22, 22, 22))

    buf = io.BytesIO()
    img.save(buf, format="JPEG", quality=80)
    buf.seek(0)
    rgb = np.asarray(Image.open(buf).convert("RGB"))

    dets = [
        TileDetection(box=(310, 196, 465, 240), poly=None, score=0.94, tile_idx=0),
        TileDetection(box=(320, 254, 455, 298), poly=None, score=0.94, tile_idx=0),
        TileDetection(box=(235, 930, 480, 975), poly=None, score=0.94, tile_idx=0),
        TileDetection(box=(220, 988, 515, 1032), poly=None, score=0.94, tile_idx=0),
        TileDetection(box=(240, 1044, 465, 1088), poly=None, score=0.94, tile_idx=0),
    ]
    groups = group_detections(rgb, dets, "vertical-strip")
    assert len(groups) == 2
    assert len(groups[0].detections) == 2
    assert len(groups[1].detections) == 3
    for grp in groups:
        assert grp.enclosed is True
        assert grp.inner_box is not None
        assert grp.fill_hex is not None
        assert _box_coverage_ratio(grp.inner_box, grp.text_box) >= 0.90


def test_colored_outline_cloud_bubble_over_tinted_background_detected() -> None:
    """Soft pink/red-outlined cloud bubbles over tinted backgrounds still enclose cleanly."""
    import io

    from app.pipeline.association import group_detections
    from app.pipeline.slicer import TileDetection

    w, h = 760, 700
    arr = np.zeros((h, w, 3), dtype=np.uint8)
    arr[:, :, 0] = 252
    arr[:, :, 1] = 224
    arr[:, :, 2] = 235
    img = Image.fromarray(arr, mode="RGB")
    draw = ImageDraw.Draw(img)

    # Soft light-pink outlined cloud bubble (grayscale luma ~195 >= 185!) with downward tail
    outline_rgb = (236, 174, 190)
    draw.polygon(
        [(410, 395), (370, 515), (455, 395)],
        fill=(255, 255, 255),
        outline=outline_rgb,
        width=2,
    )
    draw.ellipse((280, 235, 540, 415), fill=(255, 255, 255), outline=outline_rgb, width=2)
    draw.ellipse((284, 239, 536, 411), fill=(255, 255, 255))

    font = _load_cjk_or_default_font(30)
    draw.text((370, 305), "BUT...", font=font, fill=(35, 25, 30))

    buf = io.BytesIO()
    img.save(buf, format="JPEG", quality=78)
    buf.seek(0)
    rgb = np.asarray(Image.open(buf).convert("RGB"))

    dets = [TileDetection(box=(365, 300, 470, 348), poly=None, score=0.94, tile_idx=0)]
    groups = group_detections(rgb, dets, "vertical-strip")
    assert len(groups) == 1
    grp = groups[0]
    assert grp.enclosed is True
    assert grp.inner_box is not None
    assert grp.fill_hex is not None
    assert _box_coverage_ratio(grp.inner_box, grp.text_box) >= 0.90
    assert grp.inner_box[3] <= 415  # excludes tail protruding down to y=515


def test_spiky_bubble_on_uniform_light_background_does_not_crash_distance_transform() -> None:
    """Pass-1 leaking across a uniform light ROI never crashes distanceTransform."""
    import math

    from app.pipeline.segmenter import estimate_bubble_interior

    img = Image.new("RGB", (720, 1600), (245, 240, 238))
    draw = ImageDraw.Draw(img)
    cx, cy, rx, ry = 360, 780, 115, 72
    for i in range(64):
        ang = (2.0 * math.pi * i) / 64.0
        x0 = cx + int(round((rx - 3) * math.cos(ang)))
        y0 = cy + int(round((ry - 3) * math.sin(ang)))
        x1 = cx + int(round((rx + 26) * math.cos(ang)))
        y1 = cy + int(round((ry + 26) * math.sin(ang)))
        draw.line((x0, y0, x1, y1), fill=(35, 40, 62), width=2)
    draw.ellipse((cx - rx, cy - ry, cx + rx, cy + ry), fill=(255, 255, 255))
    font = _load_cjk_or_default_font(24)
    draw.text((312, 764), "WAIT...", font=font, fill=(18, 18, 18))

    rgb = np.asarray(img)
    est = estimate_bubble_interior(rgb, (308, 760, 412, 800))
    assert est.enclosed is True
    assert est.inner_box is not None
    assert est.fill_hex is not None
    assert _box_coverage_ratio(est.inner_box, (308, 760, 412, 800)) >= 0.85


def test_wide_spaced_spiky_bubble_crossing_border_groups_both_lines() -> None:
    """Large spiky burst crossing a panel border merges all lines into one speech bubble."""
    import math

    from app.pipeline.association import group_detections
    from app.pipeline.slicer import TileDetection

    img = Image.new("RGB", (720, 1200), (255, 255, 255))
    draw = ImageDraw.Draw(img)
    draw.rectangle((40, 0, 600, 320), fill=(235, 180, 185))
    draw.rectangle((40, 314, 600, 322), fill=(10, 10, 10))

    cx, cy, rx, ry = 310, 410, 195, 155
    for i in range(80):
        ang = (2.0 * math.pi * i) / 80.0
        x0 = cx + int(round((rx - 3) * math.cos(ang)))
        y0 = cy + int(round((ry - 3) * math.sin(ang)))
        x1 = cx + int(round((rx + 32) * math.cos(ang)))
        y1 = cy + int(round((ry + 32) * math.sin(ang)))
        draw.line((x0, y0, x1, y1), fill=(25, 30, 50), width=2)
    draw.ellipse((cx - rx, cy - ry, cx + rx, cy + ry), fill=(255, 255, 255))

    font = _load_cjk_or_default_font(28)
    draw.text((255, 345), "SUDDEN...", font=font, fill=(15, 15, 15))
    draw.text((215, 395), "DOING IT LIKE THIS", font=font, fill=(15, 15, 15))

    rgb = np.asarray(img)
    dets = [
        TileDetection(box=(250, 340, 385, 382), poly=None, score=0.95, tile_idx=0),
        TileDetection(box=(210, 390, 445, 434), poly=None, score=0.95, tile_idx=0),
    ]
    groups = group_detections(rgb, dets, "vertical-strip")
    assert len(groups) == 1
    grp = groups[0]
    assert grp.enclosed is True
    assert len(grp.detections) == 2
    assert grp.inner_box is not None
    assert grp.fill_hex is not None


def test_seam_split_spiky_bubble_produces_wide_comfortable_inner_box() -> None:
    """Top-clipped U-shaped and bottom-clipped spiky bubbles stay enclosed with wide inner_box."""
    import math

    from app.pipeline.association import group_detections
    from app.pipeline.slicer import TileDetection

    img = Image.new("RGB", (720, 1000), (255, 255, 255))
    draw = ImageDraw.Draw(img)
    cx, cy, rx, ry = 360, 0, 185, 160
    for i in range(80):
        ang = (2.0 * math.pi * i) / 80.0
        x0 = cx + int(round((rx - 3) * math.cos(ang)))
        y0 = cy + int(round((ry - 3) * math.sin(ang)))
        x1 = cx + int(round((rx + 32) * math.cos(ang)))
        y1 = cy + int(round((ry + 32) * math.sin(ang)))
        draw.line((x0, y0, x1, y1), fill=(25, 30, 50), width=2)
    draw.ellipse((cx - rx, cy - ry, cx + rx, cy + ry), fill=(255, 255, 255))

    font = _load_cjk_or_default_font(24)
    # Text near the curved lower dome of the U-shaped half-bubble
    draw.text((295, 78), "HOW COULD", font=font, fill=(15, 15, 15))
    draw.text((305, 112), "HE REFUSE?", font=font, fill=(15, 15, 15))
    tb1 = draw.textbbox((295, 78), "HOW COULD", font=font)
    tb2 = draw.textbbox((305, 112), "HE REFUSE?", font=font)

    rgb = np.asarray(img)
    dets = [
        TileDetection(
            box=(tb1[0] - 2, tb1[1] - 2, tb1[2] + 2, tb1[3] + 2),
            poly=None,
            score=0.95,
            tile_idx=0,
        ),
        TileDetection(
            box=(tb2[0] - 2, tb2[1] - 2, tb2[2] + 2, tb2[3] + 2),
            poly=None,
            score=0.95,
            tile_idx=0,
        ),
    ]
    groups = group_detections(rgb, dets, "vertical-strip")
    assert len(groups) == 1
    grp = groups[0]
    assert grp.enclosed is True
    assert grp.inner_box is not None
    assert grp.contour_box is not None
    inner_w = grp.inner_box[2] - grp.inner_box[0]
    contour_w = grp.contour_box[2] - grp.contour_box[0]
    assert inner_w >= int(contour_w * 0.55), (
        f"inner_box too narrow: {inner_w} vs contour {contour_w}"
    )


def test_decorated_gap_bubble_with_hearts_encloses_and_groups_all_lines() -> None:
    """Speech bubble with ~24px decorative outline gaps encloses as one white speech bubble."""
    from app.pipeline.association import group_detections
    from app.pipeline.slicer import TileDetection

    img = Image.new("RGB", (760, 1000), (255, 255, 255))
    draw = ImageDraw.Draw(img)
    # Oval speech bubble with 24px white gaps carved into the top-right and lower-right outline
    draw.ellipse((110, 180, 610, 520), fill=(255, 255, 255), outline=(20, 20, 20), width=3)
    draw.rectangle((450, 185, 474, 235), fill=(255, 255, 255))
    draw.rectangle((530, 420, 554, 460), fill=(255, 255, 255))

    font = _load_cjk_or_default_font(26)
    draw.text((210, 250), "HACE TANTO QUE", font=font, fill=(18, 18, 18))
    draw.text((190, 292), "NO APARECIA UN", font=font, fill=(18, 18, 18))
    draw.text((185, 334), "BUEN RIVAL PARA", font=font, fill=(18, 18, 18))
    draw.text((235, 376), "ENTRENAR", font=font, fill=(18, 18, 18))

    rgb = np.asarray(img)
    # 1-line top box + 3-line merged bottom box (reproducing DBNet split)
    dets = [
        TileDetection(box=(205, 246, 480, 282), poly=None, score=0.95, tile_idx=0),
        TileDetection(box=(180, 288, 495, 412), poly=None, score=0.95, tile_idx=0),
    ]
    groups = group_detections(rgb, dets, "vertical-strip")
    assert len(groups) == 1
    grp = groups[0]
    assert grp.enclosed is True
    assert grp.fill_hex == "#FFFFFF"
    assert grp.inner_box is not None
    assert len(grp.detections) == 2


def test_open_bottom_curved_speech_bubble_encloses_without_dark_caption_box() -> None:
    """Speech bubble open at the bottom into pure white merges lines and gets clean white fill."""
    from app.pipeline.association import group_detections
    from app.pipeline.slicer import TileDetection

    img = Image.new("RGB", (760, 1000), (255, 255, 255))
    draw = ImageDraw.Draw(img)
    # Curved bubble arc enclosing top, left, right, with completely open white bottom
    draw.ellipse((140, 180, 620, 560), fill=(255, 255, 255), outline=(18, 18, 18), width=4)
    draw.rectangle((120, 380, 640, 580), fill=(255, 255, 255))

    font = _load_cjk_or_default_font(26)
    draw.text((260, 250), "Y QUIERES", font=font, fill=(18, 18, 18))
    draw.text((235, 295), "QUE ME CONFORME", font=font, fill=(18, 18, 18))
    draw.text((270, 345), "CON TAN", font=font, fill=(18, 18, 18))
    draw.text((315, 395), "POCO?", font=font, fill=(18, 18, 18))

    rgb = np.asarray(img)
    # 1-line top box + 2-line middle box + 1-line bottom box (reproducing Screenshot #2)
    dets = [
        TileDetection(box=(255, 246, 445, 282), poly=None, score=0.95, tile_idx=0),
        TileDetection(box=(230, 290, 520, 382), poly=None, score=0.95, tile_idx=0),
        TileDetection(box=(310, 390, 425, 428), poly=None, score=0.95, tile_idx=0),
    ]
    groups = group_detections(rgb, dets, "vertical-strip")
    assert len(groups) == 1
    grp = groups[0]
    assert grp.enclosed is True
    assert grp.fill_hex == "#FFFFFF"
    assert grp.inner_box is not None
    assert len(grp.detections) == 3


def test_peach_skin_text_never_gets_pass3b_fill_and_close_bubbles_never_overlap() -> None:
    """Peach skin never gets white-bubble fill, and close bubbles never overlap neighbor text."""
    from app.pipeline.association import group_detections
    from app.pipeline.slicer import TileDetection

    # Case 1: Text over pale peach skin surrounded by dark hair/shadows -> MUST stay unenclosed
    img_skin = Image.new("RGB", (760, 900), (255, 232, 218))
    d_skin = ImageDraw.Draw(img_skin)
    d_skin.rectangle((0, 0, 760, 140), fill=(95, 55, 50))
    d_skin.rectangle((0, 0, 130, 900), fill=(95, 55, 50))
    d_skin.rectangle((560, 0, 760, 900), fill=(95, 55, 50))
    font = _load_cjk_or_default_font(26)
    d_skin.text((270, 260), "- SONG", font=font, fill=(20, 20, 20))
    skin_groups = group_detections(
        np.asarray(img_skin),
        [TileDetection(box=(265, 255, 400, 295), poly=None, score=0.92, tile_idx=0)],
        "vertical-strip",
    )
    assert len(skin_groups) == 1
    assert skin_groups[0].enclosed is False
    assert skin_groups[0].fill_hex is None

    # Case 2: Two close open-bottom white bubbles -> neither inner_box may overlap the other's text
    img_close = Image.new("RGB", (760, 900), (255, 255, 255))
    d_close = ImageDraw.Draw(img_close)
    d_close.ellipse((40, 220, 290, 520), fill=(255, 255, 255), outline=(18, 18, 18), width=3)
    d_close.rectangle((30, 380, 300, 540), fill=(255, 255, 255))
    d_close.ellipse((305, 220, 680, 520), fill=(255, 255, 255), outline=(18, 18, 18), width=3)
    d_close.rectangle((295, 380, 690, 540), fill=(255, 255, 255))
    d_close.text((100, 310), "I CAN'T", font=font, fill=(18, 18, 18))
    d_close.text((380, 310), "JUST BECAUSE HE", font=font, fill=(18, 18, 18))
    close_dets = [
        TileDetection(box=(95, 305, 220, 345), poly=None, score=0.95, tile_idx=0),
        TileDetection(box=(375, 305, 620, 345), poly=None, score=0.95, tile_idx=0),
    ]
    close_groups = group_detections(np.asarray(img_close), close_dets, "vertical-strip")
    assert len(close_groups) == 2
    g0, g1 = sorted(close_groups, key=lambda g: g.text_box[0])
    if g0.inner_box is not None:
        assert g0.inner_box[2] <= g1.text_box[0]
    if g1.inner_box is not None:
        assert g1.inner_box[0] >= g0.text_box[2]


def test_white_text_on_solid_black_background_groups_into_single_multiline_block() -> None:
    """Stacked white text lines on a solid black background group into one coherent block."""
    from app.pipeline.association import group_detections
    from app.pipeline.slicer import TileDetection

    img = Image.new("RGB", (760, 600), (0, 0, 0))
    draw = ImageDraw.Draw(img)
    font = _load_cjk_or_default_font(28)
    draw.text((220, 180), "NO HABIA NADA", font=font, fill=(245, 245, 245))
    draw.text((210, 232), "COMO ESTUDIAR", font=font, fill=(245, 245, 245))
    draw.text((185, 284), "PARA DISTRAERME.", font=font, fill=(245, 245, 245))

    dets = [
        TileDetection(box=(215, 176, 470, 218), poly=None, score=0.95, tile_idx=0),
        TileDetection(box=(205, 228, 480, 270), poly=None, score=0.95, tile_idx=0),
        TileDetection(box=(180, 280, 520, 322), poly=None, score=0.95, tile_idx=0),
    ]
    groups = group_detections(np.asarray(img), dets, "vertical-strip")
    assert len(groups) == 1
    assert len(groups[0].detections) == 3


def test_detect_text_regions_skips_blank_gutter_tiles() -> None:
    """detect_text_regions skips pure solid-color gutter tiles without calling detect_fn."""
    from app.pipeline.detector import detect_text_regions

    # 3600px tall strip: tile 0 has dark strokes, lower tiles are pure white gutter
    rgb = np.full((3600, 800, 3), 255, dtype=np.uint8)
    rgb[180:240, 200:520] = 20

    called_tiles = 0

    def fake_detect(
        tile: np.ndarray,
    ) -> tuple[list[tuple[int, int, int, int]], list[np.ndarray], list[float]]:
        nonlocal called_tiles
        called_tiles += 1
        return [], [], []

    detect_text_regions(rgb, fake_detect, apply_textness_filter=False)
    assert called_tiles == 1


def test_pink_striped_heart_art_with_small_text_never_gets_giant_pink_fill() -> None:
    """Pale pink artwork panel with small edge text must NOT get a giant pink fill box."""
    from app.pipeline.association import group_detections
    from app.pipeline.slicer import TileDetection

    # Tall 700x2600 strip with a framed 460x240 pale-pink SFX area and tiny "2K" at bottom edge
    img = Image.new("RGB", (700, 2600), (255, 255, 255))
    draw = ImageDraw.Draw(img)
    draw.rectangle((60, 440, 520, 680), fill=(255, 218, 229), outline=(180, 90, 115), width=4)
    font = _load_cjk_or_default_font(22)
    draw.text((220, 642), "2K", font=font, fill=(18, 18, 18))

    groups = group_detections(
        np.asarray(img),
        [TileDetection(box=(215, 638, 255, 670), poly=None, score=0.90, tile_idx=0)],
        "vertical-strip",
    )
    assert len(groups) == 1
    assert groups[0].enclosed is False
    assert groups[0].fill_hex is None


def test_open_spiky_bubble_never_erases_spikes_or_leaks_into_panel_art() -> None:
    """Partially open spiky bubble over white gutter + dark panel keeps fill inside interior."""
    import math

    from app.pipeline.association import group_detections
    from app.pipeline.slicer import TileDetection

    img = Image.new("RGB", (760, 900), (255, 255, 255))
    draw = ImageDraw.Draw(img)
    # Dark panel art starting at y=410 across full width (like Screenshot #1 & #4)
    draw.rectangle((40, 410, 720, 880), fill=(72, 54, 48), outline=(15, 15, 15), width=4)
    # White spiky oval overlapping top of dark panel, with spikes open along bottom-left edge
    cx, cy, rx, ry = 380, 330, 210, 155
    draw.ellipse((cx - rx, cy - ry, cx + rx, cy + ry), fill=(255, 255, 255))
    for deg in range(0, 360, 6):
        # Leave a gap on the lower-left (115..165 deg) so Pass 1 & 2 cannot close it easily
        if 115 <= deg <= 165:
            continue
        ang = math.radians(deg)
        x1 = int(round(cx + (rx - 4) * math.cos(ang)))
        y1 = int(round(cy + (ry - 4) * math.sin(ang)))
        x2 = int(round(cx + (rx + 28) * math.cos(ang)))
        y2 = int(round(cy + (ry + 28) * math.sin(ang)))
        draw.line((x1, y1, x2, y2), fill=(65, 25, 25), width=2)

    font = _load_cjk_or_default_font(26)
    draw.text((255, 295), "IT FEELS LIKE IT'S", font=font, fill=(18, 18, 18))
    draw.text((290, 335), "ABOUT TO TEAR", font=font, fill=(18, 18, 18))

    rgb = np.asarray(img)
    dets = [
        TileDetection(box=(250, 290, 515, 326), poly=None, score=0.95, tile_idx=0),
        TileDetection(box=(285, 332, 485, 368), poly=None, score=0.95, tile_idx=0),
    ]
    groups = group_detections(rgb, dets, "vertical-strip")
    assert len(groups) == 1
    grp = groups[0]
    if grp.enclosed and grp.inner_box is not None:
        ix1, iy1, ix2, iy2 = grp.inner_box
        # Inner box must stay centered on text and NEVER swallow dark art or outer spikes
        inner_crop = rgb[iy1:iy2, ix1:ix2]
        dark_art_frac = float(np.mean(np.max(inner_crop, axis=-1) < 120))
        assert dark_art_frac < 0.12
        # Must stay well inside the oval horizontally and vertically (not shooting 100px into art)
        assert ix1 >= cx - rx + 10
        assert ix2 <= cx + rx - 10
        assert iy2 <= cy + ry - 10
        # Center of inner_box must stay close to center of the original text
        tb_cx = (grp.text_box[0] + grp.text_box[2]) / 2.0
        tb_cy = (grp.text_box[1] + grp.text_box[3]) / 2.0
        ib_cx = (ix1 + ix2) / 2.0
        ib_cy = (iy1 + iy2) / 2.0
        assert abs(ib_cx - tb_cx) <= 55.0
        assert abs(ib_cy - tb_cy) <= 55.0


def test_normalized_upright_coordinates_strict_bounds() -> None:
    """Normalized boxes satisfy 0<=x,y, width>0, height>0, x+width<=1, y+height<=1."""
    from app.pipeline.association import normalize_pixel_box
    from app.schemas import Box

    for img_w, img_h in [(301, 700), (900, 1200), (1, 1), (1000, 1400)]:
        cases = [
            (0, 0, img_w, img_h),
            (img_w - 1, img_h - 1, img_w, img_h),
            (0, 0, 1, 1),
            (max(0, img_w // 3), max(0, img_h // 7), img_w, img_h),
        ]
        for px_box in cases:
            norm = normalize_pixel_box(px_box, img_w, img_h)
            validated = Box.model_validate(norm)
            assert 0.0 <= validated.x <= 1.0
            assert 0.0 <= validated.y <= 1.0
            assert validated.width > 0.0
            assert validated.height > 0.0
            assert validated.x + validated.width <= 1.0
            assert validated.y + validated.height <= 1.0


@pytest.mark.skipif(
    not _weights_present() or not MANIFEST_PATH.is_file(),
    reason="Prepared ONNX weights or Phase 0 fixture manifest not present on disk.",
)
def test_real_detector_precision_and_seam_grouping_on_phase0_fixtures() -> None:
    """Real detector + textness filter keeps precision>=0.85 on ART_SCENE and full recall."""
    import json

    from app.pipeline.association import group_detections
    from app.pipeline.detector import RapidOcrDetector, detect_text_regions
    from app.pipeline.segmenter import detect_panels

    manifest = json.loads(MANIFEST_PATH.read_text(encoding="utf-8"))
    detector = RapidOcrDetector(WEIGHTS_DIR / "det" / "ch_PP-OCRv5_det_mobile.onnx", use_cuda=False)

    def _iou(a: tuple[int, int, int, int], b: tuple[int, int, int, int]) -> float:
        ix1, iy1 = max(a[0], b[0]), max(a[1], b[1])
        ix2, iy2 = min(a[2], b[2]), min(a[3], b[3])
        if ix2 <= ix1 or iy2 <= iy1:
            return 0.0
        inter = float((ix2 - ix1) * (iy2 - iy1))
        aa = float(max(1, (a[2] - a[0]) * (a[3] - a[1])))
        ab = float(max(1, (b[2] - b[0]) * (b[3] - b[1])))
        return inter / (aa + ab - inter)

    for sample in manifest["samples"]:
        sid = sample["sample_id"]
        if sid in {"SEAM_POSITIVE", "SEAM_NEGATIVE"}:
            continue
        asset = sample["images"][0]
        img_path = MANIFEST_PATH.parent / asset["path"]
        with Image.open(img_path) as im:
            rgb = np.asarray(im.convert("RGB"))
        dets = detect_text_regions(rgb, detector.detect)
        panels = detect_panels(rgb)
        groups = group_detections(rgb, dets, sample["reading_direction"], panels=panels)

        gt_regions = asset["regions"]
        assert len(groups) == len(gt_regions), f"Group count mismatch on {sid}: {len(groups)}"

        if sid == "ART_SCENE":
            assert all(
                not g.enclosed and g.inner_box is None and g.fill_hex is None for g in groups
            )
        if sid == "ART_BLANK":
            assert groups == []
        if sid == "KO_STRIP":
            assert all(g.enclosed and g.inner_box is not None for g in groups)

        # Verify IoU >= 0.5 one-to-one recall and precision >= 0.85
        pred_boxes = [g.text_box for g in groups]
        gt_boxes = [
            (
                int(round(r["text_box"]["x"] * asset["width"])),
                int(round(r["text_box"]["y"] * asset["height"])),
                int(round((r["text_box"]["x"] + r["text_box"]["width"]) * asset["width"])),
                int(round((r["text_box"]["y"] + r["text_box"]["height"]) * asset["height"])),
            )
            for r in gt_regions
        ]
        if gt_boxes:
            matched_gt: set[int] = set()
            for pb in pred_boxes:
                best_gi = max(range(len(gt_boxes)), key=lambda gi: _iou(pb, gt_boxes[gi]))
                if _iou(pb, gt_boxes[best_gi]) >= 0.5:
                    matched_gt.add(best_gi)
            recall = len(matched_gt) / len(gt_boxes)
            precision = len(matched_gt) / len(pred_boxes)
            assert recall >= 0.98, f"Recall regression on {sid}: {recall}"
            assert precision >= 0.85, f"Precision regression on {sid}: {precision}"
