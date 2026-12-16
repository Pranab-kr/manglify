import {
  isLoopbackHostname,
  ProviderPolicyError,
  type ProviderRoute,
  type RouterTranslationResult,
  type TranslationSettings,
  translateWithRouter,
  verifyProviderPolicy,
} from "../ai/index.js";
import type {
  FetchLike,
  NetworkMode,
  ProviderClientContext,
  ProviderConfig,
  ProviderErrorCategory,
} from "../ai/types.js";
import {
  buildOcrKey,
  buildTranslationKey,
  type CacheStoreAdapter,
  createOcrRecord,
  sha256Hex,
} from "../cache/index.js";
import {
  type Box,
  type BubbleKind,
  type DetectedLanguage,
  type EditTypography,
  type Line,
  mapCropToSource,
  type OcrBubble,
  type OcrOptions,
  type OcrPage,
  type OcrRecord,
  type PageContextWindow,
  parseOcrPage,
  parseWorkerError,
  parseWorkerHealth,
  type ReadingDirection,
  type SeriesGlossary,
  type TemporaryPatch,
  type TranslatePageRequest,
  type TranslationFailure,
  type WorkerHealthResponse,
} from "../contracts/index.js";
import { sortRegionsInReadingOrder } from "./order.js";

export type PageJobStage =
  "queued" | "recognizing" | "translating" | "rendering" | "completed" | "failed" | "cancelled";

export interface PageJobProgress {
  sourceId: string;
  generation: number;
  stage: PageJobStage;
  totalRegions: number;
  completedRegions: number;
  failedRegions: number;
  message?: string | undefined;
}

export interface RegionEditState {
  regionId: string;
  revision: number;
  correctedSourceText?: string | undefined;
  correctedTranslation?: string | undefined;
  textBox?: Box | undefined;
  innerBox?: Box | undefined;
  readingOrderOverride?: number | undefined;
  typography?: EditTypography | undefined;
}

export interface OcrWorkerConfig {
  baseUrl: string;
  route: ProviderRoute;
  pipelineVersion: string;
  options: OcrOptions;
  consentGranted: boolean;
  authToken?: string | null | undefined;
  timeoutMs?: number | undefined;
  detectionOptions?: Record<string, string | number | boolean> | undefined;
}

export interface PageSourceCrop {
  boundsInSource: Box;
  bytes: Uint8Array;
  mimeType: "image/png" | "image/jpeg" | "image/webp";
  imageDigest?: string | undefined;
}

export interface PageRuntimeStateSnapshot {
  sourceId: string;
  generation: number;
  editRevisions?: ReadonlyMap<string, number> | undefined;
  manualTranslations?: ReadonlyMap<string, string> | undefined;
}

export interface PageSourceInput {
  sourceId: string;
  generation: number;
  width: number;
  height: number;
  imageBytes: Uint8Array;
  mimeType: "image/png" | "image/jpeg" | "image/webp";
  imageDigest?: string | undefined;
  selectedCrop?: PageSourceCrop | undefined;
  edits?: ReadonlyMap<string, RegionEditState> | readonly RegionEditState[] | undefined;
  explicitOrder?: readonly string[] | undefined;
  directionOverride?: ReadingDirection | undefined;
  glossary?: SeriesGlossary | undefined;
  context?: PageContextWindow | undefined;
  getCurrentState?: (() => PageRuntimeStateSnapshot) | undefined;
}

export type TranslateRequestDispatcher = (
  request: TranslatePageRequest,
  translation: TranslationSettings,
  providers: ReadonlyMap<string, ProviderConfig> | Readonly<Record<string, ProviderConfig>>,
  context: ProviderClientContext,
  signal?: AbortSignal,
) => Promise<RouterTranslationResult>;

export interface PagePipelineSettings {
  profileId: string;
  ocrWorker: OcrWorkerConfig;
  translation: TranslationSettings;
  providers: ReadonlyMap<string, ProviderConfig> | Readonly<Record<string, ProviderConfig>>;
  providerContext: ProviderClientContext;
  cache?: CacheStoreAdapter | undefined;
  fetchImpl?: FetchLike | undefined;
  translateRequestDispatcher?: TranslateRequestDispatcher | undefined;
  onProgress?: ((progress: PageJobProgress) => void) | undefined;
  onlyRegionIds?: readonly string[] | undefined;
  previousRegions?: readonly PageRegionResult[] | undefined;
  bypassOcrCache?: boolean | undefined;
  bypassTranslationCache?: boolean | undefined;
  ocrOnly?: boolean | undefined;
}

export interface PageRegionResult {
  id: string;
  workerRegionId: string;
  sourceId: string;
  generation: number;
  orderIndex: number;
  kind: BubbleKind;
  vertical: boolean;
  textBox: Box;
  innerBox?: Box | undefined;
  fillHex?: string | undefined;
  groupId?: string | undefined;
  panelId?: string | undefined;
  sourceText: string;
  correctedSourceText?: string | undefined;
  effectiveSourceText: string;
  confidence: number | null;
  translatedText?: string | undefined;
  manualEditRevision?: number | undefined;
  status: "translated" | "failed" | "untranslated" | "cancelled";
  failureCode?: TranslationFailure["code"] | "policy" | "stale" | undefined;
  failureReason?: string | undefined;
  providerId?: string | undefined;
  model?: string | undefined;
  typography?: EditTypography | undefined;
  transientPatch?: TemporaryPatch | undefined;
}

export interface PageJobTelemetry {
  ocrMs: number;
  translateMs: number;
  retries: number;
  tokens: {
    input: number;
    output: number;
    total: number;
  };
  switchedToFallback: boolean;
  fallbackBlockedReason?: string | undefined;
}

export interface PageJobResult {
  status: "completed" | "failed" | "cancelled" | "stale";
  stale: boolean;
  sourceId: string;
  generation: number;
  ocrKey: string;
  translationKey?: string | undefined;
  detectedLanguage: DetectedLanguage;
  ocrFromCache: boolean;
  translationFromCache: boolean;
  regions: PageRegionResult[];
  originalPreserved: boolean;
  progress: PageJobProgress;
  metrics?: PageJobTelemetry | undefined;
  error?:
    | {
        stage: "policy" | "ocr" | "translation";
        code: string;
        message: string;
      }
    | undefined;
}

export class WorkerPolicyError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "WorkerPolicyError";
    this.code = code;
  }
}

export class WorkerRequestError extends Error {
  readonly status: number;
  readonly code: string;
  readonly retryable: boolean;

  constructor(status: number, code: string, retryable: boolean, message: string) {
    super(message);
    this.name = "WorkerRequestError";
    this.status = status;
    this.code = code;
    this.retryable = retryable;
  }
}

export function buildSourceRegionId(sourceId: string, workerRegionId: string): string {
  return `${sourceId}::${workerRegionId}`;
}

export function resolveOcrWorkerPolicy(
  worker: OcrWorkerConfig,
  network: NetworkMode,
  operation: "ocr" | "health" = "ocr",
): { origin: string; basePath: string; ocrUrl: string; healthUrl: string } {
  if (operation === "ocr" && !worker.consentGranted) {
    throw new WorkerPolicyError(
      "consent_required",
      "OCR worker consent must be granted before transmitting pixels.",
    );
  }

  let parsed: URL;
  try {
    parsed = new URL(worker.baseUrl.trim());
  } catch {
    throw new WorkerPolicyError("invalid_url", `Invalid OCR worker URL: "${worker.baseUrl}".`);
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new WorkerPolicyError(
      "invalid_url",
      `OCR worker URL must use http or https, got "${parsed.protocol}".`,
    );
  }
  if (parsed.username || parsed.password) {
    throw new WorkerPolicyError(
      "url_credentials_forbidden",
      "URL credentials are forbidden in OCR worker URL.",
    );
  }

  const loopback = isLoopbackHostname(parsed.hostname);
  if (!loopback && parsed.protocol !== "https:") {
    throw new WorkerPolicyError(
      "insecure_transport",
      `Remote OCR worker "${parsed.origin}" must use HTTPS.`,
    );
  }
  if (worker.route === "loopback" && !loopback) {
    throw new WorkerPolicyError(
      "network_policy_denied",
      `OCR worker declares route "loopback" but resolves to "${parsed.origin}".`,
    );
  }
  if (network === "local-only" && (!loopback || worker.route !== "loopback")) {
    throw new WorkerPolicyError(
      "network_policy_denied",
      `Network mode "local-only" blocks non-loopback OCR worker "${parsed.origin}".`,
    );
  }
  if (network === "paired" && worker.route === "cloud") {
    throw new WorkerPolicyError(
      "network_policy_denied",
      `Network mode "paired" blocks cloud OCR worker "${parsed.origin}".`,
    );
  }

  const basePath = parsed.pathname.replace(/\/+$/, "");
  const query = new URLSearchParams({
    sourceLang: worker.options.sourceLang,
    readingDirection: worker.options.readingDirection,
    cleaning: worker.options.cleaning,
  });

  return {
    origin: parsed.origin,
    basePath,
    ocrUrl: `${parsed.origin}${basePath}/api/v1/ocr?${query.toString()}`,
    healthUrl: `${parsed.origin}${basePath}/health`,
  };
}

function resolveFetch(fetchImpl?: FetchLike): FetchLike {
  if (fetchImpl) {
    return fetchImpl;
  }
  if (typeof globalThis.fetch === "function") {
    return globalThis.fetch.bind(globalThis);
  }
  throw new Error("No fetch implementation available.");
}

function buildWorkerHeaders(
  authToken?: string | null,
  contentType?: string,
): Record<string, string> {
  const headers: Record<string, string> = {};
  if (contentType) {
    headers["Content-Type"] = contentType;
  }
  const token = authToken?.trim() ?? "";
  if (token.length > 0) {
    headers.Authorization = `Bearer ${token}`;
  }
  return headers;
}

function combineAbortAndTimeout(
  callerSignal: AbortSignal | undefined,
  timeoutMs: number,
): { signal: AbortSignal; cleanup: () => void; didTimeout: () => boolean } {
  const controller = new AbortController();
  let timedOut = false;

  const onAbort = (): void => {
    controller.abort(callerSignal?.reason);
  };
  if (callerSignal?.aborted) {
    controller.abort(callerSignal.reason);
  } else if (callerSignal) {
    callerSignal.addEventListener("abort", onAbort, { once: true });
  }

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error("OCR worker request timed out."));
  }, timeoutMs);

  return {
    signal: controller.signal,
    didTimeout: () => timedOut,
    cleanup: () => {
      clearTimeout(timer);
      callerSignal?.removeEventListener("abort", onAbort);
    },
  };
}

export async function checkWorkerHealth(
  worker: OcrWorkerConfig,
  network: NetworkMode,
  fetchImplArg?: FetchLike,
  signal?: AbortSignal,
): Promise<WorkerHealthResponse> {
  const { healthUrl } = resolveOcrWorkerPolicy(worker, network, "health");
  const fetchFn = resolveFetch(fetchImplArg);
  const { signal: reqSignal, cleanup } = combineAbortAndTimeout(signal, worker.timeoutMs ?? 15_000);
  try {
    const response = await fetchFn(healthUrl, {
      method: "GET",
      headers: buildWorkerHeaders(worker.authToken),
      redirect: "error",
      signal: reqSignal,
    });
    if (!response.ok) {
      throw new WorkerRequestError(
        response.status,
        "worker_health_failed",
        response.status >= 500 || response.status === 429,
        `Worker health check returned HTTP ${response.status}.`,
      );
    }
    return parseWorkerHealth(await response.json());
  } finally {
    cleanup();
  }
}

const MAX_OCR_QUEUE_RETRIES = 3;

async function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    throw new ProviderPolicyError("aborted", "OCR request aborted while waiting to retry.");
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
      reject(new ProviderPolicyError("aborted", "OCR request aborted while waiting to retry."));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function parseOcrRetryDelayMs(response: Response, attempt: number): number {
  const raw = response.headers.get("retry-after");
  if (raw) {
    const trimmed = raw.trim();
    if (/^\d+$/.test(trimmed)) {
      return Math.min(5_000, Math.max(0, Number(trimmed) * 1000));
    }
  }
  return Math.min(3_000, 350 * 2 ** attempt);
}

export async function requestWorkerOcr(
  imageBytes: Uint8Array,
  mimeType: "image/png" | "image/jpeg" | "image/webp",
  worker: OcrWorkerConfig,
  network: NetworkMode,
  fetchImplArg?: FetchLike,
  signal?: AbortSignal,
): Promise<OcrPage> {
  if (signal?.aborted) {
    throw new ProviderPolicyError("aborted", "OCR request aborted before dispatch.");
  }
  const { ocrUrl } = resolveOcrWorkerPolicy(worker, network);
  const fetchFn = resolveFetch(fetchImplArg);
  const {
    signal: reqSignal,
    cleanup,
    didTimeout,
  } = combineAbortAndTimeout(signal, worker.timeoutMs ?? 60_000);

  try {
    // Copy into an ArrayBuffer-backed Uint8Array for strict BodyInit compatibility
    const bodyCopy = new Uint8Array(imageBytes.byteLength);
    bodyCopy.set(imageBytes);

    for (let attempt = 0; attempt <= MAX_OCR_QUEUE_RETRIES; attempt += 1) {
      const response = await fetchFn(ocrUrl, {
        method: "POST",
        headers: buildWorkerHeaders(worker.authToken, mimeType),
        body: bodyCopy,
        redirect: "error",
        signal: reqSignal,
      });

      if (response.status === 429 && attempt < MAX_OCR_QUEUE_RETRIES) {
        const delayMs = parseOcrRetryDelayMs(response, attempt);
        await sleepWithAbort(delayMs, reqSignal);
        continue;
      }

      if (!response.ok) {
        let code = "internal_error";
        let retryable = response.status === 429 || response.status >= 500;
        try {
          const errPayload = parseWorkerError(await response.json());
          code = errPayload.code;
          retryable = errPayload.retryable;
        } catch {
          // Fallback when body isn't structured WorkerErrorResponse
        }
        throw new WorkerRequestError(
          response.status,
          code,
          retryable,
          `OCR worker failed with HTTP ${response.status} (${code}).`,
        );
      }

      const json = (await response.json()) as unknown;
      return parseOcrPage(json);
    }

    throw new WorkerRequestError(
      429,
      "queue_full",
      true,
      "OCR worker failed with HTTP 429 (queue_full).",
    );
  } catch (err) {
    if (signal?.aborted) {
      throw new ProviderPolicyError("aborted", "OCR request aborted.");
    }
    if (err instanceof WorkerRequestError || err instanceof WorkerPolicyError) {
      throw err;
    }
    if (didTimeout()) {
      throw new WorkerRequestError(504, "timeout", true, "OCR worker request timed out.");
    }
    throw err;
  } finally {
    cleanup();
  }
}

function getProviderFromRegistry(
  providers: ReadonlyMap<string, ProviderConfig> | Readonly<Record<string, ProviderConfig>>,
  providerId: string,
): ProviderConfig | undefined {
  if (providers instanceof Map) {
    return providers.get(providerId);
  }
  return (providers as Readonly<Record<string, ProviderConfig>>)[providerId];
}

function normalizeEditsMap(
  edits?: ReadonlyMap<string, RegionEditState> | readonly RegionEditState[],
): Map<string, RegionEditState> {
  const map = new Map<string, RegionEditState>();
  if (!edits) {
    return map;
  }
  if (edits instanceof Map) {
    for (const [key, value] of edits.entries()) {
      map.set(key, value);
    }
    return map;
  }
  if (Array.isArray(edits)) {
    for (const entry of edits) {
      map.set(entry.regionId, entry);
    }
    return map;
  }
  for (const [key, value] of (edits as ReadonlyMap<string, RegionEditState>).entries()) {
    map.set(key, value);
  }
  return map;
}

function mapOcrBubbleFromCrop(bubble: OcrBubble, cropBoundsInSource: Box): OcrBubble {
  return {
    ...bubble,
    textBox: mapCropToSource(bubble.textBox, cropBoundsInSource),
    ...(bubble.innerBox !== undefined
      ? { innerBox: mapCropToSource(bubble.innerBox, cropBoundsInSource) }
      : {}),
  };
}

function mapOcrPageFromCrop(page: OcrPage, cropBoundsInSource: Box): OcrPage {
  return {
    ...page,
    bubbles: page.bubbles.map((b) => mapOcrBubbleFromCrop(b, cropBoundsInSource)),
    patches: page.patches.map((p) => ({
      ...p,
      bounds: mapCropToSource(p.bounds, cropBoundsInSource),
    })),
  };
}

function isSourceStale(
  source: PageSourceInput,
  snapSourceId: string,
  snapGeneration: number,
): boolean {
  if (!source.getCurrentState) {
    return false;
  }
  const curr = source.getCurrentState();
  return curr.sourceId !== snapSourceId || curr.generation !== snapGeneration;
}

function getLatestEditRevision(source: PageSourceInput, regionId: string): number | undefined {
  if (!source.getCurrentState) {
    return undefined;
  }
  return source.getCurrentState().editRevisions?.get(regionId);
}

function isAbortError(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) {
    return true;
  }
  if (err instanceof ProviderPolicyError && err.code === "aborted") {
    return true;
  }
  return err instanceof DOMException && err.name === "AbortError";
}

export async function translateSource(
  source: PageSourceInput,
  settings: PagePipelineSettings,
  signalArg?: AbortSignal,
): Promise<PageJobResult> {
  const signal = signalArg ?? settings.providerContext.signal;
  const snapSourceId = source.sourceId;
  const snapGeneration = source.generation;
  const editsById = normalizeEditsMap(source.edits);

  const snapshotEditRevisions = new Map<string, number>();
  for (const [regId, edit] of editsById.entries()) {
    snapshotEditRevisions.set(regId, edit.revision);
  }
  if (source.getCurrentState) {
    const currRevs = source.getCurrentState().editRevisions;
    if (currRevs) {
      for (const [regId, rev] of currRevs.entries()) {
        if (!snapshotEditRevisions.has(regId)) {
          snapshotEditRevisions.set(regId, rev);
        }
      }
    }
  }

  let currentProgress: PageJobProgress = {
    sourceId: snapSourceId,
    generation: snapGeneration,
    stage: "queued",
    totalRegions: 0,
    completedRegions: 0,
    failedRegions: 0,
  };
  const emitProgress = (patch: Partial<PageJobProgress>): PageJobProgress => {
    currentProgress = { ...currentProgress, ...patch };
    settings.onProgress?.(currentProgress);
    return currentProgress;
  };

  emitProgress({ stage: "queued" });

  const makeCancelledResult = (
    ocrKey: string,
    detectedLanguage: DetectedLanguage = "unknown",
    ocrFromCache = false,
    regions: PageRegionResult[] = [],
  ): PageJobResult => {
    const cancelledRegions: PageRegionResult[] = regions.map((r) =>
      r.manualEditRevision !== undefined && r.translatedText !== undefined
        ? r
        : { ...r, translatedText: undefined, status: "cancelled" },
    );
    const prog = emitProgress({
      stage: "cancelled",
      totalRegions: cancelledRegions.length,
      completedRegions: 0,
      failedRegions: 0,
    });
    return {
      status: "cancelled",
      stale: false,
      sourceId: snapSourceId,
      generation: snapGeneration,
      ocrKey,
      detectedLanguage,
      ocrFromCache,
      translationFromCache: false,
      regions: cancelledRegions,
      originalPreserved: true,
      progress: prog,
    };
  };

  const makeStaleResult = (
    ocrKey: string,
    detectedLanguage: DetectedLanguage = "unknown",
    ocrFromCache = false,
  ): PageJobResult => ({
    status: "stale",
    stale: true,
    sourceId: snapSourceId,
    generation: snapGeneration,
    ocrKey,
    detectedLanguage,
    ocrFromCache,
    translationFromCache: false,
    regions: [],
    originalPreserved: true,
    progress: currentProgress,
  });

  if (signal?.aborted) {
    return makeCancelledResult("");
  }

  const selectedBytes = source.selectedCrop ? source.selectedCrop.bytes : source.imageBytes;
  const selectedMime = source.selectedCrop ? source.selectedCrop.mimeType : source.mimeType;
  const selectedDigest = source.selectedCrop
    ? (source.selectedCrop.imageDigest ?? (await sha256Hex(selectedBytes)))
    : (source.imageDigest ?? (await sha256Hex(selectedBytes)));

  if (signal?.aborted) {
    return makeCancelledResult("");
  }
  if (isSourceStale(source, snapSourceId, snapGeneration)) {
    return makeStaleResult("");
  }

  const ocrKey = await buildOcrKey({
    profileId: settings.profileId,
    imageDigest: selectedDigest,
    options: settings.ocrWorker.options,
    pipelineVersion: settings.ocrWorker.pipelineVersion,
    ...(source.selectedCrop
      ? {
          crop: {
            bounds: source.selectedCrop.boundsInSource,
            sourceWidth: source.width,
            sourceHeight: source.height,
          },
        }
      : {}),
    ...(settings.ocrWorker.detectionOptions !== undefined
      ? { detectionOptions: settings.ocrWorker.detectionOptions }
      : {}),
  });

  // 1. Enforce OCR worker consent and network policy before checking/fetching OCR
  try {
    resolveOcrWorkerPolicy(settings.ocrWorker, settings.translation.network);
  } catch (err) {
    const code = err instanceof WorkerPolicyError ? err.code : "policy_denied";
    const message = err instanceof Error ? err.message : "OCR worker policy denied.";
    const prog = emitProgress({ stage: "failed", message });
    return {
      status: "failed",
      stale: false,
      sourceId: snapSourceId,
      generation: snapGeneration,
      ocrKey,
      detectedLanguage: "unknown",
      ocrFromCache: false,
      translationFromCache: false,
      regions: [],
      originalPreserved: true,
      progress: prog,
      error: { stage: "policy", code, message },
    };
  }

  // 2. Check OCR cache independently
  emitProgress({ stage: "recognizing" });
  const ocrStartedAt = performance.now();
  let ocrMs = 0;
  let translateMs = 0;
  let retries = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let switchedToFallback = false;
  let fallbackBlockedReason: string | undefined;
  let ocrRecord: OcrRecord | null = null;
  let ocrFromCache = false;
  const transientPatchesByWorkerId = new Map<string, TemporaryPatch>();

  const cachedOcr = settings.bypassOcrCache
    ? null
    : await settings.cache?.getOcr(settings.profileId, ocrKey);
  if (cachedOcr) {
    ocrRecord = cachedOcr.value;
    ocrFromCache = true;
    ocrMs = Math.max(0, performance.now() - ocrStartedAt);
  } else {
    try {
      const fetchImpl = settings.fetchImpl ?? settings.providerContext.fetchImpl;
      const rawOcrPage = await requestWorkerOcr(
        selectedBytes,
        selectedMime,
        settings.ocrWorker,
        settings.translation.network,
        fetchImpl,
        signal,
      );
      ocrMs = Math.max(0, performance.now() - ocrStartedAt);
      if (isAbortError(null, signal)) {
        return makeCancelledResult(ocrKey);
      }
      if (isSourceStale(source, snapSourceId, snapGeneration)) {
        return makeStaleResult(ocrKey);
      }

      const mappedOcrPage = source.selectedCrop
        ? mapOcrPageFromCrop(rawOcrPage, source.selectedCrop.boundsInSource)
        : rawOcrPage;

      for (const patch of mappedOcrPage.patches) {
        transientPatchesByWorkerId.set(patch.id, patch);
      }
      ocrRecord = createOcrRecord(mappedOcrPage);
      await settings.cache?.putOcr(settings.profileId, ocrKey, ocrRecord);
    } catch (err) {
      if (isAbortError(err, signal)) {
        return makeCancelledResult(ocrKey);
      }
      if (isSourceStale(source, snapSourceId, snapGeneration)) {
        return makeStaleResult(ocrKey);
      }
      const code =
        err instanceof WorkerPolicyError || err instanceof WorkerRequestError
          ? err.code
          : "ocr_failed";
      const message = err instanceof Error ? err.message : "OCR worker request failed.";
      const stage = err instanceof WorkerPolicyError ? "policy" : "ocr";
      const prog = emitProgress({ stage: "failed", message });
      return {
        status: "failed",
        stale: false,
        sourceId: snapSourceId,
        generation: snapGeneration,
        ocrKey,
        detectedLanguage: "unknown",
        ocrFromCache: false,
        translationFromCache: false,
        regions: [],
        originalPreserved: true,
        progress: prog,
        error: { stage, code, message },
      };
    }
  }

  if (signal?.aborted) {
    return makeCancelledResult(ocrKey, ocrRecord.detectedLanguage, ocrFromCache);
  }
  if (isSourceStale(source, snapSourceId, snapGeneration)) {
    return makeStaleResult(ocrKey, ocrRecord.detectedLanguage, ocrFromCache);
  }

  // 3. Apply source-scoped IDs, edits, and panel-aware reading order
  const previousById = new Map<string, PageRegionResult>(
    (settings.previousRegions ?? []).map((r) => [r.id, r]),
  );

  const rawRegions = ocrRecord.bubbles.map((bubble) => {
    const id = buildSourceRegionId(snapSourceId, bubble.id);
    const edit = editsById.get(id);
    return {
      id,
      bubble,
      edit,
      textBox: edit?.textBox ?? bubble.textBox,
      panelId: bubble.panelId,
      readingOrderOverride: edit?.readingOrderOverride,
    };
  });

  const orderedEntries = sortRegionsInReadingOrder(rawRegions, {
    readingDirection: settings.ocrWorker.options.readingDirection,
    directionOverride: source.directionOverride,
    explicitOrder: source.explicitOrder,
  });

  const baseRegions: PageRegionResult[] = orderedEntries.map(({ region, orderIndex }) => {
    const { bubble, edit } = region;
    const effectiveSourceText = edit?.correctedSourceText ?? bubble.sourceText;
    const innerBox = edit?.innerBox ?? bubble.innerBox;
    const transientPatch = transientPatchesByWorkerId.get(bubble.id);

    return {
      id: region.id,
      workerRegionId: bubble.id,
      sourceId: snapSourceId,
      generation: snapGeneration,
      orderIndex,
      kind: bubble.kind,
      vertical: bubble.vertical,
      textBox: region.textBox,
      ...(innerBox !== undefined ? { innerBox } : {}),
      ...(bubble.fillHex !== undefined ? { fillHex: bubble.fillHex } : {}),
      ...(bubble.groupId !== undefined ? { groupId: bubble.groupId } : {}),
      ...(bubble.panelId !== undefined ? { panelId: bubble.panelId } : {}),
      sourceText: bubble.sourceText,
      ...(edit?.correctedSourceText !== undefined
        ? { correctedSourceText: edit.correctedSourceText }
        : {}),
      effectiveSourceText,
      confidence: bubble.confidence,
      ...(edit?.typography !== undefined ? { typography: edit.typography } : {}),
      ...(transientPatch !== undefined ? { transientPatch } : {}),
      status: "untranslated" as const,
    };
  });

  if (settings.ocrOnly || baseRegions.length === 0) {
    const prog = emitProgress({
      stage: "completed",
      totalRegions: baseRegions.length,
      completedRegions: baseRegions.length,
      failedRegions: 0,
    });
    return {
      status: "completed",
      stale: false,
      sourceId: snapSourceId,
      generation: snapGeneration,
      ocrKey,
      detectedLanguage: ocrRecord.detectedLanguage,
      ocrFromCache,
      translationFromCache: false,
      regions: baseRegions,
      originalPreserved: baseRegions.length === 0,
      progress: prog,
    };
  }

  // 4. Separate manual-edit / preserved-neighbor regions from regions needing translation
  const scopeSet = settings.onlyRegionIds ? new Set(settings.onlyRegionIds) : null;
  const linesToTranslate: Line[] = [];
  const finalRegionById = new Map<string, PageRegionResult>();

  for (const region of baseRegions) {
    const edit = editsById.get(region.id);
    const inScope = scopeSet === null || scopeSet.has(region.id);

    if (edit?.correctedTranslation !== undefined) {
      finalRegionById.set(region.id, {
        ...region,
        translatedText: edit.correctedTranslation,
        manualEditRevision: edit.revision,
        status: "translated",
      });
      continue;
    }

    if (!inScope) {
      const prev = previousById.get(region.id);
      if (prev) {
        finalRegionById.set(region.id, {
          ...region,
          ...(prev.translatedText !== undefined ? { translatedText: prev.translatedText } : {}),
          ...(prev.manualEditRevision !== undefined
            ? { manualEditRevision: prev.manualEditRevision }
            : {}),
          status: prev.status,
          ...(prev.failureCode !== undefined ? { failureCode: prev.failureCode } : {}),
          ...(prev.failureReason !== undefined ? { failureReason: prev.failureReason } : {}),
          ...(prev.providerId !== undefined ? { providerId: prev.providerId } : {}),
          ...(prev.model !== undefined ? { model: prev.model } : {}),
        });
      } else {
        finalRegionById.set(region.id, region);
      }
      continue;
    }

    if (region.effectiveSourceText.trim().length === 0) {
      finalRegionById.set(region.id, region);
      continue;
    }

    linesToTranslate.push({ id: region.id, text: region.effectiveSourceText });
    finalRegionById.set(region.id, region);
  }

  if (linesToTranslate.length === 0) {
    const regions = baseRegions.map((r) => finalRegionById.get(r.id) ?? r);
    const completed = regions.filter((r) => r.status === "translated").length;
    const prog = emitProgress({
      stage: "completed",
      totalRegions: regions.length,
      completedRegions: completed,
      failedRegions: 0,
    });
    return {
      status: "completed",
      stale: false,
      sourceId: snapSourceId,
      generation: snapGeneration,
      ocrKey,
      detectedLanguage: ocrRecord.detectedLanguage,
      ocrFromCache,
      translationFromCache: false,
      regions,
      originalPreserved: completed === 0,
      progress: prog,
    };
  }

  const effectiveSourceLang =
    settings.ocrWorker.options.sourceLang === "auto" && ocrRecord.detectedLanguage !== "unknown"
      ? ocrRecord.detectedLanguage
      : settings.ocrWorker.options.sourceLang;

  const primaryProvider = getProviderFromRegistry(
    settings.providers,
    settings.translation.primaryProviderId,
  );
  if (!primaryProvider) {
    const message = `Primary provider "${settings.translation.primaryProviderId}" not found.`;
    const regions = baseRegions.map((r) => finalRegionById.get(r.id) ?? r);
    const prog = emitProgress({ stage: "failed", totalRegions: regions.length, message });
    return {
      status: "failed",
      stale: false,
      sourceId: snapSourceId,
      generation: snapGeneration,
      ocrKey,
      detectedLanguage: ocrRecord.detectedLanguage,
      ocrFromCache,
      translationFromCache: false,
      regions,
      originalPreserved: true,
      progress: prog,
      error: { stage: "policy", code: "missing_provider", message },
    };
  }

  const glossary: SeriesGlossary = source.glossary ?? { seriesId: "default", terms: [] };
  const context: PageContextWindow = source.context ?? [];
  const effectivePrompt = settings.providerContext.prompt ?? settings.translation.prompt;
  const effectivePromptVersion =
    settings.providerContext.promptVersion ?? settings.translation.promptVersion ?? "1.0.0";

  const translationKey = await buildTranslationKey({
    profileId: settings.profileId,
    ocrKeyOrVisionDigest: ocrKey,
    lines: linesToTranslate,
    sourceLang: effectiveSourceLang,
    targetLang: "en",
    readingDirection: source.directionOverride ?? settings.ocrWorker.options.readingDirection,
    mode: primaryProvider.mode,
    providerId: primaryProvider.id,
    providerRevision: primaryProvider.revision,
    model: primaryProvider.model,
    generationSettings: {
      temperature: primaryProvider.temperature,
      maxInputTokens: primaryProvider.maxInputTokens,
      maxOutputTokens: primaryProvider.maxOutputTokens,
      jsonMode: primaryProvider.jsonMode,
      optionalParameters: primaryProvider.optionalParameters,
    },
    promptVersion: effectivePromptVersion,
    prompt: effectivePrompt,
    glossary,
    context,
  });

  emitProgress({
    stage: "translating",
    totalRegions: baseRegions.length,
  });

  // 5. Check translation cache independently (after policy verification or offline hit)
  const effectiveProviderContext: ProviderClientContext = {
    ...settings.providerContext,
    network: settings.translation.network,
    prompt: effectivePrompt,
    promptVersion: effectivePromptVersion,
    fetchImpl: settings.providerContext.fetchImpl ?? settings.fetchImpl,
    signal,
  };

  try {
    verifyProviderPolicy(
      primaryProvider,
      effectiveProviderContext,
      primaryProvider.mode === "vision" ? "vision" : "text",
      signal,
    );
  } catch (err) {
    if (isAbortError(err, signal)) {
      return makeCancelledResult(
        ocrKey,
        ocrRecord.detectedLanguage,
        ocrFromCache,
        baseRegions.map((r) => finalRegionById.get(r.id) ?? r),
      );
    }
    const code = err instanceof ProviderPolicyError ? err.code : "policy_denied";
    const message = err instanceof Error ? err.message : "Translation policy denied.";
    const regions = baseRegions.map((r) => finalRegionById.get(r.id) ?? r);
    const prog = emitProgress({ stage: "failed", totalRegions: regions.length, message });
    return {
      status: "failed",
      stale: false,
      sourceId: snapSourceId,
      generation: snapGeneration,
      ocrKey,
      translationKey,
      detectedLanguage: ocrRecord.detectedLanguage,
      ocrFromCache,
      translationFromCache: false,
      regions,
      originalPreserved: true,
      progress: prog,
      error: { stage: "policy", code, message },
    };
  }

  let translationFromCache = false;
  let lastDiagErrorCategory: ProviderErrorCategory | undefined;
  let lastDiagHttpStatus: number | undefined;
  let lastDiagRetryAfterMs: number | undefined;
  const cachedTranslation = settings.bypassTranslationCache
    ? null
    : await settings.cache?.getTranslation(settings.profileId, translationKey);

  if (cachedTranslation) {
    translationFromCache = true;
    const cachedById = new Map(cachedTranslation.value.lines.map((l) => [l.id, l.text]));
    for (const line of linesToTranslate) {
      const reg = finalRegionById.get(line.id);
      const translatedText = cachedById.get(line.id);
      if (!reg || translatedText === undefined) {
        continue;
      }
      const latestRev = getLatestEditRevision(source, line.id);
      const snapRev = snapshotEditRevisions.get(line.id) ?? 0;
      if (latestRev !== undefined && latestRev > snapRev) {
        const liveManualText = source.getCurrentState?.().manualTranslations?.get(line.id);
        finalRegionById.set(line.id, {
          ...reg,
          ...(liveManualText !== undefined
            ? { translatedText: liveManualText, status: "translated" as const }
            : {}),
          manualEditRevision: latestRev,
        });
        continue;
      }
      finalRegionById.set(line.id, {
        ...reg,
        translatedText,
        status: "translated",
        providerId: cachedTranslation.value.providerId,
        model: cachedTranslation.value.model,
      });
    }
  } else {
    const translateRequest: TranslatePageRequest = {
      pageId: snapSourceId,
      sourceLang: effectiveSourceLang,
      targetLang: "en",
      readingDirection: source.directionOverride ?? settings.ocrWorker.options.readingDirection,
      lines: linesToTranslate,
      glossary,
      context,
    };

    const translateStartedAt = performance.now();
    try {
      const dispatchTranslate = settings.translateRequestDispatcher ?? translateWithRouter;
      const routerRes = await dispatchTranslate(
        translateRequest,
        settings.translation,
        settings.providers,
        effectiveProviderContext,
        signal,
      );
      translateMs = Math.max(0, performance.now() - translateStartedAt);
      switchedToFallback = routerRes.switchedToFallback;
      fallbackBlockedReason = routerRes.fallbackBlockedReason;
      for (const diag of routerRes.diagnosticsByProvider) {
        retries += Math.max(0, diag.totalAttempts - 1);
        inputTokens += diag.usage.promptTokens ?? 0;
        outputTokens += diag.usage.completionTokens ?? 0;
        if (diag.errorCategory) lastDiagErrorCategory = diag.errorCategory;
        if (diag.httpStatus !== undefined) lastDiagHttpStatus = diag.httpStatus;
        if (diag.retryAfterMs !== undefined) lastDiagRetryAfterMs = diag.retryAfterMs;
      }

      if (isAbortError(null, signal)) {
        return makeCancelledResult(
          ocrKey,
          ocrRecord.detectedLanguage,
          ocrFromCache,
          baseRegions.map((r) => finalRegionById.get(r.id) ?? r),
        );
      }
      if (isSourceStale(source, snapSourceId, snapGeneration)) {
        return makeStaleResult(ocrKey, ocrRecord.detectedLanguage, ocrFromCache);
      }

      let anyFailed = false;
      let anyManualOverrideMidFlight = false;

      for (const line of linesToTranslate) {
        const reg = finalRegionById.get(line.id);
        const prov = routerRes.provenanceById[line.id];
        if (!reg || !prov) {
          continue;
        }

        const latestRev = getLatestEditRevision(source, line.id);
        const snapRev = snapshotEditRevisions.get(line.id) ?? 0;
        if (latestRev !== undefined && latestRev > snapRev) {
          // Manual English edit arrived while translation was in flight -> never overwrite it
          anyManualOverrideMidFlight = true;
          const prevReg = previousById.get(line.id);
          const liveManualText = source.getCurrentState?.().manualTranslations?.get(line.id);
          const preservedText = liveManualText ?? prevReg?.translatedText;
          finalRegionById.set(line.id, {
            ...reg,
            ...(preservedText !== undefined
              ? {
                  translatedText: preservedText,
                  status:
                    liveManualText !== undefined
                      ? ("translated" as const)
                      : (prevReg?.status ?? "translated"),
                }
              : {}),
            manualEditRevision: latestRev,
          });
          continue;
        }

        if (prov.status === "translated" && prov.text !== undefined) {
          finalRegionById.set(line.id, {
            ...reg,
            translatedText: prov.text,
            status: "translated",
            providerId: prov.providerId,
            model: prov.model,
          });
        } else {
          anyFailed = true;
          finalRegionById.set(line.id, {
            ...reg,
            translatedText: undefined,
            status: "failed",
            failureCode: prov.failureCode ?? "missing",
            failureReason: `Translation ${prov.failureCode ?? "missing"} from ${prov.providerId}`,
            providerId: prov.providerId,
            model: prov.model,
          });
        }
      }

      // Only cache complete successful translations without mid-flight manual collisions
      if (!anyFailed && !anyManualOverrideMidFlight && routerRes.responses.length > 0) {
        const mergedLines: Line[] = [];
        let cacheProviderId = primaryProvider.id;
        let cacheModel = primaryProvider.model;
        const distinctProviders = new Set(
          routerRes.responses.map((r) => `${r.providerId}:${r.model}`),
        );
        if (distinctProviders.size === 1) {
          const only = routerRes.responses[0];
          if (only) {
            cacheProviderId = only.providerId;
            cacheModel = only.model;
          }
        } else {
          const last = routerRes.responses[routerRes.responses.length - 1];
          if (last) {
            cacheProviderId = last.providerId;
            cacheModel = last.model;
          }
        }
        for (const line of linesToTranslate) {
          const reg = finalRegionById.get(line.id);
          if (reg?.status === "translated" && reg.translatedText !== undefined) {
            mergedLines.push({ id: line.id, text: reg.translatedText });
          }
        }
        if (mergedLines.length === linesToTranslate.length && distinctProviders.size === 1) {
          await settings.cache?.putTranslation(settings.profileId, translationKey, {
            lines: mergedLines,
            providerId: cacheProviderId,
            model: cacheModel,
          });
        }
      }
    } catch (err) {
      if (isAbortError(err, signal)) {
        return makeCancelledResult(
          ocrKey,
          ocrRecord.detectedLanguage,
          ocrFromCache,
          baseRegions.map((r) => finalRegionById.get(r.id) ?? r),
        );
      }
      if (isSourceStale(source, snapSourceId, snapGeneration)) {
        return makeStaleResult(ocrKey, ocrRecord.detectedLanguage, ocrFromCache);
      }
      const rawErrorCode =
        err instanceof ProviderPolicyError
          ? err.code
          : err && typeof err === "object" && typeof (err as { code?: unknown }).code === "string"
            ? (err as { code: string }).code
            : "translation_failed";
      const code = rawErrorCode;
      const message = err instanceof Error ? err.message : "Translation request failed.";
      const regions = baseRegions.map((r) => finalRegionById.get(r.id) ?? r);
      const prog = emitProgress({ stage: "failed", totalRegions: regions.length, message });
      return {
        status: "failed",
        stale: false,
        sourceId: snapSourceId,
        generation: snapGeneration,
        ocrKey,
        translationKey,
        detectedLanguage: ocrRecord.detectedLanguage,
        ocrFromCache,
        translationFromCache: false,
        regions,
        originalPreserved: true,
        progress: prog,
        error: {
          stage: err instanceof ProviderPolicyError ? "policy" : "translation",
          code,
          message,
        },
      };
    }
  }

  emitProgress({
    stage: "rendering",
    totalRegions: baseRegions.length,
  });

  const regions = baseRegions.map((r) => finalRegionById.get(r.id) ?? r);
  const completedCount = regions.filter((r) => r.status === "translated").length;
  const failedCount = regions.filter((r) => r.status === "failed").length;
  const allFailed = completedCount === 0 && failedCount > 0;
  const finalStage: PageJobStage = allFailed ? "failed" : "completed";

  let pageTranslationError: { stage: "translation"; code: string; message: string } | undefined;
  if (allFailed) {
    const firstFailed = regions.find((r) => r.status === "failed");
    const retrySec =
      lastDiagRetryAfterMs !== undefined && lastDiagRetryAfterMs > 0
        ? Math.max(1, Math.ceil(lastDiagRetryAfterMs / 1000))
        : 0;
    if (lastDiagErrorCategory === "auth") {
      pageTranslationError = {
        stage: "translation",
        code: "auth",
        message: `AI provider rejected your API key or account${lastDiagHttpStatus ? ` (HTTP ${lastDiagHttpStatus})` : ""}. Check your API key in Settings.`,
      };
    } else if (lastDiagErrorCategory === "rate_limit") {
      pageTranslationError = {
        stage: "translation",
        code: "rate_limit",
        message:
          retrySec > 0
            ? `AI provider rate limited — pausing for ~${retrySec}s before retrying.`
            : "AI provider rate limit reached. Wait a moment and try again.",
      };
    } else if (lastDiagErrorCategory === "timeout") {
      pageTranslationError = {
        stage: "translation",
        code: "timeout",
        message: "AI provider timed out before responding. Try again or pick a faster model.",
      };
    } else if (lastDiagErrorCategory === "network") {
      pageTranslationError = {
        stage: "translation",
        code: "network",
        message: "Could not reach the AI provider. Check your internet connection or API URL.",
      };
    } else if (lastDiagErrorCategory === "refused" || firstFailed?.failureCode === "refused") {
      pageTranslationError = {
        stage: "translation",
        code: "refused",
        message: "The AI provider declined to translate this page. Original artwork preserved.",
      };
    } else if (lastDiagHttpStatus === 404) {
      pageTranslationError = {
        stage: "translation",
        code: "model_not_found",
        message: "AI model was not found (HTTP 404). Check the model name in Settings.",
      };
    } else if (lastDiagErrorCategory === "permission") {
      pageTranslationError = {
        stage: "translation",
        code: "invalid_request",
        message: `AI provider rejected the request${lastDiagHttpStatus ? ` (HTTP ${lastDiagHttpStatus})` : ""}. Check model and URL in Settings.`,
      };
    } else if (lastDiagHttpStatus !== undefined && lastDiagHttpStatus >= 500) {
      pageTranslationError = {
        stage: "translation",
        code: "unavailable",
        message: `AI provider returned a temporary server error (HTTP ${lastDiagHttpStatus}). Original artwork preserved.`,
      };
    } else {
      const code = firstFailed?.failureCode ?? "translation_failed";
      const message =
        code === "unavailable"
          ? "The AI provider was temporarily unavailable. Check Settings or try again."
          : "The AI provider returned an unexpected response for this page. Click Retry Failed to try again.";
      pageTranslationError = { stage: "translation", code, message };
    }
  }

  const prog = emitProgress({
    stage: finalStage,
    totalRegions: regions.length,
    completedRegions: completedCount,
    failedRegions: failedCount,
    ...(pageTranslationError ? { message: pageTranslationError.message } : {}),
  });

  return {
    status: allFailed ? "failed" : "completed",
    stale: false,
    sourceId: snapSourceId,
    generation: snapGeneration,
    ocrKey,
    translationKey,
    detectedLanguage: ocrRecord.detectedLanguage,
    ocrFromCache,
    translationFromCache,
    regions,
    originalPreserved: completedCount === 0,
    progress: prog,
    ...(pageTranslationError ? { error: pageTranslationError } : {}),
    metrics: {
      ocrMs,
      translateMs,
      retries,
      tokens: {
        input: inputTokens,
        output: outputTokens,
        total: inputTokens + outputTokens,
      },
      switchedToFallback,
      ...(fallbackBlockedReason !== undefined ? { fallbackBlockedReason } : {}),
    },
  };
}

export async function retryRegion(
  source: PageSourceInput,
  settings: PagePipelineSettings,
  regionId: string,
  previousResult: PageJobResult,
  signal?: AbortSignal,
  options: { bypassTranslationCache?: boolean | undefined } = {},
): Promise<PageJobResult> {
  return await translateSource(
    source,
    {
      ...settings,
      onlyRegionIds: [regionId],
      previousRegions: previousResult.regions,
      ...(options.bypassTranslationCache !== undefined
        ? { bypassTranslationCache: options.bypassTranslationCache }
        : {}),
    },
    signal,
  );
}
