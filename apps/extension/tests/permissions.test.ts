import { beforeEach, describe, expect, it, vi } from "vitest";
import { BackgroundOrchestrator } from "../src/jobs.js";
import {
  isTrustedExtensionPageSender,
  PermissionRegistry,
  validateContentSender,
  validateRegisteredImageUrl,
} from "../src/permissions.js";
import type { BrowserApiAdapter, SenderInfo } from "../src/protocol.js";

function createMockBrowserApi(overrides: Partial<BrowserApiAdapter> = {}): BrowserApiAdapter & {
  grantedOrigins: Set<string>;
  executedScripts: Array<{ tabId: number; files: string[] }>;
  storageMap: Map<string, unknown>;
} {
  const grantedOrigins = new Set<string>();
  const executedScripts: Array<{ tabId: number; files: string[] }> = [];
  const storageMap = new Map<string, unknown>();

  const base: BrowserApiAdapter & {
    grantedOrigins: Set<string>;
    executedScripts: Array<{ tabId: number; files: string[] }>;
    storageMap: Map<string, unknown>;
  } = {
    runtimeId: "manglify-test-ext-id",
    extensionOrigin: "chrome-extension://manglify-test-ext-id",
    grantedOrigins,
    executedScripts,
    storageMap,
    getURL(path: string) {
      return `chrome-extension://manglify-test-ext-id/${path.replace(/^\/+/, "")}`;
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
        for (const o of origins) {
          grantedOrigins.add(o);
        }
        return true;
      },
      async remove({ origins }) {
        for (const o of origins) {
          grantedOrigins.delete(o);
        }
        return true;
      },
    },
    tabs: {
      async get(tabId) {
        return { id: tabId, active: true, windowId: 1, url: "https://reader.example/ch/1" };
      },
      async query() {
        return [{ id: 10, active: true, windowId: 1, url: "https://reader.example/ch/1" }];
      },
      async captureVisibleTab() {
        return "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
      },
    },
    scripting: {
      async executeScript(details) {
        executedScripts.push({
          tabId: details.target.tabId,
          files: [...(details.files ?? [])],
        });
      },
    },
    ...overrides,
  };

  return base;
}

describe("Extension permissions, sender validation, and trust boundaries", () => {
  let browserApi: ReturnType<typeof createMockBrowserApi>;
  let registry: PermissionRegistry;

  beforeEach(async () => {
    browserApi = createMockBrowserApi();
    registry = new PermissionRegistry({ browserApi, now: () => 1_700_000_000_000 });
    await registry.loadFromStorage();
  });

  it("requires explicit user action for first activation and performs zero auto-injection", async () => {
    const orchestrator = new BackgroundOrchestrator({
      browserApi,
      registry,
    });
    await orchestrator.init();

    // Navigation on an unapproved origin must NOT auto-inject or activate
    expect(orchestrator.shouldAutoActivateOnNavigation("https://reader.example")).toBe(false);
    await orchestrator.onTabUpdated(10, { status: "complete", url: "https://reader.example/ch/1" });
    expect(browserApi.executedScripts).toHaveLength(0);
    expect(orchestrator.getTabSession(10, 0)).toBeUndefined();

    // Explicit user click via extension popup / context menu injects programmatically once
    const session = await orchestrator.activateTab(10, {
      origin: "https://reader.example",
      activatedBy: "action",
      injectScript: true,
    });
    expect(session.generation).toBe(1);
    expect(browserApi.executedScripts).toEqual([
      { tabId: 10, files: ["content-scripts/content.js"] },
    ]);
  });

  it("denied CDN host permission leaves original visible, makes zero fetches, and disables CDN work for that origin", async () => {
    const fetchMock = vi.fn<typeof fetch>();
    browserApi.permissions.request = vi.fn(async () => false);

    const grantRes = await registry.grantCdnAccess("https://cdn.blocked.example", true);
    expect(grantRes.granted).toBe(false);

    const check = await registry.hasCdnAccess("https://cdn.blocked.example");
    expect(check.allowed).toBe(false);

    const orchestrator = new BackgroundOrchestrator({
      browserApi,
      registry,
      fetchImpl: fetchMock,
    });
    await orchestrator.init();

    const session = await orchestrator.activateTab(10, {
      origin: "https://reader.example",
      activatedBy: "action",
    });

    orchestrator.registerImages(10, 0, session.generation, [
      {
        id: "img-cdn-1",
        url: "https://cdn.blocked.example/pages/01.png",
        origin: "https://cdn.blocked.example",
        sameOrigin: false,
        width: 800,
        height: 1200,
        naturalWidth: 800,
        naturalHeight: 1200,
        rect: { x: 0, y: 0, width: 800, height: 1200 },
        sourceKind: "img",
      },
    ]);

    const result = await orchestrator.startTranslationJob({
      tabId: 10,
      frameId: 0,
      generation: session.generation,
      scope: "page",
      imageId: "img-cdn-1",
    });

    expect(result.status).toBe("blocked");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rechecks revoked worker and provider access immediately before fetch and blocks cleanly", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => {
      return new Response(
        JSON.stringify({
          version: 1,
          width: 100,
          height: 100,
          pipelineVersion: "2.0.0",
          detectedLanguage: "ja",
          bubbles: [],
          patches: [],
          timingMs: 5,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    browserApi.grantedOrigins.add("http://127.0.0.1/*");
    await registry.setWorkerConfig(
      {
        baseUrl: "http://127.0.0.1:8000",
        route: "loopback",
        pipelineVersion: "2.0.0",
        options: { sourceLang: "ja", readingDirection: "rtl", cleaning: "solid" },
        consentGranted: true,
      },
      false,
    );

    const guardedWorkerFetch = registry.createGuardedFetch("worker", "http://127.0.0.1:8000", {
      route: "loopback",
      baseFetch: fetchMock,
    });

    // Works while consent + browser host permission hold
    const okRes = await guardedWorkerFetch("http://127.0.0.1:8000/api/v1/ocr", { method: "POST" });
    expect(okRes.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Revoke worker consent -> immediately blocked before fetch!
    await registry.revokeWorkerAccess(true);
    await expect(
      guardedWorkerFetch("http://127.0.0.1:8000/api/v1/ocr", { method: "POST" }),
    ).rejects.toThrow(/revoked|consent|permission/i);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Provider access recheck on revocation too
    browserApi.grantedOrigins.add("https://api.openai.com/*");
    await registry.setProviderConfig({
      id: "openai",
      revision: 1,
      baseUrl: "https://api.openai.com/v1",
      model: "gpt-4.1-mini",
      route: "cloud",
      mode: "text",
      jsonMode: "required",
      timeoutMs: 10_000,
      maxConcurrency: 1,
    });
    await registry.setNetworkMode("online");
    await registry.setProviderConsent("openai", { allowVision: false, revoked: false });
    await registry.setProviderCredential("openai", "https://api.openai.com", "sk-secret-value");

    const guardedProviderFetch = registry.createGuardedFetch("provider", "https://api.openai.com", {
      providerId: "openai",
      route: "cloud",
      baseFetch: fetchMock,
    });

    await registry.revokeProviderAccess("openai", true);
    await expect(
      guardedProviderFetch("https://api.openai.com/v1/chat/completions", { method: "POST" }),
    ).rejects.toThrow(/revoked|consent|permission/i);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("rejects forged senders, mismatched tabId/frameId, stale generation, unregistered IDs, disallowed schemes, URL credentials, and cross-origin redirects", async () => {
    const fetchMock = vi.fn<typeof fetch>();
    const orchestrator = new BackgroundOrchestrator({
      browserApi,
      registry,
      fetchImpl: fetchMock,
    });
    await orchestrator.init();

    const session = await orchestrator.activateTab(10, {
      frameId: 0,
      origin: "https://reader.example",
      activatedBy: "action",
    });

    // 1. Foreign extension ID
    const foreignCheck = validateContentSender(
      { id: "evil-ext-id", tab: { id: 10 }, frameId: 0, url: "https://reader.example/ch/1" },
      session,
      { generation: session.generation },
      browserApi.runtimeId,
    );
    expect(foreignCheck.ok).toBe(false);

    // 2. Mismatched tabId
    const mismatchTab = validateContentSender(
      {
        id: browserApi.runtimeId,
        tab: { id: 10 },
        frameId: 0,
        url: "https://reader.example/ch/1",
      },
      session,
      { tabId: 99, generation: session.generation },
      browserApi.runtimeId,
    );
    expect(mismatchTab.ok).toBe(false);

    // 3. Mismatched frameId
    const mismatchFrame = validateContentSender(
      {
        id: browserApi.runtimeId,
        tab: { id: 10 },
        frameId: 2,
        url: "https://reader.example/ch/1",
      },
      session,
      { generation: session.generation },
      browserApi.runtimeId,
    );
    expect(mismatchFrame.ok).toBe(false);

    // 4. Stale generation
    const staleGen = validateContentSender(
      {
        id: browserApi.runtimeId,
        tab: { id: 10 },
        frameId: 0,
        url: "https://reader.example/ch/1",
      },
      session,
      { generation: session.generation - 1 },
      browserApi.runtimeId,
    );
    expect(staleGen.ok).toBe(false);

    // 5. Content script trying to invoke privileged options/credential RPC (while open_in_tab options IS trusted)
    expect(
      isTrustedExtensionPageSender(
        {
          id: browserApi.runtimeId,
          tab: { id: 22 },
          frameId: 0,
          url: `${browserApi.extensionOrigin}/options.html`,
        },
        browserApi.runtimeId,
        browserApi.extensionOrigin,
      ),
    ).toBe(true);
    const contentSender: SenderInfo = {
      id: browserApi.runtimeId,
      tab: { id: 10 },
      frameId: 0,
      url: "https://reader.example/ch/1",
    };
    expect(
      isTrustedExtensionPageSender(contentSender, browserApi.runtimeId, browserApi.extensionOrigin),
    ).toBe(false);
    const privAttempt = await orchestrator.handleRuntimeMessage(
      {
        type: "ui:setProviderCredential",
        providerId: "openai",
        origin: "https://api.openai.com",
        apiKey: "sk-hijack",
      },
      contentSender,
    );
    expect(privAttempt.ok).toBe(false);

    // 6. Unregistered image ID
    const unregRes = await orchestrator.startTranslationJob({
      tabId: 10,
      frameId: 0,
      generation: session.generation,
      scope: "page",
      imageId: "unregistered-arbitrary-id",
    });
    expect(unregRes.status).toBe("rejected");
    expect(fetchMock).not.toHaveBeenCalled();

    // 7. Disallowed schemes and embedded URL credentials
    expect(() => validateRegisteredImageUrl("file:///etc/passwd")).toThrow();
    expect(() => validateRegisteredImageUrl("javascript:alert(1)")).toThrow();
    expect(() => validateRegisteredImageUrl("https://user:pass@cdn.example/page.png")).toThrow();

    // 8. Redirect rejection (`redirect: "error"` + explicit redirect guard)
    browserApi.grantedOrigins.add("https://cdn.example/*");
    await registry.grantCdnAccess("https://cdn.example", false);
    const redirectFetch = vi.fn<typeof fetch>(async () => {
      return new Response(null, {
        status: 302,
        headers: { location: "https://evil.example/leak.png" },
      });
    });
    const guardedCdn = registry.createGuardedFetch("cdn", "https://cdn.example", {
      baseFetch: redirectFetch,
    });
    await expect(guardedCdn("https://cdn.example/1.png")).rejects.toThrow(/redirect/i);
    expect(redirectFetch).toHaveBeenCalledWith(
      "https://cdn.example/1.png",
      expect.objectContaining({
        credentials: "omit",
        redirect: "error",
      }),
    );
  });

  it("keeps credentials strictly in background and clears key binding + prior consent when provider origin changes", async () => {
    browserApi.grantedOrigins.add("https://api.openai.com/*");
    await registry.setNetworkMode("online");
    await registry.setProviderConfig({
      id: "primary",
      revision: 1,
      baseUrl: "https://api.openai.com/v1",
      model: "gpt-4.1-mini",
      route: "cloud",
      mode: "text",
      jsonMode: "required",
      timeoutMs: 10_000,
      maxConcurrency: 1,
    });
    await registry.setProviderConsent("primary", { allowVision: false, revoked: false });
    await registry.setProviderCredential(
      "primary",
      "https://api.openai.com",
      "sk-super-secret-123",
    );

    // Sanitized UI snapshot & export never contain the raw key
    const snapshotJson = JSON.stringify(registry.getSanitizedSnapshot());
    const exportedJson = registry.exportSanitizedSettings();
    expect(snapshotJson).not.toContain("sk-super-secret-123");
    expect(exportedJson).not.toContain("sk-super-secret-123");

    // Changing provider origin clears key binding and prior consent immediately
    const change = await registry.setProviderConfig({
      id: "primary",
      revision: 2,
      baseUrl: "https://openrouter.ai/api/v1",
      model: "openai/gpt-4.1-mini",
      route: "cloud",
      mode: "text",
      jsonMode: "auto",
      timeoutMs: 10_000,
      maxConcurrency: 1,
    });

    expect(change.originChanged).toBe(true);
    expect(change.priorConsentCleared).toBe(true);

    const snapshotAfter = registry.getSanitizedSnapshot();
    expect(snapshotAfter.providers.primary?.hasCredential).toBe(false);
    expect(snapshotAfter.consents.providers.primary).toBeUndefined();
  });

  it("auto-activates on tabs.onUpdated complete using tabUrl only when both site opt-in and browser permission hold", async () => {
    const orchestrator = new BackgroundOrchestrator({
      browserApi,
      registry,
    });
    await orchestrator.init();

    await registry.setSitePreference("https://opted.example", { autoActivateOptIn: true });

    // Without browser host permission, status=complete with tabUrl must NOT inject
    await orchestrator.onTabUpdated(15, { status: "complete" }, "https://opted.example/ch/2");
    expect(browserApi.executedScripts).toHaveLength(0);

    // Grant browser host permission -> status=complete without changeInfo.url uses tabUrl and injects
    browserApi.grantedOrigins.add("https://opted.example/*");
    await orchestrator.onTabUpdated(15, { status: "complete" }, "https://opted.example/ch/2");
    expect(browserApi.executedScripts).toEqual([
      { tabId: 15, files: ["content-scripts/content.js"] },
    ]);
    expect(orchestrator.getTabSession(15, 0)?.activatedBy).toBe("persistent_opt_in");
  });

  it("rejects nested secrets, custom headers, consent flags, and embedded URL credentials during settings import", async () => {
    await expect(
      registry.importSanitizedSettings(
        JSON.stringify({
          version: 1,
          providers: {
            openai: {
              id: "openai",
              baseUrl: "https://api.openai.com/v1",
              model: "gpt-4.1-mini",
              apiKey: "sk-nested-secret",
            },
          },
        }),
      ),
    ).rejects.toThrow(/forbidden/i);

    await expect(
      registry.importSanitizedSettings(
        JSON.stringify({
          version: 1,
          providers: {
            openai: {
              id: "openai",
              baseUrl: "https://api.openai.com/v1",
              model: "gpt-4.1-mini",
              headers: { Authorization: "Bearer x" },
            },
          },
        }),
      ),
    ).rejects.toThrow(/forbidden/i);

    await expect(
      registry.importSanitizedSettings(
        JSON.stringify({
          version: 1,
          worker: {
            baseUrl: "http://127.0.0.1:8000",
            consentGranted: true,
          },
        }),
      ),
    ).rejects.toThrow(/forbidden/i);

    await expect(
      registry.importSanitizedSettings(
        JSON.stringify({
          version: 1,
          providers: {
            custom: {
              id: "custom",
              baseUrl: "https://user:pass@api.example.com/v1",
              model: "m1",
            },
          },
        }),
      ),
    ).rejects.toThrow(/credential/i);
  });
});
