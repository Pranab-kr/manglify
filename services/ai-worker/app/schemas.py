"""Strict Pydantic v2 schemas matching contracts/v1/*.schema.json."""

from __future__ import annotations

import base64
import binascii
import math
import re
from typing import Annotated, Any, Literal

from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    field_validator,
    model_serializer,
    model_validator,
)

CONTRACT_VERSION = 1
MAX_SAFE_INT = 9_007_199_254_740_991
MAX_PATCH_BYTES = 4 * 1024 * 1024
MAX_PATCH_BASE64_LENGTH = ((MAX_PATCH_BYTES + 2) // 3) * 4
MAX_PATCH_PIXELS = 32_000_000

_BASE64_RE = re.compile(r"^[A-Za-z0-9+/]+={0,2}$")
_HEX_COLOR_RE = re.compile(r"^#[0-9A-Fa-f]{6}$")

SourceLanguage = Literal["auto", "ja", "ko", "zh"]
TargetLanguage = Literal["en"]
ReadingDirection = Literal["rtl", "ltr", "vertical-strip"]
CleaningMode = Literal["none", "solid", "inpaint"]
BubbleKind = Literal["speech", "caption", "sfx", "unknown"]
DetectedLanguage = Literal["ja", "ko", "zh", "unknown"]
WorkerSupportedLanguage = Literal["ja", "ko", "zh"]
WorkerErrorCode = Literal[
    "invalid_options",
    "unauthorized",
    "forbidden",
    "payload_too_large",
    "unsupported_media_type",
    "undecodable_image",
    "queue_full",
    "model_unavailable",
    "internal_error",
]
TranslationFailureCode = Literal["missing", "invalid", "refused", "unavailable"]

StrictUnitFloat = Annotated[float, Field(ge=0.0, le=1.0, allow_inf_nan=False)]
StrictPositiveUnitFloat = Annotated[float, Field(gt=0.0, le=1.0, allow_inf_nan=False)]
StrictPositiveInt = Annotated[int, Field(ge=1, le=MAX_SAFE_INT)]
StrictNonNegInt = Annotated[int, Field(ge=0, le=MAX_SAFE_INT)]
StrictPositiveFloat = Annotated[float, Field(gt=0.0, allow_inf_nan=False)]
StrictNonNegFloat = Annotated[float, Field(ge=0.0, allow_inf_nan=False)]
HexColor = Annotated[str, Field(pattern=_HEX_COLOR_RE)]
NonEmptyStr = Annotated[str, Field(min_length=1)]


def inspect_webp_base64(webp_base64: str) -> tuple[int, int, int] | None:
    """Validate raw base64 WebP RIFF/VP8/VP8L/VP8X header and return (w, h, bytes) or None."""
    if (
        not webp_base64
        or len(webp_base64) > MAX_PATCH_BASE64_LENGTH
        or len(webp_base64) % 4 != 0
        or not _BASE64_RE.fullmatch(webp_base64)
    ):
        return None
    try:
        raw = base64.b64decode(webp_base64, validate=True)
    except (binascii.Error, ValueError):
        return None

    if len(raw) < 25 or len(raw) > MAX_PATCH_BYTES:
        return None
    if raw[0:4] != b"RIFF" or raw[8:12] != b"WEBP":
        return None

    chunk_type = raw[12:16]
    if chunk_type == b"VP8 ":
        if len(raw) < 30 or raw[23:26] != b"\x9d\x01\x2a":
            return None
        width = int.from_bytes(raw[26:28], "little") & 0x3FFF
        height = int.from_bytes(raw[28:30], "little") & 0x3FFF
    elif chunk_type == b"VP8L":
        if len(raw) < 25 or raw[20] != 0x2F:
            return None
        b0, b1, b2, b3 = raw[21], raw[22], raw[23], raw[24]
        width = (b0 | ((b1 & 0x3F) << 8)) + 1
        height = (((b1 >> 6) | (b2 << 2) | ((b3 & 0x0F) << 10)) & 0x3FFF) + 1
    elif chunk_type == b"VP8X":
        if len(raw) < 30:
            return None
        width = int.from_bytes(raw[24:27], "little") + 1
        height = int.from_bytes(raw[27:30], "little") + 1
    else:
        return None

    if width <= 0 or height <= 0 or width * height > MAX_PATCH_PIXELS:
        return None
    return width, height, len(raw)


def _reject_explicit_null_optionals(data: Any, optional_keys: tuple[str, ...]) -> Any:
    if isinstance(data, dict):
        for key in optional_keys:
            if key in data and data[key] is None:
                raise ValueError(f"Optional field '{key}' must be omitted rather than null")
    return data


class _StrictContractModel(BaseModel):
    """Base contract model enforcing strict types and rejecting unknown fields."""

    model_config = ConfigDict(extra="forbid", strict=True)


class OcrOptions(_StrictContractModel):
    """Query options accepted by POST /api/v1/ocr."""

    sourceLang: SourceLanguage
    readingDirection: ReadingDirection
    cleaning: CleaningMode


class Box(_StrictContractModel):
    """Normalized rectangle in [0, 1] upright image coordinates."""

    x: StrictUnitFloat
    y: StrictUnitFloat
    width: StrictPositiveUnitFloat
    height: StrictPositiveUnitFloat

    @model_validator(mode="after")
    def _validate_bounds(self) -> "Box":
        if not (math.isfinite(self.x) and math.isfinite(self.y)):
            raise ValueError("Box origin must be finite")
        if self.x + self.width > 1.0:
            raise ValueError("Box right edge (x + width) must be at most 1")
        if self.y + self.height > 1.0:
            raise ValueError("Box bottom edge (y + height) must be at most 1")
        return self


class OcrBubble(_StrictContractModel):
    """Detected and recognized dialogue, caption, or SFX region."""

    id: NonEmptyStr
    textBox: Box
    innerBox: Box | None = None
    groupId: NonEmptyStr | None = None
    panelId: NonEmptyStr | None = None
    kind: BubbleKind
    vertical: bool
    sourceText: str
    confidence: StrictUnitFloat | None
    fillHex: HexColor | None = None

    @model_validator(mode="before")
    @classmethod
    def _reject_null_optionals(cls, data: Any) -> Any:
        return _reject_explicit_null_optionals(
            data, ("innerBox", "groupId", "panelId", "fillHex")
        )

    @model_serializer(mode="wrap")
    def _serialize_wire(self, handler: Any) -> dict[str, Any]:
        raw: dict[str, Any] = handler(self)
        # Keep nullable `confidence` present while omitting unset optional keys
        return {k: v for k, v in raw.items() if k == "confidence" or v is not None}


class TemporaryPatch(_StrictContractModel):
    """Temporary cleaned WebP patch referencing an OcrBubble ID."""

    id: NonEmptyStr
    bounds: Box
    webpBase64: Annotated[str, Field(min_length=1, max_length=MAX_PATCH_BASE64_LENGTH)]

    @field_validator("webpBase64")
    @classmethod
    def _validate_webp(cls, value: str) -> str:
        if inspect_webp_base64(value) is None:
            raise ValueError(
                "webpBase64 must be valid bounded raw base64 WebP data within pixel limits"
            )
        return value


class OcrPage(_StrictContractModel):
    """Worker OCR response payload matching contracts/v1/ocr-page.schema.json."""

    version: Literal[1]
    width: StrictPositiveInt
    height: StrictPositiveInt
    pipelineVersion: NonEmptyStr
    detectedLanguage: DetectedLanguage
    bubbles: list[OcrBubble]
    patches: list[TemporaryPatch]
    timingMs: StrictNonNegFloat

    @field_validator("version", mode="before")
    @classmethod
    def _reject_bool_version(cls, value: Any) -> Any:
        if isinstance(value, bool):
            raise ValueError("version must be integer 1, not bool")
        return value

    @model_validator(mode="after")
    def _validate_ids(self) -> "OcrPage":
        bubble_ids: set[str] = set()
        for bubble in self.bubbles:
            if bubble.id in bubble_ids:
                raise ValueError(f"Duplicate bubble ID: {bubble.id}")
            bubble_ids.add(bubble.id)

        patch_ids: set[str] = set()
        for patch in self.patches:
            if patch.id in patch_ids:
                raise ValueError(f"Duplicate patch ID: {patch.id}")
            patch_ids.add(patch.id)
            if patch.id not in bubble_ids:
                raise ValueError(f"Orphan patch ID does not reference a bubble: {patch.id}")
        return self


class WorkerLimits(_StrictContractModel):
    """Configured resource and queue ceilings reported by GET /health."""

    maxBytes: StrictPositiveInt
    maxPixels: StrictPositiveInt
    maxConcurrent: StrictPositiveInt
    maxQueue: StrictNonNegInt


class WorkerHealthResponse(_StrictContractModel):
    """Worker health response matching contracts/v1/worker-health.schema.json."""

    version: Literal[1]
    device: NonEmptyStr
    languages: Annotated[list[WorkerSupportedLanguage], Field(min_length=1)]
    pipelineVersion: NonEmptyStr
    inpainting: bool
    limits: WorkerLimits

    @field_validator("version", mode="before")
    @classmethod
    def _reject_bool_version(cls, value: Any) -> Any:
        if isinstance(value, bool):
            raise ValueError("version must be integer 1, not bool")
        return value


class WorkerErrorResponse(_StrictContractModel):
    """Sanitized worker error payload matching contracts/v1/worker-error.schema.json."""

    version: Literal[1]
    code: WorkerErrorCode
    retryable: bool

    @field_validator("version", mode="before")
    @classmethod
    def _reject_bool_version(cls, value: Any) -> Any:
        if isinstance(value, bool):
            raise ValueError("version must be integer 1, not bool")
        return value


class Line(_StrictContractModel):
    """Ordered dialogue entry."""

    id: NonEmptyStr
    text: str


class SeriesGlossaryTerm(_StrictContractModel):
    """Glossary term rule."""

    source: NonEmptyStr
    target: NonEmptyStr
    notes: str | None = None

    @model_validator(mode="before")
    @classmethod
    def _reject_null_optionals(cls, data: Any) -> Any:
        return _reject_explicit_null_optionals(data, ("notes",))

    @model_serializer(mode="wrap")
    def _serialize_wire(self, handler: Any) -> dict[str, Any]:
        raw: dict[str, Any] = handler(self)
        return {k: v for k, v in raw.items() if v is not None}


class SeriesGlossary(_StrictContractModel):
    """Series glossary metadata."""

    seriesId: NonEmptyStr
    terms: list[SeriesGlossaryTerm]
    tone: str | None = None

    @model_validator(mode="before")
    @classmethod
    def _reject_null_optionals(cls, data: Any) -> Any:
        return _reject_explicit_null_optionals(data, ("tone",))

    @model_serializer(mode="wrap")
    def _serialize_wire(self, handler: Any) -> dict[str, Any]:
        raw: dict[str, Any] = handler(self)
        return {k: v for k, v in raw.items() if v is not None}


class PageContextEntry(_StrictContractModel):
    """Previous page summary entry in context window."""

    pageIndex: StrictNonNegInt
    source: str
    translated: str


class TranslatePageRequest(_StrictContractModel):
    """Client translation request contract."""

    pageId: NonEmptyStr
    sourceLang: SourceLanguage
    targetLang: TargetLanguage
    readingDirection: ReadingDirection
    lines: list[Line]
    glossary: SeriesGlossary
    context: list[PageContextEntry]

    @model_validator(mode="after")
    def _validate_unique_lines(self) -> "TranslatePageRequest":
        seen: set[str] = set()
        for line in self.lines:
            if line.id in seen:
                raise ValueError(f"Duplicate request line ID: {line.id}")
            seen.add(line.id)
        return self


class TranslationFailure(_StrictContractModel):
    """Per-line translation failure entry."""

    id: NonEmptyStr
    code: TranslationFailureCode


class TranslatePageResponse(_StrictContractModel):
    """Client translation response contract."""

    lines: list[Line]
    failures: list[TranslationFailure]
    providerId: NonEmptyStr
    model: NonEmptyStr

    @model_validator(mode="after")
    def _validate_unique_ids(self) -> "TranslatePageResponse":
        line_ids: set[str] = set()
        for line in self.lines:
            if line.id in line_ids:
                raise ValueError(f"Duplicate response line ID: {line.id}")
            line_ids.add(line.id)

        failure_ids: set[str] = set()
        for failure in self.failures:
            if failure.id in failure_ids:
                raise ValueError(f"Duplicate response failure ID: {failure.id}")
            if failure.id in line_ids:
                raise ValueError(f"ID cannot appear in both lines and failures: {failure.id}")
            failure_ids.add(failure.id)
        return self


class OcrRecord(_StrictContractModel):
    """Allowlisted OCR cache record."""

    width: StrictPositiveInt
    height: StrictPositiveInt
    pipelineVersion: NonEmptyStr
    detectedLanguage: DetectedLanguage
    bubbles: list[OcrBubble]

    @model_validator(mode="after")
    def _validate_unique_bubbles(self) -> "OcrRecord":
        seen: set[str] = set()
        for bubble in self.bubbles:
            if bubble.id in seen:
                raise ValueError(f"Duplicate bubble ID: {bubble.id}")
            seen.add(bubble.id)
        return self


class TranslationRecord(_StrictContractModel):
    """Allowlisted translation cache record."""

    lines: list[Line]
    providerId: NonEmptyStr
    model: NonEmptyStr

    @model_validator(mode="after")
    def _validate_unique_lines(self) -> "TranslationRecord":
        seen: set[str] = set()
        for line in self.lines:
            if line.id in seen:
                raise ValueError(f"Duplicate line ID: {line.id}")
            seen.add(line.id)
        return self


class EditTypography(_StrictContractModel):
    """Optional typography overrides for user edits."""

    fontFamily: NonEmptyStr | None = None
    fontSizePx: StrictPositiveFloat | None = None
    colorHex: HexColor | None = None
    fillHex: HexColor | None = None
    align: Literal["left", "center", "right"] | None = None
    lineHeight: StrictPositiveFloat | None = None

    @model_validator(mode="before")
    @classmethod
    def _reject_null_optionals(cls, data: Any) -> Any:
        return _reject_explicit_null_optionals(
            data, ("fontFamily", "fontSizePx", "colorHex", "fillHex", "align", "lineHeight")
        )

    @model_serializer(mode="wrap")
    def _serialize_wire(self, handler: Any) -> dict[str, Any]:
        raw: dict[str, Any] = handler(self)
        return {k: v for k, v in raw.items() if v is not None}


class EditRecord(_StrictContractModel):
    """Allowlisted manual edit record."""

    projectId: NonEmptyStr
    sourceDigest: NonEmptyStr
    regionId: NonEmptyStr
    revision: StrictNonNegInt
    correctedSourceText: str | None = None
    correctedTranslation: str | None = None
    textBox: Box | None = None
    innerBox: Box | None = None
    typography: EditTypography | None = None

    @model_validator(mode="before")
    @classmethod
    def _reject_null_optionals(cls, data: Any) -> Any:
        return _reject_explicit_null_optionals(
            data,
            (
                "correctedSourceText",
                "correctedTranslation",
                "textBox",
                "innerBox",
                "typography",
            ),
        )

    @model_serializer(mode="wrap")
    def _serialize_wire(self, handler: Any) -> dict[str, Any]:
        raw: dict[str, Any] = handler(self)
        return {k: v for k, v in raw.items() if v is not None}


def validate_translation_coverage(
    request: TranslatePageRequest,
    response: TranslatePageResponse,
) -> TranslatePageResponse:
    """Verify every requested line ID appears exactly once across response lines/failures."""
    requested_ids = {line.id for line in request.lines}
    covered_ids = {line.id for line in response.lines} | {f.id for f in response.failures}
    extra_ids = sorted(covered_ids - requested_ids)
    missing_ids = [line.id for line in request.lines if line.id not in covered_ids]
    if extra_ids or missing_ids:
        raise ValueError(
            f"Translation coverage mismatch (missing={missing_ids}, extra={extra_ids})"
        )
    return response


_KIND_TO_MODEL: dict[str, type[BaseModel]] = {
    "ocr-options": OcrOptions,
    "ocr-page": OcrPage,
    "worker-health": WorkerHealthResponse,
    "worker-error": WorkerErrorResponse,
    "translate-page-request": TranslatePageRequest,
    "translate-page-response": TranslatePageResponse,
    "ocr-record": OcrRecord,
    "translation-record": TranslationRecord,
    "edit-record": EditRecord,
}


def parse_contract_by_kind(kind: str, raw: Any) -> Any:
    """Validate a raw JSON payload against the named contracts/v1 kind."""
    if kind == "translation-coverage":
        if not isinstance(raw, dict) or "request" not in raw or "response" not in raw:
            raise ValueError("translation-coverage fixture requires 'request' and 'response'")
        req = TranslatePageRequest.model_validate(raw["request"])
        res = TranslatePageResponse.model_validate(raw["response"])
        return validate_translation_coverage(req, res)
    model_cls = _KIND_TO_MODEL.get(kind)
    if model_cls is None:
        raise KeyError(f"Unknown contract kind: {kind!r}")
    return model_cls.model_validate(raw)
