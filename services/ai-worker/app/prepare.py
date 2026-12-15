"""Explicit offline-safe model preparation and SHA-256 verification for Phase 2."""

from __future__ import annotations

import argparse
import hashlib
import json
import shutil
import sys
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import httpx

from app.settings import DEFAULT_WEIGHTS_DIR, WORKER_ROOT

REPO_ROOT = WORKER_ROOT.parent.parent
DEFAULT_SEED_DIR = REPO_ROOT / "experiments" / "feasibility" / "weights"


class MissingWeightsError(RuntimeError):
    """Raised when prepared weights are missing, incomplete, or fail SHA-256 checks."""


@dataclass(frozen=True)
class ModelFileSpec:
    """Single file artifact for a selected Apache-2.0 OCR model."""

    rel_path: str
    url: str
    expected_sha256: str
    size_bytes: int


@dataclass(frozen=True)
class ModelSpec:
    """Selected Phase 0 OCR model metadata and file inventory."""

    model_id: str
    role: str
    name: str
    source_repo: str
    revision: str
    license: str
    runtime: str
    script_coverage: tuple[str, ...]
    files: tuple[ModelFileSpec, ...]


SELECTED_MODELS: tuple[ModelSpec, ...] = (
    ModelSpec(
        model_id="rapidocr_ppocrv5_det_mobile",
        role="det",
        name="RapidOCR PP-OCRv5 Mobile Detector",
        source_repo="RapidAI/RapidOCR",
        revision="v3.10.0",
        license="Apache-2.0",
        runtime="onnxruntime",
        script_coverage=("ja", "ko", "zhs", "zht", "en"),
        files=(
            ModelFileSpec(
                rel_path="det/ch_PP-OCRv5_det_mobile.onnx",
                url="https://www.modelscope.cn/models/RapidAI/RapidOCR/resolve/v3.10.0/onnx/PP-OCRv5/det/ch_PP-OCRv5_det_mobile.onnx",
                expected_sha256="4d97c44a20d30a81aad087d6a396b08f786c4635742afc391f6621f5c6ae78ae",
                size_bytes=4819576,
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
        files=(
            ModelFileSpec(
                rel_path="cls/ch_PP-LCNet_x0_25_textline_ori_cls_mobile.onnx",
                url="https://www.modelscope.cn/models/RapidAI/RapidOCR/resolve/v3.10.0/onnx/PP-OCRv5/cls/ch_PP-LCNet_x0_25_textline_ori_cls_mobile.onnx",
                expected_sha256="54379ae5174d026780215fc748a7f31910dee36818e63d49e17dc598ecc82df7",
                size_bytes=1018508,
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
        files=(
            ModelFileSpec(
                rel_path="rec_ja_manga_ocr/encoder_model.onnx",
                url="https://huggingface.co/onnx-community/manga-ocr-base-ONNX/resolve/f9023406bb2f6b17df67bc4a327c56ecd20611f0/onnx/encoder_model.onnx",
                expected_sha256="df35f64c2400ea860c70a2d06f2a1f99892374a78c89fcf35308076557a3863f",
                size_bytes=343377067,
            ),
            ModelFileSpec(
                rel_path="rec_ja_manga_ocr/decoder_model.onnx",
                url="https://huggingface.co/onnx-community/manga-ocr-base-ONNX/resolve/f9023406bb2f6b17df67bc4a327c56ecd20611f0/onnx/decoder_model.onnx",
                expected_sha256="31ca14d6dee6b3966144e128d0481d5a91f5083cbced81fe7a9571713fa50cd4",
                size_bytes=117445718,
            ),
            ModelFileSpec(
                rel_path="rec_ja_manga_ocr/vocab.txt",
                url="https://huggingface.co/kha-white/manga-ocr-base/resolve/aa6573bd10b0d446cbf622e29c3e084914df9741/vocab.txt",
                expected_sha256="344fbb6b8bf18c57839e924e2c9365434697e0227fac00b88bb4899b78aa594d",
                size_bytes=24072,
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
        files=(
            ModelFileSpec(
                rel_path="rec/korean_PP-OCRv5_rec_mobile.onnx",
                url="https://www.modelscope.cn/models/RapidAI/RapidOCR/resolve/v3.10.0/onnx/PP-OCRv5/rec/korean_PP-OCRv5_rec_mobile.onnx",
                expected_sha256="cd6e2ea50f6943ca7271eb8c56a877a5a90720b7047fe9c41a2e541a25773c9b",
                size_bytes=13488748,
            ),
            ModelFileSpec(
                rel_path="rec/ppocrv5_korean_dict.txt",
                url="https://www.modelscope.cn/models/RapidAI/RapidOCR/resolve/v3.10.0/paddle/PP-OCRv5/rec/korean_PP-OCRv5_rec_mobile/ppocrv5_korean_dict.txt",
                expected_sha256="a88071c68c01707489baa79ebe0405b7beb5cca229f4fc94cc3ef992328802d7",
                size_bytes=47451,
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
        files=(
            ModelFileSpec(
                rel_path="rec/ch_PP-OCRv5_rec_mobile.onnx",
                url="https://www.modelscope.cn/models/RapidAI/RapidOCR/resolve/v3.10.0/onnx/PP-OCRv5/rec/ch_PP-OCRv5_rec_mobile.onnx",
                expected_sha256="5825fc7ebf84ae7a412be049820b4d86d77620f204a041697b0494669b1742c5",
                size_bytes=16631306,
            ),
            ModelFileSpec(
                rel_path="rec/ppocrv5_dict.txt",
                url="https://www.modelscope.cn/models/RapidAI/RapidOCR/resolve/v3.10.0/paddle/PP-OCRv5/rec/ch_PP-OCRv5_rec_mobile/ppocrv5_dict.txt",
                expected_sha256="d1979e9f794c464c0d2e0b70a7fe14dd978e9dc644c0e71f14158cdf8342af1b",
                size_bytes=74012,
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


def _copy_verified_seed(seed_file: Path, dest: Path, expected_sha256: str) -> bool:
    if not seed_file.is_file():
        return False
    if sha256_file(seed_file) != expected_sha256:
        return False
    dest.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = dest.with_suffix(dest.suffix + ".part")
    try:
        shutil.copyfile(seed_file, tmp_path)
        if sha256_file(tmp_path) != expected_sha256:
            raise MissingWeightsError(f"Copied seed failed verification: {seed_file.name}")
        tmp_path.replace(dest)
    except Exception:
        if tmp_path.exists():
            tmp_path.unlink()
        raise
    return True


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
    registry_path: Path | None = None,
    *,
    offline: bool = False,
    force_download: bool = False,
    seed_dir: Path | None = DEFAULT_SEED_DIR,
) -> dict[str, Any]:
    """Prepare and SHA-256 verify selected models; seeds verified local copies before download."""
    resolved_registry = registry_path or (weights_dir / "models.json")
    models_out: list[dict[str, Any]] = []
    client: httpx.Client | None = None

    try:
        for spec in SELECTED_MODELS:
            files_out: list[dict[str, Any]] = []
            for fspec in spec.files:
                target = weights_dir / fspec.rel_path
                has_valid_target = (
                    not force_download
                    and target.is_file()
                    and sha256_file(target) == fspec.expected_sha256
                )

                if offline:
                    if not target.is_file():
                        raise MissingWeightsError(
                            f"Offline mode cannot download missing weight '{fspec.rel_path}'."
                        )
                elif not has_valid_target:
                    seeded = False
                    if not force_download and seed_dir is not None and seed_dir.is_dir():
                        seeded = _copy_verified_seed(
                            seed_dir / fspec.rel_path, target, fspec.expected_sha256
                        )
                    if not seeded:
                        if client is None:
                            client = httpx.Client(timeout=180.0)
                        print(f"[prepare] Downloading {fspec.rel_path} ...")
                        _download_file(client, fspec.url, target)

                actual_sha = sha256_file(target)
                if actual_sha != fspec.expected_sha256:
                    raise MissingWeightsError(
                        f"Checksum mismatch for '{fspec.rel_path}': "
                        f"expected {fspec.expected_sha256}, got {actual_sha}"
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
                    "files": files_out,
                }
            )
    finally:
        if client is not None:
            client.close()

    registry = {"version": 1, "models": models_out}
    if not offline:
        resolved_registry.parent.mkdir(parents=True, exist_ok=True)
        resolved_registry.write_text(
            json.dumps(registry, indent=2, ensure_ascii=False) + "\n",
            encoding="utf-8",
        )
    return registry


def verify_prepared_weights(
    weights_dir: Path = DEFAULT_WEIGHTS_DIR,
    registry_path: Path | None = None,
) -> dict[str, Any]:
    """Strictly verify selected weights and SHA-256 checksums offline with zero network calls."""
    resolved_registry = registry_path or (weights_dir / "models.json")
    if not resolved_registry.is_file():
        raise MissingWeightsError(
            f"Model registry missing at {resolved_registry}. Run 'python -m app.prepare' first."
        )
    try:
        registry = json.loads(resolved_registry.read_text(encoding="utf-8"))
    except json.JSONDecodeError as exc:
        raise MissingWeightsError(f"Invalid model registry JSON at {resolved_registry}") from exc

    if registry.get("version") != 1 or not isinstance(registry.get("models"), list):
        raise MissingWeightsError(f"Invalid model registry format in {resolved_registry}")

    indexed_files: dict[str, str] = {}
    for model in registry["models"]:
        for fentry in model.get("files", []):
            rel = fentry.get("rel_path")
            sha = fentry.get("sha256")
            if not isinstance(rel, str) or not isinstance(sha, str) or len(sha) != 64:
                raise MissingWeightsError(f"Invalid file metadata in registry: {fentry!r}")
            indexed_files[rel] = sha

    for spec in SELECTED_MODELS:
        for fspec in spec.files:
            if fspec.rel_path not in indexed_files:
                raise MissingWeightsError(
                    f"Model registry missing required artifact '{fspec.rel_path}'"
                )
            if indexed_files[fspec.rel_path] != fspec.expected_sha256:
                raise MissingWeightsError(f"Registry SHA-256 mismatch for '{fspec.rel_path}'")
            target = weights_dir / fspec.rel_path
            if not target.is_file():
                raise MissingWeightsError(f"Missing prepared weight file: {target}")
            actual = sha256_file(target)
            if actual != fspec.expected_sha256:
                raise MissingWeightsError(
                    f"Weight checksum mismatch on disk for '{fspec.rel_path}'"
                )
    return registry


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Prepare and verify Manglify Phase 2 OCR weights.")
    parser.add_argument("--weights-dir", type=Path, default=DEFAULT_WEIGHTS_DIR)
    parser.add_argument("--registry", type=Path, default=None)
    parser.add_argument("--seed-dir", type=Path, default=DEFAULT_SEED_DIR)
    parser.add_argument("--offline", action="store_true", help="Verify weights without network.")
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
                seed_dir=args.seed_dir,
            )
    except (MissingWeightsError, httpx.HTTPError, OSError) as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        return 1

    print(f"Verified {len(reg['models'])} models in {args.weights_dir}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
