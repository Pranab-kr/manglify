import {
  type Line,
  type TranslatePageRequest,
  type TranslatePageResponse,
  type TranslationFailure,
  validateTranslationCoverage,
} from "../contracts/index.js";
import { parseProviderChatResponse } from "./parser.js";
import {
  authorizeProviderRequest,
  ProviderPolicyError,
  validateOptionalParameters,
  verifyProviderPolicy,
} from "./policy.js";
import {
  buildTranslationMessages,
  DEFAULT_TRANSLATION_PROMPT,
  planTranslationBatches,
} from "./prompts.js";
import type {
  FetchLike,
  FetchModelsResult,
  ProviderCapabilities,
  ProviderClientContext,
  ProviderConfig,
  ProviderCooldownTracker,
  ProviderErrorCategory,
  SyntheticConnectionPreview,
  TestConnectionOptions,
  TestConnectionResult,
  TokenUsageEstimate,
  TranslatePageDiagnosticsResult,
} from "./types.js";

const MAX_ATTEMPTS_PER_BATCH = 4;
const MAX_TRANSIENT_RETRIES = 2;
const MAX_INLINE_COOLDOWN_WAIT_MS = 10_000;

export function createProviderCooldownTracker(): ProviderCooldownTracker {
  const untilByOrigin = new Map<string, number>();
  return {
    getCooldownUntil(origin: string): number {
      return untilByOrigin.get(origin) ?? 0;
    },
    setCooldownUntil(origin: string, untilMs: number): void {
      const prev = untilByOrigin.get(origin) ?? 0;
      if (untilMs > prev) {
        untilByOrigin.set(origin, untilMs);
      }
    },
    clear(origin?: string): void {
      if (origin === undefined) {
        untilByOrigin.clear();
      } else {
        untilByOrigin.delete(origin);
      }
    },
  };
}

const SYNTHETIC_1X1_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

function getFetch(context: ProviderClientContext): FetchLike {
  if (context.fetchImpl) {
    return context.fetchImpl;
  }
  if (typeof globalThis.fetch === "function") {
    return globalThis.fetch.bind(globalThis);
  }
  throw new Error("No fetch implementation available.");
}

async function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    throw new ProviderPolicyError("aborted", "Aborted while waiting to retry.");
  }
  if (ms <= 0) {
    return;
  }
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new ProviderPolicyError("aborted", "Aborted while waiting to retry."));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function buildAuthHeaders(apiKey: string | null): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: "application/json",
  };
  if (apiKey !== null && apiKey.length > 0) {
    headers.Authorization = `Bearer ${apiKey}`;
  }
  return headers;
}

function combineAbortSignals(
  callerSignal: AbortSignal | undefined,
  timeoutMs: number,
): { signal: AbortSignal; cleanup: () => void; didTimeout: () => boolean } {
  const controller = new AbortController();
  let timedOut = false;

  const onCallerAbort = (): void => {
    controller.abort(callerSignal?.reason);
  };

  if (callerSignal?.aborted) {
    controller.abort(callerSignal.reason);
  } else if (callerSignal) {
    callerSignal.addEventListener("abort", onCallerAbort, { once: true });
  }

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error("Provider request timed out."));
  }, timeoutMs);

  return {
    signal: controller.signal,
    didTimeout: () => timedOut,
    cleanup: () => {
      clearTimeout(timer);
      callerSignal?.removeEventListener("abort", onCallerAbort);
    },
  };
}

function parseRetryAfterMs(response: Response, nowMs: number, attemptIndex: number): number {
  const raw = response.headers.get("retry-after");
  if (raw) {
    const trimmed = raw.trim();
    if (/^\d+$/.test(trimmed)) {
      return Math.max(0, Number(trimmed) * 1000);
    }
    const parsedDate = Date.parse(trimmed);
    if (!Number.isNaN(parsedDate)) {
      return Math.max(0, parsedDate - nowMs);
    }
  }
  return 250 * 2 ** attemptIndex;
}

function extractRejectedParameterName(
  errorBodyText: string,
  activeOptionalKeys: readonly string[],
): { rejectedParam: string | null; rejectedResponseFormat: boolean } {
  const lower = errorBodyText.toLowerCase();
  const rejectedResponseFormat = lower.includes("response_format");
  for (const key of activeOptionalKeys) {
    if (lower.includes(key.toLowerCase())) {
      return { rejectedParam: key, rejectedResponseFormat };
    }
  }
  return { rejectedParam: null, rejectedResponseFormat };
}

function createChatRequestBody(
  provider: ProviderConfig,
  request: TranslatePageRequest,
  context: ProviderClientContext,
  activeOptionalParams: Record<string, string | number | boolean>,
  includeResponseFormat: boolean,
): Record<string, unknown> {
  const messages = buildTranslationMessages(request, {
    prompt: context.prompt,
    mode: provider.mode,
    visionImage: context.visionImage,
  });

  return {
    model: provider.model,
    messages,
    ...(provider.temperature !== undefined ? { temperature: provider.temperature } : {}),
    ...(provider.maxOutputTokens !== undefined ? { max_tokens: provider.maxOutputTokens } : {}),
    ...(includeResponseFormat ? { response_format: { type: "json_object" } } : {}),
    ...activeOptionalParams,
  };
}

export async function fetchModels(
  provider: ProviderConfig,
  context: ProviderClientContext,
): Promise<FetchModelsResult> {
  const auth = await authorizeProviderRequest(provider, context, "models");
  const fetchImpl = getFetch(context);
  const { signal, cleanup } = combineAbortSignals(context.signal, provider.timeoutMs);

  try {
    const response = await fetchImpl(auth.urls.modelsUrl, {
      method: "GET",
      headers: buildAuthHeaders(auth.apiKey),
      redirect: "error",
      signal,
    });

    if (!response.ok) {
      return {
        ok: false,
        origin: auth.urls.origin,
        modelsUrl: auth.urls.modelsUrl,
        models: [],
        allowManualEntry: true,
        error: `Model discovery returned HTTP ${response.status}.`,
      };
    }

    const payload = (await response.json()) as unknown;
    const rawList =
      payload && typeof payload === "object"
        ? ((payload as { data?: unknown; models?: unknown }).data ??
          (payload as { models?: unknown }).models)
        : null;

    if (!Array.isArray(rawList)) {
      return {
        ok: false,
        origin: auth.urls.origin,
        modelsUrl: auth.urls.modelsUrl,
        models: [],
        allowManualEntry: true,
        error: "Model discovery payload lacked a model array; manual entry required.",
      };
    }

    const models: string[] = [];
    const seen = new Set<string>();
    for (const entry of rawList) {
      const id =
        typeof entry === "string"
          ? entry
          : entry && typeof entry === "object" && typeof (entry as { id?: unknown }).id === "string"
            ? (entry as { id: string }).id
            : null;
      if (id && id.trim().length > 0 && !seen.has(id)) {
        seen.add(id);
        models.push(id);
      }
    }

    return {
      ok: true,
      origin: auth.urls.origin,
      modelsUrl: auth.urls.modelsUrl,
      models,
      allowManualEntry: true,
    };
  } catch (err) {
    if (context.signal?.aborted) {
      throw new ProviderPolicyError("aborted", "Model discovery aborted.");
    }
    return {
      ok: false,
      origin: auth.urls.origin,
      modelsUrl: auth.urls.modelsUrl,
      models: [],
      allowManualEntry: true,
      error: err instanceof Error ? err.message : "Model discovery failed.",
    };
  } finally {
    cleanup();
  }
}

export async function buildSyntheticTestPreview(
  provider: ProviderConfig,
  context: ProviderClientContext,
  options: TestConnectionOptions = {},
): Promise<SyntheticConnectionPreview> {
  const probeVision = options.probeVision ?? false;
  const policy = verifyProviderPolicy(provider, context, probeVision ? "vision" : "test");
  const optionalParams = validateOptionalParameters(provider.optionalParameters);

  const syntheticRequest: TranslatePageRequest = {
    pageId: "synthetic-connection-probe",
    sourceLang: "ja",
    targetLang: "en",
    readingDirection: "rtl",
    lines: [{ id: "probe-1", text: "こんにちは" }],
    glossary: { seriesId: "probe", terms: [] },
    context: [],
  };

  const visionImage = probeVision
    ? (options.syntheticVisionImage ?? { mimeType: "image/png", base64: SYNTHETIC_1X1_PNG_BASE64 })
    : undefined;

  const messages = buildTranslationMessages(syntheticRequest, {
    prompt: DEFAULT_TRANSLATION_PROMPT,
    mode: probeVision ? "vision" : "text",
    visionImage,
  });

  const payload: Record<string, unknown> = {
    model: provider.model,
    messages,
    ...(provider.jsonMode !== "off" ? { response_format: { type: "json_object" } } : {}),
    ...optionalParams,
  };

  return {
    origin: policy.urls.origin,
    endpointUrl: policy.urls.chatCompletionsUrl,
    model: provider.model,
    mode: probeVision ? "vision" : "text",
    payload,
  };
}

export async function testConnection(
  provider: ProviderConfig,
  context: ProviderClientContext,
  options: TestConnectionOptions = {},
): Promise<TestConnectionResult> {
  const probeVision = options.probeVision ?? false;
  const preview = await buildSyntheticTestPreview(provider, context, options);

  const baseCapabilities: ProviderCapabilities = {
    origin: preview.origin,
    model: preview.model,
    text: "unknown",
    imageInput: "unknown",
    structuredJson: "unknown",
    tokenLimits:
      provider.maxInputTokens !== undefined || provider.maxOutputTokens !== undefined
        ? {
            ...(provider.maxInputTokens !== undefined
              ? { maxInputTokens: provider.maxInputTokens }
              : {}),
            ...(provider.maxOutputTokens !== undefined
              ? { maxOutputTokens: provider.maxOutputTokens }
              : {}),
          }
        : "unknown",
    optionalParameters: Object.fromEntries(
      Object.keys(provider.optionalParameters ?? {}).map((k) => [k, "unknown" as const]),
    ),
  };

  const baseUsage: TokenUsageEstimate = { costEstimate: "unavailable" };

  if (options.previewOnly) {
    return {
      ok: true,
      origin: preview.origin,
      endpointUrl: preview.endpointUrl,
      model: preview.model,
      preview,
      capabilities: baseCapabilities,
      usage: baseUsage,
    };
  }

  const auth = await authorizeProviderRequest(provider, context, probeVision ? "vision" : "test");
  const fetchImpl = getFetch(context);
  const { signal, cleanup, didTimeout } = combineAbortSignals(context.signal, provider.timeoutMs);

  try {
    const response = await fetchImpl(preview.endpointUrl, {
      method: "POST",
      headers: {
        ...buildAuthHeaders(auth.apiKey),
        "Content-Type": "application/json",
      },
      body: JSON.stringify(preview.payload),
      redirect: "error",
      signal,
    });

    if (!response.ok) {
      const errorCategory: ProviderErrorCategory =
        response.status === 401 || response.status === 403
          ? "auth"
          : response.status === 429
            ? "rate_limit"
            : "unavailable";
      return {
        ok: false,
        origin: preview.origin,
        endpointUrl: preview.endpointUrl,
        model: preview.model,
        preview,
        capabilities: baseCapabilities,
        usage: baseUsage,
        errorCategory,
        error: `Connection probe failed with HTTP ${response.status}.`,
      };
    }

    const body = (await response.json()) as unknown;
    const parsed = parseProviderChatResponse(body, [{ id: "probe-1", text: "こんにちは" }], {
      mode: probeVision ? "vision" : "text",
      singleRegionMode: true,
    });

    const capabilities: ProviderCapabilities = {
      ...baseCapabilities,
      text: parsed.verifiedLines.length === 1 ? "verified" : "unsupported",
      imageInput: probeVision
        ? parsed.verifiedLines.length === 1
          ? "verified"
          : "unsupported"
        : "unknown",
      structuredJson: parsed.verifiedLines.length === 1 ? "verified" : "unknown",
      optionalParameters: Object.fromEntries(
        Object.keys(provider.optionalParameters ?? {}).map((k) => [
          k,
          parsed.verifiedLines.length === 1 ? ("verified" as const) : ("unknown" as const),
        ]),
      ),
    };

    const usage: TokenUsageEstimate = {
      ...(parsed.usage.promptTokens !== undefined
        ? { promptTokens: parsed.usage.promptTokens }
        : {}),
      ...(parsed.usage.completionTokens !== undefined
        ? { completionTokens: parsed.usage.completionTokens }
        : {}),
      ...(parsed.usage.totalTokens !== undefined ? { totalTokens: parsed.usage.totalTokens } : {}),
      costEstimate: "unavailable",
    };

    return {
      ok: parsed.verifiedLines.length === 1 && !parsed.refused,
      origin: preview.origin,
      endpointUrl: preview.endpointUrl,
      model: preview.model,
      preview,
      capabilities,
      usage,
      ...(parsed.refused
        ? { errorCategory: "refused" as const, error: "Provider refused probe." }
        : {}),
    };
  } catch (err) {
    if (context.signal?.aborted) {
      throw new ProviderPolicyError("aborted", "Connection test aborted.");
    }
    return {
      ok: false,
      origin: preview.origin,
      endpointUrl: preview.endpointUrl,
      model: preview.model,
      preview,
      capabilities: baseCapabilities,
      usage: baseUsage,
      errorCategory: didTimeout() ? "timeout" : "network",
      error: err instanceof Error ? err.message : "Connection probe failed.",
    };
  } finally {
    cleanup();
  }
}

export async function translatePageWithDiagnostics(
  request: TranslatePageRequest,
  provider: ProviderConfig,
  context: ProviderClientContext,
  signalArg?: AbortSignal,
): Promise<TranslatePageDiagnosticsResult> {
  const signal = signalArg ?? context.signal;
  const operation = provider.mode === "vision" ? "vision" : "text";
  const nowFn = context.now ?? Date.now;
  const sleepFn = context.sleep ?? defaultSleep;
  const fetchImpl = getFetch(context);

  // Initial policy/consent verification before planning or reading credentials
  verifyProviderPolicy(provider, context, operation, signal);

  if (request.lines.length === 0) {
    const emptyResponse = validateTranslationCoverage(request, {
      lines: [],
      failures: [],
      providerId: provider.id,
      model: provider.model,
    });
    return {
      response: emptyResponse,
      diagnostics: {
        totalAttempts: 0,
        batchCount: 0,
        unknownIds: [],
        duplicateIds: [],
        emptyLineIds: [],
        truncatedResponses: 0,
        strippedOptionalParameters: [],
        requiresGeometryReview: false,
        usage: { costEstimate: "unavailable" },
      },
    };
  }

  const baseOptionalParams = validateOptionalParameters(provider.optionalParameters);
  const batches = planTranslationBatches(request, {
    maxInputTokens: provider.maxInputTokens,
    prompt: context.prompt,
  });

  const verifiedAll = new Map<string, Line>();
  const failureMap = new Map<string, TranslationFailure["code"]>();
  const unknownIds: string[] = [];
  const duplicateIds: string[] = [];
  const emptyLineIds: string[] = [];
  const strippedOptionalParameters: string[] = [];

  let totalAttempts = 0;
  let truncatedResponses = 0;
  let requiresGeometryReview = false;
  let lastErrorCategory: ProviderErrorCategory | undefined;
  let lastHttpStatus: number | undefined;
  let lastRetryAfterMs: number | undefined;
  let permanentFailure = false;
  let promptTokensSum = 0;
  let completionTokensSum = 0;
  let totalTokensSum = 0;
  let sawUsage = false;

  const jobDeadlineMs = nowFn() + provider.timeoutMs;

  for (const batch of batches) {
    let attempts = 0;
    let transientRetries = 0;
    let paramStripRetried = false;
    let responseFormatStripRetried = false;
    let repairRetried = false;
    let splitRetried = false;
    let activeOptionalParams = { ...baseOptionalParams };
    let includeResponseFormat = provider.jsonMode !== "off";
    const subBatchQueue: Line[][] = [[...batch.lines]];

    while (subBatchQueue.length > 0 && attempts < MAX_ATTEMPTS_PER_BATCH) {
      let pendingLines = subBatchQueue.shift() ?? [];
      while (pendingLines.length > 0 && attempts < MAX_ATTEMPTS_PER_BATCH) {
        if (signal?.aborted) {
          throw new ProviderPolicyError("aborted", "Translation request aborted.");
        }

        // Re-verify authorization and consent before every outbound attempt
        const auth = await authorizeProviderRequest(provider, context, operation, signal);

        // Enforce shared per-provider cooldown before sending another outbound request
        const activeCooldownUntil =
          context.cooldownTracker?.getCooldownUntil(auth.urls.origin) ?? 0;
        const cooldownRemainingMs = activeCooldownUntil - nowFn();
        if (cooldownRemainingMs > 0) {
          const remainingBudgetBeforeWait = Math.max(0, jobDeadlineMs - nowFn());
          if (
            cooldownRemainingMs <= MAX_INLINE_COOLDOWN_WAIT_MS &&
            cooldownRemainingMs < remainingBudgetBeforeWait
          ) {
            await sleepFn(cooldownRemainingMs, signal);
          } else {
            lastErrorCategory = "rate_limit";
            lastHttpStatus = 429;
            lastRetryAfterMs = cooldownRemainingMs;
            for (const line of pendingLines) {
              failureMap.set(line.id, "unavailable");
            }
            pendingLines = [];
            break;
          }
        }

        const remainingBudgetMs = Math.max(1, jobDeadlineMs - nowFn());
        const attemptTimeoutMs = Math.min(provider.timeoutMs, remainingBudgetMs);
        const {
          signal: attemptSignal,
          cleanup,
          didTimeout,
        } = combineAbortSignals(signal, attemptTimeoutMs);

        attempts += 1;
        totalAttempts += 1;

        const batchRequest: TranslatePageRequest = {
          ...batch,
          lines: pendingLines,
        };
        const requestBody = createChatRequestBody(
          provider,
          batchRequest,
          context,
          activeOptionalParams,
          includeResponseFormat,
        );

        let response: Response;
        try {
          response = await fetchImpl(auth.urls.chatCompletionsUrl, {
            method: "POST",
            headers: {
              ...buildAuthHeaders(auth.apiKey),
              "Content-Type": "application/json",
            },
            body: JSON.stringify(requestBody),
            redirect: "error",
            signal: attemptSignal,
          });
        } catch {
          cleanup();
          if (signal?.aborted) {
            throw new ProviderPolicyError("aborted", "Translation request aborted.");
          }
          const timedOut = didTimeout();
          lastErrorCategory = timedOut ? "timeout" : "network";
          if (
            timedOut &&
            !splitRetried &&
            pendingLines.length >= 4 &&
            attempts + 1 < MAX_ATTEMPTS_PER_BATCH
          ) {
            splitRetried = true;
            const mid = Math.ceil(pendingLines.length / 2);
            subBatchQueue.unshift(pendingLines.slice(0, mid), pendingLines.slice(mid));
            pendingLines = [];
            break;
          }
          if (transientRetries < MAX_TRANSIENT_RETRIES && attempts < MAX_ATTEMPTS_PER_BATCH) {
            const delayMs = 250 * 2 ** transientRetries;
            if (nowFn() + delayMs <= jobDeadlineMs) {
              transientRetries += 1;
              await sleepFn(delayMs, signal);
              continue;
            }
          }
          for (const line of pendingLines) {
            failureMap.set(line.id, "unavailable");
          }
          pendingLines = [];
          break;
        }

        cleanup();

        if (signal?.aborted) {
          throw new ProviderPolicyError("aborted", "Translation request aborted.");
        }

        if (response.status === 401 || response.status === 403) {
          lastErrorCategory = "auth";
          lastHttpStatus = response.status;
          permanentFailure = true;
          for (const line of pendingLines) {
            failureMap.set(line.id, "unavailable");
          }
          pendingLines = [];
          break;
        }

        if (response.status === 400 && provider.jsonMode === "auto") {
          const errText = await response.text().catch(() => "");
          const { rejectedParam, rejectedResponseFormat } = extractRejectedParameterName(
            errText,
            Object.keys(activeOptionalParams),
          );
          if (rejectedParam !== null) {
            delete activeOptionalParams[rejectedParam];
            strippedOptionalParameters.push(rejectedParam);
            lastErrorCategory = "unavailable";
            continue;
          }
          if (rejectedResponseFormat && includeResponseFormat && !responseFormatStripRetried) {
            includeResponseFormat = false;
            responseFormatStripRetried = true;
            strippedOptionalParameters.push("response_format");
            lastErrorCategory = "unavailable";
            continue;
          }
          if (!paramStripRetried && Object.keys(activeOptionalParams).length > 0) {
            strippedOptionalParameters.push(...Object.keys(activeOptionalParams));
            activeOptionalParams = {};
            paramStripRetried = true;
            lastErrorCategory = "unavailable";
            continue;
          }
        }

        if (response.status === 429 || response.status >= 500) {
          const delayMs = parseRetryAfterMs(response, nowFn(), transientRetries);
          lastHttpStatus = response.status;
          lastErrorCategory = response.status === 429 ? "rate_limit" : "unavailable";
          if (response.status === 429) {
            lastRetryAfterMs = delayMs;
            context.cooldownTracker?.setCooldownUntil(auth.urls.origin, nowFn() + delayMs);
          }
          if (
            transientRetries < MAX_TRANSIENT_RETRIES &&
            attempts < MAX_ATTEMPTS_PER_BATCH &&
            delayMs <= MAX_INLINE_COOLDOWN_WAIT_MS &&
            nowFn() + delayMs <= jobDeadlineMs
          ) {
            transientRetries += 1;
            await sleepFn(delayMs, signal);
            continue;
          }
          for (const line of pendingLines) {
            failureMap.set(line.id, "unavailable");
          }
          pendingLines = [];
          break;
        }

        if (!response.ok) {
          lastHttpStatus = response.status;
          lastErrorCategory = response.status === 404 ? "unavailable" : "permission";
          permanentFailure = response.status >= 400 && response.status < 500;
          for (const line of pendingLines) {
            failureMap.set(line.id, "unavailable");
          }
          pendingLines = [];
          break;
        }

        let rawBody: unknown;
        try {
          rawBody = await response.json();
        } catch {
          lastErrorCategory = "invalid_output";
          for (const line of pendingLines) {
            failureMap.set(line.id, "invalid");
          }
          pendingLines = [];
          break;
        }

        const parsed = parseProviderChatResponse(rawBody, pendingLines, {
          mode: provider.mode,
          singleRegionMode: context.singleRegionMode,
        });

        unknownIds.push(...parsed.unknownIds);
        duplicateIds.push(...parsed.duplicateIds);
        emptyLineIds.push(...parsed.emptyLineIds);
        if (parsed.truncated) {
          truncatedResponses += 1;
        }
        if (parsed.requiresGeometryReview) {
          requiresGeometryReview = true;
        }
        if (
          parsed.usage.promptTokens !== undefined ||
          parsed.usage.completionTokens !== undefined ||
          parsed.usage.totalTokens !== undefined
        ) {
          sawUsage = true;
          promptTokensSum += parsed.usage.promptTokens ?? 0;
          completionTokensSum += parsed.usage.completionTokens ?? 0;
          totalTokensSum += parsed.usage.totalTokens ?? 0;
        }

        // Preserve verified valid lines; never overwrite an existing good line with an empty one
        for (const line of parsed.verifiedLines) {
          if (!verifiedAll.has(line.id)) {
            verifiedAll.set(line.id, line);
          }
        }

        if (parsed.refused) {
          lastErrorCategory = "refused";
          for (const line of pendingLines) {
            if (!verifiedAll.has(line.id)) {
              failureMap.set(line.id, "refused");
            }
          }
          pendingLines = [];
          break;
        }

        const remaining = pendingLines.filter((line) => !verifiedAll.has(line.id));
        if (remaining.length === 0) {
          pendingLines = [];
          break;
        }

        // If auto jsonMode returned empty/invalid output with response_format enabled,
        // strip response_format so providers that choke on json_object recover cleanly.
        if (
          provider.jsonMode === "auto" &&
          includeResponseFormat &&
          !responseFormatStripRetried &&
          parsed.invalidOutput &&
          parsed.verifiedLines.length === 0
        ) {
          includeResponseFormat = false;
          responseFormatStripRetried = true;
          strippedOptionalParameters.push("response_format");
        }

        // When a large multi-line batch fails/truncates or drops >= 4 lines, bisect into two
        // smaller sub-batches (staying strictly inside MAX_ATTEMPTS_PER_BATCH) instead of
        // repeating the exact same oversized batch.
        if (
          !splitRetried &&
          remaining.length >= 4 &&
          attempts + 1 < MAX_ATTEMPTS_PER_BATCH &&
          (parsed.truncated || parsed.invalidOutput || parsed.verifiedLines.length === 0)
        ) {
          splitRetried = true;
          repairRetried = true;
          const mid = Math.ceil(remaining.length / 2);
          subBatchQueue.unshift(remaining.slice(0, mid), remaining.slice(mid));
          pendingLines = [];
          break;
        }

        if (!repairRetried && attempts < MAX_ATTEMPTS_PER_BATCH) {
          repairRetried = true;
          pendingLines = remaining;
          continue;
        }

        const parsedEmptyIds = new Set(parsed.emptyLineIds);
        lastErrorCategory =
          parsed.invalidOutput || parsedEmptyIds.size > 0 ? "invalid_output" : lastErrorCategory;
        for (const line of remaining) {
          const failCode: TranslationFailure["code"] =
            parsed.invalidOutput || parsedEmptyIds.has(line.id) ? "invalid" : "missing";
          failureMap.set(line.id, failCode);
        }
        pendingLines = [];
      }

      // If loop terminated via MAX_ATTEMPTS_PER_BATCH with pendingLines still unresolved
      if (pendingLines.length > 0) {
        subBatchQueue.unshift(pendingLines);
      }
    }

    // Any queued sub-batches left when MAX_ATTEMPTS_PER_BATCH was exhausted
    const unavailableCategories: readonly (ProviderErrorCategory | undefined)[] = [
      "unavailable",
      "rate_limit",
      "timeout",
      "network",
      "auth",
    ];
    for (const leftover of subBatchQueue) {
      for (const line of leftover) {
        if (!verifiedAll.has(line.id) && !failureMap.has(line.id)) {
          failureMap.set(
            line.id,
            unavailableCategories.includes(lastErrorCategory) ? "unavailable" : "missing",
          );
        }
      }
    }
  }

  const finalLines: Line[] = [];
  const finalFailures: TranslationFailure[] = [];

  for (const reqLine of request.lines) {
    const translated = verifiedAll.get(reqLine.id);
    if (translated) {
      finalLines.push(translated);
    } else {
      finalFailures.push({
        id: reqLine.id,
        code: failureMap.get(reqLine.id) ?? "missing",
      });
    }
  }

  const validatedResponse = validateTranslationCoverage(request, {
    lines: finalLines,
    failures: finalFailures,
    providerId: provider.id,
    model: provider.model,
  });

  return {
    response: validatedResponse,
    diagnostics: {
      totalAttempts,
      batchCount: batches.length,
      ...(lastErrorCategory !== undefined ? { errorCategory: lastErrorCategory } : {}),
      ...(lastHttpStatus !== undefined ? { httpStatus: lastHttpStatus } : {}),
      ...(lastRetryAfterMs !== undefined ? { retryAfterMs: lastRetryAfterMs } : {}),
      ...(permanentFailure ? { permanentFailure: true } : {}),
      unknownIds,
      duplicateIds,
      emptyLineIds,
      truncatedResponses,
      strippedOptionalParameters,
      requiresGeometryReview,
      usage: sawUsage
        ? {
            promptTokens: promptTokensSum,
            completionTokens: completionTokensSum,
            totalTokens: totalTokensSum,
            costEstimate: "unavailable",
          }
        : { costEstimate: "unavailable" },
    },
  };
}

export async function translatePage(
  request: TranslatePageRequest,
  provider: ProviderConfig,
  context: ProviderClientContext,
  signal?: AbortSignal,
): Promise<TranslatePageResponse> {
  const result = await translatePageWithDiagnostics(request, provider, context, signal);
  return result.response;
}
