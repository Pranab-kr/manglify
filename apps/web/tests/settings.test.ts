import { describe, expect, it } from "vitest";
import { createWebSettingsManager, diagnoseBlockedOriginOrMixedContent } from "@/lib/settings";

describe("web settings, origin-bound credentials, transfer import, and mixed-content guidance", () => {
  it("rejects synthetic secret and untrusted profile imports and resets all consents on valid import", async () => {
    const manager = createWebSettingsManager();

    const validExport = manager.exportRedactedTransfer([]);
    const secretInjected = JSON.parse(validExport) as {
      providers: Record<string, Record<string, unknown>>;
      worker: Record<string, unknown>;
    };
    if (secretInjected.providers.ollama) {
      secretInjected.providers.ollama.apiKey = "sk-synthetic-leak";
      secretInjected.providers.ollama.headers = { "X-Evil": "1" };
    }
    secretInjected.worker.consentGranted = true;

    expect(() => manager.reviewTransferImport(JSON.stringify(secretInjected))).toThrow(
      /forbidden/i,
    );

    const untrustedUrlCreds = JSON.parse(validExport) as {
      providers: Record<string, Record<string, unknown>>;
    };
    if (untrustedUrlCreds.providers.openai) {
      untrustedUrlCreds.providers.openai.baseUrl = "https://attacker:token@api.openai.com/v1";
    }
    expect(() => manager.reviewTransferImport(JSON.stringify(untrustedUrlCreds))).toThrow(
      /credential/i,
    );

    // Valid redacted export -> grant consent locally first, then apply imported transfer -> consents MUST reset!
    manager.setWorkerConsent(true);
    manager.setProviderConsent("ollama", { allowVision: false, revoked: false });
    expect(manager.getState().worker.consentGranted).toBe(true);

    const review = manager.reviewTransferImport(validExport);
    expect(review.review.consentsReset).toBe(true);
    expect(review.review.requiresExplicitConfirmation).toBe(true);
    expect(review.review.destinations.length).toBeGreaterThanOrEqual(2);

    manager.applyReviewedTransfer(review, true);
    expect(manager.getState().worker.consentGranted).toBe(false);
    expect(manager.getState().consents.ollama).toBeUndefined();
  });

  it("clears bound API key and prior consent when a provider endpoint origin changes", () => {
    const manager = createWebSettingsManager();
    manager.setNetworkMode("online");
    manager.setProviderCredential("openai", "https://api.openai.com", "sk-original-key");
    manager.setProviderConsent("openai", { allowVision: false, revoked: false });

    expect(manager.resolveProviderCredential("openai", "https://api.openai.com")).toBe(
      "sk-original-key",
    );

    const change = manager.updateProviderConfig({
      id: "openai",
      revision: 2,
      baseUrl: "https://other-endpoint.example/v1",
      model: "gpt-4.1-mini",
      route: "cloud",
      mode: "text",
      jsonMode: "required",
      timeoutMs: 30_000,
      maxConcurrency: 2,
    });

    expect(change.originChanged).toBe(true);
    expect(change.priorConsentCleared).toBe(true);
    expect(manager.resolveProviderCredential("openai", "https://api.openai.com")).toBeNull();
    expect(
      manager.resolveProviderCredential("openai", "https://other-endpoint.example"),
    ).toBeNull();
    expect(manager.getState().consents.openai).toBeUndefined();
  });

  it("provides specific actionable setup advice for blocked HTTPS-to-LAN mixed-content connections without weakening browser protections", () => {
    const advice = diagnoseBlockedOriginOrMixedContent({
      pageOrigin: "https://reader.manglify.app",
      targetUrl: "http://192.168.1.42:8000",
      error: new TypeError("Failed to fetch"),
    });

    expect(advice.blockedByMixedContent).toBe(true);
    expect(advice.summary).toMatch(/mixed content|https/i);
    expect(advice.actions.some((a) => /https endpoint/i.test(a))).toBe(true);
    expect(advice.actions.some((a) => /paired.*extension|extension/i.test(a))).toBe(true);
    expect(advice.actions.some((a) => /same-machine local reader/i.test(a))).toBe(true);
    expect(advice.actions.join(" ").toLowerCase()).not.toContain("disable");
    expect(advice.actions.join(" ").toLowerCase()).not.toContain("allow insecure");
  });
});
