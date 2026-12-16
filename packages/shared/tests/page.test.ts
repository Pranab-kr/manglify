import { describe, expect, it } from "vitest";
import type { ConsentGrant, ProviderClientContext, ProviderConfig } from "../src/ai/index.js";
import { buildOcrKey, MemoryCacheStore, sha256Hex } from "../src/cache/index.js";
import type { OcrPage } from "../src/contracts/index.js";
import {
  buildSourceRegionId,
  type PageJobProgress,
  type PagePipelineSettings,
  type PageSourceInput,
  retryRegion,
  translateSource,
} from "../src/pipeline/index.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function makeProvider(overrides: Partial<ProviderConfig> = {}): ProviderConfig {
  return {
    id: "prov-local",
    revision: 1,
    baseUrl: "http://127.0.0.1:11434/v1",
    model: "qwen2.5:7b",
    route: "loopback",
    mode: "text",
    jsonMode: "auto",
    timeoutMs: 5_000,
    maxConcurrency: 1,
    ...overrides,
  };
}

function makeConsent(
  provider: ProviderConfig,
  overrides: Partial<ConsentGrant> = {},
): ConsentGrant {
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

function makeOcrPage(
  bubbles: OcrPage["bubbles"],
  detectedLanguage: OcrPage["detectedLanguage"] = "ja",
): OcrPage {
  return {
    version: 1,
    width: 800,
    height: 1200,
    pipelineVersion: "2.0.0",
    detectedLanguage,
    bubbles,
    patches: [],
    timingMs: 42,
  };
}

function makeBubble(
  id: string,
  sourceText: string,
  x: number,
  y: number,
): OcrPage["bubbles"][number] {
  return {
    id,
    textBox: { x, y, width: 0.2, height: 0.1 },
    innerBox: { x, y, width: 0.2, height: 0.1 },
    kind: "speech",
    vertical: false,
    sourceText,
    confidence: 0.95,
    fillHex: "#FFFFFF",
  };
}

function makeSource(overrides: Partial<PageSourceInput> = {}): PageSourceInput {
  return {
    sourceId: "page-a",
    generation: 1,
    width: 800,
    height: 1200,
    imageBytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]),
    mimeType: "image/png",
    ...overrides,
  };
}

function makeSettings(
  fetchImpl: typeof fetch,
  overrides: Partial<PagePipelineSettings> = {},
): PagePipelineSettings {
  const provider = makeProvider();
  const consent = makeConsent(provider);
  const providerContext: ProviderClientContext = {
    network: "local-only",
    consents: [consent],
    resolveCredential: () => null,
    fetchImpl,
  };

  return {
    profileId: "default",
    ocrWorker: {
      baseUrl: "http://127.0.0.1:8000",
      route: "loopback",
      pipelineVersion: "2.0.0",
      options: {
        sourceLang: "auto",
        readingDirection: "rtl",
        cleaning: "solid",
      },
      consentGranted: true,
    },
    translation: {
      primaryProviderId: provider.id,
      network: "local-only",
      quality: "balanced",
      prompt: "Translate naturally.",
    },
    providers: { [provider.id]: provider },
    providerContext,
    cache: new MemoryCacheStore(),
    fetchImpl,
    ...overrides,
  };
}

function chatLinesResponse(lines: Array<{ id: string; text: string }>): Response {
  return jsonResponse({
    id: "chatcmpl-1",
    object: "chat.completion",
    model: "qwen2.5:7b",
    choices: [
      {
        index: 0,
        message: { role: "assistant", content: JSON.stringify({ lines }) },
        finish_reason: "stop",
      },
    ],
  });
}

describe("Page pipeline orchestration (translateSource)", () => {
  it("discards stale OCR reply when source generation changes mid-flight and lets newer source win", async () => {
    let activeGeneration = 1;
    const activeSourceId = "page-a";
    let releaseSlowOcr!: () => void;
    const slowOcrStarted = new Promise<void>((resolve) => {
      releaseSlowOcr = resolve;
    });
    let resolveSlowOcrFetch!: (res: Response) => void;
    const slowOcrResponsePromise = new Promise<Response>((resolve) => {
      resolveSlowOcrFetch = resolve;
    });

    const requestedTargets: string[] = [];
    let chatCalls = 0;

    const fakeFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      requestedTargets.push(url);
      if (url.includes("/api/v1/ocr")) {
        const body = init?.body as Uint8Array;
        // Generation 1 uses byte 0x01 at index 4; generation 2 uses 0x02
        if (body[4] === 1) {
          releaseSlowOcr();
          return await slowOcrResponsePromise;
        }
        return jsonResponse(makeOcrPage([makeBubble("b1", "新しいセリフ", 0.6, 0.2)]));
      }
      if (url.includes("/chat/completions")) {
        chatCalls += 1;
        const parsed = JSON.parse(String(init?.body)) as {
          messages: Array<{ role: string; content: string }>;
        };
        const envelope = JSON.parse(parsed.messages[1]?.content ?? "{}") as {
          lines: Array<{ id: string; text: string }>;
        };
        return chatLinesResponse(
          envelope.lines.map((l) => ({ id: l.id, text: `Translated:${l.text}` })),
        );
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const cache = new MemoryCacheStore();
    const settings = makeSettings(fakeFetch, { cache });

    const gen1Promise = translateSource(
      makeSource({
        sourceId: "page-a",
        generation: 1,
        imageBytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]),
        getCurrentState: () => ({ sourceId: activeSourceId, generation: activeGeneration }),
      }),
      settings,
    );

    await slowOcrStarted;
    // User replaces source while gen 1 OCR is in-flight
    activeGeneration = 2;

    const gen2Promise = translateSource(
      makeSource({
        sourceId: "page-a",
        generation: 2,
        imageBytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 2, 2, 3, 4]),
        getCurrentState: () => ({ sourceId: activeSourceId, generation: activeGeneration }),
      }),
      settings,
    );

    const gen2Result = await gen2Promise;
    expect(gen2Result.status).toBe("completed");
    expect(gen2Result.stale).toBe(false);
    expect(gen2Result.regions[0]?.translatedText).toBe("Translated:新しいセリフ");

    // Now resolve the stale generation 1 OCR reply
    resolveSlowOcrFetch(jsonResponse(makeOcrPage([makeBubble("b1", "古いセリフ", 0.1, 0.1)])));
    const gen1Result = await gen1Promise;

    expect(gen1Result.stale).toBe(true);
    expect(gen1Result.status).toBe("stale");
    // Stale generation 1 must NOT trigger translation or cache write
    expect(chatCalls).toBe(1);
    const gen1Digest = await sha256Hex(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]));
    const gen1Key = await buildOcrKey({
      profileId: "default",
      imageDigest: gen1Digest,
      options: settings.ocrWorker.options,
      pipelineVersion: "2.0.0",
    });
    expect(await cache.getOcr("default", gen1Key)).toBeNull();
  });

  it("aborts cleanly during translation via AbortSignal with no partial or stale cache writes", async () => {
    const controller = new AbortController();
    const stages: PageJobProgress["stage"][] = [];

    const fakeFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/api/v1/ocr")) {
        return jsonResponse(
          makeOcrPage([makeBubble("b1", "一行目", 0.6, 0.2), makeBubble("b2", "二行目", 0.2, 0.2)]),
        );
      }
      if (url.includes("/chat/completions")) {
        return await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new DOMException("Aborted", "AbortError"));
          });
          controller.abort();
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const cache = new MemoryCacheStore();
    const settings = makeSettings(fakeFetch, {
      cache,
      onProgress: (p) => stages.push(p.stage),
    });

    const result = await translateSource(makeSource(), settings, controller.signal);

    expect(result.status).toBe("cancelled");
    expect(result.originalPreserved).toBe(true);
    expect(stages).toContain("queued");
    expect(stages).toContain("recognizing");
    expect(stages).toContain("translating");
    expect(stages[stages.length - 1]).toBe("cancelled");
    for (const region of result.regions) {
      expect(region.translatedText).toBeUndefined();
      expect(region.status).toBe("cancelled");
    }
    const stats = await cache.stats("default");
    expect(stats.translationCount).toBe(0);
  });

  it("reuses cached OCR on OCR correction, invalidates translation key, preserves neighbors on single-region retry, and respects manual English edits", async () => {
    let ocrRequests = 0;
    let translationRequests = 0;
    const translatedPayloads: Array<Array<{ id: string; text: string }>> = [];
    let releaseLateTranslation!: (res: Response) => void;
    let markLateTranslationEntered!: () => void;
    const lateTranslationEntered = new Promise<void>((resolve) => {
      markLateTranslationEntered = resolve;
    });
    let holdSecondTranslation = false;

    const fakeFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/api/v1/ocr")) {
        ocrRequests += 1;
        return jsonResponse(
          makeOcrPage([
            makeBubble("b1", "誤認テキスト", 0.65, 0.15),
            makeBubble("b2", "隣のセリフ", 0.2, 0.2),
          ]),
        );
      }
      if (url.includes("/chat/completions")) {
        translationRequests += 1;
        const parsed = JSON.parse(String(init?.body)) as {
          messages: Array<{ role: string; content: string }>;
        };
        const envelope = JSON.parse(parsed.messages[1]?.content ?? "{}") as {
          lines: Array<{ id: string; text: string }>;
        };
        translatedPayloads.push(envelope.lines);
        if (holdSecondTranslation) {
          return await new Promise<Response>((resolve) => {
            releaseLateTranslation = resolve;
            markLateTranslationEntered();
          });
        }
        return chatLinesResponse(envelope.lines.map((l) => ({ id: l.id, text: `EN(${l.text})` })));
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const cache = new MemoryCacheStore();
    const settings = makeSettings(fakeFetch, { cache });
    const source = makeSource({ sourceId: "page-edit", generation: 1 });

    // Initial full translation
    const first = await translateSource(source, settings);
    expect(first.status).toBe("completed");
    expect(ocrRequests).toBe(1);
    expect(translationRequests).toBe(1);
    expect(first.regions).toHaveLength(2);

    const r1Id = buildSourceRegionId("page-edit", "b1");
    const r2Id = buildSourceRegionId("page-edit", "b2");
    expect(first.regions.find((r) => r.id === r1Id)?.translatedText).toBe("EN(誤認テキスト)");
    expect(first.regions.find((r) => r.id === r2Id)?.translatedText).toBe("EN(隣のセリフ)");

    // User corrects OCR on b1 and retries ONLY b1
    const retried = await retryRegion(
      {
        ...source,
        edits: [
          {
            regionId: r1Id,
            revision: 1,
            correctedSourceText: "正しいテキスト",
          },
        ],
      },
      settings,
      r1Id,
      first,
    );

    expect(retried.status).toBe("completed");
    // CRITICAL: zero second /api/v1/ocr request!
    expect(ocrRequests).toBe(1);
    expect(retried.ocrFromCache).toBe(true);
    expect(translationRequests).toBe(2);
    // Only r1Id was sent for translation
    expect(translatedPayloads[1]).toEqual([{ id: r1Id, text: "正しいテキスト" }]);
    expect(retried.regions.find((r) => r.id === r1Id)?.translatedText).toBe("EN(正しいテキスト)");
    // Neighboring region r2Id was preserved untouched
    expect(retried.regions.find((r) => r.id === r2Id)?.translatedText).toBe("EN(隣のセリフ)");
    expect(retried.translationKey).not.toBe(first.translationKey);

    // Manual English edit arrives while a background translation is in-flight
    holdSecondTranslation = true;
    const editRevisions = new Map<string, number>([[r1Id, 1]]);
    let manualEditDuringFlight = false;
    const backgroundPromise = translateSource(
      {
        ...source,
        edits: [
          {
            regionId: r1Id,
            revision: 1,
            correctedSourceText: "再翻訳テキスト",
          },
        ],
        getCurrentState: () => ({
          sourceId: "page-edit",
          generation: 1,
          editRevisions,
        }),
      },
      settings,
    );

    // Wait deterministically until fetch enters the held translation branch
    await lateTranslationEntered;
    editRevisions.set(r1Id, 2);
    manualEditDuringFlight = true;
    expect(manualEditDuringFlight).toBe(true);

    releaseLateTranslation(
      chatLinesResponse([
        { id: r1Id, text: "BACKGROUND_OVERWRITE" },
        { id: r2Id, text: "UPDATED_B2" },
      ]),
    );

    const afterManual = await backgroundPromise;
    const r1After = afterManual.regions.find((r) => r.id === r1Id);
    expect(r1After?.translatedText).not.toBe("BACKGROUND_OVERWRITE");
    expect(r1After?.manualEditRevision).toBe(2);

    // Explicit manual English edit in source.edits also overrides background reply
    holdSecondTranslation = false;
    const manualLocked = await translateSource(
      {
        ...source,
        edits: [
          {
            regionId: r1Id,
            revision: 3,
            correctedTranslation: "Hand-edited line!",
          },
        ],
      },
      settings,
    );
    expect(manualLocked.regions.find((r) => r.id === r1Id)?.translatedText).toBe(
      "Hand-edited line!",
    );
  });

  it("scopes worker region IDs by sourceId so colliding b1 across Page A and Page B never overwrite each other", async () => {
    const fakeFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/api/v1/ocr")) {
        const body = init?.body as Uint8Array;
        const text = body[4] === 10 ? "ページAのセリフ" : "ページBのセリフ";
        return jsonResponse(makeOcrPage([makeBubble("b1", text, 0.5, 0.2)]));
      }
      if (url.includes("/chat/completions")) {
        const parsed = JSON.parse(String(init?.body)) as {
          messages: Array<{ role: string; content: string }>;
        };
        const envelope = JSON.parse(parsed.messages[1]?.content ?? "{}") as {
          lines: Array<{ id: string; text: string }>;
        };
        return chatLinesResponse(
          envelope.lines.map((l) => ({ id: l.id, text: `${l.id}=>${l.text}` })),
        );
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const settings = makeSettings(fakeFetch);

    const [resA, resB] = await Promise.all([
      translateSource(
        makeSource({
          sourceId: "page-A",
          generation: 1,
          imageBytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 10, 0, 0, 1]),
        }),
        settings,
      ),
      translateSource(
        makeSource({
          sourceId: "page-B",
          generation: 1,
          imageBytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 20, 0, 0, 2]),
        }),
        settings,
      ),
    ]);

    expect(resA.regions[0]?.workerRegionId).toBe("b1");
    expect(resB.regions[0]?.workerRegionId).toBe("b1");
    expect(resA.regions[0]?.id).toBe("page-A::b1");
    expect(resB.regions[0]?.id).toBe("page-B::b1");
    expect(resA.regions[0]?.id).not.toBe(resB.regions[0]?.id);
    expect(resA.regions[0]?.translatedText).toBe("page-A::b1=>ページAのセリフ");
    expect(resB.regions[0]?.translatedText).toBe("page-B::b1=>ページBのセリフ");
  });

  it("sends ONLY selected crop bytes and maps crop boxes back to full source coordinates", async () => {
    const cropBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 99, 99]);
    const fullBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 1, 1, 1, 1, 1]);
    let sentOcrBytes: Uint8Array | null = null;

    const fakeFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/api/v1/ocr")) {
        sentOcrBytes = init?.body as Uint8Array;
        return jsonResponse(
          makeOcrPage([
            {
              id: "b1",
              textBox: { x: 0.25, y: 0.25, width: 0.5, height: 0.5 },
              innerBox: { x: 0.25, y: 0.25, width: 0.5, height: 0.5 },
              kind: "speech",
              vertical: false,
              sourceText: "クロップ",
              confidence: 0.9,
              fillHex: "#FFFFFF",
            },
          ]),
        );
      }
      if (url.includes("/chat/completions")) {
        const parsed = JSON.parse(String(init?.body)) as {
          messages: Array<{ role: string; content: string }>;
        };
        const envelope = JSON.parse(parsed.messages[1]?.content ?? "{}") as {
          lines: Array<{ id: string; text: string }>;
        };
        return chatLinesResponse(envelope.lines.map((l) => ({ id: l.id, text: "Cropped line" })));
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const settings = makeSettings(fakeFetch);
    const result = await translateSource(
      makeSource({
        imageBytes: fullBytes,
        selectedCrop: {
          boundsInSource: { x: 0.5, y: 0.4, width: 0.4, height: 0.4 },
          bytes: cropBytes,
          mimeType: "image/png",
        },
      }),
      settings,
    );

    expect(sentOcrBytes).toEqual(cropBytes);
    expect(result.status).toBe("completed");
    expect(result.regions[0]?.textBox.x).toBeCloseTo(0.6, 6);
    expect(result.regions[0]?.textBox.y).toBeCloseTo(0.5, 6);
    expect(result.regions[0]?.textBox.width).toBeCloseTo(0.2, 6);
    expect(result.regions[0]?.textBox.height).toBeCloseTo(0.2, 6);

    // Distinct crop bytes with the same full-page source.imageDigest must produce distinct OCR keys
    const cropBytes2 = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 77, 77]);
    const resCrop1 = await translateSource(
      makeSource({
        imageBytes: fullBytes,
        imageDigest: "full-page-digest-constant",
        selectedCrop: {
          boundsInSource: { x: 0.5, y: 0.4, width: 0.4, height: 0.4 },
          bytes: cropBytes,
          mimeType: "image/png",
        },
      }),
      settings,
    );
    const resCrop2 = await translateSource(
      makeSource({
        imageBytes: fullBytes,
        imageDigest: "full-page-digest-constant",
        selectedCrop: {
          boundsInSource: { x: 0.5, y: 0.4, width: 0.4, height: 0.4 },
          bytes: cropBytes2,
          mimeType: "image/png",
        },
      }),
      settings,
    );
    expect(resCrop1.ocrKey).not.toBe(resCrop2.ocrKey);
  });

  it("enforces OCR and translation consent: disabling either leaves originals visible and makes ZERO outbound requests", async () => {
    let outboundRequests = 0;
    const fakeFetch: typeof fetch = async () => {
      outboundRequests += 1;
      return jsonResponse(makeOcrPage([makeBubble("b1", "こんにちは", 0.5, 0.2)]));
    };

    // Case 1: OCR consent disabled
    const noOcrConsentSettings = makeSettings(fakeFetch);
    noOcrConsentSettings.ocrWorker.consentGranted = false;

    const ocrDenied = await translateSource(makeSource(), noOcrConsentSettings);
    expect(ocrDenied.status).toBe("failed");
    expect(ocrDenied.originalPreserved).toBe(true);
    expect(ocrDenied.error?.stage).toBe("policy");
    expect(outboundRequests).toBe(0);

    // Case 2: OCR consent enabled (cached OCR exists), translation consent revoked
    const cache = new MemoryCacheStore();
    const imageBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 5, 5, 5]);
    const digest = await sha256Hex(imageBytes);
    const provider = makeProvider();
    const ocrOptions = {
      sourceLang: "auto" as const,
      readingDirection: "rtl" as const,
      cleaning: "solid" as const,
    };
    const ocrKey = await buildOcrKey({
      profileId: "default",
      imageDigest: digest,
      options: ocrOptions,
      pipelineVersion: "2.0.0",
    });
    await cache.putOcr("default", ocrKey, makeOcrPage([makeBubble("b1", "こんにちは", 0.5, 0.2)]));

    const revokedConsentSettings = makeSettings(fakeFetch, {
      cache,
      providerContext: {
        network: "local-only",
        consents: [makeConsent(provider, { revoked: true })],
        resolveCredential: () => null,
        fetchImpl: fakeFetch,
      },
    });

    const trDenied = await translateSource(makeSource({ imageBytes }), revokedConsentSettings);
    expect(trDenied.status).toBe("failed");
    expect(trDenied.originalPreserved).toBe(true);
    expect(trDenied.error?.stage).toBe("policy");
    expect(outboundRequests).toBe(0);
    for (const region of trDenied.regions) {
      expect(region.translatedText).toBeUndefined();
      expect(region.status).toBe("untranslated");
    }
  });

  it("retries transient OCR worker HTTP 429 (queue_full) responses with backoff before failing", async () => {
    let ocrAttempts = 0;
    const fakeFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("/api/v1/ocr")) {
        ocrAttempts += 1;
        if (ocrAttempts <= 2) {
          return new Response(
            JSON.stringify({
              version: 1,
              code: "queue_full",
              message: "Worker queue is full.",
              retryable: true,
            }),
            { status: 429, headers: { "content-type": "application/json", "retry-after": "0" } },
          );
        }
        return jsonResponse(makeOcrPage([makeBubble("b1", "안녕", 0.3, 0.2)]));
      }
      if (url.includes("/v1/chat/completions")) {
        return chatLinesResponse([{ id: "page-429::b1", text: "Hi there" }]);
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const res = await translateSource(
      makeSource({ sourceId: "page-429" }),
      makeSettings(fakeFetch),
    );
    expect(res.status).toBe("completed");
    expect(ocrAttempts).toBe(3);
    expect(res.regions[0]?.translatedText).toBe("Hi there");
  });
});
