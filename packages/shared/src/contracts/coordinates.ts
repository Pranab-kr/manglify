import { type Box, BoxSchema, ContractValidationError } from "./schemas.js";

export interface PixelBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface Size2D {
  width: number;
  height: number;
}

export interface Point2D {
  x: number;
  y: number;
}

export interface SeamSegment {
  sourceId: string;
  sourceWidth: number;
  sourceHeight: number;
  cropLeft: number;
  cropTop: number;
  cropWidth: number;
  cropHeight: number;
  offsetX: number;
  offsetY: number;
  scaleX?: number;
  scaleY?: number;
  scale?: number;
}

const FLOAT_TOLERANCE = 1e-9;

function assertPositiveFinite(value: number, name: string): number {
  if (!Number.isFinite(value) || value <= 0) {
    throw new ContractValidationError(`${name} must be a positive finite number.`);
  }
  return value;
}

function assertFinite(value: number, name: string): number {
  if (!Number.isFinite(value)) {
    throw new ContractValidationError(`${name} must be a finite number.`);
  }
  return value;
}

function clampTinyOverflow(value: number, min: number, max: number): number {
  if (value < min && value >= min - FLOAT_TOLERANCE) {
    return min;
  }
  if (value > max && value <= max + FLOAT_TOLERANCE) {
    return max;
  }
  return value;
}

function resolveSegmentScales(segment: SeamSegment): { scaleX: number; scaleY: number } {
  const defaultScale = segment.scale ?? 1;
  const scaleX = assertPositiveFinite(segment.scaleX ?? defaultScale, "segment.scaleX");
  const scaleY = assertPositiveFinite(segment.scaleY ?? defaultScale, "segment.scaleY");
  return { scaleX, scaleY };
}

export function normalizeBox(pixelBox: PixelBox, imageWidth: number, imageHeight: number): Box {
  assertPositiveFinite(imageWidth, "imageWidth");
  assertPositiveFinite(imageHeight, "imageHeight");
  assertFinite(pixelBox.x, "pixelBox.x");
  assertFinite(pixelBox.y, "pixelBox.y");
  assertPositiveFinite(pixelBox.width, "pixelBox.width");
  assertPositiveFinite(pixelBox.height, "pixelBox.height");

  const x = clampTinyOverflow(pixelBox.x / imageWidth, 0, 1);
  const y = clampTinyOverflow(pixelBox.y / imageHeight, 0, 1);
  let width = pixelBox.width / imageWidth;
  let height = pixelBox.height / imageHeight;

  if (x + width > 1 && x + width <= 1 + FLOAT_TOLERANCE) {
    width = 1 - x;
  }
  if (y + height > 1 && y + height <= 1 + FLOAT_TOLERANCE) {
    height = 1 - y;
  }

  return BoxSchema.parse({ x, y, width, height });
}

export function denormalizeBox(box: Box, imageWidth: number, imageHeight: number): PixelBox {
  const validBox = BoxSchema.parse(box);
  assertPositiveFinite(imageWidth, "imageWidth");
  assertPositiveFinite(imageHeight, "imageHeight");
  return {
    x: validBox.x * imageWidth,
    y: validBox.y * imageHeight,
    width: validBox.width * imageWidth,
    height: validBox.height * imageHeight,
  };
}

export function mapCropToSource(boxInCrop: Box, cropBoundsInSource: Box): Box {
  const validInner = BoxSchema.parse(boxInCrop);
  const validCrop = BoxSchema.parse(cropBoundsInSource);

  const x = clampTinyOverflow(validCrop.x + validInner.x * validCrop.width, 0, 1);
  const y = clampTinyOverflow(validCrop.y + validInner.y * validCrop.height, 0, 1);
  let width = validInner.width * validCrop.width;
  let height = validInner.height * validCrop.height;

  if (x + width > 1 && x + width <= 1 + FLOAT_TOLERANCE) {
    width = 1 - x;
  }
  if (y + height > 1 && y + height <= 1 + FLOAT_TOLERANCE) {
    height = 1 - y;
  }

  return BoxSchema.parse({ x, y, width, height });
}

export function sourceToStripPoint(
  sourceX: number,
  sourceY: number,
  segment: SeamSegment,
): Point2D {
  assertFinite(sourceX, "sourceX");
  assertFinite(sourceY, "sourceY");
  const { scaleX, scaleY } = resolveSegmentScales(segment);
  return {
    x: segment.offsetX + (sourceX - segment.cropLeft) * scaleX,
    y: segment.offsetY + (sourceY - segment.cropTop) * scaleY,
  };
}

export function stripToSourcePoint(stripX: number, stripY: number, segment: SeamSegment): Point2D {
  assertFinite(stripX, "stripX");
  assertFinite(stripY, "stripY");
  const { scaleX, scaleY } = resolveSegmentScales(segment);
  return {
    x: segment.cropLeft + (stripX - segment.offsetX) / scaleX,
    y: segment.cropTop + (stripY - segment.offsetY) / scaleY,
  };
}

export function mapStripBoxToSourceSegment(
  stripBox: Box,
  stripSize: Size2D,
  segment: SeamSegment,
): Box | null {
  const validStripBox = BoxSchema.parse(stripBox);
  assertPositiveFinite(stripSize.width, "stripSize.width");
  assertPositiveFinite(stripSize.height, "stripSize.height");
  assertPositiveFinite(segment.sourceWidth, "segment.sourceWidth");
  assertPositiveFinite(segment.sourceHeight, "segment.sourceHeight");
  assertPositiveFinite(segment.cropWidth, "segment.cropWidth");
  assertPositiveFinite(segment.cropHeight, "segment.cropHeight");

  const { scaleX, scaleY } = resolveSegmentScales(segment);

  const sx0 = validStripBox.x * stripSize.width;
  const sy0 = validStripBox.y * stripSize.height;
  const sx1 = (validStripBox.x + validStripBox.width) * stripSize.width;
  const sy1 = (validStripBox.y + validStripBox.height) * stripSize.height;

  const segLeft = segment.offsetX;
  const segTop = segment.offsetY;
  const segRight = segment.offsetX + segment.cropWidth * scaleX;
  const segBottom = segment.offsetY + segment.cropHeight * scaleY;

  const cx0 = Math.max(sx0, segLeft);
  const cy0 = Math.max(sy0, segTop);
  const cx1 = Math.min(sx1, segRight);
  const cy1 = Math.min(sy1, segBottom);

  if (cx1 - cx0 <= FLOAT_TOLERANCE || cy1 - cy0 <= FLOAT_TOLERANCE) {
    return null;
  }

  const topLeft = stripToSourcePoint(cx0, cy0, segment);
  const bottomRight = stripToSourcePoint(cx1, cy1, segment);

  const srcX0 = Math.max(0, Math.min(segment.sourceWidth, topLeft.x));
  const srcY0 = Math.max(0, Math.min(segment.sourceHeight, topLeft.y));
  const srcX1 = Math.max(0, Math.min(segment.sourceWidth, bottomRight.x));
  const srcY1 = Math.max(0, Math.min(segment.sourceHeight, bottomRight.y));

  if (srcX1 - srcX0 <= FLOAT_TOLERANCE || srcY1 - srcY0 <= FLOAT_TOLERANCE) {
    return null;
  }

  return normalizeBox(
    {
      x: srcX0,
      y: srcY0,
      width: srcX1 - srcX0,
      height: srcY1 - srcY0,
    },
    segment.sourceWidth,
    segment.sourceHeight,
  );
}
