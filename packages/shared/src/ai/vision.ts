import {
  type Box,
  BoxSchema,
  inspectWebpBase64,
  type Line,
  mapCropToSource,
  type Size2D,
  type TranslatePageRequest,
  type TranslatePageResponse,
  type TranslationFailure,
  validateTranslationCoverage,
} from "../contracts/index.js";
import { parseProviderChatResponse } from "./parser.js";
import { authorizeProviderRequest, ProviderPolicyError, verifyProviderPolicy } from "./policy.js";
import { buildTranslationMessages } from "./prompts.js";
import type {
  FetchLike,
  ProviderCapabilities,
  ProviderClientContext,
  ProviderConfig,
  ProviderErrorCategory,
  TranslationDiagnostics,
  VisionImageInput,
} from "./types.js";

export const DEFAULT_MAX_VISION_BYTES = 16 * 1024 * 1024;
export const DEFAULT_MAX_VISION_PIXELS = 32_000_000;

export type DirectVisionErrorCode =
  | "capability_unverified"
  | "capability_unsupported"
  | "payload_too_large"
  | "pixels_too_large"
  | "invalid_image_data";

export class DirectVisionError extends Error {
  readonly code: DirectVisionErrorCode;

  constructor(code: DirectVisionErrorCode, message: string) {
    super(message);
    this.name = "DirectVisionError";
    this.code = code;
  }
}

export interface DirectVisionImageInput extends VisionImageInput {
  width?: number | undefined;
  height?: number | undefined;
}

export interface DirectVisionOptions {
  cropBoundsInSource?: Box | undefined;
  singleRegionMode?: boolean | undefined;
  maxBytes?: number | undefined;
  maxPixels?: number | undefined;
  capabilities?: ProviderCapabilities | undefined;
  sourceDimensions?: Size2D | undefined;
}

export interface DirectVisionRegion {
  id: string;
  text: string;
  box?: Box | undefined;
  geometryStatus: "valid" | "missing" | "invalid_rejected";
  renderMode: "caption" | "transcript" | "review_required";
}

export interface DirectVisionResult {
  experimental: true;
  mode: "direct_vision";
  response: TranslatePageResponse;
  regions: DirectVisionRegion[];
  rejectedGeometryIds: string[];
  transcriptFallback: boolean;
  requiresGeometryReview: boolean;
  fallbackDisabled: true;
  diagnostics: TranslationDiagnostics;
}

export interface VisionImageBounds {
  byteLength: number;
  width: number;
  height: number;
}

function decodeBase64(base64: string): Uint8Array | null {
  const cleaned = base64.trim();
  if (cleaned.length === 0 || cleaned.length % 4 !== 0) {
    return null;
  }
  try {
    const binary = globalThis.atob(cleaned);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  } catch {
    return null;
  }
}

function readUint16BE(bytes: Uint8Array, offset: number): number {
  return ((bytes[offset] ?? 0) << 8) | (bytes[offset + 1] ?? 0);
}

function readUint32BE(bytes: Uint8Array, offset: number): number {
  return (
    (((bytes[offset] ?? 0) << 24) |
      ((bytes[offset + 1] ?? 0) << 16) |
      ((bytes[offset + 2] ?? 0) << 8) |
      (bytes[offset + 3] ?? 0)) >>>
    0
  );
}

function inspectPngDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.length < 24) {
    return null;
  }
  const isPng =
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a;
  if (!isPng) {
    return null;
  }
  if (bytes[12] !== 0x49 || bytes[13] !== 0x48 || bytes[14] !== 0x44 || bytes[15] !== 0x52) {
    return null;
  }
  const width = readUint32BE(bytes, 16);
  const height = readUint32BE(bytes, 20);
  if (width <= 0 || height <= 0) {
    return null;
  }
  return { width, height };
}

function inspectJpegDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) {
    return null;
  }
  let offset = 2;
  while (offset + 3 < bytes.length) {
    if (bytes[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    while (offset < bytes.length && bytes[offset] === 0xff) {
      offset += 1;
    }
    if (offset >= bytes.length) {
      break;
    }
    const marker = bytes[offset] ?? 0;
    offset += 1;
    if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7)) {
      continue;
    }
    if (offset + 1 >= bytes.length) {
      break;
    }
    const segLength = readUint16BE(bytes, offset);
    if (segLength < 2 || offset + segLength > bytes.length) {
      break;
    }
    const isSof =
      marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isSof && offset + 7 < bytes.length) {
      const height = readUint16BE(bytes, offset + 3);
      const width = readUint16BE(bytes, offset + 5);
      if (width > 0 && height > 0) {
        return { width, height };
      }
      return null;
    }
    offset += segLength;
  }
  return null;
}

export function inspectVisionImageBounds(image: DirectVisionImageInput): VisionImageBounds | null {
  const bytes = decodeBase64(image.base64);
  if (!bytes || bytes.length === 0) {
    return null;
  }

  let dims: { width: number; height: number } | null = null;
  if (image.mimeType === "image/png") {
    dims = inspectPngDimensions(bytes);
  } else if (image.mimeType === "image/jpeg") {
    dims = inspectJpegDimensions(bytes);
  } else if (image.mimeType === "image/webp") {
    const webp = inspectWebpBase64(image.base64);
    dims = webp ? { width: webp.width, height: webp.height } : null;
  }

  const width = image.width ?? dims?.width;
  const height = image.height ?? dims?.height;
  if (
    width === undefined ||
    height === undefined ||
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width <= 0 ||
    height <= 0
  ) {
    return null;
  }

  if (dims && (dims.width * dims.height > width * height || width !== dims.width)) {
    // Use the larger pixel bounding dimensions when declared differs from header
    return {
      byteLength: bytes.length,
      width: Math.max(width, dims.width),
      height: Math.max(height, dims.height),
    };
  }

  return {
    byteLength: bytes.length,
    width,
    height,
  };
}

function getFetch(context: ProviderClientContext): FetchLike {
  if (context.fetchImpl) {
    return context.fetchImpl;
  }
  if (typeof globalThis.fetch === "function") {
    return globalThis.fetch.bind(globalThis);
  }
  throw new Error("No fetch implementation available.");
}

function extractJsonSubstring(text: string): string | null {
  const start = text.indexOf("{");
  if (start === -1) {
    return null;
  }
  let inString = false;
  let escaped = false;
  let depth = 0;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        return text.slice(start, i + 1);
      }
    }
  }
  return null;
}

function extractRawBoxEntries(rawPayload: unknown): Array<{ id?: unknown; box?: unknown }> {
  if (!rawPayload || typeof rawPayload !== "object") {
    return [];
  }
  const choices = (rawPayload as { choices?: unknown }).choices;
  const firstChoice = Array.isArray(choices)
    ? (choices[0] as Record<string, unknown> | undefined)
    : undefined;
  const message =
    firstChoice && typeof firstChoice.message === "object" && firstChoice.message !== null
      ? (firstChoice.message as Record<string, unknown>)
      : undefined;
  const rawContent =
    message && typeof message.content === "string"
      ? message.content.trim()
      : message && Array.isArray(message.content)
        ? message.content
            .map((part) =>
              part &&
              typeof part === "object" &&
              (part as { type?: unknown }).type === "text" &&
              typeof (part as { text?: unknown }).text === "string"
                ? (part as { text: string }).text
                : "",
            )
            .join("")
            .trim()
        : "";
  if (!rawContent) {
    return [];
  }
  const cleaned = rawContent
    .replace(/^\s*(?:<think>[\s\S]*?<\/think>\s*)+/i, "")
    .replace(/^```(?:json)?\s*\r?\n?([\s\S]*?)\r?\n?```\s*$/i, "$1")
    .trim();
  const candidates = [cleaned];
  const embedded = extractJsonSubstring(cleaned);
  if (embedded && embedded !== cleaned) {
    candidates.push(embedded);
  }
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate) as { boxes?: unknown };
      if (Array.isArray(parsed.boxes)) {
        return parsed.boxes as Array<{ id?: unknown; box?: unknown }>;
      }
    } catch {
      // Try next JSON candidate
    }
  }
  return [];
}

export async function translateWithDirectVision(
  request: TranslatePageRequest,
  provider: ProviderConfig,
  context: ProviderClientContext,
  image: DirectVisionImageInput,
  options: DirectVisionOptions = {},
  signalArg?: AbortSignal,
): Promise<DirectVisionResult> {
  const signal = signalArg ?? context.signal;
  if (signal?.aborted) {
    throw new ProviderPolicyError("aborted", "Direct vision translation aborted before start.");
  }

  // 1. Enforce explicit destination approval and separate allowVision: true consent
  const verifiedPolicy = verifyProviderPolicy(provider, context, "vision", signal);

  // 2. Enforce verified imageInput capability on exact origin + model
  const caps = options.capabilities;
  if (
    !caps ||
    caps.origin !== verifiedPolicy.urls.origin ||
    caps.model !== provider.model ||
    caps.imageInput === "unknown"
  ) {
    throw new DirectVisionError(
      "capability_unverified",
      `Provider "${provider.id}" (${provider.model}) requires a verified imageInput capability probe before direct vision requests.`,
    );
  }
  if (caps.imageInput === "unsupported") {
    throw new DirectVisionError(
      "capability_unsupported",
      `Provider "${provider.id}" (${provider.model}) does not support direct image input.`,
    );
  }

  // 3. Enforce bounded image byte and pixel size before sending any pixels
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_VISION_BYTES;
  const maxPixels = options.maxPixels ?? DEFAULT_MAX_VISION_PIXELS;
  const bounds = inspectVisionImageBounds(image);
  if (!bounds) {
    throw new DirectVisionError(
      "invalid_image_data",
      "Direct vision image payload is empty or undecodable.",
    );
  }
  if (bounds.byteLength > maxBytes) {
    throw new DirectVisionError(
      "payload_too_large",
      `Direct vision image (${bounds.byteLength} bytes) exceeds limit of ${maxBytes} bytes.`,
    );
  }
  if (bounds.width * bounds.height > maxPixels) {
    throw new DirectVisionError(
      "pixels_too_large",
      `Direct vision image (${bounds.width}x${bounds.height}) exceeds limit of ${maxPixels} pixels.`,
    );
  }

  // 4. Re-authorize and build direct vision request (strictly single destination; zero fallback)
  const auth = await authorizeProviderRequest(provider, context, "vision", signal);
  const fetchImpl = getFetch(context);
  const singleRegionMode = options.singleRegionMode ?? context.singleRegionMode ?? false;

  const messages = buildTranslationMessages(request, {
    prompt: context.prompt,
    mode: "vision",
    visionImage: { mimeType: image.mimeType, base64: image.base64 },
  });

  const controller = new AbortController();
  let timedOut = false;
  const onCallerAbort = (): void => {
    controller.abort(signal?.reason);
  };
  if (signal) {
    signal.addEventListener("abort", onCallerAbort, { once: true });
  }
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error("Direct vision request timed out."));
  }, provider.timeoutMs);

  const headers: Record<string, string> = {
    Accept: "application/json",
    "Content-Type": "application/json",
  };
  if (auth.apiKey !== null && auth.apiKey.length > 0) {
    headers.Authorization = `Bearer ${auth.apiKey}`;
  }

  let rawBody: unknown;
  let errorCategory: ProviderErrorCategory | undefined;
  let failedAllCode: TranslationFailure["code"] | null = null;

  try {
    const response = await fetchImpl(auth.urls.chatCompletionsUrl, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: provider.model,
        messages,
        ...(provider.temperature !== undefined ? { temperature: provider.temperature } : {}),
        ...(provider.maxOutputTokens !== undefined ? { max_tokens: provider.maxOutputTokens } : {}),
        ...(provider.jsonMode !== "off" ? { response_format: { type: "json_object" } } : {}),
      }),
      redirect: "error",
      signal: controller.signal,
    });

    if (!response.ok) {
      errorCategory =
        response.status === 401 || response.status === 403
          ? "auth"
          : response.status === 429
            ? "rate_limit"
            : "unavailable";
      failedAllCode = "unavailable";
    } else {
      try {
        rawBody = await response.json();
      } catch {
        errorCategory = "invalid_output";
        failedAllCode = "invalid";
      }
    }
  } catch {
    if (signal?.aborted) {
      throw new ProviderPolicyError("aborted", "Direct vision translation aborted.");
    }
    errorCategory = timedOut ? "timeout" : "network";
    failedAllCode = "unavailable";
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onCallerAbort);
  }

  if (failedAllCode !== null) {
    const failureResponse = validateTranslationCoverage(request, {
      lines: [],
      failures: request.lines.map((line) => ({ id: line.id, code: failedAllCode })),
      providerId: provider.id,
      model: provider.model,
    });
    return {
      experimental: true,
      mode: "direct_vision",
      response: failureResponse,
      regions: [],
      rejectedGeometryIds: [],
      transcriptFallback: false,
      requiresGeometryReview: false,
      fallbackDisabled: true,
      diagnostics: {
        totalAttempts: 1,
        batchCount: 1,
        ...(errorCategory !== undefined ? { errorCategory } : {}),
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

  const parsed = parseProviderChatResponse(rawBody, request.lines, {
    mode: "vision",
    singleRegionMode,
  });

  // Track which IDs returned invalid / off-page normalized geometry
  const rejectedGeometryIds: string[] = [];
  const rejectedSet = new Set<string>();
  const requestedIdSet = new Set(request.lines.map((l) => l.id));
  for (const rawBox of extractRawBoxEntries(rawBody)) {
    if (typeof rawBox.id !== "string") {
      continue;
    }
    if (!requestedIdSet.has(rawBox.id) || !BoxSchema.safeParse(rawBox.box).success) {
      if (!rejectedSet.has(rawBox.id)) {
        rejectedSet.add(rawBox.id);
        rejectedGeometryIds.push(rawBox.id);
      }
    }
  }

  // Map valid candidate boxes from crop space into source space when cropBoundsInSource is present
  const validBoxById = new Map<string, Box>();
  for (const candidate of parsed.candidateBoxes) {
    const mapped = options.cropBoundsInSource
      ? mapCropToSource(candidate.box, options.cropBoundsInSource)
      : candidate.box;
    validBoxById.set(candidate.id, mapped);
  }

  const verifiedById = new Map<string, Line>(parsed.verifiedLines.map((l) => [l.id, l]));
  const failures: TranslationFailure[] = [];
  for (const missingId of parsed.missingIds) {
    failures.push({
      id: missingId,
      code: parsed.refused ? "refused" : parsed.invalidOutput ? "invalid" : "missing",
    });
  }

  const validatedResponse = validateTranslationCoverage(request, {
    lines: parsed.verifiedLines,
    failures,
    providerId: provider.id,
    model: provider.model,
  });

  const regions: DirectVisionRegion[] = [];
  let anyTranscriptFallback = false;
  let anyMissingOrInvalidForFullPage = rejectedGeometryIds.length > 0;

  for (const reqLine of request.lines) {
    const translated = verifiedById.get(reqLine.id);
    if (!translated) {
      continue;
    }
    const validBox = validBoxById.get(reqLine.id);
    const wasRejected = rejectedSet.has(reqLine.id);

    if (validBox) {
      regions.push({
        id: reqLine.id,
        text: translated.text,
        box: validBox,
        geometryStatus: "valid",
        renderMode: "caption",
      });
    } else if (singleRegionMode) {
      anyTranscriptFallback = true;
      regions.push({
        id: reqLine.id,
        text: translated.text,
        geometryStatus: wasRejected ? "invalid_rejected" : "missing",
        renderMode: "transcript",
      });
    } else {
      anyMissingOrInvalidForFullPage = true;
      regions.push({
        id: reqLine.id,
        text: translated.text,
        geometryStatus: wasRejected ? "invalid_rejected" : "missing",
        renderMode: "review_required",
      });
    }
  }

  const requiresGeometryReview = singleRegionMode
    ? false
    : parsed.requiresGeometryReview || anyMissingOrInvalidForFullPage;

  return {
    experimental: true,
    mode: "direct_vision",
    response: validatedResponse,
    regions,
    rejectedGeometryIds,
    transcriptFallback: anyTranscriptFallback,
    requiresGeometryReview,
    fallbackDisabled: true,
    diagnostics: {
      totalAttempts: 1,
      batchCount: 1,
      ...(parsed.refused
        ? { errorCategory: "refused" as const }
        : parsed.invalidOutput
          ? { errorCategory: "invalid_output" as const }
          : {}),
      unknownIds: parsed.unknownIds,
      duplicateIds: parsed.duplicateIds,
      emptyLineIds: parsed.emptyLineIds,
      truncatedResponses: parsed.truncated ? 1 : 0,
      strippedOptionalParameters: [],
      requiresGeometryReview,
      usage: {
        ...(parsed.usage.promptTokens !== undefined
          ? { promptTokens: parsed.usage.promptTokens }
          : {}),
        ...(parsed.usage.completionTokens !== undefined
          ? { completionTokens: parsed.usage.completionTokens }
          : {}),
        ...(parsed.usage.totalTokens !== undefined
          ? { totalTokens: parsed.usage.totalTokens }
          : {}),
        costEstimate: "unavailable",
      },
    },
  };
}
