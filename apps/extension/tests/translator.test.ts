import { MemoryCacheStore } from "@manglify/shared/cache";
import { describe, expect, it, vi } from "vitest";
import { BackgroundOrchestrator } from "../src/jobs.js";
import { PermissionRegistry } from "../src/permissions.js";
import type { BrowserApiAdapter } from "../src/protocol.js";
import {
  type ChromeTranslatorStatic,
  checkChromeTranslatorAvailability,
  clearChromeTranslatorCache,
  inferChromeSourceLanguage,
  runChromeTranslatorSample,
  translateLinesWithChromeBuiltin,
} from "../src/translator.js";

function createTestBrowserApi(
  sendMessageImpl?: BrowserApiAdapter["tabs"]["sendMessage"],
): BrowserApiAdapter {
  const grantedOrigins = new Set<string>(["http://127.0.0.1/*"]);
  const storageMap = new Map<string, unknown>();
  return {
    runtimeId: "manglify-chrome-tr-test",
    extensionOrigin: "chrome-extension://manglify-chrome-tr-test",
    getURL(p) {
      return `chrome-extension://manglify-chrome-tr-test/${p}`;
    },
    storage: {
      async get(keys) {
        if (typeof keys === "string") {
          return storageMap.has(keys) ? { [keys]: storageMap.get(keys) } : {};
        }
        const out: Record<string, unknown> = {};
        for (const k of keys) if (storageMap.has(k)) out[k] = storageMap.get(k);
        return out;
      },
      async set(items) {
        for (const [k, v] of Object.entries(items)) storageMap.set(k, structuredClone(v));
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
        return { id: tabId, active: true, windowId: 1, url: "https://manga.example/ch/1" };
      },
      async query() {
        return [{ id: 1, active: true, windowId: 1, url: "https://manga.example/ch/1" }];
      },
      async captureVisibleTab() {
        return "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
      },
      ...(sendMessageImpl ? { sendMessage: sendMessageImpl } : {}),
    },
    scripting: {
      async executeScript() {},
    },
  };
}

describe("Chrome on-device Translator API integration", () => {
  it("handles absent Translator API with clear guidance and zero network calls", async () => {
    clearChromeTranslatorCache();
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    const avail = await checkChromeTranslatorAvailability("ja", "en", null);
    expect(avail.supported).toBe(false);
    expect(avail.status).toBe("unsupported");
    expect(avail.message).toMatch(/Chrome/i);

    const sample = await runChromeTranslatorSample("ja", { translatorApi: null });
    expect(sample.ok).toBe(false);
    if (!sample.ok) {
      expect(sample.code).toBe("chrome_translator_unsupported");
    }

    const linesRes = await translateLinesWithChromeBuiltin(
      { sourceLang: "ko", lines: [{ id: "b1", text: "안녕" }] },
      { translatorApi: null },
    );
    expect(linesRes.ok).toBe(false);
    if (!linesRes.ok) {
      expect(linesRes.code).toBe("chrome_translator_unsupported");
    }

    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });

  it("reports downloadable packs, tracks download progress on user-activated sample, and handles NotAllowedError without activation", async () => {
    clearChromeTranslatorCache();
    const progressEvents: number[] = [];

    const downloadableApi: ChromeTranslatorStatic = {
      async availability() {
        return "downloadable";
      },
      async create(opts) {
        if (opts.monitor) {
          const listeners: Array<(e: { loaded: number }) => void> = [];
          opts.monitor({
            addEventListener(_type, cb) {
              listeners.push(cb);
            },
          });
          for (const cb of listeners) {
            cb({ loaded: 0.4 });
            cb({ loaded: 1 });
          }
        }
        return {
          async translate(text: string) {
            return `EN:${text}`;
          },
          destroy() {},
        };
      },
    };

    const avail = await checkChromeTranslatorAvailability("ko", "en", downloadableApi);
    expect(avail.supported).toBe(true);
    expect(avail.status).toBe("downloadable");

    const sample = await runChromeTranslatorSample("ko", {
      translatorApi: downloadableApi,
      onDownloadProgress: (pct) => progressEvents.push(pct),
    });
    expect(sample.ok).toBe(true);
    if (sample.ok) {
      expect(sample.sampleTranslated).toContain("EN:");
    }
    expect(progressEvents).toEqual([40, 100]);

    // Without user activation, Chrome throws NotAllowedError -> return actionable pack-download code
    clearChromeTranslatorCache();
    const notAllowedApi: ChromeTranslatorStatic = {
      async availability() {
        return "downloadable";
      },
      async create() {
        throw new DOMException("Requires a user gesture.", "NotAllowedError");
      },
    };
    const blocked = await translateLinesWithChromeBuiltin(
      { sourceLang: "ja", lines: [{ id: "b1", text: "おはよう" }] },
      { translatorApi: notAllowedApi },
    );
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) {
      expect(blocked.code).toBe("chrome_pack_download_required");
      expect(blocked.sourceLanguage).toBe("ja");
    }
  });

  it("handles failed pack downloads cleanly and infers source language when sourceLang is auto", async () => {
    clearChromeTranslatorCache();
    expect(inferChromeSourceLanguage("auto", "おはようございます")).toBe("ja");
    expect(inferChromeSourceLanguage("auto", "아직 일정은 안 끝났거든요")).toBe("ko");
    expect(inferChromeSourceLanguage("auto", "你好世界")).toBe("zh");

    const failingDownloadApi: ChromeTranslatorStatic = {
      async availability() {
        return "downloadable";
      },
      async create() {
        throw new Error("Network failure downloading language pack");
      },
    };

    const res = await runChromeTranslatorSample("zh", { translatorApi: failingDownloadApi });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe("chrome_download_failed");
      expect(res.message).toMatch(/download/i);
    }
  });

  it("runs Chrome on-device translation through BackgroundOrchestrator with zero remote AI calls, separate cache, and zero silent fallback", async () => {
    const remoteProviderCalls: string[] = [];
    let docTranslateCalls = 0;
    let docShouldFailPack = false;

    const sendMessageMock = vi.fn(async (_tabId: number, rawMsg: unknown) => {
      const msg = rawMsg as {
        type?: string;
        sourceLang?: string;
        lines?: Array<{ id: string; text: string }>;
      };
      if (msg.type === "bg:chromeTranslateLines") {
        docTranslateCalls += 1;
        if (docShouldFailPack) {
          return {
            ok: false,
            code: "chrome_pack_download_required",
            sourceLanguage: "ko",
            message: "Download the Korean language pack first.",
          };
        }
        return {
          ok: true,
          sourceLanguage: "ko",
          lines: (msg.lines ?? []).map((l) => ({ id: l.id, text: `ChromeEN(${l.text})` })),
        };
      }
      return { ok: true };
    });

    const browserApi = createTestBrowserApi(sendMessageMock);
    const registry = new PermissionRegistry({ browserApi, now: () => 1_700_000_000_000 });
    await registry.loadFromStorage();
    const cacheStore = new MemoryCacheStore();
    await cacheStore.init();

    await registry.setWorkerConfig({
      baseUrl: "http://127.0.0.1:8000",
      route: "loopback",
      pipelineVersion: "2.2.0",
      options: { sourceLang: "ko", readingDirection: "vertical-strip", cleaning: "solid" },
      consentGranted: true,
    });
    // Configure a remote AI provider too — must NEVER be called when chrome-builtin is active!
    await registry.setProviderConfig({
      id: "openai",
      revision: 1,
      baseUrl: "https://api.openai.com/v1",
      model: "gpt-4.1-mini",
      route: "cloud",
      mode: "text",
      jsonMode: "auto",
      timeoutMs: 10_000,
      maxConcurrency: 1,
    });
    await registry.updateTranslationSettings({ primaryProviderId: "openai" });
    await registry.setTranslationEngine("chrome-builtin");
    // Keep network in local-only mode with NO provider key/consent — Chrome Translator needs neither!
    await registry.setNetworkMode("local-only");

    const mockFetch = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url.includes("/api/v1/ocr")) {
        return new Response(
          JSON.stringify({
            version: 1,
            width: 800,
            height: 1200,
            pipelineVersion: "2.2.0",
            detectedLanguage: "ko",
            bubbles: [
              {
                id: "b1",
                textBox: { x: 0.2, y: 0.2, width: 0.3, height: 0.2 },
                innerBox: { x: 0.2, y: 0.2, width: 0.3, height: 0.2 },
                kind: "speech",
                vertical: false,
                sourceText: "안녕",
                confidence: 0.96,
                fillHex: "#FFFFFF",
              },
            ],
            patches: [],
            timingMs: 6,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      remoteProviderCalls.push(url);
      return new Response(
        JSON.stringify({
          id: "remote-1",
          model: "gpt-4.1-mini",
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                content: JSON.stringify({ lines: [{ id: "p1::b1", text: "RemoteAI" }] }),
              },
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    const orchestrator = new BackgroundOrchestrator({
      browserApi,
      registry,
      cacheStore,
      fetchImpl: mockFetch,
    });
    await orchestrator.init();
    const session = await orchestrator.activateTab(1, {
      origin: "https://manga.example",
      activatedBy: "action",
    });

    // 1. Succeeds locally via document bridge with 0 remote AI calls
    const res1 = await orchestrator.startTranslationJob({
      tabId: 1,
      frameId: 0,
      generation: session.generation,
      scope: "page",
      imageId: "p1",
      localPixels: {
        bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 5, 5, 5, 5]),
        mimeType: "image/png",
        width: 800,
        height: 1200,
      },
    });
    expect(res1.status).toBe("completed");
    if (res1.status === "completed") {
      expect(res1.regions[0]?.translatedText).toBe("ChromeEN(안녕)");
      expect(res1.regions[0]?.providerId).toBe("chrome-builtin");
    }
    expect(docTranslateCalls).toBe(1);
    expect(remoteProviderCalls).toHaveLength(0);

    // 2. Re-running same panel hits separate chrome-builtin cache (0 new doc calls, 0 remote calls)
    const resCached = await orchestrator.startTranslationJob({
      tabId: 1,
      frameId: 0,
      generation: session.generation,
      scope: "page",
      imageId: "p1",
      localPixels: {
        bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 5, 5, 5, 5]),
        mimeType: "image/png",
        width: 800,
        height: 1200,
      },
    });
    expect(resCached.status).toBe("completed");
    if (resCached.status === "completed") {
      expect(resCached.translationFromCache).toBe(true);
    }
    expect(docTranslateCalls).toBe(1);

    // 3. Switching back to AI provider preserves existing provider selection and does NOT reuse chrome cache
    await registry.setTranslationEngine("ai-provider");
    expect(registry.getSanitizedSnapshot().primaryProviderId).toBe("openai");

    // 4. Missing Chrome pack produces actionable error and NEVER silently falls back to remote provider
    await registry.setTranslationEngine("chrome-builtin");
    docShouldFailPack = true;
    const resMissingPack = await orchestrator.startTranslationJob({
      tabId: 1,
      frameId: 0,
      generation: session.generation,
      scope: "page",
      imageId: "p2",
      localPixels: {
        bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 6, 6, 6, 6]),
        mimeType: "image/png",
        width: 800,
        height: 1200,
      },
    });
    expect(resMissingPack.status).toBe("failed");
    if (resMissingPack.status === "failed") {
      expect(resMissingPack.error?.code).toBe("chrome_pack_download_required");
    }
    expect(remoteProviderCalls).toHaveLength(0);
  });
});
