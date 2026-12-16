import type { PixelBox } from "../contracts/index.js";

export interface FontSpec {
  fontFamily: string;
  fontSizePx: number;
  fontWeight?: string | undefined;
}

export interface TextMeasurer {
  readonly isFontLoaded: boolean;
  readonly metricsSource?: "canvas" | "fallback" | undefined;
  measureTextWidth(text: string, font: FontSpec): number;
}

export interface FitTextOptions {
  fontFamily?: string | undefined;
  fontWeight?: string | undefined;
  minFontSizePx?: number | undefined;
  maxFontSizePx?: number | undefined;
  captionFontSizePx?: number | undefined;
  captionPlacement?: "over" | "adjacent" | undefined;
  lineHeightMultiplier?: number | undefined;
  paddingXPx?: number | undefined;
  paddingYPx?: number | undefined;
  align?: "left" | "center" | "right" | undefined;
}

export interface FittedTextLayout {
  mode: "bubble" | "caption";
  lines: string[];
  fontFamily: string;
  fontSizePx: number;
  lineHeightPx: number;
  totalTextHeightPx: number;
  maxLineWidthPx: number;
  align: "left" | "center" | "right";
  overflowed: boolean;
  expandable: boolean;
  metricsSource: "canvas" | "fallback";
  boxPx: PixelBox;
  textAreaPx: PixelBox;
}

export const DEFAULT_FONT_FAMILY = '"Comic Neue", "Trebuchet MS", sans-serif';
export const DEFAULT_MIN_FONT_SIZE_PX = 11;
export const DEFAULT_MAX_FONT_SIZE_PX = 26;
export const DEFAULT_CAPTION_FONT_SIZE_PX = 14;
export const DEFAULT_LINE_HEIGHT_MULTIPLIER = 1.25;

export function createCanvasTextMeasurer(
  ctx: Pick<CanvasRenderingContext2D, "font" | "measureText">,
  options: { isFontLoaded?: boolean | undefined } = {},
): TextMeasurer {
  const isFontLoaded = options.isFontLoaded ?? true;
  return {
    isFontLoaded,
    metricsSource: isFontLoaded ? "canvas" : "fallback",
    measureTextWidth(text: string, font: FontSpec): number {
      const weight = font.fontWeight ?? "600";
      ctx.font = `${weight} ${font.fontSizePx}px ${font.fontFamily}`;
      return ctx.measureText(text).width;
    },
  };
}

function estimateFallbackCharRatio(ch: string): number {
  if (ch === " ") {
    return 0.28;
  }
  if ("ilI1.,!|:;'`".includes(ch)) {
    return 0.34;
  }
  if ("mwMW@#%&".includes(ch)) {
    return 0.78;
  }
  const code = ch.charCodeAt(0);
  if (
    (code >= 0x3000 && code <= 0x9fff) ||
    (code >= 0xac00 && code <= 0xd7af) ||
    (code >= 0xf900 && code <= 0xfaff)
  ) {
    return 1.0;
  }
  if (ch >= "A" && ch <= "Z") {
    return 0.68;
  }
  return 0.54;
}

export function createFallbackTextMeasurer(
  options: { isFontLoaded?: boolean | undefined; widthScale?: number | undefined } = {},
): TextMeasurer {
  const isFontLoaded = options.isFontLoaded ?? false;
  const widthScale = options.widthScale ?? 1;
  return {
    isFontLoaded,
    metricsSource: "fallback",
    measureTextWidth(text: string, font: FontSpec): number {
      let units = 0;
      for (let i = 0; i < text.length; i += 1) {
        const ch = text[i];
        if (ch !== undefined) {
          units += estimateFallbackCharRatio(ch);
        }
      }
      const weightMultiplier = font.fontWeight === "700" || font.fontWeight === "bold" ? 1.04 : 1;
      return units * font.fontSizePx * widthScale * weightMultiplier;
    },
  };
}

function splitLongTokenWithHyphen(
  token: string,
  maxWidthPx: number,
  font: FontSpec,
  measurer: TextMeasurer,
): { lines: string[]; fitsWidth: boolean } {
  // First split at existing hyphens while keeping the hyphen on the preceding chunk
  if (token.includes("-")) {
    const rawParts = token.split("-");
    const mergedParts: string[] = [];
    for (let i = 0; i < rawParts.length; i += 1) {
      const part = rawParts[i] ?? "";
      mergedParts.push(i < rawParts.length - 1 ? `${part}-` : part);
    }
    const nonEmpty = mergedParts.filter((p) => p.length > 0);
    if (nonEmpty.length > 1) {
      const resultLines: string[] = [];
      let current = "";
      let allFit = true;
      for (const piece of nonEmpty) {
        const candidate = `${current}${piece}`;
        if (current.length > 0 && measurer.measureTextWidth(candidate, font) > maxWidthPx) {
          resultLines.push(current);
          current = piece;
        } else {
          current = candidate;
        }
      }
      if (current.length > 0) {
        resultLines.push(current);
      }
      const finalLines: string[] = [];
      for (const ln of resultLines) {
        if (measurer.measureTextWidth(ln, font) <= maxWidthPx) {
          finalLines.push(ln);
        } else {
          const sub = splitCharsWithHyphen(ln, maxWidthPx, font, measurer);
          if (!sub.fitsWidth) allFit = false;
          finalLines.push(...sub.lines);
        }
      }
      return { lines: finalLines, fitsWidth: allFit };
    }
  }

  return splitCharsWithHyphen(token, maxWidthPx, font, measurer);
}

function splitCharsWithHyphen(
  token: string,
  maxWidthPx: number,
  font: FontSpec,
  measurer: TextMeasurer,
): { lines: string[]; fitsWidth: boolean } {
  const lines: string[] = [];
  let remaining = token;
  let fitsWidth = true;

  while (remaining.length > 0) {
    if (measurer.measureTextWidth(remaining, font) <= maxWidthPx) {
      lines.push(remaining);
      break;
    }

    let bestCut = 0;
    for (let cut = 1; cut < remaining.length; cut += 1) {
      const candidate = `${remaining.slice(0, cut)}-`;
      if (measurer.measureTextWidth(candidate, font) <= maxWidthPx) {
        bestCut = cut;
      } else {
        break;
      }
    }

    if (bestCut > 0) {
      lines.push(`${remaining.slice(0, bestCut)}-`);
      remaining = remaining.slice(bestCut);
    } else {
      // Fallback if maxWidthPx is narrower than 1 char + hyphen: advance by at least 1 char
      let charCut = 1;
      for (let cut = 2; cut <= remaining.length; cut += 1) {
        if (measurer.measureTextWidth(remaining.slice(0, cut), font) <= maxWidthPx) {
          charCut = cut;
        } else {
          break;
        }
      }
      const chunk = remaining.slice(0, charCut);
      if (measurer.measureTextWidth(chunk, font) > maxWidthPx) {
        fitsWidth = false;
      }
      lines.push(chunk);
      remaining = remaining.slice(charCut);
    }
  }

  return { lines, fitsWidth };
}

export function wrapTextToWidth(
  text: string,
  maxWidthPx: number,
  font: FontSpec,
  measurer: TextMeasurer,
): { lines: string[]; maxLineWidthPx: number; fitsWidth: boolean } {
  const safeMaxW = Math.max(1, maxWidthPx);
  const paragraphs = text.replace(/\r\n/g, "\n").split("\n");
  const lines: string[] = [];
  let fitsWidth = true;

  for (const para of paragraphs) {
    const words = para
      .trim()
      .split(/\s+/)
      .filter((w) => w.length > 0);
    if (words.length === 0) {
      lines.push("");
      continue;
    }

    let current = "";
    for (const word of words) {
      const candidate = current.length === 0 ? word : `${current} ${word}`;
      if (measurer.measureTextWidth(candidate, font) <= safeMaxW) {
        current = candidate;
        continue;
      }

      if (current.length > 0) {
        lines.push(current);
        current = "";
      }

      if (measurer.measureTextWidth(word, font) <= safeMaxW) {
        current = word;
      } else {
        const broken = splitLongTokenWithHyphen(word, safeMaxW, font, measurer);
        if (!broken.fitsWidth) {
          fitsWidth = false;
        }
        const last = broken.lines.pop();
        lines.push(...broken.lines);
        current = last ?? "";
      }
    }

    if (current.length > 0) {
      lines.push(current);
    }
  }

  if (lines.length === 0) {
    lines.push("");
  }

  let maxLineWidthPx = 0;
  for (const line of lines) {
    const w = measurer.measureTextWidth(line, font);
    if (w > maxLineWidthPx) {
      maxLineWidthPx = w;
    }
    if (w > safeMaxW + 0.01) {
      fitsWidth = false;
    }
  }

  return { lines, maxLineWidthPx, fitsWidth };
}

function clampBoxToContainer(box: PixelBox, container: PixelBox, margin = 6): PixelBox {
  const maxWidth = Math.max(24, container.width - margin * 2);
  const maxHeight = Math.max(20, container.height - margin * 2);
  const width = Math.min(box.width, maxWidth);
  const height = Math.min(box.height, maxHeight);
  const minX = container.x + margin;
  const maxX = Math.max(minX, container.x + container.width - width - margin);
  const minY = container.y + margin;
  const maxY = Math.max(minY, container.y + container.height - height - margin);

  return {
    x: Math.max(minX, Math.min(maxX, box.x)),
    y: Math.max(minY, Math.min(maxY, box.y)),
    width,
    height,
  };
}

export function fitTextToRegion(
  text: string,
  textBoxPx: PixelBox,
  innerBoxPx: PixelBox | null | undefined,
  containerRect: PixelBox,
  measurer: TextMeasurer,
  options: FitTextOptions = {},
): FittedTextLayout {
  const fontFamily = options.fontFamily ?? DEFAULT_FONT_FAMILY;
  const fontWeight = options.fontWeight ?? "600";
  const minFont = Math.max(6, Math.round(options.minFontSizePx ?? DEFAULT_MIN_FONT_SIZE_PX));
  const maxFont = Math.max(minFont, Math.round(options.maxFontSizePx ?? DEFAULT_MAX_FONT_SIZE_PX));
  const lineHeightMul = options.lineHeightMultiplier ?? DEFAULT_LINE_HEIGHT_MULTIPLIER;
  const padX = Math.max(2, options.paddingXPx ?? 6);
  const padY = Math.max(2, options.paddingYPx ?? 4);
  const align = options.align ?? "center";
  const metricsSource: "canvas" | "fallback" =
    measurer.metricsSource ?? (measurer.isFontLoaded ? "canvas" : "fallback");

  let overflowed = false;

  if (innerBoxPx && innerBoxPx.width > 0 && innerBoxPx.height > 0) {
    const availW = Math.max(1, innerBoxPx.width - padX * 2);
    const availH = Math.max(1, innerBoxPx.height - padY * 2);

    let lo = minFont;
    let hi = maxFont;
    let best: {
      fontSizePx: number;
      lines: string[];
      lineHeightPx: number;
      totalTextHeightPx: number;
      maxLineWidthPx: number;
    } | null = null;

    while (lo <= hi) {
      const mid = Math.floor((lo + hi) / 2);
      const font: FontSpec = { fontFamily, fontSizePx: mid, fontWeight };
      const wrapped = wrapTextToWidth(text, availW, font, measurer);
      const lineHeightPx = Math.max(1, Math.round(mid * lineHeightMul));
      const totalTextHeightPx = wrapped.lines.length * lineHeightPx;

      if (wrapped.fitsWidth && totalTextHeightPx <= availH) {
        best = {
          fontSizePx: mid,
          lines: wrapped.lines,
          lineHeightPx,
          totalTextHeightPx,
          maxLineWidthPx: wrapped.maxLineWidthPx,
        };
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }

    if (best !== null) {
      return {
        mode: "bubble",
        lines: best.lines,
        fontFamily,
        fontSizePx: best.fontSizePx,
        lineHeightPx: best.lineHeightPx,
        totalTextHeightPx: best.totalTextHeightPx,
        maxLineWidthPx: best.maxLineWidthPx,
        align,
        overflowed: false,
        expandable: false,
        metricsSource,
        boxPx: { ...innerBoxPx },
        textAreaPx: {
          x: innerBoxPx.x + padX,
          y: innerBoxPx.y + padY,
          width: availW,
          height: availH,
        },
      };
    }

    overflowed = true;
  }

  // Missing interior or overflow below minFont -> readable non-destructive caption
  const capFontSize = Math.max(
    minFont,
    Math.round(options.captionFontSizePx ?? DEFAULT_CAPTION_FONT_SIZE_PX),
  );
  const capFont: FontSpec = { fontFamily, fontSizePx: capFontSize, fontWeight };
  const capPadX = 9;
  const capPadY = 6;
  const maxCaptionWidth = Math.max(80, containerRect.width - 16);
  const targetWidth = Math.min(maxCaptionWidth, Math.max(180, textBoxPx.width + 100));
  const wrapped = wrapTextToWidth(text, Math.max(24, targetWidth - capPadX * 2), capFont, measurer);
  const lineHeightPx = Math.max(1, Math.round(capFontSize * lineHeightMul));
  const totalTextHeightPx = wrapped.lines.length * lineHeightPx;
  const capW = Math.min(
    maxCaptionWidth,
    Math.max(
      options.captionPlacement === "adjacent" ? 60 : Math.ceil(textBoxPx.width) + 8,
      Math.ceil(wrapped.maxLineWidthPx) + capPadX * 2,
    ),
  );
  const capH = Math.max(
    options.captionPlacement === "adjacent" ? 0 : Math.ceil(textBoxPx.height) + 6,
    totalTextHeightPx + capPadY * 2,
  );

  const preferredX = textBoxPx.x + textBoxPx.width / 2 - capW / 2;
  const containerBottom = containerRect.y + containerRect.height - 6;
  const containerTop = containerRect.y + 6;

  let preferredY: number;
  if (options.captionPlacement === "adjacent") {
    const belowY = textBoxPx.y + textBoxPx.height + 6;
    const aboveY = textBoxPx.y - 6 - capH;
    preferredY = belowY;
    if (belowY + capH > containerBottom && aboveY >= containerTop) {
      preferredY = aboveY;
    }
  } else {
    // Center directly over the original text box so source text is hidden cleanly in place
    preferredY = textBoxPx.y + (textBoxPx.height - capH) / 2;
  }

  const capBox = clampBoxToContainer(
    { x: preferredX, y: preferredY, width: capW, height: capH },
    containerRect,
  );

  return {
    mode: "caption",
    lines: wrapped.lines,
    fontFamily,
    fontSizePx: capFontSize,
    lineHeightPx,
    totalTextHeightPx,
    maxLineWidthPx: wrapped.maxLineWidthPx,
    align,
    overflowed,
    expandable: overflowed || wrapped.lines.length > 3,
    metricsSource,
    boxPx: capBox,
    textAreaPx: {
      x: capBox.x + capPadX,
      y: capBox.y + capPadY,
      width: Math.max(1, capBox.width - capPadX * 2),
      height: Math.max(1, capBox.height - capPadY * 2),
    },
  };
}
