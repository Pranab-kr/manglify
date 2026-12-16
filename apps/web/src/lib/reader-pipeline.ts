import {
  type FetchLike,
  type ProviderClientContext,
  type ProviderConfig,
  type TranslationSettings,
  translateWithRouter,
  verifyProviderPolicy,
} from "@manglify/shared/ai";
import {
  buildOcrKey,
  buildTranslationKey,
  createOcrRecord,
  sha256Hex,
} from "@manglify/shared/cache";
import type {
  Box,
  DetectedLanguage,
  OcrPage,
  OcrRecord,
  PageContextWindow,
  ReadingDirection,
  SeriesGlossary,
} from "@manglify/shared/contracts";
import {
  assembleSeamTranslation,
  authorizeAndPlanNeighborSeam,
  ChapterContextManager,
  composeSeamStripPngBytes,
  type OcrWorkerConfig,
  type PageJobProgress,
  type PageJobResult,
  type PagePipelineSettings,
  type PageRegionResult,
  type PageSourceInput,
  type RegionEditState,
  requestWorkerOcr,
  resolveOcrWorkerPolicy,
  retryRegion,
  type SeamStripPlan,
  sortRegionsInReadingOrder,
  translateSource,
} from "@manglify/shared/pipeline";
import { convertEntryBytesForWorker, type LocalPageEntry } from "./archive";
import type { StudioExportRegionInput } from "./export";
import type { WebAddedRegion, WebSourceEditsManifest, WebWorkspaceDatabase } from "./web-db";
import { WEB_PROFILE_ID } from "./web-db";

export interface WebPageState {
  entry: LocalPageEntry;
  generation: number;
  regions: StudioExportRegionInput[];
  editsById: Map<string, RegionEditState>;
  addedRegions: WebAddedRegion[];
  removedRegionIds: Set<string>;
  explicitOrder?: string[] | undefined;
  directionOverride?: ReadingDirection | undefined;
  lastOcrKey?: string | undefined;
  lastTranslationKey?: string | undefined;
  ocrFromCache: boolean;
  translationFromCache: boolean;
  detectedLanguage: DetectedLanguage;
  lastError?: string | undefined;
}

export async function cropEntryNormalizedBytes(
  entry: LocalPageEntry,
  cropBounds: Box,
): Promise<Uint8Array> {
  const copy = new Uint8Array(entry.bytes.byteLength);
  copy.set(entry.bytes);
  const url = URL.createObjectURL(new Blob([copy], { type: entry.mimeType }));
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error(`Unable to decode "${entry.fileName}" for cropping.`));
      el.src = url;
    });

    const sx = Math.max(0, Math.floor(cropBounds.x * entry.width));
    const sy = Math.max(0, Math.floor(cropBounds.y * entry.height));
    const sw = Math.max(1, Math.min(entry.width - sx, Math.round(cropBounds.width * entry.width)));
    const sh = Math.max(
      1,
      Math.min(entry.height - sy, Math.round(cropBounds.height * entry.height)),
    );

    const canvas = document.createElement("canvas");
    canvas.width = sw;
    canvas.height = sh;
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      throw new Error("Unable to acquire 2D canvas context for crop.");
    }
    ctx.drawImage(img, sx, sy, sw, sh, 0, 0, sw, sh);

    const blob = await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(
        (b) => (b ? resolve(b) : reject(new Error("Failed to encode crop PNG."))),
        "image/png",
        1,
      );
    });
    canvas.width = 0;
    canvas.height = 0;
    return new Uint8Array(await blob.arrayBuffer());
  } finally {
    URL.revokeObjectURL(url);
  }
}

export function mergePageRegionsWithEdits(params: {
  sourceId: string;
  generation: number;
  baseRegions: readonly StudioExportRegionInput[];
  editsById: ReadonlyMap<string, RegionEditState>;
  addedRegions: readonly WebAddedRegion[];
  removedRegionIds: ReadonlySet<string>;
  readingDirection: ReadingDirection;
  explicitOrder?: readonly string[] | undefined;
  directionOverride?: ReadingDirection | undefined;
}): StudioExportRegionInput[] {
  const {
    baseRegions,
    editsById,
    addedRegions,
    removedRegionIds,
    readingDirection,
    explicitOrder,
    directionOverride,
  } = params;

  const combined = new Map<string, StudioExportRegionInput>();

  for (const reg of baseRegions) {
    if (removedRegionIds.has(reg.id)) {
      continue;
    }
    const edit = editsById.get(reg.id);
    const nextTextBox = edit?.textBox ?? reg.textBox;
    const nextInnerBox = edit?.innerBox ?? reg.innerBox;
    const nextSourceText = edit?.correctedSourceText ?? reg.sourceText;
    const hasManualEn = edit?.correctedTranslation !== undefined;
    const nextTranslated = hasManualEn ? edit.correctedTranslation : reg.translatedText;

    combined.set(reg.id, {
      ...reg,
      // A patch was generated for the old lettering and must never erase art
      // outside the area the user just chose.
      ...(edit?.textBox && (reg.transientPatch || reg.hadTransientPatch)
        ? { transientPatch: undefined, hadTransientPatch: false, patchExpired: false }
        : {}),
      textBox: nextTextBox,
      ...(nextInnerBox !== undefined ? { innerBox: nextInnerBox } : {}),
      sourceText: nextSourceText,
      ...(nextTranslated !== undefined ? { translatedText: nextTranslated } : {}),
      status: hasManualEn
        ? nextTranslated && nextTranslated.trim().length > 0
          ? "translated"
          : "untranslated"
        : reg.status,
      ...(edit?.typography !== undefined
        ? { typography: { ...reg.typography, ...edit.typography } }
        : {}),
    });
  }

  for (const added of addedRegions) {
    if (removedRegionIds.has(added.id)) {
      continue;
    }
    const edit = editsById.get(added.id);
    const textBox = edit?.textBox ?? added.textBox;
    const innerBox = edit?.innerBox ?? added.innerBox;
    const sourceText = edit?.correctedSourceText ?? added.sourceText;
    const translatedText = edit?.correctedTranslation ?? added.translatedText;
    const typography = edit?.typography ?? added.typography;
    const fillHex = typography?.fillHex ?? added.fillHex ?? "#FFFFFF";

    combined.set(added.id, {
      id: added.id,
      workerRegionId: added.workerRegionId,
      kind: added.kind,
      vertical: added.vertical,
      textBox,
      ...(innerBox !== undefined ? { innerBox } : {}),
      fillHex,
      sourceText,
      ...(translatedText !== undefined ? { translatedText } : {}),
      status: translatedText && translatedText.trim().length > 0 ? "translated" : "untranslated",
      confidence: null,
      orderIndex: added.orderIndex,
      ...(typography !== undefined ? { typography } : {}),
      isAdded: true,
    });
  }

  const ordered = sortRegionsInReadingOrder(
    [...combined.values()].map((r) => ({
      ...r,
      readingOrderOverride: editsById.get(r.id)?.readingOrderOverride,
    })),
    {
      readingDirection,
      directionOverride,
      explicitOrder,
    },
  );

  return ordered.map(({ region, orderIndex }) => ({
    ...region,
    orderIndex,
  }));
}

export async function restorePageStateFromLocalStores(params: {
  entry: LocalPageEntry;
  generation: number;
  db: WebWorkspaceDatabase;
  readingDirection: ReadingDirection;
}): Promise<WebPageState> {
  const { entry, generation, db, readingDirection } = params;
  const manifest = await db.loadSourceEditsManifest(entry.sourceDigest);

  const editsById = new Map<string, RegionEditState>();
  const addedRegions: WebAddedRegion[] = manifest ? structuredClone(manifest.addedRegions) : [];
  const removedRegionIds = new Set<string>(manifest?.removedRegionIds ?? []);
  if (manifest) {
    for (const edit of manifest.edits) {
      editsById.set(edit.regionId, structuredClone(edit));
    }
  }

  let baseRegions: StudioExportRegionInput[] = [];
  let ocrFromCache = false;
  let translationFromCache = false;
  let detectedLanguage: DetectedLanguage = "unknown";

  if (manifest?.lastKeys && db.cacheStore?.isEnabled()) {
    const cachedOcr = await db.cacheStore.getOcr(WEB_PROFILE_ID, manifest.lastKeys.ocrKey);
    if (cachedOcr) {
      ocrFromCache = true;
      detectedLanguage = cachedOcr.value.detectedLanguage;
      const cachedTr = manifest.lastKeys.translationKey
        ? await db.cacheStore.getTranslation(WEB_PROFILE_ID, manifest.lastKeys.translationKey)
        : null;
      if (cachedTr) {
        translationFromCache = true;
      }
      const trById = new Map(cachedTr?.value.lines.map((l) => [l.id, l.text]) ?? []);

      baseRegions = cachedOcr.value.bubbles.map((bubble, idx) => {
        const regionId = `${entry.sourceId}::${bubble.id}`;
        const translatedText = trById.get(regionId);
        return {
          id: regionId,
          workerRegionId: bubble.id,
          kind: bubble.kind,
          vertical: bubble.vertical,
          textBox: bubble.textBox,
          ...(bubble.innerBox !== undefined ? { innerBox: bubble.innerBox } : {}),
          ...(bubble.fillHex !== undefined ? { fillHex: bubble.fillHex } : {}),
          sourceText: bubble.sourceText,
          ...(translatedText !== undefined ? { translatedText } : {}),
          status: translatedText !== undefined ? "translated" : "untranslated",
          confidence: bubble.confidence,
          ...(cachedTr
            ? { providerId: cachedTr.value.providerId, model: cachedTr.value.model }
            : {}),
          orderIndex: idx,
        };
      });
    }
  }

  const mergedRegions = mergePageRegionsWithEdits({
    sourceId: entry.sourceId,
    generation,
    baseRegions,
    editsById,
    addedRegions,
    removedRegionIds,
    readingDirection: manifest?.directionOverride ?? readingDirection,
    explicitOrder: manifest?.explicitOrder,
    directionOverride: manifest?.directionOverride,
  });

  return {
    entry,
    generation,
    regions: mergedRegions,
    editsById,
    addedRegions,
    removedRegionIds,
    ...(manifest?.explicitOrder ? { explicitOrder: manifest.explicitOrder } : {}),
    ...(manifest?.directionOverride ? { directionOverride: manifest.directionOverride } : {}),
    ...(manifest?.lastKeys?.ocrKey ? { lastOcrKey: manifest.lastKeys.ocrKey } : {}),
    ...(manifest?.lastKeys?.translationKey
      ? { lastTranslationKey: manifest.lastKeys.translationKey }
      : {}),
    ocrFromCache,
    translationFromCache,
    detectedLanguage,
  };
}

export async function persistPageEditsManifest(
  page: WebPageState,
  db: WebWorkspaceDatabase,
): Promise<void> {
  const manifest: WebSourceEditsManifest = {
    sourceDigest: page.entry.sourceDigest,
    updatedAt: Date.now(),
    edits: [...page.editsById.values()],
    addedRegions: [...page.addedRegions],
    removedRegionIds: [...page.removedRegionIds],
    ...(page.explicitOrder ? { explicitOrder: [...page.explicitOrder] } : {}),
    ...(page.directionOverride ? { directionOverride: page.directionOverride } : {}),
    ...(page.lastOcrKey
      ? {
          lastKeys: {
            ocrKey: page.lastOcrKey,
            ...(page.lastTranslationKey ? { translationKey: page.lastTranslationKey } : {}),
          },
        }
      : {}),
  };
  await db.saveSourceEditsManifest(manifest);
}

export function buildPageContextWindow(
  pages: readonly WebPageState[],
  targetIndex: number,
  maxPriorPages = 3,
  modelMaxInputTokens?: number,
): PageContextWindow {
  const manager = new ChapterContextManager();
  for (let i = 0; i < targetIndex; i += 1) {
    const p = pages[i];
    if (!p) continue;
    const acceptedLines = p.regions
      .filter((reg) => reg.status === "translated" && reg.translatedText?.trim())
      .map((reg) => ({
        id: reg.id,
        sourceText: reg.sourceText,
        translatedText: reg.translatedText ?? "",
        manualOverride: p.editsById.get(reg.id)?.correctedTranslation !== undefined,
      }));
    if (acceptedLines.length > 0) {
      manager.acceptPage({
        chapterId: "web-reader",
        tabId: "web-tab",
        pageIndex: i,
        lines: acceptedLines,
      });
    }
  }
  return manager.buildContextWindow({
    chapterId: "web-reader",
    tabId: "web-tab",
    targetPageIndex: targetIndex,
    maxPages: maxPriorPages,
    modelMaxInputTokens,
  }).entries;
}

function pageResultToStudioRegions(
  result: PageJobResult,
  page: WebPageState,
  readingDirection: ReadingDirection,
  cleaningMode: OcrWorkerConfig["options"]["cleaning"],
): StudioExportRegionInput[] {
  const now = Date.now();
  const prevById = new Map(page.regions.map((r) => [r.id, r]));
  const sameOcrKey = Boolean(page.lastOcrKey && page.lastOcrKey === result.ocrKey);

  const mapped: StudioExportRegionInput[] = result.regions.map((r) => {
    const prev = sameOcrKey ? prevById.get(r.id) : undefined;
    const keptPatch = r.transientPatch ?? (prev?.patchExpired ? undefined : prev?.transientPatch);
    const keptFetchedAt = r.transientPatch
      ? now
      : prev?.patchExpired
        ? undefined
        : prev?.patchFetchedAt;
    const hadPatch = Boolean(r.transientPatch || prev?.hadTransientPatch);

    return {
      id: r.id,
      workerRegionId: r.workerRegionId,
      kind: r.kind,
      vertical: r.vertical,
      textBox: r.textBox,
      ...(r.innerBox !== undefined ? { innerBox: r.innerBox } : {}),
      ...(r.fillHex !== undefined ? { fillHex: r.fillHex } : {}),
      sourceText: r.effectiveSourceText,
      ...(r.translatedText !== undefined ? { translatedText: r.translatedText } : {}),
      status: r.status === "cancelled" ? "cancelled" : r.status,
      confidence: r.confidence,
      ...(r.providerId !== undefined ? { providerId: r.providerId } : {}),
      ...(r.model !== undefined ? { model: r.model } : {}),
      orderIndex: r.orderIndex,
      ...(r.typography !== undefined ? { typography: r.typography } : {}),
      ...(keptPatch !== undefined
        ? { transientPatch: keptPatch, patchFetchedAt: keptFetchedAt ?? now }
        : {}),
      ...(hadPatch ? { hadTransientPatch: true } : {}),
      ...(prev?.patchExpired ? { patchExpired: true } : {}),
      cleaningMode,
    };
  });

  return mergePageRegionsWithEdits({
    sourceId: page.entry.sourceId,
    generation: page.generation,
    baseRegions: mapped,
    editsById: page.editsById,
    addedRegions: page.addedRegions,
    removedRegionIds: page.removedRegionIds,
    readingDirection: page.directionOverride ?? readingDirection,
    explicitOrder: page.explicitOrder,
    directionOverride: page.directionOverride,
  });
}

function createRuntimeStateAccessor(
  getLivePage: () => WebPageState | undefined,
): PageSourceInput["getCurrentState"] {
  return () => {
    const live = getLivePage();
    if (!live) {
      return { sourceId: "", generation: -1 };
    }
    const editRevisions = new Map<string, number>();
    const manualTranslations = new Map<string, string>();
    for (const [regId, edit] of live.editsById.entries()) {
      editRevisions.set(regId, edit.revision);
      if (edit.correctedTranslation !== undefined) {
        manualTranslations.set(regId, edit.correctedTranslation);
      }
    }
    return {
      sourceId: live.entry.sourceId,
      generation: live.generation,
      editRevisions,
      manualTranslations,
    };
  };
}

export async function runWebPageTranslation(params: {
  page: WebPageState;
  getLivePage: () => WebPageState | undefined;
  cropBounds?: Box | undefined;
  glossary: SeriesGlossary;
  contextWindow: PageContextWindow;
  pipelineSettings: Omit<PagePipelineSettings, "profileId" | "cache">;
  db: WebWorkspaceDatabase;
  onlyRegionIds?: readonly string[] | undefined;
  bypassOcrCache?: boolean | undefined;
  bypassTranslationCache?: boolean | undefined;
  ocrOnly?: boolean | undefined;
  signal?: AbortSignal | undefined;
  onProgress?: ((p: PageJobProgress) => void) | undefined;
}): Promise<{
  jobResult: PageJobResult;
  nextRegions: StudioExportRegionInput[];
}> {
  const {
    page,
    getLivePage,
    cropBounds,
    glossary,
    contextWindow,
    pipelineSettings,
    db,
    onlyRegionIds,
    bypassOcrCache,
    bypassTranslationCache,
    ocrOnly,
    signal,
    onProgress,
  } = params;

  const workerImage = await convertEntryBytesForWorker(page.entry);
  let selectedCrop: PageSourceInput["selectedCrop"];
  if (cropBounds) {
    const croppedBytes = await cropEntryNormalizedBytes(page.entry, cropBounds);
    selectedCrop = {
      boundsInSource: cropBounds,
      bytes: croppedBytes,
      mimeType: "image/png",
    };
  }

  const pageSource: PageSourceInput = {
    sourceId: page.entry.sourceId,
    generation: page.generation,
    width: page.entry.width,
    height: page.entry.height,
    imageBytes: workerImage.bytes,
    mimeType: workerImage.mimeType,
    imageDigest: workerImage.mimeType === page.entry.mimeType ? page.entry.sourceDigest : undefined,
    ...(selectedCrop ? { selectedCrop } : {}),
    edits: page.editsById,
    ...(page.explicitOrder ? { explicitOrder: page.explicitOrder } : {}),
    ...(page.directionOverride ? { directionOverride: page.directionOverride } : {}),
    glossary,
    context: contextWindow,
    getCurrentState: createRuntimeStateAccessor(getLivePage),
  };

  const previousRegions: PageRegionResult[] = page.regions
    .filter((r) => !r.isAdded)
    .map((r) => ({
      id: r.id,
      workerRegionId: r.workerRegionId ?? r.id,
      sourceId: page.entry.sourceId,
      generation: page.generation,
      orderIndex: r.orderIndex,
      kind: r.kind,
      vertical: r.vertical,
      textBox: r.textBox,
      ...(r.innerBox !== undefined ? { innerBox: r.innerBox } : {}),
      ...(r.fillHex !== undefined ? { fillHex: r.fillHex } : {}),
      sourceText: r.sourceText,
      effectiveSourceText: page.editsById.get(r.id)?.correctedSourceText ?? r.sourceText,
      confidence: r.confidence ?? null,
      ...(r.translatedText !== undefined ? { translatedText: r.translatedText } : {}),
      status: r.status,
      ...(r.providerId !== undefined ? { providerId: r.providerId } : {}),
      ...(r.model !== undefined ? { model: r.model } : {}),
    }));

  const fullSettings: PagePipelineSettings = {
    ...pipelineSettings,
    profileId: WEB_PROFILE_ID,
    cache: db.cacheStore ?? undefined,
    onProgress,
    ...(onlyRegionIds ? { onlyRegionIds } : {}),
    ...(onlyRegionIds ? { previousRegions } : {}),
    ...(bypassOcrCache !== undefined ? { bypassOcrCache } : {}),
    ...(bypassTranslationCache !== undefined ? { bypassTranslationCache } : {}),
    ...(ocrOnly !== undefined ? { ocrOnly } : {}),
  };

  let jobResult: PageJobResult;
  if (onlyRegionIds && onlyRegionIds.length === 1 && onlyRegionIds[0]) {
    const prevJobResult: PageJobResult = {
      status: "completed",
      stale: false,
      sourceId: page.entry.sourceId,
      generation: page.generation,
      ocrKey: page.lastOcrKey ?? "",
      detectedLanguage: page.detectedLanguage,
      ocrFromCache: page.ocrFromCache,
      translationFromCache: page.translationFromCache,
      regions: previousRegions,
      originalPreserved: previousRegions.every((r) => r.status !== "translated"),
      progress: {
        sourceId: page.entry.sourceId,
        generation: page.generation,
        stage: "completed",
        totalRegions: previousRegions.length,
        completedRegions: previousRegions.filter((r) => r.status === "translated").length,
        failedRegions: previousRegions.filter((r) => r.status === "failed").length,
      },
    };
    jobResult = await retryRegion(
      pageSource,
      fullSettings,
      onlyRegionIds[0],
      prevJobResult,
      signal,
      { bypassTranslationCache },
    );
  } else {
    jobResult = await translateSource(pageSource, fullSettings, signal);
  }

  const nextRegions = pageResultToStudioRegions(
    jobResult,
    page,
    pipelineSettings.ocrWorker.options.readingDirection,
    pipelineSettings.ocrWorker.options.cleaning,
  );

  return { jobResult, nextRegions };
}

async function decodeImageForSeam(entry: LocalPageEntry): Promise<{
  image: HTMLImageElement;
  cleanup: () => void;
}> {
  const copy = new Uint8Array(entry.bytes.byteLength);
  copy.set(entry.bytes);
  const url = URL.createObjectURL(new Blob([copy], { type: entry.mimeType }));
  try {
    const image = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error(`Unable to decode "${entry.fileName}" for seam strip.`));
      el.src = url;
    });
    return {
      image,
      cleanup: () => {
        image.src = "";
        URL.revokeObjectURL(url);
      },
    };
  } catch (err) {
    URL.revokeObjectURL(url);
    throw err;
  }
}

async function getOrRequestCachedOcr(params: {
  bytes: Uint8Array;
  mimeType: "image/png" | "image/jpeg" | "image/webp";
  ocrWorker: OcrWorkerConfig;
  network: TranslationSettings["network"];
  db: WebWorkspaceDatabase;
  seamSegments?: Parameters<typeof buildOcrKey>[0]["crop"] extends infer C
    ? C extends { seamSegments?: infer S }
      ? S
      : never
    : never;
  fetchImpl?: FetchLike | undefined;
  signal?: AbortSignal | undefined;
}): Promise<{ ocr: OcrPage | OcrRecord; fromCache: boolean; ocrKey: string }> {
  const digest = await sha256Hex(params.bytes);
  const ocrKey = await buildOcrKey({
    profileId: WEB_PROFILE_ID,
    imageDigest: digest,
    options: params.ocrWorker.options,
    pipelineVersion: params.ocrWorker.pipelineVersion,
    ...(params.seamSegments ? { crop: { seamSegments: params.seamSegments } } : {}),
  });

  const cached = await params.db.cacheStore?.getOcr(WEB_PROFILE_ID, ocrKey);
  if (cached) {
    return { ocr: cached.value, fromCache: true, ocrKey };
  }

  const fresh = await requestWorkerOcr(
    params.bytes,
    params.mimeType,
    params.ocrWorker,
    params.network,
    params.fetchImpl,
    params.signal,
  );
  await params.db.cacheStore?.putOcr(WEB_PROFILE_ID, ocrKey, createOcrRecord(fresh));
  return { ocr: fresh, fromCache: false, ocrKey };
}

export async function runWebSeamPairTranslation(params: {
  topPage: WebPageState;
  bottomPage: WebPageState;
  ocrWorker: OcrWorkerConfig;
  translation: TranslationSettings;
  providers: Record<string, ProviderConfig>;
  providerContext: ProviderClientContext;
  glossary: SeriesGlossary;
  contextWindow: PageContextWindow;
  allowSeamNeighbors: boolean;
  db: WebWorkspaceDatabase;
  signal?: AbortSignal | undefined;
  composeStripBytes?:
    | ((plan: SeamStripPlan, top: LocalPageEntry, bottom: LocalPageEntry) => Promise<Uint8Array>)
    | undefined;
}): Promise<{
  topRegions: StudioExportRegionInput[];
  bottomRegions: StudioExportRegionInput[];
  mergedSeamCount: number;
  ocrFromCache: boolean;
  translationFromCache: boolean;
  topOcrKey: string;
  bottomOcrKey: string;
  translationKey: string;
}> {
  const {
    topPage,
    bottomPage,
    ocrWorker,
    translation,
    providers,
    providerContext,
    glossary,
    contextWindow,
    allowSeamNeighbors,
    db,
    signal,
  } = params;

  resolveOcrWorkerPolicy(ocrWorker, translation.network);
  const primaryProvider = providers[translation.primaryProviderId];
  if (!primaryProvider) {
    throw new Error(`Primary provider "${translation.primaryProviderId}" not found.`);
  }
  verifyProviderPolicy(
    primaryProvider,
    { ...providerContext, network: translation.network },
    "text",
    signal,
  );

  const planned = await authorizeAndPlanNeighborSeam(
    {
      sourceId: topPage.entry.sourceId,
      generation: topPage.generation,
      width: topPage.entry.width,
      height: topPage.entry.height,
    },
    async () => ({
      sourceId: bottomPage.entry.sourceId,
      generation: bottomPage.generation,
      width: bottomPage.entry.width,
      height: bottomPage.entry.height,
    }),
    {
      allowNeighborSeam: allowSeamNeighbors,
      readingDirection: "vertical-strip",
    },
  );

  if (!planned) {
    throw new Error(
      "Cross-file seam strip requires vertical-strip mode and compatible adjacent pages.",
    );
  }

  const [topWorkerImg, botWorkerImg] = await Promise.all([
    convertEntryBytesForWorker(topPage.entry),
    convertEntryBytesForWorker(bottomPage.entry),
  ]);

  let stripBytes: Uint8Array;
  if (params.composeStripBytes) {
    stripBytes = await params.composeStripBytes(planned.plan, topPage.entry, bottomPage.entry);
  } else {
    const [topImg, botImg] = await Promise.all([
      decodeImageForSeam(topPage.entry),
      decodeImageForSeam(bottomPage.entry),
    ]);
    try {
      stripBytes = await composeSeamStripPngBytes(planned.plan, topImg.image, botImg.image);
    } finally {
      topImg.cleanup();
      botImg.cleanup();
    }
  }

  const [topOcrRes, botOcrRes, stripOcrRes] = await Promise.all([
    getOrRequestCachedOcr({
      bytes: topWorkerImg.bytes,
      mimeType: topWorkerImg.mimeType,
      ocrWorker,
      network: translation.network,
      db,
      fetchImpl: providerContext.fetchImpl,
      signal,
    }),
    getOrRequestCachedOcr({
      bytes: botWorkerImg.bytes,
      mimeType: botWorkerImg.mimeType,
      ocrWorker,
      network: translation.network,
      db,
      fetchImpl: providerContext.fetchImpl,
      signal,
    }),
    getOrRequestCachedOcr({
      bytes: stripBytes,
      mimeType: "image/png",
      ocrWorker,
      network: translation.network,
      db,
      seamSegments: planned.plan.segments,
      fetchImpl: providerContext.fetchImpl,
      signal,
    }),
  ]);

  const toOcrPage = (rec: OcrPage | OcrRecord): OcrPage =>
    "version" in rec
      ? rec
      : {
          version: 1,
          width: rec.width,
          height: rec.height,
          pipelineVersion: rec.pipelineVersion,
          detectedLanguage: rec.detectedLanguage,
          bubbles: rec.bubbles,
          patches: [],
          timingMs: 0,
        };

  const assembled = assembleSeamTranslation({
    topSource: {
      sourceId: topPage.entry.sourceId,
      generation: topPage.generation,
      width: topPage.entry.width,
      height: topPage.entry.height,
    },
    bottomSource: {
      sourceId: bottomPage.entry.sourceId,
      generation: bottomPage.generation,
      width: bottomPage.entry.width,
      height: bottomPage.entry.height,
    },
    stripPlan: planned.plan,
    topOcr: toOcrPage(topOcrRes.ocr),
    bottomOcr: toOcrPage(botOcrRes.ocr),
    stripOcr: toOcrPage(stripOcrRes.ocr),
  });

  const effectiveLang =
    ocrWorker.options.sourceLang === "auto" && stripOcrRes.ocr.detectedLanguage !== "unknown"
      ? stripOcrRes.ocr.detectedLanguage
      : ocrWorker.options.sourceLang;

  const linesToTranslate = assembled.linesToTranslate.map((item) => ({
    id: item.logicalId,
    text: item.sourceText,
  }));

  const promptVersion = translation.promptVersion ?? "1.0.0";
  const translationKey = await buildTranslationKey({
    profileId: WEB_PROFILE_ID,
    ocrKeyOrVisionDigest: stripOcrRes.ocrKey,
    lines: linesToTranslate,
    sourceLang: effectiveLang,
    targetLang: "en",
    readingDirection: "vertical-strip",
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
    promptVersion,
    prompt: translation.prompt,
    glossary,
    context: contextWindow,
  });

  let translationFromCache = false;
  const translatedTextByLogicalId = new Map<
    string,
    { text: string; providerId: string; model: string }
  >();

  const cachedTr =
    linesToTranslate.length > 0
      ? await db.cacheStore?.getTranslation(WEB_PROFILE_ID, translationKey)
      : null;

  if (cachedTr) {
    translationFromCache = true;
    for (const line of cachedTr.value.lines) {
      translatedTextByLogicalId.set(line.id, {
        text: line.text,
        providerId: cachedTr.value.providerId,
        model: cachedTr.value.model,
      });
    }
  } else if (linesToTranslate.length > 0) {
    const routerResult = await translateWithRouter(
      {
        pageId: `${topPage.entry.sourceId}+${bottomPage.entry.sourceId}`,
        sourceLang: effectiveLang,
        targetLang: "en",
        readingDirection: "vertical-strip",
        lines: linesToTranslate,
        glossary,
        context: contextWindow,
      },
      translation,
      providers,
      providerContext,
      signal,
    );

    const cacheLines: Array<{ id: string; text: string }> = [];
    for (const item of linesToTranslate) {
      const prov = routerResult.provenanceById[item.id];
      if (prov?.status === "translated" && prov.text !== undefined) {
        translatedTextByLogicalId.set(item.id, {
          text: prov.text,
          providerId: prov.providerId,
          model: prov.model,
        });
        cacheLines.push({ id: item.id, text: prov.text });
      }
    }
    if (cacheLines.length === linesToTranslate.length) {
      await db.cacheStore?.putTranslation(WEB_PROFILE_ID, translationKey, {
        lines: cacheLines,
        providerId: primaryProvider.id,
        model: primaryProvider.model,
      });
    }
  }

  const mapSeeds = (
    seeds: typeof assembled.topRegionSeeds,
    page: WebPageState,
  ): StudioExportRegionInput[] => {
    const base: StudioExportRegionInput[] = seeds.map((seed, idx) => {
      const hit = translatedTextByLogicalId.get(seed.logicalId);
      return {
        id: seed.id,
        workerRegionId: seed.workerRegionId,
        kind: seed.kind,
        vertical: seed.vertical,
        textBox: seed.textBox,
        ...(seed.innerBox !== undefined ? { innerBox: seed.innerBox } : {}),
        ...(seed.fillHex !== undefined ? { fillHex: seed.fillHex } : {}),
        sourceText: seed.sourceText,
        ...(hit ? { translatedText: hit.text, providerId: hit.providerId, model: hit.model } : {}),
        status: hit ? "translated" : "failed",
        confidence: seed.confidence,
        orderIndex: idx,
        ...(seed.seamClip !== undefined ? { seamClip: seed.seamClip } : {}),
        cleaningMode: ocrWorker.options.cleaning,
      };
    });

    return mergePageRegionsWithEdits({
      sourceId: page.entry.sourceId,
      generation: page.generation,
      baseRegions: base,
      editsById: page.editsById,
      addedRegions: page.addedRegions,
      removedRegionIds: page.removedRegionIds,
      readingDirection: "vertical-strip",
      explicitOrder: page.explicitOrder,
      directionOverride: page.directionOverride,
    });
  };

  return {
    topRegions: mapSeeds(assembled.topRegionSeeds, topPage),
    bottomRegions: mapSeeds(assembled.bottomRegionSeeds, bottomPage),
    mergedSeamCount: assembled.resolution.logicalRegions.filter((r) => r.isSeamMerged).length,
    ocrFromCache: topOcrRes.fromCache && botOcrRes.fromCache && stripOcrRes.fromCache,
    translationFromCache,
    topOcrKey: topOcrRes.ocrKey,
    bottomOcrKey: botOcrRes.ocrKey,
    translationKey,
  };
}
