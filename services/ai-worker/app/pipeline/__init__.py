"""Manglify Phase 2 detection, segmentation, association, OCR, and cleaning pipeline."""

from __future__ import annotations


class InferenceCancelledError(RuntimeError):
    """Raised when an active inference job is aborted via cancel_event."""
