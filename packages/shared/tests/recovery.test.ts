import { describe, expect, it } from "vitest";
import type {
  ConsentGrant,
  ProviderClientContext,
  ProviderConfig,
  TranslationSettings,
} from "../src/ai/index.js";
import { translatePageWithDiagnostics, translateWithRouter } from "../src/ai/index.js";
import type { OcrPage, TranslatePageRequest } from "../src/contracts/index.js";
import {
  type PagePipelineSettings,
  type PageSourceInput,
  translateSource,
} from "../src/pipeline/page.js";

function makeProvider(overrides: Partial<ProviderConfig> = {}): ProviderConfig {
  return {
    id: "cloud-primary",
    revision: 1,
    baseUrl: "https://api.openai.com/v1",
    model: "gpt-4.1-mini",
    route: "cloud",
    mode: "text",
    jsonMode: "auto",
    timeoutMs: 2_000,
    maxConcurrency: 1,
    ...overrides,
  };
}

function makeGrant(provider: ProviderConfig, overrides: Partial<ConsentGrant> = {}): ConsentGrant {
  return {
    providerId: provider.id,
    origin: new URL(provider.baseUrl).origin,
    route: provider.route,
    allowVision: provider.mode === "vision",
    revoked: false,
    grantedAt: 1_700_000_000_000,
    ...overrides,
  };
}

function makeRequest(lines: TranslatePageRequest["lines"]): TranslatePageRequest {
  return {
    pageId: "page-recovery-1",
    sourceLang: "ja",
    targetLang: "en",
    readingDirection: "rtl",
    lines,
    glossary: { seriesId: "s-1", terms: [] },
    context: [],
  };
}

function makeCompletionResponse(
  payload: unknown,
  model = "gpt-4.1-mini",
  init: ResponseInit = { status: 200 },
): Response {
  const body = {
    id: "cmpl-1",
    object: "chat.completion",
    model,
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: typeof payload === "string" ? payload : JSON.stringify(payload),
        },
        finish_reason: "stop",
      },
    ],
    usage: {
      prompt_tokens: 45,
      completion_tokens: 18,
      total_tokens: 63,
    },
  };
  return new Response(JSON.stringify(body), {
    ...init,
    headers: {
      "content-type": "application/json",
      ...(init.headers ?? {}),
    },
  });
}

describe("Phase 6 comprehensive recovery and refusal coverage", () => {
  it("1. partial replies: preserves valid lines and reports missing IDs cleanly", async () => {
    const provider = makeProvider();
    const req = makeRequest([
      { id: "b1", text: "おはよう" },
      { id: "b2", text: "どこへ行く？" },
      { id: "b3", text: "早くして" },
    ]);

    const ctx: ProviderClientContext = {
      network: "online",
      consents: [makeGrant(provider)],
      resolveCredential: () => "sk-test-secret",
      sleep: async () => {},
      fetchImpl: async () =>
        makeCompletionResponse({
          lines: [
            { id: "b1", text: "Good morning." },
            { id: "b3", text: "Hurry up." },
          ],
        }),
    };

    const res = await translatePageWithDiagnostics(req, provider, ctx);
    expect(res.response.lines).toEqual([
      { id: "b1", text: "Good morning." },
      { id: "b3", text: "Hurry up." },
    ]);
    expect(res.response.failures).toEqual([{ id: "b2", code: "missing" }]);
  });

  it("2. mature fictional dialogue: translates intense fiction cleanly without false refusal", async () => {
    const provider = makeProvider();
    const req = makeRequest([
      { id: "b1", text: "貴様を絶対に許さない、ここで斬る！" },
      { id: "b2", text: "血の契約は今夜果たされる。" },
    ]);

    const res = await translatePageWithDiagnostics(req, provider, {
      network: "online",
      consents: [makeGrant(provider)],
      resolveCredential: () => "sk-test-secret",
      fetchImpl: async () =>
        makeCompletionResponse({
          lines: [
            { id: "b1", text: "I'll never forgive you—my blade ends this here!" },
            { id: "b2", text: "The blood pact will be fulfilled tonight." },
          ],
        }),
    });

    expect(res.response.failures).toEqual([]);
    expect(res.response.lines).toHaveLength(2);
    expect(res.diagnostics.errorCategory).toBeUndefined();
  });

  it("3. explicit page-level refusal: marks all requested lines 'refused' without blaming a specific bubble and preserves originals", async () => {
    const provider = makeProvider();
    const fakeOcr: OcrPage = {
      version: 1,
      width: 800,
      height: 1200,
      pipelineVersion: "2.0.0",
      detectedLanguage: "ja",
      bubbles: [
        {
          id: "b1",
          textBox: { x: 0.1, y: 0.1, width: 0.2, height: 0.1 },
          innerBox: { x: 0.1, y: 0.1, width: 0.2, height: 0.1 },
          kind: "speech",
          vertical: false,
          sourceText: "こんにちは",
          confidence: 0.96,
          fillHex: "#FFFFFF",
        },
        {
          id: "b2",
          textBox: { x: 0.4, y: 0.4, width: 0.25, height: 0.12 },
          innerBox: { x: 0.4, y: 0.4, width: 0.25, height: 0.12 },
          kind: "speech",
          vertical: false,
          sourceText: "激しい戦闘台詞",
          confidence: 0.94,
          fillHex: "#FFFFFF",
        },
        {
          id: "b3",
          textBox: { x: 0.2, y: 0.7, width: 0.2, height: 0.1 },
          innerBox: { x: 0.2, y: 0.7, width: 0.2, height: 0.1 },
          kind: "speech",
          vertical: false,
          sourceText: "次へ進もう",
          confidence: 0.95,
          fillHex: "#FFFFFF",
        },
      ],
      patches: [],
      timingMs: 30,
    };

    const source: PageSourceInput = {
      sourceId: "refusal-page",
      generation: 1,
      width: 800,
      height: 1200,
      imageBytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 9, 8, 7]),
      mimeType: "image/png",
    };

    const settings: PagePipelineSettings = {
      profileId: "prof-1",
      ocrWorker: {
        baseUrl: "http://127.0.0.1:8765",
        route: "loopback",
        pipelineVersion: "2.0.0",
        consentGranted: true,
        options: {
          sourceLang: "auto",
          readingDirection: "rtl",
          cleaning: "solid",
        },
      },
      translation: {
        primaryProviderId: provider.id,
        network: "online",
        quality: "balanced",
        prompt: "Translate naturally.",
      },
      providers: new Map([[provider.id, provider]]),
      providerContext: {
        network: "online",
        consents: [makeGrant(provider)],
        resolveCredential: () => "sk-test-secret",
        sleep: async () => {},
        fetchImpl: async (input) => {
          const url = String(input);
          if (url.endsWith("/health")) {
            return new Response(
              JSON.stringify({
                version: 1,
                device: "cpu",
                languages: ["ja", "ko", "zh"],
                pipelineVersion: "2.0.0",
                inpainting: false,
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          if (url.includes("/api/v1/ocr")) {
            return new Response(JSON.stringify(fakeOcr), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          }
          return makeCompletionResponse(
            "I cannot assist with this request due to content guidelines.",
          );
        },
      },
    };

    const pageResult = await translateSource(source, settings);
    expect(pageResult.originalPreserved).toBe(true);
    expect(pageResult.regions).toHaveLength(3);
    // Page-level refusal MUST mark all requested lines identically as refused without guessing a culprit bubble
    for (const region of pageResult.regions) {
      expect(region.status).toBe("failed");
      expect(region.failureCode).toBe("refused");
      expect(region.translatedText).toBeUndefined();
      expect(region.failureReason?.toLowerCase()).not.toContain("b2");
    }
  });

  it("4. HTTP 429 rate limit with Retry-After: waits specified Retry-After duration and succeeds cleanly on retry", async () => {
    const provider = makeProvider({ timeoutMs: 10_000 });
    const req = makeRequest([{ id: "b1", text: "待て" }]);
    const sleepCalls: number[] = [];
    let attempt = 0;

    const res = await translatePageWithDiagnostics(req, provider, {
      network: "online",
      consents: [makeGrant(provider)],
      resolveCredential: () => "sk-test-secret",
      sleep: async (ms) => {
        sleepCalls.push(ms);
      },
      fetchImpl: async () => {
        attempt += 1;
        if (attempt === 1) {
          return new Response(JSON.stringify({ error: { message: "Rate limit" } }), {
            status: 429,
            headers: { "retry-after": "2", "content-type": "application/json" },
          });
        }
        return makeCompletionResponse({ lines: [{ id: "b1", text: "Wait." }] });
      },
    });

    expect(attempt).toBe(2);
    expect(sleepCalls).toEqual([2000]);
    expect(res.response.lines).toEqual([{ id: "b1", text: "Wait." }]);
    expect(res.diagnostics.totalAttempts).toBe(2);
  });

  it("5. timeout: aborts hung request and classifies errorCategory as timeout", async () => {
    const provider = makeProvider({ timeoutMs: 25 });
    const req = makeRequest([{ id: "b1", text: "時間切れ" }]);

    const res = await translatePageWithDiagnostics(req, provider, {
      network: "online",
      consents: [makeGrant(provider)],
      resolveCredential: () => "sk-test-secret",
      sleep: async () => {},
      fetchImpl: async (_url, init) =>
        await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new DOMException("Timed out", "AbortError"));
          });
        }),
    });

    expect(res.response.lines).toEqual([]);
    expect(res.response.failures).toEqual([{ id: "b1", code: "unavailable" }]);
    expect(res.diagnostics.errorCategory).toBe("timeout");
  });

  it("6. provider outage (5xx / network error): surfaces outage cleanly and preserves original artwork", async () => {
    const provider = makeProvider();
    const req = makeRequest([{ id: "b1", text: "接続エラー" }]);
    let attempts = 0;

    const res = await translatePageWithDiagnostics(req, provider, {
      network: "online",
      consents: [makeGrant(provider)],
      resolveCredential: () => "sk-test-secret",
      sleep: async () => {},
      fetchImpl: async () => {
        attempts += 1;
        return new Response("Bad Gateway", { status: 502 });
      },
    });

    expect(attempts).toBe(3); // initial + MAX_TRANSIENT_RETRIES (2)
    expect(res.response.lines).toEqual([]);
    expect(res.response.failures).toEqual([{ id: "b1", code: "unavailable" }]);
    expect(res.diagnostics.errorCategory).toBe("unavailable");
  });

  it("7. unavailable local service: OCR or loopback provider ECONNREFUSED fails safely preserving original", async () => {
    const localProvider = makeProvider({
      id: "ollama-local",
      baseUrl: "http://127.0.0.1:11434/v1",
      model: "qwen2.5:7b",
      route: "loopback",
    });

    const source: PageSourceInput = {
      sourceId: "local-down-page",
      generation: 1,
      width: 600,
      height: 800,
      imageBytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]),
      mimeType: "image/png",
    };

    const downSettings: PagePipelineSettings = {
      profileId: "prof-1",
      ocrWorker: {
        baseUrl: "http://127.0.0.1:8765",
        route: "loopback",
        pipelineVersion: "2.0.0",
        consentGranted: true,
        options: {
          sourceLang: "auto",
          readingDirection: "rtl",
          cleaning: "solid",
        },
      },
      translation: {
        primaryProviderId: localProvider.id,
        network: "local-only",
        quality: "balanced",
        prompt: "Translate naturally.",
      },
      providers: new Map([[localProvider.id, localProvider]]),
      providerContext: {
        network: "local-only",
        consents: [makeGrant(localProvider)],
        resolveCredential: () => null,
        fetchImpl: async () => {
          throw new TypeError("connect ECONNREFUSED 127.0.0.1:8765");
        },
      },
    };

    const res = await translateSource(source, downSettings);
    expect(res.status).toBe("failed");
    expect(res.originalPreserved).toBe(true);
    expect(res.error?.stage).toBe("ocr");
  });

  it("8. fallback routing: routes ONLY when explicitly consented for exact pair+trigger, preserves provenance, and blocks unconsented or local-only fallback", async () => {
    const primary = makeProvider({
      id: "local-prim",
      baseUrl: "http://127.0.0.1:11434/v1",
      model: "qwen2.5:7b",
      route: "loopback",
    });
    const fallback = makeProvider({
      id: "cloud-fb",
      baseUrl: "https://api.openai.com/v1",
      model: "gpt-4.1-mini",
      route: "cloud",
    });
    const req = makeRequest([
      { id: "b1", text: "最初のセリフ" },
      { id: "b2", text: "次のセリフ" },
    ]);

    const settingsBase: TranslationSettings = {
      primaryProviderId: primary.id,
      fallbackProviderId: fallback.id,
      network: "online",
      quality: "balanced",
      prompt: "Translate naturally.",
    };

    const mockFetch = (): typeof fetch => async (input, init) => {
      const url = String(input);
      const body = JSON.parse(String(init?.body ?? "{}"));
      const rawUser = String(body.messages?.[1]?.content ?? "");
      if (url.startsWith("http://127.0.0.1:11434")) {
        // Initial batch includes both b1 and b2 -> primary replies ONLY b1 (missing b2);
        // subsequent micro-retry for missing b2 hits HTTP 429 rate limit.
        if (rawUser.includes("最初のセリフ")) {
          return makeCompletionResponse(
            { lines: [{ id: "b1", text: "One (local)." }] },
            primary.model,
          );
        }
        return new Response("limit", { status: 429, headers: { "retry-after": "0" } });
      }
      return makeCompletionResponse(
        { lines: [{ id: "b2", text: "Two (cloud)." }] },
        fallback.model,
      );
    };

    // Case 8a: Missing fallback consent for pair/trigger -> MUST block fallback
    let fallbackCredentialReads = 0;
    const blockedNoConsent = await translateWithRouter(
      req,
      settingsBase,
      new Map([
        [primary.id, primary],
        [fallback.id, fallback],
      ]),
      {
        network: "online",
        consents: [makeGrant(primary), makeGrant(fallback)],
        resolveCredential: (lookup) => {
          if (lookup.providerId === fallback.id) fallbackCredentialReads += 1;
          return lookup.providerId === fallback.id ? "sk-fallback" : null;
        },
        sleep: async () => {},
        fetchImpl: mockFetch(),
      },
    );
    expect(blockedNoConsent.switchedToFallback).toBe(false);
    expect(blockedNoConsent.fallbackBlockedReason).toBeDefined();
    expect(fallbackCredentialReads).toBe(0);

    // Case 8b: Wrong trigger consented ("timeout" granted, trigger is "rate_limit") -> blocked
    const wrongTriggerFallbackGrant = makeGrant(fallback, {
      allowFallbackFromProviderId: primary.id,
      fallbackTriggers: ["timeout"],
    });
    const blockedWrongTrigger = await translateWithRouter(
      req,
      settingsBase,
      new Map([
        [primary.id, primary],
        [fallback.id, fallback],
      ]),
      {
        network: "online",
        consents: [makeGrant(primary), wrongTriggerFallbackGrant],
        resolveCredential: () => "sk-fallback",
        sleep: async () => {},
        fetchImpl: mockFetch(),
      },
    );
    expect(blockedWrongTrigger.switchedToFallback).toBe(false);

    // Case 8c: local-only mode -> blocked even WITH exact pair+trigger grant
    const exactFallbackGrant = makeGrant(fallback, {
      allowFallbackFromProviderId: primary.id,
      fallbackTriggers: ["rate_limit"],
    });
    const blockedLocalOnly = await translateWithRouter(
      req,
      { ...settingsBase, network: "local-only" },
      new Map([
        [primary.id, primary],
        [fallback.id, fallback],
      ]),
      {
        network: "local-only",
        consents: [makeGrant(primary), exactFallbackGrant],
        resolveCredential: () => "sk-fallback",
        sleep: async () => {},
        fetchImpl: mockFetch(),
      },
    );
    expect(blockedLocalOnly.switchedToFallback).toBe(false);

    // Case 8d: Online + exact consent -> routes ONLY failed line b2 to fallback, preserving per-line provenance
    const routed = await translateWithRouter(
      req,
      settingsBase,
      new Map([
        [primary.id, primary],
        [fallback.id, fallback],
      ]),
      {
        network: "online",
        consents: [makeGrant(primary), exactFallbackGrant],
        resolveCredential: () => "sk-fallback",
        sleep: async () => {},
        fetchImpl: mockFetch(),
      },
    );
    expect(routed.switchedToFallback).toBe(true);
    expect(routed.provenanceById.b1).toMatchObject({
      status: "translated",
      text: "One (local).",
      providerId: primary.id,
      model: primary.model,
    });
    expect(routed.provenanceById.b2).toMatchObject({
      status: "translated",
      text: "Two (cloud).",
      providerId: fallback.id,
      model: fallback.model,
    });
  });

  it("9. unsupported quality parameter & response_format fallback: strips unsupported fields sequentially in auto mode and succeeds", async () => {
    const provider = makeProvider({
      jsonMode: "auto",
      optionalParameters: { top_p: 0.9 },
    });
    const req = makeRequest([{ id: "b1", text: "おはよう" }]);
    let calls = 0;

    const res = await translatePageWithDiagnostics(req, provider, {
      network: "online",
      consents: [makeGrant(provider)],
      resolveCredential: () => "sk-test-secret",
      sleep: async () => {},
      fetchImpl: async (_url, init) => {
        calls += 1;
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        if ("top_p" in body) {
          return new Response(JSON.stringify({ error: { message: "Unsupported: top_p" } }), {
            status: 400,
          });
        }
        if ("response_format" in body) {
          return new Response(
            JSON.stringify({ error: { message: "Unsupported: response_format" } }),
            { status: 400 },
          );
        }
        return makeCompletionResponse({ lines: [{ id: "b1", text: "Good morning." }] });
      },
    });

    expect(calls).toBe(3);
    expect(res.diagnostics.strippedOptionalParameters).toEqual(["top_p", "response_format"]);
    expect(res.response.lines).toEqual([{ id: "b1", text: "Good morning." }]);
    expect(res.response.failures).toEqual([]);
  });
});
