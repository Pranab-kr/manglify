"""Explicit model preparation, SHA-256 verification, and registry generation for Phase 0."""

from __future__ import annotations

import argparse
import hashlib
import json
import sys
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import httpx

FEASIBILITY_DIR = Path(__file__).resolve().parent
DEFAULT_WEIGHTS_DIR = FEASIBILITY_DIR / "weights"
DEFAULT_REGISTRY_PATH = FEASIBILITY_DIR / "models.json"


class MissingWeightsError(RuntimeError):
    """Raised when offline mode cannot locate or verify prepared model weights."""


@dataclass(frozen=True)
class ModelFileSpec:
    """One downloadable file belonging to a candidate model."""

    rel_path: str
    url: str
    expected_sha256: str | None = None


@dataclass(frozen=True)
class ModelSpec:
    """Candidate model metadata and artifact file list."""

    model_id: str
    role: str
    name: str
    source_repo: str
    revision: str
    license: str
    runtime: str
    script_coverage: tuple[str, ...]
    notes: str
    files: tuple[ModelFileSpec, ...]


CANDIDATE_MODELS: tuple[ModelSpec, ...] = (
    ModelSpec(
        model_id="rapidocr_ppocrv5_det_mobile",
        role="det",
        name="RapidOCR PP-OCRv5 Mobile Detector",
        source_repo="RapidAI/RapidOCR",
        revision="v3.10.0",
        license="Apache-2.0",
        runtime="onnxruntime",
        script_coverage=("ja", "ko", "zhs", "zht", "en"),
        notes="General multilingual DBNet text detector from RapidOCR v3.10.0.",
        files=(
            ModelFileSpec(
                rel_path="det/ch_PP-OCRv5_det_mobile.onnx",
                url="https://www.modelscope.cn/models/RapidAI/RapidOCR/resolve/v3.10.0/onnx/PP-OCRv5/det/ch_PP-OCRv5_det_mobile.onnx",
                expected_sha256="4d97c44a20d30a81aad087d6a396b08f786c4635742afc391f6621f5c6ae78ae",
            ),
        ),
    ),
    ModelSpec(
        model_id="comic_text_detector_onnx",
        role="det",
        name="Comic Text Detector ONNX",
        source_repo="mayocream/comic-text-detector-onnx (upstream dmMaze/comic-text-detector)",
        revision="a5d67ec772adef819ef5b0e7aa701fcf4c8bf74a",
        license="GPL-3.0 (upstream dmMaze/comic-text-detector; HF repo metadata says Apache-2.0)",
        runtime="onnxruntime",
        script_coverage=("ja", "ko", "zhs", "zht", "en"),
        notes="Manga/comic YOLOv5+UNet+DBNet text block, line, and mask detector.",
        files=(
            ModelFileSpec(
                rel_path="det/comic-text-detector.onnx",
                url="https://huggingface.co/mayocream/comic-text-detector-onnx/resolve/a5d67ec772adef819ef5b0e7aa701fcf4c8bf74a/comic-text-detector.onnx",
                expected_sha256="1a86ace74961413cbd650002e7bb4dcec4980ffa21b2f19b86933372071d718f",
            ),
        ),
    ),
    ModelSpec(
        model_id="rapidocr_ppocrv5_cls_mobile",
        role="cls",
        name="RapidOCR PP-LCNet Textline Orientation Classifier",
        source_repo="RapidAI/RapidOCR",
        revision="v3.10.0",
        license="Apache-2.0",
        runtime="onnxruntime",
        script_coverage=("ja", "ko", "zhs", "zht", "en"),
        notes="Line orientation classifier (0/180 deg) from RapidOCR PP-OCRv5.",
        files=(
            ModelFileSpec(
                rel_path="cls/ch_PP-LCNet_x0_25_textline_ori_cls_mobile.onnx",
                url="https://www.modelscope.cn/models/RapidAI/RapidOCR/resolve/v3.10.0/onnx/PP-OCRv5/cls/ch_PP-LCNet_x0_25_textline_ori_cls_mobile.onnx",
                expected_sha256="54379ae5174d026780215fc748a7f31910dee36818e63d49e17dc598ecc82df7",
            ),
        ),
    ),
    ModelSpec(
        model_id="manga_ocr_base_onnx",
        role="rec",
        name="Manga-OCR Base ONNX (ViT + Japanese Char BERT)",
        source_repo="onnx-community/manga-ocr-base-ONNX + kha-white/manga-ocr-base",
        revision="f9023406bb2f6b17df67bc4a327c56ecd20611f0",
        license="Apache-2.0",
        runtime="onnxruntime",
        script_coverage=("ja",),
        notes="ONNX export of kha-white/manga-ocr-base for vertical/horizontal Japanese manga text with furigana.",
        files=(
            ModelFileSpec(
                rel_path="rec_ja_manga_ocr/encoder_model.onnx",
                url="https://huggingface.co/onnx-community/manga-ocr-base-ONNX/resolve/f9023406bb2f6b17df67bc4a327c56ecd20611f0/onnx/encoder_model.onnx",
                expected_sha256="df35f64c2400ea860c70a2d06f2a1f99892374a78c89fcf35308076557a3863f",
            ),
            ModelFileSpec(
                rel_path="rec_ja_manga_ocr/decoder_model.onnx",
                url="https://huggingface.co/onnx-community/manga-ocr-base-ONNX/resolve/f9023406bb2f6b17df67bc4a327c56ecd20611f0/onnx/decoder_model.onnx",
                expected_sha256="31ca14d6dee6b3966144e128d0481d5a91f5083cbced81fe7a9571713fa50cd4",
            ),
            ModelFileSpec(
                rel_path="rec_ja_manga_ocr/vocab.txt",
                url="https://huggingface.co/kha-white/manga-ocr-base/resolve/aa6573bd10b0d446cbf622e29c3e084914df9741/vocab.txt",
                expected_sha256="344fbb6b8bf18c57839e924e2c9365434697e0227fac00b88bb4899b78aa594d",
            ),
        ),
    ),
    ModelSpec(
        model_id="rapidocr_japan_ppocrv4_rec_mobile",
        role="rec",
        name="RapidOCR Japanese PP-OCRv4 Mobile Recognizer",
        source_repo="RapidAI/RapidOCR",
        revision="v3.10.0",
        license="Apache-2.0",
        runtime="onnxruntime",
        script_coverage=("ja",),
        notes="Baseline PaddleOCR Japanese recognizer for comparison against Manga-OCR on vertical manga + furigana.",
        files=(
            ModelFileSpec(
                rel_path="rec/japan_PP-OCRv4_rec_mobile.onnx",
                url="https://www.modelscope.cn/models/RapidAI/RapidOCR/resolve/v3.10.0/onnx/PP-OCRv4/rec/japan_PP-OCRv4_rec_mobile.onnx",
                expected_sha256="e1075a67dba758ecfc7ebc78a10ae61c95ac8fb66a9c86fab5541e33f085cb7a",
            ),
            ModelFileSpec(
                rel_path="rec/japan_dict.txt",
                url="https://www.modelscope.cn/models/RapidAI/RapidOCR/resolve/v3.10.0/paddle/PP-OCRv4/rec/japan_PP-OCRv4_rec_mobile/japan_dict.txt",
                expected_sha256="1dcfcb41eec90576a945b3084f22ade11ced506e24f14879245b071698f308e8",
            ),
        ),
    ),
    ModelSpec(
        model_id="rapidocr_korean_ppocrv5_rec_mobile",
        role="rec",
        name="RapidOCR Korean PP-OCRv5 Mobile Recognizer",
        source_repo="RapidAI/RapidOCR",
        revision="v3.10.0",
        license="Apache-2.0",
        runtime="onnxruntime",
        script_coverage=("ko",),
        notes="Korean Hangul + Latin recognizer from RapidOCR PP-OCRv5.",
        files=(
            ModelFileSpec(
                rel_path="rec/korean_PP-OCRv5_rec_mobile.onnx",
                url="https://www.modelscope.cn/models/RapidAI/RapidOCR/resolve/v3.10.0/onnx/PP-OCRv5/rec/korean_PP-OCRv5_rec_mobile.onnx",
                expected_sha256="cd6e2ea50f6943ca7271eb8c56a877a5a90720b7047fe9c41a2e541a25773c9b",
            ),
            ModelFileSpec(
                rel_path="rec/ppocrv5_korean_dict.txt",
                url="https://www.modelscope.cn/models/RapidAI/RapidOCR/resolve/v3.10.0/paddle/PP-OCRv5/rec/korean_PP-OCRv5_rec_mobile/ppocrv5_korean_dict.txt",
                expected_sha256="a88071c68c01707489baa79ebe0405b7beb5cca229f4fc94cc3ef992328802d7",
            ),
        ),
    ),
    ModelSpec(
        model_id="rapidocr_ch_ppocrv5_rec_mobile",
        role="rec",
        name="RapidOCR Chinese PP-OCRv5 Mobile Recognizer",
        source_repo="RapidAI/RapidOCR",
        revision="v3.10.0",
        license="Apache-2.0",
        runtime="onnxruntime",
        script_coverage=("zhs", "zht", "en"),
        notes="Simplified Chinese primary recognizer (also tested on ZHT for script-specific error measurement).",
        files=(
            ModelFileSpec(
                rel_path="rec/ch_PP-OCRv5_rec_mobile.onnx",
                url="https://www.modelscope.cn/models/RapidAI/RapidOCR/resolve/v3.10.0/onnx/PP-OCRv5/rec/ch_PP-OCRv5_rec_mobile.onnx",
                expected_sha256="5825fc7ebf84ae7a412be049820b4d86d77620f204a041697b0494669b1742c5",
            ),
            ModelFileSpec(
                rel_path="rec/ppocrv5_dict.txt",
                url="https://www.modelscope.cn/models/RapidAI/RapidOCR/resolve/v3.10.0/paddle/PP-OCRv5/rec/ch_PP-OCRv5_rec_mobile/ppocrv5_dict.txt",
                expected_sha256="d1979e9f794c464c0d2e0b70a7fe14dd978e9dc644c0e71f14158cdf8342af1b",
            ),
        ),
    ),
    ModelSpec(
        model_id="rapidocr_chinese_cht_ppocrv3_rec_mobile",
        role="rec",
        name="RapidOCR Traditional Chinese PP-OCRv3 Mobile Recognizer",
        source_repo="RapidAI/RapidOCR",
        revision="v3.10.0",
        license="Apache-2.0",
        runtime="onnxruntime",
        script_coverage=("zht",),
        notes="Dedicated Traditional Chinese recognizer and glyph dictionary.",
        files=(
            ModelFileSpec(
                rel_path="rec/chinese_cht_PP-OCRv3_rec_mobile.onnx",
                url="https://www.modelscope.cn/models/RapidAI/RapidOCR/resolve/v3.10.0/onnx/PP-OCRv4/rec/chinese_cht_PP-OCRv3_rec_mobile.onnx",
                expected_sha256="779656d044ce388045e02ea9244724616194e63928606436cdfc6dc3c9528cc6",
            ),
            ModelFileSpec(
                rel_path="rec/chinese_cht_dict.txt",
                url="https://www.modelscope.cn/models/RapidAI/RapidOCR/resolve/v3.10.0/paddle/PP-OCRv4/rec/chinese_cht_PP-OCRv3_rec_mobile/chinese_cht_dict.txt",
                expected_sha256="832551fee1f2fbc97508772d81ebdc8dba12c00de97a35c71c9ddf43ddac1a83",
            ),
        ),
    ),
)


def sha256_file(path: Path) -> str:
    """Compute SHA-256 hex digest of a file in streaming chunks."""
    digest = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _download_file(client: httpx.Client, url: str, dest: Path) -> None:
    dest.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = dest.with_suffix(dest.suffix + ".part")
    try:
        with client.stream("GET", url, follow_redirects=True) as resp:
            resp.raise_for_status()
            with tmp_path.open("wb") as fh:
                for chunk in resp.iter_bytes(chunk_size=1024 * 256):
                    fh.write(chunk)
        tmp_path.replace(dest)
    except Exception:
        if tmp_path.exists():
            tmp_path.unlink()
        raise


def prepare_weights(
    weights_dir: Path = DEFAULT_WEIGHTS_DIR,
    registry_path: Path = DEFAULT_REGISTRY_PATH,
    *,
    offline: bool = False,
    force_download: bool = False,
) -> dict[str, Any]:
    """Download (when not offline) and SHA-256 verify all candidate models, writing models.json."""
    existing_hashes: dict[str, str] = {}
    if registry_path.is_file():
        try:
            old_reg = json.loads(registry_path.read_text(encoding="utf-8"))
            for m in old_reg.get("models", []):
                for f in m.get("files", []):
                    if isinstance(f.get("rel_path"), str) and isinstance(f.get("sha256"), str):
                        existing_hashes[f["rel_path"]] = f["sha256"]
        except json.JSONDecodeError:
            pass

    models_out: list[dict[str, Any]] = []
    client: httpx.Client | None = None
    try:
        if not offline:
            client = httpx.Client(timeout=180.0)

        for spec in CANDIDATE_MODELS:
            files_out: list[dict[str, Any]] = []
            for fspec in spec.files:
                target = weights_dir / fspec.rel_path
                expected = fspec.expected_sha256 or existing_hashes.get(fspec.rel_path)

                if offline:
                    if not target.is_file():
                        raise MissingWeightsError(
                            f"Offline mode cannot download missing weight '{fspec.rel_path}'. "
                            f"Run prepare_weights.py online first."
                        )
                else:
                    need_download = force_download or not target.is_file()
                    if not need_download and expected:
                        if sha256_file(target) != expected:
                            need_download = True
                    if need_download:
                        assert client is not None
                        print(f"[prepare_weights] Downloading {fspec.rel_path} ...")
                        _download_file(client, fspec.url, target)

                actual_sha = sha256_file(target)
                if expected and actual_sha != expected:
                    raise MissingWeightsError(
                        f"Checksum mismatch for '{fspec.rel_path}': expected {expected}, got {actual_sha}"
                    )

                files_out.append(
                    {
                        "rel_path": fspec.rel_path,
                        "url": fspec.url,
                        "sha256": actual_sha,
                        "size_bytes": target.stat().st_size,
                    }
                )

            models_out.append(
                {
                    "model_id": spec.model_id,
                    "role": spec.role,
                    "name": spec.name,
                    "source_repo": spec.source_repo,
                    "revision": spec.revision,
                    "license": spec.license,
                    "runtime": spec.runtime,
                    "script_coverage": list(spec.script_coverage),
                    "notes": spec.notes,
                    "files": files_out,
                }
            )
    finally:
        if client is not None:
            client.close()

    registry = {"version": 1, "models": models_out}
    if not offline:
        registry_path.write_text(
            json.dumps(registry, indent=2, ensure_ascii=False) + "\n",
            encoding="utf-8",
        )
    return registry


def verify_prepared_weights(
    weights_dir: Path = DEFAULT_WEIGHTS_DIR,
    registry_path: Path = DEFAULT_REGISTRY_PATH,
) -> dict[str, Any]:
    """Strictly verify all model weights and checksums offline without making network calls."""
    if not registry_path.is_file():
        raise MissingWeightsError(
            f"Model registry missing at {registry_path}. Run prepare_weights.py first."
        )
    registry = json.loads(registry_path.read_text(encoding="utf-8"))
    if registry.get("version") != 1 or not isinstance(registry.get("models"), list):
        raise MissingWeightsError(f"Invalid model registry format in {registry_path}")

    # Verify both the registry entries and all required specs exist locally
    indexed_files: dict[str, str] = {}
    for model in registry["models"]:
        for fentry in model.get("files", []):
            rel = fentry.get("rel_path")
            sha = fentry.get("sha256")
            if not isinstance(rel, str) or not isinstance(sha, str) or len(sha) != 64:
                raise MissingWeightsError(f"Invalid file metadata in registry: {fentry!r}")
            indexed_files[rel] = sha

    for spec in CANDIDATE_MODELS:
        for fspec in spec.files:
            if fspec.rel_path not in indexed_files:
                raise MissingWeightsError(
                    f"Model registry missing required artifact '{fspec.rel_path}'"
                )
            expected = fspec.expected_sha256 or indexed_files[fspec.rel_path]
            if fspec.expected_sha256 and indexed_files[fspec.rel_path] != fspec.expected_sha256:
                raise MissingWeightsError(
                    f"Registry SHA-256 mismatch for '{fspec.rel_path}'"
                )
            target = weights_dir / fspec.rel_path
            if not target.is_file():
                raise MissingWeightsError(
                    f"Missing prepared weight file: {target}. Run prepare_weights.py first."
                )
            actual = sha256_file(target)
            if actual != expected:
                raise MissingWeightsError(
                    f"Weight checksum mismatch on disk for '{fspec.rel_path}': expected {expected}, got {actual}"
                )
    return registry


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Prepare and verify Phase 0 OCR weights.")
    parser.add_argument("--weights-dir", type=Path, default=DEFAULT_WEIGHTS_DIR)
    parser.add_argument("--registry", type=Path, default=DEFAULT_REGISTRY_PATH)
    parser.add_argument("--offline", action="store_true", help="Verify weights without downloading.")
    parser.add_argument("--force", action="store_true", help="Re-download existing files.")
    args = parser.parse_args(argv)

    try:
        if args.offline:
            reg = verify_prepared_weights(args.weights_dir, args.registry)
        else:
            reg = prepare_weights(
                args.weights_dir,
                args.registry,
                offline=False,
                force_download=args.force,
            )
    except MissingWeightsError as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        return 1

    print(f"Verified {len(reg['models'])} candidate models in {args.weights_dir}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
