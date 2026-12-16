import "fake-indexeddb/auto";
import { IndexedDbCacheStore } from "@manglify/shared/cache";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as capture from "../src/capture.js";
import { BackgroundOrchestrator } from "../src/jobs.js";
import { PermissionRegistry } from "../src/permissions.js";
import type { BrowserApiAdapter } from "../src/protocol.js";

function createTestBrowserApi(): BrowserApiAdapter & {
  grantedOrigins: Set<string>;
  storageMap: Map<string, unknown>;
} {
  const grantedOrigins = new Set<string>(["http://127.0.0.1/*"]);
  const storageMap = new Map<string, unknown>();

  return {
    runtimeId: "manglify-jobs-test",
    extensionOrigin: "chrome-extension://manglify-jobs-test",
    grantedOrigins,
    storageMap,
    getURL(path) {
      return `chrome-extension://manglify-jobs-test/${path}`;
    },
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
        return { id: tabId, active: true, windowId: 1, url: "https://manga.example/page/1" };
      },
      async query() {
        return [{ id: 1, active: true, windowId: 1, url: "https://manga.example/page/1" }];
      },
      async captureVisibleTab() {
        return "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
      },
    },
    scripting: {
      async executeScript() {},
    },
  };
}

describe("Extension job lifecycle, restart recovery, and paired PC routing", () => {
  let browserApi: ReturnType<typeof createTestBrowserApi>;
  let registry: PermissionRegistry;
  let cacheStore: IndexedDbCacheStore;

  beforeEach(async () => {
    browserApi = createTestBrowserApi();
    registry = new PermissionRegistry({ browserApi, now: () => 1_700_000_000_000 });
    await registry.loadFromStorage();
    cacheStore = new IndexedDbCacheStore({
      dbName: `manglify-ext-test-${Math.random().toString(36).slice(2)}`,
    });
    await cacheStore.init();
  });

  it("navigation cancels in-flight work and discards late responses", async () => {
    let releaseOcr!: () => void;
    const ocrStarted = new Promise<void>((resolve) => {
      releaseOcr = resolve;
    });
    let ocrAborted = false;

    const slowFetch = vi.fn<typeof fetch>(async (_url, init) => {
      releaseOcr();
      await new Promise<void>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          ocrAborted = true;
          reject(new DOMException("Aborted", "AbortError"));
        });
      });
      return new Response("", { status: 500 });
    });

    await registry.setWorkerConfig({
      baseUrl: "http://127.0.0.1:8000",
      route: "loopback",
      pipelineVersion: "2.0.0",
      options: { sourceLang: "ja", readingDirection: "rtl", cleaning: "solid" },
      consentGranted: true,
    });
    await registry.setProviderConfig({
      id: "ollama",
      revision: 1,
      baseUrl: "http://127.0.0.1:11434/v1",
      model: "qwen2.5:7b",
      route: "loopback",
      mode: "text",
      jsonMode: "auto",
      timeoutMs: 10_000,
      maxConcurrency: 1,
    });
    await registry.setProviderConsent("ollama", { allowVision: false, revoked: false });

    const orchestrator = new BackgroundOrchestrator({
      browserApi,
      registry,
      cacheStore,
      fetchImpl: slowFetch,
    });
    await orchestrator.init();

    const session = await orchestrator.activateTab(1, {
      origin: "https://manga.example",
      activatedBy: "action",
    });

    const jobPromise = orchestrator.startTranslationJob({
      tabId: 1,
      frameId: 0,
      generation: session.generation,
      scope: "page",
      imageId: "img-1",
      localPixels: {
        bytes: new Uint8Array([137, 80, 78, 71]),
        mimeType: "image/png",
        width: 800,
        height: 1200,
      },
    });

    await ocrStarted;
    // Simulate navigation to page 2 -> cancels active jobs and bumps generation
    await orchestrator.onTabUpdated(1, { url: "https://manga.example/page/2", status: "loading" });

    const result = await jobPromise;
    expect(ocrAborted).toBe(true);
    expect(result.status === "cancelled" || result.status === "stale").toBe(true);
  });

  it("persists only sanitized job metadata and surfaces explicit retry after restart without replaying paid requests", async () => {
    const fetchMock = vi.fn<typeof fetch>();

    // Simulate a persisted interrupted job stored before service worker termination
    await browserApi.storage.set({
      "manglify:persisted_jobs:v1": [
        {
          jobId: "job-prev-1",
          tabId: 42,
          frameId: 0,
          generation: 3,
          origin: "https://reader.example",
          scope: "page",
          status: "translating",
          totalRegions: 4,
          completedRegions: 1,
          failedRegions: 0,
          interrupted: false,
          createdAt: 1_700_000_000_000,
          updatedAt: 1_700_000_001_000,
        },
      ],
    });

    const orchestrator = new BackgroundOrchestrator({
      browserApi,
      registry,
      cacheStore,
      fetchImpl: fetchMock,
    });
    await orchestrator.init();

    // Restart must NEVER automatically replay paid requests
    expect(fetchMock).not.toHaveBeenCalled();

    const jobs = await orchestrator.getPersistedJobs();
    expect(jobs).toHaveLength(1);
    expect(jobs[0]?.status).toBe("interrupted");
    expect(jobs[0]?.interrupted).toBe(true);

    // Persisted storage contains zero secrets, prompts, or dialogue
    const rawPersisted = JSON.stringify(await browserApi.storage.get("manglify:persisted_jobs:v1"));
    expect(rawPersisted).not.toContain("sk-");
    expect(rawPersisted).not.toContain("prompt");

    // Explicit user retry clears interrupted marker and requires an explicit user trigger
    const retryRes = await orchestrator.retryInterruptedJob("job-prev-1");
    expect(retryRes.ok).toBe(true);
    expect(retryRes.job?.interrupted).toBe(false);
  });

  it("authenticates paired phone-to-PC OCR and inference over an approved HTTPS paired connection and rejects unauthenticated or local-only access", async () => {
    browserApi.grantedOrigins.add("https://pc-pair.tail.ts.net/*");

    const seenAuthHeaders: Array<{ url: string; auth: string | null }> = [];
    const pairedFetch = vi.fn<typeof fetch>(async (url, init) => {
      const headers = new Headers(init?.headers);
      const authHeader = headers.get("authorization");
      seenAuthHeaders.push({ url: String(url), auth: authHeader });

      if (authHeader !== "Bearer pair-secret-token-99") {
        return new Response(
          JSON.stringify({ version: 1, code: "unauthorized", retryable: false }),
          { status: 401, headers: { "content-type": "application/json" } },
        );
      }

      if (String(url).includes("/api/v1/ocr")) {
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
                textBox: { x: 0.2, y: 0.2, width: 0.3, height: 0.2 },
                innerBox: { x: 0.2, y: 0.2, width: 0.3, height: 0.2 },
                kind: "speech",
                vertical: true,
                sourceText: "ペア接続テスト",
                confidence: 0.95,
                fillHex: "#FFFFFF",
              },
            ],
            patches: [],
            timingMs: 18,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }

      return new Response(
        JSON.stringify({
          id: "chat-pair-1",
          model: "qwen2.5:14b",
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                content: JSON.stringify({
                  lines: [{ id: "img-pair-1::b1", text: "Paired connection works" }],
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    await registry.setWorkerConfig({
      baseUrl: "https://pc-pair.tail.ts.net:8443",
      route: "paired",
      pipelineVersion: "2.0.0",
      options: { sourceLang: "ja", readingDirection: "rtl", cleaning: "solid" },
      consentGranted: true,
    });
    await registry.setProviderConfig({
      id: "paired-pc",
      revision: 1,
      baseUrl: "https://pc-pair.tail.ts.net:8443/llm/v1",
      model: "qwen2.5:14b",
      route: "paired",
      mode: "text",
      jsonMode: "auto",
      timeoutMs: 10_000,
      maxConcurrency: 1,
    });
    await registry.setProviderConsent("paired-pc", { allowVision: false, revoked: false });
    await registry.updateTranslationSettings({ primaryProviderId: "paired-pc" });

    const orchestrator = new BackgroundOrchestrator({
      browserApi,
      registry,
      cacheStore,
      fetchImpl: pairedFetch,
    });
    await orchestrator.init();
    const session = await orchestrator.activateTab(1, {
      origin: "https://manga.example",
      activatedBy: "action",
    });

    // 1. In local-only mode, paired route is strictly rejected with zero fetches
    await registry.setNetworkMode("local-only");
    const localBlocked = await orchestrator.startTranslationJob({
      tabId: 1,
      frameId: 0,
      generation: session.generation,
      scope: "page",
      imageId: "img-pair-1",
      localPixels: {
        bytes: new Uint8Array([1, 2, 3, 4]),
        mimeType: "image/png",
        width: 800,
        height: 1200,
      },
    });
    expect(localBlocked.status === "failed" || localBlocked.status === "blocked").toBe(true);
    expect(pairedFetch).not.toHaveBeenCalled();

    // 2. Switch to paired mode WITHOUT pairing approval/token -> still rejected with zero fetches
    await registry.setNetworkMode("paired");
    const unauthBlocked = await orchestrator.startTranslationJob({
      tabId: 1,
      frameId: 0,
      generation: session.generation,
      scope: "page",
      imageId: "img-pair-1",
      localPixels: {
        bytes: new Uint8Array([1, 2, 3, 4]),
        mimeType: "image/png",
        width: 800,
        height: 1200,
      },
    });
    expect(unauthBlocked.status === "failed" || unauthBlocked.status === "blocked").toBe(true);
    expect(pairedFetch).not.toHaveBeenCalled();

    // 3. Approve pairing origin + set auth tokens -> succeeds for both OCR and LLM
    await registry.approvePairingOrigin("https://pc-pair.tail.ts.net:8443", "Home Desktop PC");
    await registry.setWorkerToken("https://pc-pair.tail.ts.net:8443", "pair-secret-token-99");
    await registry.setProviderCredential(
      "paired-pc",
      "https://pc-pair.tail.ts.net:8443",
      "pair-secret-token-99",
    );

    const pairedRes = await orchestrator.startTranslationJob({
      tabId: 1,
      frameId: 0,
      generation: session.generation,
      scope: "page",
      imageId: "img-pair-1",
      localPixels: {
        bytes: new Uint8Array([1, 2, 3, 4]),
        mimeType: "image/png",
        width: 800,
        height: 1200,
      },
    });
    expect(pairedRes.status).toBe("completed");
    if (pairedRes.status === "completed") {
      expect(pairedRes.regions[0]?.translatedText).toBe("Paired connection works");
    }
    expect(seenAuthHeaders).toHaveLength(2);
    expect(seenAuthHeaders[0]?.auth).toBe("Bearer pair-secret-token-99");
    expect(seenAuthHeaders[1]?.auth).toBe("Bearer pair-secret-token-99");
  });

  it("supports reopening from cache without network calls and independent clearData controls", async () => {
    const fetchMock = vi.fn<typeof fetch>(async (url) => {
      if (String(url).includes("/api/v1/ocr")) {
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
                textBox: { x: 0.1, y: 0.1, width: 0.4, height: 0.2 },
                innerBox: { x: 0.1, y: 0.1, width: 0.4, height: 0.2 },
                kind: "speech",
                vertical: true,
                sourceText: "キャッシュ",
                confidence: 0.99,
                fillHex: "#FFFFFF",
              },
            ],
            patches: [],
            timingMs: 10,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({
          model: "qwen2.5:7b",
          choices: [
            {
              message: {
                role: "assistant",
                content: JSON.stringify({
                  lines: [{ id: "img-cache-1::b1", text: "Cached line" }],
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    await registry.setWorkerConfig({
      baseUrl: "http://127.0.0.1:8000",
      route: "loopback",
      pipelineVersion: "2.0.0",
      options: { sourceLang: "ja", readingDirection: "rtl", cleaning: "solid" },
      consentGranted: true,
    });
    await registry.setProviderConfig({
      id: "ollama",
      revision: 1,
      baseUrl: "http://127.0.0.1:11434/v1",
      model: "qwen2.5:7b",
      route: "loopback",
      mode: "text",
      jsonMode: "auto",
      timeoutMs: 10_000,
      maxConcurrency: 1,
    });
    await registry.setProviderConsent("ollama", { allowVision: false, revoked: false });

    const orchestrator = new BackgroundOrchestrator({
      browserApi,
      registry,
      cacheStore,
      fetchImpl: fetchMock,
    });
    await orchestrator.init();
    const session = await orchestrator.activateTab(1, {
      origin: "https://manga.example",
      activatedBy: "action",
    });

    const first = await orchestrator.startTranslationJob({
      tabId: 1,
      frameId: 0,
      generation: session.generation,
      scope: "page",
      imageId: "img-cache-1",
      localPixels: {
        bytes: new Uint8Array([9, 8, 7, 6]),
        mimeType: "image/png",
        width: 800,
        height: 1200,
      },
    });
    expect(first.status).toBe("completed");
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // Reopen / rerun -> hits both OCR and translation caches (0 extra fetch calls)
    const second = await orchestrator.startTranslationJob({
      tabId: 1,
      frameId: 0,
      generation: session.generation,
      scope: "page",
      imageId: "img-cache-1",
      localPixels: {
        bytes: new Uint8Array([9, 8, 7, 6]),
        mimeType: "image/png",
        width: 800,
        height: 1200,
      },
    });
    expect(second.status).toBe("completed");
    if (second.status === "completed") {
      expect(second.ocrFromCache).toBe(true);
      expect(second.translationFromCache).toBe(true);
    }
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // Independent clear controls
    await orchestrator.clearData("history");
    expect(await orchestrator.getPersistedJobs()).toHaveLength(0);
    expect((await cacheStore.stats()).ocrCount).toBe(1);

    await orchestrator.clearData("cache");
    expect((await cacheStore.stats()).ocrCount).toBe(0);
    expect((await cacheStore.stats()).translationCount).toBe(0);
  });

  it("prefers active consented provider when two provider configs share the same origin", async () => {
    const fetchMock = vi.fn<typeof fetch>(async (url) => {
      if (String(url).includes("/api/v1/ocr")) {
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
                textBox: { x: 0.1, y: 0.1, width: 0.4, height: 0.2 },
                innerBox: { x: 0.1, y: 0.1, width: 0.4, height: 0.2 },
                kind: "speech",
                vertical: true,
                sourceText: "重複オリジン",
                confidence: 0.9,
                fillHex: "#FFFFFF",
              },
            ],
            patches: [],
            timingMs: 5,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({
          model: "qwen2.5:7b",
          choices: [
            {
              message: {
                role: "assistant",
                content: JSON.stringify({
                  lines: [{ id: "img-shared-origin::b1", text: "Resolved active provider" }],
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    await registry.setWorkerConfig({
      baseUrl: "http://127.0.0.1:8000",
      route: "loopback",
      pipelineVersion: "2.0.0",
      options: { sourceLang: "ja", readingDirection: "rtl", cleaning: "solid" },
      consentGranted: true,
    });
    // Both ollama (primary, consented) and custom (unconsented) share http://127.0.0.1:11434
    await registry.setProviderConfig({
      id: "ollama",
      revision: 1,
      baseUrl: "http://127.0.0.1:11434/v1",
      model: "qwen2.5:7b",
      route: "loopback",
      mode: "text",
      jsonMode: "auto",
      timeoutMs: 10_000,
      maxConcurrency: 1,
    });
    await registry.setProviderConfig({
      id: "custom",
      revision: 1,
      baseUrl: "http://127.0.0.1:11434/v1",
      model: "other-model",
      route: "loopback",
      mode: "text",
      jsonMode: "auto",
      timeoutMs: 10_000,
      maxConcurrency: 1,
    });
    await registry.setProviderConsent("ollama", { allowVision: false, revoked: false });
    await registry.updateTranslationSettings({ primaryProviderId: "ollama" });

    const orchestrator = new BackgroundOrchestrator({
      browserApi,
      registry,
      cacheStore,
      fetchImpl: fetchMock,
    });
    await orchestrator.init();
    const session = await orchestrator.activateTab(1, {
      origin: "https://manga.example",
      activatedBy: "action",
    });

    const result = await orchestrator.startTranslationJob({
      tabId: 1,
      frameId: 0,
      generation: session.generation,
      scope: "page",
      imageId: "img-shared-origin",
      localPixels: {
        bytes: new Uint8Array([1, 2, 3, 4]),
        mimeType: "image/png",
        width: 800,
        height: 1200,
      },
    });
    expect(result.status).toBe("completed");
    if (result.status === "completed") {
      expect(result.regions[0]?.translatedText).toBe("Resolved active provider");
    }
  });

  it("handles paired PC connectivity loss cleanly, recovers on retry, and clears tokens + blocks fetches after pairing revocation", async () => {
    browserApi.grantedOrigins.add("https://pc-pair.tail.ts.net/*");
    let dropConnection = true;
    const pairedFetch = vi.fn<typeof fetch>(async (url, init) => {
      if (dropConnection) {
        throw new TypeError("Failed to fetch: tailnet peer unreachable");
      }
      const headers = new Headers(init?.headers);
      if (headers.get("authorization") !== "Bearer pair-secret-token-42") {
        return new Response(
          JSON.stringify({ version: 1, code: "unauthorized", retryable: false }),
          { status: 401, headers: { "content-type": "application/json" } },
        );
      }
      if (String(url).includes("/api/v1/ocr")) {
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
                textBox: { x: 0.2, y: 0.2, width: 0.3, height: 0.2 },
                innerBox: { x: 0.2, y: 0.2, width: 0.3, height: 0.2 },
                kind: "speech",
                vertical: true,
                sourceText: "再接続テスト",
                confidence: 0.96,
                fillHex: "#FFFFFF",
              },
            ],
            patches: [],
            timingMs: 12,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({
          id: "chat-pair-rec",
          model: "qwen2.5:14b",
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                content: JSON.stringify({
                  lines: [{ id: "img-pair-rec::b1", text: "Reconnected paired reply" }],
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    await registry.setNetworkMode("paired");
    await registry.setWorkerConfig({
      baseUrl: "https://pc-pair.tail.ts.net:8443",
      route: "paired",
      pipelineVersion: "2.0.0",
      options: { sourceLang: "ja", readingDirection: "rtl", cleaning: "solid" },
      consentGranted: true,
    });
    await registry.setProviderConfig({
      id: "paired-pc",
      revision: 1,
      baseUrl: "https://pc-pair.tail.ts.net:8443/llm/v1",
      model: "qwen2.5:14b",
      route: "paired",
      mode: "text",
      jsonMode: "auto",
      timeoutMs: 10_000,
      maxConcurrency: 1,
    });
    await registry.setProviderConsent("paired-pc", { allowVision: false, revoked: false });
    await registry.updateTranslationSettings({ primaryProviderId: "paired-pc" });

    const orchestrator = new BackgroundOrchestrator({
      browserApi,
      registry,
      cacheStore,
      fetchImpl: pairedFetch,
    });
    await orchestrator.init();
    await registry.approvePairingOrigin("https://pc-pair.tail.ts.net:8443", "Home PC");
    await registry.setWorkerToken("https://pc-pair.tail.ts.net:8443", "pair-secret-token-42");
    await registry.setProviderCredential(
      "paired-pc",
      "https://pc-pair.tail.ts.net:8443",
      "pair-secret-token-42",
    );
    const session = await orchestrator.activateTab(1, {
      origin: "https://manga.example",
      activatedBy: "action",
    });

    // 1. Connectivity drops during paired OCR -> fails cleanly, zero cached entries, zero stuck jobs
    const droppedRes = await orchestrator.startTranslationJob({
      tabId: 1,
      frameId: 0,
      generation: session.generation,
      scope: "page",
      imageId: "img-pair-rec",
      localPixels: {
        bytes: new Uint8Array([1, 2, 3, 4]),
        mimeType: "image/png",
        width: 800,
        height: 1200,
      },
    });
    expect(droppedRes.status).toBe("failed");
    expect((await cacheStore.stats()).ocrCount).toBe(0);
    expect((await cacheStore.stats()).translationCount).toBe(0);
    expect(await orchestrator.cancelTabJobs(1, 0)).toBe(0);

    // 2. Connectivity restored -> retry succeeds cleanly
    dropConnection = false;
    const recoveredRes = await orchestrator.startTranslationJob({
      tabId: 1,
      frameId: 0,
      generation: session.generation,
      scope: "page",
      imageId: "img-pair-rec",
      localPixels: {
        bytes: new Uint8Array([1, 2, 3, 4]),
        mimeType: "image/png",
        width: 800,
        height: 1200,
      },
    });
    expect(recoveredRes.status).toBe("completed");
    if (recoveredRes.status === "completed") {
      expect(recoveredRes.regions[0]?.translatedText).toBe("Reconnected paired reply");
    }

    // 3. Revoking pairing via ui:updateSettings clears paired origin + worker token + paired provider cred
    const callsBeforeRevoke = pairedFetch.mock.calls.length;
    const revokeResp = await orchestrator.handleRuntimeMessage(
      {
        type: "ui:updateSettings",
        pairing: {
          origin: "https://pc-pair.tail.ts.net:8443",
          deviceLabel: "Home PC",
          approve: false,
        },
      },
      {
        id: browserApi.runtimeId,
        url: `${browserApi.extensionOrigin}/options.html`,
      },
    );
    expect(revokeResp.ok).toBe(true);
    expect(registry.isPairingApproved("https://pc-pair.tail.ts.net:8443")).toBe(false);
    expect(registry.hasWorkerToken("https://pc-pair.tail.ts.net:8443")).toBe(false);
    expect(registry.getSanitizedSnapshot().worker.consentGranted).toBe(false);
    expect(
      registry.resolveProviderCredential("paired-pc", "https://pc-pair.tail.ts.net:8443"),
    ).toBeNull();

    const postRevokeRes = await orchestrator.startTranslationJob({
      tabId: 1,
      frameId: 0,
      generation: session.generation,
      scope: "page",
      imageId: "img-pair-rec-2",
      localPixels: {
        bytes: new Uint8Array([5, 6, 7, 8]),
        mimeType: "image/png",
        width: 800,
        height: 1200,
      },
    });
    expect(postRevokeRes.status).toBe("blocked");
    expect(pairedFetch.mock.calls.length).toBe(callsBeforeRevoke);
  });

  it("sniffs true magic bytes for mislabeled CDN images (e.g. WebP served as image/jpeg) so OCR worker never gets HTTP 415", async () => {
    const webpBytes = new Uint8Array([
      0x52, 0x49, 0x46, 0x46, 0x18, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38,
      0x20,
    ]);
    let seenOcrContentType: string | null = null;
    let ocrCalls = 0;

    const mockFetch = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      if (url === "https://img01.manhwa.example/ch1/02.jpg") {
        // Mislabeled: .jpg URL with Content-Type: image/jpeg, but actual bytes are WebP!
        return new Response(webpBytes, {
          status: 200,
          headers: { "content-type": "image/jpeg" },
        });
      }
      if (url === "https://img01.manhwa.example/ch1/03.jpg") {
        // Hotlink HTML error page disguised as image/jpeg
        return new Response("<!doctype html><html>blocked</html>", {
          status: 200,
          headers: { "content-type": "image/jpeg" },
        });
      }
      if (url.includes("/api/v1/ocr")) {
        ocrCalls += 1;
        seenOcrContentType = new Headers(init?.headers).get("content-type");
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
            timingMs: 12,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({
          id: "chat-mislabeled",
          model: "qwen2.5:7b",
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                content: JSON.stringify({
                  lines: [{ id: "img-webp-as-jpg::b1", text: "Hello" }],
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    browserApi.grantedOrigins.add("https://img01.manhwa.example/*");
    await registry.grantCdnAccess("https://img01.manhwa.example", false);
    await registry.setWorkerConfig({
      baseUrl: "http://127.0.0.1:8000",
      route: "loopback",
      pipelineVersion: "2.2.0",
      options: { sourceLang: "auto", readingDirection: "vertical-strip", cleaning: "solid" },
      consentGranted: true,
    });
    await registry.setProviderConfig({
      id: "ollama",
      revision: 1,
      baseUrl: "http://127.0.0.1:11434/v1",
      model: "qwen2.5:7b",
      route: "loopback",
      mode: "text",
      jsonMode: "auto",
      timeoutMs: 10_000,
      maxConcurrency: 1,
    });
    await registry.setProviderConsent("ollama", { allowVision: false, revoked: false });
    await registry.updateTranslationSettings({ primaryProviderId: "ollama" });

    const orchestrator = new BackgroundOrchestrator({
      browserApi,
      registry,
      cacheStore,
      fetchImpl: mockFetch,
    });
    await orchestrator.init();
    const session = await orchestrator.activateTab(1, {
      origin: "https://manhwa.example",
      activatedBy: "action",
    });

    orchestrator.registerImages(1, 0, session.generation, [
      {
        id: "img-webp-as-jpg",
        url: "https://img01.manhwa.example/ch1/02.jpg",
        origin: "https://img01.manhwa.example",
        sameOrigin: false,
        width: 800,
        height: 1200,
        naturalWidth: 800,
        naturalHeight: 1200,
        rect: { x: 0, y: 0, width: 800, height: 1200 },
        sourceKind: "img",
      },
      {
        id: "img-html-as-jpg",
        url: "https://img01.manhwa.example/ch1/03.jpg",
        origin: "https://img01.manhwa.example",
        sameOrigin: false,
        width: 800,
        height: 1200,
        naturalWidth: 800,
        naturalHeight: 1200,
        rect: { x: 0, y: 1200, width: 800, height: 1200 },
        sourceKind: "img",
      },
    ]);

    const okRes = await orchestrator.startTranslationJob({
      tabId: 1,
      frameId: 0,
      generation: session.generation,
      scope: "page",
      imageId: "img-webp-as-jpg",
    });
    expect(okRes.status).toBe("completed");
    expect(seenOcrContentType).toBe("image/webp");
    expect(ocrCalls).toBe(1);

    // HTML disguised as image/jpeg must be rejected before hitting OCR worker
    const htmlRes = await orchestrator.startTranslationJob({
      tabId: 1,
      frameId: 0,
      generation: session.generation,
      scope: "page",
      imageId: "img-html-as-jpg",
    });
    expect(htmlRes.status).toBe("blocked");
    expect(ocrCalls).toBe(1);

    // A region on a previously translated CDN panel must submit only the selected pixels.
    const crop = vi.spyOn(capture, "cropCapturedImageBytes").mockResolvedValue({
      bytes: new Uint8Array([1, 2, 3]),
      width: 400,
      height: 600,
      mimeType: "image/png",
    });
    const bounds = { x: 0.25, y: 0.25, width: 0.5, height: 0.5 };
    try {
      await orchestrator.startTranslationJob({
        tabId: 1,
        frameId: 0,
        generation: session.generation,
        scope: "region",
        imageId: "img-webp-as-jpg",
        cropBoundsInSource: bounds,
      });
      expect(crop).toHaveBeenCalledWith(expect.any(Uint8Array), bounds, { width: 1, height: 1 });
      expect(seenOcrContentType).toBe("image/png");
    } finally {
      crop.mockRestore();
    }
  });

  it("batches compatible concurrent panels with identical local bubble IDs into one AI request and splits replies accurately", async () => {
    let ocrCalls = 0;
    let llmCalls = 0;
    const seenLlmBodies: Array<{ lines?: Array<{ id: string; text: string }> }> = [];

    const mockFetch = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      if (url.includes("/api/v1/ocr")) {
        ocrCalls += 1;
        const callIndex = ocrCalls;
        // Both panels intentionally return identical worker bubble id "b1"
        return new Response(
          JSON.stringify({
            version: 1,
            width: 800,
            height: 1200,
            pipelineVersion: "2.2.0",
            detectedLanguage: "ja",
            bubbles: [
              {
                id: "b1",
                textBox: { x: 0.2, y: 0.2, width: 0.3, height: 0.2 },
                innerBox: { x: 0.2, y: 0.2, width: 0.3, height: 0.2 },
                kind: "speech",
                vertical: true,
                sourceText: callIndex === 1 ? "おはよう" : "おやすみ",
                confidence: 0.96,
                fillHex: "#FFFFFF",
              },
            ],
            patches: [],
            timingMs: 8,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }

      llmCalls += 1;
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        messages?: Array<{ role: string; content: string }>;
      };
      const userMsg = body.messages?.find((m) => m.role === "user")?.content ?? "";
      const payloadMatch = /\{[\s\S]*"lines"[\s\S]*\}/.exec(userMsg);
      const parsedPayload = payloadMatch
        ? (JSON.parse(payloadMatch[0]) as { lines?: Array<{ id: string; text: string }> })
        : {};
      seenLlmBodies.push(parsedPayload);

      const translatedLines = (parsedPayload.lines ?? []).map((line) => ({
        id: line.id,
        text: line.text === "おはよう" ? "Good morning" : "Good night",
      }));

      return new Response(
        JSON.stringify({
          id: `chat-batch-${llmCalls}`,
          model: "qwen2.5:7b",
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                content: JSON.stringify({ lines: translatedLines }),
              },
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    await registry.setWorkerConfig({
      baseUrl: "http://127.0.0.1:8000",
      route: "loopback",
      pipelineVersion: "2.2.0",
      options: { sourceLang: "ja", readingDirection: "vertical-strip", cleaning: "solid" },
      consentGranted: true,
    });
    await registry.setProviderConfig({
      id: "ollama",
      revision: 1,
      baseUrl: "http://127.0.0.1:11434/v1",
      model: "qwen2.5:7b",
      route: "loopback",
      mode: "text",
      jsonMode: "auto",
      timeoutMs: 10_000,
      maxConcurrency: 2,
    });
    await registry.setProviderConsent("ollama", { allowVision: false, revoked: false });
    await registry.updateTranslationSettings({ primaryProviderId: "ollama" });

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

    const [res1, res2] = await Promise.all([
      orchestrator.startTranslationJob({
        tabId: 1,
        frameId: 0,
        generation: session.generation,
        scope: "chapter",
        imageId: "panel-1",
        localPixels: {
          bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 1, 1, 1]),
          mimeType: "image/png",
          width: 800,
          height: 1200,
        },
      }),
      orchestrator.startTranslationJob({
        tabId: 1,
        frameId: 0,
        generation: session.generation,
        scope: "chapter",
        imageId: "panel-2",
        localPixels: {
          bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 2, 2, 2, 2]),
          mimeType: "image/png",
          width: 800,
          height: 1200,
        },
      }),
    ]);

    expect(ocrCalls).toBe(2);
    expect(llmCalls).toBe(1);
    expect(seenLlmBodies[0]?.lines).toHaveLength(2);
    expect(res1.status).toBe("completed");
    expect(res2.status).toBe("completed");
    if (res1.status === "completed" && res2.status === "completed") {
      expect(res1.regions[0]?.id).toBe("panel-1::b1");
      expect(res1.regions[0]?.translatedText).toBe("Good morning");
      expect(res2.regions[0]?.id).toBe("panel-2::b1");
      expect(res2.regions[0]?.translatedText).toBe("Good night");
    }
  });

  it("handles 503 recovery, 429 Retry-After shared cooldown pausing subsequent batches, and 401 permanent auth failure without retrying", async () => {
    let scenario: "503-then-ok" | "429-long" | "401-auth" = "503-then-ok";
    let llmCalls = 0;
    let fakeNow = 1_700_000_000_000;

    const mockFetch = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      if (url.includes("/api/v1/ocr")) {
        return new Response(
          JSON.stringify({
            version: 1,
            width: 800,
            height: 1200,
            pipelineVersion: "2.2.0",
            detectedLanguage: "ja",
            bubbles: [
              {
                id: "b1",
                textBox: { x: 0.2, y: 0.2, width: 0.3, height: 0.2 },
                innerBox: { x: 0.2, y: 0.2, width: 0.3, height: 0.2 },
                kind: "speech",
                vertical: true,
                sourceText: "テスト",
                confidence: 0.95,
                fillHex: "#FFFFFF",
              },
            ],
            patches: [],
            timingMs: 5,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }

      llmCalls += 1;
      if (scenario === "503-then-ok") {
        if (llmCalls === 1) {
          return new Response(JSON.stringify({ error: { message: "overloaded" } }), {
            status: 503,
            headers: { "content-type": "application/json", "retry-after": "0" },
          });
        }
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          messages?: Array<{ role: string; content: string }>;
        };
        const userMsg = body.messages?.find((m) => m.role === "user")?.content ?? "";
        const match = /"id":"([^"]+)"/.exec(userMsg);
        return new Response(
          JSON.stringify({
            id: "chat-503-ok",
            model: "qwen2.5:7b",
            choices: [
              {
                index: 0,
                message: {
                  role: "assistant",
                  content: JSON.stringify({
                    lines: [{ id: match?.[1] ?? "p1::b1", text: "Recovered after 503" }],
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }

      if (scenario === "429-long") {
        return new Response(JSON.stringify({ error: { message: "rate limited" } }), {
          status: 429,
          headers: { "content-type": "application/json", "retry-after": "120" },
        });
      }

      return new Response(JSON.stringify({ error: { message: "invalid api key" } }), {
        status: 401,
        headers: { "content-type": "application/json" },
      });
    });

    await registry.setWorkerConfig({
      baseUrl: "http://127.0.0.1:8000",
      route: "loopback",
      pipelineVersion: "2.2.0",
      options: { sourceLang: "ja", readingDirection: "rtl", cleaning: "solid" },
      consentGranted: true,
    });
    await registry.setProviderConfig({
      id: "ollama",
      revision: 1,
      baseUrl: "http://127.0.0.1:11434/v1",
      model: "qwen2.5:7b",
      route: "loopback",
      mode: "text",
      jsonMode: "auto",
      timeoutMs: 10_000,
      maxConcurrency: 1,
    });
    await registry.setProviderConsent("ollama", { allowVision: false, revoked: false });
    await registry.updateTranslationSettings({ primaryProviderId: "ollama" });

    const orchestrator = new BackgroundOrchestrator({
      browserApi,
      registry,
      cacheStore,
      fetchImpl: mockFetch,
      now: () => fakeNow,
    });
    await orchestrator.init();
    const session = await orchestrator.activateTab(1, {
      origin: "https://manga.example",
      activatedBy: "action",
    });

    // 1. Transient 503 recovers cleanly
    const res503 = await orchestrator.startTranslationJob({
      tabId: 1,
      frameId: 0,
      generation: session.generation,
      scope: "page",
      imageId: "p-503",
      localPixels: {
        bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 10, 10, 10, 10]),
        mimeType: "image/png",
        width: 800,
        height: 1200,
      },
    });
    expect(res503.status).toBe("completed");
    if (res503.status === "completed") {
      expect(res503.regions[0]?.translatedText).toBe("Recovered after 503");
    }
    expect(llmCalls).toBe(2);

    // 2. Long 429 Retry-After: 120 records shared provider cooldown and pauses subsequent batch with 0 extra calls!
    scenario = "429-long";
    llmCalls = 0;
    const res429a = await orchestrator.startTranslationJob({
      tabId: 1,
      frameId: 0,
      generation: session.generation,
      scope: "page",
      imageId: "p-429-a",
      localPixels: {
        bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 11, 11, 11, 11]),
        mimeType: "image/png",
        width: 800,
        height: 1200,
      },
    });
    expect(res429a.status).toBe("failed");
    if (res429a.status === "failed") {
      expect(res429a.error?.code).toBe("rate_limit");
    }
    expect(llmCalls).toBe(1);

    // Immediate next batch during 120s cooldown makes ZERO outbound calls!
    const res429b = await orchestrator.startTranslationJob({
      tabId: 1,
      frameId: 0,
      generation: session.generation,
      scope: "page",
      imageId: "p-429-b",
      localPixels: {
        bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 12, 12, 12, 12]),
        mimeType: "image/png",
        width: 800,
        height: 1200,
      },
    });
    expect(res429b.status).toBe("failed");
    if (res429b.status === "failed") {
      expect(res429b.error?.code).toBe("rate_limit");
    }
    expect(llmCalls).toBe(1);

    // 3. Advance past cooldown, simulate permanent 401 -> zero retries & distinct "auth" code
    fakeNow += 130_000;
    scenario = "401-auth";
    llmCalls = 0;
    const res401 = await orchestrator.startTranslationJob({
      tabId: 1,
      frameId: 0,
      generation: session.generation,
      scope: "page",
      imageId: "p-401",
      localPixels: {
        bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 13, 13, 13, 13]),
        mimeType: "image/png",
        width: 800,
        height: 1200,
      },
    });
    expect(res401.status).toBe("failed");
    if (res401.status === "failed") {
      expect(res401.error?.code).toBe("auth");
    }
    expect(llmCalls).toBe(1);
  });

  it("batches multiple chapter panels into a single LLM call even when their preceding context windows differ", async () => {
    const { CrossPanelTranslationBatcher } = await import("../src/batcher.js");
    const batcher = new CrossPanelTranslationBatcher();
    let llmCalls = 0;
    const seenLineCounts: number[] = [];

    const mockFetch = vi.fn<typeof fetch>(async (_input, init) => {
      llmCalls += 1;
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        messages?: Array<{ role: string; content: string }>;
      };
      const userMsg = body.messages?.find((m) => m.role === "user")?.content ?? "";
      const payloadMatch = /\{[\s\S]*"lines"[\s\S]*\}/.exec(userMsg);
      const parsed = JSON.parse(payloadMatch?.[0] ?? "{}") as {
        lines?: Array<{ id: string; text: string }>;
      };
      const lines = parsed.lines ?? [];
      seenLineCounts.push(lines.length);
      return new Response(
        JSON.stringify({
          id: `batch-${llmCalls}`,
          model: "qwen2.5:7b",
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                content: JSON.stringify({
                  lines: lines.map((l) => ({ id: l.id, text: `EN:${l.text}` })),
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    const provider = {
      id: "ollama",
      revision: 1,
      baseUrl: "http://127.0.0.1:11434/v1",
      model: "qwen2.5:7b",
      route: "loopback" as const,
      mode: "text" as const,
      jsonMode: "auto" as const,
      timeoutMs: 10_000,
      maxConcurrency: 2,
    };
    const translation = {
      primaryProviderId: "ollama",
      network: "local-only" as const,
      quality: "balanced" as const,
      prompt: "Translate naturally.",
      promptVersion: "v1",
    };
    const ctx = {
      network: "local-only" as const,
      consents: new Map([
        [
          "ollama",
          {
            providerId: "ollama",
            origin: "http://127.0.0.1:11434",
            route: "loopback" as const,
            allowVision: false,
            revoked: false,
            grantedAt: 1,
          },
        ],
      ]),
      resolveCredential: () => null,
      fetchImpl: mockFetch,
    };

    const [r1, r2, r3] = await Promise.all([
      batcher.dispatch(
        {
          pageId: "p1",
          sourceLang: "ko",
          targetLang: "en",
          readingDirection: "vertical-strip",
          lines: [{ id: "p1::b1", text: "하나" }],
          glossary: { seriesId: "s1", terms: [] },
          context: [{ pageIndex: 0, source: "이전", translated: "Before" }],
        },
        translation,
        { ollama: provider },
        ctx,
        { sessionKey: "tab1:0:1", coalesceMs: 40 },
      ),
      batcher.dispatch(
        {
          pageId: "p2",
          sourceLang: "ko",
          targetLang: "en",
          readingDirection: "vertical-strip",
          lines: [{ id: "p2::b1", text: "둘" }],
          glossary: { seriesId: "s1", terms: [] },
          context: [
            { pageIndex: 0, source: "이전", translated: "Before" },
            { pageIndex: 1, source: "하나", translated: "One" },
          ],
        },
        translation,
        { ollama: provider },
        ctx,
        { sessionKey: "tab1:0:1", coalesceMs: 40 },
      ),
      batcher.dispatch(
        {
          pageId: "p3",
          sourceLang: "ko",
          targetLang: "en",
          readingDirection: "vertical-strip",
          lines: [{ id: "p3::b1", text: "셋" }],
          glossary: { seriesId: "s1", terms: [] },
          context: [{ pageIndex: 2, source: "둘", translated: "Two" }],
        },
        translation,
        { ollama: provider },
        ctx,
        { sessionKey: "tab1:0:1", coalesceMs: 40 },
      ),
    ]);

    expect(llmCalls).toBe(1);
    expect(seenLineCounts).toEqual([3]);
    expect(r1.responses[0]?.lines[0]?.text).toBe("EN:하나");
    expect(r2.responses[0]?.lines[0]?.text).toBe("EN:둘");
    expect(r3.responses[0]?.lines[0]?.text).toBe("EN:셋");
  });

  it("caps concurrent OCR worker requests to <=2 when 6 chapter panels run simultaneously (zero HTTP 429 queue_full)", async () => {
    let currentOcrInFlight = 0;
    let peakOcrInFlight = 0;
    let totalOcrCalls = 0;
    let total429s = 0;

    const mockFetch = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      if (url.includes("/api/v1/ocr")) {
        totalOcrCalls += 1;
        currentOcrInFlight += 1;
        peakOcrInFlight = Math.max(peakOcrInFlight, currentOcrInFlight);
        // Simulate real worker's max_concurrent=1 + max_queue=2 (3 total limit)
        if (currentOcrInFlight > 3) {
          currentOcrInFlight -= 1;
          total429s += 1;
          return new Response(
            JSON.stringify({
              version: 1,
              code: "queue_full",
              message: "Worker queue is full.",
              retryable: true,
            }),
            { status: 429, headers: { "content-type": "application/json" } },
          );
        }
        await new Promise((r) => setTimeout(r, 25));
        currentOcrInFlight -= 1;
        return new Response(
          JSON.stringify({
            version: 1,
            width: 800,
            height: 1200,
            pipelineVersion: "2.3.0",
            detectedLanguage: "ko",
            bubbles: [
              {
                id: "b1",
                textBox: { x: 0.2, y: 0.2, width: 0.3, height: 0.2 },
                innerBox: { x: 0.2, y: 0.2, width: 0.3, height: 0.2 },
                kind: "speech",
                vertical: false,
                sourceText: `대사 ${totalOcrCalls}`,
                confidence: 0.96,
                fillHex: "#FFFFFF",
              },
            ],
            patches: [],
            timingMs: 25,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }

      const body = JSON.parse(String(init?.body ?? "{}")) as {
        messages?: Array<{ role: string; content: string }>;
      };
      const userMsg = body.messages?.find((m) => m.role === "user")?.content ?? "";
      const payloadMatch = /\{[\s\S]*"lines"[\s\S]*\}/.exec(userMsg);
      const parsed = JSON.parse(payloadMatch?.[0] ?? "{}") as {
        lines?: Array<{ id: string; text: string }>;
      };
      return new Response(
        JSON.stringify({
          id: "chat-cap-ocr",
          model: "qwen2.5:7b",
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                content: JSON.stringify({
                  lines: (parsed.lines ?? []).map((l) => ({ id: l.id, text: `EN:${l.text}` })),
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    await registry.setWorkerConfig({
      baseUrl: "http://127.0.0.1:8000",
      route: "loopback",
      pipelineVersion: "2.3.0",
      options: { sourceLang: "ko", readingDirection: "vertical-strip", cleaning: "solid" },
      consentGranted: true,
    });
    await registry.setProviderConfig({
      id: "ollama",
      revision: 1,
      baseUrl: "http://127.0.0.1:11434/v1",
      model: "qwen2.5:7b",
      route: "loopback",
      mode: "text",
      jsonMode: "auto",
      timeoutMs: 10_000,
      maxConcurrency: 2,
    });
    await registry.setProviderConsent("ollama", { allowVision: false, revoked: false });
    await registry.updateTranslationSettings({ primaryProviderId: "ollama" });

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

    const panelIds = ["p-1", "p-2", "p-3", "p-4", "p-5", "p-6"];
    orchestrator.registerImages(
      1,
      0,
      session.generation,
      panelIds.map((id, i) => ({
        id,
        url: `https://manga.example/ch/${id}.png`,
        origin: "https://manga.example",
        sameOrigin: true,
        width: 800,
        height: 1200,
        naturalWidth: 800,
        naturalHeight: 1200,
        rect: { x: 0, y: i * 1200, width: 800, height: 1200 },
        sourceKind: "img" as const,
      })),
    );

    const results = await Promise.all(
      panelIds.map((id, idx) =>
        orchestrator.startTranslationJob({
          tabId: 1,
          frameId: 0,
          generation: session.generation,
          scope: "chapter",
          imageId: id,
          priority: idx === 0 ? "visible" : "background",
          localPixels: {
            bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47, idx + 1, idx + 2, idx + 3, idx + 4]),
            mimeType: "image/png",
            width: 800,
            height: 1200,
          },
        }),
      ),
    );

    expect(peakOcrInFlight).toBeLessThanOrEqual(2);
    expect(total429s).toBe(0);
    expect(results.every((r) => r.status === "completed")).toBe(true);
  });

  it("preserves active session on hash-only URL updates so chapter translation does not hit stale_generation", async () => {
    const orchestrator = new BackgroundOrchestrator({
      browserApi,
      registry,
      cacheStore,
    });
    await orchestrator.init();
    const session = await orchestrator.activateTab(1, {
      origin: "https://manga.example",
      activatedBy: "action",
      injectScript: false,
    });

    // Establish current document URL for tab 1
    await orchestrator.onTabUpdated(1, { status: "complete" }, "https://manga.example/ch/13");
    // Same-document hash update while scrolling must NOT invalidate session or bump generation
    await orchestrator.onTabUpdated(
      1,
      { url: "https://manga.example/ch/13#panel-25" },
      "https://manga.example/ch/13#panel-25",
    );

    const regRes = await orchestrator.handleRuntimeMessage(
      {
        type: "content:registerImages",
        generation: session.generation,
        origin: "https://manga.example",
        images: [],
      },
      {
        id: browserApi.runtimeId,
        url: "https://manga.example/ch/13#panel-25",
        tab: { id: 1, url: "https://manga.example/ch/13#panel-25", windowId: 1 },
        frameId: 0,
      },
    );
    expect(regRes.ok).toBe(true);
  });

  it("lets a visible priority OCR panel run immediately in the fast-lane while 2 background OCR jobs are active", async () => {
    const releaseBg: Array<() => void> = [];
    let visibleStartedWhileBgActive = false;
    let activeBgCount = 0;

    const mockFetch = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      if (url.includes("/api/v1/ocr")) {
        const bodySize =
          init?.body instanceof Uint8Array
            ? init.body.byteLength
            : init?.body instanceof ArrayBuffer
              ? init.body.byteLength
              : 0;
        const isVisibleProbe = bodySize === 6;
        if (isVisibleProbe) {
          visibleStartedWhileBgActive = activeBgCount === 2;
        } else {
          activeBgCount += 1;
          await new Promise<void>((resolve) => {
            releaseBg.push(() => {
              activeBgCount -= 1;
              resolve();
            });
          });
        }
        return new Response(
          JSON.stringify({
            version: 1,
            width: 800,
            height: 1200,
            pipelineVersion: "2.5.0",
            detectedLanguage: "ko",
            bubbles: [
              {
                id: "b1",
                textBox: { x: 0.1, y: 0.1, width: 0.3, height: 0.1 },
                groupId: "g1",
                kind: "speech",
                vertical: false,
                sourceText: "안녕",
                confidence: 0.95,
              },
            ],
            patches: [],
            timingMs: 5,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }

      const body = JSON.parse(String(init?.body ?? "{}")) as {
        messages?: Array<{ role: string; content: string }>;
      };
      const userMsg = body.messages?.find((m) => m.role === "user")?.content ?? "";
      const parsed = JSON.parse(userMsg) as { lines?: Array<{ id: string }> };
      const lines = (parsed.lines ?? []).map((l) => ({ id: l.id, text: "Hello" }));
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: JSON.stringify({ lines }) } }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    await registry.setWorkerConfig({
      baseUrl: "http://127.0.0.1:8000",
      route: "loopback",
      pipelineVersion: "2.5.0",
      options: { sourceLang: "ko", readingDirection: "vertical-strip", cleaning: "solid" },
      consentGranted: true,
    });
    await registry.setProviderConfig({
      id: "ollama",
      revision: 1,
      baseUrl: "http://127.0.0.1:11434/v1",
      model: "qwen2.5:7b",
      route: "loopback",
      mode: "text",
      jsonMode: "auto",
      timeoutMs: 10_000,
      maxConcurrency: 4,
    });
    await registry.setProviderConsent("ollama", { allowVision: false, revoked: false });
    await registry.updateTranslationSettings({ primaryProviderId: "ollama" });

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
      injectScript: false,
    });

    const bg1 = orchestrator.startTranslationJob({
      tabId: 1,
      frameId: 0,
      generation: session.generation,
      scope: "chapter",
      imageId: "bg-1",
      priority: "background",
      localPixels: {
        bytes: new Uint8Array([1, 2, 3, 4]),
        mimeType: "image/png",
        width: 800,
        height: 1200,
      },
    });
    const bg2 = orchestrator.startTranslationJob({
      tabId: 1,
      frameId: 0,
      generation: session.generation,
      scope: "chapter",
      imageId: "bg-2",
      priority: "background",
      localPixels: {
        bytes: new Uint8Array([5, 6, 7, 8]),
        mimeType: "image/png",
        width: 800,
        height: 1200,
      },
    });

    // Wait for both background jobs to occupy the 2 background OCR slots
    for (let i = 0; i < 40 && releaseBg.length < 2; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(releaseBg.length).toBe(2);

    // Visible panel must enter fast-lane immediately WITHOUT waiting for bg1/bg2 to release
    const visPromise = orchestrator.startTranslationJob({
      tabId: 1,
      frameId: 0,
      generation: session.generation,
      scope: "chapter",
      imageId: "vis-1",
      priority: "visible",
      localPixels: {
        bytes: new Uint8Array([9, 10, 11, 12, 13, 14]),
        mimeType: "image/png",
        width: 800,
        height: 1200,
      },
    });
    const raced = await Promise.race([
      visPromise,
      new Promise<"timed_out">((resolve) => setTimeout(() => resolve("timed_out"), 400)),
    ]);

    for (const rel of releaseBg) rel();
    await Promise.all([bg1, bg2, visPromise]);

    expect(raced).not.toBe("timed_out");
    expect(visibleStartedWhileBgActive).toBe(true);
    if (raced !== "timed_out") {
      expect(raced.status).toBe("completed");
    }
  });
});
