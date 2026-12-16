// @vitest-environment happy-dom
import { act } from "react";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

import { createRoot } from "react-dom/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  ExtensionRuntimeMessage,
  SanitizedExtensionSettingsSnapshot,
} from "../src/protocol.js";

const sentMessages: ExtensionRuntimeMessage[] = [];
let mockSnapshot: SanitizedExtensionSettingsSnapshot;

vi.mock("../src/browser-adapter.js", () => ({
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
    return { ok: true, kind: "ack" };
  }),
}));

describe("OptionsApp paired PC revocation UI", () => {
  beforeEach(() => {
    sentMessages.length = 0;
    document.body.innerHTML = `<div id="app"></div>`;
    mockSnapshot = {
      version: 1,
      network: "paired",
      quality: "balanced",
      prompt: "Translate dialogue.",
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

  it("displays approved paired origins and dispatches pairing revocation on click", async () => {
    const { OptionsApp } = await import("../entrypoints/options/App.js");
    const container = document.getElementById("app") as HTMLElement;
    const root = createRoot(container);

    await act(async () => {
      root.render(<OptionsApp />);
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(container.textContent).toContain("Home Desktop PC");
    expect(container.textContent).toContain("https://pc-pair.tail.ts.net:8443");

    const revokeBtn = container.querySelector(
      '[data-testid="options-revoke-pairing"]',
    ) as HTMLButtonElement | null;
    expect(revokeBtn).not.toBeNull();

    await act(async () => {
      revokeBtn?.click();
      await Promise.resolve();
    });

    expect(
      sentMessages.some(
        (m) =>
          m.type === "ui:updateSettings" &&
          m.pairing?.origin === "https://pc-pair.tail.ts.net:8443" &&
          m.pairing.approve === false,
      ),
    ).toBe(true);

    await act(async () => {
      root.unmount();
    });
  });
});
