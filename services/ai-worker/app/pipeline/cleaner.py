"""Safe bubble interior cleaning hints (solid fills only for verified uniform bubbles)."""

from __future__ import annotations

import re
from dataclasses import dataclass

from app.pipeline.association import GroupedRegion
from app.schemas import CleaningMode

_HEX_COLOR_RE = re.compile(r"^#[0-9A-Fa-f]{6}$")


@dataclass(frozen=True)
class CleaningHint:
    """Safe placement/cleaning output for one grouped text region."""

    inner_box: tuple[int, int, int, int] | None
    fill_hex: str | None
    ink_hex: str | None


def compute_bubble_cleaning(
    region: GroupedRegion,
    cleaning: CleaningMode,
) -> CleaningHint:
    """Return safe innerBox and 6-digit fillHex only for verified enclosed uniform interiors.

    Unboxed, textured, or gradient regions always omit innerBox and fillHex so the client
    renders non-destructive adjacent captions instead of covering artwork. Inpainting patches
    remain disabled (patches=[]) until Phase 6.
    """
    if not region.enclosed or region.inner_box is None:
        return CleaningHint(inner_box=None, fill_hex=None, ink_hex=None)

    fill_hex: str | None = None
    if cleaning != "none" and region.fill_hex and _HEX_COLOR_RE.fullmatch(region.fill_hex):
        fill_hex = region.fill_hex.upper()

    return CleaningHint(
        inner_box=region.inner_box,
        fill_hex=fill_hex,
        ink_hex=region.ink_hex,
    )
