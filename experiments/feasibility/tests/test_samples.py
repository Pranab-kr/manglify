"""Phase 0 tests for fixture manifest completeness, validation, and determinism."""

from __future__ import annotations

import copy
import json
import sys
from pathlib import Path

import pytest

FEASIBILITY_DIR = Path(__file__).resolve().parent.parent
if str(FEASIBILITY_DIR) not in sys.path:
    sys.path.insert(0, str(FEASIBILITY_DIR))

from manifests import (  # noqa: E402
    REQUIRED_FIXTURE_IDS,
    ManifestValidationError,
    load_manifest,
    validate_manifest_data,
)

FIXTURES_MANIFEST = FEASIBILITY_DIR / "fixtures" / "manifest.json"
PRIVATE_MANIFEST = FEASIBILITY_DIR / "private" / "manifest.json"


def _minimal_valid_manifest() -> dict:
    """Return a minimal valid in-memory manifest covering all six fixture IDs."""
    return {
        "version": 1,
        "samples": [
            {
                "sample_id": "JA_1",
                "fixture_id": "JA",
                "reading_direction": "rtl",
                "language": "ja",
                "description": "JA test",
                "images": [
                    {
                        "image_id": "ja_img",
                        "path": "images/ja.png",
                        "width": 100,
                        "height": 100,
                        "is_blank": False,
                        "regions": [
                            {
                                "region_id": "ja-r1",
                                "group_id": "ja-g1",
                                "panel_id": "p1",
                                "kind": "speech",
                                "script": "ja",
                                "vertical": True,
                                "enclosed": True,
                                "source_text": "こんにちは",
                                "text_box": {"x": 0.1, "y": 0.1, "width": 0.2, "height": 0.3},
                                "safe_area": {"x": 0.1, "y": 0.1, "width": 0.2, "height": 0.3},
                            }
                        ],
                    }
                ],
                "groups": [
                    {
                        "group_id": "ja-g1",
                        "order": 1,
                        "script": "ja",
                        "kind": "speech",
                        "enclosed": True,
                        "source_text": "こんにちは",
                        "expected_english": "Hello",
                        "region_ids": ["ja-r1"],
                    }
                ],
            },
            {
                "sample_id": "KO_1",
                "fixture_id": "KO",
                "reading_direction": "vertical-strip",
                "language": "ko",
                "description": "KO test",
                "images": [
                    {
                        "image_id": "ko_img",
                        "path": "images/ko.png",
                        "width": 100,
                        "height": 200,
                        "is_blank": False,
                        "regions": [
                            {
                                "region_id": "ko-r1",
                                "group_id": "ko-g1",
                                "panel_id": "p1",
                                "kind": "speech",
                                "script": "ko",
                                "vertical": False,
                                "enclosed": True,
                                "source_text": "안녕",
                                "text_box": {"x": 0.1, "y": 0.1, "width": 0.3, "height": 0.2},
                                "safe_area": {"x": 0.1, "y": 0.1, "width": 0.3, "height": 0.2},
                            }
                        ],
                    }
                ],
                "groups": [
                    {
                        "group_id": "ko-g1",
                        "order": 1,
                        "script": "ko",
                        "kind": "speech",
                        "enclosed": True,
                        "source_text": "안녕",
                        "expected_english": "Hi",
                        "region_ids": ["ko-r1"],
                    }
                ],
            },
            {
                "sample_id": "ZHS_1",
                "fixture_id": "ZHS",
                "reading_direction": "ltr",
                "language": "zhs",
                "description": "ZHS test",
                "images": [
                    {
                        "image_id": "zhs_img",
                        "path": "images/zhs.png",
                        "width": 100,
                        "height": 100,
                        "is_blank": False,
                        "regions": [
                            {
                                "region_id": "zhs-r1",
                                "group_id": "zhs-g1",
                                "panel_id": "p1",
                                "kind": "speech",
                                "script": "zhs",
                                "vertical": False,
                                "enclosed": True,
                                "source_text": "开门",
                                "text_box": {"x": 0.1, "y": 0.1, "width": 0.3, "height": 0.2},
                                "safe_area": {"x": 0.1, "y": 0.1, "width": 0.3, "height": 0.2},
                            }
                        ],
                    }
                ],
                "groups": [
                    {
                        "group_id": "zhs-g1",
                        "order": 1,
                        "script": "zhs",
                        "kind": "speech",
                        "enclosed": True,
                        "source_text": "开门",
                        "expected_english": "Open the door",
                        "region_ids": ["zhs-r1"],
                    }
                ],
            },
            {
                "sample_id": "ZHT_1",
                "fixture_id": "ZHT",
                "reading_direction": "ltr",
                "language": "zht",
                "description": "ZHT test",
                "images": [
                    {
                        "image_id": "zht_img",
                        "path": "images/zht.png",
                        "width": 100,
                        "height": 100,
                        "is_blank": False,
                        "regions": [
                            {
                                "region_id": "zht-r1",
                                "group_id": "zht-g1",
                                "panel_id": "p1",
                                "kind": "speech",
                                "script": "zht",
                                "vertical": False,
                                "enclosed": True,
                                "source_text": "開門",
                                "text_box": {"x": 0.1, "y": 0.1, "width": 0.3, "height": 0.2},
                                "safe_area": {"x": 0.1, "y": 0.1, "width": 0.3, "height": 0.2},
                            }
                        ],
                    }
                ],
                "groups": [
                    {
                        "group_id": "zht-g1",
                        "order": 1,
                        "script": "zht",
                        "kind": "speech",
                        "enclosed": True,
                        "source_text": "開門",
                        "expected_english": "Open the door",
                        "region_ids": ["zht-r1"],
                    }
                ],
            },
            {
                "sample_id": "SEAM_POS",
                "fixture_id": "SEAM",
                "seam_type": "positive",
                "reading_direction": "vertical-strip",
                "language": "ko",
                "description": "Seam pos",
                "images": [
                    {
                        "image_id": "sp_top",
                        "path": "images/sp_top.png",
                        "width": 100,
                        "height": 100,
                        "is_blank": False,
                        "regions": [
                            {
                                "region_id": "sp-r1",
                                "group_id": "sp-g1",
                                "panel_id": "p1",
                                "kind": "speech",
                                "script": "ko",
                                "vertical": False,
                                "enclosed": True,
                                "source_text": "하나",
                                "text_box": {"x": 0.2, "y": 0.8, "width": 0.5, "height": 0.2},
                                "safe_area": {"x": 0.2, "y": 0.8, "width": 0.5, "height": 0.2},
                            }
                        ],
                    },
                    {
                        "image_id": "sp_bot",
                        "path": "images/sp_bot.png",
                        "width": 120,
                        "height": 100,
                        "is_blank": False,
                        "regions": [
                            {
                                "region_id": "sp-r2",
                                "group_id": "sp-g1",
                                "panel_id": "p1",
                                "kind": "speech",
                                "script": "ko",
                                "vertical": False,
                                "enclosed": True,
                                "source_text": "하나",
                                "text_box": {"x": 0.2, "y": 0.0, "width": 0.5, "height": 0.2},
                                "safe_area": {"x": 0.2, "y": 0.0, "width": 0.5, "height": 0.2},
                            }
                        ],
                    },
                ],
                "groups": [
                    {
                        "group_id": "sp-g1",
                        "order": 1,
                        "script": "ko",
                        "kind": "speech",
                        "enclosed": True,
                        "source_text": "하나",
                        "expected_english": "One",
                        "region_ids": ["sp-r1", "sp-r2"],
                    }
                ],
            },
            {
                "sample_id": "SEAM_NEG",
                "fixture_id": "SEAM",
                "seam_type": "negative",
                "reading_direction": "vertical-strip",
                "language": "ko",
                "description": "Seam neg",
                "images": [
                    {
                        "image_id": "sn_top",
                        "path": "images/sn_top.png",
                        "width": 100,
                        "height": 100,
                        "is_blank": False,
                        "regions": [
                            {
                                "region_id": "sn-r1",
                                "group_id": "sn-g1",
                                "panel_id": "p1",
                                "kind": "speech",
                                "script": "ko",
                                "vertical": False,
                                "enclosed": True,
                                "source_text": "첫째",
                                "text_box": {"x": 0.2, "y": 0.6, "width": 0.5, "height": 0.2},
                                "safe_area": {"x": 0.2, "y": 0.6, "width": 0.5, "height": 0.2},
                            }
                        ],
                    },
                    {
                        "image_id": "sn_bot",
                        "path": "images/sn_bot.png",
                        "width": 100,
                        "height": 100,
                        "is_blank": False,
                        "regions": [
                            {
                                "region_id": "sn-r2",
                                "group_id": "sn-g2",
                                "panel_id": "p2",
                                "kind": "speech",
                                "script": "ko",
                                "vertical": False,
                                "enclosed": True,
                                "source_text": "둘째",
                                "text_box": {"x": 0.2, "y": 0.1, "width": 0.5, "height": 0.2},
                                "safe_area": {"x": 0.2, "y": 0.1, "width": 0.5, "height": 0.2},
                            }
                        ],
                    },
                ],
                "groups": [
                    {
                        "group_id": "sn-g1",
                        "order": 1,
                        "script": "ko",
                        "kind": "speech",
                        "enclosed": True,
                        "source_text": "첫째",
                        "expected_english": "First",
                        "region_ids": ["sn-r1"],
                    },
                    {
                        "group_id": "sn-g2",
                        "order": 2,
                        "script": "ko",
                        "kind": "speech",
                        "enclosed": True,
                        "source_text": "둘째",
                        "expected_english": "Second",
                        "region_ids": ["sn-r2"],
                    },
                ],
            },
            {
                "sample_id": "ART_1",
                "fixture_id": "ART",
                "reading_direction": "rtl",
                "language": "ja",
                "description": "ART scene",
                "images": [
                    {
                        "image_id": "art_img",
                        "path": "images/art.png",
                        "width": 100,
                        "height": 100,
                        "is_blank": False,
                        "regions": [
                            {
                                "region_id": "art-r1",
                                "group_id": "art-g1",
                                "panel_id": "p1",
                                "kind": "sfx",
                                "script": "ja",
                                "vertical": False,
                                "enclosed": False,
                                "source_text": "ドゴォッ",
                                "text_box": {"x": 0.2, "y": 0.3, "width": 0.4, "height": 0.2},
                                "safe_area": None,
                            }
                        ],
                    }
                ],
                "groups": [
                    {
                        "group_id": "art-g1",
                        "order": 1,
                        "script": "ja",
                        "kind": "sfx",
                        "enclosed": False,
                        "source_text": "ドゴォッ",
                        "expected_english": "RUMBLE!",
                        "region_ids": ["art-r1"],
                    }
                ],
            },
            {
                "sample_id": "ART_BLANK",
                "fixture_id": "ART",
                "reading_direction": "rtl",
                "language": "unknown",
                "description": "Blank page",
                "images": [
                    {
                        "image_id": "blank_img",
                        "path": "images/blank.png",
                        "width": 100,
                        "height": 100,
                        "is_blank": True,
                        "regions": [],
                    }
                ],
                "groups": [],
            },
        ],
    }


@pytest.mark.parametrize("missing_fid", sorted(REQUIRED_FIXTURE_IDS))
def test_incomplete_manifest_missing_required_fixture_fails(tmp_path: Path, missing_fid: str) -> None:
    raw = _minimal_valid_manifest()
    raw["samples"] = [s for s in raw["samples"] if s["fixture_id"] != missing_fid]
    with pytest.raises(ManifestValidationError, match="Missing required fixture IDs"):
        validate_manifest_data(raw, tmp_path, require_all_fixture_ids=True, verify_files_exist=False)


def test_invalid_boxes_and_safe_areas_fail(tmp_path: Path) -> None:
    raw = _minimal_valid_manifest()
    raw["samples"][0]["images"][0]["regions"][0]["text_box"] = {
        "x": 0.8,
        "y": 0.1,
        "width": 0.3,
        "height": 0.2,
    }
    with pytest.raises(ManifestValidationError, match="right edge exceeds 1.0"):
        validate_manifest_data(raw, tmp_path, require_all_fixture_ids=True, verify_files_exist=False)

    raw2 = _minimal_valid_manifest()
    raw2["samples"][0]["images"][0]["regions"][0]["safe_area"] = None
    with pytest.raises(ManifestValidationError, match="requires a valid safe_area"):
        validate_manifest_data(raw2, tmp_path, require_all_fixture_ids=True, verify_files_exist=False)

    raw3 = _minimal_valid_manifest()
    art_sample = next(s for s in raw3["samples"] if s["sample_id"] == "ART_1")
    art_sample["images"][0]["regions"][0]["safe_area"] = {
        "x": 0.1,
        "y": 0.1,
        "width": 0.2,
        "height": 0.2,
    }
    with pytest.raises(ManifestValidationError, match="must keep safe_area null"):
        validate_manifest_data(raw3, tmp_path, require_all_fixture_ids=True, verify_files_exist=False)


def test_duplicate_ids_fail(tmp_path: Path) -> None:
    raw = _minimal_valid_manifest()
    dup = copy.deepcopy(raw["samples"][0])
    raw["samples"].append(dup)
    with pytest.raises(ManifestValidationError, match="Duplicate sample_id"):
        validate_manifest_data(raw, tmp_path, require_all_fixture_ids=True, verify_files_exist=False)

    raw2 = _minimal_valid_manifest()
    dup_reg = copy.deepcopy(raw2["samples"][0]["images"][0]["regions"][0])
    raw2["samples"][0]["images"][0]["regions"].append(dup_reg)
    with pytest.raises(ManifestValidationError, match="Duplicate region_id"):
        validate_manifest_data(raw2, tmp_path, require_all_fixture_ids=True, verify_files_exist=False)


def test_committed_synthetic_manifest_passes_all_checks() -> None:
    assert FIXTURES_MANIFEST.is_file(), f"Missing committed synthetic manifest: {FIXTURES_MANIFEST}"
    manifest = load_manifest(FIXTURES_MANIFEST, require_all_fixture_ids=True, verify_files_exist=True)
    found_ids = {s.fixture_id for s in manifest.samples}
    assert REQUIRED_FIXTURE_IDS.issubset(found_ids)

    # Check specific Phase 0 fixture requirements from docs/TESTING.md
    ja = manifest.by_id()["JA_PAGE"]
    assert ja.reading_direction == "rtl"
    assert len({r.panel_id for r in ja.images[0].regions}) >= 2
    assert any(r.vertical and r.enclosed for r in ja.images[0].regions)

    ko = manifest.by_id()["KO_STRIP"]
    assert ko.images[0].height > 1400
    assert len(ko.groups) >= 3

    zhs = manifest.by_id()["ZHS_PAGE"]
    zht = manifest.by_id()["ZHT_PAGE"]
    assert zhs.groups[0].source_text != zht.groups[0].source_text


def test_optional_private_manifest_validates_when_present() -> None:
    if not PRIVATE_MANIFEST.is_file():
        pytest.skip("Optional gitignored private manifest not present on disk")
    manifest = load_manifest(PRIVATE_MANIFEST, require_all_fixture_ids=False, verify_files_exist=True)
    assert len(manifest.samples) > 0


def test_fixture_generator_reproduces_manifest_deterministically(tmp_path: Path) -> None:
    from fixtures.generate_fixtures import WINDOWS_FONTS_DIR, generate_all_fixtures

    run_a = tmp_path / "run_a"
    run_b = tmp_path / "run_b"
    manifest_a = json.loads(generate_all_fixtures(run_a).read_text(encoding="utf-8"))
    manifest_b = json.loads(generate_all_fixtures(run_b).read_text(encoding="utf-8"))
    assert manifest_a == manifest_b

    # On Windows with the reference fonts installed, regenerated boxes also match the committed manifest byte-for-byte
    if sys.platform == "win32" and (WINDOWS_FONTS_DIR / "YuGothB.ttc").is_file():
        committed = json.loads(FIXTURES_MANIFEST.read_text(encoding="utf-8"))
        assert committed == manifest_a
