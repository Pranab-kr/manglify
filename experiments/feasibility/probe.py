"""Phase 0 placement, seam handling, OCR, and typesetting pipeline."""

from __future__ import annotations

import io
import json
import math
import os
import site
import sys
import time
import unicodedata
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import cv2
import httpx
import numpy as np
import onnxruntime as ort
from PIL import Image, ImageDraw, ImageFont, ImageOps
from rapidocr.ch_ppocr_det import TextDetector
from rapidocr.ch_ppocr_rec import TextRecInput, TextRecognizer
from rapidocr.utils.parse_parameters import ParseParams

from manifests import ImageAsset, NormalizedBox, SampleFixture
from prepare_weights import (
    DEFAULT_REGISTRY_PATH,
    DEFAULT_WEIGHTS_DIR,
    MissingWeightsError,
    verify_prepared_weights,
)

FEASIBILITY_DIR = Path(__file__).resolve().parent

TILE_HEIGHT = 1400
TILE_OVERLAP = 250
WINDOWS_FONTS_DIR = Path("C:/Windows/Fonts")
ENGLISH_FONT_CANDIDATES = (
    WINDOWS_FONTS_DIR / "arialbd.ttf",
    WINDOWS_FONTS_DIR / "arial.ttf",
    WINDOWS_FONTS_DIR / "segoeui.ttf",
    Path("/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf"),
    Path("/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"),
    Path("/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf"),
    Path("/usr/share/fonts/truetype/noto/NotoSans-Bold.ttf"),
    Path("/usr/share/fonts/noto/NotoSans-Bold.ttf"),
)


@dataclass(frozen=True)
class SeamSegment:
    """In-memory segment transform mapping a source image edge band into a strip."""

    segment_index: int
    image_id: str
    source_width: int
    source_height: int
    crop_top: int
    crop_bottom: int
    scale: float
    offset_y: float
    strip_y_start: float
    strip_y_end: float


@dataclass
class AcceleratorState:
    """Resolved execution provider state and any fallback notice."""

    requested_device: str
    effective_device: str
    fallback: bool
    providers: list[str]
    reason: str | None = None


def _register_nvidia_cuda_libs() -> None:
    """Ensure pip-installed nvidia CUDA/cuDNN shared libraries are discoverable on Windows and Linux."""
    subdir = "bin" if sys.platform == "win32" else "lib"
    candidates: list[Path] = []
    for sp in [*site.getsitepackages(), *sys.path]:
        nv = Path(sp) / "nvidia"
        if nv.is_dir():
            for lib_dir in nv.glob(f"*/{subdir}"):
                if lib_dir.is_dir():
                    candidates.append(lib_dir)
    if not candidates:
        return

    if sys.platform == "win32":
        existing_path = os.environ.get("PATH", "")
        new_dirs: list[str] = []
        for d in candidates:
            s = str(d)
            if s not in new_dirs:
                new_dirs.append(s)
                if hasattr(os, "add_dll_directory"):
                    try:
                        os.add_dll_directory(s)
                    except OSError:
                        pass
        os.environ["PATH"] = os.pathsep.join(new_dirs) + os.pathsep + existing_path
    elif sys.platform.startswith("linux"):
        existing_ld = os.environ.get("LD_LIBRARY_PATH", "")
        existing_parts = [p for p in existing_ld.split(os.pathsep) if p]
        new_dirs = [str(d) for d in candidates if str(d) not in existing_parts]
        if new_dirs:
            os.environ["LD_LIBRARY_PATH"] = os.pathsep.join(new_dirs + existing_parts)


def _cuda_provider_list() -> list[Any]:
    return [
        (
            "CUDAExecutionProvider",
            {
                "device_id": 0,
                "arena_extend_strategy": "kSameAsRequested",
                "cudnn_conv_algo_search": "HEURISTIC",
                "do_copy_in_default_stream": True,
            },
        ),
        "CPUExecutionProvider",
    ]


def resolve_execution_providers(
    requested_device: str,
    *,
    simulate_cuda_unavailable: bool = False,
) -> AcceleratorState:
    """Resolve ONNX Runtime execution providers cleanly with CPU fallback."""
    if requested_device not in {"cpu", "cuda"}:
        raise ValueError(f"Unsupported device: {requested_device!r}")

    if requested_device == "cpu":
        return AcceleratorState(
            requested_device="cpu",
            effective_device="cpu",
            fallback=False,
            providers=["CPUExecutionProvider"],
        )

    available = [] if simulate_cuda_unavailable else ort.get_available_providers()
    if "CUDAExecutionProvider" in available:
        try:
            _register_nvidia_cuda_libs()
            if hasattr(ort, "preload_dlls"):
                ort.preload_dlls()
            return AcceleratorState(
                requested_device="cuda",
                effective_device="cuda",
                fallback=False,
                providers=_cuda_provider_list(),
            )
        except Exception as exc:
            return AcceleratorState(
                requested_device="cuda",
                effective_device="cpu",
                fallback=True,
                providers=["CPUExecutionProvider"],
                reason=f"CUDA preload failed: {exc}",
            )

    return AcceleratorState(
        requested_device="cuda",
        effective_device="cpu",
        fallback=True,
        providers=["CPUExecutionProvider"],
        reason="CUDAExecutionProvider unavailable; falling back to CPUExecutionProvider",
    )


def _resolve_english_font(size: int) -> ImageFont.FreeTypeFont | ImageFont.ImageFont:
    for candidate in ENGLISH_FONT_CANDIDATES:
        if candidate.is_file():
            return ImageFont.truetype(str(candidate), size=size)
    return ImageFont.load_default(size=size)


def decode_image_in_memory(source: Path | bytes | Image.Image) -> Image.Image:
    """Decode an image completely in memory as upright RGB without temp files."""
    if isinstance(source, Image.Image):
        img = ImageOps.exif_transpose(source)
        return img.convert("RGB")
    if isinstance(source, (bytes, bytearray)):
        with Image.open(io.BytesIO(source)) as im:
            im.load()
            return ImageOps.exif_transpose(im).convert("RGB")
    raw_bytes = Path(source).read_bytes()
    with Image.open(io.BytesIO(raw_bytes)) as im:
        im.load()
        return ImageOps.exif_transpose(im).convert("RGB")


def _rapidocr_base_cfg():
    import rapidocr
    from rapidocr.utils.log import logger as rapid_logger

    rapid_logger.setLevel("ERROR")
    cfg_path = Path(rapidocr.__file__).resolve().parent / "config.yaml"
    return ParseParams.load(cfg_path)


class RapidOcrTextDetector:
    """Offline RapidOCR DBNet detector bound strictly to prepared local weights."""

    def __init__(self, model_path: Path, use_cuda: bool = False) -> None:
        if not model_path.is_file():
            raise MissingWeightsError(f"Missing detector weight: {model_path}")
        cfg = _rapidocr_base_cfg()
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
        cfg.Det.model_root_dir = str(DEFAULT_WEIGHTS_DIR)
        self._detector = TextDetector(cfg.Det)
        self.active_providers = self._detector.session.session.get_providers()

    def detect_polys(self, rgb: np.ndarray) -> tuple[list[np.ndarray], list[float]]:
        bgr = cv2.cvtColor(rgb, cv2.COLOR_RGB2BGR)
        out = self._detector(bgr)
        if out.boxes is None or len(out.boxes) == 0:
            return [], []
        scores = list(out.scores) if out.scores is not None else [1.0] * len(out.boxes)
        return [np.asarray(b, dtype=np.float32) for b in out.boxes], [float(s) for s in scores]


class ComicTextDetectorOnnx:
    """Offline Comic Text Detector ONNX wrapper (block + mask outputs)."""

    def __init__(self, model_path: Path, providers: list[str]) -> None:
        if not model_path.is_file():
            raise MissingWeightsError(f"Missing comic-text-detector weight: {model_path}")
        opts = ort.SessionOptions()
        opts.log_severity_level = 3
        self.session = ort.InferenceSession(str(model_path), sess_options=opts, providers=providers)
        self.active_providers = self.session.get_providers()
        inp = self.session.get_inputs()[0]
        self.input_name = inp.name
        shape = inp.shape
        self.input_h = int(shape[2]) if len(shape) == 4 and isinstance(shape[2], int) else 1024
        self.input_w = int(shape[3]) if len(shape) == 4 and isinstance(shape[3], int) else 1024

    def detect_boxes(self, rgb: np.ndarray, conf_thresh: float = 0.35) -> tuple[list[tuple[int, int, int, int]], np.ndarray]:
        h, w = rgb.shape[:2]
        scale = min(self.input_w / w, self.input_h / h)
        nw, nh = int(round(w * scale)), int(round(h * scale))
        resized = cv2.resize(rgb, (nw, nh), interpolation=cv2.INTER_LINEAR)
        canvas = np.full((self.input_h, self.input_w, 3), 114, dtype=np.uint8)
        canvas[:nh, :nw] = resized
        blob = canvas.astype(np.float32).transpose(2, 0, 1)[None, ...] / 255.0
        outputs = self.session.run(None, {self.input_name: blob})

        # Outputs typically: blks (1, N, 7), mask (1, 1, H, W), lines (1, 2, H, W)
        blks = None
        seg_mask = np.zeros((h, w), dtype=np.uint8)
        for out in outputs:
            arr = np.asarray(out)
            if arr.ndim == 3 and arr.shape[-1] >= 6:
                blks = arr[0]
            elif arr.ndim == 4 and arr.shape[1] == 1:
                m = arr[0, 0, :nh, :nw]
                seg_mask = (cv2.resize(m, (w, h), interpolation=cv2.INTER_LINEAR) > 0.4).astype(np.uint8)

        boxes: list[tuple[int, int, int, int]] = []
        if blks is not None:
            # Handle YOLO xywh + obj + cls format
            scores = blks[:, 4]
            keep = scores >= conf_thresh
            raw_boxes = blks[keep]
            raw_scores = scores[keep]
            xyxy = []
            for row in raw_boxes:
                cx, cy, bw, bh = row[0], row[1], row[2], row[3]
                x1 = max(0, min(w - 1, int(round((cx - bw / 2.0) / scale))))
                y1 = max(0, min(h - 1, int(round((cy - bh / 2.0) / scale))))
                x2 = max(x1 + 1, min(w, int(round((cx + bw / 2.0) / scale))))
                y2 = max(y1 + 1, min(h, int(round((cy + bh / 2.0) / scale))))
                xyxy.append([x1, y1, x2 - x1, y2 - y1])
            if xyxy:
                idxs = cv2.dnn.NMSBoxes(xyxy, raw_scores.tolist(), conf_thresh, 0.45)
                for idx in np.asarray(idxs).reshape(-1):
                    x, y, bw, bh = xyxy[int(idx)]
                    boxes.append((x, y, x + bw, y + bh))
        return boxes, seg_mask


class RapidOcrLineRecognizer:
    """Offline PaddleOCR ONNX recognizer via RapidOCR TextRecognizer."""

    def __init__(self, model_path: Path, keys_path: Path, use_cuda: bool = False) -> None:
        if not model_path.is_file() or not keys_path.is_file():
            raise MissingWeightsError(f"Missing recognizer files: {model_path}, {keys_path}")
        cfg = _rapidocr_base_cfg()
        cfg = ParseParams.update_batch(
            cfg,
            {
                "Global.log_level": "error",
                "EngineConfig.onnxruntime.use_cuda": use_cuda,
                "EngineConfig.onnxruntime.cuda_ep_cfg.arena_extend_strategy": "kSameAsRequested",
                "EngineConfig.onnxruntime.cuda_ep_cfg.cudnn_conv_algo_search": "HEURISTIC",
                "Rec.model_path": str(model_path),
                "Rec.rec_keys_path": str(keys_path),
            },
        )
        cfg.Rec.engine_cfg = cfg.EngineConfig.onnxruntime
        cfg.Rec.font_path = cfg.Global.font_path
        cfg.Rec.model_root_dir = str(DEFAULT_WEIGHTS_DIR)
        self._rec = TextRecognizer(cfg.Rec)

    def recognize(self, crops_rgb: list[np.ndarray]) -> list[tuple[str, float]]:
        if not crops_rgb:
            return []
        crops_bgr = [cv2.cvtColor(c, cv2.COLOR_RGB2BGR) for c in crops_rgb]
        out = self._rec(TextRecInput(img=crops_bgr, return_word_box=False))
        txts = out.txts or ()
        scores = out.scores or ()
        results: list[tuple[str, float]] = []
        for idx, txt in enumerate(txts):
            sc = float(scores[idx]) if idx < len(scores) else 0.0
            results.append((txt, sc))
        return results


class MangaOcrOnnxRecognizer:
    """Pure-ONNX Runtime Japanese Manga-OCR recognizer (ViT encoder + char BERT decoder)."""

    def __init__(
        self,
        encoder_path: Path,
        decoder_path: Path,
        vocab_path: Path,
        providers: list[str],
    ) -> None:
        for p in (encoder_path, decoder_path, vocab_path):
            if not p.is_file():
                raise MissingWeightsError(f"Missing Manga-OCR file: {p}")

        opts = ort.SessionOptions()
        opts.log_severity_level = 3
        self.encoder = ort.InferenceSession(str(encoder_path), sess_options=opts, providers=providers)
        self.decoder = ort.InferenceSession(str(decoder_path), sess_options=opts, providers=providers)
        self.vocab = [line.rstrip("\r\n") for line in vocab_path.read_text(encoding="utf-8").splitlines()]
        self.enc_in_name = self.encoder.get_inputs()[0].name
        self.dec_in_names = [inp.name for inp in self.decoder.get_inputs()]
        self.special_tokens = {"[PAD]", "[UNK]", "[CLS]", "[SEP]", "[MASK]"}

    def _preprocess(self, crop_rgb: np.ndarray) -> np.ndarray:
        pil = Image.fromarray(crop_rgb).convert("L").convert("RGB")
        pil = pil.resize((224, 224), Image.Resampling.BILINEAR)
        arr = np.asarray(pil, dtype=np.float32) / 255.0
        arr = (arr - 0.5) / 0.5
        return arr.transpose(2, 0, 1)[None, ...]

    def _decode_ids(self, token_ids: list[int]) -> str:
        pieces: list[str] = []
        for tid in token_ids:
            if 0 <= tid < len(self.vocab):
                tok = self.vocab[tid]
                if tok in self.special_tokens:
                    continue
                if tok.startswith("##"):
                    pieces.append(tok[2:])
                else:
                    pieces.append(tok)
        text = "".join(pieces)
        return unicodedata.normalize("NFKC", text).strip()

    def recognize_one(self, crop_rgb: np.ndarray, max_length: int = 128) -> str:
        pixel_values = self._preprocess(crop_rgb)
        enc_out = self.encoder.run(None, {self.enc_in_name: pixel_values})[0]
        token_ids = [2]  # [CLS]

        for _ in range(max_length):
            ids_arr = np.array([token_ids], dtype=np.int64)
            feed: dict[str, Any] = {}
            for name in self.dec_in_names:
                if name == "input_ids":
                    feed[name] = ids_arr
                elif name == "encoder_hidden_states":
                    feed[name] = enc_out
                elif name == "attention_mask":
                    feed[name] = np.ones_like(ids_arr, dtype=np.int64)
                elif name == "encoder_attention_mask":
                    feed[name] = np.ones((1, enc_out.shape[1]), dtype=np.int64)
            logits = self.decoder.run(None, feed)[0]
            next_id = int(np.argmax(logits[0, -1, :]))
            if next_id == 3:  # [SEP]
                break
            # Avoid degenerate 1-gram or 2-gram decoding loops
            if len(token_ids) >= 6 and all(t == next_id for t in token_ids[-5:]):
                break
            token_ids.append(next_id)
            if len(token_ids) >= 8 and token_ids[-2:] == token_ids[-4:-2] == token_ids[-6:-4]:
                token_ids = token_ids[:-4]
                break
        return self._decode_ids(token_ids)


class ModelBundle:
    """Lazily instantiated, checksum-verified offline OCR model suite."""

    def __init__(
        self,
        *,
        device: str = "cpu",
        weights_dir: Path = DEFAULT_WEIGHTS_DIR,
        registry_path: Path = DEFAULT_REGISTRY_PATH,
        simulate_cuda_unavailable: bool = False,
        detector_kind: str = "rapidocr",
        load_ablation_models: bool = False,
    ) -> None:
        verify_prepared_weights(weights_dir, registry_path)
        self.weights_dir = weights_dir
        self.detector_kind = detector_kind
        self.accel = resolve_execution_providers(
            device, simulate_cuda_unavailable=simulate_cuda_unavailable
        )
        use_cuda = self.accel.effective_device == "cuda"

        self.rapid_det: RapidOcrTextDetector | None = None
        self.comic_det: ComicTextDetectorOnnx | None = None
        if detector_kind == "comic_text_detector":
            self.comic_det = ComicTextDetectorOnnx(
                weights_dir / "det/comic-text-detector.onnx", self.accel.providers
            )
        else:
            self.rapid_det = RapidOcrTextDetector(
                weights_dir / "det/ch_PP-OCRv5_det_mobile.onnx", use_cuda=use_cuda
            )

        self.manga_ocr = MangaOcrOnnxRecognizer(
            weights_dir / "rec_ja_manga_ocr/encoder_model.onnx",
            weights_dir / "rec_ja_manga_ocr/decoder_model.onnx",
            weights_dir / "rec_ja_manga_ocr/vocab.txt",
            self.accel.providers,
        )
        ch_rec = RapidOcrLineRecognizer(
            weights_dir / "rec/ch_PP-OCRv5_rec_mobile.onnx",
            weights_dir / "rec/ppocrv5_dict.txt",
            use_cuda=use_cuda,
        )
        self.rec_models: dict[str, RapidOcrLineRecognizer] = {
            "ko": RapidOcrLineRecognizer(
                weights_dir / "rec/korean_PP-OCRv5_rec_mobile.onnx",
                weights_dir / "rec/ppocrv5_korean_dict.txt",
                use_cuda=use_cuda,
            ),
            # Selected Phase 0 baseline: ch_PP-OCRv5 handles both ZHS and ZHT in one session
            "zhs": ch_rec,
            "zht": ch_rec,
        }
        if load_ablation_models:
            self.rec_models["ja_paddle"] = RapidOcrLineRecognizer(
                weights_dir / "rec/japan_PP-OCRv4_rec_mobile.onnx",
                weights_dir / "rec/japan_dict.txt",
                use_cuda=use_cuda,
            )
            self.rec_models["zht_ppocrv3"] = RapidOcrLineRecognizer(
                weights_dir / "rec/chinese_cht_PP-OCRv3_rec_mobile.onnx",
                weights_dir / "rec/chinese_cht_dict.txt",
                use_cuda=use_cuda,
            )

    def detect(self, rgb: np.ndarray) -> tuple[list[tuple[int, int, int, int]], list[np.ndarray], list[float]]:
        if self.comic_det is not None:
            boxes, _ = self.comic_det.detect_boxes(rgb)
            polys = [
                np.array([[x1, y1], [x2, y1], [x2, y2], [x1, y2]], dtype=np.float32)
                for x1, y1, x2, y2 in boxes
            ]
            return boxes, polys, [1.0] * len(boxes)

        assert self.rapid_det is not None
        polys, scores = self.rapid_det.detect_polys(rgb)
        boxes: list[tuple[int, int, int, int]] = []
        h, w = rgb.shape[:2]
        for poly in polys:
            xs = poly[:, 0]
            ys = poly[:, 1]
            x1 = max(0, min(w - 1, int(math.floor(float(np.min(xs))))))
            y1 = max(0, min(h - 1, int(math.floor(float(np.min(ys))))))
            x2 = max(x1 + 1, min(w, int(math.ceil(float(np.max(xs))))))
            y2 = max(y1 + 1, min(h, int(math.ceil(float(np.max(ys))))))
            boxes.append((x1, y1, x2, y2))
        return boxes, polys, scores


def compose_seam_strip(
    images: list[Image.Image],
    *,
    band_height: int = 320,
) -> tuple[Image.Image, list[SeamSegment]]:
    """Compose bottom and top edge bands of two vertical-strip images at a common scale."""
    if len(images) != 2:
        raise ValueError("compose_seam_strip requires exactly 2 neighboring images")
    top_img, bot_img = images
    target_w = max(top_img.width, bot_img.width)

    top_band_h = min(band_height, top_img.height)
    top_crop_top = top_img.height - top_band_h
    top_crop = top_img.crop((0, top_crop_top, top_img.width, top_img.height))
    top_scale = target_w / top_img.width
    top_scaled_h = max(1, int(round(top_band_h * top_scale)))
    top_resized = top_crop.resize((target_w, top_scaled_h), Image.Resampling.LANCZOS)

    bot_band_h = min(band_height, bot_img.height)
    bot_crop = bot_img.crop((0, 0, bot_img.width, bot_band_h))
    bot_scale = target_w / bot_img.width
    bot_scaled_h = max(1, int(round(bot_band_h * bot_scale)))
    bot_resized = bot_crop.resize((target_w, bot_scaled_h), Image.Resampling.LANCZOS)

    strip = Image.new("RGB", (target_w, top_scaled_h + bot_scaled_h), (255, 255, 255))
    strip.paste(top_resized, (0, 0))
    strip.paste(bot_resized, (0, top_scaled_h))

    segments = [
        SeamSegment(
            segment_index=0,
            image_id="top",
            source_width=top_img.width,
            source_height=top_img.height,
            crop_top=top_crop_top,
            crop_bottom=top_img.height,
            scale=top_scale,
            offset_y=0.0,
            strip_y_start=0.0,
            strip_y_end=float(top_scaled_h),
        ),
        SeamSegment(
            segment_index=1,
            image_id="bottom",
            source_width=bot_img.width,
            source_height=bot_img.height,
            crop_top=0,
            crop_bottom=bot_band_h,
            scale=bot_scale,
            offset_y=float(top_scaled_h),
            strip_y_start=float(top_scaled_h),
            strip_y_end=float(top_scaled_h + bot_scaled_h),
        ),
    ]
    return strip, segments


def invert_strip_box(
    strip_box: tuple[float, float, float, float],
    segments: list[SeamSegment],
) -> list[tuple[int, NormalizedBox]]:
    """Invert strip box back to source-normalized fragments using docs/OCR_PIPELINE.md."""
    sx1, sy1, sx2, sy2 = strip_box
    fragments: list[tuple[int, NormalizedBox]] = []
    for seg in segments:
        ov_y1 = max(sy1, seg.strip_y_start)
        ov_y2 = min(sy2, seg.strip_y_end)
        if ov_y2 <= ov_y1 + 0.5:
            continue
        # sourceY = cropTop + (stripY - offset) / scale
        src_y1 = seg.crop_top + (ov_y1 - seg.offset_y) / seg.scale
        src_y2 = seg.crop_top + (ov_y2 - seg.offset_y) / seg.scale
        src_x1 = sx1 / seg.scale
        src_x2 = sx2 / seg.scale

        src_x1 = max(0.0, min(float(seg.source_width), src_x1))
        src_x2 = max(src_x1 + 1e-3, min(float(seg.source_width), src_x2))
        src_y1 = max(0.0, min(float(seg.source_height), src_y1))
        src_y2 = max(src_y1 + 1e-3, min(float(seg.source_height), src_y2))

        norm = NormalizedBox(
            x=src_x1 / seg.source_width,
            y=src_y1 / seg.source_height,
            width=(src_x2 - src_x1) / seg.source_width,
            height=(src_y2 - src_y1) / seg.source_height,
        )
        fragments.append((seg.segment_index, norm))
    return fragments


def _rgb_to_hex(rgb_vals: np.ndarray) -> str:
    r, g, b = [max(0, min(255, int(round(float(v))))) for v in rgb_vals[:3]]
    return f"#{r:02X}{g:02X}{b:02X}"


def _max_inscribed_rect(mask: np.ndarray) -> tuple[int, int, int, int] | None:
    """Compute a safe interior rectangle inside an arbitrary bubble mask using distance transform."""
    ys, xs = np.where(mask > 0)
    if len(xs) < 64:
        return None
    dist = cv2.distanceTransform(mask.astype(np.uint8), cv2.DIST_L2, 5)
    max_idx = int(np.argmax(dist))
    cy, cx = divmod(max_idx, mask.shape[1])
    max_r = float(dist[cy, cx])
    if max_r < 8.0:
        return None

    # Start from the inscribed circle's square and expand horizontally/vertically while all pixels stay inside mask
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

    # Shrink by conservative padding so English text never touches bubble borders
    pad_x = max(4, int((x2 - x1) * 0.06))
    pad_y = max(4, int((y2 - y1) * 0.06))
    if (x2 - x1) - 2 * pad_x >= 16 and (y2 - y1) - 2 * pad_y >= 16:
        return (x1 + pad_x, y1 + pad_y, x2 - pad_x, y2 - pad_y)
    return (x1, y1, x2, y2)


def estimate_bubble_interior(
    rgb: np.ndarray,
    text_box: tuple[int, int, int, int],
) -> dict[str, Any]:
    """Estimate safe enclosed speech-bubble interior via local contour & uniformity analysis."""
    h, w = rgb.shape[:2]
    tx1, ty1, tx2, ty2 = [
        max(0, min(w, text_box[0])),
        max(0, min(h, text_box[1])),
        max(0, min(w, text_box[2])),
        max(0, min(h, text_box[3])),
    ]
    if tx2 <= tx1 + 2 or ty2 <= ty1 + 2:
        return {"enclosed": False, "inner_box": None, "fill_hex": None, "ink_hex": None, "contour_box": None}

    # Crop a generous search ROI around the text box so small sub-boxes (e.g. furigana) see full bubble
    pad_w = max(260, int((tx2 - tx1) * 2.5))
    pad_h = max(280, int((ty2 - ty1) * 2.5))
    rx1 = max(0, tx1 - pad_w)
    ry1 = max(0, ty1 - pad_h)
    rx2 = min(w, tx2 + pad_w)
    ry2 = min(h, ty2 + pad_h)
    roi = rgb[ry1:ry2, rx1:rx2]
    roi_gray = cv2.cvtColor(roi, cv2.COLOR_RGB2GRAY)

    # Identify candidate uniform bright or uniform dark bubble interior by masking high-contrast strokes/edges
    # Sample background luminance inside text_box (excluding extreme ink pixels via 75th/25th percentiles)
    t_patch = roi[ty1 - ry1 : ty2 - ry1, tx1 - rx1 : tx2 - rx1]
    t_gray = cv2.cvtColor(t_patch, cv2.COLOR_RGB2GRAY)
    bg_luma = float(np.percentile(t_gray, 80))
    is_light_bubble = bg_luma >= 180.0

    if not is_light_bubble:
        # Check if dark enclosed bubble with white text
        dark_bg = float(np.percentile(t_gray, 20))
        if dark_bg > 50.0:
            return {"enclosed": False, "inner_box": None, "fill_hex": None, "ink_hex": None, "contour_box": None}
        bg_mask = (roi_gray <= 55).astype(np.uint8)
        bg_rgb_ref = np.median(t_patch[t_gray <= 55], axis=0) if np.any(t_gray <= 55) else np.array([15.0, 15.0, 15.0])
        color_dist = np.linalg.norm(roi.astype(np.float32) - bg_rgb_ref[None, None, :], axis=-1)
        uniform_mask = ((color_dist <= 28.0) & (bg_mask > 0)).astype(np.uint8)
    else:
        # Light bubble: interior is near-white and enclosed by dark stroke outline
        light_pixels = t_patch[t_gray >= 210]
        if len(light_pixels) < 10:
            return {"enclosed": False, "inner_box": None, "fill_hex": None, "ink_hex": None, "contour_box": None}
        bg_rgb_ref = np.median(light_pixels, axis=0)
        color_dist = np.linalg.norm(roi.astype(np.float32) - bg_rgb_ref[None, None, :], axis=-1)
        uniform_mask = ((color_dist <= 22.0) & (roi_gray >= 205)).astype(np.uint8)

    # Close thin text glyph strokes inside the bubble without bridging across thick bubble outlines
    # First seal dark outline barriers explicitly so flood-fill / connected components never leak through thin outlines
    if is_light_bubble:
        dark_barriers = (roi_gray < 140).astype(np.uint8)
        # Keep only thick/long barriers (bubble outline) vs small text glyph strokes by removing dark components strictly inside text_box?
        # Simpler: dilate uniform mask slightly? No—close small text holes inside uniform_mask using morphological closing!
        # Wait: morphological closing with 9x9 bridges thin text strokes (2-5px) while we mask out any pixels where dark_barriers form an outer contour!
        kernel_close = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (9, 9))
        filled = cv2.morphologyEx(uniform_mask, cv2.MORPH_CLOSE, kernel_close)
        # Re-apply strong border barrier (eroded/original dark outline pixels outside text_box) so outer outline is respected
        tb_mask = np.zeros_like(filled)
        tb_mask[max(0, ty1 - ry1) : ty2 - ry1, max(0, tx1 - rx1) : tx2 - rx1] = 1
        outline = (roi_gray < 110) & (tb_mask == 0)
        filled[outline] = 0
    else:
        kernel_close = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (9, 9))
        filled = cv2.morphologyEx(uniform_mask, cv2.MORPH_CLOSE, kernel_close)

    # Connected component overlapping the text_box center/interior
    num_labels, labels, stats, _ = cv2.connectedComponentsWithStats(filled, connectivity=8)
    local_tx1, local_ty1 = tx1 - rx1, ty1 - ry1
    local_tx2, local_ty2 = tx2 - rx1, ty2 - ry1
    tb_labels = labels[local_ty1:local_ty2, local_tx1:local_tx2]
    nonzero = tb_labels[tb_labels > 0]
    if len(nonzero) == 0:
        return {"enclosed": False, "inner_box": None, "fill_hex": None, "ink_hex": None, "contour_box": None}
    vals, counts = np.unique(nonzero, return_counts=True)
    comp_id = int(vals[int(np.argmax(counts))])
    comp_area = int(stats[comp_id, cv2.CC_STAT_AREA])
    cx, cy, cw, ch = [int(stats[comp_id, k]) for k in (cv2.CC_STAT_LEFT, cv2.CC_STAT_TOP, cv2.CC_STAT_WIDTH, cv2.CC_STAT_HEIGHT)]

    # Reject if component hits ROI boundary or looks like an entire panel / background (>60% of full image)
    if comp_area > 0.55 * w * h:
        return {"enclosed": False, "inner_box": None, "fill_hex": None, "ink_hex": None, "contour_box": None}
    if (cx == 0 and rx1 == 0) or (cy == 0 and ry1 == 0) or (cx + cw >= roi.shape[1] and rx2 == w) or (cy + ch >= roi.shape[0] and ry2 == h):
        # Might be an open page background rather than an enclosed speech bubble!
        return {"enclosed": False, "inner_box": None, "fill_hex": None, "ink_hex": None, "contour_box": None}

    comp_mask = (labels == comp_id).astype(np.uint8)
    # Check that the component perimeter actually has a contrasting border around most of its boundary
    dilated = cv2.dilate(comp_mask, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (5, 5)))
    ring = (dilated - comp_mask) > 0
    if not np.any(ring):
        return {"enclosed": False, "inner_box": None, "fill_hex": None, "ink_hex": None, "contour_box": None}
    ring_gray = roi_gray[ring]
    if is_light_bubble:
        border_ratio = float(np.mean(ring_gray < 150))
    else:
        border_ratio = float(np.mean(ring_gray > 140))
    if border_ratio < 0.60:
        return {"enclosed": False, "inner_box": None, "fill_hex": None, "ink_hex": None, "contour_box": None}

    # Check interior non-text color uniformity (reject gradients/textures)
    comp_bg_mask = (comp_mask > 0) & (uniform_mask > 0)
    if np.sum(comp_bg_mask) < 50:
        return {"enclosed": False, "inner_box": None, "fill_hex": None, "ink_hex": None, "contour_box": None}
    comp_std = float(np.mean(np.std(roi[comp_bg_mask], axis=0)))
    if comp_std > 16.0:
        return {"enclosed": False, "inner_box": None, "fill_hex": None, "ink_hex": None, "contour_box": None}

    # Exclude thin tail protrusions by eroding comp_mask before finding inner_box
    erode_k = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (11, 11))
    core_mask = cv2.erode(comp_mask, erode_k)
    if np.sum(core_mask) < 64:
        core_mask = comp_mask

    local_inner = _max_inscribed_rect(core_mask)
    if local_inner is None:
        return {"enclosed": False, "inner_box": None, "fill_hex": None, "ink_hex": None, "contour_box": None}

    ix1, iy1, ix2, iy2 = (
        rx1 + local_inner[0],
        ry1 + local_inner[1],
        rx1 + local_inner[2],
        ry1 + local_inner[3],
    )
    contour_box = (rx1 + cx, ry1 + cy, rx1 + cx + cw, ry1 + cy + ch)
    fill_rgb = np.median(roi[comp_bg_mask], axis=0)
    fill_hex = _rgb_to_hex(fill_rgb)
    ink_hex = "#111111" if float(np.mean(fill_rgb)) >= 128.0 else "#FFFFFF"

    return {
        "enclosed": True,
        "inner_box": (ix1, iy1, ix2, iy2),
        "contour_box": contour_box,
        "fill_hex": fill_hex,
        "ink_hex": ink_hex,
        "border_ratio": round(border_ratio, 3),
        "interior_std": round(comp_std, 3),
    }


def _wrap_words_to_width(
    draw: ImageDraw.ImageDraw,
    text: str,
    font: ImageFont.FreeTypeFont | ImageFont.ImageFont,
    max_width: int,
) -> list[str] | None:
    """Wrap words to fit max_width; returns None if a single word cannot fit."""
    words = text.split()
    if not words:
        return [""]
    lines: list[str] = []
    current = ""
    for word in words:
        candidate = word if not current else f"{current} {word}"
        bbox = draw.textbbox((0, 0), candidate, font=font)
        if (bbox[2] - bbox[0]) <= max_width:
            current = candidate
            continue
        if current:
            lines.append(current)
            current = ""
        # Check single word width; hyphenate if needed
        wb = draw.textbbox((0, 0), word, font=font)
        if (wb[2] - wb[0]) <= max_width:
            current = word
        else:
            # Try hyphenating long token; fail if even 2 chars don't fit
            chunk = ""
            for ch in word:
                test = chunk + ch + "-"
                tb = draw.textbbox((0, 0), test, font=font)
                if (tb[2] - tb[0]) <= max_width:
                    chunk += ch
                else:
                    if not chunk:
                        return None
                    lines.append(chunk + "-")
                    chunk = ch
            current = chunk
    if current:
        lines.append(current)
    return lines


def fit_english_layout(
    text: str,
    inner_box: tuple[int, int, int, int] | None,
    text_box: tuple[int, int, int, int],
    image_size: tuple[int, int],
    *,
    min_font_size: int = 12,
    max_font_size: int = 26,
) -> dict[str, Any]:
    """Measure bundled/system font, wrap at word boundaries, and fit or fall back to caption."""
    probe_img = Image.new("RGB", (8, 8))
    draw = ImageDraw.Draw(probe_img)
    img_w, img_h = image_size

    if inner_box is not None:
        bx1, by1, bx2, by2 = inner_box
        avail_w = max(1, (bx2 - bx1) - 10)
        avail_h = max(1, (by2 - by1) - 8)

        lo, hi = min_font_size, max_font_size
        best: tuple[int, list[str], int] | None = None
        while lo <= hi:
            mid = (lo + hi) // 2
            font = _resolve_english_font(mid)
            lines = _wrap_words_to_width(draw, text, font, avail_w)
            if lines is not None:
                line_h = int(round(mid * 1.25))
                total_h = len(lines) * line_h
                if total_h <= avail_h:
                    best = (mid, lines, line_h)
                    lo = mid + 1
                    continue
            hi = mid - 1

        if best is not None:
            font_size, lines, line_h = best
            return {
                "mode": "bubble",
                "font_size": font_size,
                "lines": lines,
                "line_height": line_h,
                "draw_box": inner_box,
                "caption_box": None,
            }

    # Overflow or uncertain interior -> adjacent readable caption within image bounds
    cap_font_size = max(min_font_size, 14)
    font = _resolve_english_font(cap_font_size)
    cap_max_w = min(max(180, (text_box[2] - text_box[0]) + 100), img_w - 20)
    lines = _wrap_words_to_width(draw, text, font, cap_max_w - 16) or [text]
    line_h = int(round(cap_font_size * 1.25))
    max_line_w = max((draw.textbbox((0, 0), ln, font=font)[2] - draw.textbbox((0, 0), ln, font=font)[0]) for ln in lines)
    cap_w = min(img_w - 16, max_line_w + 18)
    cap_h = len(lines) * line_h + 12

    tx1, ty1, tx2, ty2 = text_box
    cx1 = max(8, min(img_w - cap_w - 8, (tx1 + tx2) // 2 - cap_w // 2))
    # Prefer placing directly below text_box, or above if near bottom edge
    if ty2 + 8 + cap_h <= img_h - 8:
        cy1 = ty2 + 8
    elif ty1 - 8 - cap_h >= 8:
        cy1 = ty1 - 8 - cap_h
    else:
        cy1 = max(8, min(img_h - cap_h - 8, ty2 + 4))

    cap_box = (cx1, cy1, cx1 + cap_w, cy1 + cap_h)
    return {
        "mode": "caption",
        "font_size": cap_font_size,
        "lines": lines,
        "line_height": line_h,
        "draw_box": cap_box,
        "caption_box": cap_box,
    }


def render_preview_in_memory(
    image: Image.Image,
    placements: list[dict[str, Any]],
    translations: dict[str, str],
) -> Image.Image:
    """Render translated English overlays strictly in memory, preserving missing lines and art."""
    out = image.copy().convert("RGB")
    if not placements:
        return out
    draw = ImageDraw.Draw(out)

    for item in placements:
        gid = item["group_id"]
        english = translations.get(gid)
        if not english or not english.strip():
            # Preserve original pixels when translation is missing or failed
            continue

        enclosed = bool(item.get("enclosed", False))
        inner_box = item.get("inner_box")
        text_box = item["text_box"]
        layout = item.get("layout") or fit_english_layout(
            english, inner_box if enclosed else None, text_box, out.size
        )
        font = _resolve_english_font(layout["font_size"])
        lines: list[str] = layout["lines"]
        line_h: int = layout["line_height"]

        if layout["mode"] == "bubble" and enclosed and inner_box is not None:
            ix1, iy1, ix2, iy2 = inner_box
            fill_hex = item.get("fill_hex") or "#FFFFFF"
            ink_hex = item.get("ink_hex") or "#111111"
            draw.rounded_rectangle((ix1, iy1, ix2, iy2), radius=10, fill=fill_hex)
            total_h = len(lines) * line_h
            start_y = iy1 + max(0, ((iy2 - iy1) - total_h) // 2)
            for idx, ln in enumerate(lines):
                lb = draw.textbbox((0, 0), ln, font=font)
                lw = lb[2] - lb[0]
                lx = ix1 + max(0, ((ix2 - ix1) - lw) // 2)
                ly = start_y + idx * line_h
                draw.text((lx, ly), ln, font=font, fill=ink_hex)
        else:
            # Caption mode (narrow overflow or uncertain/ART region): never erase source artwork
            cx1, cy1, cx2, cy2 = layout["caption_box"]
            draw.rounded_rectangle(
                (cx1, cy1, cx2, cy2),
                radius=6,
                fill=(20, 22, 28),
                outline=(235, 235, 240),
                width=2,
            )
            for idx, ln in enumerate(lines):
                lx = cx1 + 9
                ly = cy1 + 6 + idx * line_h
                draw.text((lx, ly), ln, font=font, fill=(250, 250, 250))
    return out


def _box_iou(a: tuple[int, int, int, int], b: tuple[int, int, int, int]) -> float:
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


def compute_detection_metrics(
    pred_boxes: list[tuple[int, int, int, int]],
    gt_boxes: list[tuple[int, int, int, int]],
    iou_threshold: float = 0.5,
) -> dict[str, Any]:
    """One-to-one greedy matching at IoU >= threshold for precision and recall."""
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


def normalize_ocr_text(text: str) -> str:
    """Apply Unicode NFC + whitespace normalization per docs/TESTING.md."""
    nfc = unicodedata.normalize("NFC", text)
    return "".join(nfc.split())


def compute_cer(pred_text: str, ref_text: str) -> float:
    """Character Error Rate = Levenshtein edit distance / reference chars."""
    p = normalize_ocr_text(pred_text)
    r = normalize_ocr_text(ref_text)
    if not r:
        return 0.0 if not p else 1.0
    dp = list(range(len(r) + 1))
    for i, ch_p in enumerate(p, start=1):
        prev = dp[0]
        dp[0] = i
        for j, ch_r in enumerate(r, start=1):
            cur = dp[j]
            cost = 0 if ch_p == ch_r else 1
            dp[j] = min(dp[j] + 1, dp[j - 1] + 1, prev + cost)
            prev = cur
    return dp[-1] / len(r)


def _detect_tiled(
    bundle: ModelBundle,
    rgb: np.ndarray,
    *,
    tile_height: int = TILE_HEIGHT,
    overlap: int = TILE_OVERLAP,
) -> list[dict[str, Any]]:
    """Run text detection over 1400px vertical windows with 250px overlap and deduplicate across tiles."""
    h, _ = rgb.shape[:2]
    if h <= tile_height:
        boxes, polys, scores = bundle.detect(rgb)
        return [{"box": b, "poly": p, "score": s, "tile_idx": 0} for b, p, s in zip(boxes, polys, scores)]

    step = max(1, tile_height - overlap)
    raw_dets: list[dict[str, Any]] = []
    y = 0
    tile_idx = 0
    while y < h:
        y_end = min(h, y + tile_height)
        tile_rgb = rgb[y:y_end, :]
        boxes, polys, scores = bundle.detect(tile_rgb)
        for b, p, s in zip(boxes, polys, scores):
            gb = (b[0], b[1] + y, b[2], b[3] + y)
            gp = p.copy()
            gp[:, 1] += y
            raw_dets.append({"box": gb, "poly": gp, "score": s, "tile_idx": tile_idx})
        if y_end == h:
            break
        y += step
        tile_idx += 1

    # Deduplicate / merge detections ONLY across distinct tiles in overlap regions
    merged: list[dict[str, Any]] = []
    for det in sorted(raw_dets, key=lambda d: (d["box"][1], d["box"][0])):
        bx1, by1, bx2, by2 = det["box"]
        placed = False
        for existing in merged:
            if existing["tile_idx"] == det["tile_idx"]:
                continue
            ex1, ey1, ex2, ey2 = existing["box"]
            ix1 = max(bx1, ex1)
            iy1 = max(by1, ey1)
            ix2 = min(bx2, ex2)
            iy2 = min(by2, ey2)
            if ix2 > ix1 and iy2 > iy1:
                inter = (ix2 - ix1) * (iy2 - iy1)
                min_area = max(1, min((bx2 - bx1) * (by2 - by1), (ex2 - ex1) * (ey2 - ey1)))
                if inter / min_area >= 0.4:
                    existing["box"] = (min(bx1, ex1), min(by1, ey1), max(bx2, ex2), max(by2, ey2))
                    existing["score"] = max(existing["score"], det["score"])
                    placed = True
                    break
            # Check vertical boundary continuity across adjacent tiles at seam
            x_overlap = max(0, min(bx2, ex2) - max(bx1, ex1))
            min_w = max(1, min(bx2 - bx1, ex2 - ex1))
            if x_overlap / min_w >= 0.6 and 0 <= (by1 - ey2) <= 12:
                existing["box"] = (min(bx1, ex1), min(by1, ey1), max(bx2, ex2), max(by2, ey2))
                placed = True
                break
        if not placed:
            merged.append(det)
    return merged


def _split_multiline_crop(crop_rgb: np.ndarray) -> list[np.ndarray]:
    """Split a multi-line horizontal block crop into individual lines along whitespace valleys."""
    ch, cw = crop_rgb.shape[:2]
    if ch < 58:
        return [crop_rgb]
    gray = cv2.cvtColor(crop_rgb, cv2.COLOR_RGB2GRAY)
    # Contrast-adaptive foreground strokes (works for both dark-on-light and light-on-dark)
    bg_est = float(np.median(gray))
    if bg_est >= 128.0:
        fg = (gray < max(80, bg_est - 45)).astype(np.uint8)
    else:
        fg = (gray > min(180, bg_est + 45)).astype(np.uint8)
    row_sum = np.sum(fg, axis=1)
    active = row_sum >= max(2, int(cw * 0.015))

    bands: list[tuple[int, int]] = []
    in_band = False
    start = 0
    for y_idx, val in enumerate(active):
        if val and not in_band:
            start = y_idx
            in_band = True
        elif not val and in_band:
            if y_idx - start >= 12:
                bands.append((start, y_idx))
            in_band = False
    if in_band and (ch - start) >= 12:
        bands.append((start, ch))

    if len(bands) < 2:
        return [crop_rgb]

    # Merge bands separated by <= 2px gaps (e.g., broken Korean/Chinese diacritics/ascenders)
    merged_bands: list[tuple[int, int]] = [bands[0]]
    for b_start, b_end in bands[1:]:
        prev_s, prev_e = merged_bands[-1]
        if b_start - prev_e <= 2:
            merged_bands[-1] = (prev_s, b_end)
        else:
            merged_bands.append((b_start, b_end))

    if len(merged_bands) < 2:
        return [crop_rgb]

    lines: list[np.ndarray] = []
    for idx, (bs, be) in enumerate(merged_bands):
        pad_top = bs if idx == 0 else max(0, (merged_bands[idx - 1][1] + bs) // 2)
        pad_bot = be if idx == len(merged_bands) - 1 else min(ch, (be + merged_bands[idx + 1][0]) // 2)
        pad_top = max(0, min(bs - 2 if bs >= 2 else 0, pad_top))
        pad_bot = min(ch, max(be + 2 if be + 2 <= ch else ch, pad_bot))
        lines.append(crop_rgb[pad_top:pad_bot, :])
    return lines


def _recognize_group(
    bundle: ModelBundle,
    rgb: np.ndarray,
    group_dets: list[dict[str, Any]],
    script: str,
    vertical: bool,
) -> tuple[str, float | None, list[str]]:
    """Recognize text for one grouped bubble or region, returning (text, confidence, alt_texts)."""
    x1 = min(d["box"][0] for d in group_dets)
    y1 = min(d["box"][1] for d in group_dets)
    x2 = max(d["box"][2] for d in group_dets)
    y2 = max(d["box"][3] for d in group_dets)
    pad = 6
    h, w = rgb.shape[:2]
    crop = rgb[max(0, y1 - pad) : min(h, y2 + pad), max(0, x1 - pad) : min(w, x2 + pad)]

    if script == "ja":
        # Primary: Manga-OCR on the full bubble text region (handles vertical + furigana naturally)
        ja_text = bundle.manga_ocr.recognize_one(crop, max_length=80)
        return ja_text, None, []

    rec_key = script if script in bundle.rec_models else "zhs"
    rec = bundle.rec_models[rec_key]

    # Sort lines top-to-bottom (or right-to-left if vertical)
    ordered = sorted(
        group_dets,
        key=lambda d: (-((d["box"][0] + d["box"][2]) / 2.0), d["box"][1]) if vertical else (d["box"][1], d["box"][0]),
    )
    line_crops: list[np.ndarray] = []
    for d in ordered:
        lx1, ly1, lx2, ly2 = d["box"]
        lc = rgb[max(0, ly1 - 2) : min(h, ly2 + 2), max(0, lx1 - 2) : min(w, lx2 + 2)]
        if vertical and lc.shape[0] > lc.shape[1] * 1.4:
            lc = np.rot90(lc, k=1)
            line_crops.append(lc)
        else:
            line_crops.extend(_split_multiline_crop(lc))

    preds = rec.recognize(line_crops)
    texts = [p[0].strip() for p in preds if p[0].strip()]
    scores = [p[1] for p in preds if p[0].strip()]
    avg_conf = float(sum(scores) / len(scores)) if scores else 0.0
    joined = " ".join(texts) if script == "ko" else "".join(texts)
    return joined, round(avg_conf, 4), texts


def _box_containment_ratio(inner: tuple[int, int, int, int], outer: tuple[int, int, int, int]) -> float:
    ix1 = max(inner[0], outer[0])
    iy1 = max(inner[1], outer[1])
    ix2 = min(inner[2], outer[2])
    iy2 = min(inner[3], outer[3])
    if ix2 <= ix1 or iy2 <= iy1:
        return 0.0
    inter = float((ix2 - ix1) * (iy2 - iy1))
    inner_area = float(max(1, (inner[2] - inner[0]) * (inner[3] - inner[1])))
    return inter / inner_area


def _group_detections_for_image(
    rgb: np.ndarray,
    dets: list[dict[str, Any]],
    reading_direction: str,
    script: str,
) -> list[dict[str, Any]]:
    """Associate text detections by shared enclosed bubble interior without merging neighbors."""
    h, w = rgb.shape[:2]
    enriched: list[dict[str, Any]] = []
    for d in dets:
        est = estimate_bubble_interior(rgb, d["box"])
        enriched.append({**d, **est})

    # Process larger detections first so parent text columns define bubble contours before small furigana fragments
    enriched.sort(
        key=lambda it: -((it["box"][2] - it["box"][0]) * (it["box"][3] - it["box"][1]))
    )

    groups: list[dict[str, Any]] = []
    for item in enriched:
        placed = False
        if item["enclosed"] and item["contour_box"] is not None:
            for grp in groups:
                if not grp["enclosed"] or grp["contour_box"] is None:
                    continue
                if (
                    _box_iou(item["contour_box"], grp["contour_box"]) >= 0.70
                    or _box_containment_ratio(item["box"], grp["contour_box"]) >= 0.75
                ):
                    grp["dets"].append(item)
                    placed = True
                    break
        if not placed:
            groups.append(
                {
                    "dets": [item],
                    "enclosed": item["enclosed"],
                    "inner_box": item["inner_box"],
                    "contour_box": item["contour_box"],
                    "fill_hex": item["fill_hex"],
                    "ink_hex": item["ink_hex"],
                }
            )

    # Compute combined text_box and reading order
    for grp in groups:
        xs1 = [d["box"][0] for d in grp["dets"]]
        ys1 = [d["box"][1] for d in grp["dets"]]
        xs2 = [d["box"][2] for d in grp["dets"]]
        ys2 = [d["box"][3] for d in grp["dets"]]
        tb = (min(xs1), min(ys1), max(xs2), max(ys2))
        grp["text_box"] = tb
        grp["vertical"] = (script == "ja") or ((tb[3] - tb[1]) > (tb[2] - tb[0]) * 1.4)

    if reading_direction == "rtl":
        # Two-column / panel-band RTL ordering: right side before left side, top-to-bottom within band
        groups.sort(
            key=lambda g: (
                0 if (g["text_box"][0] + g["text_box"][2]) / 2.0 >= w * 0.5 else 1,
                g["text_box"][1],
                -g["text_box"][0],
            )
        )
    elif reading_direction == "vertical-strip":
        groups.sort(key=lambda g: (g["text_box"][1], g["text_box"][0]))
    else:
        groups.sort(
            key=lambda g: (
                int(g["text_box"][1] // max(1, h // 2)),
                g["text_box"][0],
                g["text_box"][1],
            )
        )
    return groups


def _translate_via_openai_compatible(
    lines: list[dict[str, str]],
    source_lang: str,
    endpoint: dict[str, Any] | str,
) -> tuple[dict[str, str], dict[str, dict[str, str]]]:
    """Send ONLY ordered dialogue IDs and source text to an OpenAI-compatible /chat/completions server."""
    if not lines:
        return {}, {}

    if isinstance(endpoint, str):
        base_url = endpoint.rstrip("/")
        model = "local-model"
        api_key = ""
        timeout_s = 30.0
    else:
        base_url = str(endpoint["base_url"]).rstrip("/")
        model = str(endpoint.get("model") or "local-model")
        api_key = str(endpoint.get("api_key") or "")
        timeout_s = float(endpoint.get("timeout_s", 30.0))

    parsed_url = httpx.URL(base_url)
    path = parsed_url.path.rstrip("/")
    if path.endswith("/chat/completions"):
        url = base_url
    elif not path:
        url = f"{base_url}/v1/chat/completions"
    else:
        url = f"{base_url}/chat/completions"
    headers = {"Content-Type": "application/json"}
    if api_key:
        headers["Authorization"] = f"Bearer {api_key}"

    request_payload = {
        "model": model,
        "temperature": 0.2,
        "messages": [
            {
                "role": "system",
                "content": (
                    "Translate each manga dialogue entry from "
                    f"{source_lang} to natural English. "
                    "Return JSON object {\"lines\": [{\"id\": ..., \"text\": ...}]} preserving IDs."
                ),
            },
            {
                "role": "user",
                "content": json.dumps({"lines": lines}, ensure_ascii=False),
            },
        ],
    }

    with httpx.Client(timeout=timeout_s, follow_redirects=False) as client:
        resp = client.post(url, headers=headers, json=request_payload)
        resp.raise_for_status()
        body = resp.json()

    content = body["choices"][0]["message"]["content"].strip()
    if content.startswith("<think>"):
        end_think = content.find("</think>")
        if end_think != -1:
            content = content[end_think + len("</think>") :].strip()
    if content.startswith("```"):
        fence_lines = content.splitlines()
        if len(fence_lines) >= 2 and fence_lines[-1].strip().startswith("```"):
            content = "\n".join(fence_lines[1:-1]).strip()
    parsed = json.loads(content)
    requested_ids = {ln["id"] for ln in lines}
    translations: dict[str, str] = {}
    states: dict[str, dict[str, str]] = {}
    seen_ids: set[str] = set()

    for item in parsed.get("lines", []):
        if not isinstance(item, dict):
            continue
        lid = item.get("id")
        txt = item.get("text")
        if not isinstance(lid, str) or lid not in requested_ids:
            continue
        if lid in seen_ids:
            translations.pop(lid, None)
            states[lid] = {"status": "invalid", "provider_model": model}
            continue
        seen_ids.add(lid)
        if isinstance(txt, str) and txt.strip():
            translations[lid] = txt.strip()
            states[lid] = {"status": "translated", "provider_model": model}
        else:
            states[lid] = {"status": "invalid", "provider_model": model}

    for lid in requested_ids:
        if lid not in states:
            states[lid] = {"status": "missing", "provider_model": model}
    return translations, states


def process_sample_page_only(
    image_asset: ImageAsset,
    device: str = "cpu",
    endpoint: str | dict[str, Any] | None = None,
    *,
    bundle: ModelBundle | None = None,
    reading_direction: str = "vertical-strip",
    language: str = "ko",
) -> dict[str, Any]:
    """Process exactly one ImageAsset in page-only mode without loading neighbors."""
    img = decode_image_in_memory(image_asset.path)
    rgb = np.asarray(img)
    if bundle is not None:
        dets = _detect_tiled(bundle, rgb)
        groups = _group_detections_for_image(rgb, dets, reading_direction, language)
    else:
        # Lightweight contour-only mode when called in isolation unit test without weights
        groups = [
            {
                "text_box": r.text_box.to_pixels(image_asset.width, image_asset.height),
                "enclosed": r.enclosed,
                "inner_box": r.safe_area.to_pixels(image_asset.width, image_asset.height) if r.safe_area else None,
                "source_text": r.source_text,
            }
            for r in image_asset.regions
        ]
    return {"image_id": image_asset.image_id, "groups": groups, "device": device, "endpoint": endpoint}


def process_sample(
    sample: SampleFixture,
    device: str,
    endpoint: str | dict[str, Any] | None,
    *,
    bundle: ModelBundle | None = None,
    simulate_cuda_unavailable: bool = False,
    detector_kind: str = "rapidocr",
    translation_override: dict[str, str] | None = None,
) -> dict[str, Any]:
    """Process one Phase 0 SampleFixture end-to-end strictly in memory."""
    t_start = time.perf_counter()
    if bundle is None:
        bundle = ModelBundle(
            device=device,
            simulate_cuda_unavailable=simulate_cuda_unavailable,
            detector_kind=detector_kind,
        )

    # 1. Decode upright in memory
    t_dec0 = time.perf_counter()
    decoded_images = [decode_image_in_memory(img_asset.path) for img_asset in sample.images]
    decode_ms = (time.perf_counter() - t_dec0) * 1000.0

    t_det0 = time.perf_counter()
    ocr_ms_accum = 0.0

    logical_groups: list[dict[str, Any]] = []
    per_image_placements: list[list[dict[str, Any]]] = [[] for _ in decoded_images]
    per_image_pred_boxes: list[list[tuple[int, tuple[int, int, int, int]]]] = [[] for _ in decoded_images]

    # Cross-file SEAM path (2 images in vertical-strip mode)
    if sample.fixture_id == "SEAM" and len(decoded_images) == 2:
        strip_img, segments = compose_seam_strip(decoded_images, band_height=340)
        strip_rgb = np.asarray(strip_img)
        dets = _detect_tiled(bundle, strip_rgb)
        groups = _group_detections_for_image(strip_rgb, dets, sample.reading_direction, sample.language)

        det_end = time.perf_counter()
        detect_ms = (det_end - t_det0) * 1000.0

        for idx, grp in enumerate(groups, start=1):
            lg_idx = len(logical_groups)
            gid = f"pred-g{idx}"
            t_o0 = time.perf_counter()
            src_txt, conf, _ = _recognize_group(
                bundle, strip_rgb, grp["dets"], sample.language, grp["vertical"]
            )
            ocr_ms_accum += (time.perf_counter() - t_o0) * 1000.0

            tb = grp["text_box"]
            frags = invert_strip_box(tb, segments)
            inner_frags = (
                dict(invert_strip_box(grp["inner_box"], segments))
                if grp["inner_box"] is not None
                else {}
            )
            frag_records = []
            for seg_idx, norm_tb in frags:
                asset = sample.images[seg_idx]
                px_tb = norm_tb.to_pixels(asset.width, asset.height)
                per_image_pred_boxes[seg_idx].append((lg_idx, px_tb))
                px_inner = (
                    inner_frags[seg_idx].to_pixels(asset.width, asset.height)
                    if seg_idx in inner_frags
                    else None
                )
                placement = {
                    "group_id": gid,
                    "text_box": px_tb,
                    "inner_box": px_inner,
                    "enclosed": grp["enclosed"],
                    "fill_hex": grp["fill_hex"],
                    "ink_hex": grp["ink_hex"],
                }
                per_image_placements[seg_idx].append(placement)
                frag_records.append({"image_id": asset.image_id, "text_box": px_tb})

            logical_groups.append(
                {
                    "group_id": gid,
                    "order": idx,
                    "script": sample.language,
                    "enclosed": grp["enclosed"],
                    "source_text": src_txt,
                    "confidence": conf,
                    "image_fragments": frag_records,
                }
            )
    else:
        detect_ms = 0.0
        for img_idx, (img_asset, pil_img) in enumerate(zip(sample.images, decoded_images)):
            rgb = np.asarray(pil_img)
            td0 = time.perf_counter()
            dets = _detect_tiled(bundle, rgb)
            groups = _group_detections_for_image(
                rgb, dets, sample.reading_direction, sample.language
            )
            detect_ms += (time.perf_counter() - td0) * 1000.0

            for idx, grp in enumerate(groups, start=1):
                lg_idx = len(logical_groups)
                gid = f"pred-g{lg_idx + 1}"
                t_o0 = time.perf_counter()
                src_txt, conf, _ = _recognize_group(
                    bundle, rgb, grp["dets"], sample.language, grp["vertical"]
                )
                ocr_ms_accum += (time.perf_counter() - t_o0) * 1000.0

                tb = grp["text_box"]
                per_image_pred_boxes[img_idx].append((lg_idx, tb))
                placement = {
                    "group_id": gid,
                    "text_box": tb,
                    "inner_box": grp["inner_box"],
                    "enclosed": grp["enclosed"],
                    "fill_hex": grp["fill_hex"],
                    "ink_hex": grp["ink_hex"],
                }
                per_image_placements[img_idx].append(placement)
                logical_groups.append(
                    {
                        "group_id": gid,
                        "order": lg_idx + 1,
                        "script": sample.language,
                        "enclosed": grp["enclosed"],
                        "source_text": src_txt,
                        "confidence": conf,
                        "text_box": tb,
                        "inner_box": grp["inner_box"],
                        "image_fragments": [{"image_id": img_asset.image_id, "text_box": tb}],
                    }
                )

    # 3. Translation (OpenAI-compatible endpoint if provided, or expected_english baseline / override)
    t_tr0 = time.perf_counter()
    translations: dict[str, str] = {}
    translation_states: dict[str, dict[str, str]] = {}

    if translation_override is not None:
        translations = dict(translation_override)
        for lg in logical_groups:
            gid = lg["group_id"]
            translation_states[gid] = {
                "status": "translated" if gid in translations else "missing",
                "provider_model": "override",
            }
    elif endpoint is not None and logical_groups:
        req_lines = [{"id": lg["group_id"], "text": lg["source_text"]} for lg in logical_groups]
        translations, translation_states = _translate_via_openai_compatible(
            req_lines, sample.language, endpoint
        )
    else:
        # Local offline dry-run typesetting check using reviewed reference English mapped by order
        for idx, lg in enumerate(logical_groups):
            gid = lg["group_id"]
            if idx < len(sample.groups):
                translations[gid] = sample.groups[idx].expected_english
                translation_states[gid] = {"status": "reference_dry_run", "provider_model": "none"}
            else:
                translation_states[gid] = {"status": "missing", "provider_model": "none"}
    translate_ms = (time.perf_counter() - t_tr0) * 1000.0

    # 4. In-memory rendering & layout validation
    t_ren0 = time.perf_counter()
    rendered_images: list[Image.Image] = []
    layouts: dict[str, dict[str, Any]] = {}
    for pil_img, placements in zip(decoded_images, per_image_placements):
        for p in placements:
            gid = p["group_id"]
            en = translations.get(gid)
            if en:
                lay = fit_english_layout(
                    en, p["inner_box"] if p["enclosed"] else None, p["text_box"], pil_img.size
                )
                p["layout"] = lay
                layouts[gid] = lay
        rendered_images.append(render_preview_in_memory(pil_img, placements, translations))
    render_ms = (time.perf_counter() - t_ren0) * 1000.0

    # 5. Compute Phase 0 metrics against manifest ground truth
    gt_boxes_all: list[tuple[int, int, int, int]] = []
    pred_boxes_all: list[tuple[int, int, int, int]] = []
    pred_box_to_lg_idx: list[int] = []
    gt_boxes_by_idx: list[str] = []
    for img_idx, img_asset in enumerate(sample.images):
        offset_y = img_idx * 10000  # isolate box matching per image
        for r in img_asset.regions:
            bx1, by1, bx2, by2 = r.text_box.to_pixels(img_asset.width, img_asset.height)
            gt_boxes_all.append((bx1, by1 + offset_y, bx2, by2 + offset_y))
            gt_boxes_by_idx.append(r.group_id)
        for lg_idx, pb in per_image_pred_boxes[img_idx]:
            pred_boxes_all.append((pb[0], pb[1] + offset_y, pb[2], pb[3] + offset_y))
            pred_box_to_lg_idx.append(lg_idx)

    det_metrics = compute_detection_metrics(pred_boxes_all, gt_boxes_all, iou_threshold=0.5)
    # Map matched group indices via IoU (falls back to order index when 1-to-1)
    gt_id_to_pred_idx: dict[str, int] = {}
    for pred_i, gt_i, _iou in det_metrics["matches"]:
        if gt_i < len(gt_boxes_by_idx) and pred_i < len(pred_box_to_lg_idx):
            gid_gt = gt_boxes_by_idx[gt_i]
            if gid_gt not in gt_id_to_pred_idx:
                gt_id_to_pred_idx[gid_gt] = pred_box_to_lg_idx[pred_i]

    cer_values: list[float] = []
    group_comparisons: list[dict[str, Any]] = []
    for gt_grp in sample.groups:
        p_idx = gt_id_to_pred_idx.get(gt_grp.group_id)
        pred_txt = (
            logical_groups[p_idx]["source_text"]
            if p_idx is not None and p_idx < len(logical_groups)
            else ""
        )
        cer = compute_cer(pred_txt, gt_grp.source_text)
        cer_values.append(cer)
        group_comparisons.append(
            {
                "gt_group_id": gt_grp.group_id,
                "reference_text": gt_grp.source_text,
                "ocr_text": pred_txt,
                "cer": round(cer, 4),
            }
        )

    total_ms = (time.perf_counter() - t_start) * 1000.0
    return {
        "sample_id": sample.sample_id,
        "fixture_id": sample.fixture_id,
        "status": "ok",
        "effective_device": bundle.accel.effective_device,
        "accelerator_fallback": bundle.accel.fallback,
        "providers": (
            bundle.comic_det.active_providers
            if bundle.comic_det is not None
            else (bundle.rapid_det.active_providers if bundle.rapid_det is not None else [])
        ),
        "logical_groups": logical_groups,
        "expected_group_count": len(sample.groups),
        "grouping_error_count": abs(len(logical_groups) - len(sample.groups)),
        "detection_metrics": det_metrics,
        "mean_cer": round(sum(cer_values) / len(cer_values), 4) if cer_values else 0.0,
        "group_comparisons": group_comparisons,
        "translation_states": translation_states,
        "layouts": layouts,
        "rendered_images": rendered_images,
        "timings_ms": {
            "decode": round(decode_ms, 2),
            "detect_segment": round(detect_ms, 2),
            "ocr": round(ocr_ms_accum, 2),
            "translate": round(translate_ms, 2),
            "render": round(render_ms, 2),
            "total": round(total_ms, 2),
        },
    }
