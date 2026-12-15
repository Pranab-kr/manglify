import { describe, expect, it } from "vitest";
import {
  type ConsentGrant,
  DirectVisionError,
  type ProviderCapabilities,
  type ProviderClientContext,
  type ProviderConfig,
  ProviderPolicyError,
  translateWithDirectVision,
} from "../src/ai/index.js";
import type { TranslatePageRequest } from "../src/contracts/index.js";

// Valid 1x1 PNG
const PNG_1X1_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function makeVisionProvider(overrides: Partial<ProviderConfig> = {}): ProviderConfig {
  return {
    id: "vision-cloud",
    revision: 1,
    baseUrl: "https://api.openai.com/v1",
    model: "gpt-4.1-mini",
    route: "cloud",
    mode: "vision",
    jsonMode: "required",
    timeoutMs: 5_000,
    maxConcurrency: 1,
    ...overrides,
  };
}

function makeVerifiedCaps(provider: ProviderConfig): ProviderCapabilities {
  return {
    origin: new URL(provider.baseUrl).origin,
    model: provider.model,
    text: "verified",
    imageInput: "verified",
    structuredJson: "verified",
    tokenLimits: "unknown",
    optionalParameters: {},
  };
}

function makeVisionConsent(
  provider: ProviderConfig,
  overrides: Partial<ConsentGrant> = {},
): ConsentGrant {
  return {
    providerId: provider.id,
    origin: new URL(provider.baseUrl).origin,
    route: provider.route,
    allowVision: true,
    revoked: false,
    grantedAt: 1_700_000_000_000,
    ...overrides,
  };
}

function makeRequest(lineIds: string[] = ["b1", "b2"]): TranslatePageRequest {
  return {
    pageId: "page-vis-1",
    sourceLang: "ja",
    targetLang: "en",
    readingDirection: "rtl",
    lines: lineIds.map((id) => ({ id, text: "" })),
    glossary: { seriesId: "s1", terms: [] },
    context: [],
  };
}

describe("Experimental direct vision translation (ai/vision.ts)", () => {
  it("requires explicit destination approval and separate allowVision: true consent", async () => {
    let calls = 0;
    const provider = makeVisionProvider();
    const ctx: ProviderClientContext = {
      network: "online",
      consents: [makeVisionConsent(provider, { allowVision: false })],
      resolveCredential: () => "sk-test",
      fetchImpl: async () => {
        calls += 1;
        return jsonResponse({});
      },
    };

    await expect(
      translateWithDirectVision(
        makeRequest(["b1"]),
        provider,
        ctx,
        { mimeType: "image/png", base64: PNG_1X1_BASE64 },
        { capabilities: makeVerifiedCaps(provider), singleRegionMode: true },
      ),
    ).rejects.toThrowError(ProviderPolicyError);
    expect(calls).toBe(0);
  });

  it("requires verified imageInput capability before sending any image bytes", async () => {
    let calls = 0;
    const provider = makeVisionProvider();
    const ctx: ProviderClientContext = {
      network: "online",
      consents: [makeVisionConsent(provider)],
      resolveCredential: () => "sk-test",
      fetchImpl: async () => {
        calls += 1;
        return jsonResponse({});
      },
    };

    await expect(
      translateWithDirectVision(
        makeRequest(["b1"]),
        provider,
        ctx,
        { mimeType: "image/png", base64: PNG_1X1_BASE64 },
        {
          capabilities: { ...makeVerifiedCaps(provider), imageInput: "unknown" },
          singleRegionMode: true,
        },
      ),
    ).rejects.toThrowError(DirectVisionError);
    expect(calls).toBe(0);
  });

  it("enforces bounded request byte and pixel size before sending", async () => {
    let calls = 0;
    const provider = makeVisionProvider();
    const ctx: ProviderClientContext = {
      network: "online",
      consents: [makeVisionConsent(provider)],
      resolveCredential: () => "sk-test",
      fetchImpl: async () => {
        calls += 1;
        return jsonResponse({});
      },
    };

    await expect(
      translateWithDirectVision(
        makeRequest(["b1"]),
        provider,
        ctx,
        { mimeType: "image/png", base64: PNG_1X1_BASE64 },
        {
          capabilities: makeVerifiedCaps(provider),
          maxBytes: 10, // smaller than 1x1 PNG bytes (~67B)
          singleRegionMode: true,
        },
      ),
    ).rejects.toThrowError(DirectVisionError);
    expect(calls).toBe(0);

    await expect(
      translateWithDirectVision(
        makeRequest(["b1"]),
        provider,
        ctx,
        { mimeType: "image/png", base64: PNG_1X1_BASE64, width: 8000, height: 8000 },
        {
          capabilities: makeVerifiedCaps(provider),
          maxPixels: 32_000_000,
          singleRegionMode: true,
        },
      ),
    ).rejects.toThrowError(DirectVisionError);
    expect(calls).toBe(0);
  });

  it("rejects off-page/invalid normalized geometry, maps valid crop boxes to source space, and marks experimental: true", async () => {
    const provider = makeVisionProvider();
    const ctx: ProviderClientContext = {
      network: "online",
      consents: [makeVisionConsent(provider)],
      resolveCredential: () => "sk-test",
      fetchImpl: async () =>
        jsonResponse({
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                content: JSON.stringify({
                  lines: [
                    { id: "b1", text: "Valid crop box" },
                    { id: "b2", text: "Off-page bad box" },
                  ],
                  boxes: [
                    { id: "b1", box: { x: 0.25, y: 0.5, width: 0.5, height: 0.25 } },
                    { id: "b2", box: { x: 0.85, y: -0.1, width: 0.4, height: 0.2 } },
                  ],
                }),
              },
              finish_reason: "stop",
            },
          ],
        }),
    };

    const res = await translateWithDirectVision(
      makeRequest(["b1", "b2"]),
      provider,
      ctx,
      { mimeType: "image/png", base64: PNG_1X1_BASE64 },
      {
        capabilities: makeVerifiedCaps(provider),
        cropBoundsInSource: { x: 0.4, y: 0.2, width: 0.5, height: 0.6 },
        singleRegionMode: false,
      },
    );

    expect(res.experimental).toBe(true);
    expect(res.fallbackDisabled).toBe(true);
    expect(res.rejectedGeometryIds).toEqual(["b2"]);
    expect(res.requiresGeometryReview).toBe(true);

    const b1 = res.regions.find((r) => r.id === "b1");
    expect(b1?.geometryStatus).toBe("valid");
    expect(b1?.box?.x).toBeCloseTo(0.4 + 0.25 * 0.5, 6);
    expect(b1?.box?.y).toBeCloseTo(0.2 + 0.5 * 0.6, 6);

    const b2 = res.regions.find((r) => r.id === "b2");
    expect(b2?.geometryStatus).toBe("invalid_rejected");
    expect(b2?.box).toBeUndefined();
    expect(b2?.renderMode).toBe("review_required");

    // Also reject off-page boxes when returned inside content-part arrays wrapped in prose
    const arrayCtx: ProviderClientContext = {
      ...ctx,
      fetchImpl: async () =>
        jsonResponse({
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                content: [
                  {
                    type: "text",
                    text: `Here is the result:\n${JSON.stringify({
                      lines: [{ id: "b1", text: "Wrapped text" }],
                      boxes: [{ id: "b1", box: { x: 0.9, y: 0.9, width: 0.5, height: 0.5 } }],
                    })}`,
                  },
                ],
              },
              finish_reason: "stop",
            },
          ],
        }),
    };
    const wrappedRes = await translateWithDirectVision(
      makeRequest(["b1"]),
      provider,
      arrayCtx,
      { mimeType: "image/png", base64: PNG_1X1_BASE64 },
      { capabilities: makeVerifiedCaps(provider), singleRegionMode: false },
    );
    expect(wrappedRes.rejectedGeometryIds).toEqual(["b1"]);
    expect(wrappedRes.regions[0]?.geometryStatus).toBe("invalid_rejected");
    expect(wrappedRes.requiresGeometryReview).toBe(true);
  });

  it("falls back cleanly to transcript in single-region mode when geometry is absent and flags full-page missing boxes", async () => {
    const provider = makeVisionProvider();
    const ctx: ProviderClientContext = {
      network: "online",
      consents: [makeVisionConsent(provider)],
      resolveCredential: () => "sk-test",
      fetchImpl: async () =>
        jsonResponse({
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                content: JSON.stringify({
                  lines: [{ id: "b1", text: "Single bubble transcript" }],
                }),
              },
              finish_reason: "stop",
            },
          ],
        }),
    };

    const singleRes = await translateWithDirectVision(
      makeRequest(["b1"]),
      provider,
      ctx,
      { mimeType: "image/png", base64: PNG_1X1_BASE64 },
      { capabilities: makeVerifiedCaps(provider), singleRegionMode: true },
    );

    expect(singleRes.experimental).toBe(true);
    expect(singleRes.transcriptFallback).toBe(true);
    expect(singleRes.requiresGeometryReview).toBe(false);
    expect(singleRes.regions[0]?.renderMode).toBe("transcript");
    expect(singleRes.regions[0]?.text).toBe("Single bubble transcript");

    const fullRes = await translateWithDirectVision(
      makeRequest(["b1"]),
      provider,
      ctx,
      { mimeType: "image/png", base64: PNG_1X1_BASE64 },
      { capabilities: makeVerifiedCaps(provider), singleRegionMode: false },
    );
    expect(fullRes.transcriptFallback).toBe(false);
    expect(fullRes.requiresGeometryReview).toBe(true);
    expect(fullRes.regions[0]?.renderMode).toBe("review_required");
  });

  it("never automatically forwards images to a fallback provider when vision fails", async () => {
    const provider = makeVisionProvider();
    const calledOrigins: string[] = [];

    const ctx: ProviderClientContext & { fallbackProviderId?: string } = {
      network: "online",
      fallbackProviderId: "backup-cloud",
      consents: [makeVisionConsent(provider)],
      resolveCredential: () => "sk-test",
      fetchImpl: async (input) => {
        calledOrigins.push(new URL(typeof input === "string" ? input : input.toString()).origin);
        return jsonResponse({ error: "unavailable" }, 503);
      },
      sleep: async () => undefined,
    };

    const res = await translateWithDirectVision(
      makeRequest(["b1"]),
      provider,
      ctx,
      { mimeType: "image/png", base64: PNG_1X1_BASE64 },
      { capabilities: makeVerifiedCaps(provider), singleRegionMode: true },
    );

    expect(res.experimental).toBe(true);
    expect(res.fallbackDisabled).toBe(true);
    expect(res.response.failures).toEqual([{ id: "b1", code: "unavailable" }]);
    // Every outbound attempt went ONLY to the primary approved origin
    expect(new Set(calledOrigins)).toEqual(new Set(["https://api.openai.com"]));
  });
});
