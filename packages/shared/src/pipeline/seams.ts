import {
  type Box,
  type BubbleKind,
  mapStripBoxToSourceSegment,
  type OcrBubble,
  type OcrPage,
  type PixelBox,
  type ReadingDirection,
  type SeamSegment,
  type Size2D,
} from "../contracts/index.js";

export const DEFAULT_SEAM_BAND_HEIGHT_PX = 480;
export const DEFAULT_MAX_SEAM_WIDTH_RATIO = 2.0;
export const DEFAULT_MAX_SEAM_STRIP_PIXELS = 32_000_000;
const SEAM_EDGE_THRESHOLD = 0.03;

export interface SeamSourceDescriptor {
  sourceId: string;
  generation: number;
  width: number;
  height: number;
}

export interface SeamCropInstruction {
  sourceId: string;
  sourceCropPx: PixelBox;
  targetSizePx: Size2D;
  segment: SeamSegment;
}

export interface SeamStripPlan {
  topSourceId: string;
  bottomSourceId: string;
  stripSize: Size2D;
  seamY: number;
  segments: [SeamSegment, SeamSegment];
  crops: [SeamCropInstruction, SeamCropInstruction];
}

export interface SeamAuthorizationOptions {
  allowNeighborSeam: boolean;
  readingDirection: ReadingDirection;
  bandHeightPx?: number | undefined;
  maxWidthRatio?: number | undefined;
  maxStripPixels?: number | undefined;
}

export interface SeamFragment {
  sourceId: string;
  generation: number;
  textBox: Box;
  innerBox?: Box | undefined;
  fillHex?: string | undefined;
  stripClipBox: Box;
  segmentIndex: 0 | 1;
}

export interface SeamLogicalRegion {
  logicalId: string;
  isSeamMerged: boolean;
  isLoneEdgeFragment: boolean;
  kind: BubbleKind;
  vertical: boolean;
  sourceText: string;
  confidence: number | null;
  continuousStripSize: Size2D;
  continuousTextBox: Box;
  continuousInnerBox?: Box | undefined;
  continuousFillHex?: string | undefined;
  fragments: SeamFragment[];
  suppressedSourceBubbleIds: Array<{ sourceId: string; workerBubbleId: string }>;
}

export interface SeamResolutionInput {
  topSource: SeamSourceDescriptor;
  bottomSource: SeamSourceDescriptor;
  stripPlan: SeamStripPlan;
  topOcr?: OcrPage | null | undefined;
  bottomOcr?: OcrPage | null | undefined;
  stripOcr: OcrPage;
}

export interface SeamResolutionResult {
  authorizedNeighborAccess: boolean;
  stripPlan: SeamStripPlan;
  logicalRegions: SeamLogicalRegion[];
  remainingTopBubbles: OcrBubble[];
  remainingBottomBubbles: OcrBubble[];
}

export function planSeamStrip(
  top: SeamSourceDescriptor,
  bottom: SeamSourceDescriptor,
  options: SeamAuthorizationOptions,
): SeamStripPlan | null {
  if (!options.allowNeighborSeam || options.readingDirection !== "vertical-strip") {
    return null;
  }
  if (
    !Number.isFinite(top.width) ||
    !Number.isFinite(top.height) ||
    !Number.isFinite(bottom.width) ||
    !Number.isFinite(bottom.height) ||
    top.width <= 0 ||
    top.height <= 0 ||
    bottom.width <= 0 ||
    bottom.height <= 0
  ) {
    return null;
  }

  const maxWidthRatio = options.maxWidthRatio ?? DEFAULT_MAX_SEAM_WIDTH_RATIO;
  const widthRatio = Math.max(top.width, bottom.width) / Math.min(top.width, bottom.width);
  if (widthRatio > maxWidthRatio) {
    return null;
  }

  const bandHeightPx = Math.max(1, Math.round(options.bandHeightPx ?? DEFAULT_SEAM_BAND_HEIGHT_PX));
  const maxStripPixels = options.maxStripPixels ?? DEFAULT_MAX_SEAM_STRIP_PIXELS;

  const topBandH = Math.min(bandHeightPx, top.height);
  const topCropTop = top.height - topBandH;
  const botBandH = Math.min(bandHeightPx, bottom.height);
  const botCropTop = 0;

  let targetWidth = Math.max(top.width, bottom.width);
  let topScaleX = targetWidth / top.width;
  let botScaleX = targetWidth / bottom.width;
  let topScaledH = Math.max(1, Math.round(topBandH * topScaleX));
  let botScaledH = Math.max(1, Math.round(botBandH * botScaleX));

  const projectedPixels = targetWidth * (topScaledH + botScaledH);
  if (projectedPixels > maxStripPixels) {
    const shrinkFactor = Math.sqrt(maxStripPixels / projectedPixels);
    targetWidth = Math.max(1, Math.floor(targetWidth * shrinkFactor));
    topScaleX = targetWidth / top.width;
    botScaleX = targetWidth / bottom.width;
    topScaledH = Math.max(1, Math.round(topBandH * topScaleX));
    botScaledH = Math.max(1, Math.round(botBandH * botScaleX));
  }

  const topScaleY = topScaledH / topBandH;
  const botScaleY = botScaledH / botBandH;

  const topSegment: SeamSegment = {
    sourceId: top.sourceId,
    sourceWidth: top.width,
    sourceHeight: top.height,
    cropLeft: 0,
    cropTop: topCropTop,
    cropWidth: top.width,
    cropHeight: topBandH,
    offsetX: 0,
    offsetY: 0,
    scale: topScaleX,
    scaleX: topScaleX,
    scaleY: topScaleY,
  };

  const botSegment: SeamSegment = {
    sourceId: bottom.sourceId,
    sourceWidth: bottom.width,
    sourceHeight: bottom.height,
    cropLeft: 0,
    cropTop: botCropTop,
    cropWidth: bottom.width,
    cropHeight: botBandH,
    offsetX: 0,
    offsetY: topScaledH,
    scale: botScaleX,
    scaleX: botScaleX,
    scaleY: botScaleY,
  };

  return {
    topSourceId: top.sourceId,
    bottomSourceId: bottom.sourceId,
    stripSize: { width: targetWidth, height: topScaledH + botScaledH },
    seamY: topScaledH,
    segments: [topSegment, botSegment],
    crops: [
      {
        sourceId: top.sourceId,
        sourceCropPx: { x: 0, y: topCropTop, width: top.width, height: topBandH },
        targetSizePx: { width: targetWidth, height: topScaledH },
        segment: topSegment,
      },
      {
        sourceId: bottom.sourceId,
        sourceCropPx: { x: 0, y: botCropTop, width: bottom.width, height: botBandH },
        targetSizePx: { width: targetWidth, height: botScaledH },
        segment: botSegment,
      },
    ],
  };
}

export async function authorizeAndPlanNeighborSeam(
  currentSource: SeamSourceDescriptor,
  loadNeighbor: () => Promise<SeamSourceDescriptor | null>,
  options: SeamAuthorizationOptions,
): Promise<{ neighbor: SeamSourceDescriptor; plan: SeamStripPlan } | null> {
  if (!options.allowNeighborSeam || options.readingDirection !== "vertical-strip") {
    return null;
  }
  const neighbor = await loadNeighbor();
  if (!neighbor) {
    return null;
  }
  const plan = planSeamStrip(currentSource, neighbor, options);
  if (!plan) {
    return null;
  }
  return { neighbor, plan };
}

export function isEdgeTouchingCandidate(
  bubble: Pick<OcrBubble, "textBox" | "innerBox">,
  edge: "top" | "bottom",
  threshold = SEAM_EDGE_THRESHOLD,
): boolean {
  const target = bubble.innerBox ?? bubble.textBox;
  if (edge === "top") {
    return target.y <= threshold;
  }
  return target.y + target.height >= 1 - threshold;
}

function boxOverlapStats(a: Box, b: Box): { iou: number; maxContainment: number } {
  const ax1 = a.x + a.width;
  const ay1 = a.y + a.height;
  const bx1 = b.x + b.width;
  const by1 = b.y + b.height;

  const ix0 = Math.max(a.x, b.x);
  const iy0 = Math.max(a.y, b.y);
  const ix1 = Math.min(ax1, bx1);
  const iy1 = Math.min(ay1, by1);

  if (ix1 <= ix0 || iy1 <= iy0) {
    return { iou: 0, maxContainment: 0 };
  }

  const inter = (ix1 - ix0) * (iy1 - iy0);
  const areaA = a.width * a.height;
  const areaB = b.width * b.height;
  const union = areaA + areaB - inter;
  const iou = union > 0 ? inter / union : 0;
  const minArea = Math.min(areaA, areaB);
  const maxContainment = minArea > 0 ? inter / minArea : 0;
  return { iou, maxContainment };
}

function isDuplicatePartial(pageBubble: OcrBubble, mappedFragmentBox: Box): boolean {
  const { iou, maxContainment } = boxOverlapStats(pageBubble.textBox, mappedFragmentBox);
  if (iou >= 0.3 || maxContainment >= 0.5) {
    return true;
  }
  if (pageBubble.innerBox) {
    const innerStats = boxOverlapStats(pageBubble.innerBox, mappedFragmentBox);
    return innerStats.iou >= 0.35 || innerStats.maxContainment >= 0.55;
  }
  return false;
}

function computeStripClipBoxes(
  continuousBox: Box,
  stripHeight: number,
  seamY: number,
): { topClip: Box; bottomClip: Box } | null {
  const y0 = continuousBox.y * stripHeight;
  const y1 = (continuousBox.y + continuousBox.height) * stripHeight;
  const totalH = y1 - y0;
  if (totalH <= 0 || seamY <= y0 || seamY >= y1) {
    return null;
  }
  const topFraction = (seamY - y0) / totalH;
  const bottomFraction = 1 - topFraction;
  if (topFraction <= 0 || bottomFraction <= 0) {
    return null;
  }
  return {
    topClip: { x: 0, y: 0, width: 1, height: topFraction },
    bottomClip: { x: 0, y: topFraction, width: 1, height: bottomFraction },
  };
}

export function resolveSeamPair(input: SeamResolutionInput): SeamResolutionResult {
  const { topSource, bottomSource, stripPlan, topOcr, bottomOcr, stripOcr } = input;
  const [topSegment, bottomSegment] = stripPlan.segments;
  const { stripSize, seamY } = stripPlan;

  const logicalRegions: SeamLogicalRegion[] = [];
  const suppressedTopIds = new Set<string>();
  const suppressedBottomIds = new Set<string>();

  for (const stripBubble of stripOcr.bubbles) {
    const sy0 = stripBubble.textBox.y * stripSize.height;
    const sy1 = (stripBubble.textBox.y + stripBubble.textBox.height) * stripSize.height;
    const crossesSeam = sy0 < seamY - 1 && sy1 > seamY + 1;

    if (crossesSeam) {
      const topTextBox = mapStripBoxToSourceSegment(stripBubble.textBox, stripSize, topSegment);
      const bottomTextBox = mapStripBoxToSourceSegment(
        stripBubble.textBox,
        stripSize,
        bottomSegment,
      );

      if (topTextBox && bottomTextBox) {
        const topInnerBox = stripBubble.innerBox
          ? (mapStripBoxToSourceSegment(stripBubble.innerBox, stripSize, topSegment) ?? undefined)
          : undefined;
        const bottomInnerBox = stripBubble.innerBox
          ? (mapStripBoxToSourceSegment(stripBubble.innerBox, stripSize, bottomSegment) ??
            undefined)
          : undefined;

        const innerSpansSeam =
          stripBubble.innerBox !== undefined &&
          topInnerBox !== undefined &&
          bottomInnerBox !== undefined;
        const clips = (innerSpansSeam && stripBubble.innerBox
          ? computeStripClipBoxes(stripBubble.innerBox, stripSize.height, seamY)
          : null) ??
          computeStripClipBoxes(stripBubble.textBox, stripSize.height, seamY) ?? {
            topClip: { x: 0, y: 0, width: 1, height: 0.5 },
            bottomClip: { x: 0, y: 0.5, width: 1, height: 0.5 },
          };

        const suppressedSourceBubbleIds: Array<{ sourceId: string; workerBubbleId: string }> = [];
        for (const b of topOcr?.bubbles ?? []) {
          if (isDuplicatePartial(b, topTextBox)) {
            suppressedTopIds.add(b.id);
            suppressedSourceBubbleIds.push({
              sourceId: topSource.sourceId,
              workerBubbleId: b.id,
            });
          }
        }
        for (const b of bottomOcr?.bubbles ?? []) {
          if (isDuplicatePartial(b, bottomTextBox)) {
            suppressedBottomIds.add(b.id);
            suppressedSourceBubbleIds.push({
              sourceId: bottomSource.sourceId,
              workerBubbleId: b.id,
            });
          }
        }

        logicalRegions.push({
          logicalId: `${topSource.sourceId}::${bottomSource.sourceId}::seam:${stripBubble.id}`,
          isSeamMerged: true,
          isLoneEdgeFragment: false,
          kind: stripBubble.kind,
          vertical: stripBubble.vertical,
          sourceText: stripBubble.sourceText,
          confidence: stripBubble.confidence,
          continuousStripSize: stripSize,
          continuousTextBox: stripBubble.textBox,
          ...(stripBubble.innerBox !== undefined
            ? { continuousInnerBox: stripBubble.innerBox }
            : {}),
          ...(stripBubble.fillHex !== undefined ? { continuousFillHex: stripBubble.fillHex } : {}),
          fragments: [
            {
              sourceId: topSource.sourceId,
              generation: topSource.generation,
              textBox: topTextBox,
              ...(topInnerBox !== undefined ? { innerBox: topInnerBox } : {}),
              ...(stripBubble.fillHex !== undefined ? { fillHex: stripBubble.fillHex } : {}),
              stripClipBox: clips.topClip,
              segmentIndex: 0,
            },
            {
              sourceId: bottomSource.sourceId,
              generation: bottomSource.generation,
              textBox: bottomTextBox,
              ...(bottomInnerBox !== undefined ? { innerBox: bottomInnerBox } : {}),
              ...(stripBubble.fillHex !== undefined ? { fillHex: stripBubble.fillHex } : {}),
              stripClipBox: clips.bottomClip,
              segmentIndex: 1,
            },
          ],
          suppressedSourceBubbleIds,
        });
        continue;
      }
    }

    // If caller didn't provide per-page OCRs, expose non-crossing strip bubbles individually
    if (!topOcr && !bottomOcr) {
      const targetSeg = sy1 <= seamY + 1 ? topSegment : bottomSegment;
      const targetSource = sy1 <= seamY + 1 ? topSource : bottomSource;
      const segmentIndex: 0 | 1 = sy1 <= seamY + 1 ? 0 : 1;
      const mappedText = mapStripBoxToSourceSegment(stripBubble.textBox, stripSize, targetSeg);
      if (mappedText) {
        const mappedInner = stripBubble.innerBox
          ? (mapStripBoxToSourceSegment(stripBubble.innerBox, stripSize, targetSeg) ?? undefined)
          : undefined;
        logicalRegions.push({
          logicalId: `${targetSource.sourceId}::strip:${stripBubble.id}`,
          isSeamMerged: false,
          isLoneEdgeFragment: false,
          kind: stripBubble.kind,
          vertical: stripBubble.vertical,
          sourceText: stripBubble.sourceText,
          confidence: stripBubble.confidence,
          continuousStripSize: stripSize,
          continuousTextBox: stripBubble.textBox,
          ...(stripBubble.innerBox !== undefined
            ? { continuousInnerBox: stripBubble.innerBox }
            : {}),
          ...(stripBubble.fillHex !== undefined ? { continuousFillHex: stripBubble.fillHex } : {}),
          fragments: [
            {
              sourceId: targetSource.sourceId,
              generation: targetSource.generation,
              textBox: mappedText,
              ...(mappedInner !== undefined ? { innerBox: mappedInner } : {}),
              ...(stripBubble.fillHex !== undefined ? { fillHex: stripBubble.fillHex } : {}),
              stripClipBox: { x: 0, y: 0, width: 1, height: 1 },
              segmentIndex,
            },
          ],
          suppressedSourceBubbleIds: [],
        });
      }
    }
  }

  const remainingTopBubbles = (topOcr?.bubbles ?? []).filter((b) => !suppressedTopIds.has(b.id));
  const remainingBottomBubbles = (bottomOcr?.bubbles ?? []).filter(
    (b) => !suppressedBottomIds.has(b.id),
  );

  return {
    authorizedNeighborAccess: true,
    stripPlan,
    logicalRegions,
    remainingTopBubbles,
    remainingBottomBubbles,
  };
}

export interface SeamLineTarget {
  logicalId: string;
  sourceText: string;
  isSeamMerged: boolean;
  sourceIds: string[];
  kind: BubbleKind;
  vertical: boolean;
  confidence: number | null;
}

export interface SeamPageRegionSeed {
  id: string;
  logicalId: string;
  workerRegionId: string;
  sourceId: string;
  generation: number;
  kind: BubbleKind;
  vertical: boolean;
  textBox: Box;
  innerBox?: Box | undefined;
  fillHex?: string | undefined;
  groupId?: string | undefined;
  panelId?: string | undefined;
  sourceText: string;
  confidence: number | null;
  seamClip?:
    | {
        logicalId: string;
        stripClipBox: Box;
        continuousSourceSize: Size2D;
        continuousTextBox: Box;
        continuousInnerBox?: Box | undefined;
        continuousFillHex?: string | undefined;
      }
    | undefined;
}

export interface SeamTranslationAssembly {
  linesToTranslate: SeamLineTarget[];
  topRegionSeeds: SeamPageRegionSeed[];
  bottomRegionSeeds: SeamPageRegionSeed[];
  resolution: SeamResolutionResult;
}

export function assembleSeamTranslation(input: SeamResolutionInput): SeamTranslationAssembly {
  const resolution = resolveSeamPair(input);
  const { topSource, bottomSource, stripPlan } = input;
  const linesToTranslate: SeamLineTarget[] = [];
  const topRegionSeeds: SeamPageRegionSeed[] = [];
  const bottomRegionSeeds: SeamPageRegionSeed[] = [];

  for (const logical of resolution.logicalRegions) {
    linesToTranslate.push({
      logicalId: logical.logicalId,
      sourceText: logical.sourceText,
      isSeamMerged: logical.isSeamMerged,
      sourceIds: logical.fragments.map((f) => f.sourceId),
      kind: logical.kind,
      vertical: logical.vertical,
      confidence: logical.confidence,
    });

    for (const frag of logical.fragments) {
      const seed: SeamPageRegionSeed = {
        id: `${logical.logicalId}::seg${frag.segmentIndex}`,
        logicalId: logical.logicalId,
        workerRegionId: logical.logicalId,
        sourceId: frag.sourceId,
        generation: frag.generation,
        kind: logical.kind,
        vertical: logical.vertical,
        textBox: frag.textBox,
        ...(frag.innerBox !== undefined ? { innerBox: frag.innerBox } : {}),
        ...(frag.fillHex !== undefined ? { fillHex: frag.fillHex } : {}),
        sourceText: logical.sourceText,
        confidence: logical.confidence,
        ...(logical.isSeamMerged
          ? {
              seamClip: {
                logicalId: logical.logicalId,
                stripClipBox: frag.stripClipBox,
                continuousSourceSize: stripPlan.stripSize,
                continuousTextBox: logical.continuousTextBox,
                ...(logical.continuousInnerBox !== undefined
                  ? { continuousInnerBox: logical.continuousInnerBox }
                  : {}),
                ...(logical.continuousFillHex !== undefined
                  ? { continuousFillHex: logical.continuousFillHex }
                  : {}),
              },
            }
          : {}),
      };
      if (frag.segmentIndex === 0) {
        topRegionSeeds.push(seed);
      } else {
        bottomRegionSeeds.push(seed);
      }
    }
  }

  for (const bubble of resolution.remainingTopBubbles) {
    const id = `${topSource.sourceId}::${bubble.id}`;
    linesToTranslate.push({
      logicalId: id,
      sourceText: bubble.sourceText,
      isSeamMerged: false,
      sourceIds: [topSource.sourceId],
      kind: bubble.kind,
      vertical: bubble.vertical,
      confidence: bubble.confidence,
    });
    topRegionSeeds.push({
      id,
      logicalId: id,
      workerRegionId: bubble.id,
      sourceId: topSource.sourceId,
      generation: topSource.generation,
      kind: bubble.kind,
      vertical: bubble.vertical,
      textBox: bubble.textBox,
      ...(bubble.innerBox !== undefined ? { innerBox: bubble.innerBox } : {}),
      ...(bubble.fillHex !== undefined ? { fillHex: bubble.fillHex } : {}),
      ...(bubble.groupId !== undefined ? { groupId: bubble.groupId } : {}),
      ...(bubble.panelId !== undefined ? { panelId: bubble.panelId } : {}),
      sourceText: bubble.sourceText,
      confidence: bubble.confidence,
    });
  }

  for (const bubble of resolution.remainingBottomBubbles) {
    const id = `${bottomSource.sourceId}::${bubble.id}`;
    linesToTranslate.push({
      logicalId: id,
      sourceText: bubble.sourceText,
      isSeamMerged: false,
      sourceIds: [bottomSource.sourceId],
      kind: bubble.kind,
      vertical: bubble.vertical,
      confidence: bubble.confidence,
    });
    bottomRegionSeeds.push({
      id,
      logicalId: id,
      workerRegionId: bubble.id,
      sourceId: bottomSource.sourceId,
      generation: bottomSource.generation,
      kind: bubble.kind,
      vertical: bubble.vertical,
      textBox: bubble.textBox,
      ...(bubble.innerBox !== undefined ? { innerBox: bubble.innerBox } : {}),
      ...(bubble.fillHex !== undefined ? { fillHex: bubble.fillHex } : {}),
      ...(bubble.groupId !== undefined ? { groupId: bubble.groupId } : {}),
      ...(bubble.panelId !== undefined ? { panelId: bubble.panelId } : {}),
      sourceText: bubble.sourceText,
      confidence: bubble.confidence,
    });
  }

  return {
    linesToTranslate,
    topRegionSeeds,
    bottomRegionSeeds,
    resolution,
  };
}

export async function composeSeamStripPngBytes(
  plan: SeamStripPlan,
  topDrawable: CanvasImageSource,
  bottomDrawable: CanvasImageSource,
): Promise<Uint8Array> {
  if (typeof globalThis.document === "undefined") {
    throw new Error("Browser DOM canvas is required to compose seam strip image bytes.");
  }

  const canvas = globalThis.document.createElement("canvas");
  canvas.width = plan.stripSize.width;
  canvas.height = plan.stripSize.height;
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    throw new Error("Unable to acquire 2D canvas context for seam strip composition.");
  }

  ctx.fillStyle = "#FFFFFF";
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  const [topCrop, botCrop] = plan.crops;
  ctx.drawImage(
    topDrawable,
    topCrop.sourceCropPx.x,
    topCrop.sourceCropPx.y,
    topCrop.sourceCropPx.width,
    topCrop.sourceCropPx.height,
    topCrop.segment.offsetX,
    topCrop.segment.offsetY,
    topCrop.targetSizePx.width,
    topCrop.targetSizePx.height,
  );

  ctx.drawImage(
    bottomDrawable,
    botCrop.sourceCropPx.x,
    botCrop.sourceCropPx.y,
    botCrop.sourceCropPx.width,
    botCrop.sourceCropPx.height,
    botCrop.segment.offsetX,
    botCrop.segment.offsetY,
    botCrop.targetSizePx.width,
    botCrop.targetSizePx.height,
  );

  const blob = await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(
      (result) => {
        if (result) {
          resolve(result);
        } else {
          reject(new Error("Failed to encode seam strip canvas to PNG."));
        }
      },
      "image/png",
      1,
    );
  });

  const buffer = await blob.arrayBuffer();
  return new Uint8Array(buffer);
}
