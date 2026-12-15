"""Fixture manifest schema and validation for Phase 0 feasibility experiments."""

from __future__ import annotations

import json
import math
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

REQUIRED_FIXTURE_IDS = frozenset({"JA", "KO", "ZHS", "ZHT", "SEAM", "ART"})
VALID_SCRIPTS = frozenset({"ja", "ko", "zhs", "zht", "en", "unknown"})
VALID_KINDS = frozenset({"speech", "caption", "sfx", "narration"})
VALID_READING_DIRECTIONS = frozenset({"rtl", "ltr", "vertical-strip"})


class ManifestValidationError(ValueError):
    """Raised when a fixture manifest fails structural or semantic validation."""


@dataclass(frozen=True)
class NormalizedBox:
    """Normalized rectangle in [0, 1] upright image coordinates."""

    x: float
    y: float
    width: float
    height: float

    @classmethod
    def from_dict(cls, raw: dict[str, Any], label: str) -> "NormalizedBox":
        if not isinstance(raw, dict):
            raise ManifestValidationError(f"{label} must be an object")
        required = ("x", "y", "width", "height")
        for key in required:
            if key not in raw:
                raise ManifestValidationError(f"{label} missing key '{key}'")
        vals: dict[str, float] = {}
        for key in required:
            val = raw[key]
            if isinstance(val, bool) or not isinstance(val, (int, float)):
                raise ManifestValidationError(f"{label}.{key} must be a finite number")
            fval = float(val)
            if not math.isfinite(fval):
                raise ManifestValidationError(f"{label}.{key} must be finite")
            vals[key] = fval
        if vals["x"] < 0.0 or vals["y"] < 0.0:
            raise ManifestValidationError(f"{label} origin must be >= 0")
        if vals["width"] <= 0.0 or vals["height"] <= 0.0:
            raise ManifestValidationError(f"{label} width and height must be > 0")
        if vals["x"] + vals["width"] > 1.0 + 1e-6:
            raise ManifestValidationError(f"{label} right edge exceeds 1.0")
        if vals["y"] + vals["height"] > 1.0 + 1e-6:
            raise ManifestValidationError(f"{label} bottom edge exceeds 1.0")
        return cls(**vals)

    def to_pixels(self, img_w: int, img_h: int) -> tuple[int, int, int, int]:
        """Convert normalized box to integer (x1, y1, x2, y2) pixel coordinates."""
        x1 = max(0, min(img_w, int(round(self.x * img_w))))
        y1 = max(0, min(img_h, int(round(self.y * img_h))))
        x2 = max(x1 + 1, min(img_w, int(round((self.x + self.width) * img_w))))
        y2 = max(y1 + 1, min(img_h, int(round((self.y + self.height) * img_h))))
        return x1, y1, x2, y2


@dataclass(frozen=True)
class RegionAnnotation:
    """Annotated region within one fixture image."""

    region_id: str
    group_id: str
    panel_id: str | None
    kind: str
    script: str
    vertical: bool
    enclosed: bool
    source_text: str
    text_box: NormalizedBox
    safe_area: NormalizedBox | None


@dataclass(frozen=True)
class ImageAsset:
    """One fixture image and its annotated regions."""

    image_id: str
    path: Path
    width: int
    height: int
    is_blank: bool
    regions: tuple[RegionAnnotation, ...]
    seam_role: str | None = None


@dataclass(frozen=True)
class GroupAnnotation:
    """Logical dialogue/text group (may span multiple regions/images)."""

    group_id: str
    order: int
    script: str
    kind: str
    enclosed: bool
    source_text: str
    expected_english: str
    region_ids: tuple[str, ...]


@dataclass(frozen=True)
class SampleFixture:
    """Top-level fixture entry for one test case (e.g., JA, KO, ZHS, ZHT, SEAM, ART)."""

    sample_id: str
    fixture_id: str
    reading_direction: str
    language: str
    description: str
    images: tuple[ImageAsset, ...]
    groups: tuple[GroupAnnotation, ...]
    seam_type: str | None = None
    metadata: dict[str, Any] = field(default_factory=dict)


@dataclass(frozen=True)
class FixtureManifest:
    """Validated collection of Phase 0 fixture samples."""

    version: int
    manifest_dir: Path
    samples: tuple[SampleFixture, ...]

    def by_id(self) -> dict[str, SampleFixture]:
        return {s.sample_id: s for s in self.samples}


def _resolve_safe_path(base_dir: Path, rel_path: str, label: str) -> Path:
    if not isinstance(rel_path, str) or not rel_path.strip():
        raise ManifestValidationError(f"{label} path must be a non-empty string")
    candidate = (base_dir / rel_path).resolve()
    base_resolved = base_dir.resolve()
    try:
        candidate.relative_to(base_resolved)
    except ValueError as exc:
        raise ManifestValidationError(f"{label} escapes manifest directory: {rel_path}") from exc
    return candidate


def validate_manifest_data(
    raw: dict[str, Any],
    manifest_dir: Path,
    *,
    require_all_fixture_ids: bool = True,
    verify_files_exist: bool = True,
) -> FixtureManifest:
    """Validate raw manifest dictionary and return typed FixtureManifest."""
    if not isinstance(raw, dict):
        raise ManifestValidationError("Manifest root must be a JSON object")
    version = raw.get("version")
    if version != 1:
        raise ManifestValidationError(f"Unsupported manifest version: {version!r}")
    raw_samples = raw.get("samples")
    if not isinstance(raw_samples, list) or not raw_samples:
        raise ManifestValidationError("Manifest 'samples' must be a non-empty list")

    seen_sample_ids: set[str] = set()
    seen_fixture_ids: set[str] = set()
    seen_image_ids: set[str] = set()
    samples: list[SampleFixture] = []

    for s_idx, raw_sample in enumerate(raw_samples):
        if not isinstance(raw_sample, dict):
            raise ManifestValidationError(f"samples[{s_idx}] must be an object")
        sample_id = raw_sample.get("sample_id")
        if not isinstance(sample_id, str) or not sample_id.strip():
            raise ManifestValidationError(f"samples[{s_idx}].sample_id must be non-empty")
        if sample_id in seen_sample_ids:
            raise ManifestValidationError(f"Duplicate sample_id: {sample_id}")
        seen_sample_ids.add(sample_id)

        fixture_id = raw_sample.get("fixture_id")
        if not isinstance(fixture_id, str) or fixture_id not in REQUIRED_FIXTURE_IDS:
            raise ManifestValidationError(
                f"{sample_id}.fixture_id must be one of {sorted(REQUIRED_FIXTURE_IDS)}, got {fixture_id!r}"
            )
        seen_fixture_ids.add(fixture_id)

        reading_direction = raw_sample.get("reading_direction")
        if reading_direction not in VALID_READING_DIRECTIONS:
            raise ManifestValidationError(
                f"{sample_id}.reading_direction invalid: {reading_direction!r}"
            )

        language = raw_sample.get("language")
        if not isinstance(language, str) or language not in VALID_SCRIPTS:
            raise ManifestValidationError(f"{sample_id}.language invalid: {language!r}")

        description = str(raw_sample.get("description", "")).strip()
        seam_type = raw_sample.get("seam_type")
        if seam_type is not None and seam_type not in {"positive", "negative"}:
            raise ManifestValidationError(f"{sample_id}.seam_type invalid: {seam_type!r}")

        raw_images = raw_sample.get("images")
        if not isinstance(raw_images, list) or not raw_images:
            raise ManifestValidationError(f"{sample_id}.images must be a non-empty list")

        images: list[ImageAsset] = []
        sample_region_ids: set[str] = set()
        region_to_group: dict[str, str] = {}

        for i_idx, raw_img in enumerate(raw_images):
            if not isinstance(raw_img, dict):
                raise ManifestValidationError(f"{sample_id}.images[{i_idx}] must be an object")
            image_id = raw_img.get("image_id")
            if not isinstance(image_id, str) or not image_id.strip():
                raise ManifestValidationError(f"{sample_id}.images[{i_idx}].image_id required")
            if image_id in seen_image_ids:
                raise ManifestValidationError(f"Duplicate image_id: {image_id}")
            seen_image_ids.add(image_id)

            img_path = _resolve_safe_path(
                manifest_dir, raw_img.get("path", ""), f"{sample_id}.{image_id}"
            )
            if verify_files_exist and not img_path.is_file():
                raise ManifestValidationError(f"Missing fixture image file: {img_path}")

            width = raw_img.get("width")
            height = raw_img.get("height")
            if (
                isinstance(width, bool)
                or isinstance(height, bool)
                or not isinstance(width, int)
                or not isinstance(height, int)
                or width <= 0
                or height <= 0
            ):
                raise ManifestValidationError(f"{image_id} dimensions must be positive integers")

            is_blank = bool(raw_img.get("is_blank", False))
            raw_regions = raw_img.get("regions")
            if not isinstance(raw_regions, list):
                raise ManifestValidationError(f"{image_id}.regions must be a list")
            if is_blank and raw_regions:
                raise ManifestValidationError(f"Blank image {image_id} must have empty regions")

            regions: list[RegionAnnotation] = []
            for r_idx, raw_reg in enumerate(raw_regions):
                if not isinstance(raw_reg, dict):
                    raise ManifestValidationError(f"{image_id}.regions[{r_idx}] must be an object")
                region_id = raw_reg.get("region_id")
                if not isinstance(region_id, str) or not region_id.strip():
                    raise ManifestValidationError(f"{image_id}.regions[{r_idx}].region_id required")
                if region_id in sample_region_ids:
                    raise ManifestValidationError(
                        f"Duplicate region_id '{region_id}' in sample '{sample_id}'"
                    )
                sample_region_ids.add(region_id)

                group_id = raw_reg.get("group_id")
                if not isinstance(group_id, str) or not group_id.strip():
                    raise ManifestValidationError(f"{region_id}.group_id required")
                region_to_group[region_id] = group_id

                kind = raw_reg.get("kind")
                if kind not in VALID_KINDS:
                    raise ManifestValidationError(f"{region_id}.kind invalid: {kind!r}")
                script = raw_reg.get("script")
                if script not in VALID_SCRIPTS:
                    raise ManifestValidationError(f"{region_id}.script invalid: {script!r}")
                source_text = raw_reg.get("source_text")
                if not isinstance(source_text, str) or not source_text.strip():
                    raise ManifestValidationError(f"{region_id}.source_text must be non-empty")

                enclosed = bool(raw_reg.get("enclosed", False))
                vertical = bool(raw_reg.get("vertical", False))
                text_box = NormalizedBox.from_dict(raw_reg.get("text_box"), f"{region_id}.text_box")
                raw_safe = raw_reg.get("safe_area")
                safe_area = (
                    NormalizedBox.from_dict(raw_safe, f"{region_id}.safe_area")
                    if raw_safe is not None
                    else None
                )
                if enclosed and safe_area is None:
                    raise ManifestValidationError(
                        f"Enclosed bubble region '{region_id}' requires a valid safe_area"
                    )
                if not enclosed and kind in {"sfx", "narration"} and safe_area is not None:
                    raise ManifestValidationError(
                        f"Uncertain/unboxed {kind} region '{region_id}' must keep safe_area null"
                    )

                regions.append(
                    RegionAnnotation(
                        region_id=region_id,
                        group_id=group_id,
                        panel_id=raw_reg.get("panel_id"),
                        kind=kind,
                        script=script,
                        vertical=vertical,
                        enclosed=enclosed,
                        source_text=source_text,
                        text_box=text_box,
                        safe_area=safe_area,
                    )
                )

            images.append(
                ImageAsset(
                    image_id=image_id,
                    path=img_path,
                    width=width,
                    height=height,
                    is_blank=is_blank,
                    regions=tuple(regions),
                    seam_role=raw_img.get("seam_role"),
                )
            )

        raw_groups = raw_sample.get("groups")
        if not isinstance(raw_groups, list):
            raise ManifestValidationError(f"{sample_id}.groups must be a list")

        all_blank = all(img.is_blank for img in images)
        if all_blank and raw_groups:
            raise ManifestValidationError(f"Blank sample '{sample_id}' must have empty groups")
        if not all_blank and not raw_groups:
            raise ManifestValidationError(f"Non-blank sample '{sample_id}' requires groups")

        seen_group_ids: set[str] = set()
        seen_orders: set[int] = set()
        groups: list[GroupAnnotation] = []
        for g_idx, raw_grp in enumerate(raw_groups):
            if not isinstance(raw_grp, dict):
                raise ManifestValidationError(f"{sample_id}.groups[{g_idx}] must be an object")
            group_id = raw_grp.get("group_id")
            if not isinstance(group_id, str) or not group_id.strip():
                raise ManifestValidationError(f"{sample_id}.groups[{g_idx}].group_id required")
            if group_id in seen_group_ids:
                raise ManifestValidationError(f"Duplicate group_id '{group_id}' in '{sample_id}'")
            seen_group_ids.add(group_id)

            order = raw_grp.get("order")
            if isinstance(order, bool) or not isinstance(order, int) or order <= 0:
                raise ManifestValidationError(f"{group_id}.order must be a positive integer")
            if order in seen_orders:
                raise ManifestValidationError(f"Duplicate group order {order} in '{sample_id}'")
            seen_orders.add(order)

            g_script = raw_grp.get("script")
            if g_script not in VALID_SCRIPTS:
                raise ManifestValidationError(f"{group_id}.script invalid: {g_script!r}")
            g_kind = raw_grp.get("kind")
            if g_kind not in VALID_KINDS:
                raise ManifestValidationError(f"{group_id}.kind invalid: {g_kind!r}")

            source_text = raw_grp.get("source_text")
            expected_english = raw_grp.get("expected_english")
            if not isinstance(source_text, str) or not source_text.strip():
                raise ManifestValidationError(f"{group_id}.source_text must be non-empty")
            if not isinstance(expected_english, str) or not expected_english.strip():
                raise ManifestValidationError(f"{group_id}.expected_english must be non-empty")

            g_region_ids = raw_grp.get("region_ids")
            if not isinstance(g_region_ids, list) or not g_region_ids:
                raise ManifestValidationError(f"{group_id}.region_ids must be a non-empty list")
            if len(set(g_region_ids)) != len(g_region_ids):
                raise ManifestValidationError(f"{group_id}.region_ids contains duplicates")
            for rid in g_region_ids:
                if rid not in sample_region_ids:
                    raise ManifestValidationError(
                        f"{group_id} references unknown region_id '{rid}'"
                    )
                if region_to_group.get(rid) != group_id:
                    raise ManifestValidationError(
                        f"Region '{rid}' group_id mismatch with '{group_id}'"
                    )

            groups.append(
                GroupAnnotation(
                    group_id=group_id,
                    order=order,
                    script=g_script,
                    kind=g_kind,
                    enclosed=bool(raw_grp.get("enclosed", False)),
                    source_text=source_text,
                    expected_english=expected_english,
                    region_ids=tuple(g_region_ids),
                )
            )

        for rid, gid in region_to_group.items():
            if gid not in seen_group_ids:
                raise ManifestValidationError(
                    f"Region '{rid}' references missing group_id '{gid}' in '{sample_id}'"
                )

        if fixture_id in {"JA", "KO", "ZHS", "ZHT"} and not any(g.enclosed for g in groups):
            raise ManifestValidationError(
                f"Script fixture '{sample_id}' must include at least one enclosed bubble"
            )

        samples.append(
            SampleFixture(
                sample_id=sample_id,
                fixture_id=fixture_id,
                reading_direction=reading_direction,
                language=language,
                description=description,
                images=tuple(images),
                groups=tuple(sorted(groups, key=lambda g: g.order)),
                seam_type=seam_type,
                metadata=dict(raw_sample.get("metadata", {})),
            )
        )

    if require_all_fixture_ids:
        missing = sorted(REQUIRED_FIXTURE_IDS - seen_fixture_ids)
        if missing:
            raise ManifestValidationError(f"Missing required fixture IDs: {missing}")

        seam_samples = [s for s in samples if s.fixture_id == "SEAM"]
        has_pos = any(s.seam_type == "positive" and len(s.images) == 2 and len(s.groups) == 1 for s in seam_samples)
        has_neg = any(s.seam_type == "negative" and len(s.images) == 2 and len(s.groups) >= 2 for s in seam_samples)
        if not has_pos:
            raise ManifestValidationError("SEAM fixture requires a positive split-bubble pair (2 images, 1 group)")
        if not has_neg:
            raise ManifestValidationError("SEAM fixture requires a negative adjacent-bubble pair (2 images, >=2 groups)")

        art_samples = [s for s in samples if s.fixture_id == "ART"]
        has_blank = any(img.is_blank for s in art_samples for img in s.images)
        has_unboxed = any(
            reg.kind in {"sfx", "narration"} and not reg.enclosed
            for s in art_samples
            for img in s.images
            for reg in img.regions
        )
        if not has_blank:
            raise ManifestValidationError("ART fixture requires a blank page sample")
        if not has_unboxed:
            raise ManifestValidationError("ART fixture requires unboxed narration or SFX sample")

    return FixtureManifest(version=version, manifest_dir=manifest_dir, samples=tuple(samples))


def load_manifest(
    path: Path,
    *,
    require_all_fixture_ids: bool = True,
    verify_files_exist: bool = True,
) -> FixtureManifest:
    """Load and validate a JSON manifest file."""
    raw = json.loads(path.read_text(encoding="utf-8"))
    return validate_manifest_data(
        raw,
        path.parent,
        require_all_fixture_ids=require_all_fixture_ids,
        verify_files_exist=verify_files_exist,
    )
