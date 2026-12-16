// @vitest-environment happy-dom
import { act } from "react";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

import { createRoot } from "react-dom/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  ExtensionRuntimeMessage,
  SanitizedExtensionSettingsSnapshot,
} from "../src/protocol.js";

vi.mock("wxt/browser", () => ({
  browser: {
    storage: {
      local: {
        get: async () => ({}),
        onChanged: { addListener: vi.fn(), removeListener: vi.fn() },
      },
    },
  },
}));

const sentMessages: ExtensionRuntimeMessage[] = [];
const requestedUserGestureOrigins: string[] = [];
let mockSnapshot: SanitizedExtensionSettingsSnapshot;

vi.mock("../src/browser-adapter.js", () => ({
  requestOriginHostPermissionInUserGesture: vi.fn(async (rawOrigin: string) => {
    requestedUserGestureOrigins.push(rawOrigin);
    return { granted: true, pattern: `${new URL(rawOrigin).origin}/*` };
  }),
  sendExtensionMessage: vi.fn(async (msg: ExtensionRuntimeMessage) => {
    sentMessages.push(msg);
    if (msg.type === "ui:getState") {
      return {
        ok: true,
        kind: "uiState",
        snapshot: mockSnapshot,
        cacheStats: { ocrCount: 0, translationCount: 0, editCount: 0, cacheBytes: 0 },
        jobs: [],
      };
    }
    if (msg.type === "ui:getGlossaries") {
      return { ok: true, kind: "glossariesData", glossaries: [], suggestions: [] };
    }
    if (msg.type === "ui:getChapterMetrics") {
      return {
        ok: true,
        kind: "telemetryData",
        historyEnabled: false,
        history: [],
        metrics: {},
      };
    }
    if (msg.type === "ui:updateSettings" && msg.translationEngine) {
      mockSnapshot = {
        ...mockSnapshot,
        translationEngine: msg.translationEngine,
      };
      return { ok: true, kind: "ack" };
    }
    if (msg.type === "ui:updateSettings" && msg.pairing) {
      const origin = msg.pairing.origin;
      const existing = mockSnapshot.consents.pairings[origin];
      if (existing) {
        mockSnapshot = {
          ...mockSnapshot,
          consents: {
            ...mockSnapshot.consents,
            pairings: {
              ...mockSnapshot.consents.pairings,
              [origin]: { ...existing, revoked: !msg.pairing.approve },
            },
          },
        };
      }
      return { ok: true, kind: "ack" };
    }
    if (msg.type === "ui:testProviderSend") {
      return {
        ok: true,
        kind: "data",
        data: {
          ok: true,
          origin: "https://api.xkiro.com",
          endpointUrl: "https://api.xkiro.com/v1/chat/completions",
          model: "deepseek/deepseek-v4.1-flash-free",
          preview: {
            origin: "https://api.xkiro.com",
            endpointUrl: "https://api.xkiro.com/v1/chat/completions",
            model: "deepseek/deepseek-v4.1-flash-free",
            mode: "text",
            payload: {},
          },
          capabilities: {
            origin: "https://api.xkiro.com",
            model: "deepseek/deepseek-v4.1-flash-free",
            text: "verified",
            imageInput: "unknown",
            structuredJson: "verified",
            tokenLimits: "unknown",
            optionalParameters: {},
          },
          usage: { costEstimate: "unavailable" },
        },
      };
    }
    return { ok: true, kind: "ack" };
  }),
}));

describe("OptionsApp paired PC revocation UI", () => {
  beforeEach(() => {
    sentMessages.length = 0;
    requestedUserGestureOrigins.length = 0;
    window.history.replaceState({}, "", "/options.html");
    document.body.innerHTML = `<div id="app"></div>`;
    mockSnapshot = {
      version: 1,
      network: "paired",
      quality: "balanced",
      prompt: "Translate dialogue.",
      translationEngine: "ai-provider",
      primaryProviderId: "ollama",
      rememberCredentials: false,
      cacheEnabled: true,
      historyEnabled: false,
      glossariesCount: 0,
      worker: {
        baseUrl: "https://pc-pair.tail.ts.net:8443",
        route: "paired",
        pipelineVersion: "2.0.0",
        options: { sourceLang: "auto", readingDirection: "rtl", cleaning: "solid" },
        consentGranted: true,
        timeoutMs: 60_000,
        origin: "https://pc-pair.tail.ts.net:8443",
        hasToken: true,
      },
      providers: {
        ollama: {
          id: "ollama",
          revision: 1,
          baseUrl: "https://pc-pair.tail.ts.net:8443/v1",
          model: "qwen2.5:7b",
          route: "paired",
          mode: "text",
          jsonMode: "auto",
          timeoutMs: 30_000,
          maxConcurrency: 1,
          origin: "https://pc-pair.tail.ts.net:8443",
          hasCredential: true,
        },
      },
      consents: {
        workerGranted: true,
        providers: {},
        cdn: {},
        pairings: {
          "https://pc-pair.tail.ts.net:8443": {
            origin: "https://pc-pair.tail.ts.net:8443",
            deviceLabel: "Home Desktop PC",
            approvedAt: 1_700_000_000_000,
            revoked: false,
          },
        },
      },
      sitePreferences: {},
    };
  });

  it("keeps desktop-only Advanced Settings free of mobile paired-PC and manual route controls", async () => {
    const { OptionsApp } = await import("../entrypoints/options/App.js");
    const container = document.getElementById("app") as HTMLElement;
    const root = createRoot(container);

    await act(async () => {
      root.render(<OptionsApp />);
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(container.querySelector('[data-testid="network-mode-local-only"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="network-mode-online"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="network-mode-paired"]')).toBeNull();
    expect(container.querySelector('[data-testid="options-worker-route"]')).toBeNull();
    expect(container.querySelector('[data-testid="options-provider-route"]')).toBeNull();
    expect(container.querySelector('[data-testid="options-pair-origin"]')).toBeNull();
    expect(container.querySelector('[data-testid="options-worker-token"]')).toBeNull();

    await act(async () => {
      root.unmount();
    });
  });

  it("handles one-click Save & Test for remote HTTPS AI providers and direct user-gesture CDN approval", async () => {
    window.history.replaceState({}, "", "/options.html?cdnOrigin=https%3A%2F%2Fimg01.manhwa18.cc");
    mockSnapshot.network = "local-only";

    const { OptionsApp } = await import("../entrypoints/options/App.js");
    const container = document.getElementById("app") as HTMLElement;
    const root = createRoot(container);

    await act(async () => {
      root.render(<OptionsApp />);
    });
    await act(async () => {
      await Promise.resolve();
    });

    // 1. Top CDN approval banner requests host permission in user gesture before notifying background
    const cdnBannerBtn = container.querySelector(
      '[data-testid="options-allow-banner-cdn"]',
    ) as HTMLButtonElement | null;
    expect(cdnBannerBtn).not.toBeNull();
    await act(async () => {
      cdnBannerBtn?.click();
      await Promise.resolve();
    });
    expect(requestedUserGestureOrigins).toContain("https://img01.manhwa18.cc");
    expect(
      sentMessages.some(
        (m) =>
          m.type === "ui:requestOriginPermission" &&
          m.role === "cdn" &&
          m.origin === "https://img01.manhwa18.cc" &&
          m.requestBrowserPermission === false,
      ),
    ).toBe(true);

    // 2. Typing HTTPS URL + API key and clicking Save & Test auto-upgrades to online & requests host permission
    const urlInput = container.querySelector(
      '[data-testid="options-provider-url"]',
    ) as HTMLInputElement;
    const keyInput = container.querySelector(
      '[data-testid="options-provider-key"]',
    ) as HTMLInputElement;
    const setReactInput = (el: HTMLInputElement, val: string) => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      setter?.call(el, val);
      el.dispatchEvent(new Event("input", { bubbles: true }));
    };

    await act(async () => {
      setReactInput(urlInput, "https://api.xkiro.com");
      setReactInput(keyInput, "sk-test-one-click");
    });

    const saveAndTestBtn = container.querySelector(
      '[data-testid="options-send-test"]',
    ) as HTMLButtonElement;
    await act(async () => {
      saveAndTestBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(requestedUserGestureOrigins).toContain("https://api.xkiro.com");
    expect(
      sentMessages.some(
        (m) => m.type === "ui:updateSettings" && m.translation?.network === "online",
      ),
    ).toBe(true);
    expect(
      sentMessages.some(
        (m) =>
          m.type === "ui:setProviderCredential" &&
          m.origin === "https://api.xkiro.com" &&
          m.apiKey === "sk-test-one-click",
      ),
    ).toBe(true);
    expect(sentMessages.some((m) => m.type === "ui:testProviderSend")).toBe(true);

    await act(async () => {
      root.unmount();
    });
  });

  it("lets users switch to Chrome Built-in Translator and run a user-activated sample without an API key", async () => {
    const mockTranslator = {
      async availability() {
        return "available" as const;
      },
      async create() {
        return {
          async translate() {
            return "Good morning! Nice to meet you today too.";
          },
          destroy() {},
        };
      },
    };
    const prevTranslator = (globalThis as { Translator?: unknown }).Translator;
    (globalThis as { Translator?: unknown }).Translator = mockTranslator;

    try {
      const { OptionsApp } = await import("../entrypoints/options/App.js");
      const container = document.getElementById("app") as HTMLElement;
      const root = createRoot(container);

      await act(async () => {
        root.render(<OptionsApp />);
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(container.querySelector('[data-testid="options-chrome-panel"]')).toBeNull();
      const chromeEngineBtn = container.querySelector(
        '[data-testid="options-engine-chrome"]',
      ) as HTMLButtonElement;
      await act(async () => {
        chromeEngineBtn.click();
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(
        sentMessages.some(
          (m) => m.type === "ui:updateSettings" && m.translationEngine === "chrome-builtin",
        ),
      ).toBe(true);

      expect(container.querySelector('[data-testid="options-provider-key"]')).toBeNull();
      const sampleBtn = container.querySelector(
        '[data-testid="options-chrome-sample-btn"]',
      ) as HTMLButtonElement;
      await act(async () => {
        sampleBtn.click();
        await Promise.resolve();
        await Promise.resolve();
      });

      const sampleOut = container.querySelector('[data-testid="options-chrome-sample-result"]');
      expect(sampleOut?.textContent).toContain("Good morning! Nice to meet you today too.");

      await act(async () => {
        root.unmount();
      });
    } finally {
      if (prevTranslator === undefined) {
        delete (globalThis as { Translator?: unknown }).Translator;
      } else {
        (globalThis as { Translator?: unknown }).Translator = prevTranslator;
      }
    }
  });
});
