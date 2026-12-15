import { describe, expect, it } from "vitest";
import { denormalizeBox, type OcrPage } from "../src/contracts/index.js";
import {
  buildPageRenderPlan,
  computeContainedContentRect,
  createFallbackTextMeasurer,
} from "../src/layout/index.js";
import {
  assembleSeamTranslation,
  authorizeAndPlanNeighborSeam,
  planSeamStrip,
  resolveSeamPair,
  sortRegionsInReadingOrder,
} from "../src/pipeline/index.js";

function makePageResult(width: number, height: number, bubbles: OcrPage["bubbles"]): OcrPage {
  return {
    version: 1,
    width,
    height,
    pipelineVersion: "2.0.0",
    detectedLanguage: "ko",
    bubbles,
    patches: [],
    timingMs: 25,
  };
}

describe("Cross-image vertical seam assembly and inverse coordinate mapping", () => {
  it("handles positive SEAM case across unequal-width files: 1 logical translation, 2 clipped fragments, duplicate suppression", () => {
    // Matches SEAM_POSITIVE from manifest.json: 800x600 top and 960x640 bottom
    const plan = planSeamStrip(
      { sourceId: "seam_pos_top", generation: 1, width: 800, height: 600 },
      { sourceId: "seam_pos_bot", generation: 1, width: 960, height: 640 },
      {
        allowNeighborSeam: true,
        readingDirection: "vertical-strip",
        bandHeightPx: 320,
      },
    );

    expect(plan).not.toBeNull();
    if (!plan) return;
    expect(plan.stripSize).toEqual({ width: 960, height: 384 + 320 });
    expect(plan.seamY).toBe(384);

    // Partial detections on individual pages near the edge
    const topOcr = makePageResult(800, 600, [
      {
        id: "b1",
        textBox: { x: 0.3925, y: 0.86, width: 0.21625, height: 0.14 },
        innerBox: { x: 0.27875, y: 0.796667, width: 0.4425, height: 0.203333 },
        kind: "speech",
        vertical: false,
        sourceText: "오늘 밤에",
        confidence: 0.8,
        fillHex: "#FFFFFF",
      },
    ]);

    const bottomOcr = makePageResult(960, 640, [
      {
        id: "b1",
        textBox: { x: 0.392708, y: 0.0, width: 0.215625, height: 0.053125 },
        innerBox: { x: 0.279167, y: 0.0, width: 0.441667, height: 0.228125 },
        kind: "speech",
        vertical: false,
        sourceText: "출발한다!",
        confidence: 0.82,
        fillHex: "#FFFFFF",
      },
    ]);

    // Unified detection crossing seamY = 384 in the 960x704 composed strip
    // Top part: y = 384 - 0.14*600*1.2 = 384 - 100.8 = 283.2; Bottom part: y = 384 + 0.053125*640 = 418
    const stripOcr = makePageResult(960, 704, [
      {
        id: "s1",
        textBox: {
          x: 0.3927,
          y: 283.2 / 704,
          width: 0.2156,
          height: (418 - 283.2) / 704,
        },
        innerBox: {
          x: 0.2791,
          y: 237.6 / 704,
          width: 0.4417,
          height: (530 - 237.6) / 704,
        },
        kind: "speech",
        vertical: false,
        sourceText: "오늘 밤에 출발한다!",
        confidence: 0.96,
        fillHex: "#FFFFFF",
      },
    ]);

    const resolved = resolveSeamPair({
      topSource: { sourceId: "seam_pos_top", generation: 1, width: 800, height: 600 },
      bottomSource: { sourceId: "seam_pos_bot", generation: 1, width: 960, height: 640 },
      stripPlan: plan,
      topOcr,
      bottomOcr,
      stripOcr,
    });

    expect(resolved.authorizedNeighborAccess).toBe(true);
    expect(resolved.logicalRegions).toHaveLength(1);
    const merged = resolved.logicalRegions[0];
    expect(merged?.isSeamMerged).toBe(true);
    expect(merged?.sourceText).toBe("오늘 밤에 출발한다!");
    expect(merged?.fragments).toHaveLength(2);
    expect(merged?.fragments[0]?.sourceId).toBe("seam_pos_top");
    expect(merged?.fragments[1]?.sourceId).toBe("seam_pos_bot");

    // Strip clip regions partition [0, 1] cleanly across the two fragments
    expect(merged?.fragments[0]?.stripClipBox.y).toBeCloseTo(0, 6);
    const frag0End =
      (merged?.fragments[0]?.stripClipBox.y ?? 0) +
      (merged?.fragments[0]?.stripClipBox.height ?? 0);
    expect(merged?.fragments[1]?.stripClipBox.y).toBeCloseTo(frag0End, 6);
    expect(frag0End + (merged?.fragments[1]?.stripClipBox.height ?? 0)).toBeCloseTo(1, 6);

    // Partial duplicates on individual pages are suppressed
    expect(resolved.remainingTopBubbles).toHaveLength(0);
    expect(resolved.remainingBottomBubbles).toHaveLength(0);
    expect(merged?.suppressedSourceBubbleIds).toEqual([
      { sourceId: "seam_pos_top", workerBubbleId: "b1" },
      { sourceId: "seam_pos_bot", workerBubbleId: "b1" },
    ]);

    const assembled = assembleSeamTranslation({
      topSource: { sourceId: "seam_pos_top", generation: 1, width: 800, height: 600 },
      bottomSource: { sourceId: "seam_pos_bot", generation: 1, width: 960, height: 640 },
      stripPlan: plan,
      topOcr,
      bottomOcr,
      stripOcr,
    });
    expect(assembled.linesToTranslate).toHaveLength(1);

    const measurer = createFallbackTextMeasurer({ isFontLoaded: true });
    const topPlan = buildPageRenderPlan({
      sourceId: "seam_pos_top",
      generation: 1,
      sourceSize: { width: 800, height: 600 },
      contentRect: computeContainedContentRect(800, 600, 800, 600),
      measurer,
      regions: assembled.topRegionSeeds.map((seed, idx) => ({
        ...seed,
        orderIndex: idx,
        translatedText: "We head out tonight!",
        status: "translated" as const,
      })),
    });
    const botPlan = buildPageRenderPlan({
      sourceId: "seam_pos_bot",
      generation: 1,
      sourceSize: { width: 960, height: 640 },
      contentRect: computeContainedContentRect(960, 640, 960, 640),
      measurer,
      regions: assembled.bottomRegionSeeds.map((seed, idx) => ({
        ...seed,
        orderIndex: idx,
        translatedText: "We head out tonight!",
        status: "translated" as const,
      })),
    });

    expect(topPlan.items[0]?.clipRectPx).toBeDefined();
    expect(botPlan.items[0]?.clipRectPx).toBeDefined();
    expect(topPlan.items[0]?.seamLogicalId).toBe(botPlan.items[0]?.seamLogicalId);
    // Unequal-width pages (800px vs 960px displayed at equal widths) keep identical font-to-box ratio
    const topRatio =
      (topPlan.items[0]?.fontSizePx ?? 0) / Math.max(1, topPlan.items[0]?.boxPx.width ?? 1);
    const botRatio =
      (botPlan.items[0]?.fontSizePx ?? 0) / Math.max(1, botPlan.items[0]?.boxPx.width ?? 1);
    expect(topRatio).toBeCloseTo(botRatio, 4);
  });

  it("handles negative SEAM case: adjacent unrelated balloons near edges stay two distinct logical translations", () => {
    const plan = planSeamStrip(
      { sourceId: "seam_neg_top", generation: 1, width: 800, height: 600 },
      { sourceId: "seam_neg_bot", generation: 1, width: 800, height: 600 },
      {
        allowNeighborSeam: true,
        readingDirection: "vertical-strip",
        bandHeightPx: 320,
      },
    );

    expect(plan).not.toBeNull();
    if (!plan) return;

    const topOcr = makePageResult(800, 600, [
      {
        id: "b1",
        textBox: { x: 0.36875, y: 0.708333, width: 0.2625, height: 0.081667 },
        innerBox: { x: 0.305, y: 0.623333, width: 0.39, height: 0.236667 },
        kind: "speech",
        vertical: false,
        sourceText: "첫 번째 대화",
        confidence: 0.94,
        fillHex: "#FFFFFF",
      },
    ]);

    const bottomOcr = makePageResult(800, 600, [
      {
        id: "b1",
        textBox: { x: 0.36875, y: 0.225, width: 0.2625, height: 0.081667 },
        innerBox: { x: 0.305, y: 0.14, width: 0.39, height: 0.236667 },
        kind: "speech",
        vertical: false,
        sourceText: "두 번째 대화",
        confidence: 0.93,
        fillHex: "#FFFFFF",
      },
    ]);

    // Strip OCR detects two separate non-crossing regions (one above seamY=320, one below seamY=320)
    const stripOcr = makePageResult(800, 640, [
      {
        id: "s1",
        textBox: { x: 0.36875, y: 145 / 640, width: 0.2625, height: 49 / 640 },
        innerBox: { x: 0.305, y: 94 / 640, width: 0.39, height: 142 / 640 },
        kind: "speech",
        vertical: false,
        sourceText: "첫 번째 대화",
        confidence: 0.94,
        fillHex: "#FFFFFF",
      },
      {
        id: "s2",
        textBox: { x: 0.36875, y: 455 / 640, width: 0.2625, height: 49 / 640 },
        innerBox: { x: 0.305, y: 404 / 640, width: 0.39, height: 142 / 640 },
        kind: "speech",
        vertical: false,
        sourceText: "두 번째 대화",
        confidence: 0.93,
        fillHex: "#FFFFFF",
      },
    ]);

    const resolved = resolveSeamPair({
      topSource: { sourceId: "seam_neg_top", generation: 1, width: 800, height: 600 },
      bottomSource: { sourceId: "seam_neg_bot", generation: 1, width: 800, height: 600 },
      stripPlan: plan,
      topOcr,
      bottomOcr,
      stripOcr,
    });

    expect(resolved.logicalRegions.filter((r) => r.isSeamMerged)).toHaveLength(0);
    expect(resolved.remainingTopBubbles).toHaveLength(1);
    expect(resolved.remainingBottomBubbles).toHaveLength(1);
    expect(resolved.remainingTopBubbles[0]?.sourceText).toBe("첫 번째 대화");
    expect(resolved.remainingBottomBubbles[0]?.sourceText).toBe("두 번째 대화");
  });

  it("maps coordinates across unequal widths, unequal heights, and fractional scales within 1 source pixel", () => {
    // Fractional scales: top 700x910 -> targetW=1050 (scale 1.5), bottom 840x1333 -> scale 1.25
    const plan = planSeamStrip(
      { sourceId: "top-frac", generation: 1, width: 700, height: 910 },
      { sourceId: "bot-frac", generation: 1, width: 840, height: 1333 },
      {
        allowNeighborSeam: true,
        readingDirection: "vertical-strip",
        bandHeightPx: 300,
      },
    );
    expect(plan).not.toBeNull();
    if (!plan) return;
    expect(plan.stripSize.width).toBe(840);

    // Choose exact known source pixel rectangles crossing the seam:
    // Top source: x: [210..490], y: [820..910] (width 280, height 90 at bottom of 910)
    // Bottom source: x: [252..588], y: [0..76] (width 336, height 76 at top of 1333)
    const [topSeg, botSeg] = plan.segments;
    const topScaleX = topSeg.scaleX ?? topSeg.scale ?? 1;
    const topScaleY = topSeg.scaleY ?? topSeg.scale ?? 1;
    const botScaleY = botSeg.scaleY ?? botSeg.scale ?? 1;

    const stripX0 = topSeg.offsetX + 210 * topScaleX;
    const stripX1 = topSeg.offsetX + 490 * topScaleX;
    const stripY0 = topSeg.offsetY + (820 - topSeg.cropTop) * topScaleY;
    const stripY1 = botSeg.offsetY + (76 - botSeg.cropTop) * botScaleY;

    const stripOcr = makePageResult(plan.stripSize.width, plan.stripSize.height, [
      {
        id: "s-frac",
        textBox: {
          x: stripX0 / plan.stripSize.width,
          y: stripY0 / plan.stripSize.height,
          width: (stripX1 - stripX0) / plan.stripSize.width,
          height: (stripY1 - stripY0) / plan.stripSize.height,
        },
        innerBox: {
          x: stripX0 / plan.stripSize.width,
          y: stripY0 / plan.stripSize.height,
          width: (stripX1 - stripX0) / plan.stripSize.width,
          height: (stripY1 - stripY0) / plan.stripSize.height,
        },
        kind: "speech",
        vertical: false,
        sourceText: "테스트",
        confidence: 0.9,
        fillHex: "#FFFFFF",
      },
    ]);

    const resolved = resolveSeamPair({
      topSource: { sourceId: "top-frac", generation: 1, width: 700, height: 910 },
      bottomSource: { sourceId: "bot-frac", generation: 1, width: 840, height: 1333 },
      stripPlan: plan,
      stripOcr,
    });

    expect(resolved.logicalRegions).toHaveLength(1);
    const frags = resolved.logicalRegions[0]?.fragments ?? [];
    expect(frags).toHaveLength(2);

    const firstFrag = frags[0];
    const secondFrag = frags[1];
    expect(firstFrag).toBeDefined();
    expect(secondFrag).toBeDefined();
    if (!firstFrag || !secondFrag) return;

    const topPx = denormalizeBox(firstFrag.textBox, 700, 910);
    const botPx = denormalizeBox(secondFrag.textBox, 840, 1333);

    expect(Math.abs(topPx.x - 210)).toBeLessThanOrEqual(1);
    expect(Math.abs(topPx.y - 820)).toBeLessThanOrEqual(1);
    expect(Math.abs(topPx.width - 280)).toBeLessThanOrEqual(1);
    expect(Math.abs(topPx.height - 90)).toBeLessThanOrEqual(1);

    expect(Math.abs(botPx.x - 252)).toBeLessThanOrEqual(1);
    expect(Math.abs(botPx.y - 0)).toBeLessThanOrEqual(1);
    expect(Math.abs(botPx.width - 336)).toBeLessThanOrEqual(1);
    expect(Math.abs(botPx.height - 76)).toBeLessThanOrEqual(1);
  });

  it("never loads neighbor or submits cross-file strip in page-only authorization mode", async () => {
    let neighborLoaded = false;
    const result = await authorizeAndPlanNeighborSeam(
      { sourceId: "only-page", generation: 1, width: 800, height: 1200 },
      async () => {
        neighborLoaded = true;
        return { sourceId: "neighbor-page", generation: 1, width: 800, height: 1200 };
      },
      {
        allowNeighborSeam: false,
        readingDirection: "vertical-strip",
      },
    );

    expect(neighborLoaded).toBe(false);
    expect(result).toBeNull();
  });
});

describe("Panel-aware reading order and overrides", () => {
  it("orders panels before lines in rtl, ltr, and vertical-strip modes with direction & explicit overrides and deterministic ties", () => {
    const panels = [
      { id: "p-top-left", box: { x: 0.05, y: 0.05, width: 0.42, height: 0.4 } },
      { id: "p-top-right", box: { x: 0.53, y: 0.05, width: 0.42, height: 0.4 } },
      { id: "p-bottom", box: { x: 0.05, y: 0.5, width: 0.9, height: 0.45 } },
    ];

    const regions = [
      { id: "b-tl", panelId: "p-top-left", textBox: { x: 0.1, y: 0.1, width: 0.1, height: 0.1 } },
      {
        id: "b-tr-2",
        panelId: "p-top-right",
        textBox: { x: 0.56, y: 0.12, width: 0.1, height: 0.1 },
      },
      {
        id: "b-tr-1",
        panelId: "p-top-right",
        textBox: { x: 0.8, y: 0.1, width: 0.1, height: 0.1 },
      },
      { id: "b-bot-a", panelId: "p-bottom", textBox: { x: 0.4, y: 0.6, width: 0.1, height: 0.1 } },
      { id: "b-bot-b", panelId: "p-bottom", textBox: { x: 0.4, y: 0.6, width: 0.1, height: 0.1 } },
    ];

    const rtlOrdered = sortRegionsInReadingOrder(regions, {
      readingDirection: "rtl",
      panels,
    });
    expect(rtlOrdered.map((r) => r.region.id)).toEqual([
      "b-tr-1",
      "b-tr-2",
      "b-tl",
      "b-bot-a",
      "b-bot-b",
    ]);

    const ltrOrdered = sortRegionsInReadingOrder(regions, {
      readingDirection: "ltr",
      panels,
    });
    expect(ltrOrdered.map((r) => r.region.id)).toEqual([
      "b-tl",
      "b-tr-2",
      "b-tr-1",
      "b-bot-a",
      "b-bot-b",
    ]);

    const directionOverridden = sortRegionsInReadingOrder(regions, {
      readingDirection: "rtl",
      directionOverride: "ltr",
      panels,
    });
    expect(directionOverridden.map((r) => r.region.id)).toEqual(ltrOrdered.map((r) => r.region.id));

    const explicitOrdered = sortRegionsInReadingOrder(regions, {
      readingDirection: "rtl",
      panels,
      explicitOrder: ["b-bot-b", "b-tl"],
    });
    expect(explicitOrdered.slice(0, 2).map((r) => r.region.id)).toEqual(["b-bot-b", "b-tl"]);
  });
});
