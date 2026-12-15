"""Phase 0 behavior-first tests for placement, seam mapping, interior estimation, and rendering."""

from __future__ import annotations

import socket
import sys
import tempfile
from pathlib import Path
from typing import Any

import numpy as np
import pytest
from PIL import Image, ImageDraw

FEASIBILITY_DIR = Path(__file__).resolve().parent.parent
if str(FEASIBILITY_DIR) not in sys.path:
    sys.path.insert(0, str(FEASIBILITY_DIR))

from manifests import NormalizedBox, load_manifest  # noqa: E402
from prepare_weights import MissingWeightsError, verify_prepared_weights  # noqa: E402

FIXTURES_MANIFEST = FEASIBILITY_DIR / "fixtures" / "manifest.json"


def test_seam_coordinate_inversion_and_unequal_scale_mapping() -> None:
    """SEAM positive pair must map a split region across two unequal-width files via docs/OCR_PIPELINE.md."""
    import probe

    img_top = Image.new("RGB", (800, 600), (255, 255, 255))
    img_bot = Image.new("RGB", (960, 640), (255, 255, 255))

    strip, segments = probe.compose_seam_strip([img_top, img_bot], band_height=300)
    assert strip.width == 960
    assert len(segments) == 2

    # Region on the strip spanning across the scaled join boundary
    seg0, seg1 = segments[0], segments[1]
    y_top = int(seg0.strip_y_end - 50)
    y_bot = int(seg0.strip_y_end + 50)
    strip_box = (120, y_top, 720, y_bot)
    mapped = probe.invert_strip_box(strip_box, segments)
    assert len(mapped) == 2

    top_seg_id, top_box = mapped[0]
    bot_seg_id, bot_box = mapped[1]
    assert top_seg_id == 0
    assert bot_seg_id == 1

    # Verify exact inverse formula: sourceY = cropTop + (stripY - offset) / scale
    expected_top_y1 = seg0.crop_top + (y_top - seg0.offset_y) / seg0.scale
    assert abs(top_box.y * 600 - expected_top_y1) <= 1.5
    assert abs((top_box.y + top_box.height) * 600 - 600.0) <= 1.5

    expected_bot_y2 = seg1.crop_top + (y_bot - seg1.offset_y) / seg1.scale
    assert abs(bot_box.y * 640 - 0.0) <= 1.5
    assert abs((bot_box.y + bot_box.height) * 640 - expected_bot_y2) <= 1.5


def test_neighboring_balloons_stay_distinct_and_single_page_never_loads_neighbor(monkeypatch: pytest.MonkeyPatch) -> None:
    """SEAM negative and KO overlapping-Y neighbors must stay distinct; page-only mode never opens neighbor."""
    import probe

    manifest = load_manifest(FIXTURES_MANIFEST, require_all_fixture_ids=True, verify_files_exist=True)
    seam_neg = manifest.by_id()["SEAM_NEGATIVE"]
    seam_pos = manifest.by_id()["SEAM_POSITIVE"]

    # Page-only single image check on first image of seam_neg must not open second image path
    forbidden_path = seam_neg.images[1].path.resolve()
    orig_open = Image.open

    def guarded_open(fp: Any, *args: Any, **kwargs: Any) -> Image.Image:
        if isinstance(fp, (str, Path)) and Path(fp).resolve() == forbidden_path:
            raise AssertionError(f"Page-only mode unexpectedly accessed neighbor file: {fp}")
        return orig_open(fp, *args, **kwargs)

    monkeypatch.setattr(Image, "open", guarded_open)
    single_res = probe.process_sample_page_only(seam_neg.images[0], device="cpu", endpoint=None)
    assert len(single_res["groups"]) == 1
    monkeypatch.undo()

    # Full pair checks require real prepared weights
    if not (FEASIBILITY_DIR / "models.json").is_file():
        pytest.skip("Prepared weights not yet downloaded; run prepare_weights.py first")

    pos_res = probe.process_sample(seam_pos, "cpu", None)
    assert len(pos_res["logical_groups"]) == 1, f"Expected 1 merged logical group for SEAM_POSITIVE, got {pos_res['logical_groups']}"
    assert len(pos_res["logical_groups"][0]["image_fragments"]) == 2

    neg_res = probe.process_sample(seam_neg, "cpu", None)
    assert len(neg_res["logical_groups"]) == 2, f"Expected 2 distinct groups for SEAM_NEGATIVE, got {neg_res['logical_groups']}"

    ko_res = probe.process_sample(manifest.by_id()["KO_STRIP"], "cpu", None)
    assert len(ko_res["logical_groups"]) >= 4, f"Expected >=4 distinct KO groups (including tile-crossing line), got {len(ko_res['logical_groups'])}"


def test_contour_interior_estimation_vs_unboxed_art_and_blank_preservation() -> None:
    """Enclosed bubbles derive safe innerBox inside border; ART preserves gradients and blank stays identical."""
    import probe

    # Synthetic enclosed black-outlined bubble on gray panel
    img = Image.new("RGB", (500, 400), (210, 214, 220))
    draw = ImageDraw.Draw(img)
    draw.ellipse((80, 70, 420, 310), fill=(255, 255, 255), outline=(10, 10, 10), width=5)
    rgb = np.asarray(img)
    text_box = (160, 140, 340, 240)
    est = probe.estimate_bubble_interior(rgb, text_box)
    assert est["enclosed"] is True
    assert est["inner_box"] is not None
    ix1, iy1, ix2, iy2 = est["inner_box"]
    # Inner box must be strictly inside the outer border [80, 70, 420, 310]
    assert ix1 >= 88 and iy1 >= 78 and ix2 <= 412 and iy2 <= 302
    assert est["fill_hex"] == "#FFFFFF"

    # Unboxed text over gradient artwork must be treated as uncertain -> no enclosed interior fill!
    y_grad = np.linspace(40, 220, 400, dtype=np.uint8)[:, None]
    grad = np.repeat(y_grad, 500, axis=1)
    art_arr = np.stack([grad, grad // 2, 255 - grad], axis=-1)
    art_img = Image.fromarray(art_arr, mode="RGB")
    art_draw = ImageDraw.Draw(art_img)
    art_draw.text((160, 170), "RUMBLE!", fill=(255, 230, 80))
    art_est = probe.estimate_bubble_interior(np.asarray(art_img), (150, 160, 310, 210))
    assert art_est["enclosed"] is False
    assert art_est["inner_box"] is None

    # Verify blank fixture remains pixel-identical after process_sample
    if (FEASIBILITY_DIR / "models.json").is_file():
        manifest = load_manifest(FIXTURES_MANIFEST, require_all_fixture_ids=True, verify_files_exist=True)
        blank_sample = manifest.by_id()["ART_BLANK"]
        blank_res = probe.process_sample(blank_sample, "cpu", None)
        assert len(blank_res["logical_groups"]) == 0
        orig_arr = np.asarray(Image.open(blank_sample.images[0].path).convert("RGB"))
        rendered_arr = np.asarray(blank_res["rendered_images"][0])
        assert np.array_equal(orig_arr, rendered_arr), "Blank page pixels were modified!"

        # ART_SCENE must preserve gradient pixels outside/around unboxed SFX/narration (no opaque box fill)
        art_sample = manifest.by_id()["ART_SCENE"]
        art_res = probe.process_sample(art_sample, "cpu", None)
        orig_art = np.asarray(Image.open(art_sample.images[0].path).convert("RGB"))
        rend_art = np.asarray(art_res["rendered_images"][0])
        for reg in art_sample.images[0].regions:
            rx1, ry1, rx2, ry2 = reg.text_box.to_pixels(art_sample.images[0].width, art_sample.images[0].height)
            # Original text pixels inside text_box must NOT be wiped with an opaque rectangle
            diff_ratio = float(np.mean(np.any(orig_art[ry1:ry2, rx1:rx2] != rend_art[ry1:ry2, rx1:rx2], axis=-1)))
            assert diff_ratio < 0.05, f"Uncertain ART region {reg.region_id} appears overwritten (diff_ratio={diff_ratio:.2f})"


def test_english_typesetting_word_wrap_caption_fallback_and_missing_line_preservation() -> None:
    """Typesetting wraps at word boundaries, falls back to caption on narrow overflow, and preserves missing lines."""
    import probe

    # Normal bubble fit
    layout = probe.fit_english_layout(
        "Let us discuss today's strategy!",
        inner_box=(50, 50, 260, 240),
        text_box=(60, 60, 250, 230),
        image_size=(600, 800),
    )
    assert layout["mode"] == "bubble"
    assert len(layout["lines"]) >= 2
    assert all(" " not in line or len(line) <= 25 for line in layout["lines"])
    # Verify no arbitrary mid-word cuts when words fit
    rejoined = " ".join(layout["lines"])
    assert rejoined == "Let us discuss today's strategy!"

    # Narrow balloon overflow -> must use adjacent readable caption
    narrow_layout = probe.fit_english_layout(
        "We have no time, hurry up before the fortress gates close completely!",
        inner_box=(100, 100, 148, 220),
        text_box=(95, 95, 152, 225),
        image_size=(600, 800),
        min_font_size=12,
    )
    assert narrow_layout["mode"] == "caption"
    assert narrow_layout["caption_box"] is not None

    # Missing/failed translation -> original pixels inside bubble must be preserved unchanged
    canvas = Image.new("RGB", (400, 400), (255, 255, 255))
    cdraw = ImageDraw.Draw(canvas)
    cdraw.ellipse((60, 60, 340, 320), fill=(255, 255, 255), outline=(0, 0, 0), width=4)
    cdraw.text((150, 175), "ORIGINAL_SRC", fill=(10, 10, 10))
    orig_arr = np.asarray(canvas).copy()

    rendered = probe.render_preview_in_memory(
        canvas,
        placements=[
            {
                "group_id": "g1",
                "text_box": (140, 165, 270, 205),
                "inner_box": (95, 95, 305, 285),
                "enclosed": True,
                "fill_hex": "#FFFFFF",
                "ink_hex": "#111111",
            }
        ],
        translations={},  # Missing translation for g1!
    )
    assert np.array_equal(orig_arr, np.asarray(rendered)), "Missing translation overwrote source artwork!"


def test_no_temp_image_files_written_and_offline_missing_weights_fail(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Processing must keep rasters in memory and offline mode must fail clearly when weights are missing."""
    import probe

    # Offline missing weights check must fail without network call
    def fail_socket(*args: Any, **kwargs: Any) -> Any:
        raise AssertionError("Offline weights check attempted a network connection!")

    monkeypatch.setattr(socket, "create_connection", fail_socket)
    with pytest.raises(MissingWeightsError):
        verify_prepared_weights(tmp_path / "missing_weights", tmp_path / "missing_models.json")
    monkeypatch.undo()

    if not (FEASIBILITY_DIR / "models.json").is_file():
        pytest.skip("Prepared weights not yet downloaded")

    manifest = load_manifest(FIXTURES_MANIFEST, require_all_fixture_ids=True, verify_files_exist=True)
    # Monitor temp directory during sample processing for any temp image writes
    with tempfile.TemporaryDirectory() as isolated_tmp:
        monkeypatch.setenv("TMP", isolated_tmp)
        monkeypatch.setenv("TEMP", isolated_tmp)
        probe.process_sample(manifest.by_id()["ZHS_PAGE"], "cpu", None)
        created = list(Path(isolated_tmp).rglob("*"))
        assert created == [], f"Unexpected temporary files written during processing: {created}"
