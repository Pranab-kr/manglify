"""Phase 2 TDD tests for OCR recognition, script detection, fallback, and safe cleaning."""

from __future__ import annotations

import io
import json
import sys
import threading
import unicodedata
from pathlib import Path
from typing import Any

import httpx
import numpy as np
import pytest
from PIL import Image, ImageDraw, ImageFont

WORKER_ROOT = Path(__file__).resolve().parents[1]
REPO_ROOT = WORKER_ROOT.parent.parent
WEIGHTS_DIR = WORKER_ROOT / "weights"
MANIFEST_PATH = REPO_ROOT / "experiments" / "feasibility" / "fixtures" / "manifest.json"


def _all_weights_present() -> bool:
    required = (
        WEIGHTS_DIR / "models.json",
        WEIGHTS_DIR / "det" / "ch_PP-OCRv5_det_mobile.onnx",
        WEIGHTS_DIR / "cls" / "ch_PP-LCNet_x0_25_textline_ori_cls_mobile.onnx",
        WEIGHTS_DIR / "rec_ja_manga_ocr" / "encoder_model.onnx",
        WEIGHTS_DIR / "rec_ja_manga_ocr" / "decoder_model.onnx",
        WEIGHTS_DIR / "rec_ja_manga_ocr" / "vocab.txt",
        WEIGHTS_DIR / "rec" / "korean_PP-OCRv5_rec_mobile.onnx",
        WEIGHTS_DIR / "rec" / "ppocrv5_korean_dict.txt",
        WEIGHTS_DIR / "rec" / "ch_PP-OCRv5_rec_mobile.onnx",
        WEIGHTS_DIR / "rec" / "ppocrv5_dict.txt",
    )
    return all(p.is_file() for p in required)


def _resolve_han_font(size: int) -> ImageFont.FreeTypeFont | ImageFont.ImageFont:
    candidates = (
        Path("C:/Windows/Fonts/msyhbd.ttc"),
        Path("C:/Windows/Fonts/YuGothB.ttc"),
        Path("C:/Windows/Fonts/msjhbd.ttc"),
        Path("/usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc"),
        Path("/usr/share/fonts/truetype/noto/NotoSansCJK-Bold.ttc"),
        Path("/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc"),
        Path("/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf"),
    )
    for path in candidates:
        if path.is_file():
            return ImageFont.truetype(str(path), size=size)
    return ImageFont.load_default(size=size)


def _cer(pred: str, ref: str) -> float:
    p = "".join(unicodedata.normalize("NFC", pred).split())
    r = "".join(unicodedata.normalize("NFC", ref).split())
    if not r:
        return 0.0 if not p else 1.0
    dp = list(range(len(r) + 1))
    for i, cp in enumerate(p, start=1):
        prev = dp[0]
        dp[0] = i
        for j, cr in enumerate(r, start=1):
            cur = dp[j]
            dp[j] = min(dp[j] + 1, dp[j - 1] + 1, prev + (0 if cp == cr else 1))
            prev = cur
    return dp[-1] / len(r)


def test_cuda_fallback_and_nvidia_dll_registration(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """CUDA fallback uses CPUExecutionProvider and DLL paths register cross-platform."""
    from app.pipeline.ocr import register_nvidia_cuda_libs, resolve_execution_providers

    cpu_state = resolve_execution_providers("cpu")
    assert cpu_state.effective_device == "cpu"
    assert cpu_state.fallback is False
    assert cpu_state.providers == ["CPUExecutionProvider"]

    fb_state = resolve_execution_providers("cuda", simulate_cuda_unavailable=True)
    assert fb_state.requested_device == "cuda"
    assert fb_state.effective_device == "cpu"
    assert fb_state.fallback is True
    assert fb_state.providers == ["CPUExecutionProvider"]
    assert fb_state.reason is not None and "CPUExecutionProvider" in fb_state.reason

    auto_state = resolve_execution_providers("auto", simulate_cuda_unavailable=True)
    assert auto_state.effective_device == "cpu"
    assert auto_state.providers == ["CPUExecutionProvider"]

    # Verify cross-platform nvidia shared library discovery
    fake_site = tmp_path / "site"
    subdir = "bin" if sys.platform == "win32" else "lib"
    cudnn_dir = fake_site / "nvidia" / "cudnn" / subdir
    cudnn_dir.mkdir(parents=True)
    monkeypatch.setattr(sys, "path", [str(fake_site), *sys.path])
    monkeypatch.setenv("PATH", "")
    monkeypatch.setenv("LD_LIBRARY_PATH", "")
    if sys.platform == "win32":
        recorded: list[str] = []
        monkeypatch.setattr("os.add_dll_directory", lambda p: recorded.append(p), raising=False)
        register_nvidia_cuda_libs()
        assert str(cudnn_dir) in recorded
        assert str(cudnn_dir) in sys.modules["os"].environ["PATH"]
    else:
        register_nvidia_cuda_libs()
        assert str(cudnn_dir) in sys.modules["os"].environ["LD_LIBRARY_PATH"]


def test_auto_script_detection_handles_ja_ko_zh_and_ambiguous_han_only() -> None:
    """Auto script detection handles Kana, Hangul, ZH, and unknown for ambiguous Han."""
    from app.pipeline.ocr import ScriptProbe, resolve_auto_language

    assert (
        resolve_auto_language(
            [ScriptProbe(ch_text="今日の作戦を話そう！", ch_conf=0.88, ko_text="", ko_conf=0.0)]
        )
        == "ja"
    )
    assert (
        resolve_auto_language(
            [ScriptProbe(ch_text="処吐", ch_conf=0.42, ko_text="잠깐만 기다려!", ko_conf=0.98)]
        )
        == "ko"
    )
    assert (
        resolve_auto_language(
            [
                ScriptProbe(
                    ch_text="开门！快把这本龙书拿过来。我听见东边有声音在学习！",
                    ch_conf=0.99,
                    ko_text="!",
                    ko_conf=0.80,
                )
            ]
        )
        == "zh"
    )
    assert (
        resolve_auto_language(
            [
                ScriptProbe(
                    ch_text="開門！快把這本龍書拿過來。我聽見東邊有聲音在學習！",
                    ch_conf=0.99,
                    ko_text="!",
                    ko_conf=0.80,
                )
            ]
        )
        == "zh"
    )
    # Ambiguous Han-only phrases (shared across JA kanji and ZH hanzi) must return unknown
    for ambiguous in ("龍門戦略", "緊急事態", "天地無用", "時間", "開門"):
        assert (
            resolve_auto_language(
                [ScriptProbe(ch_text=ambiguous, ch_conf=0.96, ko_text="", ko_conf=0.0)]
            )
            == "unknown"
        )


def test_cleaner_enforces_safe_fill_and_never_manufactures_confidence() -> None:
    """Cleaner emits fillHex only on uniform enclosed bubbles when cleaning != none."""
    from app.pipeline.association import GroupedRegion
    from app.pipeline.cleaner import compute_bubble_cleaning
    from app.pipeline.ocr import calibrate_ctc_confidence

    enclosed_region = GroupedRegion(
        text_box=(100, 100, 220, 180),
        inner_box=(80, 80, 240, 200),
        contour_box=(70, 70, 250, 210),
        enclosed=True,
        fill_hex="#ffffff",
        ink_hex="#111111",
        vertical=False,
        panel_id="panel-1",
        detections=[],
    )
    solid_hint = compute_bubble_cleaning(enclosed_region, "solid")
    assert solid_hint.inner_box == (80, 80, 240, 200)
    assert solid_hint.fill_hex == "#FFFFFF"

    inpaint_fallback = compute_bubble_cleaning(enclosed_region, "inpaint")
    assert inpaint_fallback.inner_box == (80, 80, 240, 200)
    assert inpaint_fallback.fill_hex == "#FFFFFF"

    none_hint = compute_bubble_cleaning(enclosed_region, "none")
    assert none_hint.inner_box == (80, 80, 240, 200)
    assert none_hint.fill_hex is None

    unboxed_region = GroupedRegion(
        text_box=(100, 100, 220, 180),
        inner_box=None,
        contour_box=None,
        enclosed=False,
        fill_hex=None,
        ink_hex=None,
        vertical=False,
        panel_id="panel-1",
        detections=[],
    )
    unboxed_hint = compute_bubble_cleaning(unboxed_region, "solid")
    assert unboxed_hint.inner_box is None
    assert unboxed_hint.fill_hex is None

    # Calibrated CTC confidence vs non-calibrated (None)
    assert calibrate_ctc_confidence([0.92, 0.96]) == 0.94
    assert calibrate_ctc_confidence([]) is None
    assert calibrate_ctc_confidence([float("nan")]) is None


@pytest.mark.anyio
async def test_lazy_loading_zero_runtime_downloads_and_cancellation_in_pipeline(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """App init and /health avoid weight loading or downloads; cancel_event aborts work."""
    import httpx as httpx_mod

    from app.main import create_app
    from app.pipeline import InferenceCancelledError
    from app.pipeline.slicer import detect_tiled
    from app.settings import WorkerSettings

    def forbid_network(*args: Any, **kwargs: Any) -> Any:
        raise AssertionError("Runtime network access attempted during worker operation!")

    monkeypatch.setattr(httpx_mod.Client, "stream", forbid_network)
    monkeypatch.setattr(httpx_mod.Client, "get", forbid_network)

    app = create_app(settings=WorkerSettings(weights_dir=tmp_path / "missing_weights"))
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://127.0.0.1:8000") as client:
        h = await client.get("/health")
        assert h.status_code == 200
        assert h.json()["inpainting"] is False

        buf = io.BytesIO()
        Image.new("RGB", (64, 64), (255, 255, 255)).save(buf, format="PNG")
        r = await client.post(
            "/api/v1/ocr?sourceLang=auto&readingDirection=rtl&cleaning=solid",
            content=buf.getvalue(),
            headers={"Content-Type": "image/png"},
        )
        assert r.status_code == 503
        assert r.json()["code"] == "model_unavailable"

    # Cancellation event stops tiled detection between tiles
    cancel_ev = threading.Event()
    calls = 0

    def det_step(tile: np.ndarray) -> tuple[list[Any], list[Any], list[float]]:
        nonlocal calls
        calls += 1
        cancel_ev.set()
        return [], [], []

    tall_rgb = np.full((2400, 800, 3), 255, dtype=np.uint8)
    with pytest.raises(InferenceCancelledError):
        detect_tiled(tall_rgb, det_step, cancel_event=cancel_ev)
    assert calls == 1


def test_auto_vertical_ja_reuses_probe_without_running_manga_ocr_twice(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """sourceLang='auto' caches vertical JA probe results instead of calling manga_ocr twice."""
    from app.pipeline import ocr as ocr_mod
    from app.pipeline.ocr import OcrPipeline
    from app.pipeline.slicer import TileDetection
    from app.schemas import OcrOptions

    ja_calls = 0

    class _FakeDetector:
        def detect(self, tile: np.ndarray) -> tuple[list[Any], list[Any], list[float]]:
            return [(100, 50, 140, 260)], [], [0.95]

    class _FakeRec:
        def recognize(
            self, crops_rgb: list[np.ndarray], *, run_cls: bool = True
        ) -> list[tuple[str, float]]:
            return [("漢", 0.45)]

    class _FakeMangaOcr:
        def recognize_one(self, crop_rgb: np.ndarray, max_length: int = 80) -> str:
            nonlocal ja_calls
            ja_calls += 1
            return "今日の作戦を話そう！"

    pipeline = object.__new__(OcrPipeline)
    pipeline.detector = _FakeDetector()  # type: ignore[assignment]
    pipeline.zh_rec = _FakeRec()  # type: ignore[assignment]
    pipeline.ko_rec = _FakeRec()  # type: ignore[assignment]
    pipeline.manga_ocr = _FakeMangaOcr()  # type: ignore[assignment]

    monkeypatch.setattr(
        ocr_mod,
        "detect_text_regions",
        lambda rgb, fn, cancel_event=None: [
            TileDetection(box=(100, 50, 140, 260), poly=None, score=0.95, tile_idx=0)
        ],
    )
    img = Image.new("RGB", (300, 320), (255, 255, 255))
    res = pipeline.process_image(
        img,
        OcrOptions(sourceLang="auto", readingDirection="rtl", cleaning="none"),
    )
    assert res["detectedLanguage"] == "ja"
    assert len(res["bubbles"]) == 1
    assert res["bubbles"][0]["sourceText"] == "今日の作戦を話そう！"
    assert ja_calls == 1


def test_latin_spanish_multiline_joins_with_spaces_and_skips_korean_probe(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Latin/Spanish/romanized multiline text joins with spaces and skips redundant ko_rec probe."""
    from app.pipeline import ocr as ocr_mod
    from app.pipeline.ocr import OcrPipeline
    from app.pipeline.slicer import TileDetection
    from app.schemas import OcrOptions

    ko_calls = 0

    class _FakeDetector:
        def detect(self, tile: np.ndarray) -> tuple[list[Any], list[Any], list[float]]:
            return [], [], []

    class _FakeZhRec:
        def recognize(
            self, crops_rgb: list[np.ndarray], *, run_cls: bool = True
        ) -> list[tuple[str, float]]:
            return [("CONFESION", 0.98), ("DE HYUN SOUL", 0.97), ("COMPLETADA", 0.99)]

    class _FakeKoRec:
        def recognize(
            self, crops_rgb: list[np.ndarray], *, run_cls: bool = True
        ) -> list[tuple[str, float]]:
            nonlocal ko_calls
            ko_calls += 1
            return [("CONFESION", 0.70)]

    pipeline = object.__new__(OcrPipeline)
    pipeline.detector = _FakeDetector()  # type: ignore[assignment]
    pipeline.zh_rec = _FakeZhRec()  # type: ignore[assignment]
    pipeline.ko_rec = _FakeKoRec()  # type: ignore[assignment]
    pipeline.manga_ocr = None  # type: ignore[assignment]

    monkeypatch.setattr(
        ocr_mod,
        "detect_text_regions",
        lambda rgb, fn, cancel_event=None: [
            TileDetection(box=(80, 100, 320, 220), poly=None, score=0.95, tile_idx=0)
        ],
    )
    img = Image.new("RGB", (400, 320), (255, 255, 255))
    res = pipeline.process_image(
        img,
        OcrOptions(sourceLang="auto", readingDirection="vertical-strip", cleaning="none"),
    )
    assert res["detectedLanguage"] == "unknown"
    assert len(res["bubbles"]) == 1
    assert res["bubbles"][0]["sourceText"] == "CONFESION DE HYUN SOUL COMPLETADA"
    assert ko_calls == 0


@pytest.mark.skipif(
    not _all_weights_present() or not MANIFEST_PATH.is_file(),
    reason="Prepared ONNX weights or Phase 0 fixture manifest not present on disk.",
)
@pytest.mark.anyio
async def test_real_ocr_pipeline_across_scripts_auto_overrides_blank_and_fallback() -> None:
    """Real ONNX pipeline passes JA, KO, ZHS, ZHT, ambiguous Han, blank page, and fallback."""
    from app.main import create_app
    from app.pipeline.ocr import OcrPipeline
    from app.schemas import OcrOptions, OcrPage
    from app.settings import WorkerSettings

    manifest = json.loads(MANIFEST_PATH.read_text(encoding="utf-8"))
    by_id = {s["sample_id"]: s for s in manifest["samples"]}

    pipeline = OcrPipeline(
        device="cuda",
        weights_dir=WEIGHTS_DIR,
        registry_path=WEIGHTS_DIR / "models.json",
        simulate_cuda_unavailable=True,
    )
    assert pipeline.effective_device == "cpu"
    assert pipeline.accel.fallback is True

    app = create_app(
        settings=WorkerSettings(
            device="cuda",
            weights_dir=WEIGHTS_DIR,
            simulate_cuda_unavailable=True,
        ),
        pipeline=pipeline,
    )
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://127.0.0.1:8000") as client:
        # 1. Empty/blank page (ART_BLANK) -> 200, bubbles=[], patches=[]
        blank_path = MANIFEST_PATH.parent / by_id["ART_BLANK"]["images"][0]["path"]
        r_blank = await client.post(
            "/api/v1/ocr?sourceLang=auto&readingDirection=rtl&cleaning=solid",
            content=blank_path.read_bytes(),
            headers={"Content-Type": "image/png"},
        )
        assert r_blank.status_code == 200
        p_blank = OcrPage.model_validate(r_blank.json())
        assert p_blank.detectedLanguage == "unknown"
        assert p_blank.bubbles == []
        assert p_blank.patches == []

        # 2. Vertical JA_PAGE (auto + ja, confidence=None, punctuation preserved)
        ja_sample = by_id["JA_PAGE"]
        ja_path = MANIFEST_PATH.parent / ja_sample["images"][0]["path"]
        r_ja = await client.post(
            "/api/v1/ocr?sourceLang=auto&readingDirection=rtl&cleaning=solid",
            content=ja_path.read_bytes(),
            headers={"Content-Type": "image/png"},
        )
        assert r_ja.status_code == 200
        p_ja = OcrPage.model_validate(r_ja.json())
        assert p_ja.detectedLanguage == "ja"
        assert p_ja.patches == []
        assert len(p_ja.bubbles) == 2
        assert all(b.vertical is True and b.confidence is None for b in p_ja.bubbles)
        assert all(b.innerBox is not None and b.fillHex is not None for b in p_ja.bubbles)
        assert any("!" in b.sourceText or "！" in b.sourceText for b in p_ja.bubbles)
        assert _cer(p_ja.bubbles[0].sourceText, ja_sample["groups"][0]["source_text"]) <= 0.15
        assert _cer(p_ja.bubbles[1].sourceText, ja_sample["groups"][1]["source_text"]) <= 0.15

        # 3. Korean KO_STRIP (auto, 4 groups including 1400px seam line, calibrated confidence)
        ko_sample = by_id["KO_STRIP"]
        ko_path = MANIFEST_PATH.parent / ko_sample["images"][0]["path"]
        r_ko = await client.post(
            "/api/v1/ocr?sourceLang=auto&readingDirection=vertical-strip&cleaning=solid",
            content=ko_path.read_bytes(),
            headers={"Content-Type": "image/png"},
        )
        assert r_ko.status_code == 200
        p_ko = OcrPage.model_validate(r_ko.json())
        assert p_ko.detectedLanguage == "ko"
        assert len(p_ko.bubbles) == 4
        assert all(b.confidence is not None and 0.0 <= b.confidence <= 1.0 for b in p_ko.bubbles)
        ko_cers = [
            _cer(pred.sourceText, gt["source_text"])
            for pred, gt in zip(p_ko.bubbles, ko_sample["groups"], strict=True)
        ]
        assert sum(ko_cers) / len(ko_cers) <= 0.06

        # 4. ZHS_PAGE & ZHT_PAGE (both auto and explicit zh override, CER == 0.0)
        for sid in ("ZHS_PAGE", "ZHT_PAGE"):
            z_sample = by_id[sid]
            z_path = MANIFEST_PATH.parent / z_sample["images"][0]["path"]
            r_z = await client.post(
                "/api/v1/ocr?sourceLang=auto&readingDirection=ltr&cleaning=solid",
                content=z_path.read_bytes(),
                headers={"Content-Type": "image/png"},
            )
            assert r_z.status_code == 200
            p_z = OcrPage.model_validate(r_z.json())
            assert p_z.detectedLanguage == "zh"
            assert len(p_z.bubbles) == 2
            assert all(b.confidence is not None and 0.0 <= b.confidence <= 1.0 for b in p_z.bubbles)
            for pred, gt in zip(p_z.bubbles, z_sample["groups"], strict=True):
                assert _cer(pred.sourceText, gt["source_text"]) == 0.0

        # 5. ART_SCENE (unboxed narration/sfx omit innerBox and fillHex)
        art_path = MANIFEST_PATH.parent / by_id["ART_SCENE"]["images"][0]["path"]
        r_art = await client.post(
            "/api/v1/ocr?sourceLang=auto&readingDirection=rtl&cleaning=solid",
            content=art_path.read_bytes(),
            headers={"Content-Type": "image/png"},
        )
        assert r_art.status_code == 200
        p_art = OcrPage.model_validate(r_art.json())
        assert p_art.detectedLanguage == "ja"
        assert len(p_art.bubbles) == 2
        assert all(b.innerBox is None and b.fillHex is None for b in p_art.bubbles)

        # 6. Ambiguous Han-only image: auto -> unknown; explicit ja/zh overrides work
        han_img = Image.new("RGB", (480, 320), (242, 242, 242))
        dr = ImageDraw.Draw(han_img)
        dr.ellipse((70, 50, 410, 270), fill=(255, 255, 255), outline=(15, 15, 15), width=4)
        font = _resolve_han_font(38)
        dr.text((155, 138), "緊急事態", font=font, fill=(15, 15, 15))
        han_buf = io.BytesIO()
        han_img.save(han_buf, format="PNG")
        han_bytes = han_buf.getvalue()

        r_auto_han = await client.post(
            "/api/v1/ocr?sourceLang=auto&readingDirection=ltr&cleaning=none",
            content=han_bytes,
            headers={"Content-Type": "image/png"},
        )
        assert r_auto_han.status_code == 200
        p_auto_han = OcrPage.model_validate(r_auto_han.json())
        assert p_auto_han.detectedLanguage == "unknown"
        assert len(p_auto_han.bubbles) == 1
        assert p_auto_han.bubbles[0].fillHex is None  # cleaning=none omits fillHex

        r_ja_han = await client.post(
            "/api/v1/ocr?sourceLang=ja&readingDirection=ltr&cleaning=solid",
            content=han_bytes,
            headers={"Content-Type": "image/png"},
        )
        assert r_ja_han.status_code == 200
        p_ja_han = OcrPage.model_validate(r_ja_han.json())
        assert p_ja_han.detectedLanguage == "ja"
        assert p_ja_han.bubbles[0].confidence is None

        r_zh_han = await client.post(
            "/api/v1/ocr?sourceLang=zh&readingDirection=ltr&cleaning=solid",
            content=han_bytes,
            headers={"Content-Type": "image/png"},
        )
        assert r_zh_han.status_code == 200
        p_zh_han = OcrPage.model_validate(r_zh_han.json())
        assert p_zh_han.detectedLanguage == "zh"
        assert p_zh_han.bubbles[0].confidence is not None

        # 7. Orientation classifier (180 deg inverted text recovers upright Korean)
        inv_img = Image.new("RGB", (480, 200), (255, 255, 255))
        inv_dr = ImageDraw.Draw(inv_img)
        ko_font = (
            ImageFont.truetype("C:/Windows/Fonts/malgunbd.ttf", size=34)
            if Path("C:/Windows/Fonts/malgunbd.ttf").is_file()
            else font
        )
        inv_dr.text((90, 75), "잠깐만 기다려!", font=ko_font, fill=(15, 15, 15))
        rotated = inv_img.rotate(180)
        res_rot = pipeline.process_image(
            rotated,
            OcrOptions(sourceLang="ko", readingDirection="ltr", cleaning="none"),
        )
        assert any("잠깐" in b["sourceText"] for b in res_rot["bubbles"])


def test_auto_ko_locks_after_first_clear_bubble_and_batches_remaining_recognition(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Clear Hangul on bubble 1 exits auto-probe early and batches remaining bubbles in one call."""
    from app.pipeline import ocr as ocr_mod
    from app.pipeline.ocr import OcrPipeline
    from app.pipeline.slicer import TileDetection
    from app.schemas import OcrOptions
    from app.settings import WorkerSettings

    assert WorkerSettings().max_concurrent >= 2
    assert WorkerSettings().max_queue >= 4

    zh_calls = 0
    ko_calls = 0

    class _FakeDetector:
        def detect(self, tile: np.ndarray) -> tuple[list[Any], list[Any], list[float]]:
            return [], [], []

    class _FakeZhRec:
        def recognize(
            self, crops_rgb: list[np.ndarray], *, run_cls: bool = True
        ) -> list[tuple[str, float]]:
            nonlocal zh_calls
            zh_calls += 1
            return [("?", 0.25) for _ in crops_rgb]

    class _FakeKoRec:
        def recognize(
            self, crops_rgb: list[np.ndarray], *, run_cls: bool = True
        ) -> list[tuple[str, float]]:
            nonlocal ko_calls
            ko_calls += 1
            return [("마무리는 해야 하니까", 0.94) for _ in crops_rgb]

    pipeline = object.__new__(OcrPipeline)
    pipeline.detector = _FakeDetector()  # type: ignore[assignment]
    pipeline.zh_rec = _FakeZhRec()  # type: ignore[assignment]
    pipeline.ko_rec = _FakeKoRec()  # type: ignore[assignment]
    pipeline.manga_ocr = None  # type: ignore[assignment]

    monkeypatch.setattr(
        ocr_mod,
        "detect_text_regions",
        lambda rgb, fn, cancel_event=None: [
            TileDetection(box=(100, 60, 400, 100), poly=None, score=0.95, tile_idx=0),
            TileDetection(box=(100, 260, 400, 300), poly=None, score=0.95, tile_idx=0),
            TileDetection(box=(100, 460, 400, 500), poly=None, score=0.95, tile_idx=0),
        ],
    )
    img = Image.new("RGB", (600, 600), (255, 255, 255))
    res = pipeline.process_image(
        img,
        OcrOptions(sourceLang="auto", readingDirection="vertical-strip", cleaning="none"),
    )
    assert res["detectedLanguage"] == "ko"
    assert len(res["bubbles"]) == 3
    assert zh_calls == 1
    # 1 probe call for bubble 0 + 1 batched call for bubbles 1 and 2 combined
    assert ko_calls == 2
