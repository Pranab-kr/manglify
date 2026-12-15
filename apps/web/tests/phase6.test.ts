import { DEFAULT_SFX_PREFERENCE } from "@manglify/shared/layout";
import type { PageRegionResult } from "@manglify/shared/pipeline";
import { describe, expect, it } from "vitest";
import { PermissionRegistry } from "../../extension/src/permissions.js";
import type { BrowserApiAdapter } from "../../extension/src/protocol.js";
import {
  buildStudioPageRenderPlan,
  createWebTextMeasurer,
  type StudioExportRegionInput,
} from "../src/lib/export.js";
import { createDefaultWebGlossary, proposeTermsFromRegions } from "../src/lib/glossaries.js";
import { buildPageContextWindow, type WebPageState } from "../src/lib/reader-pipeline.js";
import { createDefaultWebSettingsState, createWebSettingsManager } from "../src/lib/settings.js";

function createExtensionRegistry() {
  const grantedOrigins = new Set<string>();
  const storageMap = new Map<string, unknown>();
  const browserApi: BrowserApiAdapter = {
    runtimeId: "ext-roundtrip-test",
    extensionOrigin: "chrome-extension://ext-roundtrip-test",
    getURL: (p: string) => `chrome-extension://ext-roundtrip-test/${p.replace(/^\/+/, "")}`,
    storage: {
      async get(keys) {
        if (typeof keys === "string") {
          return storageMap.has(keys) ? { [keys]: storageMap.get(keys) } : {};
        }
        const out: Record<string, unknown> = {};
        for (const k of keys) {
          if (storageMap.has(k)) out[k] = storageMap.get(k);
        }
        return out;
      },
      async set(items) {
        for (const [k, v] of Object.entries(items)) {
          storageMap.set(k, structuredClone(v));
        }
      },
      async remove(keys) {
        const list = Array.isArray(keys) ? keys : [keys];
        for (const k of list) storageMap.delete(k);
      },
    },
    permissions: {
      async contains({ origins }) {
        return origins.every((o) => grantedOrigins.has(o));
      },
      async request({ origins }) {
        for (const o of origins) grantedOrigins.add(o);
        return true;
      },
      async remove({ origins }) {
        for (const o of origins) grantedOrigins.delete(o);
        return true;
      },
    },
    tabs: {
      async get(tabId) {
        return { id: tabId, url: "https://reader.example/ch/1" };
      },
      async query() {
        return [];
      },
      async captureVisibleTab() {
        return "";
      },
      async sendMessage() {
        return undefined;
      },
    },
    scripting: {
      async executeScript() {},
    },
  };
  return new PermissionRegistry({ browserApi, now: () => 1_700_000_000_000 });
}

describe("Phase 6 Web <-> Extension transfer, SFX 3-way, context windowing, and suggestions", () => {
  it("round-trips glossaries and provider presets Web -> Extension -> Web while stripping secrets and resetting consents", async () => {
    const webMgr = createWebSettingsManager();
    webMgr.setWorkerConsent(true);
    webMgr.setPrimaryProviderId("openai");
    webMgr.updateProviderConfig({
      id: "openai",
      revision: 3,
      baseUrl: "https://api.openai.com/v1",
      model: "gpt-4.1",
      route: "cloud",
      mode: "text",
      jsonMode: "required",
      timeoutMs: 12_000,
      maxConcurrency: 2,
      maxInputTokens: 2048,
    });
    webMgr.setProviderCredential("openai", "https://api.openai.com", "sk-web-private-key");
    webMgr.setProviderConsent("openai", { allowVision: false, revoked: false });

    const webGlossary = createDefaultWebGlossary("roundtrip-series");
    webGlossary.terms.push({ id: "t1", source: "勇者", target: "Hero", aliases: [] });
    const webExportJson = webMgr.exportRedactedTransfer([
      { seriesId: webGlossary.seriesId, terms: [{ source: "勇者", target: "Hero" }] },
    ]);

    expect(webExportJson).not.toContain("sk-web-private-key");
    expect(webExportJson).not.toContain("consentGranted");

    // Web -> Extension import requires explicit confirmation and resets consents
    const ext = createExtensionRegistry();
    await ext.loadFromStorage();
    await ext.setWorkerConsent(true, false);

    const extReview = ext.reviewTransferImport(webExportJson);
    expect(extReview.review.glossaryCount).toBe(1);
    await expect(ext.applyReviewedTransfer(extReview, false)).rejects.toThrow(/confirm/i);
    await ext.applyReviewedTransfer(extReview, true);

    expect(ext.getSanitizedSnapshot().worker.consentGranted).toBe(false);
    expect(ext.getSanitizedSnapshot().primaryProviderId).toBe("openai");
    expect(ext.getGlossaries()[0]?.terms[0]?.target).toBe("Hero");

    // Re-export Extension -> fresh Web instance
    await ext.saveGlossary({
      seriesId: "ext-added-series",
      terms: [{ source: "先輩", target: "Senpai" }],
    });
    const extExportJson = ext.exportSanitizedSettings();
    const webDest = createWebSettingsManager();
    webDest.setWorkerConsent(true);
    webDest.setProviderConsent("ollama", { allowVision: false, revoked: false });

    const webReview = webDest.reviewTransferImport(extExportJson);
    const { importedGlossaries } = webDest.applyReviewedTransfer(webReview, true);
    expect(importedGlossaries.some((g) => g.seriesId === "ext-added-series")).toBe(true);
    expect(webDest.getState().worker.consentGranted).toBe(false);
    expect(webDest.getState().consents.ollama).toBeUndefined();
    expect(webDest.getState().providers.openai?.maxInputTokens).toBe(2048);
  });

  it("defaults Web SFX preference to preserve and supports caption & clean-and-replace in buildStudioPageRenderPlan", () => {
    expect(DEFAULT_SFX_PREFERENCE).toBe("preserve");

    const defState = createDefaultWebSettingsState();
    expect(defState.sfxPreference).toBe("preserve");
    expect(defState.showSfx).toBe(false);

    const mgr = createWebSettingsManager();
    mgr.setSfxPreference("clean-and-replace");
    expect(mgr.getState().sfxPreference).toBe("clean-and-replace");
    expect(mgr.getState().showSfx).toBe(true);

    const sfxSolidRegion: StudioExportRegionInput = {
      id: "p1::sfx-solid",
      workerRegionId: "sfx-solid",
      orderIndex: 0,
      kind: "sfx",
      vertical: false,
      textBox: { x: 0.1, y: 0.1, width: 0.25, height: 0.1 },
      innerBox: { x: 0.1, y: 0.1, width: 0.25, height: 0.1 },
      fillHex: "#FFFFFF",
      sourceText: "バン！",
      translatedText: "BANG!",
      status: "translated",
      confidence: 0.9,
      cleaningMode: "solid",
    };
    const measurer = createWebTextMeasurer(true);

    // Default preserves SFX art untouched
    const preservePlan = buildStudioPageRenderPlan({
      sourceId: "p1",
      generation: 1,
      sourceSize: { width: 800, height: 1000 },
      containerSize: { width: 800, height: 1000 },
      regions: [sfxSolidRegion],
      measurer,
    });
    expect(preservePlan.items[0]).toMatchObject({
      renderOverlay: false,
      preserveOriginal: true,
      mode: "none",
    });

    const captionPlan = buildStudioPageRenderPlan({
      sourceId: "p1",
      generation: 1,
      sourceSize: { width: 800, height: 1000 },
      containerSize: { width: 800, height: 1000 },
      regions: [sfxSolidRegion],
      measurer,
      sfxPreference: "caption",
    });
    expect(captionPlan.items[0]).toMatchObject({
      renderOverlay: true,
      mode: "caption",
      fillHex: null,
    });

    const cleanPlan = buildStudioPageRenderPlan({
      sourceId: "p1",
      generation: 1,
      sourceSize: { width: 800, height: 1000 },
      containerSize: { width: 800, height: 1000 },
      regions: [sfxSolidRegion],
      measurer,
      sfxPreference: "clean-and-replace",
    });
    expect(cleanPlan.items[0]).toMatchObject({
      renderOverlay: true,
      mode: "bubble",
      fillHex: "#FFFFFF",
    });
  });

  it("caps Web reader context window via ChapterContextManager at 3 pages and model maxInputTokens without inventing gaps", () => {
    const mkPage = (idx: number, translated?: string): WebPageState => ({
      entry: {
        sourceId: `p-${idx}`,
        sourceDigest: `digest-${idx}`,
        fileName: `p-${idx}.png`,
        displayPath: `p-${idx}.png`,
        width: 800,
        height: 1200,
        mimeType: "image/png",
        bytes: new Uint8Array([1, 2, 3]),
      },
      generation: 1,
      ocrFromCache: false,
      translationFromCache: false,
      detectedLanguage: translated ? "ja" : "unknown",
      editsById: new Map(),
      addedRegions: [],
      removedRegionIds: new Set(),
      regions: translated
        ? [
            {
              id: `p-${idx}::b1`,
              orderIndex: 0,
              kind: "speech",
              vertical: false,
              textBox: { x: 0.1, y: 0.1, width: 0.3, height: 0.1 },
              sourceText: `台詞${idx}`,
              translatedText: translated,
              status: "translated",
              confidence: 0.9,
            },
          ]
        : [],
    });

    const pages = [
      mkPage(0, `Page zero long ${"word ".repeat(30)}`),
      mkPage(1, "Page one dialogue"),
      mkPage(2, undefined),
      mkPage(3, "Page three jumped dialogue"),
      mkPage(4, undefined),
    ];

    const ctxFor4 = buildPageContextWindow(pages, 4, 3, 200);
    expect(ctxFor4.map((e) => e.pageIndex)).toEqual([0, 1, 3]);
    const trimmedFor4 = buildPageContextWindow(pages, 4, 3, 20);
    expect(trimmedFor4.map((e) => e.pageIndex)).toEqual([3]);

    const glossary = createDefaultWebGlossary("s1");
    const sampleRegion: PageRegionResult = {
      id: "p-1::b1",
      sourceId: "p-1",
      generation: 1,
      workerRegionId: "b1",
      orderIndex: 0,
      kind: "speech",
      vertical: false,
      textBox: { x: 0.1, y: 0.1, width: 0.3, height: 0.1 },
      sourceText: "ユウキさん",
      effectiveSourceText: "ユウキさん",
      translatedText: "Yuki-san",
      status: "translated",
      confidence: 0.9,
    };
    const proposals = proposeTermsFromRegions([sampleRegion], glossary);
    expect(proposals.length).toBeGreaterThan(0);
  });
});
