import { type Box, BoxSchema, type PixelBox, type Size2D } from "@manglify/shared/contracts";

export const MAX_CAPTURE_BYTES = 16 * 1024 * 1024;
export const MAX_CAPTURE_PIXELS = 32_000_000;
export const DEFAULT_TILE_WINDOW_PX = 1400;
export const DEFAULT_TILE_OVERLAP_PX = 250;

export interface BoundedCapturePlan {
  sourceWidth: number;
  sourceHeight: number;
  targetWidth: number;
  targetHeight: number;
  cropPx: PixelBox;
  boundsInSource: Box;
  downscaled: boolean;
}

export type ElementCaptureResult =
  | {
      status: "captured";
      bytes: Uint8Array;
      mimeType: "image/png" | "image/jpeg" | "image/webp";
      width: number;
      height: number;
      sourceWidth: number;
      sourceHeight: number;
      boundsInSource: Box;
    }
  | {
      status: "needs_background_cdn";
      origin: string;
      message: string;
    }
  | {
      status: "restricted_tainted";
      message: string;
    }
  | {
      status: "unsupported";
      message: string;
    };

export function computeBoundedCaptureDimensions(
  sourceWidth: number,
  sourceHeight: number,
  cropBounds?: Box,
  maxPixels = MAX_CAPTURE_PIXELS,
): BoundedCapturePlan {
  const safeSrcW = Math.max(1, Math.round(sourceWidth));
  const safeSrcH = Math.max(1, Math.round(sourceHeight));
  const boundsInSource = cropBounds
    ? BoxSchema.parse(cropBounds)
    : { x: 0, y: 0, width: 1, height: 1 };

  const cropPx: PixelBox = {
    x: Math.floor(boundsInSource.x * safeSrcW),
    y: Math.floor(boundsInSource.y * safeSrcH),
    width: Math.max(1, Math.round(boundsInSource.width * safeSrcW)),
    height: Math.max(1, Math.round(boundsInSource.height * safeSrcH)),
  };

  let targetWidth = cropPx.width;
  let targetHeight = cropPx.height;
  let downscaled = false;

  const totalPixels = targetWidth * targetHeight;
  if (totalPixels > maxPixels) {
    const scale = Math.sqrt(maxPixels / totalPixels);
    targetWidth = Math.max(1, Math.floor(targetWidth * scale));
    targetHeight = Math.max(1, Math.floor(targetHeight * scale));
    downscaled = true;
  }

  return {
    sourceWidth: safeSrcW,
    sourceHeight: safeSrcH,
    targetWidth,
    targetHeight,
    cropPx,
    boundsInSource,
    downscaled,
  };
}

export function planBoundedTiles(
  sourceWidth: number,
  sourceHeight: number,
  windowHeightPx = DEFAULT_TILE_WINDOW_PX,
  overlapPx = DEFAULT_TILE_OVERLAP_PX,
): Box[] {
  const safeW = Math.max(1, Math.round(sourceWidth));
  const safeH = Math.max(1, Math.round(sourceHeight));
  if (safeH <= windowHeightPx && safeW * safeH <= MAX_CAPTURE_PIXELS) {
    return [{ x: 0, y: 0, width: 1, height: 1 }];
  }

  const maxHByPixels = Math.max(1, Math.floor(MAX_CAPTURE_PIXELS / safeW));
  const winH = Math.min(Math.max(1, windowHeightPx), maxHByPixels);
  const step = Math.max(1, winH - Math.min(overlapPx, Math.floor(winH / 2)));

  const tiles: Box[] = [];
  let yPx = 0;
  while (yPx < safeH) {
    const remaining = safeH - yPx;
    const hPx = Math.min(winH, remaining);
    const actualY = hPx < winH && safeH > winH ? Math.max(0, safeH - winH) : yPx;
    const actualH = Math.min(winH, safeH - actualY);

    tiles.push(
      BoxSchema.parse({
        x: 0,
        y: actualY / safeH,
        width: 1,
        height: actualH / safeH,
      }),
    );

    if (actualY + actualH >= safeH) {
      break;
    }
    yPx += step;
  }

  return tiles;
}

export function mapVisibleCaptureBoxToSource(
  boxInCrop: Box,
  selectionViewportRect: PixelBox,
  targetElementRect: PixelBox,
): Box {
  const validCropBox = BoxSchema.parse(boxInCrop);
  const absX = selectionViewportRect.x + validCropBox.x * selectionViewportRect.width;
  const absY = selectionViewportRect.y + validCropBox.y * selectionViewportRect.height;
  const absW = validCropBox.width * selectionViewportRect.width;
  const absH = validCropBox.height * selectionViewportRect.height;

  const targetW = Math.max(1, targetElementRect.width);
  const targetH = Math.max(1, targetElementRect.height);

  const relX0 = Math.max(0, Math.min(1 - 1e-4, (absX - targetElementRect.x) / targetW));
  const relY0 = Math.max(0, Math.min(1 - 1e-4, (absY - targetElementRect.y) / targetH));
  const relX1 = Math.max(relX0 + 1e-4, Math.min(1, (absX + absW - targetElementRect.x) / targetW));
  const relY1 = Math.max(relY0 + 1e-4, Math.min(1, (absY + absH - targetElementRect.y) / targetH));

  return BoxSchema.parse({
    x: relX0,
    y: relY0,
    width: relX1 - relX0,
    height: relY1 - relY0,
  });
}

async function encodeCanvasToBoundedBytes(
  canvas: HTMLCanvasElement,
  maxBytes: number,
): Promise<{ bytes: Uint8Array; mimeType: "image/png" | "image/jpeg" | "image/webp" }> {
  const toBytes = async (
    mime: "image/png" | "image/jpeg" | "image/webp",
    quality?: number,
  ): Promise<Uint8Array> => {
    const blob = await new Promise<Blob>((resolve, reject) => {
      try {
        canvas.toBlob(
          (result) => {
            if (result) resolve(result);
            else reject(new Error(`Canvas encoding failed for ${mime}.`));
          },
          mime,
          quality,
        );
      } catch (err) {
        reject(err);
      }
    });
    return new Uint8Array(await blob.arrayBuffer());
  };

  const png = await toBytes("image/png");
  if (png.byteLength <= maxBytes) {
    return { bytes: png, mimeType: "image/png" };
  }

  for (const quality of [0.92, 0.82, 0.72]) {
    const webp = await toBytes("image/webp", quality);
    if (webp.byteLength <= maxBytes) {
      return { bytes: webp, mimeType: "image/webp" };
    }
  }

  throw new Error(
    `Captured region exceeds ${maxBytes} byte worker limit even after WebP compression.`,
  );
}

const PLACEHOLDER_SRC_RE =
  /(?:^data:image\/)|(?:\/|^)(?:blank|spacer|placeholder|loading|spinner|loader|lazy|pixel|1x1)(?:[._-]|$)/i;

export function isPlaceholderImageSrc(url: string): boolean {
  const trimmed = url.trim();
  if (!trimmed) return true;
  if (trimmed.startsWith("data:image/")) return true;
  return PLACEHOLDER_SRC_RE.test(trimmed);
}

export async function captureElementPixels(
  el: Element,
  options: {
    pageOrigin?: string | undefined;
    expectedUrl?: string | undefined;
    cropBounds?: Box | undefined;
    maxBytes?: number | undefined;
    maxPixels?: number | undefined;
  } = {},
): Promise<ElementCaptureResult> {
  const maxBytes = options.maxBytes ?? MAX_CAPTURE_BYTES;
  const maxPixels = options.maxPixels ?? MAX_CAPTURE_PIXELS;

  if (el instanceof HTMLVideoElement || el.hasAttribute("data-drm-protected")) {
    return {
      status: "unsupported",
      message: "Protected, DRM, or video media cannot be captured. Original page preserved.",
    };
  }

  if (el instanceof HTMLCanvasElement) {
    if (el.width <= 0 || el.height <= 0) {
      return {
        status: "unsupported",
        message: "Canvas has zero pixel dimensions.",
      };
    }

    const plan = computeBoundedCaptureDimensions(
      el.width,
      el.height,
      options.cropBounds,
      maxPixels,
    );
    try {
      const target =
        !options.cropBounds && !plan.downscaled
          ? el
          : (() => {
              const copy = document.createElement("canvas");
              copy.width = plan.targetWidth;
              copy.height = plan.targetHeight;
              const ctx = copy.getContext("2d");
              if (!ctx) throw new Error("Unable to acquire 2D context for canvas capture.");
              ctx.drawImage(
                el,
                plan.cropPx.x,
                plan.cropPx.y,
                plan.cropPx.width,
                plan.cropPx.height,
                0,
                0,
                plan.targetWidth,
                plan.targetHeight,
              );
              return copy;
            })();
      const encoded = await encodeCanvasToBoundedBytes(target, maxBytes);
      return {
        status: "captured",
        bytes: encoded.bytes,
        mimeType: encoded.mimeType,
        width: plan.targetWidth,
        height: plan.targetHeight,
        sourceWidth: plan.sourceWidth,
        sourceHeight: plan.sourceHeight,
        boundsInSource: plan.boundsInSource,
      };
    } catch (err) {
      if (err instanceof DOMException && err.name === "SecurityError") {
        return {
          status: "restricted_tainted",
          message:
            "This canvas is cross-origin tainted and cannot be read directly. Use manual visible-area capture or an open reader source.",
        };
      }
      return {
        status: "unsupported",
        message: err instanceof Error ? err.message : "Canvas capture failed.",
      };
    }
  }

  if (!(el instanceof HTMLImageElement)) {
    return {
      status: "unsupported",
      message: "Unsupported element type; select an image or canvas reader page.",
    };
  }

  const srcUrl = (el.currentSrc || el.getAttribute("src") || el.src || "").trim();
  const pageOrigin = options.pageOrigin ?? globalThis.location?.origin ?? "http://localhost";
  const expectedUrl = options.expectedUrl?.trim();
  const hasRealExpectedHttpUrl =
    Boolean(expectedUrl) &&
    (expectedUrl?.startsWith("http://") || expectedUrl?.startsWith("https://")) &&
    !isPlaceholderImageSrc(expectedUrl ?? "");

  // Guard against capturing a decoded 1x1 data:image/gif or loading-spinner.gif placeholder
  // when the element's real image URL (e.g. data-src) has not swapped into src yet.
  if (hasRealExpectedHttpUrl && expectedUrl) {
    const srcLooksPlaceholder =
      !srcUrl ||
      isPlaceholderImageSrc(srcUrl) ||
      (srcUrl !== expectedUrl && (el.naturalWidth < 120 || el.naturalHeight < 120));
    if (srcLooksPlaceholder) {
      try {
        const expectedOrigin = new URL(expectedUrl, pageOrigin).origin;
        if (expectedOrigin !== pageOrigin) {
          return {
            status: "needs_background_cdn",
            origin: expectedOrigin,
            message: `Cross-origin lazy image at ${expectedOrigin} has not loaded in DOM yet; using background fetch.`,
          };
        }
      } catch {
        // Fall through to unsupported so content script waits for image load
      }
      return {
        status: "unsupported",
        message:
          "Image is still showing a lazy placeholder and has not decoded the real panel yet.",
      };
    }
  }

  if (!srcUrl || el.naturalWidth <= 0 || el.naturalHeight <= 0) {
    return {
      status: "unsupported",
      message: "Image has not decoded any pixels yet or is unavailable.",
    };
  }

  let imageOrigin = pageOrigin;
  try {
    imageOrigin = new URL(srcUrl, pageOrigin).origin;
  } catch {
    return {
      status: "unsupported",
      message: "Image source URL could not be resolved.",
    };
  }

  const plan = computeBoundedCaptureDimensions(
    el.naturalWidth,
    el.naturalHeight,
    options.cropBounds,
    maxPixels,
  );
  const canvas = document.createElement("canvas");
  canvas.width = plan.targetWidth;
  canvas.height = plan.targetHeight;
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    return {
      status: "unsupported",
      message: "Unable to create 2D canvas context for local pixel readback.",
    };
  }

  try {
    ctx.drawImage(
      el,
      plan.cropPx.x,
      plan.cropPx.y,
      plan.cropPx.width,
      plan.cropPx.height,
      0,
      0,
      plan.targetWidth,
      plan.targetHeight,
    );
    const encoded = await encodeCanvasToBoundedBytes(canvas, maxBytes);
    return {
      status: "captured",
      bytes: encoded.bytes,
      mimeType: encoded.mimeType,
      width: plan.targetWidth,
      height: plan.targetHeight,
      sourceWidth: plan.sourceWidth,
      sourceHeight: plan.sourceHeight,
      boundsInSource: plan.boundsInSource,
    };
  } catch (err) {
    if (err instanceof DOMException && err.name === "SecurityError") {
      if (imageOrigin !== pageOrigin) {
        return {
          status: "needs_background_cdn",
          origin: imageOrigin,
          message: `Cross-origin image at ${imageOrigin} blocks direct readback; CDN permission is required.`,
        };
      }
      return {
        status: "restricted_tainted",
        message: "Image readback blocked by browser security policy. Try visible-area capture.",
      };
    }
    return {
      status: "unsupported",
      message: err instanceof Error ? err.message : "Image capture failed.",
    };
  }
}

export function decodeDataUrlToBytes(dataUrl: string): { bytes: Uint8Array; mimeType: string } {
  const match = /^data:([^;]+);base64,(.+)$/.exec(dataUrl.trim());
  if (!match) {
    throw new Error("Invalid data URL for visible-tab capture.");
  }
  const mimeType = match[1] ?? "image/png";
  const b64 = match[2] ?? "";
  const binary = globalThis.atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return { bytes, mimeType };
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return globalThis.btoa(binary);
}

export function base64ToBytes(base64: string): Uint8Array {
  const binary = globalThis.atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export async function cropCapturedImageBytes(
  imageBytes: Uint8Array,
  cropRectPx: PixelBox,
  viewportSize?: Size2D,
  devicePixelRatio = 1,
): Promise<{ bytes: Uint8Array; mimeType: "image/png"; width: number; height: number }> {
  if (
    !Number.isFinite(cropRectPx.width) ||
    !Number.isFinite(cropRectPx.height) ||
    cropRectPx.width <= 0 ||
    cropRectPx.height <= 0
  ) {
    throw new Error("Visible-area crop selection must have positive width and height.");
  }

  if (typeof globalThis.createImageBitmap !== "function") {
    throw new Error("ImageBitmap decoding is unavailable in this context.");
  }

  const rawCopy = new Uint8Array(imageBytes.byteLength);
  rawCopy.set(imageBytes);
  const blob = new Blob([rawCopy], { type: "image/png" });
  const bitmap = await globalThis.createImageBitmap(blob);

  try {
    const scaleX =
      viewportSize && viewportSize.width > 0 ? bitmap.width / viewportSize.width : devicePixelRatio;
    const scaleY =
      viewportSize && viewportSize.height > 0
        ? bitmap.height / viewportSize.height
        : devicePixelRatio;

    const sx = Math.max(0, Math.min(bitmap.width - 1, Math.round(cropRectPx.x * scaleX)));
    const sy = Math.max(0, Math.min(bitmap.height - 1, Math.round(cropRectPx.y * scaleY)));
    const sw = Math.max(1, Math.min(bitmap.width - sx, Math.round(cropRectPx.width * scaleX)));
    const sh = Math.max(1, Math.min(bitmap.height - sy, Math.round(cropRectPx.height * scaleY)));

    const bounded = computeBoundedCaptureDimensions(sw, sh);

    if (typeof globalThis.OffscreenCanvas === "function") {
      const canvas = new globalThis.OffscreenCanvas(bounded.targetWidth, bounded.targetHeight);
      const ctx = canvas.getContext("2d");
      if (!ctx) {
        throw new Error("Unable to acquire OffscreenCanvas 2D context.");
      }
      ctx.drawImage(bitmap, sx, sy, sw, sh, 0, 0, bounded.targetWidth, bounded.targetHeight);
      const outBlob = await canvas.convertToBlob({ type: "image/png" });
      return {
        bytes: new Uint8Array(await outBlob.arrayBuffer()),
        mimeType: "image/png",
        width: bounded.targetWidth,
        height: bounded.targetHeight,
      };
    }

    if (typeof globalThis.document !== "undefined") {
      const canvas = document.createElement("canvas");
      canvas.width = bounded.targetWidth;
      canvas.height = bounded.targetHeight;
      const ctx = canvas.getContext("2d");
      if (!ctx) {
        throw new Error("Unable to acquire HTMLCanvasElement 2D context.");
      }
      ctx.drawImage(bitmap, sx, sy, sw, sh, 0, 0, bounded.targetWidth, bounded.targetHeight);
      const outBlob = await new Promise<Blob>((resolve, reject) => {
        canvas.toBlob(
          (res) => (res ? resolve(res) : reject(new Error("Canvas toBlob failed."))),
          "image/png",
        );
      });
      return {
        bytes: new Uint8Array(await outBlob.arrayBuffer()),
        mimeType: "image/png",
        width: bounded.targetWidth,
        height: bounded.targetHeight,
      };
    }

    throw new Error("No Canvas implementation available to crop captured tab pixels.");
  } finally {
    bitmap.close();
  }
}
