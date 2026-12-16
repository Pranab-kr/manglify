"""Offline ONNX Runtime OCR pipeline with script detection, orientation cls, and CPU fallback."""

from __future__ import annotations

import math
import os
import site
import sys
import threading
import unicodedata
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Literal

import cv2
import numpy as np
import onnxruntime as ort
from PIL import Image

from app.pipeline import InferenceCancelledError
from app.pipeline.association import GroupedRegion, group_detections, normalize_pixel_box
from app.pipeline.cleaner import compute_bubble_cleaning, generate_cropped_inpaint_patch
from app.pipeline.detector import RapidOcrDetector, detect_text_regions
from app.pipeline.segmenter import detect_panels
from app.prepare import MissingWeightsError, verify_prepared_weights
from app.schemas import BubbleKind, DetectedLanguage, OcrOptions
from app.settings import DEFAULT_WEIGHTS_DIR

# Characters strongly indicative of Chinese prose rather than shared CJK kanji.
_ZH_EXCLUSIVE_CHARS = frozenset(
    "这们吗呢么没谁哪怎为说话请谢错开门书龙东听边习过个还从里让给着找把它她您啥咱嘛啦呀啊哦"
    "這們嗎呢麼沒誰哪為說話請謝錯來學邊聽個還從裡裏讓給著"
)


@dataclass(frozen=True)
class AcceleratorState:
    """Resolved ONNX Runtime execution provider state and any CPU fallback reason."""

    requested_device: str
    effective_device: Literal["cpu", "cuda"]
    fallback: bool
    providers: list[Any]
    reason: str | None = None


@dataclass(frozen=True)
class ScriptProbe:
    """Lightweight multilingual probe signals for one grouped region."""

    ch_text: str
    ch_conf: float | None
    ko_text: str
    ko_conf: float | None
    vertical: bool = False
    ja_probe_text: str = ""


def register_nvidia_cuda_libs() -> None:
    """Ensure pip-installed NVIDIA CUDA/cuDNN shared libs are discoverable on Windows and Linux."""
    subdir = "bin" if sys.platform == "win32" else "lib"
    candidates: list[Path] = []
    for sp in [*site.getsitepackages(), *sys.path]:
        nv = Path(sp) / "nvidia"
        if nv.is_dir():
            for lib_dir in nv.glob(f"*/{subdir}"):
                if lib_dir.is_dir() and lib_dir not in candidates:
                    candidates.append(lib_dir)
    if not candidates:
        return

    if sys.platform == "win32":
        existing_path = os.environ.get("PATH", "")
        existing_parts = [p for p in existing_path.split(os.pathsep) if p]
        new_dirs: list[str] = []
        for d in candidates:
            s = str(d)
            if s not in new_dirs and s not in existing_parts:
                new_dirs.append(s)
            if hasattr(os, "add_dll_directory"):
                try:
                    os.add_dll_directory(s)
                except OSError:
                    pass
        if new_dirs:
            os.environ["PATH"] = os.pathsep.join(new_dirs + existing_parts)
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
    """Resolve ONNX Runtime execution providers cleanly with automatic CPU fallback."""
    if requested_device not in {"cpu", "cuda", "auto"}:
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
            register_nvidia_cuda_libs()
            if hasattr(ort, "preload_dlls"):
                ort.preload_dlls()
            return AcceleratorState(
                requested_device=requested_device,
                effective_device="cuda",
                fallback=False,
                providers=_cuda_provider_list(),
            )
        except Exception as exc:
            return AcceleratorState(
                requested_device=requested_device,
                effective_device="cpu",
                fallback=(requested_device == "cuda"),
                providers=["CPUExecutionProvider"],
                reason=f"CUDA preload failed: {type(exc).__name__}",
            )

    return AcceleratorState(
        requested_device=requested_device,
        effective_device="cpu",
        fallback=(requested_device == "cuda"),
        providers=["CPUExecutionProvider"],
        reason=(
            "CUDAExecutionProvider unavailable; falling back to CPUExecutionProvider"
            if requested_device == "cuda"
            else None
        ),
    )


def calibrate_ctc_confidence(scores: list[float]) -> float | None:
    """Return bounded [0, 1] mean CTC score when calibrated scores exist, else None."""
    valid = [float(s) for s in scores if math.isfinite(float(s)) and 0.0 <= float(s) <= 1.0]
    if not valid:
        return None
    return round(sum(valid) / len(valid), 4)


def _is_hangul(ch: str) -> bool:
    return (
        "\uac00" <= ch <= "\ud7af"
        or "\u1100" <= ch <= "\u11ff"
        or "\u3130" <= ch <= "\u318f"
    )


def _is_kana(ch: str) -> bool:
    return (
        "\u3040" <= ch <= "\u309f"
        or "\u30a0" <= ch <= "\u30ff"
        or "\u31f0" <= ch <= "\u31ff"
    )


def _is_han(ch: str) -> bool:
    return (
        "\u4e00" <= ch <= "\u9fff"
        or "\u3400" <= ch <= "\u4dbf"
        or "\uf900" <= ch <= "\ufaff"
    )


def _is_latin_letter(ch: str) -> bool:
    return ("a" <= ch <= "z") or ("A" <= ch <= "Z") or ("\u00c0" <= ch <= "\u024f")


def _is_clear_latin_text(text: str, conf: float | None) -> bool:
    """Return True when high-confidence Latin/romanized text needs no CJK probe."""
    if (conf or 0.0) < 0.70:
        return False
    latin_count = sum(1 for c in text if _is_latin_letter(c))
    if latin_count < 4:
        return False
    cjk_count = sum(1 for c in text if _is_hangul(c) or _is_kana(c) or _is_han(c))
    return cjk_count == 0


def resolve_auto_language(probes: list[ScriptProbe]) -> DetectedLanguage:
    """Infer page language from multilingual probes, returning 'unknown' on ambiguous Han."""
    if not probes:
        return "unknown"

    hangul_count = 0
    best_ko_conf = 0.0
    kana_count = 0
    han_count = 0
    zh_exclusive_count = 0
    any_vertical = any(p.vertical for p in probes)

    for probe in probes:
        ko_conf = probe.ko_conf or 0.0
        if ko_conf >= 0.40:
            ko_hangul = sum(1 for c in probe.ko_text if _is_hangul(c))
            if ko_hangul > 0:
                hangul_count += ko_hangul
                best_ko_conf = max(best_ko_conf, ko_conf)

        ch_conf = probe.ch_conf or 0.0
        if ch_conf >= 0.35:
            kana_count += sum(1 for c in probe.ch_text if _is_kana(c))
            han_count += sum(1 for c in probe.ch_text if _is_han(c))
            zh_exclusive_count += sum(1 for c in probe.ch_text if c in _ZH_EXCLUSIVE_CHARS)

        if probe.ja_probe_text:
            kana_count += sum(1 for c in probe.ja_probe_text if _is_kana(c))

    if hangul_count >= 2 or (hangul_count >= 1 and best_ko_conf >= 0.65 and kana_count == 0):
        return "ko"
    if kana_count >= 1:
        return "ja"
    if han_count >= 6 and zh_exclusive_count >= 2 and not any_vertical:
        return "zh"
    return "unknown"


class RapidOcrOrientationClassifier:
    """Offline PP-LCNet textline orientation classifier (0 vs 180 degrees)."""

    def __init__(self, model_path: Path, *, use_cuda: bool = False) -> None:
        if not model_path.is_file():
            raise MissingWeightsError(f"Missing orientation classifier weight: {model_path}")

        import rapidocr
        from rapidocr.ch_ppocr_cls import TextClassifier
        from rapidocr.utils.log import logger as rapid_logger
        from rapidocr.utils.parse_parameters import ParseParams
        from rapidocr.utils.typings import OCRVersion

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
                "Cls.ocr_version": OCRVersion.PPOCRV5,
                "Cls.model_path": str(model_path),
                "Cls.cls_thresh": 0.9,
            },
        )
        cfg.Cls.engine_cfg = cfg.EngineConfig.onnxruntime
        cfg.Cls.model_root_dir = str(model_path.parent)
        self._cls = TextClassifier(cfg.Cls)

    def orient_lines(self, crops_rgb: list[np.ndarray]) -> list[np.ndarray]:
        """Rotate upside-down (180-degree) horizontal line crops upright before CTC recognition."""
        if not crops_rgb:
            return []
        crops_bgr = [cv2.cvtColor(c, cv2.COLOR_RGB2BGR) for c in crops_rgb]
        out = self._cls(crops_bgr)
        return [cv2.cvtColor(c, cv2.COLOR_BGR2RGB) for c in out.img_list]


class RapidOcrLineRecognizer:
    """Offline PaddleOCR ONNX recognizer via RapidOCR TextRecognizer."""

    def __init__(
        self,
        model_path: Path,
        keys_path: Path,
        *,
        use_cuda: bool = False,
        classifier: RapidOcrOrientationClassifier | None = None,
    ) -> None:
        if not model_path.is_file() or not keys_path.is_file():
            raise MissingWeightsError(f"Missing recognizer files: {model_path}, {keys_path}")

        import rapidocr
        from rapidocr.ch_ppocr_rec import TextRecognizer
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
                "Rec.model_path": str(model_path),
                "Rec.rec_keys_path": str(keys_path),
            },
        )
        cfg.Rec.engine_cfg = cfg.EngineConfig.onnxruntime
        cfg.Rec.font_path = cfg.Global.font_path
        cfg.Rec.model_root_dir = str(model_path.parent)
        self._rec = TextRecognizer(cfg.Rec)
        self._classifier = classifier

    def recognize(
        self,
        crops_rgb: list[np.ndarray],
        *,
        run_cls: bool = True,
    ) -> list[tuple[str, float]]:
        """Recognize single-line RGB crops and return (text, ctc_confidence).

        Runs upright CTC recognition first and invokes the 180-degree orientation classifier
        lazily only on low-confidence or empty crops, cutting recognition latency ~2x on normal
        upright comics while preserving full 180-degree recovery accuracy.
        """
        if not crops_rgb:
            return []
        from rapidocr.ch_ppocr_rec import TextRecInput

        crops_bgr = [cv2.cvtColor(c, cv2.COLOR_RGB2BGR) for c in crops_rgb]
        out = self._rec(TextRecInput(img=crops_bgr, return_word_box=False))
        txts = out.txts or ()
        scores = out.scores or ()
        results: list[tuple[str, float]] = []
        low_conf_indices: list[int] = []
        for idx in range(len(crops_rgb)):
            txt = txts[idx] if idx < len(txts) else ""
            sc = float(scores[idx]) if idx < len(scores) else 0.0
            results.append((txt, sc))
            if run_cls and self._classifier is not None and (not txt.strip() or sc < 0.72):
                low_conf_indices.append(idx)

        if low_conf_indices and self._classifier is not None:
            retry_crops = [crops_rgb[i] for i in low_conf_indices]
            oriented = self._classifier.orient_lines(retry_crops)
            changed_indices: list[int] = []
            changed_bgr: list[np.ndarray] = []
            for pos, orig_idx in enumerate(low_conf_indices):
                if not np.array_equal(oriented[pos], retry_crops[pos]):
                    changed_indices.append(orig_idx)
                    changed_bgr.append(cv2.cvtColor(oriented[pos], cv2.COLOR_RGB2BGR))
            if changed_bgr:
                retry_out = self._rec(TextRecInput(img=changed_bgr, return_word_box=False))
                r_txts = retry_out.txts or ()
                r_scores = retry_out.scores or ()
                for pos, orig_idx in enumerate(changed_indices):
                    r_txt = r_txts[pos] if pos < len(r_txts) else ""
                    r_sc = float(r_scores[pos]) if pos < len(r_scores) else 0.0
                    prev_txt, prev_sc = results[orig_idx]
                    if r_txt.strip() and (r_sc >= prev_sc or not prev_txt.strip()):
                        results[orig_idx] = (r_txt, r_sc)
        return results


class MangaOcrOnnxRecognizer:
    """Offline ONNX Runtime Japanese Manga-OCR recognizer (ViT encoder + char BERT decoder)."""

    def __init__(
        self,
        encoder_path: Path,
        decoder_path: Path,
        vocab_path: Path,
        providers: list[Any],
    ) -> None:
        for path in (encoder_path, decoder_path, vocab_path):
            if not path.is_file():
                raise MissingWeightsError(f"Missing Manga-OCR file: {path}")

        opts = ort.SessionOptions()
        opts.log_severity_level = 3
        self.encoder = ort.InferenceSession(
            str(encoder_path), sess_options=opts, providers=providers
        )
        self.decoder = ort.InferenceSession(
            str(decoder_path), sess_options=opts, providers=providers
        )
        self.vocab = [
            line.rstrip("\r\n") for line in vocab_path.read_text(encoding="utf-8").splitlines()
        ]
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
                pieces.append(tok[2:] if tok.startswith("##") else tok)
        text = "".join(pieces)
        # Preserve Japanese punctuation (…, 。, 、, ！, ？) via NFC instead of destructive NFKC.
        return unicodedata.normalize("NFC", text).strip()

    def recognize_one(self, crop_rgb: np.ndarray, max_length: int = 80) -> str:
        """Decode one vertical/horizontal Japanese crop; returns text without fake confidence."""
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
            if len(token_ids) >= 6 and all(t == next_id for t in token_ids[-5:]):
                break
            token_ids.append(next_id)
            if len(token_ids) >= 8 and token_ids[-2:] == token_ids[-4:-2] == token_ids[-6:-4]:
                token_ids = token_ids[:-4]
                break
        return self._decode_ids(token_ids)


def split_multiline_crop(crop_rgb: np.ndarray) -> list[np.ndarray]:
    """Split a stacked multi-line horizontal block crop into single-line strips for CTC."""
    ch, cw = crop_rgb.shape[:2]
    if ch < 58:
        return [crop_rgb]
    gray = cv2.cvtColor(crop_rgb, cv2.COLOR_RGB2GRAY)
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
        pad_bot = (
            be if idx == len(merged_bands) - 1 else min(ch, (be + merged_bands[idx + 1][0]) // 2)
        )
        pad_top = max(0, min(bs - 2 if bs >= 2 else 0, pad_top))
        pad_bot = min(ch, max(be + 2 if be + 2 <= ch else ch, pad_bot))
        lines.append(crop_rgb[pad_top:pad_bot, :])
    return lines


def _extract_line_crops(rgb: np.ndarray, grp: GroupedRegion) -> list[np.ndarray]:
    h, w = rgb.shape[:2]
    ordered = sorted(
        grp.detections,
        key=(
            (lambda d: (-((d.box[0] + d.box[2]) / 2.0), d.box[1]))
            if grp.vertical
            else (lambda d: (d.box[1], d.box[0]))
        ),
    )
    line_crops: list[np.ndarray] = []
    for det in ordered:
        lx1, ly1, lx2, ly2 = det.box
        lc = rgb[max(0, ly1 - 2) : min(h, ly2 + 2), max(0, lx1 - 2) : min(w, lx2 + 2)]
        if grp.vertical and lc.shape[0] > lc.shape[1] * 1.4:
            line_crops.append(np.rot90(lc, k=1))
        else:
            line_crops.extend(split_multiline_crop(lc))
    return line_crops


def _classify_bubble_kind(grp: GroupedRegion, text: str) -> BubbleKind:
    if grp.enclosed:
        return "speech"
    if not text:
        return "unknown"
    stripped = "".join(text.split())
    kata_count = sum(1 for c in stripped if "\u30a0" <= c <= "\u30ff")
    hira_count = sum(1 for c in stripped if "\u3040" <= c <= "\u309f")
    box_h = grp.text_box[3] - grp.text_box[1]
    if (kata_count >= max(2, len(stripped) // 2) and hira_count == 0) or (
        box_h >= 56 and len(stripped) <= 8
    ):
        return "sfx"
    return "caption"


class OcrPipeline:
    """Bounded, checksum-verified offline OCR pipeline supporting JA, KO, ZHS, and ZHT."""

    def __init__(
        self,
        *,
        device: str = "cpu",
        weights_dir: Path = DEFAULT_WEIGHTS_DIR,
        registry_path: Path | None = None,
        simulate_cuda_unavailable: bool = False,
        enable_inpainting: bool = False,
        inpaint_min_free_memory_mb: int = 256,
        inpaint_max_patch_dim: int = 1600,
    ) -> None:
        verify_prepared_weights(weights_dir, registry_path)
        self.weights_dir = weights_dir
        self.enable_inpainting = enable_inpainting
        self.inpaint_min_free_memory_mb = inpaint_min_free_memory_mb
        self.inpaint_max_patch_dim = inpaint_max_patch_dim
        self.accel = resolve_execution_providers(
            device, simulate_cuda_unavailable=simulate_cuda_unavailable
        )
        self.effective_device: Literal["cpu", "cuda"] = self.accel.effective_device

        try:
            self._init_sessions(use_cuda=(self.effective_device == "cuda"))
        except Exception as exc:
            if self.effective_device == "cuda":
                self.accel = AcceleratorState(
                    requested_device=device,
                    effective_device="cpu",
                    fallback=(device == "cuda"),
                    providers=["CPUExecutionProvider"],
                    reason=f"CUDA session init failed: {type(exc).__name__}",
                )
                self.effective_device = "cpu"
                self._init_sessions(use_cuda=False)
            else:
                raise

    def inpainting_enabled(self) -> bool:
        """Report whether opt-in cropped inpainting is enabled on this pipeline instance."""
        return bool(getattr(self, "enable_inpainting", False))

    def _init_sessions(self, *, use_cuda: bool) -> None:
        providers = self.accel.providers if use_cuda else ["CPUExecutionProvider"]
        self.detector = RapidOcrDetector(
            self.weights_dir / "det" / "ch_PP-OCRv5_det_mobile.onnx",
            use_cuda=use_cuda,
        )
        self.ori_cls = RapidOcrOrientationClassifier(
            self.weights_dir / "cls" / "ch_PP-LCNet_x0_25_textline_ori_cls_mobile.onnx",
            use_cuda=use_cuda,
        )
        self.manga_ocr = MangaOcrOnnxRecognizer(
            self.weights_dir / "rec_ja_manga_ocr" / "encoder_model.onnx",
            self.weights_dir / "rec_ja_manga_ocr" / "decoder_model.onnx",
            self.weights_dir / "rec_ja_manga_ocr" / "vocab.txt",
            providers=providers,
        )
        self.ko_rec = RapidOcrLineRecognizer(
            self.weights_dir / "rec" / "korean_PP-OCRv5_rec_mobile.onnx",
            self.weights_dir / "rec" / "ppocrv5_korean_dict.txt",
            use_cuda=use_cuda,
            classifier=self.ori_cls,
        )
        self.zh_rec = RapidOcrLineRecognizer(
            self.weights_dir / "rec" / "ch_PP-OCRv5_rec_mobile.onnx",
            self.weights_dir / "rec" / "ppocrv5_dict.txt",
            use_cuda=use_cuda,
            classifier=self.ori_cls,
        )

    def _format_ctc_preds(
        self,
        preds: list[tuple[str, float]],
        *,
        join_space: bool,
    ) -> tuple[str, float | None]:
        texts = [txt.strip() for txt, _ in preds if txt.strip()]
        scores = [sc for txt, sc in preds if txt.strip()]
        needs_space = join_space or any(
            sum(1 for c in t if _is_latin_letter(c)) >= 2 for t in texts
        )
        joined = (" ".join(texts) if needs_space else "".join(texts)).strip()
        return unicodedata.normalize("NFC", joined), calibrate_ctc_confidence(scores)

    def _recognize_ctc(
        self,
        rgb: np.ndarray,
        grp: GroupedRegion,
        rec: RapidOcrLineRecognizer,
        *,
        join_space: bool,
    ) -> tuple[str, float | None]:
        line_crops = _extract_line_crops(rgb, grp)
        preds = rec.recognize(line_crops, run_cls=(not grp.vertical))
        return self._format_ctc_preds(preds, join_space=join_space)

    def _recognize_ctc_batch(
        self,
        rgb: np.ndarray,
        indexed_groups: list[tuple[int, GroupedRegion]],
        rec: RapidOcrLineRecognizer,
        *,
        join_space: bool,
    ) -> dict[int, tuple[str, float | None]]:
        """Batch line crops across multiple bubbles into minimal ONNX recognizer calls."""
        results: dict[int, tuple[str, float | None]] = {}
        for run_cls in (True, False):
            batch_crops: list[np.ndarray] = []
            spans: list[tuple[int, int, int]] = []
            for idx, grp in indexed_groups:
                if (not grp.vertical) != run_cls:
                    continue
                crops = _extract_line_crops(rgb, grp)
                start = len(batch_crops)
                batch_crops.extend(crops)
                spans.append((idx, start, len(batch_crops)))
            if not spans:
                continue
            preds = rec.recognize(batch_crops, run_cls=run_cls) if batch_crops else []
            for idx, start, end in spans:
                results[idx] = self._format_ctc_preds(preds[start:end], join_space=join_space)
        return results

    def _recognize_ja(self, rgb: np.ndarray, grp: GroupedRegion) -> tuple[str, None]:
        h, w = rgb.shape[:2]
        x1, y1, x2, y2 = grp.text_box
        pad = 6
        crop = rgb[max(0, y1 - pad) : min(h, y2 + pad), max(0, x1 - pad) : min(w, x2 + pad)]
        return self.manga_ocr.recognize_one(crop, max_length=80), None

    def process_image(
        self,
        image: Image.Image,
        options: OcrOptions,
        cancel_event: threading.Event | None = None,
    ) -> dict[str, Any]:
        """Run tiled detection, segmentation, grouping, and script-routed OCR on one image."""
        if cancel_event is not None and cancel_event.is_set():
            raise InferenceCancelledError("Inference cancelled before start")

        rgb = np.asarray(image)
        img_h, img_w = rgb.shape[:2]

        dets = detect_text_regions(rgb, self.detector.detect, cancel_event=cancel_event)
        if not dets:
            default_lang: DetectedLanguage = (
                "unknown" if options.sourceLang == "auto" else options.sourceLang
            )
            return {"detectedLanguage": default_lang, "bubbles": [], "patches": []}

        if cancel_event is not None and cancel_event.is_set():
            raise InferenceCancelledError("Inference cancelled before segmentation")

        panels = detect_panels(rgb)
        groups = group_detections(rgb, dets, options.readingDirection, panels=panels)
        if not groups:
            default_lang = "unknown" if options.sourceLang == "auto" else options.sourceLang
            return {"detectedLanguage": default_lang, "bubbles": [], "patches": []}

        cached_zh: dict[int, tuple[str, float | None]] = {}
        cached_ko: dict[int, tuple[str, float | None]] = {}
        cached_ja: dict[int, tuple[str, None]] = {}

        if options.sourceLang != "auto":
            detected_lang: DetectedLanguage = options.sourceLang
        else:
            probes: list[ScriptProbe] = []
            detected_lang: DetectedLanguage = "unknown"
            clear_latin_bubbles = 0
            for idx, grp in enumerate(groups):
                if cancel_event is not None and cancel_event.is_set():
                    raise InferenceCancelledError("Inference cancelled during script probing")
                zh_txt, zh_conf = self._recognize_ctc(rgb, grp, self.zh_rec, join_space=False)
                cached_zh[idx] = (zh_txt, zh_conf)
                if _is_clear_latin_text(zh_txt, zh_conf):
                    clear_latin_bubbles += 1
                    probes.append(
                        ScriptProbe(
                            ch_text=zh_txt,
                            ch_conf=zh_conf,
                            ko_text="",
                            ko_conf=0.0,
                            vertical=grp.vertical,
                            ja_probe_text="",
                        )
                    )
                    if clear_latin_bubbles >= 2:
                        break
                    continue
                ko_txt, ko_conf = self._recognize_ctc(rgb, grp, self.ko_rec, join_space=True)
                cached_ko[idx] = (ko_txt, ko_conf)
                ja_probe = ""
                if grp.vertical and not any(_is_kana(c) for c in zh_txt):
                    ja_probe, _ = self._recognize_ja(rgb, grp)
                    cached_ja[idx] = (ja_probe, None)
                probes.append(
                    ScriptProbe(
                        ch_text=zh_txt,
                        ch_conf=zh_conf,
                        ko_text=ko_txt,
                        ko_conf=ko_conf,
                        vertical=grp.vertical,
                        ja_probe_text=ja_probe,
                    )
                )
                # High-confidence single-bubble early lock avoids redundant dual-model probing
                hangul_now = sum(1 for c in ko_txt if _is_hangul(c))
                kana_now = sum(1 for c in zh_txt if _is_kana(c)) + sum(
                    1 for c in ja_probe if _is_kana(c)
                )
                if hangul_now >= 4 and (ko_conf or 0.0) >= 0.70 and kana_now == 0:
                    detected_lang = "ko"
                    break
                if kana_now >= 3 and hangul_now == 0:
                    detected_lang = "ja"
                    break
                if len(probes) >= 2:
                    early_lang = resolve_auto_language(probes)
                    if early_lang in {"ko", "ja"}:
                        detected_lang = early_lang
                        break
            if detected_lang == "unknown":
                detected_lang = resolve_auto_language(probes)

        # Batch all remaining CTC bubbles in one recognizer call per orientation polarity
        if detected_lang == "ko":
            missing_ko = [(i, g) for i, g in enumerate(groups) if i not in cached_ko]
            if missing_ko:
                cached_ko.update(
                    self._recognize_ctc_batch(rgb, missing_ko, self.ko_rec, join_space=True)
                )
        elif detected_lang != "ja":
            missing_zh = [(i, g) for i, g in enumerate(groups) if i not in cached_zh]
            if missing_zh:
                cached_zh.update(
                    self._recognize_ctc_batch(rgb, missing_zh, self.zh_rec, join_space=False)
                )

        bubbles: list[dict[str, Any]] = []
        patches: list[dict[str, Any]] = []
        for idx, grp in enumerate(groups):
            if cancel_event is not None and cancel_event.is_set():
                raise InferenceCancelledError("Inference cancelled during OCR recognition")

            if detected_lang == "ja":
                source_text, confidence = (
                    cached_ja[idx] if idx in cached_ja else self._recognize_ja(rgb, grp)
                )
            elif detected_lang == "ko":
                source_text, confidence = (
                    cached_ko[idx]
                    if idx in cached_ko
                    else self._recognize_ctc(rgb, grp, self.ko_rec, join_space=True)
                )
            else:
                source_text, confidence = (
                    cached_zh[idx]
                    if idx in cached_zh
                    else self._recognize_ctc(rgb, grp, self.zh_rec, join_space=False)
                )

            if not source_text.strip() and not grp.enclosed:
                continue

            b_num = len(bubbles) + 1
            bubble_id = f"b{b_num}"
            clean_hint = compute_bubble_cleaning(grp, options.cleaning)
            bubble_payload: dict[str, Any] = {
                "id": bubble_id,
                "textBox": normalize_pixel_box(grp.text_box, img_w, img_h),
                "groupId": f"g{b_num}",
                "kind": _classify_bubble_kind(grp, source_text),
                "vertical": grp.vertical,
                "sourceText": source_text,
                "confidence": confidence,
            }
            if grp.panel_id is not None:
                bubble_payload["panelId"] = grp.panel_id
            if clean_hint.inner_box is not None:
                bubble_payload["innerBox"] = normalize_pixel_box(
                    clean_hint.inner_box, img_w, img_h
                )
            if clean_hint.fill_hex is not None:
                bubble_payload["fillHex"] = clean_hint.fill_hex
            bubbles.append(bubble_payload)

            if getattr(self, "enable_inpainting", False) and options.cleaning == "inpaint":
                patch_result = generate_cropped_inpaint_patch(
                    rgb,
                    grp,
                    bubble_id=bubble_id,
                    min_free_memory_mb=getattr(self, "inpaint_min_free_memory_mb", 256),
                    max_patch_dim=getattr(self, "inpaint_max_patch_dim", 1600),
                    cancel_event=cancel_event,
                )
                if patch_result is not None:
                    patches.append(
                        {
                            "id": patch_result.id,
                            "bounds": patch_result.bounds,
                            "webpBase64": patch_result.webp_base64,
                        }
                    )

        return {
            "detectedLanguage": detected_lang,
            "bubbles": bubbles,
            "patches": patches,
        }
