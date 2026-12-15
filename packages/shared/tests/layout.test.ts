import { describe, expect, it } from "vitest";
import {
  buildPageRenderPlan,
  computeContainedContentRect,
  createFallbackTextMeasurer,
  fitTextToRegion,
  type TextMeasurer,
} from "../src/layout/index.js";

function createTestMeasurer(isFontLoaded = true): TextMeasurer {
  return createFallbackTextMeasurer({ isFontLoaded });
}

describe("Text fitting and shared PageRenderPlan", () => {
  it("fits narrow speech balloons with word wrapping and binary search sizing", () => {
    const measurer = createTestMeasurer(true);
    const layout = fitTextToRegion(
      "We have no time!",
      { x: 100, y: 100, width: 70, height: 220 },
      { x: 96, y: 96, width: 78, height: 230 },
      { x: 0, y: 0, width: 800, height: 1200 },
      measurer,
      { minFontSizePx: 11, maxFontSizePx: 26 },
    );

    expect(layout.mode).toBe("bubble");
    expect(layout.overflowed).toBe(false);
    expect(layout.fontSizePx).toBeGreaterThanOrEqual(11);
    expect(layout.fontSizePx).toBeLessThanOrEqual(26);
    expect(layout.lines.length).toBeGreaterThan(1);
    expect(layout.totalTextHeightPx).toBeLessThanOrEqual(230);
  });

  it("hyphenates/character-wraps long unbroken words cleanly without overflowing horizontal bounds", () => {
    const measurer = createTestMeasurer(true);
    const layout = fitTextToRegion(
      "Supercalifragilisticexpialidocious",
      { x: 50, y: 50, width: 90, height: 200 },
      { x: 50, y: 50, width: 90, height: 200 },
      { x: 0, y: 0, width: 800, height: 1200 },
      measurer,
      { minFontSizePx: 11, maxFontSizePx: 24 },
    );

    expect(layout.lines.length).toBeGreaterThan(1);
    expect(layout.lines.some((line) => line.endsWith("-"))).toBe(true);
    expect(layout.maxLineWidthPx).toBeLessThanOrEqual(90);
  });

  it("uses non-destructive caption mode when innerBox is undefined (never opaque fill over art)", () => {
    const measurer = createTestMeasurer(true);
    const plan = buildPageRenderPlan({
      sourceId: "art-scene",
      generation: 1,
      sourceSize: { width: 900, height: 1100 },
      contentRect: computeContainedContentRect(900, 1100, 900, 1100),
      measurer,
      regions: [
        {
          id: "art-scene::b1",
          workerRegionId: "b1",
          kind: "caption",
          vertical: false,
          textBox: { x: 0.1, y: 0.11, width: 0.22, height: 0.05 },
          // innerBox omitted for unboxed narration
          sourceText: "夜が明ける",
          translatedText: "Dawn begins to break.",
          status: "translated",
          orderIndex: 0,
        },
        {
          id: "art-scene::b2",
          workerRegionId: "b2",
          kind: "sfx",
          vertical: false,
          textBox: { x: 0.39, y: 0.45, width: 0.25, height: 0.06 },
          sourceText: "ドゴォッ",
          translatedText: "RUMBLE!",
          status: "translated",
          orderIndex: 1,
        },
      ],
    });

    expect(plan.items).toHaveLength(2);
    for (const item of plan.items) {
      expect(item.renderOverlay).toBe(true);
      expect(item.mode).toBe("caption");
      expect(item.fillHex).toBeNull();
    }
  });

  it("handles unloaded fonts with deterministic fallback metrics and updates once font loads", () => {
    const unloadedMeasurer = createFallbackTextMeasurer({ isFontLoaded: false, widthScale: 1.15 });
    const loadedMeasurer: TextMeasurer = {
      isFontLoaded: true,
      measureTextWidth: (text, font) => text.length * font.fontSizePx * 0.48,
    };

    const unloadedPlan = buildPageRenderPlan({
      sourceId: "page-font",
      generation: 1,
      sourceSize: { width: 800, height: 1200 },
      contentRect: computeContainedContentRect(800, 1200, 800, 1200),
      measurer: unloadedMeasurer,
      regions: [
        {
          id: "page-font::b1",
          kind: "speech",
          vertical: false,
          textBox: { x: 0.2, y: 0.2, width: 0.22, height: 0.14 },
          innerBox: { x: 0.2, y: 0.2, width: 0.22, height: 0.14 },
          fillHex: "#FFFFFF",
          sourceText: "セリフ",
          translatedText: "Let us talk about today's plan right away!",
          status: "translated",
          orderIndex: 0,
        },
      ],
    });

    const loadedPlan = buildPageRenderPlan({
      sourceId: "page-font",
      generation: 1,
      sourceSize: { width: 800, height: 1200 },
      contentRect: computeContainedContentRect(800, 1200, 800, 1200),
      measurer: loadedMeasurer,
      regions: [
        {
          id: "page-font::b1",
          kind: "speech",
          vertical: false,
          textBox: { x: 0.2, y: 0.2, width: 0.22, height: 0.14 },
          innerBox: { x: 0.2, y: 0.2, width: 0.22, height: 0.14 },
          fillHex: "#FFFFFF",
          sourceText: "セリフ",
          translatedText: "Let us talk about today's plan right away!",
          status: "translated",
          orderIndex: 0,
        },
      ],
    });

    expect(unloadedPlan.metricsSource).toBe("fallback");
    expect(loadedPlan.metricsSource).toBe("canvas");
    expect(loadedPlan.items[0]?.fontSizePx).toBeGreaterThanOrEqual(
      unloadedPlan.items[0]?.fontSizePx ?? 0,
    );
  });

  it("falls back to readable expandable caption when dense paragraph overflows minimum font size", () => {
    const measurer = createTestMeasurer(true);
    const denseText =
      "We have absolutely no time left before the northern fortress gate closes for the winter siege and reinforcements cannot arrive until dawn!";

    const layout = fitTextToRegion(
      denseText,
      { x: 100, y: 100, width: 80, height: 55 },
      { x: 100, y: 100, width: 80, height: 55 },
      { x: 0, y: 0, width: 800, height: 1200 },
      measurer,
      { minFontSizePx: 12, maxFontSizePx: 24 },
    );

    expect(layout.overflowed).toBe(true);
    expect(layout.expandable).toBe(true);
    expect(layout.mode).toBe("caption");
    expect(layout.boxPx.width).toBeGreaterThan(80);
  });

  it("accounts for letterboxing offsets, scale, seam clip rects, and preserves source artwork on failed/unconfirmed lines", () => {
    const measurer = createTestMeasurer(true);
    // Container is 1200x1000, image is 800x1000 -> scale=1.0, letterbox offset x=200
    const contentRect = computeContainedContentRect(1200, 1000, 800, 1000);
    expect(contentRect.x).toBe(200);
    expect(contentRect.y).toBe(0);
    expect(contentRect.width).toBe(800);
    expect(contentRect.height).toBe(1000);

    const plan = buildPageRenderPlan({
      sourceId: "page-mixed",
      generation: 1,
      sourceSize: { width: 800, height: 1000 },
      contentRect,
      measurer,
      regions: [
        {
          id: "page-mixed::b1",
          kind: "speech",
          vertical: false,
          textBox: { x: 0.25, y: 0.2, width: 0.5, height: 0.2 },
          innerBox: { x: 0.25, y: 0.2, width: 0.5, height: 0.2 },
          fillHex: "#18181B",
          sourceText: "成功",
          translatedText: "Success!",
          status: "translated",
          orderIndex: 0,
          seamClip: {
            logicalId: "seam:1",
            stripClipBox: { x: 0, y: 0, width: 1, height: 0.6 },
          },
        },
        {
          id: "page-mixed::b2",
          kind: "speech",
          vertical: false,
          textBox: { x: 0.25, y: 0.6, width: 0.5, height: 0.2 },
          innerBox: { x: 0.25, y: 0.6, width: 0.5, height: 0.2 },
          fillHex: "#FFFFFF",
          sourceText: "失敗",
          status: "failed",
          orderIndex: 1,
        },
      ],
    });

    const okItem = plan.items[0];
    const failedItem = plan.items[1];
    expect(okItem?.renderOverlay).toBe(true);
    expect(okItem?.boxPx.x).toBeCloseTo(200 + 0.25 * 800, 4);
    expect(okItem?.inkHex).toBe("#FFFFFF"); // dark fill gets light contrasting ink
    expect(okItem?.clipRectPx).toBeDefined();
    expect(okItem?.clipRectPx?.height).toBeCloseTo(0.2 * 1000 * 0.6, 4);

    // Failed line leaves original artwork completely untouched
    expect(failedItem?.renderOverlay).toBe(false);
    expect(failedItem?.preserveOriginal).toBe(true);
    expect(failedItem?.mode).toBe("none");
    expect(failedItem?.fillHex).toBeNull();
  });
});
