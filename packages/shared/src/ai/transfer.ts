import { z } from "zod";
import {
  type OcrOptions,
  OcrOptionsSchema,
  type SeriesGlossary,
  SeriesGlossarySchema,
} from "../contracts/index.js";
import { isLoopbackHostname, resolveProviderUrls, validateOptionalParameters } from "./policy.js";
import type {
  NetworkMode,
  ProviderConfig,
  ProviderMode,
  ProviderRoute,
  QualityPresetName,
} from "./types.js";

export const TRANSFER_PAYLOAD_VERSION = 1 as const;
export const TRANSFER_PAYLOAD_KIND = "manglify-settings-transfer" as const;

export class TransferValidationError extends Error {
  readonly issues: readonly string[];

  constructor(message: string, issues: readonly string[] = []) {
    super(message);
    this.name = "TransferValidationError";
    this.issues = issues;
  }
}

const FORBIDDEN_TRANSFER_KEYS = new Set([
  "apikey",
  "accesstoken",
  "authtoken",
  "workertoken",
  "token",
  "secret",
  "password",
  "passwd",
  "credential",
  "credentials",
  "authorization",
  "header",
  "headers",
  "customheader",
  "customheaders",
  "cookie",
  "cookies",
  "consent",
  "consents",
  "consentgranted",
  "allowvision",
  "allowfallbackfromproviderid",
  "fallbacktriggers",
  "permission",
  "permissions",
  "remembercredentials",
  "history",
  "readinghistory",
  "session",
  "privatekey",
  "signedurl",
  "__proto__",
  "constructor",
  "prototype",
]);

function normalizeKeyToken(key: string): string {
  return key.trim().toLowerCase().replace(/[_-]/g, "");
}

function assertNoForbiddenTransferFields(value: unknown, path = "$"): void {
  if (!value || typeof value !== "object") {
    return;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      assertNoForbiddenTransferFields(value[i], `${path}[${i}]`);
    }
    return;
  }
  for (const key of Object.keys(value as Record<string, unknown>)) {
    if (FORBIDDEN_TRANSFER_KEYS.has(normalizeKeyToken(key))) {
      throw new TransferValidationError(
        `Transfer payload rejected forbidden secret, header, history, or consent field "${path}.${key}".`,
        [`${path}.${key}`],
      );
    }
    assertNoForbiddenTransferFields((value as Record<string, unknown>)[key], `${path}.${key}`);
  }
}

function validateWorkerUrl(rawUrl: string): {
  origin: string;
  baseUrl: string;
  isLoopback: boolean;
  isHttps: boolean;
} {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new TransferValidationError(`Invalid worker baseUrl "${rawUrl}".`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new TransferValidationError(
      `Disallowed worker URL scheme "${parsed.protocol}"; only http or https is permitted.`,
    );
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new TransferValidationError(
      "Embedded URL credentials (user:pass@host) are forbidden in worker baseUrl.",
    );
  }
  const cleanPath = parsed.pathname.replace(/\/+$/, "");
  return {
    origin: parsed.origin,
    baseUrl: `${parsed.origin}${cleanPath}`,
    isLoopback: isLoopbackHostname(parsed.hostname),
    isHttps: parsed.protocol === "https:",
  };
}

const NetworkModeSchema = z.enum(["local-only", "paired", "online"]);
const QualityPresetNameSchema = z.enum(["speed", "balanced", "quality"]);
const ProviderRouteSchema = z.enum(["loopback", "paired", "cloud"]);
const ProviderModeSchema = z.enum(["text", "vision"]);
const JsonModeSchema = z.enum(["off", "auto", "required"]);

const SanitizedWorkerTransferSchema = z.strictObject({
  baseUrl: z.string().min(1),
  route: ProviderRouteSchema,
  pipelineVersion: z.string().min(1),
  options: OcrOptionsSchema,
});

const ProviderEndpointOverridesSchema = z.strictObject({
  modelsPath: z.string().min(1).optional(),
  chatCompletionsPath: z.string().min(1).optional(),
});

const SanitizedProviderTransferSchema = z.strictObject({
  id: z.string().min(1),
  revision: z.number().int().min(1),
  baseUrl: z.string().min(1),
  model: z.string(),
  route: ProviderRouteSchema,
  mode: ProviderModeSchema,
  jsonMode: JsonModeSchema,
  timeoutMs: z.number().finite().int().min(100).max(600_000),
  maxConcurrency: z.number().finite().int().min(1).max(32),
  maxInputTokens: z.number().finite().int().positive().optional(),
  maxOutputTokens: z.number().finite().int().positive().optional(),
  temperature: z.number().finite().min(0).max(2).optional(),
  optionalParameters: z
    .record(z.string(), z.union([z.string(), z.number().finite(), z.boolean()]))
    .optional(),
  endpointOverrides: ProviderEndpointOverridesSchema.optional(),
});

const TransferSettingsSchema = z.strictObject({
  network: NetworkModeSchema,
  quality: QualityPresetNameSchema,
  prompt: z.string(),
  promptVersion: z.string().min(1).optional(),
  primaryProviderId: z.string().min(1),
  fallbackProviderId: z.string().min(1).optional(),
  cacheEnabled: z.boolean().optional(),
});

const RedactedTransferPayloadSchema = z.strictObject({
  version: z.literal(TRANSFER_PAYLOAD_VERSION),
  kind: z.literal(TRANSFER_PAYLOAD_KIND),
  exportedAt: z.number().finite().nonnegative().optional(),
  settings: TransferSettingsSchema,
  worker: SanitizedWorkerTransferSchema.optional(),
  providers: z.record(z.string().min(1), SanitizedProviderTransferSchema),
  glossaries: z.array(SeriesGlossarySchema),
});

export type SanitizedWorkerTransferConfig = z.infer<typeof SanitizedWorkerTransferSchema>;
export type SanitizedProviderTransferConfig = z.infer<typeof SanitizedProviderTransferSchema>;
export type RedactedTransferPayload = z.infer<typeof RedactedTransferPayloadSchema>;

export interface TransferExportInput {
  settings: {
    primaryProviderId: string;
    fallbackProviderId?: string | undefined;
    network: NetworkMode;
    quality: QualityPresetName;
    prompt: string;
    promptVersion?: string | undefined;
    cacheEnabled?: boolean | undefined;
  };
  worker?:
    | {
        baseUrl: string;
        route: ProviderRoute;
        pipelineVersion: string;
        options: OcrOptions;
        consentGranted?: unknown;
        authToken?: unknown;
      }
    | undefined;
  providers: ReadonlyMap<string, ProviderConfig> | Readonly<Record<string, ProviderConfig>>;
  glossaries?: readonly SeriesGlossary[] | undefined;
  exportedAt?: number | undefined;
}

export interface TransferDestinationSummary {
  role: "worker" | "primary-provider" | "fallback-provider" | "provider";
  id: string;
  origin: string;
  baseUrl: string;
  route: ProviderRoute;
  mode: "ocr" | ProviderMode;
  model?: string | undefined;
  isLoopback: boolean;
  isHttps: boolean;
  requiresFreshConsent: true;
}

export interface TransferGlossarySummary {
  seriesId: string;
  termCount: number;
  tone?: string | undefined;
}

export interface TransferReviewSummary {
  version: typeof TRANSFER_PAYLOAD_VERSION;
  network: NetworkMode;
  quality: QualityPresetName;
  primaryProviderId: string;
  fallbackProviderId?: string | undefined;
  cacheEnabled?: boolean | undefined;
  destinations: TransferDestinationSummary[];
  glossaryCount: number;
  totalGlossaryTerms: number;
  glossaries: TransferGlossarySummary[];
  consentsReset: true;
  requiresExplicitConfirmation: true;
  warnings: string[];
}

export interface ParsedTransferReview {
  payload: RedactedTransferPayload;
  review: TransferReviewSummary;
}

function sanitizeProviderEntry(
  key: string,
  provider: ProviderConfig,
): SanitizedProviderTransferConfig {
  resolveProviderUrls(provider.baseUrl, provider.endpointOverrides);
  const optionalParams = validateOptionalParameters(provider.optionalParameters);

  return {
    id: provider.id || key,
    revision: Math.max(1, Math.round(provider.revision)),
    baseUrl: provider.baseUrl.trim(),
    model: provider.model,
    route: provider.route,
    mode: provider.mode,
    jsonMode: provider.jsonMode,
    timeoutMs: Math.max(100, Math.round(provider.timeoutMs)),
    maxConcurrency: Math.max(1, Math.round(provider.maxConcurrency)),
    ...(provider.maxInputTokens !== undefined
      ? { maxInputTokens: Math.round(provider.maxInputTokens) }
      : {}),
    ...(provider.maxOutputTokens !== undefined
      ? { maxOutputTokens: Math.round(provider.maxOutputTokens) }
      : {}),
    ...(provider.temperature !== undefined ? { temperature: provider.temperature } : {}),
    ...(Object.keys(optionalParams).length > 0 ? { optionalParameters: optionalParams } : {}),
    ...(provider.endpointOverrides !== undefined
      ? {
          endpointOverrides: {
            ...(provider.endpointOverrides.modelsPath !== undefined
              ? { modelsPath: provider.endpointOverrides.modelsPath }
              : {}),
            ...(provider.endpointOverrides.chatCompletionsPath !== undefined
              ? { chatCompletionsPath: provider.endpointOverrides.chatCompletionsPath }
              : {}),
          },
        }
      : {}),
  };
}

function sanitizeGlossary(glossary: SeriesGlossary): SeriesGlossary {
  return {
    seriesId: glossary.seriesId,
    terms: glossary.terms.map((term) => ({
      source: term.source,
      target: term.target,
      ...(term.notes !== undefined && term.notes.length > 0 ? { notes: term.notes } : {}),
    })),
    ...(glossary.tone !== undefined && glossary.tone.length > 0 ? { tone: glossary.tone } : {}),
  };
}

export function buildRedactedTransferPayload(input: TransferExportInput): RedactedTransferPayload {
  const providerEntries: Array<[string, ProviderConfig]> =
    input.providers instanceof Map
      ? [...input.providers.entries()]
      : Object.entries(input.providers);

  const sanitizedProviders: Record<string, SanitizedProviderTransferConfig> = {};
  for (const [id, cfg] of providerEntries) {
    sanitizedProviders[id] = sanitizeProviderEntry(id, cfg);
  }

  let sanitizedWorker: SanitizedWorkerTransferConfig | undefined;
  if (input.worker) {
    const validatedWorker = validateWorkerUrl(input.worker.baseUrl);
    sanitizedWorker = {
      baseUrl: validatedWorker.baseUrl,
      route: input.worker.route,
      pipelineVersion: input.worker.pipelineVersion,
      options: {
        sourceLang: input.worker.options.sourceLang,
        readingDirection: input.worker.options.readingDirection,
        cleaning: input.worker.options.cleaning,
      },
    };
  }

  const sanitizedGlossaries = (input.glossaries ?? []).map(sanitizeGlossary);

  const payload: RedactedTransferPayload = {
    version: TRANSFER_PAYLOAD_VERSION,
    kind: TRANSFER_PAYLOAD_KIND,
    ...(input.exportedAt !== undefined ? { exportedAt: input.exportedAt } : {}),
    settings: {
      network: input.settings.network,
      quality: input.settings.quality,
      prompt: input.settings.prompt,
      ...(input.settings.promptVersion !== undefined
        ? { promptVersion: input.settings.promptVersion }
        : {}),
      primaryProviderId: input.settings.primaryProviderId,
      ...(input.settings.fallbackProviderId !== undefined
        ? { fallbackProviderId: input.settings.fallbackProviderId }
        : {}),
      ...(input.settings.cacheEnabled !== undefined
        ? { cacheEnabled: input.settings.cacheEnabled }
        : {}),
    },
    ...(sanitizedWorker !== undefined ? { worker: sanitizedWorker } : {}),
    providers: sanitizedProviders,
    glossaries: sanitizedGlossaries,
  };

  assertNoForbiddenTransferFields(payload);
  return RedactedTransferPayloadSchema.parse(payload);
}

export function exportRedactedTransferPayload(input: TransferExportInput): string {
  const payload = buildRedactedTransferPayload(input);
  return JSON.stringify(payload, null, 2);
}

export function parseAndReviewTransferPayload(rawJson: string): ParsedTransferReview {
  let rawParsed: unknown;
  try {
    rawParsed = JSON.parse(rawJson);
  } catch (err) {
    throw new TransferValidationError(
      `Invalid transfer JSON: ${err instanceof Error ? err.message : "malformed JSON"}.`,
    );
  }

  if (!rawParsed || typeof rawParsed !== "object" || Array.isArray(rawParsed)) {
    throw new TransferValidationError("Transfer payload must be a JSON object.");
  }

  // 1. Recursively reject forbidden secrets, tokens, headers, history, or consents
  assertNoForbiddenTransferFields(rawParsed);

  // 2. Validate strict transfer schema
  const schemaRes = RedactedTransferPayloadSchema.safeParse(rawParsed);
  if (!schemaRes.success) {
    const issues = schemaRes.error.issues.map((issue) => {
      const path = issue.path.length > 0 ? issue.path.join(".") : "<root>";
      return `${path}: ${issue.message}`;
    });
    throw new TransferValidationError(`Invalid transfer payload: ${issues.join("; ")}`, issues);
  }

  const payload = schemaRes.data;
  const destinations: TransferDestinationSummary[] = [];
  const warnings: string[] = [];

  if (payload.worker) {
    const workerUrlInfo = validateWorkerUrl(payload.worker.baseUrl);
    if (!workerUrlInfo.isLoopback && !workerUrlInfo.isHttps) {
      warnings.push(
        `Worker destination "${workerUrlInfo.origin}" uses plain HTTP on a non-loopback address; Manglify requires HTTPS for remote endpoints.`,
      );
    }
    destinations.push({
      role: "worker",
      id: "ocr-worker",
      origin: workerUrlInfo.origin,
      baseUrl: workerUrlInfo.baseUrl,
      route: payload.worker.route,
      mode: "ocr",
      isLoopback: workerUrlInfo.isLoopback,
      isHttps: workerUrlInfo.isHttps,
      requiresFreshConsent: true,
    });
  }

  const providerKeys = Object.keys(payload.providers);
  if (providerKeys.length > 0 && !payload.providers[payload.settings.primaryProviderId]) {
    throw new TransferValidationError(
      `Transfer primaryProviderId "${payload.settings.primaryProviderId}" does not match any entry in providers.`,
    );
  }
  if (
    payload.settings.fallbackProviderId !== undefined &&
    !payload.providers[payload.settings.fallbackProviderId]
  ) {
    throw new TransferValidationError(
      `Transfer fallbackProviderId "${payload.settings.fallbackProviderId}" does not match any entry in providers.`,
    );
  }
  if (
    payload.settings.fallbackProviderId !== undefined &&
    payload.settings.fallbackProviderId === payload.settings.primaryProviderId
  ) {
    throw new TransferValidationError(
      "Transfer fallbackProviderId cannot be the same as primaryProviderId.",
    );
  }

  for (const [key, provider] of Object.entries(payload.providers)) {
    if (provider.id !== key) {
      throw new TransferValidationError(
        `Provider map key "${key}" does not match provider.id "${provider.id}".`,
      );
    }
    let resolvedUrls: ReturnType<typeof resolveProviderUrls>;
    try {
      resolvedUrls = resolveProviderUrls(provider.baseUrl, provider.endpointOverrides);
      validateOptionalParameters(provider.optionalParameters);
    } catch (err) {
      throw new TransferValidationError(
        err instanceof Error ? err.message : `Invalid provider "${key}" configuration.`,
      );
    }

    const role: TransferDestinationSummary["role"] =
      key === payload.settings.primaryProviderId
        ? "primary-provider"
        : key === payload.settings.fallbackProviderId
          ? "fallback-provider"
          : "provider";

    const isHttps = resolvedUrls.protocol === "https:";
    if (!resolvedUrls.isLoopback && !isHttps) {
      warnings.push(
        `Provider "${key}" (${resolvedUrls.origin}) uses plain HTTP on a non-loopback address; HTTPS is required for remote endpoints.`,
      );
    }
    if (provider.mode === "vision") {
      warnings.push(
        `Provider "${key}" is configured for direct vision mode, which requires explicit image consent.`,
      );
    }

    destinations.push({
      role,
      id: provider.id,
      origin: resolvedUrls.origin,
      baseUrl: provider.baseUrl,
      route: provider.route,
      mode: provider.mode,
      model: provider.model,
      isLoopback: resolvedUrls.isLoopback,
      isHttps,
      requiresFreshConsent: true,
    });
  }

  const seenSeriesIds = new Set<string>();
  const glossarySummaries: TransferGlossarySummary[] = [];
  let totalGlossaryTerms = 0;

  for (const glossary of payload.glossaries) {
    if (seenSeriesIds.has(glossary.seriesId)) {
      throw new TransferValidationError(
        `Duplicate seriesId "${glossary.seriesId}" found in imported glossaries.`,
      );
    }
    seenSeriesIds.add(glossary.seriesId);
    totalGlossaryTerms += glossary.terms.length;
    glossarySummaries.push({
      seriesId: glossary.seriesId,
      termCount: glossary.terms.length,
      ...(glossary.tone !== undefined ? { tone: glossary.tone } : {}),
    });
  }

  if (payload.settings.network === "online") {
    warnings.push(
      'Network mode is set to "online", which allows approved remote destinations when explicitly consented.',
    );
  }

  return {
    payload,
    review: {
      version: TRANSFER_PAYLOAD_VERSION,
      network: payload.settings.network,
      quality: payload.settings.quality,
      primaryProviderId: payload.settings.primaryProviderId,
      ...(payload.settings.fallbackProviderId !== undefined
        ? { fallbackProviderId: payload.settings.fallbackProviderId }
        : {}),
      ...(payload.settings.cacheEnabled !== undefined
        ? { cacheEnabled: payload.settings.cacheEnabled }
        : {}),
      destinations,
      glossaryCount: glossarySummaries.length,
      totalGlossaryTerms,
      glossaries: glossarySummaries,
      consentsReset: true,
      requiresExplicitConfirmation: true,
      warnings,
    },
  };
}
