from __future__ import annotations

import base64
import io
import tempfile
import threading
from pathlib import Path

import numpy as np
import pytest
from fastapi.testclient import TestClient
from PIL import Image

from app.main import create_app
from app.pipeline import InferenceCancelledError
from app.pipeline.association import GroupedRegion
from app.pipeline.cleaner import (
    generate_cropped_inpaint_patch,
)
from app.pipeline.detector import TileDetection
from app.schemas import MAX_PATCH_BYTES, MAX_PATCH_PIXELS, TemporaryPatch
from app.settings import WorkerSettings


def _make_textured_crop_scene() -> tuple[np.ndarray, GroupedRegion]:
    """Create a 200x200 patterned panel with dark text strokes inside (60, 70, 140, 120)."""
    yy, xx = np.mgrid[0:200, 0:200]
    base = np.zeros((200, 200, 3), dtype=np.uint8)
    base[:, :, 0] = (180 + (xx % 40)).astype(np.uint8)
    base[:, :, 1] = (190 + (yy % 35)).astype(np.uint8)
    base[:, :, 2] = (200 + ((xx + yy) % 25)).astype(np.uint8)

    # Distinct dark stroke letters inside text box (60..140, 70..120)
    base[82:88, 72:128] = (18, 18, 22)
    base[82:108, 96:102] = (18, 18, 22)

    det = TileDetection(box=(60, 70, 140, 120), poly=None, score=0.95, tile_idx=0)
    region = GroupedRegion(
        text_box=(60, 70, 140, 120),
        inner_box=None,
        contour_box=None,
        enclosed=False,
        fill_hex=None,
        ink_hex=None,
        vertical=False,
        panel_id=None,
        detections=[det],
    )
    return base, region


def test_cropped_inpaint_preserves_border_and_outside_mask_pixels() -> None:
    rgb, region = _make_textured_crop_scene()
    res = generate_cropped_inpaint_patch(
        rgb,
        region,
        bubble_id="b1",
        padding_px=8,
        protected_border_px=2,
        free_memory_mb_provider=lambda: 2048.0,
    )
    assert res is not None
    patch_model = TemporaryPatch.model_validate(
        {"id": res.id, "bounds": res.bounds, "webpBase64": res.webp_base64}
    )
    assert patch_model.bounds.x == pytest.approx((60 - 8) / 200.0)
    assert patch_model.bounds.y == pytest.approx((70 - 8) / 200.0)
    assert patch_model.bounds.width == pytest.approx((80 + 16) / 200.0)
    assert patch_model.bounds.height == pytest.approx((50 + 16) / 200.0)

    raw_bytes = base64.b64decode(res.webp_base64)
    assert len(raw_bytes) <= MAX_PATCH_BYTES
    decoded = np.asarray(Image.open(io.BytesIO(raw_bytes)).convert("RGB"))
    expected_src_crop = rgb[62:128, 52:148]
    assert decoded.shape == expected_src_crop.shape

    # Outer 2-pixel border MUST remain bit-exact to source
    assert np.array_equal(decoded[:2, :, :], expected_src_crop[:2, :, :])
    assert np.array_equal(decoded[-2:, :, :], expected_src_crop[-2:, :, :])
    assert np.array_equal(decoded[:, :2, :], expected_src_crop[:, :2, :])
    assert np.array_equal(decoded[:, -2:, :], expected_src_crop[:, -2:, :])

    # Pixels outside text mask MUST remain bit-exact to source
    outside_mask = res.mask == 0
    assert outside_mask.any()
    assert np.array_equal(decoded[outside_mask], expected_src_crop[outside_mask])

    # Dark stroke interior inside mask MUST have been inpainted toward surrounding brightness
    inside_mask = res.mask > 0
    assert inside_mask.any()
    assert float(decoded[inside_mask].mean()) > float(expected_src_crop[inside_mask].mean()) + 60.0


def test_cropped_inpaint_respects_cancel_event() -> None:
    rgb, region = _make_textured_crop_scene()
    cancel_event = threading.Event()
    cancel_event.set()

    with pytest.raises(InferenceCancelledError):
        generate_cropped_inpaint_patch(
            rgb,
            region,
            bubble_id="b1",
            cancel_event=cancel_event,
            free_memory_mb_provider=lambda: 2048.0,
        )


def test_cropped_inpaint_insufficient_memory_falls_back_gracefully() -> None:
    rgb, region = _make_textured_crop_scene()
    res = generate_cropped_inpaint_patch(
        rgb,
        region,
        bubble_id="b1",
        min_free_memory_mb=512,
        free_memory_mb_provider=lambda: 128.0,
    )
    assert res is None


def test_cropped_inpaint_bounds_decoded_patch_dimensions_and_writes_zero_disk_files(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    rgb, region = _make_textured_crop_scene()
    isolated_tmp = tmp_path / "isolated_tmp"
    isolated_tmp.mkdir()
    monkeypatch.setattr(tempfile, "tempdir", str(isolated_tmp))

    res = generate_cropped_inpaint_patch(
        rgb,
        region,
        bubble_id="b1",
        padding_px=12,
        max_patch_dim=48,
        free_memory_mb_provider=lambda: 2048.0,
    )
    assert res is not None
    raw_bytes = base64.b64decode(res.webp_base64)
    assert len(raw_bytes) <= MAX_PATCH_BYTES
    with Image.open(io.BytesIO(raw_bytes)) as img:
        w, h = img.size
    assert max(w, h) <= 48
    assert w * h <= MAX_PATCH_PIXELS
    # Zero temporary or persistent files created on disk
    assert list(isolated_tmp.rglob("*")) == []


def test_worker_health_reports_inpainting_flag_accurately(tmp_path: Path) -> None:
    # Default: inpainting disabled
    default_app = create_app(
        WorkerSettings(device="cpu", weights_dir=tmp_path),
    )
    default_client = TestClient(default_app)
    r_default = default_client.get("/health")
    assert r_default.status_code == 200
    assert r_default.json()["inpainting"] is False

    # Opt-in: enable_inpainting=True reports inpainting=True
    optin_app = create_app(
        WorkerSettings(device="cpu", weights_dir=tmp_path, enable_inpainting=True),
    )
    optin_client = TestClient(optin_app)
    r_optin = optin_client.get("/health")
    assert r_optin.status_code == 200
    assert r_optin.json()["inpainting"] is True


def test_ocr_pipeline_emits_patches_only_when_inpainting_enabled_and_cleaning_inpaint() -> None:
    from app.pipeline import ocr as ocr_mod
    from app.pipeline.ocr import OcrPipeline
    from app.schemas import OcrOptions

    rgb, region = _make_textured_crop_scene()
    det = region.detections[0]

    class _FakeDetector:
        def detect(
            self, tile: np.ndarray
        ) -> tuple[list[tuple[int, int, int, int]], list[object], list[float]]:
            _ = tile
            return [det.box], [], [0.95]

    class _FakeRec:
        def recognize(
            self, crops_rgb: list[np.ndarray], *, run_cls: bool = True
        ) -> list[tuple[str, float]]:
            _ = (crops_rgb, run_cls)
            return [("バン！", 0.92)]

    class _FakeMangaOcr:
        def recognize_one(self, crop_rgb: np.ndarray, max_length: int = 80) -> str:
            _ = (crop_rgb, max_length)
            return "バン！"

    original_detect = ocr_mod.detect_text_regions
    original_group = ocr_mod.group_detections
    original_panels = ocr_mod.detect_panels
    ocr_mod.detect_text_regions = lambda _rgb, _fn, cancel_event=None: [det]
    ocr_mod.detect_panels = lambda _rgb: []
    ocr_mod.group_detections = lambda _rgb, _dets, _dir, panels=None: [region]
    try:
        pil_img = Image.fromarray(rgb)

        disabled_pipeline = object.__new__(OcrPipeline)
        disabled_pipeline.detector = _FakeDetector()
        disabled_pipeline.manga_ocr = _FakeMangaOcr()
        disabled_pipeline.ko_rec = _FakeRec()
        disabled_pipeline.zh_rec = _FakeRec()
        disabled_pipeline.enable_inpainting = False

        res_disabled = disabled_pipeline.process_image(
            pil_img, OcrOptions(sourceLang="ja", readingDirection="rtl", cleaning="inpaint")
        )
        assert res_disabled["patches"] == []

        enabled_pipeline = object.__new__(OcrPipeline)
        enabled_pipeline.detector = _FakeDetector()
        enabled_pipeline.manga_ocr = _FakeMangaOcr()
        enabled_pipeline.ko_rec = _FakeRec()
        enabled_pipeline.zh_rec = _FakeRec()
        enabled_pipeline.enable_inpainting = True
        enabled_pipeline.inpaint_min_free_memory_mb = 0
        enabled_pipeline.inpaint_max_patch_dim = 1600

        res_enabled = enabled_pipeline.process_image(
            pil_img, OcrOptions(sourceLang="ja", readingDirection="rtl", cleaning="inpaint")
        )
        assert len(res_enabled["patches"]) == 1
        assert res_enabled["patches"][0]["id"] == res_enabled["bubbles"][0]["id"]
    finally:
        ocr_mod.detect_text_regions = original_detect
        ocr_mod.group_detections = original_group
        ocr_mod.detect_panels = original_panels
