"""Bounded streaming ingress, magic-byte checks, header dimension validation, and upright decode."""

from __future__ import annotations

import io
import logging
import warnings
from typing import Literal

from fastapi import Request
from PIL import Image, ImageOps, UnidentifiedImageError
from starlette.requests import ClientDisconnect

from app.schemas import WorkerErrorCode

# Prevent Pillow chunk-level debug logs if a runner configures root DEBUG logging.
logging.getLogger("PIL").setLevel(logging.WARNING)

ALLOWED_MEDIA_TYPES: dict[str, str] = {
    "image/jpeg": "JPEG",
    "image/png": "PNG",
    "image/webp": "WEBP",
}


class WorkerApiError(Exception):
    """Sanitized worker HTTP error mapped strictly to WorkerErrorResponse."""

    def __init__(
        self,
        status_code: int,
        code: WorkerErrorCode,
        *,
        retryable: bool = False,
    ) -> None:
        super().__init__(code)
        self.status_code = status_code
        self.code = code
        self.retryable = retryable


class ClientDisconnectedError(Exception):
    """Raised when the client disconnects before or during request processing."""


def parse_media_type(content_type: str | None) -> str:
    """Validate Content-Type strictly against permitted raster image formats."""
    if not content_type:
        raise WorkerApiError(415, "unsupported_media_type")
    mime = content_type.split(";", 1)[0].strip().lower()
    if mime not in ALLOWED_MEDIA_TYPES:
        raise WorkerApiError(415, "unsupported_media_type")
    return mime


def _sniff_known_format(data: bytes | bytearray | memoryview) -> str | None:
    """Return canonical format name or 'other' when magic bytes clearly identify a format."""
    if len(data) < 4:
        return None
    head = bytes(data[:16])
    if head.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if len(head) >= 8 and head.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if len(head) >= 12 and head[0:4] == b"RIFF" and head[8:12] == b"WEBP":
        return "image/webp"

    lowered = head.lstrip().lower()
    if (
        head.startswith(b"GIF87a")
        or head.startswith(b"GIF89a")
        or head.startswith(b"%PDF")
        or head.startswith(b"BM")
        or head.startswith(b"PK\x03\x04")
        or head.startswith(b"II*\x00")
        or head.startswith(b"MM\x00*")
        or lowered.startswith(b"<svg")
        or lowered.startswith(b"<?xml")
        or lowered.startswith(b"<html")
        or lowered.startswith(b"<!doctype")
    ):
        return "other"
    return None


async def read_bounded_image_stream(request: Request, max_bytes: int) -> tuple[bytearray, str]:
    """Stream raw request body incrementally, enforcing max_bytes before buffering."""
    media_type = parse_media_type(request.headers.get("content-type"))

    content_length_raw = request.headers.get("content-length")
    if content_length_raw is not None:
        try:
            content_length = int(content_length_raw.strip())
        except ValueError as exc:
            raise WorkerApiError(400, "invalid_options") from exc
        if content_length < 0:
            raise WorkerApiError(400, "invalid_options")
        if content_length == 0:
            raise WorkerApiError(422, "undecodable_image")
        if content_length > max_bytes:
            raise WorkerApiError(413, "payload_too_large")

    buf = bytearray()
    try:
        async for chunk in request.stream():
            if not chunk:
                continue
            if len(buf) + len(chunk) > max_bytes:
                raise WorkerApiError(413, "payload_too_large")
            buf.extend(chunk)
    except ClientDisconnect as exc:
        buf.clear()
        raise ClientDisconnectedError() from exc
    except Exception:
        buf.clear()
        raise

    if len(buf) == 0:
        buf.clear()
        raise WorkerApiError(422, "undecodable_image")

    return buf, media_type


def _composite_to_rgb(img: Image.Image) -> Image.Image:
    """Convert any decoded Pillow image cleanly to opaque RGB without turning alpha black."""
    if img.mode == "RGB":
        return img.copy()
    has_alpha = img.mode in ("RGBA", "LA", "PA") or (
        img.mode == "P" and "transparency" in img.info
    )
    if has_alpha:
        rgba = img.convert("RGBA")
        try:
            bg = Image.new("RGB", rgba.size, (255, 255, 255))
            bg.paste(rgba, mask=rgba.getchannel("A"))
            return bg
        finally:
            rgba.close()
    return img.convert("RGB")


def decode_bounded_image(
    raw_buf: bytearray,
    media_type: str,
    max_pixels: int,
) -> Image.Image:
    """Verify magic bytes and header dims BEFORE pixel decode, returning upright RGB."""
    expected_pil_fmt = ALLOWED_MEDIA_TYPES[media_type]
    sniffed = _sniff_known_format(raw_buf)
    if sniffed is not None and sniffed != media_type:
        raw_buf.clear()
        raise WorkerApiError(415, "unsupported_media_type")

    bio = io.BytesIO(raw_buf)
    raw_buf.clear()
    try:
        with warnings.catch_warnings():
            warnings.simplefilter("error", Image.DecompressionBombWarning)
            try:
                im = Image.open(bio, formats=(expected_pil_fmt,))
            except (Image.DecompressionBombError, Image.DecompressionBombWarning) as exc:
                raise WorkerApiError(413, "payload_too_large") from exc
            except (UnidentifiedImageError, OSError, SyntaxError, ValueError) as exc:
                raise WorkerApiError(422, "undecodable_image") from exc

            try:
                if im.format != expected_pil_fmt:
                    raise WorkerApiError(415, "unsupported_media_type")
                width, height = im.size
                if width <= 0 or height <= 0:
                    raise WorkerApiError(422, "undecodable_image")
                if width * height > max_pixels:
                    raise WorkerApiError(413, "payload_too_large")

                # Header dimensions validated; now safely decompress and orient upright
                try:
                    im.load()
                    upright = ImageOps.exif_transpose(im)
                except (Image.DecompressionBombError, Image.DecompressionBombWarning) as exc:
                    raise WorkerApiError(413, "payload_too_large") from exc
                except (OSError, SyntaxError, ValueError, RuntimeError) as exc:
                    raise WorkerApiError(422, "undecodable_image") from exc

                try:
                    uw, uh = upright.size
                    if uw <= 0 or uh <= 0 or uw * uh > max_pixels:
                        raise WorkerApiError(413, "payload_too_large")
                    return _composite_to_rgb(upright)
                finally:
                    if upright is not im:
                        upright.close()
            finally:
                im.close()
    finally:
        bio.close()


def effective_device_label(device: Literal["cpu", "cuda", "auto"], providers: list[str]) -> str:
    """Return canonical public device string ('cuda' or 'cpu')."""
    if device == "cpu":
        return "cpu"
    return "cuda" if any(
        (p[0] if isinstance(p, tuple) else p) == "CUDAExecutionProvider" for p in providers
    ) else "cpu"
