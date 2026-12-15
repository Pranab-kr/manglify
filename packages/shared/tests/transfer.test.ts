import { describe, expect, it } from "vitest";
import {
  exportRedactedTransferPayload,
  parseAndReviewTransferPayload,
  TransferValidationError,
} from "../src/ai/index.js";

describe("shared redacted settings and glossary transfer serializer", () => {
  it("exports versioned settings and glossaries while strictly stripping credentials, tokens, headers, history, and consents", () => {
    const rawJson = exportRedactedTransferPayload({
      settings: {
        primaryProviderId: "ollama",
        fallbackProviderId: "openai",
        network: "paired",
        quality: "balanced",
        prompt: "Keep honorifics intact.",
        promptVersion: "1.0.0",
        cacheEnabled: true,
        // Dirty runtime fields that must never survive export
        ...({
          history: [{ pageId: "secret-page" }],
          consents: { openai: { revoked: false } },
          rememberCredentials: true,
        } as Record<string, unknown>),
      },
      worker: {
        baseUrl: "http://127.0.0.1:8000",
        route: "loopback",
        pipelineVersion: "2.0.0",
        options: {
          sourceLang: "ja",
          readingDirection: "rtl",
          cleaning: "solid",
        },
        consentGranted: true,
        authToken: "worker-secret-token",
      },
      providers: {
        ollama: {
          id: "ollama",
          revision: 2,
          baseUrl: "http://localhost:11434/v1",
          model: "qwen2.5:7b",
          route: "loopback",
          mode: "text",
          jsonMode: "auto",
          timeoutMs: 30_000,
          maxConcurrency: 1,
          ...({ apiKey: "sk-must-not-export", headers: { Authorization: "Bearer x" } } as Record<
            string,
            unknown
          >),
        },
        openai: {
          id: "openai",
          revision: 1,
          baseUrl: "https://api.openai.com/v1",
          model: "gpt-4.1-mini",
          route: "cloud",
          mode: "text",
          jsonMode: "required",
          timeoutMs: 30_000,
          maxConcurrency: 2,
          ...({
            apiKey: "sk-live-secret-999",
            cookies: "session=abc",
          } as Record<string, unknown>),
        },
      },
      glossaries: [
        {
          seriesId: "blue-blade",
          tone: "casual",
          terms: [
            { source: "先輩", target: "Senpai", notes: "Keep suffix" },
            { source: "黒鉄", target: "Kurogane" },
          ],
        },
      ],
    });

    expect(rawJson).not.toContain("sk-must-not-export");
    expect(rawJson).not.toContain("sk-live-secret-999");
    expect(rawJson).not.toContain("worker-secret-token");
    expect(rawJson).not.toContain("consentGranted");
    expect(rawJson).not.toContain("secret-page");
    expect(rawJson).not.toContain("Authorization");
    expect(rawJson).not.toContain("cookies");
    expect(rawJson).not.toContain("rememberCredentials");

    const reviewed = parseAndReviewTransferPayload(rawJson);
    expect(reviewed.payload.version).toBe(1);
    expect(reviewed.payload.kind).toBe("manglify-settings-transfer");
    expect(reviewed.review.consentsReset).toBe(true);
    expect(reviewed.review.requiresExplicitConfirmation).toBe(true);
    expect(reviewed.review.network).toBe("paired");
    expect(reviewed.review.quality).toBe("balanced");
    expect(reviewed.review.glossaryCount).toBe(1);
    expect(reviewed.review.totalGlossaryTerms).toBe(2);
    expect(reviewed.review.destinations).toEqual([
      expect.objectContaining({
        role: "worker",
        origin: "http://127.0.0.1:8000",
        route: "loopback",
        requiresFreshConsent: true,
      }),
      expect.objectContaining({
        role: "primary-provider",
        id: "ollama",
        origin: "http://localhost:11434",
        model: "qwen2.5:7b",
        requiresFreshConsent: true,
      }),
      expect.objectContaining({
        role: "fallback-provider",
        id: "openai",
        origin: "https://api.openai.com",
        model: "gpt-4.1-mini",
        requiresFreshConsent: true,
      }),
    ]);
  });

  it("rejects embedded URL credentials during export", () => {
    expect(() =>
      exportRedactedTransferPayload({
        settings: {
          primaryProviderId: "custom",
          network: "online",
          quality: "balanced",
          prompt: "Translate.",
        },
        providers: {
          custom: {
            id: "custom",
            revision: 1,
            baseUrl: "https://user:pass@api.example.com/v1",
            model: "m1",
            route: "cloud",
            mode: "text",
            jsonMode: "auto",
            timeoutMs: 30_000,
            maxConcurrency: 1,
          },
        },
        glossaries: [],
      }),
    ).toThrow(/credential/i);
  });

  it("recursively rejects secrets, custom headers, consent grants, history, embedded URL credentials, and disallowed schemes on import", () => {
    const validBase = JSON.parse(
      exportRedactedTransferPayload({
        settings: {
          primaryProviderId: "ollama",
          network: "local-only",
          quality: "balanced",
          prompt: "Translate naturally.",
        },
        worker: {
          baseUrl: "http://127.0.0.1:8000",
          route: "loopback",
          pipelineVersion: "2.0.0",
          options: { sourceLang: "auto", readingDirection: "rtl", cleaning: "solid" },
        },
        providers: {
          ollama: {
            id: "ollama",
            revision: 1,
            baseUrl: "http://localhost:11434/v1",
            model: "qwen2.5:7b",
            route: "loopback",
            mode: "text",
            jsonMode: "auto",
            timeoutMs: 30_000,
            maxConcurrency: 1,
          },
        },
        glossaries: [],
      }),
    ) as Record<string, unknown>;

    interface MutableTransferShape {
      worker: Record<string, unknown>;
      providers: { ollama: Record<string, unknown> };
      consents?: Record<string, unknown>;
      history?: unknown[];
      extraInjectedProperty?: string;
    }

    const clone = () => structuredClone(validBase) as unknown as MutableTransferShape;

    const withNestedApiKey = clone();
    withNestedApiKey.providers.ollama.apiKey = "sk-injected";
    expect(() => parseAndReviewTransferPayload(JSON.stringify(withNestedApiKey))).toThrow(
      TransferValidationError,
    );

    const withHeaders = clone();
    withHeaders.providers.ollama.headers = { Authorization: "Bearer evil" };
    expect(() => parseAndReviewTransferPayload(JSON.stringify(withHeaders))).toThrow(/forbidden/i);

    const withWorkerToken = clone();
    withWorkerToken.worker.authToken = "tok-123";
    expect(() => parseAndReviewTransferPayload(JSON.stringify(withWorkerToken))).toThrow(
      /forbidden/i,
    );

    const withConsentGrant = clone();
    withConsentGrant.worker.consentGranted = true;
    expect(() => parseAndReviewTransferPayload(JSON.stringify(withConsentGrant))).toThrow(
      /forbidden/i,
    );

    const withConsents = clone();
    withConsents.consents = { ollama: { revoked: false } };
    expect(() => parseAndReviewTransferPayload(JSON.stringify(withConsents))).toThrow(/forbidden/i);

    const withHistory = clone();
    withHistory.history = [{ title: "private chapter" }];
    expect(() => parseAndReviewTransferPayload(JSON.stringify(withHistory))).toThrow(/forbidden/i);

    const withUrlCreds = clone();
    withUrlCreds.providers.ollama.baseUrl = "https://alice:secret@api.example.com/v1";
    expect(() => parseAndReviewTransferPayload(JSON.stringify(withUrlCreds))).toThrow(
      /credential/i,
    );

    const withFileScheme = clone();
    withFileScheme.worker.baseUrl = "file:///etc/passwd";
    expect(() => parseAndReviewTransferPayload(JSON.stringify(withFileScheme))).toThrow(
      /http|scheme|invalid/i,
    );

    const withJsScheme = clone();
    withJsScheme.providers.ollama.baseUrl = "javascript:alert(1)";
    expect(() => parseAndReviewTransferPayload(JSON.stringify(withJsScheme))).toThrow(
      /http|scheme|invalid/i,
    );

    const withForbiddenOptionalParam = clone();
    withForbiddenOptionalParam.providers.ollama.optionalParameters = {
      authorization: "Bearer x",
    };
    expect(() => parseAndReviewTransferPayload(JSON.stringify(withForbiddenOptionalParam))).toThrow(
      /forbidden/i,
    );

    const withUnknownField = clone();
    withUnknownField.extraInjectedProperty = "oops";
    expect(() => parseAndReviewTransferPayload(JSON.stringify(withUnknownField))).toThrow(
      TransferValidationError,
    );
  });

  it("rejects duplicate seriesIds in glossaries and unknown primary/fallback provider references", () => {
    const validBase = JSON.parse(
      exportRedactedTransferPayload({
        settings: {
          primaryProviderId: "ollama",
          network: "local-only",
          quality: "balanced",
          prompt: "Translate.",
        },
        providers: {
          ollama: {
            id: "ollama",
            revision: 1,
            baseUrl: "http://localhost:11434/v1",
            model: "qwen2.5:7b",
            route: "loopback",
            mode: "text",
            jsonMode: "auto",
            timeoutMs: 30_000,
            maxConcurrency: 1,
          },
        },
        glossaries: [
          { seriesId: "s1", terms: [{ source: "A", target: "B" }] },
          { seriesId: "s1", terms: [{ source: "C", target: "D" }] },
        ],
      }),
    );

    expect(() => parseAndReviewTransferPayload(JSON.stringify(validBase))).toThrow(/duplicate/i);

    const missingPrimary = JSON.parse(
      exportRedactedTransferPayload({
        settings: {
          primaryProviderId: "nonexistent",
          network: "local-only",
          quality: "balanced",
          prompt: "Translate.",
        },
        providers: {
          ollama: {
            id: "ollama",
            revision: 1,
            baseUrl: "http://localhost:11434/v1",
            model: "qwen2.5:7b",
            route: "loopback",
            mode: "text",
            jsonMode: "auto",
            timeoutMs: 30_000,
            maxConcurrency: 1,
          },
        },
        glossaries: [],
      }),
    );

    expect(() => parseAndReviewTransferPayload(JSON.stringify(missingPrimary))).toThrow(
      /primaryProviderId/i,
    );
  });
});
