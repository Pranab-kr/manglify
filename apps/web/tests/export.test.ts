import { createFallbackTextMeasurer } from "@manglify/shared/layout";
import { describe, expect, it } from "vitest";
import {
  buildStudioPageRenderPlan,
  DEFAULT_PATCH_TTL_MS,
  exportChapterToCbz,
  isRegionPatchExpired,
  type StudioExportRegionInput,
} from "@/lib/export";

function makeBaseRegion(overrides: Partial<StudioExportRegionInput> = {}): StudioExportRegionInput {
  return {
    id: "page-1::b1",
    workerRegionId: "b1",
    kind: "speech",
    vertical: true,
    textBox: { x: 0.5, y: 0.1, width: 0.3, height: 0.2 },
    innerBox: { x: 0.48, y: 0.08, width: 0.34, height: 0.24 },
    fillHex: "#FFFFFF",
    sourceText: "テスト",
    translatedText: "Hello!",
    status: "translated",
    confidence: 0.95,
    orderIndex: 0,
    ...overrides,
  };
}

describe("Studio render plan alignment, expired-patch safety, and export cancellation", () => {
  it("always falls back to non-destructive caption rendering while a cleaning patch is expired", () => {
    const expiredRegion = makeBaseRegion({
      hadTransientPatch: true,
      transientPatch: undefined,
      patchExpired: true,
    });
    expect(isRegionPatchExpired(expiredRegion)).toBe(true);

    // Even when policy is set to regenerate-before-export, previewing an expired patch must NOT paint an opaque box over artwork
    const planFallback = buildStudioPageRenderPlan({
      sourceId: "page-1",
      generation: 1,
      sourceSize: { width: 800, height: 1200 },
      containerSize: { width: 800, height: 1200 },
      regions: [expiredRegion],
      measurer: createFallbackTextMeasurer(),
      options: { expiredPatchPolicy: "caption-fallback" },
    });
    expect(planFallback.items[0]?.mode).toBe("caption");

    const planRegen = buildStudioPageRenderPlan({
      sourceId: "page-1",
      generation: 1,
      sourceSize: { width: 800, height: 1200 },
      containerSize: { width: 800, height: 1200 },
      regions: [expiredRegion],
      measurer: createFallbackTextMeasurer(),
      options: { expiredPatchPolicy: "regenerate-before-export" },
    });
    expect(planRegen.items[0]?.mode).toBe("caption");

    // TTL expiration check
    const staleByTime = makeBaseRegion({
      transientPatch: {
        id: "b1",
        bounds: { x: 0.5, y: 0.1, width: 0.3, height: 0.2 },
        webpBase64: "UklGRh4AAABXRUJQVlA4TBEAAAAvA8AAAAfQ//73v/+BiOh/AAA=",
      },
      patchFetchedAt: 1_000,
    });
    expect(isRegionPatchExpired(staleByTime, 1_000 + DEFAULT_PATCH_TTL_MS + 1)).toBe(true);
    expect(isRegionPatchExpired(staleByTime, 1_000 + DEFAULT_PATCH_TTL_MS - 1)).toBe(false);
  });

  it("produces identical native-space coordinates between scaled preview plan and native export plan within <= 1px", () => {
    const region = makeBaseRegion();
    const previewPlan = buildStudioPageRenderPlan({
      sourceId: "page-1",
      generation: 1,
      sourceSize: { width: 800, height: 1200 },
      containerSize: { width: 400, height: 600 },
      regions: [region],
      measurer: createFallbackTextMeasurer(),
    });
    const exportPlan = buildStudioPageRenderPlan({
      sourceId: "page-1",
      generation: 1,
      sourceSize: { width: 800, height: 1200 },
      containerSize: { width: 800, height: 1200 },
      regions: [region],
      measurer: createFallbackTextMeasurer(),
    });

    const pItem = previewPlan.items[0];
    const eItem = exportPlan.items[0];
    expect(pItem).toBeDefined();
    expect(eItem).toBeDefined();
    if (pItem && eItem) {
      const mappedX = (pItem.boxPx.x - previewPlan.contentRect.x) / previewPlan.contentRect.scale;
      const mappedY = (pItem.boxPx.y - previewPlan.contentRect.y) / previewPlan.contentRect.scale;
      const mappedW = pItem.boxPx.width / previewPlan.contentRect.scale;
      const mappedH = pItem.boxPx.height / previewPlan.contentRect.scale;
      expect(Math.abs(mappedX - eItem.boxPx.x)).toBeLessThanOrEqual(1);
      expect(Math.abs(mappedY - eItem.boxPx.y)).toBeLessThanOrEqual(1);
      expect(Math.abs(mappedW - eItem.boxPx.width)).toBeLessThanOrEqual(1);
      expect(Math.abs(mappedH - eItem.boxPx.height)).toBeLessThanOrEqual(1);
    }
  });

  it("aborts exportChapterToCbz cleanly when signal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      exportChapterToCbz({
        pages: [],
        format: "png",
        signal: controller.signal,
      }),
    ).rejects.toThrow(/cancel/i);
  });
});
