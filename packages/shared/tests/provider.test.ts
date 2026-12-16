import { describe, expect, it } from "vitest";
import {
  type ConsentGrant,
  createOriginBoundCredentialStore,
  createProviderConfigFromPreset,
  fetchModels,
  PROVIDER_PRESETS,
  type ProviderClientContext,
  type ProviderConfig,
  planTranslationBatches,
  QUALITY_PRESETS,
  resolveProviderUrls,
  type TranslationSettings,
  testConnection,
  translatePage,
  translatePageWithDiagnostics,
  translateWithRouter,
} from "../src/ai/index.js";
import { type TranslatePageRequest, validateTranslationCoverage } from "../src/contracts/index.js";

function makeProvider(overrides: Partial<ProviderConfig> = {}): ProviderConfig {
  return {
    id: "prov-local",
    revision: 1,
    baseUrl: "http://localhost:11434/v1",
    model: "qwen2.5:7b",
    route: "loopback",
    mode: "text",
    jsonMode: "auto",
    timeoutMs: 5_000,
    maxConcurrency: 2,
    ...overrides,
  };
}

function makeGrant(provider: ProviderConfig, overrides: Partial<ConsentGrant> = {}): ConsentGrant {
  return {
    providerId: provider.id,
    origin: new URL(provider.baseUrl).origin,
    route: provider.route,
    allowVision: false,
    revoked: false,
    grantedAt: 1_700_000_000_000,
    ...overrides,
  };
}

function makeRequest(overrides: Partial<TranslatePageRequest> = {}): TranslatePageRequest {
  return {
    pageId: "p1",
    sourceLang: "ja",
    targetLang: "en",
    readingDirection: "rtl",
    lines: [
      { id: "b1", text: "おはよう" },
      { id: "b2", text: "ごめんね" },
    ],
    glossary: {
      seriesId: "s1",
      terms: [{ source: "おはよう", target: "Morning" }],
    },
    context: [
      { pageIndex: 1, source: "前のセリフ", translated: "Earlier line" },
      { pageIndex: 2, source: "直前のセリフ", translated: "Recent line" },
    ],
    ...overrides,
  };
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

function chatOkBody(
  content: string | null,
  options: { refusal?: string; finishReason?: string } = {},
) {
  return {
    id: "chatcmpl-test",
    object: "chat.completion",
    model: "test-model",
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content,
          ...(options.refusal !== undefined ? { refusal: options.refusal } : {}),
        },
        finish_reason: options.finishReason ?? "stop",
      },
    ],
    usage: { prompt_tokens: 40, completion_tokens: 20, total_tokens: 60 },
  };
}

describe("AI provider URL resolution and presets", () => {
  it("resolves bare origins, trailing slashes, custom prefixes, and explicit overrides without doubling paths", () => {
    expect(resolveProviderUrls("http://localhost:11434")).toMatchObject({
      origin: "http://localhost:11434",
      modelsUrl: "http://localhost:11434/v1/models",
      chatCompletionsUrl: "http://localhost:11434/v1/chat/completions",
    });

    expect(resolveProviderUrls("https://api.openai.com/v1/")).toMatchObject({
      origin: "https://api.openai.com",
      modelsUrl: "https://api.openai.com/v1/models",
      chatCompletionsUrl: "https://api.openai.com/v1/chat/completions",
    });

    expect(resolveProviderUrls("https://openrouter.ai/api/v1")).toMatchObject({
      modelsUrl: "https://openrouter.ai/api/v1/models",
      chatCompletionsUrl: "https://openrouter.ai/api/v1/chat/completions",
    });

    expect(
      resolveProviderUrls("https://generativelanguage.googleapis.com/v1beta/openai"),
    ).toMatchObject({
      modelsUrl: "https://generativelanguage.googleapis.com/v1beta/openai/models",
      chatCompletionsUrl:
        "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions",
    });

    expect(resolveProviderUrls("https://api.openai.com/v1/chat/completions")).toMatchObject({
      modelsUrl: "https://api.openai.com/v1/models",
      chatCompletionsUrl: "https://api.openai.com/v1/chat/completions",
    });

    expect(
      resolveProviderUrls("https://proxy.example.com", {
        modelsPath: "/llm/custom-models",
        chatCompletionsPath: "/llm/custom-chat",
      }),
    ).toMatchObject({
      modelsUrl: "https://proxy.example.com/llm/custom-models",
      chatCompletionsUrl: "https://proxy.example.com/llm/custom-chat",
    });
  });

  it("exposes editable provider and quality presets", () => {
    const names = PROVIDER_PRESETS.map((p) => p.id);
    expect(names).toEqual(
      expect.arrayContaining([
        "openai",
        "openrouter",
        "deepseek",
        "gemini",
        "ollama",
        "lmstudio",
        "custom",
      ]),
    );
    expect(QUALITY_PRESETS.speed).toBeDefined();
    expect(QUALITY_PRESETS.balanced).toBeDefined();
    expect(QUALITY_PRESETS.quality).toBeDefined();

    const ollama = createProviderConfigFromPreset("ollama", { model: "llama3.1" });
    expect(ollama.baseUrl).toBe("http://localhost:11434/v1");
    expect(ollama.route).toBe("loopback");
    ollama.model = "edited";
    expect(createProviderConfigFromPreset("ollama").model).not.toBe("edited");
  });
});

describe("fetchModels and testConnection", () => {
  it("uses GET for fetchModels, omits Authorization when key is empty, and signals manual entry on discovery error", async () => {
    const provider = makeProvider();
    const seenHeaders: Headers[] = [];
    const seenMethods: string[] = [];
    const seenUrls: string[] = [];

    const ctx: ProviderClientContext = {
      network: "local-only",
      consents: [makeGrant(provider)],
      resolveCredential: () => "   ",
      fetchImpl: async (input, init) => {
        seenUrls.push(String(input));
        seenMethods.push(init?.method ?? "GET");
        seenHeaders.push(new Headers(init?.headers));
        expect(init?.redirect).toBe("error");
        return jsonResponse({ data: [{ id: "qwen2.5:7b" }, { id: "gemma3:12b" }] });
      },
    };

    const okResult = await fetchModels(provider, ctx);
    expect(okResult.ok).toBe(true);
    expect(okResult.models).toEqual(["qwen2.5:7b", "gemma3:12b"]);
    expect(seenMethods[0]).toBe("GET");
    expect(seenUrls[0]).toBe("http://localhost:11434/v1/models");
    expect(seenHeaders[0]?.has("authorization")).toBe(false);

    const failResult = await fetchModels(provider, {
      ...ctx,
      fetchImpl: async () => new Response("Not Found", { status: 404 }),
    });
    expect(failResult.ok).toBe(false);
    expect(failResult.allowManualEntry).toBe(true);
    expect(failResult.models).toEqual([]);
  });

  it("exposes preview metadata, records capabilities, and never probes vision without explicit vision consent", async () => {
    const provider = makeProvider({
      id: "cloud-openai",
      baseUrl: "https://api.openai.com/v1",
      model: "gpt-4.1-mini",
      route: "cloud",
      mode: "text",
    });

    const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
    const ctx: ProviderClientContext = {
      network: "online",
      consents: [makeGrant(provider, { allowVision: false })],
      resolveCredential: () => "sk-test-token",
      fetchImpl: async (url, init) => {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        requests.push({ url: String(url), body });
        return jsonResponse(chatOkBody(JSON.stringify({ lines: [{ id: "probe-1", text: "OK" }] })));
      },
    };

    // Trying to probe vision without allowVision consent must fail before fetch
    await expect(testConnection(provider, ctx, { probeVision: true })).rejects.toThrow(
      /vision|consent/i,
    );
    expect(requests).toHaveLength(0);

    // previewOnly must resolve ZERO credentials and make ZERO fetch calls
    let previewCredLookups = 0;
    const previewRes = await testConnection(
      provider,
      {
        ...ctx,
        resolveCredential: () => {
          previewCredLookups += 1;
          return "sk-should-not-be-read-in-preview";
        },
      },
      { previewOnly: true },
    );
    expect(previewRes.ok).toBe(true);
    expect(previewCredLookups).toBe(0);
    expect(requests).toHaveLength(0);

    // Live connection test resolves credential exactly once
    let liveCredLookups = 0;
    const res = await testConnection(provider, {
      ...ctx,
      resolveCredential: () => {
        liveCredLookups += 1;
        return "sk-test-token";
      },
    });
    expect(liveCredLookups).toBe(1);
    expect(res.ok).toBe(true);
    expect(res.origin).toBe("https://api.openai.com");
    expect(res.model).toBe("gpt-4.1-mini");
    expect(res.preview.payload).toBeDefined();
    expect(res.capabilities.text).toBe("verified");
    expect(res.capabilities.imageInput).toBe("unknown");
    expect(JSON.stringify(requests[0]?.body)).not.toContain("image_url");
    expect(JSON.stringify(requests[0]?.body)).not.toContain("sk-test-token");
  });
});

describe("policy enforcement, origin binding, and credential hygiene", () => {
  it("enforces network mode independently of provider.route, rejects URL credentials and plain HTTP cloud", async () => {
    // Mislabeled route: claims loopback but points to remote cloud!
    const mislabeled = makeProvider({
      route: "loopback",
      baseUrl: "https://api.openai.com/v1",
    });
    let credCalls = 0;
    let fetchCalls = 0;

    const baseCtx: ProviderClientContext = {
      network: "local-only",
      consents: [makeGrant(mislabeled)],
      resolveCredential: () => {
        credCalls += 1;
        return "sk-never-read";
      },
      fetchImpl: async () => {
        fetchCalls += 1;
        return jsonResponse(chatOkBody("{}"));
      },
    };

    await expect(translatePage(makeRequest(), mislabeled, baseCtx)).rejects.toThrow(
      /local-only|loopback/i,
    );
    expect(credCalls).toBe(0);
    expect(fetchCalls).toBe(0);

    // URL credentials must be rejected
    const urlCreds = makeProvider({
      route: "cloud",
      baseUrl: "https://user:secret@api.openai.com/v1",
    });
    await expect(
      translatePage(makeRequest(), urlCreds, { ...baseCtx, network: "online" }),
    ).rejects.toThrow(/credential/i);
    expect(credCalls).toBe(0);

    // Plain HTTP cloud endpoint must be rejected
    const plainHttpCloud = makeProvider({
      route: "cloud",
      baseUrl: "http://api.openai.com/v1",
    });
    await expect(
      translatePage(makeRequest(), plainHttpCloud, {
        ...baseCtx,
        network: "online",
        consents: [makeGrant(plainHttpCloud)],
      }),
    ).rejects.toThrow(/https/i);
    expect(credCalls).toBe(0);

    // Paired mode blocks cloud endpoints even with consent
    const cloudProv = makeProvider({
      id: "cloud-1",
      route: "cloud",
      baseUrl: "https://api.openai.com/v1",
    });
    await expect(
      translatePage(makeRequest(), cloudProv, {
        ...baseCtx,
        network: "paired",
        consents: [makeGrant(cloudProv)],
      }),
    ).rejects.toThrow(/paired|network/i);
    expect(credCalls).toBe(0);
  });

  it("invalidates key binding and consent on origin change, blocks revoked consent, and rejects forbidden optionalParameters", async () => {
    const credStore = createOriginBoundCredentialStore();
    credStore.set("prov-1", "https://api.openai.com", "sk-bound-origin-a");

    // Changing origin clears bound key
    expect(credStore.get("prov-1", "https://api.openai.com")).toBe("sk-bound-origin-a");
    expect(credStore.get("prov-1", "https://evil.example.com")).toBeNull();

    const movedProvider = makeProvider({
      id: "prov-1",
      route: "cloud",
      baseUrl: "https://evil.example.com/v1",
    });
    const oldGrant: ConsentGrant = {
      providerId: "prov-1",
      origin: "https://api.openai.com",
      route: "cloud",
      allowVision: false,
      revoked: false,
      grantedAt: 1000,
    };

    let credCalls = 0;
    let fetchCalls = 0;
    await expect(
      translatePage(makeRequest(), movedProvider, {
        network: "online",
        consents: [oldGrant],
        resolveCredential: (req) => {
          credCalls += 1;
          return credStore.get(req.providerId, req.origin);
        },
        fetchImpl: async () => {
          fetchCalls += 1;
          return jsonResponse(chatOkBody("{}"));
        },
      }),
    ).rejects.toThrow(/origin|consent/i);
    expect(credCalls).toBe(0);
    expect(fetchCalls).toBe(0);

    // Revoked consent blocks outbound fetch and credential resolution
    const localProv = makeProvider();
    await expect(
      translatePage(makeRequest(), localProv, {
        network: "local-only",
        consents: [makeGrant(localProv, { revoked: true })],
        resolveCredential: () => {
          credCalls += 1;
          return "sk-secret";
        },
        fetchImpl: async () => {
          fetchCalls += 1;
          return jsonResponse(chatOkBody("{}"));
        },
      }),
    ).rejects.toThrow(/revoked|consent/i);
    expect(credCalls).toBe(0);
    expect(fetchCalls).toBe(0);

    // Forbidden optionalParameters
    for (const badParam of [
      { messages: "override" },
      { model: "other-model" },
      { Authorization: "Bearer spoof" },
      { baseUrl: "https://evil.test" },
      { destination: "https://evil.test" },
    ]) {
      const badProv = makeProvider({ optionalParameters: badParam });
      await expect(
        translatePage(makeRequest(), badProv, {
          network: "local-only",
          consents: [makeGrant(badProv)],
          resolveCredential: () => null,
          fetchImpl: async () => {
            fetchCalls += 1;
            return jsonResponse(chatOkBody("{}"));
          },
        }),
      ).rejects.toThrow(/optional|forbidden/i);
    }
    expect(fetchCalls).toBe(0);
  });

  it("retries once in auto mode without a rejected optional parameter", async () => {
    const provider = makeProvider({
      jsonMode: "auto",
      optionalParameters: { seed: 42, top_p: 0.9 },
    });
    const bodies: Array<Record<string, unknown>> = [];

    const result = await translatePage(makeRequest(), provider, {
      network: "local-only",
      consents: [makeGrant(provider)],
      resolveCredential: () => null,
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        bodies.push(body);
        if (bodies.length === 1) {
          return jsonResponse({ error: { message: "Unsupported parameter: 'seed'" } }, 400);
        }
        return jsonResponse(
          chatOkBody(
            JSON.stringify({
              lines: [
                { id: "b1", text: "Good morning" },
                { id: "b2", text: "Sorry about that" },
              ],
            }),
          ),
        );
      },
    });

    expect(bodies).toHaveLength(2);
    expect(bodies[0]?.seed).toBe(42);
    expect(bodies[1]?.seed).toBeUndefined();
    expect(bodies[1]?.top_p).toBe(0.9);
    expect(result.lines).toHaveLength(2);
  });
});

describe("parser, recovery, retries, abort, and token budgeting", () => {
  it("handles reordered IDs, fences, <think> reasoning, literal apologies, foreign/duplicate IDs, and partial recovery without overwriting good lines", async () => {
    const provider = makeProvider();
    const request = makeRequest({
      lines: [
        { id: "b1", text: "ごめんね" },
        { id: "b2", text: "行くぞ！" },
        { id: "b3", text: "待って！" },
      ],
    });
    const sentinelKey = "sk-sentinel-do-not-leak";
    const capturedBodies: string[] = [];

    const diag = await translatePageWithDiagnostics(request, provider, {
      network: "local-only",
      consents: [makeGrant(provider)],
      resolveCredential: () => sentinelKey,
      sleep: async () => {},
      fetchImpl: async (_url, init) => {
        const rawBody = String(init?.body);
        capturedBodies.push(rawBody);
        const parsedReq = JSON.parse(rawBody) as {
          messages: Array<{ role: string; content: string }>;
        };
        const userEnvelope = JSON.parse(
          parsedReq.messages.find((m) => m.role === "user")?.content ?? "{}",
        ) as { lines: Array<{ id: string }> };

        if (capturedBodies.length === 1) {
          // Return reordered IDs, duplicate b2, foreign id "evil-99", empty b3 (must NOT keep empty),
          // fenced JSON + leading <think> block + literal dialogue "I'm sorry"
          return jsonResponse(
            chatOkBody(
              [
                "<think>Reasoning about register and honorifics.</think>",
                "```json",
                JSON.stringify({
                  lines: [
                    { id: "evil-99", text: "Injected foreign line" },
                    { id: "b2", text: "Let's go!" },
                    { id: "b1", text: "I'm sorry." },
                    { id: "b2", text: "Duplicate ignored" },
                    { id: "b3", text: "   " },
                  ],
                }),
                "```",
              ].join("\n"),
            ),
          );
        }

        // Smaller repair retry should ONLY request missing b3!
        expect(userEnvelope.lines.map((l) => l.id)).toEqual(["b3"]);
        return jsonResponse(chatOkBody(JSON.stringify({ lines: [{ id: "b3", text: "Wait!" }] })));
      },
    });

    for (const raw of capturedBodies) {
      expect(raw).not.toContain("image_url");
      expect(raw).not.toContain("data:image");
      expect(raw).not.toContain("webpBase64");
      expect(raw).not.toContain(sentinelKey);
    }

    expect(diag.diagnostics.unknownIds).toContain("evil-99");
    expect(diag.diagnostics.duplicateIds).toContain("b2");
    expect(diag.response.lines).toEqual([
      { id: "b1", text: "I'm sorry." },
      { id: "b2", text: "Let's go!" },
      { id: "b3", text: "Wait!" },
    ]);
    expect(validateTranslationCoverage(request, diag.response)).toEqual(diag.response);
  });

  it("classifies explicit refusals, auth errors, truncated outputs, and transient 429/5xx limits accurately", async () => {
    const provider = makeProvider({ timeoutMs: 10_000 });
    const req = makeRequest();

    // Explicit provider refusal via message.refusal
    const refused = await translatePage(req, provider, {
      network: "local-only",
      consents: [makeGrant(provider)],
      resolveCredential: () => null,
      fetchImpl: async () => jsonResponse(chatOkBody(null, { refusal: "Policy refusal" })),
    });
    expect(refused.lines).toEqual([]);
    expect(refused.failures).toEqual([
      { id: "b1", code: "refused" },
      { id: "b2", code: "refused" },
    ]);

    // Auth 401 -> zero retries
    let authCalls = 0;
    const authRes = await translatePageWithDiagnostics(req, provider, {
      network: "local-only",
      consents: [makeGrant(provider)],
      resolveCredential: () => "bad-key",
      fetchImpl: async () => {
        authCalls += 1;
        return new Response("Unauthorized", { status: 401 });
      },
    });
    expect(authCalls).toBe(1);
    expect(authRes.diagnostics.errorCategory).toBe("auth");
    expect(authRes.response.failures.every((f) => f.code === "unavailable")).toBe(true);

    // 429 transient retries: at most 2 delayed retries honoring Retry-After (total 3 attempts)
    let rateCalls = 0;
    const sleeps: number[] = [];
    const rateRes = await translatePageWithDiagnostics(req, provider, {
      network: "local-only",
      consents: [makeGrant(provider)],
      resolveCredential: () => null,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      fetchImpl: async () => {
        rateCalls += 1;
        return new Response("Too Many Requests", {
          status: 429,
          headers: { "Retry-After": "1" },
        });
      },
    });
    expect(rateCalls).toBe(3); // 1 initial + 2 retries
    expect(sleeps).toEqual([1000, 1000]);
    expect(rateRes.diagnostics.errorCategory).toBe("rate_limit");

    // Truncated JSON salvages first complete line and retries missing line once
    let truncCalls = 0;
    const truncRes = await translatePage(req, provider, {
      network: "local-only",
      consents: [makeGrant(provider)],
      resolveCredential: () => null,
      fetchImpl: async () => {
        truncCalls += 1;
        if (truncCalls === 1) {
          return jsonResponse(
            chatOkBody('{"lines":[{"id":"b1","text":"Morning"},{"id":"b2","te', {
              finishReason: "length",
            }),
          );
        }
        return jsonResponse(chatOkBody(JSON.stringify({ lines: [{ id: "b2", text: "Sorry" }] })));
      },
    });
    expect(truncCalls).toBe(2);
    expect(truncRes.lines).toEqual([
      { id: "b1", text: "Morning" },
      { id: "b2", text: "Sorry" },
    ]);
  });

  it("caps total attempts at 4 per original batch and performs zero retries after abort", async () => {
    const provider = makeProvider({
      jsonMode: "auto",
      optionalParameters: { seed: 7 },
    });
    const req = makeRequest();

    // 1 (400 bad param) + 1 (429 retry #1) + 1 (429 retry #2) + 1 (repair retry) => capped at 4 max!
    let calls = 0;
    const capped = await translatePageWithDiagnostics(req, provider, {
      network: "local-only",
      consents: [makeGrant(provider)],
      resolveCredential: () => null,
      sleep: async () => {},
      fetchImpl: async () => {
        calls += 1;
        if (calls === 1) {
          return jsonResponse({ error: { message: "Unsupported parameter: 'seed'" } }, 400);
        }
        if (calls <= 3) {
          return new Response("Busy", { status: 503 });
        }
        return jsonResponse(chatOkBody(JSON.stringify({ lines: [{ id: "b1", text: "Morning" }] })));
      },
    });
    expect(calls).toBe(4);
    expect(capped.diagnostics.totalAttempts).toBe(4);
    expect(capped.response.lines).toEqual([{ id: "b1", text: "Morning" }]);
    expect(capped.response.failures).toEqual([{ id: "b2", code: "missing" }]);

    // Abort stops all retries immediately (even during retry sleep)
    const controller = new AbortController();
    let abortCalls = 0;
    await expect(
      translatePage(
        req,
        provider,
        {
          network: "local-only",
          consents: [makeGrant(provider)],
          resolveCredential: () => null,
          sleep: async () => {},
          fetchImpl: async () => {
            abortCalls += 1;
            controller.abort();
            return new Response("Rate limit", { status: 429 });
          },
        },
        controller.signal,
      ),
    ).rejects.toThrow(/abort/i);
    expect(abortCalls).toBe(1);

    // Abort during real timer backoff stops before second fetch
    const sleepAbortController = new AbortController();
    let sleepAbortCalls = 0;
    const sleepPromise = translatePage(
      req,
      provider,
      {
        network: "local-only",
        consents: [makeGrant(provider)],
        resolveCredential: () => null,
        fetchImpl: async () => {
          sleepAbortCalls += 1;
          setTimeout(() => sleepAbortController.abort(), 5);
          return new Response("Rate limit", {
            status: 429,
            headers: { "Retry-After": "2" },
          });
        },
      },
      sleepAbortController.signal,
    );
    await expect(sleepPromise).rejects.toThrow(/abort/i);
    expect(sleepAbortCalls).toBe(1);

    // Revoking consent mid-job prevents retry fetch from opening
    const mutableGrant = makeGrant(provider);
    let revokeCalls = 0;
    await expect(
      translatePage(req, provider, {
        network: "local-only",
        consents: [mutableGrant],
        resolveCredential: () => null,
        sleep: async () => {},
        fetchImpl: async () => {
          revokeCalls += 1;
          mutableGrant.revoked = true;
          return new Response("Busy", { status: 503 });
        },
      }),
    ).rejects.toThrow(/revoked/i);
    expect(revokeCalls).toBe(1);
  });

  it("prunes oldest context first and splits at region boundaries under maxInputTokens while preserving glossary matches", () => {
    const request: TranslatePageRequest = {
      pageId: "p-budget",
      sourceLang: "ja",
      targetLang: "en",
      readingDirection: "rtl",
      lines: [
        { id: "b1", text: "ドラゴンが来た！" },
        { id: "b2", text: "魔法の剣を抜くんだ！" },
        { id: "b3", text: "逃げろ！" },
      ],
      glossary: {
        seriesId: "s1",
        terms: [
          { source: "ドラゴン", target: "Dragon" },
          { source: "魔法の剣", target: "Magic Sword" },
          { source: "城", target: "Castle" }, // unused on this page
        ],
      },
      context: [
        { pageIndex: 1, source: "古い会話A".repeat(40), translated: "Old dialogue A".repeat(25) },
        { pageIndex: 2, source: "直近の会話B", translated: "Recent dialogue B" },
      ],
    };

    const batches = planTranslationBatches(request, { maxInputTokens: 280 });
    expect(batches.length).toBeGreaterThanOrEqual(1);
    const allIds = batches.flatMap((b) => b.lines.map((l) => l.id));
    expect(allIds).toEqual(["b1", "b2", "b3"]);
    // Oldest context (pageIndex 1) was pruned before pageIndex 2
    expect(batches[0]?.context.some((c) => c.pageIndex === 1)).toBe(false);
    // Unused glossary term "城" filtered out, matching terms kept in respective batches
    const b1Batch = batches.find((b) => b.lines.some((l) => l.id === "b1"));
    expect(b1Batch?.glossary.terms.map((t) => t.source)).toEqual(["ドラゴン"]);
  });
});

describe("router fallback and provenance isolation", () => {
  it("never sends unapproved cloud requests, switches at most once with consent, forbids vision/silent local-to-cloud fallback, and preserves per-destination responses", async () => {
    const localProv = makeProvider({ id: "local", model: "qwen-local" });
    const cloudProv = makeProvider({
      id: "cloud",
      route: "cloud",
      baseUrl: "https://api.openai.com/v1",
      model: "gpt-4.1-mini",
    });

    const settings: TranslationSettings = {
      primaryProviderId: "local",
      fallbackProviderId: "cloud",
      network: "local-only",
      quality: "balanced",
      prompt: "Translate naturally.",
    };

    const cloudCalls: string[] = [];
    const req = makeRequest();

    // local-only blocks fallback to cloud
    const blockedRes = await translateWithRouter(
      req,
      settings,
      new Map([
        [localProv.id, localProv],
        [cloudProv.id, cloudProv],
      ]),
      {
        network: "local-only",
        consents: [
          makeGrant(localProv),
          makeGrant(cloudProv, {
            allowFallbackFromProviderId: "local",
            fallbackTriggers: ["unavailable"],
          }),
        ],
        resolveCredential: () => null,
        fetchImpl: async (url) => {
          const s = String(url);
          if (s.includes("openai.com")) {
            cloudCalls.push(s);
          }
          // Return partial result (b2 missing)
          return jsonResponse(
            chatOkBody(JSON.stringify({ lines: [{ id: "b1", text: "Morning" }] })),
          );
        },
      },
    );
    expect(cloudCalls).toHaveLength(0);
    expect(blockedRes.switchedToFallback).toBe(false);
    expect(blockedRes.responses).toHaveLength(1);

    // Online mode WITH explicit fallback consent retries only failed b2 on cloud, returning separate responses per destination
    const consentedRes = await translateWithRouter(
      req,
      { ...settings, network: "online" },
      new Map([
        [localProv.id, localProv],
        [cloudProv.id, cloudProv],
      ]),
      {
        network: "online",
        consents: [
          makeGrant(localProv),
          makeGrant(cloudProv, {
            allowFallbackFromProviderId: "local",
            fallbackTriggers: ["unavailable", "error"],
          }),
        ],
        resolveCredential: () => "sk-cloud",
        fetchImpl: async (url) => {
          const s = String(url);
          if (s.includes("localhost")) {
            return jsonResponse(
              chatOkBody(JSON.stringify({ lines: [{ id: "b1", text: "Morning" }] })),
            );
          }
          cloudCalls.push(s);
          return jsonResponse(chatOkBody(JSON.stringify({ lines: [{ id: "b2", text: "Sorry" }] })));
        },
      },
    );

    expect(cloudCalls).toHaveLength(1);
    expect(consentedRes.switchedToFallback).toBe(true);
    expect(consentedRes.responses).toHaveLength(2);
    expect(consentedRes.responses[0]).toMatchObject({
      providerId: "local",
      model: "qwen-local",
      lines: [{ id: "b1", text: "Morning" }],
    });
    expect(consentedRes.responses[1]).toMatchObject({
      providerId: "cloud",
      model: "gpt-4.1-mini",
      lines: [{ id: "b2", text: "Sorry" }],
    });

    // Vision mode MUST never switch to fallback even with grant
    const visionPrimary = makeProvider({ id: "local-vis", mode: "vision" });
    const visionCloud = makeProvider({ ...cloudProv, mode: "vision" });
    let visionFallbackCalls = 0;
    const visionRes = await translateWithRouter(
      req,
      {
        ...settings,
        primaryProviderId: "local-vis",
        fallbackProviderId: "cloud",
        network: "online",
      },
      new Map([
        [visionPrimary.id, visionPrimary],
        [visionCloud.id, visionCloud],
      ]),
      {
        network: "online",
        visionImage: { mimeType: "image/png", base64: "AAAA" },
        consents: [
          makeGrant(visionPrimary, { allowVision: true }),
          makeGrant(visionCloud, {
            allowVision: true,
            allowFallbackFromProviderId: "local-vis",
            fallbackTriggers: ["unavailable", "error"],
          }),
        ],
        resolveCredential: () => "sk-cloud",
        fetchImpl: async (url) => {
          if (String(url).includes("openai.com")) {
            visionFallbackCalls += 1;
          }
          return jsonResponse(
            chatOkBody(JSON.stringify({ lines: [{ id: "b1", text: "Morning" }] })),
          );
        },
      },
    );
    expect(visionFallbackCalls).toBe(0);
    expect(visionRes.switchedToFallback).toBe(false);

    // Vision single-region transcript works when geometry is omitted, whereas multi-line flags review
    const singleRegionReq = makeRequest({ lines: [{ id: "b1", text: "おはよう" }] });
    const singleVis = await translatePageWithDiagnostics(singleRegionReq, visionPrimary, {
      network: "local-only",
      singleRegionMode: true,
      visionImage: { mimeType: "image/png", base64: "AAAA" },
      consents: [makeGrant(visionPrimary, { allowVision: true })],
      resolveCredential: () => null,
      fetchImpl: async () =>
        jsonResponse(chatOkBody(JSON.stringify({ lines: [{ id: "b1", text: "Morning" }] }))),
    });
    expect(singleVis.response.lines).toEqual([{ id: "b1", text: "Morning" }]);
    expect(singleVis.diagnostics.requiresGeometryReview).toBe(false);

    const multiVis = await translatePageWithDiagnostics(req, visionPrimary, {
      network: "local-only",
      singleRegionMode: false,
      visionImage: { mimeType: "image/png", base64: "AAAA" },
      consents: [makeGrant(visionPrimary, { allowVision: true })],
      resolveCredential: () => null,
      fetchImpl: async () =>
        jsonResponse(
          chatOkBody(
            JSON.stringify({
              lines: [
                { id: "b1", text: "Morning" },
                { id: "b2", text: "Sorry" },
              ],
            }),
          ),
        ),
    });
    expect(multiVis.diagnostics.requiresGeometryReview).toBe(true);

    // Local-to-cloud fallback is denied when allowFallbackFromProviderId is missing,
    // and fallback provider credentials must NOT be resolved when fallback is denied
    let unconsentedCloudCalls = 0;
    let deniedFallbackCredLookups = 0;
    const unconsentedFallback = await translateWithRouter(
      req,
      { ...settings, network: "online" },
      new Map([
        [localProv.id, localProv],
        [cloudProv.id, cloudProv],
      ]),
      {
        network: "online",
        consents: [makeGrant(localProv), makeGrant(cloudProv)],
        resolveCredential: (lookup) => {
          if (lookup.providerId === "cloud") {
            deniedFallbackCredLookups += 1;
          }
          return "sk-cloud";
        },
        fetchImpl: async (url) => {
          if (String(url).includes("openai.com")) {
            unconsentedCloudCalls += 1;
          }
          return jsonResponse(
            chatOkBody(JSON.stringify({ lines: [{ id: "b1", text: "Morning" }] })),
          );
        },
      },
    );
    expect(unconsentedCloudCalls).toBe(0);
    expect(deniedFallbackCredLookups).toBe(0);
    expect(unconsentedFallback.switchedToFallback).toBe(false);
  });

  it("parses array-part assistant content and classifies persistently empty lines as invalid", async () => {
    const provider = makeProvider();
    const req = makeRequest();

    const arrayContentRes = await translatePage(req, provider, {
      network: "local-only",
      consents: [makeGrant(provider)],
      resolveCredential: () => null,
      fetchImpl: async () =>
        jsonResponse({
          id: "chatcmpl-array",
          object: "chat.completion",
          model: provider.model,
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                content: [
                  {
                    type: "text",
                    text: JSON.stringify({
                      lines: [
                        { id: "b1", text: "Good morning" },
                        { id: "b2", text: "   " },
                      ],
                    }),
                  },
                ],
              },
              finish_reason: "stop",
            },
          ],
        }),
    });

    expect(arrayContentRes.lines).toEqual([{ id: "b1", text: "Good morning" }]);
    expect(arrayContentRes.failures).toEqual([{ id: "b2", code: "invalid" }]);
  });

  it("recovers full-page batches when LLMs return short ::suffix IDs, top-level JSON arrays, ID-keyed maps, or choke on json_object in auto mode", async () => {
    const provider = makeProvider({ jsonMode: "auto" });
    const req = makeRequest({
      lines: [
        { id: "page-abc123::b1", text: "おはよう" },
        { id: "page-abc123::b2", text: "ごめんね" },
      ],
    });

    // 1. Short ::suffix IDs in a top-level JSON array (still rejects unknown IDs)
    const suffixRes = await translatePageWithDiagnostics(req, provider, {
      network: "local-only",
      consents: [makeGrant(provider)],
      resolveCredential: () => null,
      fetchImpl: async () =>
        jsonResponse(
          chatOkBody(
            JSON.stringify([
              { id: "b1", text: "Good morning!" },
              { id: "b2", text: "Sorry!" },
              { id: "b99", text: "Unknown injected" },
            ]),
          ),
        ),
    });
    expect(suffixRes.diagnostics.totalAttempts).toBe(1);
    expect(suffixRes.diagnostics.unknownIds).toEqual(["b99"]);
    expect(suffixRes.response.lines).toEqual([
      { id: "page-abc123::b1", text: "Good morning!" },
      { id: "page-abc123::b2", text: "Sorry!" },
    ]);

    // 2. Object map keyed directly by requested IDs
    const mapRes = await translatePage(req, provider, {
      network: "local-only",
      consents: [makeGrant(provider)],
      resolveCredential: () => null,
      fetchImpl: async () =>
        jsonResponse(
          chatOkBody(
            JSON.stringify({
              "page-abc123::b1": "Morning!",
              "page-abc123::b2": "My bad!",
            }),
          ),
        ),
    });
    expect(mapRes.lines).toEqual([
      { id: "page-abc123::b1", text: "Morning!" },
      { id: "page-abc123::b2", text: "My bad!" },
    ]);

    // 3. Auto jsonMode strips response_format on retry when attempt 1 returns empty/invalid 200 content
    const seenBodies: Array<Record<string, unknown>> = [];
    const autoStripRes = await translatePage(req, provider, {
      network: "local-only",
      consents: [makeGrant(provider)],
      resolveCredential: () => null,
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        seenBodies.push(body);
        if (seenBodies.length === 1) {
          return jsonResponse(chatOkBody(""));
        }
        return jsonResponse(
          chatOkBody(
            JSON.stringify({
              lines: [
                { id: "page-abc123::b1", text: "Morning!" },
                { id: "page-abc123::b2", text: "Sorry!" },
              ],
            }),
          ),
        );
      },
    });
    expect(seenBodies).toHaveLength(2);
    expect(seenBodies[0]?.response_format).toEqual({ type: "json_object" });
    expect(seenBodies[1]?.response_format).toBeUndefined();
    expect(autoStripRes.lines).toHaveLength(2);
  });

  it("splits large failing full-page batches into sub-batches within attempt cap and parses alternate text fields / reasoning fallback", async () => {
    const provider = makeProvider({ jsonMode: "auto" });

    // 1. Alternate text key ("translation") and reasoning_content JSON fallback when content is empty
    const altReq = makeRequest({
      lines: [
        { id: "page-alt::b1", text: "설마." },
        { id: "page-alt::b2", text: "오늘?" },
      ],
    });
    const altRes = await translatePageWithDiagnostics(altReq, provider, {
      network: "local-only",
      consents: [makeGrant(provider)],
      resolveCredential: () => null,
      fetchImpl: async () =>
        jsonResponse({
          id: "chatcmpl-alt",
          object: "chat.completion",
          model: provider.model,
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                content: "",
                reasoning_content:
                  'Translating carefully.\n{"lines":[{"id":"b1","translation":"No way."},{"id":"b2","english":"Today?"}]}',
              },
              finish_reason: "stop",
            },
          ],
        }),
    });
    expect(altRes.diagnostics.totalAttempts).toBe(1);
    expect(altRes.response.lines).toEqual([
      { id: "page-alt::b1", text: "No way." },
      { id: "page-alt::b2", text: "Today?" },
    ]);

    // 2. Large 6-line full-page batch fails/truncates as 1 giant call, recovers via two 3-line halves
    const bigReq = makeRequest({
      lines: [
        { id: "page-big::b1", text: "하나" },
        { id: "page-big::b2", text: "둘" },
        { id: "page-big::b3", text: "셋" },
        { id: "page-big::b4", text: "넷" },
        { id: "page-big::b5", text: "다섯" },
        { id: "page-big::b6", text: "여섯" },
      ],
    });
    const batchSizes: number[] = [];
    const splitRes = await translatePageWithDiagnostics(bigReq, provider, {
      network: "local-only",
      consents: [makeGrant(provider)],
      resolveCredential: () => null,
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          messages: Array<{ role: string; content: string }>;
        };
        const userPayload = JSON.parse(
          body.messages.find((m) => m.role === "user")?.content ?? "{}",
        ) as { lines: Array<{ id: string; text: string }> };
        batchSizes.push(userPayload.lines.length);
        if (userPayload.lines.length > 3) {
          // Simulate model choking / returning truncated non-JSON when given too many lines at once
          return jsonResponse(
            chatOkBody("Sure, here are the translations...", { finishReason: "length" }),
          );
        }
        return jsonResponse(
          chatOkBody(
            JSON.stringify({
              lines: userPayload.lines.map((l) => ({ id: l.id, text: `EN:${l.text}` })),
            }),
          ),
        );
      },
    });
    expect(batchSizes).toEqual([6, 3, 3]);
    expect(splitRes.diagnostics.totalAttempts).toBe(3);
    expect(splitRes.response.failures).toEqual([]);
    expect(splitRes.response.lines).toHaveLength(6);
  });
});
