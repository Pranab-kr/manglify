import {
  createProviderCooldownTracker,
  type FetchLike,
  fetchModels,
  type ProviderClientContext,
  type ProviderConfig,
  ProviderPolicyError,
  type RouterTranslationResult,
  resolveProviderUrls,
  testConnection,
} from "@manglify/shared/ai";
import {
  type CacheStoreAdapter,
  IndexedDbCacheStore,
  MemoryCacheStore,
  sha256Hex,
} from "@manglify/shared/cache";
import type {
  Box,
  Cleaning,
  PixelBox,
  ReadingDirection,
  Size2D,
  SourceLanguage,
} from "@manglify/shared/contracts";
import {
  ChapterContextManager,
  checkWorkerHealth,
  type PageJobProgress,
  type PageJobResult,
  type PagePipelineSettings,
  type PageSourceInput,
  type RegionEditState,
  retryRegion,
  translateSource,
} from "@manglify/shared/pipeline";
import { CrossPanelTranslationBatcher } from "./batcher.js";
import {
  base64ToBytes,
  bytesToBase64,
  computeBoundedCaptureDimensions,
  cropCapturedImageBytes,
  decodeDataUrlToBytes,
  MAX_CAPTURE_BYTES,
  MAX_CAPTURE_PIXELS,
} from "./capture.js";
import {
  isLikelyHtmlOrTextBytes,
  isTranscodableImageBytes,
  isTrustedExtensionPageSender,
  normalizeOrigin,
  originToHostPermissionPattern,
  type PermissionRegistry,
  sniffImageMime,
  validateContentSender,
  validateRegisteredImageUrl,
} from "./permissions.js";
import type {
  ActivationMethod,
  ActiveTabSession,
  BrowserApiAdapter,
  ChromeTranslateDocumentRequest,
  ChromeTranslateDocumentResponse,
  ExtensionResponse,
  ExtensionRuntimeMessage,
  LocalPixelPayload,
  RegisteredImageDescriptor,
  SanitizedJobMetadata,
  SenderInfo,
  TranslationScope,
} from "./protocol.js";

const STORAGE_JOBS_KEY = "manglify:persisted_jobs:v1";
const EXTENSION_CACHE_DB_NAME = "manglify-extension-store";
const EXTENSION_PROFILE_ID = "extension-default";
const MAX_PERSISTED_JOBS = 50;

export type CropCaptureFn = (
  dataUrl: string,
  cropRectPx: PixelBox,
  viewportSize: Size2D,
  devicePixelRatio: number,
) => Promise<{ bytes: Uint8Array; mimeType: "image/png"; width: number; height: number }>;

interface InFlightJob {
  jobId: string;
  tabId: number;
  frameId: number;
  generation: number;
  controller: AbortController;
}

interface PendingVisibleCapture {
  captureId: string;
  tabId: number;
  frameId: number;
  generation: number;
  origin: string;
  bytes: Uint8Array;
  mimeType: "image/png";
  width: number;
  height: number;
  selectionViewportRect: PixelBox;
  createdAt: number;
}

function sessionKey(tabId: number, frameId = 0): string {
  return `${tabId}:${frameId}`;
}

function normalizeDocumentUrl(rawUrl: string | undefined): string | null {
  if (!rawUrl) return null;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return `${parsed.origin}${parsed.pathname}${parsed.search}`;
  } catch {
    return null;
  }
}

function sourceStateKey(
  tabId: number,
  frameId: number,
  generation: number,
  sourceId: string,
): string {
  return `${tabId}:${frameId}:${generation}:${sourceId}`;
}

function sanitizeJobMetadata(input: SanitizedJobMetadata): SanitizedJobMetadata {
  return {
    jobId: String(input.jobId),
    tabId: Number(input.tabId),
    frameId: Number(input.frameId),
    generation: Number(input.generation),
    origin: String(input.origin),
    scope: input.scope,
    status: input.status,
    totalRegions: Math.max(0, Math.round(input.totalRegions)),
    completedRegions: Math.max(0, Math.round(input.completedRegions)),
    failedRegions: Math.max(0, Math.round(input.failedRegions)),
    interrupted: Boolean(input.interrupted),
    createdAt: Number(input.createdAt),
    updatedAt: Number(input.updatedAt),
    ...(input.errorMessage ? { errorMessage: String(input.errorMessage).slice(0, 240) } : {}),
  };
}

function inferImageMimeFromUrl(url: string): "image/png" | "image/jpeg" | "image/webp" {
  const lower = url.toLowerCase();
  if (lower.includes(".jpg") || lower.includes(".jpeg")) return "image/jpeg";
  if (lower.includes(".webp")) return "image/webp";
  return "image/png";
}

function isInFlightStatus(status: SanitizedJobMetadata["status"]): boolean {
  return (
    status === "queued" ||
    status === "recognizing" ||
    status === "translating" ||
    status === "rendering"
  );
}

class ChromeDocumentTranslationError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "ChromeDocumentTranslationError";
    this.code = code;
  }
}

export class BackgroundOrchestrator {
  private readonly browserApi: BrowserApiAdapter;
  private readonly registry: PermissionRegistry;
  private readonly cacheStore: CacheStoreAdapter;
  private readonly baseFetch: FetchLike;
  private readonly now: () => number;
  private readonly cropCaptureFn: CropCaptureFn;

  private readonly sessions = new Map<string, ActiveTabSession>();
  private readonly nextGenerationByTabFrame = new Map<string, number>();
  private readonly lastDocumentUrlByTab = new Map<number, string>();
  private readonly registeredImages = new Map<string, Map<string, RegisteredImageDescriptor>>();
  private readonly inFlightJobs = new Map<string, InFlightJob>();
  private readonly pendingVisibleCaptures = new Map<string, PendingVisibleCapture>();
  private readonly recentResults = new Map<string, PageJobResult>();
  private readonly transientSourcePixels = new Map<string, LocalPixelPayload>();
  private readonly activeEdits = new Map<string, Map<string, RegionEditState>>();
  private readonly contextManager = new ChapterContextManager();
  private readonly cooldownTracker = createProviderCooldownTracker();
  private readonly translationBatcher = new CrossPanelTranslationBatcher();
  private readonly maxConcurrentOcr = 2;
  private readonly maxVisibleFastLaneOcr = 1;
  private ocrInFlight = 0;
  private readonly ocrWaiters: Array<{
    priority: "visible" | "background";
    grant: () => void;
    reject: (err: unknown) => void;
  }> = [];
  private persistedJobs: SanitizedJobMetadata[] = [];
  private jobCounter = 1;
  private captureCounter = 1;

  constructor(deps: {
    browserApi: BrowserApiAdapter;
    registry: PermissionRegistry;
    cacheStore?: CacheStoreAdapter | undefined;
    fetchImpl?: FetchLike | undefined;
    now?: (() => number) | undefined;
    cropCaptureFn?: CropCaptureFn | undefined;
  }) {
    this.browserApi = deps.browserApi;
    this.registry = deps.registry;
    this.now = deps.now ?? Date.now;
    this.baseFetch = deps.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.cropCaptureFn =
      deps.cropCaptureFn ??
      (async (dataUrl, cropRectPx, viewportSize, devicePixelRatio) => {
        const { bytes } = decodeDataUrlToBytes(dataUrl);
        return await cropCapturedImageBytes(bytes, cropRectPx, viewportSize, devicePixelRatio);
      });

    if (deps.cacheStore) {
      this.cacheStore = deps.cacheStore;
    } else if (typeof globalThis.indexedDB !== "undefined") {
      this.cacheStore = new IndexedDbCacheStore({
        dbName: EXTENSION_CACHE_DB_NAME,
        now: this.now,
      });
    } else {
      this.cacheStore = new MemoryCacheStore({ now: this.now });
    }
  }

  async init(): Promise<void> {
    await this.registry.loadFromStorage();
    this.cacheStore.setEnabled(this.registry.getCacheEnabled());
    await this.cacheStore.init();

    const stored = await this.browserApi.storage.get(STORAGE_JOBS_KEY);
    const rawList = stored[STORAGE_JOBS_KEY];
    if (Array.isArray(rawList)) {
      let modified = false;
      this.persistedJobs = rawList
        .filter((item): item is SanitizedJobMetadata => Boolean(item && typeof item === "object"))
        .map((item) => {
          const clean = sanitizeJobMetadata(item);
          if (isInFlightStatus(clean.status)) {
            modified = true;
            return {
              ...clean,
              status: "interrupted" as const,
              interrupted: true,
              updatedAt: this.now(),
              errorMessage: "Background stopped while job was active. Explicit retry required.",
            };
          }
          return clean;
        })
        .slice(0, MAX_PERSISTED_JOBS);

      if (modified) {
        await this.savePersistedJobs();
      }
    }
  }

  private acquireOcrSlot(
    priority: "visible" | "background",
    signal?: AbortSignal,
  ): Promise<() => void> {
    if (signal?.aborted) {
      return Promise.reject(new ProviderPolicyError("aborted", "OCR request aborted in queue."));
    }
    const createRelease = (): (() => void) => {
      let released = false;
      return () => {
        if (released) return;
        released = true;
        this.ocrInFlight = Math.max(0, this.ocrInFlight - 1);
        this.pumpOcrWaiters();
      };
    };

    const slotCap =
      priority === "visible"
        ? this.maxConcurrentOcr + this.maxVisibleFastLaneOcr
        : this.maxConcurrentOcr;
    if (this.ocrInFlight < slotCap) {
      this.ocrInFlight += 1;
      return Promise.resolve(createRelease());
    }

    return new Promise<() => void>((resolve, reject) => {
      const waiter = {
        priority,
        grant: () => {
          signal?.removeEventListener("abort", onAbort);
          resolve(createRelease());
        },
        reject: (err: unknown) => {
          signal?.removeEventListener("abort", onAbort);
          reject(err);
        },
      };
      const onAbort = (): void => {
        const idx = this.ocrWaiters.indexOf(waiter);
        if (idx >= 0) {
          this.ocrWaiters.splice(idx, 1);
        }
        reject(new ProviderPolicyError("aborted", "OCR request aborted in queue."));
      };
      signal?.addEventListener("abort", onAbort, { once: true });

      if (priority === "visible") {
        // Place visible panel ahead of background prefetches while preserving FIFO among visible panels
        const firstBgIdx = this.ocrWaiters.findIndex((w) => w.priority !== "visible");
        if (firstBgIdx >= 0) {
          this.ocrWaiters.splice(firstBgIdx, 0, waiter);
        } else {
          this.ocrWaiters.push(waiter);
        }
      } else {
        this.ocrWaiters.push(waiter);
      }
    });
  }

  private pumpOcrWaiters(): void {
    while (this.ocrWaiters.length > 0) {
      const next = this.ocrWaiters[0];
      if (!next) break;
      const cap =
        next.priority === "visible"
          ? this.maxConcurrentOcr + this.maxVisibleFastLaneOcr
          : this.maxConcurrentOcr;
      if (this.ocrInFlight >= cap) {
        break;
      }
      this.ocrWaiters.shift();
      this.ocrInFlight += 1;
      next.grant();
    }
  }

  private async savePersistedJobs(): Promise<void> {
    const clean = this.persistedJobs.slice(0, MAX_PERSISTED_JOBS).map(sanitizeJobMetadata);
    this.persistedJobs = clean;
    await this.browserApi.storage.set({ [STORAGE_JOBS_KEY]: clean });
  }

  private async upsertJobMetadata(meta: SanitizedJobMetadata): Promise<void> {
    const clean = sanitizeJobMetadata(meta);
    const idx = this.persistedJobs.findIndex((j) => j.jobId === clean.jobId);
    if (idx >= 0) {
      this.persistedJobs[idx] = clean;
    } else {
      this.persistedJobs.unshift(clean);
    }
    this.persistedJobs = this.persistedJobs.slice(0, MAX_PERSISTED_JOBS);
    await this.savePersistedJobs();
  }

  async getPersistedJobs(): Promise<SanitizedJobMetadata[]> {
    return this.persistedJobs.map(sanitizeJobMetadata);
  }

  getTabSession(tabId: number, frameId = 0): ActiveTabSession | undefined {
    return this.sessions.get(sessionKey(tabId, frameId));
  }

  shouldAutoActivateOnNavigation(rawOrigin: string): boolean {
    try {
      const pref = this.registry.getSitePreference(rawOrigin);
      return pref.autoActivateOptIn;
    } catch {
      return false;
    }
  }

  async activateTab(
    tabId: number,
    options: {
      frameId?: number | undefined;
      origin: string;
      activatedBy: ActivationMethod;
      injectScript?: boolean | undefined;
      pendingIntent?: ActiveTabSession["pendingIntent"] | undefined;
    },
  ): Promise<ActiveTabSession> {
    const frameId = options.frameId ?? 0;
    const key = sessionKey(tabId, frameId);
    const prevGen = Math.max(
      this.sessions.get(key)?.generation ?? 0,
      this.nextGenerationByTabFrame.get(key) ?? 0,
    );
    const nextGen = prevGen + 1;
    this.nextGenerationByTabFrame.set(key, nextGen);

    const prevSession = this.sessions.get(key);
    if (prevSession) {
      this.contextManager.resetTab(`${prevSession.origin}:${tabId}:${frameId}`);
    }
    await this.cancelTabJobs(tabId, frameId, "Re-activated tab session.");

    const origin = normalizeOrigin(options.origin);
    const session: ActiveTabSession = {
      tabId,
      frameId,
      generation: nextGen,
      origin,
      activatedBy: options.activatedBy,
      activatedAt: this.now(),
      ...(options.pendingIntent ? { pendingIntent: options.pendingIntent } : {}),
    };
    this.sessions.set(key, session);
    this.registeredImages.set(key, new Map());

    if (options.injectScript) {
      await this.browserApi.scripting.executeScript({
        target: { tabId, frameIds: [frameId] },
        files: ["content-scripts/content.js"],
      });
    }

    return session;
  }

  registerImages(
    tabId: number,
    frameId: number,
    generation: number,
    images: readonly RegisteredImageDescriptor[],
  ): void {
    const session = this.sessions.get(sessionKey(tabId, frameId));
    if (!session || session.generation !== generation) {
      return;
    }
    const bucket = new Map<string, RegisteredImageDescriptor>();
    for (const img of images) {
      try {
        validateRegisteredImageUrl(img.url);
        bucket.set(img.id, img);
      } catch {
        // Ignore images with disallowed schemes or embedded credentials
      }
    }
    this.registeredImages.set(sessionKey(tabId, frameId), bucket);
  }

  async cancelTabJobs(
    tabId: number,
    frameId?: number,
    reason = "Cancelled by user",
  ): Promise<number> {
    let cancelled = 0;
    const cancelledSessions = new Set<string>();
    for (const [jobId, flight] of this.inFlightJobs.entries()) {
      if (flight.tabId !== tabId) continue;
      if (frameId !== undefined && flight.frameId !== frameId) continue;
      cancelledSessions.add(`${flight.tabId}:${flight.frameId}:${flight.generation}`);
      flight.controller.abort(new Error(reason));
      this.inFlightJobs.delete(jobId);
      cancelled += 1;

      const existing = this.persistedJobs.find((j) => j.jobId === jobId);
      if (existing && isInFlightStatus(existing.status)) {
        await this.upsertJobMetadata({
          ...existing,
          status: "cancelled",
          interrupted: false,
          updatedAt: this.now(),
          errorMessage: reason,
        });
      }
    }
    for (const sess of cancelledSessions) {
      this.translationBatcher.cancelSession(sess);
    }
    return cancelled;
  }

  async onTabUpdated(
    tabId: number,
    changeInfo: { url?: string; status?: string },
    tabUrl?: string,
  ): Promise<void> {
    const effectiveUrl = changeInfo.url ?? tabUrl;
    const nextDocUrl = normalizeDocumentUrl(effectiveUrl);
    const prevDocUrl = this.lastDocumentUrlByTab.get(tabId);
    const isHashOnlyUrlChange =
      Boolean(changeInfo.url) &&
      changeInfo.status !== "loading" &&
      nextDocUrl !== null &&
      prevDocUrl !== undefined &&
      nextDocUrl === prevDocUrl;

    if (changeInfo.status === "loading" || (Boolean(changeInfo.url) && !isHashOnlyUrlChange)) {
      await this.cancelTabJobs(tabId, undefined, "Tab navigated away.");
      for (const [key, session] of this.sessions.entries()) {
        if (session.tabId !== tabId) continue;
        // Bump generation and invalidate old registrations and chapter context on navigation
        this.contextManager.resetTab(`${session.origin}:${session.tabId}:${session.frameId}`);
        this.sessions.delete(key);
        this.registeredImages.delete(key);
      }
      for (const [capId, cap] of this.pendingVisibleCaptures.entries()) {
        if (cap.tabId === tabId) {
          this.pendingVisibleCaptures.delete(capId);
        }
      }
      for (const editKey of [...this.activeEdits.keys()]) {
        if (editKey.startsWith(`${tabId}:`)) {
          this.activeEdits.delete(editKey);
        }
      }
      for (const resKey of [...this.recentResults.keys()]) {
        if (resKey.startsWith(`${tabId}:`)) {
          this.recentResults.delete(resKey);
        }
      }
      for (const pKey of [...this.transientSourcePixels.keys()]) {
        if (pKey.startsWith(`${tabId}:`)) {
          this.transientSourcePixels.delete(pKey);
        }
      }
    }

    if (nextDocUrl) {
      this.lastDocumentUrlByTab.set(tabId, nextDocUrl);
    }

    if (changeInfo.status === "complete" && effectiveUrl) {
      try {
        const origin = normalizeOrigin(effectiveUrl);
        const existingSession = this.sessions.get(sessionKey(tabId, 0));
        const alreadyActiveSameDocument =
          existingSession !== undefined &&
          existingSession.origin === origin &&
          nextDocUrl !== null &&
          (prevDocUrl === undefined || prevDocUrl === nextDocUrl);
        if (!alreadyActiveSameDocument && this.shouldAutoActivateOnNavigation(origin)) {
          const browserAllowed = await this.registry.hasBrowserHostPermission(origin);
          if (browserAllowed) {
            const session = await this.activateTab(tabId, {
              origin,
              activatedBy: "persistent_opt_in",
              injectScript: true,
            });
            await this.browserApi.tabs
              .sendMessage?.(tabId, { type: "bg:sessionActivated", session }, { frameId: 0 })
              .catch(() => undefined);
          }
        }
      } catch {
        // Non-http(s) URL (about:blank, chrome://, etc.) -> do nothing
      }
    }
  }

  async onTabRemoved(tabId: number): Promise<void> {
    this.lastDocumentUrlByTab.delete(tabId);
    await this.cancelTabJobs(tabId, undefined, "Tab closed.");
    for (const [key, session] of this.sessions.entries()) {
      if (session.tabId !== tabId) continue;
      this.contextManager.resetTab(`${session.origin}:${session.tabId}:${session.frameId}`);
      this.sessions.delete(key);
      this.registeredImages.delete(key);
    }
    for (const genKey of [...this.nextGenerationByTabFrame.keys()]) {
      if (genKey.startsWith(`${tabId}:`)) {
        this.nextGenerationByTabFrame.delete(genKey);
      }
    }
    for (const [capId, cap] of this.pendingVisibleCaptures.entries()) {
      if (cap.tabId === tabId) {
        this.pendingVisibleCaptures.delete(capId);
      }
    }
    for (const pKey of [...this.transientSourcePixels.keys()]) {
      if (pKey.startsWith(`${tabId}:`)) {
        this.transientSourcePixels.delete(pKey);
      }
    }
  }

  async onPermissionRemoved(origins: readonly string[]): Promise<void> {
    await this.registry.onBrowserPermissionsRemoved(origins);
    for (const [jobId, flight] of this.inFlightJobs.entries()) {
      const sess = this.sessions.get(sessionKey(flight.tabId, flight.frameId));
      if (!sess) continue;
      flight.controller.abort(new Error("Host permission revoked."));
      this.inFlightJobs.delete(jobId);
      const existing = this.persistedJobs.find((j) => j.jobId === jobId);
      if (existing) {
        await this.upsertJobMetadata({
          ...existing,
          status: "failed",
          interrupted: false,
          updatedAt: this.now(),
          errorMessage: "Permission revoked.",
        });
      }
    }
  }

  async retryInterruptedJob(
    jobId: string,
  ): Promise<{ ok: boolean; job?: SanitizedJobMetadata; message?: string }> {
    const idx = this.persistedJobs.findIndex((j) => j.jobId === jobId);
    if (idx < 0) {
      return { ok: false, message: "Job record not found." };
    }
    const existing = this.persistedJobs[idx];
    if (!existing) {
      return { ok: false, message: "Job record not found." };
    }
    const updated: SanitizedJobMetadata = {
      ...existing,
      status: "queued",
      interrupted: false,
      updatedAt: this.now(),
      errorMessage: undefined,
    };
    await this.upsertJobMetadata(updated);
    return { ok: true, job: sanitizeJobMetadata(updated) };
  }

  private buildProviderContext(
    signal?: AbortSignal,
    preferredProviderIds?: readonly string[],
  ): {
    context: ProviderClientContext;
    providers: Record<string, ProviderConfig>;
    routingFetch: FetchLike;
  } {
    const providers = this.registry.getAllProviders();
    const consents = this.registry.getProviderConsentsMap();
    const network = this.registry.getNetworkMode();
    const translationSettings = this.registry.getTranslationSettings();

    const originToProvider = new Map<string, ProviderConfig>();
    const assignOrigin = (cfg: ProviderConfig | undefined): void => {
      if (!cfg) return;
      try {
        const origin = resolveProviderUrls(cfg.baseUrl, cfg.endpointOverrides).origin;
        originToProvider.set(origin, cfg);
      } catch {
        // Skip invalid URL
      }
    };

    // Populate in increasing priority so active/consented/explicitly targeted providers win origin ties
    for (const cfg of Object.values(providers)) {
      assignOrigin(cfg);
    }
    for (const cfg of Object.values(providers)) {
      const grant = consents.get(cfg.id);
      if (grant && !grant.revoked) {
        assignOrigin(cfg);
      }
    }
    if (translationSettings.fallbackProviderId) {
      assignOrigin(providers[translationSettings.fallbackProviderId]);
    }
    assignOrigin(providers[translationSettings.primaryProviderId]);
    for (const preferredId of preferredProviderIds ?? []) {
      assignOrigin(providers[preferredId]);
    }

    const routingFetch: FetchLike = async (input, init) => {
      const rawUrl =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const parsed = validateRegisteredImageUrl(rawUrl);

      // Determine whether this is worker OCR vs AI provider
      const workerOrigin = this.registry.getWorkerOrigin();
      if (
        parsed.origin === workerOrigin &&
        (parsed.pathname.includes("/api/v1/ocr") || parsed.pathname.endsWith("/health"))
      ) {
        const guardedWorker = this.registry.createGuardedFetch("worker", workerOrigin, {
          route: this.registry.getWorkerConfig().route,
          baseFetch: this.baseFetch,
        });
        return await guardedWorker(input, init);
      }

      const matchedProvider = originToProvider.get(parsed.origin);
      if (!matchedProvider) {
        throw new Error(`No registered provider matches origin ${parsed.origin}.`);
      }

      const guardedProvider = this.registry.createGuardedFetch("provider", parsed.origin, {
        providerId: matchedProvider.id,
        route: matchedProvider.route,
        baseFetch: this.baseFetch,
      });
      return await guardedProvider(input, init);
    };

    const context: ProviderClientContext = {
      network,
      consents,
      resolveCredential: (req) =>
        this.registry.resolveProviderCredential(req.providerId, req.origin),
      fetchImpl: routingFetch,
      now: this.now,
      cooldownTracker: this.cooldownTracker,
      prompt: translationSettings.prompt,
      promptVersion: translationSettings.promptVersion,
      signal,
    };

    return { context, providers, routingFetch };
  }

  private async fetchRegisteredImage(
    descriptor: RegisteredImageDescriptor,
    sessionOrigin: string,
    signal?: AbortSignal,
  ): Promise<LocalPixelPayload> {
    const parsedUrl = validateRegisteredImageUrl(descriptor.url);
    const isSameOrigin = descriptor.sameOrigin && parsedUrl.origin === sessionOrigin;
    if (!isSameOrigin) {
      const access = await this.registry.hasCdnAccess(parsedUrl.origin);
      if (!access.allowed) {
        throw new Error(access.reason ?? `CDN host permission denied for ${parsedUrl.origin}.`);
      }
    }

    const guardedFetch = this.registry.createGuardedFetch(
      isSameOrigin ? "same_origin" : "cdn",
      parsedUrl.origin,
      {
        maxResponseBytes: MAX_CAPTURE_BYTES,
        baseFetch: this.baseFetch,
      },
    );
    const res = await guardedFetch(parsedUrl.toString(), {
      method: "GET",
      headers: {
        Accept: "image/webp,image/png,image/jpeg,*/*;q=0.5",
      },
      ...(signal ? { signal } : {}),
    });
    if (!res.ok) {
      if (res.status === 403) {
        throw new Error(
          `Image server (${parsedUrl.origin}) blocked direct download (HTTP 403). Try the Manglify Web Reader or use Crop → Preview Visible Crop.`,
        );
      }
      throw new Error(`Registered image fetch failed with HTTP ${res.status}.`);
    }
    const contentType = res.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() ?? "";
    const bytes = new Uint8Array(await res.arrayBuffer());
    const sniffed = sniffImageMime(bytes);
    if (sniffed) {
      return {
        bytes,
        mimeType: sniffed,
        width: Math.max(1, descriptor.naturalWidth || descriptor.width),
        height: Math.max(1, descriptor.naturalHeight || descriptor.height),
      };
    }

    if (isLikelyHtmlOrTextBytes(bytes)) {
      throw new Error(
        "Image server returned an HTML/text page instead of a comic image. Try reloading the page or using Select Region.",
      );
    }

    const needsTranscode =
      isTranscodableImageBytes(bytes) ||
      contentType === "image/avif" ||
      contentType === "image/gif" ||
      contentType === "image/bmp";
    if (needsTranscode) {
      if (typeof createImageBitmap !== "function" || typeof OffscreenCanvas === "undefined") {
        throw new Error(
          `Image format (${contentType || "AVIF/GIF/BMP"}) could not be converted to PNG in this environment.`,
        );
      }
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      const bitmap = await createImageBitmap(
        new Blob([copy], { type: contentType || "image/avif" }),
      );
      try {
        const plan = computeBoundedCaptureDimensions(
          bitmap.width,
          bitmap.height,
          undefined,
          MAX_CAPTURE_PIXELS,
        );
        const canvas = new OffscreenCanvas(plan.targetWidth, plan.targetHeight);
        const ctx = canvas.getContext("2d");
        if (!ctx) {
          throw new Error("Unable to acquire 2D canvas context to convert image.");
        }
        ctx.drawImage(bitmap, 0, 0, plan.targetWidth, plan.targetHeight);
        const pngBlob = await canvas.convertToBlob({ type: "image/png" });
        const pngBytes = new Uint8Array(await pngBlob.arrayBuffer());
        return {
          bytes: pngBytes,
          mimeType: "image/png",
          width: Math.max(1, descriptor.naturalWidth || bitmap.width),
          height: Math.max(1, descriptor.naturalHeight || bitmap.height),
        };
      } finally {
        bitmap.close();
      }
    }

    const mimeType: "image/png" | "image/jpeg" | "image/webp" =
      contentType === "image/jpeg" || contentType === "image/jpg"
        ? "image/jpeg"
        : contentType === "image/webp"
          ? "image/webp"
          : contentType === "image/png"
            ? "image/png"
            : inferImageMimeFromUrl(descriptor.url);

    return {
      bytes,
      mimeType,
      width: Math.max(1, descriptor.naturalWidth || descriptor.width),
      height: Math.max(1, descriptor.naturalHeight || descriptor.height),
    };
  }

  async startTranslationJob(params: {
    tabId: number;
    frameId: number;
    generation: number;
    scope: TranslationScope;
    imageId: string;
    localPixels?: LocalPixelPayload | undefined;
    cropBoundsInSource?: Box | undefined;
    sourceLang?: SourceLanguage | undefined;
    readingDirection?: ReadingDirection | undefined;
    cleaning?: Cleaning | undefined;
    edits?: RegionEditState[] | undefined;
    onlyRegionIds?: string[] | undefined;
    previousResult?: PageJobResult | undefined;
    bypassTranslationCache?: boolean | undefined;
    priority?: "visible" | "background" | undefined;
  }): Promise<PageJobResult | { status: "blocked" | "rejected"; code: string; message: string }> {
    const sessKey = sessionKey(params.tabId, params.frameId);
    const session = this.sessions.get(sessKey);
    if (!session || session.generation !== params.generation) {
      return {
        status: "rejected",
        code: "stale_session",
        message: "Active tab session does not match requested generation.",
      };
    }

    const editMapKey = sourceStateKey(
      params.tabId,
      params.frameId,
      params.generation,
      params.imageId,
    );
    let pixels = params.localPixels ?? this.transientSourcePixels.get(editMapKey);
    let pendingDescriptor: RegisteredImageDescriptor | undefined;
    if (!pixels) {
      const regBucket = this.registeredImages.get(sessKey);
      const descriptor = regBucket?.get(params.imageId);
      if (!descriptor) {
        return {
          status: "rejected",
          code: "unregistered_image_id",
          message: `Image "${params.imageId}" is not registered for the active tab/generation.`,
        };
      }

      if (!descriptor.sameOrigin || descriptor.origin !== session.origin) {
        const cdnAccess = await this.registry.hasCdnAccess(descriptor.origin);
        if (!cdnAccess.allowed) {
          session.blockedCdnOrigin = descriptor.origin;
          return {
            status: "blocked",
            code: "cdn_permission_denied",
            message:
              cdnAccess.reason ??
              `CDN permission denied for ${descriptor.origin}. Original artwork preserved.`,
          };
        }
      }
      session.blockedCdnOrigin = undefined;
      pendingDescriptor = descriptor;
    }

    // Re-verify worker access (and paired authentication if route === "paired") before launching job
    const network = this.registry.getNetworkMode();
    let workerAuthToken: string | null = null;
    try {
      const verifiedWorker = await this.registry.verifyWorkerAccess(network);
      workerAuthToken = verifiedWorker.authToken;
    } catch (err) {
      return {
        status: "blocked",
        code:
          err instanceof Error && "code" in err
            ? String((err as { code: unknown }).code)
            : "worker_blocked",
        message: err instanceof Error ? err.message : "OCR worker access denied.",
      };
    }

    const jobId = `job-${this.jobCounter++}`;
    const controller = new AbortController();
    this.inFlightJobs.set(jobId, {
      jobId,
      tabId: params.tabId,
      frameId: params.frameId,
      generation: params.generation,
      controller,
    });

    if (!pixels && pendingDescriptor) {
      try {
        pixels = await this.fetchRegisteredImage(
          pendingDescriptor,
          session.origin,
          controller.signal,
        );
      } catch (err) {
        this.inFlightJobs.delete(jobId);
        return {
          status: "blocked",
          code: "cdn_fetch_blocked",
          message: err instanceof Error ? err.message : "Unable to fetch registered image.",
        };
      }
    }

    if (!pixels) {
      this.inFlightJobs.delete(jobId);
      return {
        status: "rejected",
        code: "missing_pixels",
        message: "Source pixels unavailable.",
      };
    }
    // The content script crops readable images before sending them. CDN and
    // cached background pixels are still full-sized. Never cache a crop as a page.
    if (!params.cropBoundsInSource) {
      this.transientSourcePixels.set(editMapKey, pixels);
    } else if (!params.localPixels) {
      try {
        // A unit viewport maps normalized bounds to the decoded bitmap, even
        // when the page advertised placeholder dimensions.
        const crop = await cropCapturedImageBytes(pixels.bytes, params.cropBoundsInSource, {
          width: 1,
          height: 1,
        });
        pixels = { ...pixels, bytes: crop.bytes, mimeType: crop.mimeType };
      } catch {
        this.inFlightJobs.delete(jobId);
        return {
          status: "blocked",
          code: "crop_failed",
          message: "Could not crop this panel. Try selecting it again after it loads.",
        };
      }
    }

    const createdAt = this.now();
    await this.upsertJobMetadata({
      jobId,
      tabId: params.tabId,
      frameId: params.frameId,
      generation: params.generation,
      origin: session.origin,
      scope: params.scope,
      status: "queued",
      totalRegions: 0,
      completedRegions: 0,
      failedRegions: 0,
      interrupted: false,
      createdAt,
      updatedAt: createdAt,
    });

    const workerCfg = this.registry.getWorkerConfig();
    const translationEngine = this.registry.getTranslationEngine();
    const isChromeBuiltin = translationEngine === "chrome-builtin";
    const baseTranslationSettings = this.registry.getTranslationSettings();
    const effectiveOptions = {
      sourceLang: params.sourceLang ?? workerCfg.options.sourceLang,
      readingDirection: params.readingDirection ?? workerCfg.options.readingDirection,
      cleaning: params.cleaning ?? workerCfg.options.cleaning,
    };

    const { context, providers, routingFetch } = this.buildProviderContext(controller.signal);

    const CHROME_BUILTIN_PROVIDER_ID = "chrome-builtin";
    const CHROME_BUILTIN_MODEL = "chrome-translator-v1";
    const chromeBuiltinProvider: ProviderConfig = {
      id: CHROME_BUILTIN_PROVIDER_ID,
      revision: 1,
      baseUrl: "http://127.0.0.1/chrome-builtin",
      model: CHROME_BUILTIN_MODEL,
      route: "loopback",
      mode: "text",
      jsonMode: "off",
      timeoutMs: 60_000,
      maxConcurrency: 1,
    };

    const effectiveTranslationSettings = isChromeBuiltin
      ? {
          ...baseTranslationSettings,
          primaryProviderId: CHROME_BUILTIN_PROVIDER_ID,
          fallbackProviderId: undefined,
        }
      : baseTranslationSettings;

    const effectiveProviders: Record<string, ProviderConfig> = isChromeBuiltin
      ? { [CHROME_BUILTIN_PROVIDER_ID]: chromeBuiltinProvider }
      : providers;

    const effectiveProviderContext: ProviderClientContext = isChromeBuiltin
      ? {
          ...context,
          consents: new Map([
            [
              CHROME_BUILTIN_PROVIDER_ID,
              {
                providerId: CHROME_BUILTIN_PROVIDER_ID,
                origin: "http://127.0.0.1",
                route: "loopback",
                allowVision: false,
                revoked: false,
                grantedAt: this.now(),
              },
            ],
          ]),
          resolveCredential: () => null,
        }
      : context;

    // Check paired provider requirements before calling pipeline if primary is paired (AI provider path only)
    const primaryProvider = effectiveProviders[effectiveTranslationSettings.primaryProviderId];
    if (!isChromeBuiltin && primaryProvider?.route === "paired") {
      try {
        this.registry.verifyPairedProviderAccess(primaryProvider);
      } catch (err) {
        this.inFlightJobs.delete(jobId);
        const msg = err instanceof Error ? err.message : "Paired provider authentication required.";
        await this.upsertJobMetadata({
          jobId,
          tabId: params.tabId,
          frameId: params.frameId,
          generation: params.generation,
          origin: session.origin,
          scope: params.scope,
          status: "failed",
          totalRegions: 0,
          completedRegions: 0,
          failedRegions: 0,
          interrupted: false,
          createdAt,
          updatedAt: this.now(),
          errorMessage: msg,
        });
        return { status: "blocked", code: "pairing_auth_required", message: msg };
      }
    }

    const savedEdits =
      (!params.cropBoundsInSource && this.activeEdits.get(editMapKey)) ||
      new Map<string, RegionEditState>();
    for (const edit of params.edits ?? []) {
      savedEdits.set(edit.regionId, edit);
    }
    if (!params.cropBoundsInSource) this.activeEdits.set(editMapKey, savedEdits);

    const tabKeyStr = `${session.origin}:${params.tabId}:${params.frameId}`;
    const regImages = this.registeredImages.get(sessKey);
    const orderedIds = regImages ? [...regImages.keys()] : [params.imageId];
    const pageIndex = Math.max(0, orderedIds.indexOf(params.imageId));
    this.contextManager.setActiveScope({
      chapterId: session.origin,
      tabId: tabKeyStr,
    });
    const ctxWindow = this.contextManager.buildContextWindow({
      chapterId: session.origin,
      tabId: tabKeyStr,
      targetPageIndex: pageIndex,
      modelMaxInputTokens: primaryProvider?.maxInputTokens,
    });
    const defaultGlossary = this.registry.getGlossaries()[0];

    const sourceInput: PageSourceInput = {
      sourceId: params.imageId,
      generation: params.generation,
      width: pixels.width,
      height: pixels.height,
      imageBytes: pixels.bytes,
      mimeType: pixels.mimeType,
      edits: savedEdits,
      context: ctxWindow.entries,
      ...(defaultGlossary ? { glossary: defaultGlossary } : {}),
      ...(params.cropBoundsInSource
        ? {
            selectedCrop: {
              boundsInSource: params.cropBoundsInSource,
              bytes: pixels.bytes,
              mimeType: pixels.mimeType,
            },
          }
        : {}),
      getCurrentState: () => {
        const liveSession = this.sessions.get(sessKey);
        const liveEdits = params.cropBoundsInSource ? undefined : this.activeEdits.get(editMapKey);
        const editRevisions = new Map<string, number>();
        const manualTranslations = new Map<string, string>();
        if (liveEdits) {
          for (const [regId, edit] of liveEdits.entries()) {
            editRevisions.set(regId, edit.revision);
            if (edit.correctedTranslation !== undefined) {
              manualTranslations.set(regId, edit.correctedTranslation);
            }
          }
        }
        return {
          sourceId: params.imageId,
          generation: liveSession?.generation ?? -1,
          editRevisions,
          manualTranslations,
        };
      },
    };

    const batchSessionKey = `${params.tabId}:${params.frameId}:${params.generation}`;
    let activeForSession = 0;
    for (const flight of this.inFlightJobs.values()) {
      if (
        flight.tabId === params.tabId &&
        flight.frameId === params.frameId &&
        flight.generation === params.generation
      ) {
        activeForSession += 1;
      }
    }
    const ocrPriority: "visible" | "background" =
      params.priority ?? (params.scope === "chapter" ? "background" : "visible");
    const gatedFetch: FetchLike = async (input, init) => {
      const urlStr = typeof input === "string" ? input : input.toString();
      if (urlStr.includes("/api/v1/ocr")) {
        const release = await this.acquireOcrSlot(ocrPriority, init?.signal ?? controller.signal);
        try {
          return await routingFetch(input, init);
        } finally {
          release();
        }
      }
      return await routingFetch(input, init);
    };

    const batchCoalesceMs =
      params.priority === "visible"
        ? 0
        : params.scope === "chapter" && ((regImages?.size ?? 0) >= 2 || activeForSession > 1)
          ? 250
          : activeForSession > 1
            ? 120
            : 0;

    const pipelineSettings: PagePipelineSettings = {
      profileId: EXTENSION_PROFILE_ID,
      ocrWorker: {
        baseUrl: workerCfg.baseUrl,
        route: workerCfg.route,
        pipelineVersion: workerCfg.pipelineVersion,
        options: effectiveOptions,
        consentGranted: workerCfg.consentGranted,
        authToken: workerAuthToken,
        timeoutMs: workerCfg.timeoutMs,
      },
      translation: effectiveTranslationSettings,
      providers: effectiveProviders,
      providerContext: effectiveProviderContext,
      cache: this.cacheStore,
      fetchImpl: gatedFetch,
      translateRequestDispatcher: isChromeBuiltin
        ? async (req, _tr, _provs, _ctx, sig): Promise<RouterTranslationResult> => {
            if (sig?.aborted) {
              throw new ProviderPolicyError("aborted", "Translation request aborted.");
            }
            if (!this.browserApi.tabs.sendMessage) {
              throw new ChromeDocumentTranslationError(
                "chrome_translator_unsupported",
                "Active tab messaging is unavailable for Chrome's on-device Translator.",
              );
            }
            const docReq: ChromeTranslateDocumentRequest = {
              type: "bg:chromeTranslateLines",
              generation: params.generation,
              sourceLang: req.sourceLang,
              lines: req.lines,
            };
            const rawReply = (await this.browserApi.tabs.sendMessage(params.tabId, docReq, {
              frameId: params.frameId,
            })) as ChromeTranslateDocumentResponse | undefined;
            if (!rawReply || typeof rawReply !== "object") {
              throw new ChromeDocumentTranslationError(
                "chrome_translator_unsupported",
                "Could not reach the active tab for Chrome on-device translation. Refresh the tab and try again.",
              );
            }
            if (!rawReply.ok) {
              throw new ChromeDocumentTranslationError(rawReply.code, rawReply.message);
            }
            const byId = new Map(rawReply.lines.map((l) => [l.id, l.text]));
            const provenanceById: RouterTranslationResult["provenanceById"] = {};
            const linesOut: Array<{ id: string; text: string }> = [];
            const failuresOut: Array<{ id: string; code: "missing" }> = [];
            for (const reqLine of req.lines) {
              const text = byId.get(reqLine.id);
              if (text !== undefined && text.trim().length > 0) {
                linesOut.push({ id: reqLine.id, text });
                provenanceById[reqLine.id] = {
                  id: reqLine.id,
                  providerId: CHROME_BUILTIN_PROVIDER_ID,
                  model: CHROME_BUILTIN_MODEL,
                  status: "translated",
                  text,
                };
              } else {
                failuresOut.push({ id: reqLine.id, code: "missing" });
                provenanceById[reqLine.id] = {
                  id: reqLine.id,
                  providerId: CHROME_BUILTIN_PROVIDER_ID,
                  model: CHROME_BUILTIN_MODEL,
                  status: "failed",
                  failureCode: "missing",
                };
              }
            }
            return {
              responses: [
                {
                  providerId: CHROME_BUILTIN_PROVIDER_ID,
                  model: CHROME_BUILTIN_MODEL,
                  lines: linesOut,
                  failures: failuresOut,
                },
              ],
              provenanceById,
              diagnosticsByProvider: [
                {
                  totalAttempts: 1,
                  batchCount: 1,
                  unknownIds: [],
                  duplicateIds: [],
                  emptyLineIds: [],
                  truncatedResponses: 0,
                  strippedOptionalParameters: [],
                  requiresGeometryReview: false,
                  usage: { costEstimate: "unavailable" },
                },
              ],
              switchedToFallback: false,
            };
          }
        : (req, tr, provs, ctx, sig) =>
            this.translationBatcher.dispatch(
              req,
              tr,
              provs,
              ctx,
              { sessionKey: batchSessionKey, coalesceMs: batchCoalesceMs },
              sig,
            ),
      ...(params.onlyRegionIds ? { onlyRegionIds: params.onlyRegionIds } : {}),
      ...(params.previousResult ? { previousRegions: params.previousResult.regions } : {}),
      bypassOcrCache: Boolean(params.cropBoundsInSource),
      ...(params.bypassTranslationCache !== undefined
        ? { bypassTranslationCache: params.bypassTranslationCache }
        : {}),
      onProgress: (progress: PageJobProgress) => {
        void this.upsertJobMetadata({
          jobId,
          tabId: params.tabId,
          frameId: params.frameId,
          generation: params.generation,
          origin: session.origin,
          scope: params.scope,
          status: progress.stage,
          totalRegions: progress.totalRegions,
          completedRegions: progress.completedRegions,
          failedRegions: progress.failedRegions,
          interrupted: false,
          createdAt,
          updatedAt: this.now(),
          ...(progress.message ? { errorMessage: progress.message } : {}),
        });
      },
    };

    try {
      const onlyRegionId = params.onlyRegionIds?.length === 1 ? params.onlyRegionIds[0] : undefined;
      const result =
        onlyRegionId !== undefined && params.previousResult
          ? await retryRegion(
              sourceInput,
              pipelineSettings,
              onlyRegionId,
              params.previousResult,
              controller.signal,
              { bypassTranslationCache: params.bypassTranslationCache ?? true },
            )
          : await translateSource(sourceInput, pipelineSettings, controller.signal);

      // Ignore late results if session moved on
      const currentSession = this.sessions.get(sessKey);
      if (!currentSession || currentSession.generation !== params.generation) {
        return {
          ...result,
          status: "stale",
          stale: true,
        };
      }

      this.recentResults.set(editMapKey, result);
      if (result.status === "completed") {
        this.contextManager.acceptPage({
          chapterId: session.origin,
          tabId: tabKeyStr,
          pageIndex,
          translationKey: result.translationKey,
          contextPageIndicesUsed: ctxWindow.includedPageIndices,
          lines: result.regions
            .filter((r) => r.status === "translated" && r.translatedText)
            .map((r) => ({
              id: r.id,
              sourceText: r.effectiveSourceText,
              translatedText: r.translatedText ?? "",
              manualOverride: r.manualEditRevision !== undefined,
            })),
        });
        await this.registry.recordReadingHistory({
          seriesId: session.origin,
          chapterLabel: `chapter-${params.frameId}`,
          pageIndex,
        });
      }
      if (result.metrics) {
        await this.registry.recordChapterMetricSample({
          chapterId: session.origin,
          decodeMs: 0,
          ocrMs: result.metrics.ocrMs,
          translateMs: result.metrics.translateMs,
          renderMs: 0,
          inputTokens: result.metrics.tokens.input,
          outputTokens: result.metrics.tokens.output,
          retries: result.metrics.retries,
          providerAcceptedCalls:
            result.translationFromCache || result.status !== "completed" ? 0 : 1,
          cancelledOrSkippedJobs:
            result.status === "cancelled" || result.status === "stale" ? 1 : 0,
          ocrCacheHit: result.ocrFromCache,
          translationCacheHit: result.translationFromCache,
        });
      }
      await this.upsertJobMetadata({
        jobId,
        tabId: params.tabId,
        frameId: params.frameId,
        generation: params.generation,
        origin: session.origin,
        scope: params.scope,
        status: result.status === "stale" ? "cancelled" : result.status,
        totalRegions: result.progress.totalRegions,
        completedRegions: result.progress.completedRegions,
        failedRegions: result.progress.failedRegions,
        interrupted: false,
        createdAt,
        updatedAt: this.now(),
        ...(result.error?.message ? { errorMessage: result.error.message } : {}),
      });

      return result;
    } finally {
      this.inFlightJobs.delete(jobId);
    }
  }

  async clearData(
    target: "cache" | "history" | "edits" | "metrics" | "credentials" | "all",
  ): Promise<void> {
    if (target === "cache" || target === "all") {
      await this.cacheStore.clear("ocr");
      await this.cacheStore.clear("translation");
    }
    if (target === "history" || target === "all") {
      this.persistedJobs = [];
      this.recentResults.clear();
      this.contextManager.resetAll();
      await this.browserApi.storage.remove(STORAGE_JOBS_KEY);
      await this.registry.clearReadingHistory();
    }
    if (target === "edits" || target === "all") {
      this.activeEdits.clear();
      await this.cacheStore.clear("edits");
    }
    if (target === "metrics" || target === "all") {
      await this.registry.clearChapterMetrics();
    }
    if (target === "credentials" || target === "all") {
      await this.registry.clearCredentials();
    }
    if (target === "all") {
      await this.registry.clearAllConsentsAndPrefs();
    }
  }

  private buildTabStateResponse(sess: ActiveTabSession): ExtensionResponse {
    const snapshot = this.registry.getSanitizedSnapshot();
    const primary = snapshot.providers[snapshot.primaryProviderId];
    const providerConsent = snapshot.consents.providers[snapshot.primaryProviderId];
    const sitePref = this.registry.getSitePreference(sess.origin);
    const tabJobs = this.persistedJobs.filter(
      (j) => j.tabId === sess.tabId && j.origin === sess.origin,
    );
    const interrupted = tabJobs.filter((j) => j.interrupted);
    return {
      ok: true,
      kind: "tabState",
      session: sess,
      sitePreference: sitePref,
      settingsSummary: {
        network: snapshot.network,
        translationEngine: snapshot.translationEngine,
        workerOrigin: snapshot.worker.origin,
        workerConsent: snapshot.worker.consentGranted,
        providerOrigin: primary?.origin ?? "",
        providerModel: primary?.model ?? "",
        providerConsent: Boolean(providerConsent && !providerConsent.revoked),
      },
      jobs: tabJobs,
      interruptedJobs: interrupted,
    };
  }

  async handleRuntimeMessage(
    message: ExtensionRuntimeMessage,
    sender: SenderInfo,
  ): Promise<ExtensionResponse> {
    if (message.type.startsWith("ui:")) {
      if (
        !isTrustedExtensionPageSender(
          sender,
          this.browserApi.runtimeId,
          this.browserApi.extensionOrigin,
        )
      ) {
        return {
          ok: false,
          code: "forbidden_sender",
          message: "Privileged extension controls require a trusted popup or options page.",
        };
      }
      return await this.handleUiMessage(
        message as Extract<ExtensionRuntimeMessage, { type: `ui:${string}` }>,
      );
    }

    const tabId = sender.tab?.id;
    const frameId = sender.frameId ?? 0;
    const existingSession =
      tabId !== undefined ? this.sessions.get(sessionKey(tabId, frameId)) : undefined;

    if (message.type === "content:bootstrap") {
      if (sender.id !== this.browserApi.runtimeId || tabId === undefined || !sender.url) {
        return { ok: false, code: "untrusted_sender", message: "Sender cannot bootstrap session." };
      }
      let parsedOrigin = "";
      try {
        const u = new URL(sender.url);
        if (u.protocol !== "http:" && u.protocol !== "https:") {
          return { ok: false, code: "disallowed_sender_scheme", message: "Disallowed URL scheme." };
        }
        parsedOrigin = u.origin;
      } catch {
        return { ok: false, code: "invalid_sender_url", message: "Invalid sender URL." };
      }
      if (
        !existingSession ||
        existingSession.origin !== parsedOrigin ||
        existingSession.origin !== message.origin
      ) {
        return {
          ok: false,
          code: "tab_not_activated",
          message: "Tab session is not active for this origin.",
        };
      }
      const response = this.buildTabStateResponse(existingSession);
      const docUrl = normalizeDocumentUrl(sender.tab?.url ?? sender.url);
      if (docUrl) {
        this.lastDocumentUrlByTab.set(tabId, docUrl);
      }
      // Consume one-shot pending activation intent once bootstrapped by fresh content script
      delete existingSession.pendingIntent;
      return response;
    }

    const senderCheck = validateContentSender(
      sender,
      existingSession,
      message as {
        tabId?: number | undefined;
        frameId?: number | undefined;
        generation?: number | undefined;
        origin?: string | undefined;
      },
      this.browserApi.runtimeId,
    );
    if (!senderCheck.ok || !existingSession) {
      return {
        ok: false,
        code: senderCheck.ok ? "tab_not_activated" : senderCheck.code,
        message: senderCheck.ok ? "Session not found." : senderCheck.message,
      };
    }

    const msg = message as Extract<ExtensionRuntimeMessage, { type: `content:${string}` }>;
    const sess = existingSession;

    switch (msg.type) {
      case "content:ready":
        return { ok: true, kind: "ack" };

      case "content:registerImages": {
        this.registerImages(senderCheck.tabId, senderCheck.frameId, sess.generation, msg.images);
        return { ok: true, kind: "ack" };
      }

      case "content:getTabState": {
        return this.buildTabStateResponse(sess);
      }

      case "content:saveSitePref": {
        await this.registry.setSitePreference(sess.origin, msg.patch);
        return { ok: true, kind: "ack" };
      }

      case "content:openOptions": {
        if (this.browserApi.openOptionsPage) {
          const query = msg.cdnOrigin
            ? `cdnOrigin=${encodeURIComponent(normalizeOrigin(msg.cdnOrigin))}`
            : undefined;
          await this.browserApi.openOptionsPage(query);
        }
        return { ok: true, kind: "ack" };
      }

      case "content:bumpGeneration": {
        await this.activateTab(senderCheck.tabId, {
          frameId: senderCheck.frameId,
          origin: msg.origin ?? sess.origin,
          activatedBy: sess.activatedBy,
          injectScript: false,
        });
        return { ok: true, kind: "ack" };
      }

      case "content:cancelJob": {
        await this.cancelTabJobs(senderCheck.tabId, senderCheck.frameId, "Cancelled by reader.");
        return { ok: true, kind: "ack" };
      }

      case "content:applyEdit": {
        const key = sourceStateKey(
          senderCheck.tabId,
          senderCheck.frameId,
          sess.generation,
          msg.sourceId,
        );
        const map = this.activeEdits.get(key) ?? new Map<string, RegionEditState>();
        map.set(msg.regionId, msg.edit);
        this.activeEdits.set(key, map);

        await this.cacheStore.putEdit(EXTENSION_PROFILE_ID, `${msg.sourceId}::${msg.regionId}`, {
          projectId: sess.origin,
          sourceDigest: msg.sourceDigest || (await sha256Hex(msg.sourceId)),
          regionId: msg.regionId,
          revision: msg.edit.revision,
          ...(msg.edit.correctedSourceText !== undefined
            ? { correctedSourceText: msg.edit.correctedSourceText }
            : {}),
          ...(msg.edit.correctedTranslation !== undefined
            ? { correctedTranslation: msg.edit.correctedTranslation }
            : {}),
          ...(msg.edit.textBox !== undefined ? { textBox: msg.edit.textBox } : {}),
          ...(msg.edit.innerBox !== undefined ? { innerBox: msg.edit.innerBox } : {}),
          ...(msg.edit.typography !== undefined ? { typography: msg.edit.typography } : {}),
        });
        return { ok: true, kind: "ack" };
      }

      case "content:startTranslation": {
        const localPixels: LocalPixelPayload | undefined = msg.localPixels
          ? {
              bytes: base64ToBytes(msg.localPixels.base64),
              mimeType: msg.localPixels.mimeType,
              width: msg.localPixels.width,
              height: msg.localPixels.height,
            }
          : undefined;
        const result = await this.startTranslationJob({
          tabId: senderCheck.tabId,
          frameId: senderCheck.frameId,
          generation: sess.generation,
          scope: msg.scope,
          imageId: msg.imageId,
          localPixels,
          cropBoundsInSource: msg.cropBoundsInSource,
          sourceLang: msg.sourceLang,
          readingDirection: msg.readingDirection,
          cleaning: msg.cleaning,
          edits: msg.edits,
          priority: msg.priority,
        });
        if ("status" in result && (result.status === "blocked" || result.status === "rejected")) {
          return { ok: false, code: result.code, message: result.message };
        }
        return { ok: true, kind: "jobResult", result: result as PageJobResult };
      }

      case "content:retryRegion": {
        const key = sourceStateKey(
          senderCheck.tabId,
          senderCheck.frameId,
          sess.generation,
          msg.sourceId,
        );
        const prev = this.recentResults.get(key);
        if (!prev) {
          return {
            ok: false,
            code: "missing_previous_result",
            message: "No translated page state found for single-region retry.",
          };
        }
        const editsMap = this.activeEdits.get(key) ?? new Map<string, RegionEditState>();
        const existingEdit = editsMap.get(msg.regionId);
        if (msg.correctedSourceText !== undefined || msg.correctedTranslation !== undefined) {
          const nextRev = (existingEdit?.revision ?? 0) + 1;
          editsMap.set(msg.regionId, {
            regionId: msg.regionId,
            revision: nextRev,
            ...(msg.correctedSourceText !== undefined
              ? { correctedSourceText: msg.correctedSourceText }
              : existingEdit?.correctedSourceText !== undefined
                ? { correctedSourceText: existingEdit.correctedSourceText }
                : {}),
            ...(msg.correctedTranslation !== undefined
              ? { correctedTranslation: msg.correctedTranslation }
              : {}),
          });
          this.activeEdits.set(key, editsMap);
        }

        const localPixels: LocalPixelPayload | undefined = msg.localPixels
          ? {
              bytes: base64ToBytes(msg.localPixels.base64),
              mimeType: msg.localPixels.mimeType,
              width: msg.localPixels.width,
              height: msg.localPixels.height,
            }
          : undefined;
        const result = await this.startTranslationJob({
          tabId: senderCheck.tabId,
          frameId: senderCheck.frameId,
          generation: sess.generation,
          scope: "page",
          imageId: msg.sourceId,
          localPixels,
          onlyRegionIds: [msg.regionId],
          previousResult: prev,
          bypassTranslationCache: msg.bypassTranslationCache ?? true,
        });
        if ("status" in result && (result.status === "blocked" || result.status === "rejected")) {
          return { ok: false, code: result.code, message: result.message };
        }
        return { ok: true, kind: "jobResult", result: result as PageJobResult };
      }

      case "content:requestVisibleCapturePreview": {
        const tab = await this.browserApi.tabs.get(senderCheck.tabId);
        if (!tab.active || tab.windowId === undefined) {
          return {
            ok: false,
            code: "inactive_tab",
            message: "Visible-area capture is permitted only for the currently active tab.",
          };
        }
        const dataUrl = await this.browserApi.tabs.captureVisibleTab(tab.windowId, {
          format: "png",
        });
        const cropped = await this.cropCaptureFn(
          dataUrl,
          msg.selectionViewportRect,
          msg.viewportSize,
          msg.devicePixelRatio,
        );
        const captureId = `cap-${this.captureCounter++}`;
        this.pendingVisibleCaptures.set(captureId, {
          captureId,
          tabId: senderCheck.tabId,
          frameId: senderCheck.frameId,
          generation: sess.generation,
          origin: sess.origin,
          bytes: cropped.bytes,
          mimeType: cropped.mimeType,
          width: cropped.width,
          height: cropped.height,
          selectionViewportRect: msg.selectionViewportRect,
          createdAt: this.now(),
        });

        return {
          ok: true,
          kind: "visibleCapturePreview",
          captureId,
          previewBase64: bytesToBase64(cropped.bytes),
          mimeType: cropped.mimeType,
          width: cropped.width,
          height: cropped.height,
          selectionViewportRect: msg.selectionViewportRect,
        };
      }

      case "content:confirmVisibleCapture": {
        const pending = this.pendingVisibleCaptures.get(msg.captureId);
        if (!pending) {
          return {
            ok: false,
            code: "missing_capture_preview",
            message: "Visible capture preview expired or was cancelled.",
          };
        }
        if (
          pending.tabId !== senderCheck.tabId ||
          pending.frameId !== senderCheck.frameId ||
          pending.generation !== sess.generation
        ) {
          this.pendingVisibleCaptures.delete(msg.captureId);
          return {
            ok: false,
            code: "stale_capture",
            message: "Visible capture no longer matches the active tab or generation.",
          };
        }
        this.pendingVisibleCaptures.delete(msg.captureId);
        const result = await this.startTranslationJob({
          tabId: senderCheck.tabId,
          frameId: senderCheck.frameId,
          generation: sess.generation,
          scope: "region",
          imageId: `visible:${msg.captureId}`,
          localPixels: {
            bytes: pending.bytes,
            mimeType: pending.mimeType,
            width: pending.width,
            height: pending.height,
          },
          sourceLang: msg.sourceLang,
          readingDirection: msg.readingDirection,
        });
        if ("status" in result && (result.status === "blocked" || result.status === "rejected")) {
          return { ok: false, code: result.code, message: result.message };
        }
        return { ok: true, kind: "jobResult", result: result as PageJobResult };
      }

      default:
        return { ok: false, code: "unsupported_message", message: "Unsupported content message." };
    }
  }

  private async handleUiMessage(
    msg: Extract<ExtensionRuntimeMessage, { type: `ui:${string}` }>,
  ): Promise<ExtensionResponse> {
    switch (msg.type) {
      case "ui:getState": {
        const snapshot = this.registry.getSanitizedSnapshot();
        const cacheStats = await this.cacheStore.stats(EXTENSION_PROFILE_ID);
        let activeTabInfo:
          | {
              tabId: number;
              origin: string;
              session?: ActiveTabSession | undefined;
              browserSitePermission: boolean;
              browserWorkerPermission: boolean;
              browserProviderPermission: boolean;
            }
          | undefined;

        const targetTab =
          msg.tabId !== undefined
            ? await this.browserApi.tabs.get(msg.tabId)
            : (await this.browserApi.tabs.query({ active: true, currentWindow: true }))[0];

        if (targetTab?.id !== undefined && targetTab.url) {
          try {
            const origin = normalizeOrigin(targetTab.url);
            const primary = snapshot.providers[snapshot.primaryProviderId];
            activeTabInfo = {
              tabId: targetTab.id,
              origin,
              session: this.sessions.get(sessionKey(targetTab.id, 0)),
              browserSitePermission: await this.registry.hasBrowserHostPermission(origin),
              browserWorkerPermission: snapshot.worker.origin
                ? await this.registry.hasBrowserHostPermission(snapshot.worker.origin)
                : false,
              browserProviderPermission: primary?.origin
                ? await this.registry.hasBrowserHostPermission(primary.origin)
                : false,
            };
          } catch {
            activeTabInfo = undefined;
          }
        }

        return {
          ok: true,
          kind: "uiState",
          snapshot,
          cacheStats,
          jobs: await this.getPersistedJobs(),
          activeTab: activeTabInfo,
        };
      }

      case "ui:activateTab": {
        const tab = await this.browserApi.tabs.get(msg.tabId);
        if (!tab.url) {
          return {
            ok: false,
            code: "missing_tab_url",
            message: "Active tab has no accessible URL.",
          };
        }
        const origin = normalizeOrigin(tab.url);
        const pendingIntent = {
          scope: msg.scope ?? "page",
          openInspect: Boolean(msg.openInspect),
          autoTranslate: Boolean(msg.autoTranslate),
        };
        const session = await this.activateTab(msg.tabId, {
          origin,
          activatedBy: "action",
          injectScript: true,
          pendingIntent,
        });
        if (this.browserApi.tabs.sendMessage) {
          await this.browserApi.tabs
            .sendMessage(msg.tabId, {
              type: "bg:sessionActivated",
              session,
              scope: pendingIntent.scope,
              openInspect: pendingIntent.openInspect,
              autoTranslate: pendingIntent.autoTranslate,
            })
            .catch(() => undefined);
        }
        return { ok: true, kind: "data", data: session };
      }

      case "ui:requestOriginPermission": {
        if (msg.role === "cdn") {
          const res = await this.registry.grantCdnAccess(
            msg.origin,
            msg.requestBrowserPermission ?? true,
          );
          if (!res.granted) {
            return { ok: false, code: "permission_denied", message: res.reason ?? "Denied." };
          }
          const grantedOrigin = normalizeOrigin(msg.origin);
          for (const sess of this.sessions.values()) {
            if (sess.blockedCdnOrigin === grantedOrigin) {
              sess.blockedCdnOrigin = undefined;
            }
          }
        } else if (msg.role === "worker") {
          const ok = await this.registry.setWorkerConsent(
            true,
            msg.requestBrowserPermission ?? false,
          );
          if (!ok) {
            return { ok: false, code: "permission_denied", message: "Worker permission denied." };
          }
        } else if (msg.role === "provider" && msg.providerId) {
          const grant = await this.registry.setProviderConsent(msg.providerId, {
            allowVision: false,
            revoked: false,
            requestBrowserPermission: msg.requestBrowserPermission ?? false,
          });
          if (grant.revoked) {
            return { ok: false, code: "permission_denied", message: "Provider permission denied." };
          }
        } else if (msg.role === "site") {
          const granted = msg.requestBrowserPermission
            ? await this.registry.requestBrowserHostPermission(msg.origin)
            : true;
          if (!granted) {
            return { ok: false, code: "permission_denied", message: "Site permission denied." };
          }
          await this.registry.setSitePreference(msg.origin, { autoActivateOptIn: true });
        }
        return { ok: true, kind: "ack" };
      }

      case "ui:revokeOriginPermission": {
        const removeBrowser = msg.removeBrowserPermission ?? true;
        if (msg.role === "cdn" || msg.role === "all") {
          await this.registry.revokeCdnAccess(msg.origin, removeBrowser);
        }
        if (msg.role === "worker" || msg.role === "all") {
          await this.registry.revokeWorkerAccess(removeBrowser);
        }
        if ((msg.role === "provider" || msg.role === "all") && msg.providerId) {
          await this.registry.revokeProviderAccess(msg.providerId, removeBrowser);
        }
        if (msg.role === "site" || msg.role === "all") {
          await this.registry.setSitePreference(msg.origin, { autoActivateOptIn: false });
          if (removeBrowser) {
            await this.browserApi.permissions
              .remove({ origins: [originToHostPermissionPattern(msg.origin)] })
              .catch(() => false);
          }
        }
        return { ok: true, kind: "ack" };
      }

      case "ui:updateSettings": {
        if (msg.translationEngine !== undefined) {
          await this.registry.setTranslationEngine(msg.translationEngine);
        }
        if (msg.translation) {
          await this.registry.updateTranslationSettings(msg.translation);
        }
        if (msg.worker) {
          await this.registry.setWorkerConfig(msg.worker, false);
        }
        if (msg.provider) {
          await this.registry.setProviderConfig(msg.provider);
        }
        if (msg.cacheEnabled !== undefined) {
          await this.registry.setCacheEnabled(msg.cacheEnabled);
          this.cacheStore.setEnabled(msg.cacheEnabled);
        }
        if (msg.rememberCredentials !== undefined) {
          await this.registry.setRememberCredentials(
            msg.rememberCredentials.enabled,
            msg.rememberCredentials.riskAcknowledged,
          );
        }
        if (msg.pairing) {
          if (msg.pairing.approve) {
            await this.registry.approvePairingOrigin(msg.pairing.origin, msg.pairing.deviceLabel);
          } else {
            await this.registry.revokePairingOrigin(msg.pairing.origin);
          }
        }
        return { ok: true, kind: "ack" };
      }

      case "ui:setProviderConsent": {
        const grant = await this.registry.setProviderConsent(msg.providerId, {
          allowVision: msg.allowVision,
          revoked: msg.revoked,
          allowFallbackFromProviderId: msg.allowFallbackFromProviderId,
          fallbackTriggers: msg.fallbackTriggers,
        });
        return { ok: true, kind: "data", data: grant };
      }

      case "ui:setProviderCredential": {
        await this.registry.setProviderCredential(msg.providerId, msg.origin, msg.apiKey);
        return { ok: true, kind: "ack" };
      }

      case "ui:setWorkerToken": {
        await this.registry.setWorkerToken(msg.origin, msg.token);
        return { ok: true, kind: "ack" };
      }

      case "ui:fetchModels": {
        const provider = this.registry.getProviderConfig(msg.providerId);
        if (!provider) {
          return {
            ok: false,
            code: "missing_provider",
            message: `Provider "${msg.providerId}" not found.`,
          };
        }
        const { context } = this.buildProviderContext(undefined, [msg.providerId]);
        const res = await fetchModels(provider, context);
        return { ok: true, kind: "data", data: res };
      }

      case "ui:testProviderPreview": {
        const provider = this.registry.getProviderConfig(msg.providerId);
        if (!provider) {
          return {
            ok: false,
            code: "missing_provider",
            message: `Provider "${msg.providerId}" not found.`,
          };
        }
        const { context } = this.buildProviderContext(undefined, [msg.providerId]);
        const res = await testConnection(provider, context, {
          previewOnly: true,
          probeVision: msg.probeVision,
        });
        return { ok: true, kind: "data", data: res };
      }

      case "ui:testProviderSend": {
        const provider = this.registry.getProviderConfig(msg.providerId);
        if (!provider) {
          return {
            ok: false,
            code: "missing_provider",
            message: `Provider "${msg.providerId}" not found.`,
          };
        }
        const { context } = this.buildProviderContext(undefined, [msg.providerId]);
        const res = await testConnection(provider, context, {
          previewOnly: false,
          probeVision: msg.probeVision,
        });
        return { ok: true, kind: "data", data: res };
      }

      case "ui:testWorkerHealth": {
        const worker = this.registry.getWorkerConfig();
        const network = this.registry.getNetworkMode();
        const origin = this.registry.getWorkerOrigin();
        const token = this.registry.getWorkerToken(origin);
        const guarded = this.registry.createGuardedFetch("worker", origin, {
          route: worker.route,
          operation: "health",
          baseFetch: this.baseFetch,
        });
        const health = await checkWorkerHealth({ ...worker, authToken: token }, network, guarded);
        if (health.pipelineVersion) {
          await this.registry.syncWorkerPipelineVersion(health.pipelineVersion);
        }
        return { ok: true, kind: "data", data: health };
      }

      case "ui:retryInterruptedJob": {
        const res = await this.retryInterruptedJob(msg.jobId);
        return res.ok
          ? { ok: true, kind: "data", data: res.job }
          : { ok: false, code: "retry_unavailable", message: res.message ?? "Retry failed." };
      }

      case "ui:cancelTabJob": {
        const count = await this.cancelTabJobs(msg.tabId, msg.frameId);
        return { ok: true, kind: "data", data: { cancelled: count } };
      }

      case "ui:clearData": {
        await this.clearData(msg.target);
        return { ok: true, kind: "ack" };
      }

      case "ui:exportSettings": {
        return { ok: true, kind: "data", data: this.registry.exportSanitizedSettings() };
      }

      case "ui:reviewImportSettings": {
        const review = this.registry.reviewTransferImport(msg.rawJson);
        return { ok: true, kind: "transferReview", review };
      }

      case "ui:confirmImportSettings": {
        const review = this.registry.reviewTransferImport(msg.rawJson);
        await this.registry.applyReviewedTransfer(review, msg.confirmed);
        return { ok: true, kind: "ack" };
      }

      case "ui:importSettings": {
        await this.registry.importSanitizedSettings(msg.rawJson);
        return { ok: true, kind: "ack" };
      }

      case "ui:getGlossaries": {
        return {
          ok: true,
          kind: "glossariesData",
          glossaries: this.registry.getGlossaries(),
          suggestions: this.registry.getPendingSuggestions(),
        };
      }

      case "ui:saveGlossary": {
        const glossaries = await this.registry.saveGlossary(msg.glossary);
        return {
          ok: true,
          kind: "glossariesData",
          glossaries,
          suggestions: this.registry.getPendingSuggestions(),
        };
      }

      case "ui:deleteGlossary": {
        const glossaries = await this.registry.deleteGlossary(msg.seriesId);
        return {
          ok: true,
          kind: "glossariesData",
          glossaries,
          suggestions: this.registry.getPendingSuggestions(),
        };
      }

      case "ui:extractNameSuggestions": {
        const suggestions = this.registry.extractLocalNameSuggestions(msg.seriesId, msg.lines);
        return {
          ok: true,
          kind: "glossariesData",
          glossaries: this.registry.getGlossaries(),
          suggestions,
        };
      }

      case "ui:reviewNameSuggestion": {
        const res = await this.registry.reviewNameSuggestion(
          msg.suggestionId,
          msg.decision,
          msg.editedTarget,
        );
        return {
          ok: true,
          kind: "glossariesData",
          glossaries: res.glossaries,
          suggestions: res.suggestions,
        };
      }

      case "ui:setHistoryEnabled": {
        const enabled = await this.registry.setHistoryEnabled(msg.enabled);
        return {
          ok: true,
          kind: "telemetryData",
          historyEnabled: enabled,
          history: this.registry.getReadingHistory(),
          metrics: this.registry.getChapterMetrics(),
        };
      }

      case "ui:getReadingHistory":
      case "ui:getChapterMetrics": {
        return {
          ok: true,
          kind: "telemetryData",
          historyEnabled: this.registry.getHistoryEnabled(),
          history: this.registry.getReadingHistory(),
          metrics: this.registry.getChapterMetrics(),
        };
      }
    }
  }
}
