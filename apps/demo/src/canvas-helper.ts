import type { Box } from "@manglify/shared/contracts";
import {
  createCanvasTextMeasurer,
  createFallbackTextMeasurer,
  type PageRenderPlan,
  renderPlanToCanvas,
  type TextMeasurer,
} from "@manglify/shared/layout";

export interface DecodedPageAsset {
  sourceId: string;
  generation: number;
  fileName: string;
  mimeType: "image/png" | "image/jpeg" | "image/webp";
  width: number;
  height: number;
  imageBytes: Uint8Array;
  objectUrl: string;
  imageElement: HTMLImageElement;
}

function inferMimeType(file: File): "image/png" | "image/jpeg" | "image/webp" {
  if (file.type === "image/jpeg" || /\.jpe?g$/i.test(file.name)) {
    return "image/jpeg";
  }
  if (file.type === "image/webp" || /\.webp$/i.test(file.name)) {
    return "image/webp";
  }
  return "image/png";
}

export async function decodeImageFile(
  file: File,
  sourceId: string,
  generation: number,
): Promise<DecodedPageAsset> {
  const buffer = await file.arrayBuffer();
  const imageBytes = new Uint8Array(buffer);
  const mimeType = inferMimeType(file);
  const blob = new Blob([imageBytes], { type: mimeType });
  const objectUrl = URL.createObjectURL(blob);

  const imageElement = await new Promise<HTMLImageElement>((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => {
      URL.revokeObjectURL(objectUrl);
      reject(new Error(`Unable to decode image "${file.name}".`));
    };
    img.src = objectUrl;
  });

  return {
    sourceId,
    generation,
    fileName: file.name,
    mimeType,
    width: imageElement.naturalWidth,
    height: imageElement.naturalHeight,
    imageBytes,
    objectUrl,
    imageElement,
  };
}

export async function cropNormalizedImageBytes(
  image: HTMLImageElement,
  imageWidth: number,
  imageHeight: number,
  cropBounds: Box,
): Promise<Uint8Array> {
  const sx = Math.max(0, Math.floor(cropBounds.x * imageWidth));
  const sy = Math.max(0, Math.floor(cropBounds.y * imageHeight));
  const sw = Math.max(1, Math.min(imageWidth - sx, Math.round(cropBounds.width * imageWidth)));
  const sh = Math.max(1, Math.min(imageHeight - sy, Math.round(cropBounds.height * imageHeight)));

  const canvas = document.createElement("canvas");
  canvas.width = sw;
  canvas.height = sh;
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    throw new Error("Unable to acquire 2D canvas context for cropping.");
  }
  ctx.drawImage(image, sx, sy, sw, sh, 0, 0, sw, sh);

  const blob = await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(
      (res) => (res ? resolve(res) : reject(new Error("Failed to encode cropped PNG."))),
      "image/png",
      1,
    );
  });
  return new Uint8Array(await blob.arrayBuffer());
}

export function exportPagePlanToCanvas(
  canvas: HTMLCanvasElement,
  image: HTMLImageElement,
  plan: PageRenderPlan,
): void {
  canvas.width = plan.sourceSize.width;
  canvas.height = plan.sourceSize.height;
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    throw new Error("Unable to acquire 2D context for export canvas.");
  }
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
  renderPlanToCanvas(ctx, plan);
}

let sharedMeasureCanvas: HTMLCanvasElement | null = null;

export function createDemoTextMeasurer(fontLoaded: boolean): TextMeasurer {
  if (!fontLoaded) {
    return createFallbackTextMeasurer({ isFontLoaded: false });
  }
  if (!sharedMeasureCanvas) {
    sharedMeasureCanvas = document.createElement("canvas");
  }
  const ctx = sharedMeasureCanvas.getContext("2d");
  if (!ctx) {
    return createFallbackTextMeasurer({ isFontLoaded: false });
  }
  return createCanvasTextMeasurer(ctx, { isFontLoaded: true });
}
