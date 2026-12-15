// @vitest-environment happy-dom
import { act } from "react";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

import { exportRedactedTransferPayload } from "@manglify/shared/ai";
import { MemoryCacheStore } from "@manglify/shared/cache";
import { DEFAULT_SFX_PREFERENCE } from "@manglify/shared/layout";
import type { PageRegionResult } from "@manglify/shared/pipeline";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import { BackgroundOrchestrator } from "../src/jobs.js";
import { mountOverlayShadowDom, type OverlayControllerProps } from "../src/overlay.js";
import { PermissionRegistry } from "../src/permissions.js";
import type { BrowserApiAdapter } from "../src/protocol.js";

function createTestRegistry() {
  const grantedOrigins = new Set<string>();
  const storageMap = new Map<string, unknown>();
  const browserApi: BrowserApiAdapter = {
    runtimeId: "manglify-phase6-test",
    extensionOrigin: "chrome-extension://manglify-phase6-test",
    getURL: (p: string) => `chrome-extension://manglify-phase6-test/${p.replace(/^\/+/, "")}`,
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
        for (const k of list) {
          storageMap.delete(k);
        }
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

describe("Phase 6 extension transfer, three-way SFX, suggestions, history, and metrics", () => {
  it("exports canonical redacted transfer payload with glossaries, requires explicit review confirmation, and resets consents on import", async () => {
    const extA = createTestRegistry();
    await extA.loadFromStorage();

    await extA.setWorkerConfig(
      {
        baseUrl: "http://127.0.0.1:8765",
        route: "loopback",
        pipelineVersion: "2.0.0",
        options: { sourceLang: "ja", readingDirection: "rtl", cleaning: "solid" },
        consentGranted: true,
      },
      false,
    );
    await extA.setWorkerConsent(true, false);
    await extA.setProviderCredential("openai", "https://api.openai.com", "sk-secret-do-not-export");
    await extA.setProviderConsent("openai", { allowVision: false, revoked: false });
    await extA.saveGlossary({
      seriesId: "hero-academia",
      terms: [{ source: "勇者", target: "Hero", notes: "Protagonist" }],
      tone: "Heroic",
    });

    const exportedJson = extA.exportSanitizedSettings();
    expect(exportedJson).not.toContain("sk-secret-do-not-export");
    const parsedExport = JSON.parse(exportedJson) as Record<string, unknown>;
    expect(parsedExport.kind).toBe("manglify-settings-transfer");
    expect(parsedExport.version).toBe(1);
    expect(JSON.stringify(parsedExport)).not.toContain("consentGranted");

    const extB = createTestRegistry();
    await extB.loadFromStorage();
    await extB.setWorkerConsent(true, false);
    await extB.setProviderConsent("ollama", { allowVision: false, revoked: false });

    const webTransferJson = exportRedactedTransferPayload({
      settings: {
        primaryProviderId: "openai",
        network: "online",
        quality: "quality",
        prompt: "Preserve honorifics.",
        cacheEnabled: true,
      },
      worker: {
        baseUrl: "http://127.0.0.1:8765",
        route: "loopback",
        pipelineVersion: "2.0.0",
        options: { sourceLang: "ja", readingDirection: "rtl", cleaning: "inpaint" },
      },
      providers: parsedExport.providers as Parameters<
        typeof exportRedactedTransferPayload
      >[0]["providers"],
      glossaries: [
        {
          seriesId: "imported-series",
          terms: [{ source: "師匠", target: "Master" }],
        },
      ],
    });

    const parsedReview = extB.reviewTransferImport(webTransferJson);
    expect(
      parsedReview.review.destinations.some(
        (d) => (d.role === "provider" || d.role === "primary-provider") && d.id === "openai",
      ),
    ).toBe(true);
    expect(parsedReview.review.glossaryCount).toBe(1);
    expect(parsedReview.review.consentsReset).toBe(true);

    await expect(extB.applyReviewedTransfer(parsedReview, false)).rejects.toThrow(/confirm/i);

    await extB.applyReviewedTransfer(parsedReview, true);
    expect(extB.getGlossaries().some((g) => g.seriesId === "imported-series")).toBe(true);
    const snapB = extB.getSanitizedSnapshot();
    expect(snapB.worker.consentGranted).toBe(false);
    expect(snapB.consents.providers.ollama).toBeUndefined();
    expect(snapB.consents.providers.openai).toBeUndefined();
    expect(snapB.quality).toBe("quality");

    const reExport = extB.exportSanitizedSettings();
    const reParsed = JSON.parse(reExport) as { glossaries: Array<{ seriesId: string }> };
    expect(reParsed.glossaries.some((g) => g.seriesId === "imported-series")).toBe(true);
  });

  it("defaults three-way SFX preference to preserve and switches cleanly between preserve, caption, and clean-and-replace", async () => {
    expect(DEFAULT_SFX_PREFERENCE).toBe("preserve");

    const reg = createTestRegistry();
    await reg.loadFromStorage();
    const defaultSite = reg.getSitePreference("https://reader.example");
    expect(defaultSite.sfxPreference).toBe("preserve");
    expect(defaultSite.showSfx).toBe(false);

    await reg.setSitePreference("https://reader.example", { sfxPreference: "caption" });
    expect(reg.getSitePreference("https://reader.example").sfxPreference).toBe("caption");
    expect(reg.getSitePreference("https://reader.example").showSfx).toBe(true);

    await reg.setSitePreference("https://reader.example", {
      sfxPreference: "clean-and-replace",
    });
    expect(reg.getSitePreference("https://reader.example").sfxPreference).toBe("clean-and-replace");

    document.body.innerHTML = `<div style="position:relative;width:800px;height:1000px;"><img id="p1" width="800" height="1000" /></div>`;
    const img = document.getElementById("p1") as HTMLImageElement;
    vi.spyOn(img, "getBoundingClientRect").mockReturnValue({
      x: 0,
      y: 0,
      left: 0,
      top: 0,
      right: 800,
      bottom: 1000,
      width: 800,
      height: 1000,
      toJSON: () => ({}),
    });

    const mounted = mountOverlayShadowDom({
      stylesheetUrl: "chrome-extension://test/content-scripts/content.css",
    });
    const regions: PageRegionResult[] = [
      {
        id: "img-sfx::sfx1",
        sourceId: "img-sfx",
        generation: 1,
        workerRegionId: "sfx1",
        orderIndex: 0,
        kind: "sfx",
        vertical: false,
        textBox: { x: 0.2, y: 0.2, width: 0.3, height: 0.1 },
        sourceText: "バン！",
        effectiveSourceText: "バン！",
        confidence: 0.94,
        translatedText: "BANG!",
        status: "translated",
        transientPatch: {
          id: "sfx1",
          bounds: { x: 0.18, y: 0.18, width: 0.34, height: 0.14 },
          webpBase64: "UklGRh4AAABXRUJQVlA4",
        },
      },
    ];

    const baseProps: OverlayControllerProps = {
      origin: "https://reader.example",
      sourceLang: "ja",
      readingDirection: "rtl",
      scope: "page",
      showSfx: false,
      sfxPreference: "preserve",
      compareOriginal: false,
      inspectMode: false,
      drawerOpen: true,
      fabPosition: { x: 20, y: 20 },
      progress: {
        sourceId: "img-sfx",
        generation: 1,
        stage: "completed",
        totalRegions: 1,
        completedRegions: 1,
        failedRegions: 0,
      },
      pages: [
        {
          sourceId: "img-sfx",
          generation: 1,
          element: img,
          sourceSize: { width: 800, height: 1000 },
          regions,
        },
      ],
      onTranslate: () => {},
      onCancel: () => {},
      onRetryRegion: () => {},
      onApplyEnglishEdit: () => {},
      onApplyOcrEdit: () => {},
      onChangeProps: () => {},
      onSaveFabPosition: () => {},
      onRequestVisibleCapture: () => {},
      onConfirmVisibleCapture: () => {},
      onRetryInterruptedJob: () => {},
    };

    const shadow = mounted.host.shadowRoot as ShadowRoot;
    const root = createRoot(mounted.mountNode);
    await act(async () => {
      root.render(mounted.renderElement(baseProps));
    });
    expect(shadow.querySelectorAll("[data-region-id]").length).toBe(0);

    await act(async () => {
      root.render(
        mounted.renderElement({
          ...baseProps,
          sfxPreference: "caption",
        }),
      );
    });
    expect(shadow.querySelectorAll("[data-region-id]").length).toBe(1);
    expect(shadow.querySelectorAll('[data-testid="region-patch"]').length).toBe(0);

    await act(async () => {
      root.render(
        mounted.renderElement({
          ...baseProps,
          sfxPreference: "clean-and-replace",
        }),
      );
    });
    expect(shadow.querySelectorAll("[data-region-id]").length).toBe(1);
    expect(shadow.querySelectorAll('[data-testid="region-patch"]').length).toBe(1);
    await act(async () => {
      root.unmount();
    });
  });

  it("manages reviewed name suggestions, optional off-by-default reading history, and sanitized per-chapter metrics", async () => {
    const reg = createTestRegistry();
    await reg.loadFromStorage();

    expect(reg.getSanitizedSnapshot().historyEnabled).toBe(false);
    await reg.recordReadingHistory({
      seriesId: "series-a",
      chapterLabel: "ch-1",
      pageIndex: 3,
    });
    expect(reg.getReadingHistory()).toEqual([]);

    await reg.setHistoryEnabled(true);
    await reg.recordReadingHistory({
      seriesId: "series-a",
      chapterLabel: "https://private.example/ch1?token=sk-leak",
      pageIndex: 3,
    });
    expect(reg.getReadingHistory()).toHaveLength(1);
    expect(JSON.stringify(reg.getReadingHistory())).not.toContain("sk-leak");
    await reg.clearReadingHistory();
    expect(reg.getReadingHistory()).toEqual([]);

    const suggestions = reg.extractLocalNameSuggestions("series-a", [
      { sourceText: "ユウキさん、行くよ！", translatedText: "Yuki-san, let's go!" },
      { sourceText: "ユウキさんが振り返った", translatedText: "Yuki-san looked back." },
    ]);
    expect(suggestions.length).toBeGreaterThan(0);
    const first = suggestions[0];
    expect(first).toBeDefined();
    if (!first) return;
    await reg.reviewNameSuggestion(first.id, "accept", "Yuki");
    const glossary = reg.getGlossaries().find((g) => g.seriesId === "series-a");
    expect(glossary?.terms.some((t) => t.target === "Yuki")).toBe(true);

    await reg.recordChapterMetricSample({
      chapterId: "https://example.org/read/1?apiKey=secret-val",
      decodeMs: 10,
      ocrMs: 50,
      translateMs: 120,
      renderMs: 8,
      inputTokens: 100,
      outputTokens: 40,
      retries: 1,
      providerAcceptedCalls: 1,
      cancelledOrSkippedJobs: 1,
      ocrCacheHit: false,
      translationCacheHit: false,
    });
    const metricsJson = JSON.stringify(reg.getChapterMetrics());
    expect(metricsJson).not.toContain("https://");
    expect(metricsJson).not.toContain("secret-val");
    expect(Object.keys(reg.getChapterMetrics())).toHaveLength(1);

    await reg.clearChapterMetrics();
    expect(reg.getChapterMetrics()).toEqual({});
  });

  it("resets ChapterContextManager on same-origin tab navigation and keeps hostnames out of chapter metrics", async () => {
    const grantedOrigins = new Set<string>(["http://127.0.0.1/*", "http://localhost/*"]);
    const storageMap = new Map<string, unknown>();
    const browserApi: BrowserApiAdapter = {
      runtimeId: "manglify-phase6-nav",
      extensionOrigin: "chrome-extension://manglify-phase6-nav",
      getURL: (p: string) => `chrome-extension://manglify-phase6-nav/${p.replace(/^\/+/, "")}`,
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
          return {
            id: tabId,
            active: true,
            windowId: 1,
            url: "https://secret-reader.example/ch/1",
          };
        },
        async query() {
          return [];
        },
        async captureVisibleTab() {
          return "";
        },
      },
      scripting: {
        async executeScript() {},
      },
    };

    const registry = new PermissionRegistry({ browserApi, now: () => 1_700_000_000_000 });
    await registry.loadFromStorage();
    await registry.setWorkerConsent(true, false);
    await registry.setProviderConsent("ollama", { allowVision: false, revoked: false });

    const seenContexts: string[] = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes("/api/v1/ocr")) {
        return new Response(
          JSON.stringify({
            version: 1,
            width: 800,
            height: 1200,
            pipelineVersion: "2.0.0",
            detectedLanguage: "ja",
            bubbles: [
              {
                id: "b1",
                textBox: { x: 0.1, y: 0.1, width: 0.3, height: 0.1 },
                innerBox: { x: 0.1, y: 0.1, width: 0.3, height: 0.1 },
                kind: "speech",
                vertical: false,
                sourceText: "秘密の台詞",
                confidence: 0.95,
                fillHex: "#FFFFFF",
              },
            ],
            patches: [],
            timingMs: 12,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        messages?: Array<{ role: string; content: string }>;
      };
      const userMsg = body.messages?.find((m) => m.role === "user")?.content ?? "";
      seenContexts.push(userMsg);
      const idMatch = /"id"\s*:\s*"([^"]+)"/.exec(userMsg);
      const id = idMatch?.[1] ?? "img-1::b1";
      return new Response(
        JSON.stringify({
          id: "cmpl-nav",
          object: "chat.completion",
          model: "qwen2.5:7b",
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                content: JSON.stringify({
                  lines: [{ id, text: `Translated ${seenContexts.length}` }],
                }),
              },
              finish_reason: "stop",
            },
          ],
          usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const orch = new BackgroundOrchestrator({
      browserApi,
      registry,
      cacheStore: new MemoryCacheStore(),
      fetchImpl: mockFetch,
      now: () => 1_700_000_000_000,
    });
    await orch.init();

    // Chapter 1 on secret-reader.example: translate page 0
    const s1 = await orch.activateTab(7, {
      origin: "https://secret-reader.example",
      activatedBy: "action",
      injectScript: false,
    });
    orch.registerImages(7, 0, s1.generation, [
      {
        id: "ch1-p0",
        url: "https://secret-reader.example/ch1/0.png",
        origin: "https://secret-reader.example",
        sameOrigin: true,
        width: 800,
        height: 1200,
        naturalWidth: 800,
        naturalHeight: 1200,
        rect: { x: 0, y: 0, width: 800, height: 1200 },
        sourceKind: "img",
      },
    ]);
    await orch.startTranslationJob({
      tabId: 7,
      frameId: 0,
      generation: s1.generation,
      scope: "page",
      imageId: "ch1-p0",
      localPixels: {
        bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1]),
        mimeType: "image/png",
        width: 800,
        height: 1200,
      },
      sourceLang: "ja",
      readingDirection: "rtl",
      cleaning: "solid",
    });

    // Navigate same tab to Chapter 2 on the SAME origin
    await orch.onTabUpdated(7, {
      status: "loading",
      url: "https://secret-reader.example/ch/2",
    });
    const s2 = await orch.activateTab(7, {
      origin: "https://secret-reader.example",
      activatedBy: "action",
      injectScript: false,
    });
    orch.registerImages(7, 0, s2.generation, [
      {
        id: "ch2-p0",
        url: "https://secret-reader.example/ch2/0.png",
        origin: "https://secret-reader.example",
        sameOrigin: true,
        width: 800,
        height: 1200,
        naturalWidth: 800,
        naturalHeight: 1200,
        rect: { x: 0, y: 0, width: 800, height: 1200 },
        sourceKind: "img",
      },
      {
        id: "ch2-p1",
        url: "https://secret-reader.example/ch2/1.png",
        origin: "https://secret-reader.example",
        sameOrigin: true,
        width: 800,
        height: 1200,
        naturalWidth: 800,
        naturalHeight: 1200,
        rect: { x: 0, y: 1200, width: 800, height: 1200 },
        sourceKind: "img",
      },
    ]);
    await orch.startTranslationJob({
      tabId: 7,
      frameId: 0,
      generation: s2.generation,
      scope: "page",
      imageId: "ch2-p1",
      localPixels: {
        bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 2]),
        mimeType: "image/png",
        width: 800,
        height: 1200,
      },
      sourceLang: "ja",
      readingDirection: "rtl",
      cleaning: "solid",
    });

    // Chapter 2 page 1 must NOT contain Chapter 1's translation ("Translated 1") in context
    expect(seenContexts).toHaveLength(2);
    expect(seenContexts[1]).not.toContain("Translated 1");

    // Stored metrics must never leak site hostname or URL
    const serializedMetrics = JSON.stringify(registry.getChapterMetrics());
    expect(serializedMetrics).not.toContain("secret-reader.example");
    expect(serializedMetrics).not.toContain("https://");
  });
});
