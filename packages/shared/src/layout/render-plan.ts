import type {
  Box,
  BubbleKind,
  EditTypography,
  PixelBox,
  Size2D,
  TemporaryPatch,
} from "../contracts/index.js";
import {
  DEFAULT_FONT_FAMILY,
  type FittedTextLayout,
  fitTextToRegion,
  type TextMeasurer,
} from "./fit.js";

export interface ContentRectResult extends PixelBox {
  scale: number;
}

export interface RenderPlanSeamClip {
  logicalId: string;
  stripClipBox: Box;
  continuousSourceSize?: Size2D | undefined;
  continuousTextBox?: Box | undefined;
  continuousInnerBox?: Box | undefined;
  continuousFillHex?: string | undefined;
}

export interface RenderPlanRegionInput {
  id: string;
  workerRegionId?: string | undefined;
  kind: BubbleKind;
  vertical: boolean;
  textBox: Box;
  innerBox?: Box | undefined;
  fillHex?: string | undefined;
  sourceText: string;
  translatedText?: string | undefined;
  status: "translated" | "failed" | "untranslated" | "cancelled";
  confidence?: number | null | undefined;
  providerId?: string | undefined;
  model?: string | undefined;
  orderIndex: number;
  typography?: EditTypography | undefined;
  transientPatch?: TemporaryPatch | undefined;
  seamClip?: RenderPlanSeamClip | undefined;
}

export interface RenderPlanOverlayItem {
  id: string;
  workerRegionId?: string | undefined;
  kind: BubbleKind;
  orderIndex: number;
  status: RenderPlanRegionInput["status"];
  renderOverlay: boolean;
  preserveOriginal: boolean;
  mode: "bubble" | "caption" | "none";
  sourceText: string;
  translatedText?: string | undefined;
  confidence?: number | null | undefined;
  providerId?: string | undefined;
  model?: string | undefined;
  metricsSource: "canvas" | "fallback" | "none";
  lines: string[];
  fontFamily: string;
  fontSizePx: number;
  lineHeightPx: number;
  align: "left" | "center" | "right";
  fillHex: string | null;
  inkHex: string;
  overflowed: boolean;
  expandable: boolean;
  textBoxPx: PixelBox;
  boxPx: PixelBox;
  textAreaPx: PixelBox;
  clipRectPx?: PixelBox | undefined;
  seamLogicalId?: string | undefined;
  transientPatch?:
    | {
        boundsPx: PixelBox;
        webpBase64: string;
      }
    | undefined;
}

export interface PageRenderPlan {
  sourceId: string;
  generation: number;
  sourceSize: Size2D;
  contentRect: ContentRectResult;
  metricsSource: "canvas" | "fallback";
  items: RenderPlanOverlayItem[];
}

export type SfxPreference = "preserve" | "caption" | "clean-and-replace";

export const DEFAULT_SFX_PREFERENCE: SfxPreference = "preserve";

export interface BuildPageRenderPlanOptions {
  fontFamily?: string | undefined;
  minFontSizePx?: number | undefined;
  maxFontSizePx?: number | undefined;
  captionFontSizePx?: number | undefined;
  allowSolidFill?: boolean | undefined;
  sfxPreference?: SfxPreference | undefined;
  sfxCleanFallback?: "caption" | "preserve" | undefined;
}

export interface BuildPageRenderPlanInput {
  sourceId: string;
  generation: number;
  sourceSize: Size2D;
  contentRect: ContentRectResult;
  regions: readonly RenderPlanRegionInput[];
  measurer: TextMeasurer;
  options?: BuildPageRenderPlanOptions | undefined;
}

export function computeContainedContentRect(
  containerWidth: number,
  containerHeight: number,
  imageWidth: number,
  imageHeight: number,
): ContentRectResult {
  const safeCw = Math.max(1, containerWidth);
  const safeCh = Math.max(1, containerHeight);
  const safeIw = Math.max(1, imageWidth);
  const safeIh = Math.max(1, imageHeight);

  const scale = Math.min(safeCw / safeIw, safeCh / safeIh);
  const width = safeIw * scale;
  const height = safeIh * scale;
  const x = (safeCw - width) / 2;
  const y = (safeCh - height) / 2;

  return { x, y, width, height, scale };
}

export function computeContrastingInkHex(fillHex: string): string {
  const match = /^#([0-9A-Fa-f]{2})([0-9A-Fa-f]{2})([0-9A-Fa-f]{2})$/.exec(fillHex.trim());
  if (!match) {
    return "#111111";
  }
  const r = Number.parseInt(match[1] ?? "255", 16);
  const g = Number.parseInt(match[2] ?? "255", 16);
  const b = Number.parseInt(match[3] ?? "255", 16);
  const luminance = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  return luminance >= 128 ? "#111111" : "#FFFFFF";
}

function mapNormalizedToPixelRect(box: Box, targetRect: PixelBox): PixelBox {
  return {
    x: targetRect.x + box.x * targetRect.width,
    y: targetRect.y + box.y * targetRect.height,
    width: box.width * targetRect.width,
    height: box.height * targetRect.height,
  };
}

function scaleSourceBoxToContentRect(
  srcBox: PixelBox,
  sourceSize: Size2D,
  contentRect: ContentRectResult,
): PixelBox {
  const scaleX = contentRect.width / sourceSize.width;
  const scaleY = contentRect.height / sourceSize.height;
  return {
    x: contentRect.x + srcBox.x * scaleX,
    y: contentRect.y + srcBox.y * scaleY,
    width: srcBox.width * scaleX,
    height: srcBox.height * scaleY,
  };
}

function buildContinuousSeamItemGeometry(
  region: RenderPlanRegionInput,
  seamClip: RenderPlanSeamClip,
  sourceSize: Size2D,
  contentRect: ContentRectResult,
  measurer: TextMeasurer,
  options: BuildPageRenderPlanOptions,
): {
  fit: FittedTextLayout;
  boxPx: PixelBox;
  textAreaPx: PixelBox;
  clipRectPx: PixelBox;
  fontSizePx: number;
  lineHeightPx: number;
} {
  const contSize = seamClip.continuousSourceSize ?? sourceSize;
  const contRect: PixelBox = { x: 0, y: 0, width: contSize.width, height: contSize.height };
  const contTextBox = mapNormalizedToPixelRect(
    seamClip.continuousTextBox ?? region.textBox,
    contRect,
  );
  const contInnerBoxNorm = seamClip.continuousInnerBox ?? region.innerBox;
  const contInnerBox = contInnerBoxNorm
    ? mapNormalizedToPixelRect(contInnerBoxNorm, contRect)
    : undefined;

  const typography = region.typography;
  const fit = fitTextToRegion(
    region.translatedText ?? "",
    contTextBox,
    contInnerBox,
    contRect,
    measurer,
    {
      fontFamily: typography?.fontFamily ?? options.fontFamily ?? DEFAULT_FONT_FAMILY,
      minFontSizePx: typography?.fontSizePx ?? options.minFontSizePx,
      maxFontSizePx: typography?.fontSizePx ?? options.maxFontSizePx,
      captionFontSizePx: options.captionFontSizePx,
      captionPlacement: region.kind === "sfx" ? "adjacent" : "over",
      lineHeightMultiplier: typography?.lineHeight,
      align: typography?.align ?? "center",
    },
  );

  // Align continuous fitted box against this page's fragment coordinates inside contentRect
  const fragTargetNorm =
    fit.mode === "bubble" ? (region.innerBox ?? region.textBox) : region.textBox;
  const fragRectPx = mapNormalizedToPixelRect(fragTargetNorm, contentRect);
  const clip = seamClip.stripClipBox;
  const safeClipW = Math.max(1e-6, clip.width);
  const safeClipH = Math.max(1e-6, clip.height);

  const fullBoxW = fragRectPx.width / safeClipW;
  const fullBoxH = fragRectPx.height / safeClipH;
  const fullBoxX = fragRectPx.x - clip.x * fullBoxW;
  const fullBoxY = fragRectPx.y - clip.y * fullBoxH;

  const boxPx: PixelBox = {
    x: fullBoxX,
    y: fullBoxY,
    width: fullBoxW,
    height: fullBoxH,
  };

  const padLeftRatio = (fit.textAreaPx.x - fit.boxPx.x) / Math.max(1, fit.boxPx.width);
  const padTopRatio = (fit.textAreaPx.y - fit.boxPx.y) / Math.max(1, fit.boxPx.height);
  const areaWidthRatio = fit.textAreaPx.width / Math.max(1, fit.boxPx.width);
  const areaHeightRatio = fit.textAreaPx.height / Math.max(1, fit.boxPx.height);

  const textAreaPx: PixelBox = {
    x: boxPx.x + padLeftRatio * boxPx.width,
    y: boxPx.y + padTopRatio * boxPx.height,
    width: boxPx.width * areaWidthRatio,
    height: boxPx.height * areaHeightRatio,
  };

  const clipRectPx: PixelBox = {
    x: boxPx.x + clip.x * boxPx.width,
    y: boxPx.y + clip.y * boxPx.height,
    width: boxPx.width * clip.width,
    height: boxPx.height * clip.height,
  };

  const effectiveScale = boxPx.width / Math.max(1, fit.boxPx.width);

  return {
    fit,
    boxPx,
    textAreaPx,
    clipRectPx,
    fontSizePx: fit.fontSizePx * effectiveScale,
    lineHeightPx: fit.lineHeightPx * effectiveScale,
  };
}

export function buildPageRenderPlan(input: BuildPageRenderPlanInput): PageRenderPlan {
  const { sourceId, generation, sourceSize, contentRect, regions, measurer } = input;
  const options = input.options ?? {};
  const allowSolidFill = options.allowSolidFill ?? true;
  const sfxPreference = options.sfxPreference ?? DEFAULT_SFX_PREFERENCE;
  const sfxCleanFallback = options.sfxCleanFallback ?? "caption";
  const metricsSource: "canvas" | "fallback" =
    measurer.metricsSource ?? (measurer.isFontLoaded ? "canvas" : "fallback");

  const sourceRect: PixelBox = {
    x: 0,
    y: 0,
    width: sourceSize.width,
    height: sourceSize.height,
  };

  const items: RenderPlanOverlayItem[] = regions.map((region) => {
    const textBoxPx = mapNormalizedToPixelRect(region.textBox, contentRect);
    const hasConfirmedTranslation =
      region.status === "translated" &&
      typeof region.translatedText === "string" &&
      region.translatedText.trim().length > 0;

    const isSfx = region.kind === "sfx";
    const sfxPatch =
      typeof region.transientPatch?.webpBase64 === "string" &&
      region.transientPatch.webpBase64.length > 0
        ? region.transientPatch
        : undefined;
    const sfxHasVerifiedSolid =
      allowSolidFill &&
      region.innerBox !== undefined &&
      (region.typography?.fillHex ?? region.fillHex ?? region.seamClip?.continuousFillHex) != null;

    if (
      !hasConfirmedTranslation ||
      (isSfx && sfxPreference === "preserve") ||
      (isSfx &&
        sfxPreference === "clean-and-replace" &&
        !sfxPatch &&
        !sfxHasVerifiedSolid &&
        sfxCleanFallback === "preserve")
    ) {
      return {
        id: region.id,
        ...(region.workerRegionId !== undefined ? { workerRegionId: region.workerRegionId } : {}),
        kind: region.kind,
        orderIndex: region.orderIndex,
        status: region.status,
        renderOverlay: false,
        preserveOriginal: true,
        mode: "none",
        sourceText: region.sourceText,
        ...(region.translatedText !== undefined ? { translatedText: region.translatedText } : {}),
        ...(region.confidence !== undefined ? { confidence: region.confidence } : {}),
        ...(region.providerId !== undefined ? { providerId: region.providerId } : {}),
        ...(region.model !== undefined ? { model: region.model } : {}),
        metricsSource: "none",
        lines: [],
        fontFamily: options.fontFamily ?? DEFAULT_FONT_FAMILY,
        fontSizePx: 0,
        lineHeightPx: 0,
        align: "center",
        fillHex: null,
        inkHex: "#111111",
        overflowed: false,
        expandable: false,
        textBoxPx,
        boxPx: textBoxPx,
        textAreaPx: textBoxPx,
        ...(region.seamClip ? { seamLogicalId: region.seamClip.logicalId } : {}),
      };
    }

    const typography = region.typography;
    const translatedText = region.translatedText ?? "";
    const forceCaptionSfx =
      isSfx &&
      (sfxPreference === "caption" ||
        (sfxPreference === "clean-and-replace" && !sfxPatch && !sfxHasVerifiedSolid));
    const effectiveRegion: RenderPlanRegionInput = forceCaptionSfx
      ? {
          ...region,
          innerBox: undefined,
          fillHex: undefined,
          transientPatch: undefined,
          typography: typography ? { ...typography, fillHex: undefined } : undefined,
        }
      : isSfx && sfxPreference === "clean-and-replace" && sfxPatch && !region.innerBox
        ? {
            ...region,
            innerBox: sfxPatch.bounds,
          }
        : region;

    let fit: FittedTextLayout;
    let boxPx: PixelBox;
    let textAreaPx: PixelBox;
    let fontSizePx: number;
    let lineHeightPx: number;
    let clipRectPx: PixelBox | undefined;

    if (effectiveRegion.seamClip?.continuousSourceSize) {
      const continuous = buildContinuousSeamItemGeometry(
        effectiveRegion,
        effectiveRegion.seamClip,
        sourceSize,
        contentRect,
        measurer,
        options,
      );
      fit = continuous.fit;
      boxPx = continuous.boxPx;
      textAreaPx = continuous.textAreaPx;
      clipRectPx = continuous.clipRectPx;
      fontSizePx = continuous.fontSizePx;
      lineHeightPx = continuous.lineHeightPx;
    } else {
      const srcTextBox = mapNormalizedToPixelRect(effectiveRegion.textBox, sourceRect);
      const srcInnerBox = effectiveRegion.innerBox
        ? mapNormalizedToPixelRect(effectiveRegion.innerBox, sourceRect)
        : undefined;

      fit = fitTextToRegion(translatedText, srcTextBox, srcInnerBox, sourceRect, measurer, {
        fontFamily: typography?.fontFamily ?? options.fontFamily ?? DEFAULT_FONT_FAMILY,
        minFontSizePx: typography?.fontSizePx ?? options.minFontSizePx,
        maxFontSizePx: typography?.fontSizePx ?? options.maxFontSizePx,
        captionFontSizePx: options.captionFontSizePx,
        captionPlacement: effectiveRegion.kind === "sfx" ? "adjacent" : "over",
        lineHeightMultiplier: typography?.lineHeight,
        align: typography?.align ?? "center",
      });

      boxPx = scaleSourceBoxToContentRect(fit.boxPx, sourceSize, contentRect);
      textAreaPx = scaleSourceBoxToContentRect(fit.textAreaPx, sourceSize, contentRect);
      fontSizePx = fit.fontSizePx * contentRect.scale;
      lineHeightPx = fit.lineHeightPx * contentRect.scale;

      if (effectiveRegion.seamClip) {
        const clip = effectiveRegion.seamClip.stripClipBox;
        clipRectPx = {
          x: boxPx.x + clip.x * boxPx.width,
          y: boxPx.y + clip.y * boxPx.height,
          width: boxPx.width * clip.width,
          height: boxPx.height * clip.height,
        };
      }
    }

    const transientPatch =
      !forceCaptionSfx && effectiveRegion.transientPatch
        ? {
            boundsPx: mapNormalizedToPixelRect(effectiveRegion.transientPatch.bounds, contentRect),
            webpBase64: effectiveRegion.transientPatch.webpBase64,
          }
        : undefined;

    const useTransientClean =
      isSfx && sfxPreference === "clean-and-replace" && transientPatch !== undefined;
    const resolvedFillHex =
      !forceCaptionSfx && !useTransientClean && fit.mode === "bubble" && allowSolidFill
        ? (effectiveRegion.typography?.fillHex ??
          effectiveRegion.fillHex ??
          effectiveRegion.seamClip?.continuousFillHex ??
          null)
        : null;
    const effectiveMode: "bubble" | "caption" = useTransientClean
      ? "bubble"
      : fit.mode === "bubble" && resolvedFillHex !== null
        ? "bubble"
        : "caption";

    const inkHex =
      typography?.colorHex ??
      (useTransientClean
        ? computeContrastingInkHex(effectiveRegion.fillHex ?? "#FFFFFF")
        : effectiveMode === "bubble" && resolvedFillHex !== null
          ? computeContrastingInkHex(resolvedFillHex)
          : "#F8FAFC");

    return {
      id: region.id,
      ...(region.workerRegionId !== undefined ? { workerRegionId: region.workerRegionId } : {}),
      kind: region.kind,
      orderIndex: region.orderIndex,
      status: region.status,
      renderOverlay: true,
      preserveOriginal: false,
      mode: effectiveMode,
      sourceText: region.sourceText,
      translatedText,
      ...(region.confidence !== undefined ? { confidence: region.confidence } : {}),
      ...(region.providerId !== undefined ? { providerId: region.providerId } : {}),
      ...(region.model !== undefined ? { model: region.model } : {}),
      metricsSource: fit.metricsSource,
      lines: fit.lines,
      fontFamily: fit.fontFamily,
      fontSizePx,
      lineHeightPx,
      align: fit.align,
      fillHex: effectiveMode === "bubble" ? resolvedFillHex : null,
      inkHex,
      overflowed: fit.overflowed,
      expandable: fit.expandable,
      textBoxPx,
      boxPx,
      textAreaPx,
      ...(clipRectPx !== undefined ? { clipRectPx } : {}),
      ...(region.seamClip ? { seamLogicalId: region.seamClip.logicalId } : {}),
      ...(transientPatch !== undefined ? { transientPatch } : {}),
    };
  });

  return {
    sourceId,
    generation,
    sourceSize,
    contentRect,
    metricsSource,
    items,
  };
}

export function renderPlanToCanvas(
  ctx: CanvasRenderingContext2D,
  plan: PageRenderPlan,
  patchImages?: ReadonlyMap<string, CanvasImageSource>,
): void {
  const activeItems = plan.items.filter((item) => item.renderOverlay && item.lines.length > 0);
  const drawInkById = new Map<string, string>();

  // Pass 1: draw all bubble solid fills, transient patches, and caption backgrounds first
  // so no neighbor's fill rectangle can ever paint over another bubble's translated text.
  for (const item of activeItems) {
    ctx.save();
    if (item.clipRectPx) {
      ctx.beginPath();
      ctx.rect(item.clipRectPx.x, item.clipRectPx.y, item.clipRectPx.width, item.clipRectPx.height);
      ctx.clip();
    }

    const decodedPatch = item.transientPatch ? patchImages?.get(item.id) : undefined;
    let drawInkHex = item.inkHex;
    if (decodedPatch && item.transientPatch) {
      ctx.drawImage(
        decodedPatch,
        item.transientPatch.boundsPx.x,
        item.transientPatch.boundsPx.y,
        item.transientPatch.boundsPx.width,
        item.transientPatch.boundsPx.height,
      );
    } else if (item.mode === "bubble" && item.fillHex) {
      ctx.fillStyle = item.fillHex;
      // Cover edge characters within 8px of boxPx without ever letting an oversized textBox paint over artwork
      const bleed = 2;
      const maxBleedFromBox = 8;
      const coverX = Math.max(
        plan.contentRect.x,
        Math.max(item.boxPx.x - maxBleedFromBox, item.textBoxPx.x - bleed),
      );
      const coverY = Math.max(
        plan.contentRect.y,
        Math.max(item.boxPx.y - maxBleedFromBox, item.textBoxPx.y - bleed),
      );
      const coverRight = Math.min(
        plan.contentRect.x + plan.contentRect.width,
        Math.min(
          item.boxPx.x + item.boxPx.width + maxBleedFromBox,
          item.textBoxPx.x + item.textBoxPx.width + bleed,
        ),
      );
      const coverBottom = Math.min(
        plan.contentRect.y + plan.contentRect.height,
        Math.min(
          item.boxPx.y + item.boxPx.height + maxBleedFromBox,
          item.textBoxPx.y + item.textBoxPx.height + bleed,
        ),
      );
      const coverW = Math.max(0, coverRight - coverX);
      const coverH = Math.max(0, coverBottom - coverY);
      if (coverW > 0 && coverH > 0) {
        ctx.fillRect(coverX, coverY, coverW, coverH);
      }
      if (typeof ctx.roundRect === "function") {
        const radius = Math.min(14, item.boxPx.width / 4, item.boxPx.height / 4);
        ctx.beginPath();
        ctx.roundRect(item.boxPx.x, item.boxPx.y, item.boxPx.width, item.boxPx.height, radius);
        ctx.fill();
      } else {
        ctx.fillRect(item.boxPx.x, item.boxPx.y, item.boxPx.width, item.boxPx.height);
      }
    } else {
      ctx.fillStyle = "rgba(15, 23, 42, 0.88)";
      const r = Math.min(8, item.boxPx.height / 4);
      ctx.beginPath();
      if (typeof ctx.roundRect === "function") {
        ctx.roundRect(item.boxPx.x, item.boxPx.y, item.boxPx.width, item.boxPx.height, r);
      } else {
        ctx.rect(item.boxPx.x, item.boxPx.y, item.boxPx.width, item.boxPx.height);
      }
      ctx.fill();
      // When falling back to a dark caption box (e.g. patch unavailable), keep text legible.
      if (item.mode === "bubble" && !item.fillHex) {
        drawInkHex = "#F8FAFC";
      }
    }
    drawInkById.set(item.id, drawInkHex);
    ctx.restore();
  }

  // Pass 2: draw all translated text on top of all fills
  for (const item of activeItems) {
    ctx.save();
    if (item.clipRectPx) {
      ctx.beginPath();
      ctx.rect(item.clipRectPx.x, item.clipRectPx.y, item.clipRectPx.width, item.clipRectPx.height);
      ctx.clip();
    }

    ctx.fillStyle = drawInkById.get(item.id) ?? item.inkHex;
    ctx.font = `600 ${item.fontSizePx}px ${item.fontFamily}`;
    ctx.textBaseline = "top";
    ctx.textAlign = item.align;

    const totalTextH = item.lines.length * item.lineHeightPx;
    const startY = item.textAreaPx.y + Math.max(0, (item.textAreaPx.height - totalTextH) / 2);
    const drawX =
      item.align === "left"
        ? item.textAreaPx.x
        : item.align === "right"
          ? item.textAreaPx.x + item.textAreaPx.width
          : item.textAreaPx.x + item.textAreaPx.width / 2;

    for (let i = 0; i < item.lines.length; i += 1) {
      const line = item.lines[i];
      if (line !== undefined) {
        ctx.fillText(line, drawX, startY + i * item.lineHeightPx);
      }
    }

    ctx.restore();
  }
}
