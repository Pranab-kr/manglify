"use client";

import {
  type ConsentGrant,
  type FetchModelsResult,
  fetchModels,
  type NetworkMode,
  type ParsedTransferReview,
  type ProviderConfig,
  type QualityPresetName,
  resolveProviderUrls,
  type TestConnectionResult,
  testConnection,
} from "@manglify/shared/ai";
import type { CacheStoreStats } from "@manglify/shared/cache";
import type { Box, BubbleKind, EditTypography, ReadingDirection } from "@manglify/shared/contracts";
import type { SfxPreference } from "@manglify/shared/layout";
import {
  type ChapterMetricsRecord,
  checkWorkerHealth,
  type PageJobProgress,
  type PagePipelineSettings,
  type RegionEditState,
  recordPageSampleToChapterMetrics,
  requestWorkerOcr,
  resetChapterMetrics,
  resolveOcrWorkerPolicy,
} from "@manglify/shared/pipeline";
import type React from "react";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createWebAiFetch } from "./ai-fetch";
import {
  ArchiveError,
  BoundedPageWindow,
  convertEntryBytesForWorker,
  readLocalArchiveOrFiles,
} from "./archive";
import {
  type ExpiredPatchPolicy,
  type StudioExportRegionInput,
  waitForBundledFontsReady,
} from "./export";
import {
  createDefaultWebGlossary,
  mergeImportedGlossaries,
  proposeTermsFromRegions,
  toSharedSeriesGlossary,
} from "./glossaries";
import {
  buildPageContextWindow,
  mergePageRegionsWithEdits,
  persistPageEditsManifest,
  restorePageStateFromLocalStores,
  runWebPageTranslation,
  runWebSeamPairTranslation,
  type WebPageState,
} from "./reader-pipeline";
import {
  type BlockedConnectionDiagnosis,
  createWebSettingsManager,
  diagnoseBlockedOriginOrMixedContent,
  type WebSettingsState,
} from "./settings";
import {
  type ProposedGlossaryTerm,
  serializeGlossariesForTransfer,
  type WebAddedRegion,
  type WebGlossary,
  type WebGlossaryTerm,
  type WebHistoryEntry,
  WebWorkspaceDatabase,
} from "./web-db";

export type ReaderViewMode = "single" | "rtl-spread" | "vertical-strip";

interface ChapterUndoSnapshot {
  pages: Array<{
    sourceId: string;
    regions: WebPageState["regions"];
    editsById: Map<string, RegionEditState>;
    addedRegions: WebAddedRegion[];
    removedRegionIds: Set<string>;
    explicitOrder?: string[] | undefined;
    directionOverride?: ReadingDirection | undefined;
  }>;
}

export interface WorkspaceErrorNotice {
  code?: string | undefined;
  message: string;
  suggestion?: string | undefined;
  diagnosis?: BlockedConnectionDiagnosis | undefined;
}

interface WebWorkspaceContextValue {
  ready: boolean;
  fontLoaded: boolean;
  settings: WebSettingsState;
  cacheStats: CacheStoreStats;
  glossaries: WebGlossary[];
  activeSeriesId: string;
  activeGlossary: WebGlossary;
  history: WebHistoryEntry[];
  historyEnabled: boolean;
  chapterMetrics: Record<string, ChapterMetricsRecord>;

  archiveName: string;
  sourceKind: "images" | "folder" | "archive" | null;
  pages: WebPageState[];
  activePageIndex: number;
  viewMode: ReaderViewMode;
  pageUrls: ReadonlyMap<number, string>;

  progress: PageJobProgress | null;
  isTranslating: boolean;
  lastCacheBadge: string;
  lastError: WorkspaceErrorNotice | null;

  compareOriginal: boolean;
  holdCompare: boolean;
  selectedRegionId: string | null;
  cropMode: boolean;
  cropBounds: Box | null;
  expiredPatchPolicy: ExpiredPatchPolicy;
  canUndo: boolean;
  canRedo: boolean;

  // Navigation & File loading
  loadFiles: (files: FileList | readonly File[]) => Promise<boolean>;
  focusPage: (index: number) => void;
  closeChapter: () => void;
  setViewMode: (mode: ReaderViewMode) => void;
  setSelectedRegionId: (regionId: string | null) => void;
  setCropMode: (enabled: boolean) => void;
  setCropBounds: (bounds: Box | null) => void;
  setExpiredPatchPolicy: (policy: ExpiredPatchPolicy) => void;
  setCompareOriginal: (val: boolean) => void;
  setHoldCompare: (val: boolean) => void;
  clearError: () => void;

  // Translation & worker actions
  previewSelection: (box: Box, signal: AbortSignal) => Promise<{ source: string; english: string }>;
  translateScope: (scope: "page" | "region" | "chapter") => Promise<void>;
  retrySingleRegion: (pageIndex: number, regionId: string, bypassCache?: boolean) => Promise<void>;
  retryFailedRegions: (pageIndex: number) => Promise<void>;
  rescanPage: (pageIndex: number) => Promise<void>;
  cancelTranslation: () => void;
  regenerateExpiredPatches: (
    pageIndex: number,
  ) => Promise<{ ok: boolean; regions?: StudioExportRegionInput[] }>;

  // Studio edit & undo/redo actions
  editRegionSourceText: (
    pageIndex: number,
    regionId: string,
    correctedSourceText: string,
    retranslate?: boolean,
  ) => Promise<void>;
  editRegionEnglishText: (
    pageIndex: number,
    regionId: string,
    correctedTranslation: string,
  ) => Promise<void>;
  editRegionGeometryAndStyle: (
    pageIndex: number,
    regionId: string,
    patch: {
      textBox?: Box | undefined;
      innerBox?: Box | undefined;
      typography?: EditTypography | undefined;
    },
  ) => Promise<void>;
  addStudioRegion: (
    pageIndex: number,
    input: {
      textBox: Box;
      innerBox?: Box | undefined;
      kind?: BubbleKind | undefined;
      sourceText: string;
      translatedText: string;
      typography?: EditTypography | undefined;
    },
  ) => Promise<string>;
  removeStudioRegion: (pageIndex: number, regionId: string) => Promise<void>;
  moveRegionOrder: (pageIndex: number, regionId: string, delta: -1 | 1) => Promise<void>;
  expireRegionPatchForReview: (pageIndex: number, regionId: string) => void;
  undo: () => Promise<void>;
  redo: () => Promise<void>;

  // Glossary actions
  setActiveSeriesId: (seriesId: string) => void;
  createGlossary: (seriesId: string, title: string, tone?: string) => Promise<void>;
  updateGlossaryTone: (seriesId: string, tone: string) => Promise<void>;
  upsertGlossaryTerm: (seriesId: string, term: WebGlossaryTerm) => Promise<void>;
  deleteGlossaryTerm: (seriesId: string, termId: string) => Promise<void>;
  proposeGlossaryTermsFromCurrentPages: () => Promise<number>;
  reviewProposedTerm: (
    seriesId: string,
    proposalId: string,
    decision: "approve" | "reject",
    overrideTarget?: string,
  ) => Promise<void>;

  // Settings, credentials & transfer actions
  updateNetworkMode: (network: NetworkMode) => Promise<void>;
  updateQualityPreset: (quality: QualityPresetName) => Promise<void>;
  updatePrompt: (prompt: string) => Promise<void>;
  updateCacheEnabled: (enabled: boolean) => Promise<void>;
  updateHistoryEnabled: (enabled: boolean) => void;
  updateAllowSeamNeighbors: (enabled: boolean) => Promise<void>;
  updateShowSfx: (enabled: boolean) => Promise<void>;
  updateSfxPreference: (preference: SfxPreference) => Promise<void>;
  updateWorkerSettings: (
    patch: Omit<Partial<WebSettingsState["worker"]>, "options"> & {
      options?: Partial<WebSettingsState["worker"]["options"]>;
    },
  ) => Promise<{ originChanged: boolean }>;
  setWorkerConsent: (granted: boolean) => Promise<void>;
  setWorkerToken: (origin: string, token: string) => Promise<void>;
  updateProviderConfig: (
    config: ProviderConfig,
  ) => Promise<{ originChanged: boolean; priorConsentCleared: boolean }>;
  setPrimaryProviderId: (providerId: string) => Promise<void>;
  setFallbackProviderId: (providerId: string | undefined) => Promise<void>;
  setProviderConsent: (
    providerId: string,
    options: {
      allowVision: boolean;
      revoked: boolean;
      allowFallbackFromProviderId?: string | undefined;
      fallbackTriggers?: ConsentGrant["fallbackTriggers"] | undefined;
    },
  ) => Promise<void>;
  setProviderCredential: (providerId: string, origin: string, apiKey: string) => Promise<void>;
  hasProviderCredential: (providerId: string) => boolean;
  setRememberCredentials: (enabled: boolean, riskAcknowledged: boolean) => Promise<void>;
  testWorkerHealth: () => Promise<{
    ok: boolean;
    message: string;
    diagnosis?: BlockedConnectionDiagnosis;
  }>;
  fetchProviderModels: (
    providerId: string,
  ) => Promise<FetchModelsResult & { diagnosis?: BlockedConnectionDiagnosis }>;
  previewProviderConnection: (
    providerId: string,
    probeVision?: boolean,
  ) => Promise<TestConnectionResult>;
  sendProviderConnectionTest: (
    providerId: string,
    probeVision?: boolean,
  ) => Promise<TestConnectionResult & { diagnosis?: BlockedConnectionDiagnosis }>;
  exportRedactedTransferJson: () => string;
  reviewTransferImportJson: (rawJson: string) => ParsedTransferReview;
  confirmTransferImport: (reviewed: ParsedTransferReview) => Promise<void>;

  // Privacy / Clear controls
  clearCacheData: () => Promise<void>;
  clearHistoryData: () => Promise<void>;
  clearEditsData: () => Promise<void>;
  clearGlossaryData: () => Promise<void>;
  clearMetricsData: (chapterId?: string) => Promise<void>;
  clearCredentialsData: () => Promise<void>;
  clearAllLocalData: () => Promise<void>;
  refreshStats: () => Promise<void>;
}

const WebWorkspaceContext = createContext<WebWorkspaceContextValue | null>(null);

function cloneUndoSnapshot(pages: readonly WebPageState[]): ChapterUndoSnapshot {
  return {
    pages: pages.map((p) => ({
      sourceId: p.entry.sourceId,
      regions: structuredClone(p.regions),
      editsById: new Map([...p.editsById.entries()].map(([k, v]) => [k, structuredClone(v)])),
      addedRegions: structuredClone(p.addedRegions),
      removedRegionIds: new Set(p.removedRegionIds),
      ...(p.explicitOrder ? { explicitOrder: [...p.explicitOrder] } : {}),
      ...(p.directionOverride ? { directionOverride: p.directionOverride } : {}),
    })),
  };
}

export function WebWorkspaceProvider({ children }: { children: React.ReactNode }) {
  const dbRef = useRef<WebWorkspaceDatabase | null>(null);
  if (!dbRef.current) {
    dbRef.current = new WebWorkspaceDatabase();
  }
  const settingsMgrRef = useRef<ReturnType<typeof createWebSettingsManager> | null>(null);
  if (!settingsMgrRef.current) {
    settingsMgrRef.current = createWebSettingsManager();
  }

  const pageWindowRef = useRef<BoundedPageWindow | null>(null);
  const pagesRef = useRef<WebPageState[]>([]);
  const generationRef = useRef(0);
  const activeJobControllerRef = useRef<AbortController | null>(null);
  const undoStackRef = useRef<ChapterUndoSnapshot[]>([]);
  const redoStackRef = useRef<ChapterUndoSnapshot[]>([]);

  const [ready, setReady] = useState(false);
  const [fontLoaded, setFontLoaded] = useState(false);
  const [settings, setSettings] = useState<WebSettingsState>(() =>
    settingsMgrRef.current
      ? settingsMgrRef.current.getState()
      : createWebSettingsManager().getState(),
  );
  const [cacheStats, setCacheStats] = useState<CacheStoreStats>({
    ocrCount: 0,
    translationCount: 0,
    editCount: 0,
    cacheBytes: 0,
  });
  const [glossaries, setGlossaries] = useState<WebGlossary[]>([createDefaultWebGlossary()]);
  const [activeSeriesId, setActiveSeriesId] = useState("default");
  const [history, setHistory] = useState<WebHistoryEntry[]>([]);
  const [historyEnabled, setHistoryEnabled] = useState(false);
  const [chapterMetrics, setChapterMetrics] = useState<Record<string, ChapterMetricsRecord>>({});

  const [archiveName, setArchiveName] = useState("");
  const [sourceKind, setSourceKind] = useState<"images" | "folder" | "archive" | null>(null);
  const [pages, setPages] = useState<WebPageState[]>([]);
  const [activePageIndex, setActivePageIndex] = useState(0);
  const [viewMode, setViewModeState] = useState<ReaderViewMode>("single");
  const [pageUrls, setPageUrls] = useState<Map<number, string>>(new Map());

  const [progress, setProgress] = useState<PageJobProgress | null>(null);
  const [isTranslating, setIsTranslating] = useState(false);
  const [lastCacheBadge, setLastCacheBadge] = useState("cache: ready");
  const [lastError, setLastError] = useState<WorkspaceErrorNotice | null>(null);

  const [compareOriginal, setCompareOriginal] = useState(false);
  const [holdCompare, setHoldCompare] = useState(false);
  const [selectedRegionId, setSelectedRegionId] = useState<string | null>(null);
  const [cropMode, setCropMode] = useState(false);
  const [cropBounds, setCropBounds] = useState<Box | null>(null);
  const [expiredPatchPolicy, setExpiredPatchPolicy] =
    useState<ExpiredPatchPolicy>("caption-fallback");
  const [undoDepth, setUndoDepth] = useState({ undo: 0, redo: 0 });

  const syncPages = useCallback((nextPages: WebPageState[]) => {
    pagesRef.current = nextPages;
    setPages(nextPages);
  }, []);

  const syncUndoCounts = useCallback(() => {
    setUndoDepth({
      undo: undoStackRef.current.length,
      redo: redoStackRef.current.length,
    });
  }, []);

  const refreshStats = useCallback(async () => {
    const db = dbRef.current;
    if (!db) return;
    const stats = await db.getCacheStats();
    setCacheStats(stats);
  }, []);

  const persistSettings = useCallback(async () => {
    const db = dbRef.current;
    const mgr = settingsMgrRef.current;
    if (!db || !mgr) return;
    const next = mgr.getState();
    setSettings(next);
    await db.saveSettingsState(next);

    if (next.rememberCredentials) {
      const providerKeys: Record<string, { origin: string; apiKey: string }> = {};
      for (const [id, cfg] of Object.entries(next.providers)) {
        try {
          const origin = resolveProviderUrls(cfg.baseUrl, cfg.endpointOverrides).origin;
          const key = mgr.resolveProviderCredential(id, origin);
          if (key) {
            providerKeys[id] = { origin, apiKey: key };
          }
        } catch {
          // Skip invalid provider URL
        }
      }
      const workerTokens: Record<string, string> = {};
      try {
        const wOrigin = new URL(next.worker.baseUrl).origin;
        const tok = mgr.getWorkerToken(wOrigin);
        if (tok) {
          workerTokens[wOrigin] = tok;
        }
      } catch {
        // Ignore invalid URL
      }
      await db.saveRememberedCredentials({ version: 1, providerKeys, workerTokens });
    } else {
      await db.clearCredentialsStore();
    }
  }, []);

  useEffect(() => {
    let mounted = true;
    const init = async () => {
      const db = dbRef.current;
      const mgr = settingsMgrRef.current;
      if (!db || !mgr) return;
      await db.init();
      const savedSettings = await db.loadSettingsState();
      if (savedSettings) {
        mgr.replaceState(savedSettings);
        db.cacheStore?.setEnabled(savedSettings.cacheEnabled);
        if (savedSettings.rememberCredentials) {
          const savedCreds = await db.loadRememberedCredentials();
          if (savedCreds?.version === 1) {
            for (const [id, entry] of Object.entries(savedCreds.providerKeys)) {
              mgr.setProviderCredential(id, entry.origin, entry.apiKey);
            }
            for (const [origin, tok] of Object.entries(savedCreds.workerTokens)) {
              mgr.setWorkerToken(origin, tok);
            }
          }
        }
      }
      let loadedGlossaries = await db.listGlossaries();
      if (loadedGlossaries.length === 0) {
        const def = createDefaultWebGlossary();
        await db.saveGlossary(def);
        loadedGlossaries = [def];
      }
      const loadedHistory = await db.listHistory();
      const loadedMetrics = await db.loadChapterMetrics();
      const stats = await db.getCacheStats();
      const fontsReady = await waitForBundledFontsReady();

      if (!mounted) return;
      setSettings(mgr.getState());
      setGlossaries(loadedGlossaries);
      setHistory(loadedHistory);
      setChapterMetrics(loadedMetrics);
      setCacheStats(stats);
      setFontLoaded(fontsReady);
      setReady(true);
    };
    void init();

    return () => {
      mounted = false;
      activeJobControllerRef.current?.abort();
      pageWindowRef.current?.dispose();
    };
  }, []);

  const activeGlossary = useMemo(() => {
    return (
      glossaries.find((g) => g.seriesId === activeSeriesId) ??
      glossaries[0] ??
      createDefaultWebGlossary()
    );
  }, [glossaries, activeSeriesId]);

  const updateWindowFocus = useCallback((index: number, mode: ReaderViewMode) => {
    const win = pageWindowRef.current;
    if (!win) {
      setPageUrls(new Map());
      return;
    }
    const extra = mode === "rtl-spread" ? [index + 1] : [];
    const { activeUrls } = win.focusIndex(index, extra);
    setPageUrls(new Map(activeUrls));
  }, []);

  const focusPage = useCallback(
    (index: number) => {
      const len = pagesRef.current.length;
      if (len === 0) return;
      const clamped = Math.max(0, Math.min(len - 1, index));
      setActivePageIndex(clamped);
      updateWindowFocus(clamped, viewMode);
    },
    [updateWindowFocus, viewMode],
  );

  const setViewMode = useCallback(
    (mode: ReaderViewMode) => {
      setViewModeState(mode);
      if (mode === "vertical-strip") {
        const mgr = settingsMgrRef.current;
        if (mgr && mgr.getState().worker.options.readingDirection !== "vertical-strip") {
          mgr.updateWorkerConfig({
            options: { ...mgr.getState().worker.options, readingDirection: "vertical-strip" },
          });
          void persistSettings();
        }
      }
      updateWindowFocus(activePageIndex, mode);
    },
    [activePageIndex, persistSettings, updateWindowFocus],
  );

  const closeChapter = useCallback(() => {
    activeJobControllerRef.current?.abort();
    activeJobControllerRef.current = null;
    pageWindowRef.current?.dispose();
    pageWindowRef.current = null;
    setIsTranslating(false);
    setPageUrls(new Map());
    setArchiveName("");
    setSourceKind(null);
    setActivePageIndex(0);
    setSelectedRegionId(null);
    setCropMode(false);
    setCropBounds(null);
    setProgress(null);
    undoStackRef.current = [];
    redoStackRef.current = [];
    syncUndoCounts();
    syncPages([]);
  }, [syncPages, syncUndoCounts]);

  const loadFiles = useCallback(
    async (files: FileList | readonly File[]): Promise<boolean> => {
      const db = dbRef.current;
      const mgr = settingsMgrRef.current;
      if (!db || !mgr) return false;

      setLastError(null);
      activeJobControllerRef.current?.abort();
      activeJobControllerRef.current = null;
      setIsTranslating(false);

      generationRef.current += 1;
      const nextGen = generationRef.current;

      try {
        const intake = await readLocalArchiveOrFiles(files, { generation: nextGen });
        pageWindowRef.current?.dispose();

        const firstEntry = intake.entries[0];
        const looksTallStrip =
          firstEntry !== undefined && firstEntry.height / Math.max(1, firstEntry.width) >= 1.75;
        if (looksTallStrip && mgr.getState().worker.options.readingDirection !== "vertical-strip") {
          mgr.updateWorkerConfig({
            options: { ...mgr.getState().worker.options, readingDirection: "vertical-strip" },
          });
          await persistSettings();
        }
        const currentDir = mgr.getState().worker.options.readingDirection;
        const restoredPages: WebPageState[] = [];
        for (const entry of intake.entries) {
          const restored = await restorePageStateFromLocalStores({
            entry,
            generation: nextGen,
            db,
            readingDirection: currentDir,
          });
          restoredPages.push(restored);
        }

        const win = new BoundedPageWindow(intake.entries, { neighborRadius: 1 });
        pageWindowRef.current = win;

        const initialMode: ReaderViewMode =
          currentDir === "vertical-strip"
            ? "vertical-strip"
            : intake.entries.length > 1 && viewMode === "rtl-spread"
              ? "rtl-spread"
              : "single";

        setArchiveName(intake.archiveName);
        setSourceKind(intake.sourceKind);
        setActivePageIndex(0);
        setSelectedRegionId(restoredPages[0]?.regions[0]?.id ?? null);
        setCropBounds(null);
        setViewModeState(initialMode);
        undoStackRef.current = [];
        redoStackRef.current = [];
        syncUndoCounts();
        syncPages(restoredPages);

        const { activeUrls } = win.focusIndex(0, initialMode === "rtl-spread" ? [1] : []);
        setPageUrls(new Map(activeUrls));

        if (historyEnabled) {
          const histEntry: WebHistoryEntry = {
            id: `${intake.sourceKind}-${Date.now()}`,
            title: intake.archiveName,
            sourceKind: intake.sourceKind,
            pageCount: intake.entries.length,
            openedAt: Date.now(),
          };
          await db.appendHistoryEntry(histEntry);
          setHistory(await db.listHistory());
        }

        const anyCacheHit = restoredPages.some((p) => p.ocrFromCache || p.translationFromCache);
        setLastCacheBadge(anyCacheHit ? "cache: restored HIT" : "cache: ready");
        await refreshStats();
        return true;
      } catch (err) {
        if (err instanceof ArchiveError) {
          setLastError({
            code: err.code,
            message: err.message,
            suggestion: err.suggestion,
          });
        } else {
          setLastError({
            message: err instanceof Error ? err.message : "Failed to load selected files.",
          });
        }
        return false;
      }
    },
    [historyEnabled, persistSettings, refreshStats, syncPages, syncUndoCounts, viewMode],
  );

  const pushUndoSnapshot = useCallback(() => {
    undoStackRef.current.push(cloneUndoSnapshot(pagesRef.current));
    if (undoStackRef.current.length > 50) {
      undoStackRef.current.shift();
    }
    redoStackRef.current = [];
    syncUndoCounts();
  }, [syncUndoCounts]);

  const buildPipelineDeps = useCallback((): Omit<PagePipelineSettings, "profileId" | "cache"> => {
    const mgr = settingsMgrRef.current ?? createWebSettingsManager();
    const state = mgr.getState();
    const workerCfg = mgr.getOcrWorkerConfig();
    const translationSettings = mgr.getTranslationSettings();
    const consents = Object.values(state.consents);

    return {
      ocrWorker: workerCfg,
      translation: translationSettings,
      providers: state.providers,
      providerContext: {
        network: state.network,
        consents,
        resolveCredential: ({ providerId, origin }) =>
          mgr.resolveProviderCredential(providerId, origin),
        prompt: state.prompt,
        promptVersion: state.promptVersion,
        fetchImpl: createWebAiFetch(),
      },
    };
  }, []);

  // Cropped OCR restarts its region IDs at the first bubble. Keep it separate
  // from page edits and page cache keys until the reader accepts the draft.
  const previewSelection = useCallback(
    async (box: Box, signal: AbortSignal) => {
      const db = dbRef.current;
      const original = pagesRef.current[activePageIndex];
      if (!db || !original) throw new Error("Open a page first.");
      const page: WebPageState = {
        ...original,
        regions: [],
        editsById: new Map(),
        removedRegionIds: new Set(),
        addedRegions: [],
        explicitOrder: undefined,
      };
      const { jobResult } = await runWebPageTranslation({
        page,
        getLivePage: () => (pagesRef.current[activePageIndex] === original ? page : undefined),
        cropBounds: box,
        glossary: toSharedSeriesGlossary(activeGlossary),
        contextWindow: [],
        pipelineSettings: buildPipelineDeps(),
        db,
        signal,
      });
      signal.throwIfAborted();
      if (jobResult.stale) throw new Error("The page changed. Select the text again.");
      if (jobResult.error) throw new Error(jobResult.error.message);
      const lines = jobResult.regions.filter((r) => r.sourceText.trim());
      if (!lines.length) throw new Error("No text found. Redraw the area or type the text below.");
      if (lines.some((r) => r.status !== "translated" || !r.translatedText?.trim())) {
        throw new Error(
          "Some text could not be translated. Try a smaller area or type the translation.",
        );
      }
      return {
        source: lines.map((r) => r.sourceText).join("\n"),
        english: lines.map((r) => r.translatedText).join("\n"),
      };
    },
    [activePageIndex, activeGlossary, buildPipelineDeps],
  );

  const translateScope = useCallback(
    async (scope: "page" | "region" | "chapter"): Promise<void> => {
      const db = dbRef.current;
      const mgr = settingsMgrRef.current;
      if (!db || !mgr || pagesRef.current.length === 0) return;

      activeJobControllerRef.current?.abort();
      const controller = new AbortController();
      activeJobControllerRef.current = controller;
      setIsTranslating(true);
      setLastError(null);

      try {
        const deps = buildPipelineDeps();
        const sharedGlossary = toSharedSeriesGlossary(activeGlossary);

        const currentDir = mgr.getState().worker.options.readingDirection;
        const allowSeams =
          scope === "chapter" &&
          (viewMode === "vertical-strip" || currentDir === "vertical-strip") &&
          mgr.getState().allowSeamNeighbors &&
          pagesRef.current.length >= 2;

        if (allowSeams) {
          setProgress({
            sourceId: pagesRef.current[0]?.entry.sourceId ?? "",
            generation: pagesRef.current[0]?.generation ?? 1,
            stage: "recognizing",
            totalRegions: 0,
            completedRegions: 0,
            failedRegions: 0,
            message: "Recognizing adjacent vertical-strip seam pair...",
          });

          const topPage = pagesRef.current[0];
          const botPage = pagesRef.current[1];
          if (topPage && botPage) {
            const seamOut = await runWebSeamPairTranslation({
              topPage,
              bottomPage: botPage,
              ocrWorker: deps.ocrWorker,
              translation: deps.translation,
              providers: deps.providers as Record<string, ProviderConfig>,
              providerContext: deps.providerContext,
              glossary: sharedGlossary,
              contextWindow: [],
              allowSeamNeighbors: true,
              db,
              signal: controller.signal,
            });

            if (controller.signal.aborted) {
              setProgress({
                sourceId: topPage.entry.sourceId,
                generation: topPage.generation,
                stage: "cancelled",
                totalRegions: 0,
                completedRegions: 0,
                failedRegions: 0,
              });
              return;
            }

            const updated = [...pagesRef.current];
            const liveTop = updated[0];
            const liveBot = updated[1];
            if (liveTop && liveTop.generation === topPage.generation) {
              const reconciledTop = mergePageRegionsWithEdits({
                sourceId: liveTop.entry.sourceId,
                generation: liveTop.generation,
                baseRegions: seamOut.topRegions.filter((r) => !r.isAdded),
                editsById: liveTop.editsById,
                addedRegions: liveTop.addedRegions,
                removedRegionIds: liveTop.removedRegionIds,
                readingDirection: "vertical-strip",
                explicitOrder: liveTop.explicitOrder,
                directionOverride: liveTop.directionOverride,
              });
              const nextTop: WebPageState = {
                ...liveTop,
                regions: reconciledTop,
                lastOcrKey: seamOut.topOcrKey,
                lastTranslationKey: seamOut.translationKey,
                ocrFromCache: seamOut.ocrFromCache,
                translationFromCache: seamOut.translationFromCache,
              };
              updated[0] = nextTop;
              await persistPageEditsManifest(nextTop, db);
            }
            if (liveBot && liveBot.generation === botPage.generation) {
              const reconciledBot = mergePageRegionsWithEdits({
                sourceId: liveBot.entry.sourceId,
                generation: liveBot.generation,
                baseRegions: seamOut.bottomRegions.filter((r) => !r.isAdded),
                editsById: liveBot.editsById,
                addedRegions: liveBot.addedRegions,
                removedRegionIds: liveBot.removedRegionIds,
                readingDirection: "vertical-strip",
                explicitOrder: liveBot.explicitOrder,
                directionOverride: liveBot.directionOverride,
              });
              const nextBot: WebPageState = {
                ...liveBot,
                regions: reconciledBot,
                lastOcrKey: seamOut.bottomOcrKey,
                lastTranslationKey: seamOut.translationKey,
                ocrFromCache: seamOut.ocrFromCache,
                translationFromCache: seamOut.translationFromCache,
              };
              updated[1] = nextBot;
              await persistPageEditsManifest(nextBot, db);
            }

            // Translate any remaining pages after index 1 in the chapter
            for (let i = 2; i < updated.length; i += 1) {
              if (controller.signal.aborted) break;
              const page = updated[i];
              if (!page) continue;
              const primaryBudget =
                settingsMgrRef.current?.getState().providers[deps.translation.primaryProviderId]
                  ?.maxInputTokens;
              const { jobResult, nextRegions } = await runWebPageTranslation({
                page,
                getLivePage: () => pagesRef.current[i],
                glossary: sharedGlossary,
                contextWindow: buildPageContextWindow(updated, i, 3, primaryBudget),
                pipelineSettings: deps,
                db,
                signal: controller.signal,
                onProgress: (prog) => setProgress(prog),
              });
              if (jobResult.stale || jobResult.status === "cancelled") break;
              updated[i] = {
                ...page,
                regions: nextRegions,
                lastOcrKey: jobResult.ocrKey,
                lastTranslationKey: jobResult.translationKey,
                ocrFromCache: jobResult.ocrFromCache,
                translationFromCache: jobResult.translationFromCache,
                detectedLanguage: jobResult.detectedLanguage,
              };
              await persistPageEditsManifest(updated[i] as WebPageState, db);
            }

            syncPages(updated);
            const totalRegs = updated.reduce((acc, p) => acc + p.regions.length, 0);
            const doneRegs = updated.reduce(
              (acc, p) => acc + p.regions.filter((r) => r.status === "translated").length,
              0,
            );
            setProgress({
              sourceId: topPage.entry.sourceId,
              generation: topPage.generation,
              stage: "completed",
              totalRegions: totalRegs,
              completedRegions: doneRegs,
              failedRegions: totalRegs - doneRegs,
              message: `Seam strip complete (${seamOut.mergedSeamCount} merged seam).`,
            });
            setLastCacheBadge(
              `OCR ${seamOut.ocrFromCache ? "HIT" : "miss"} · TR ${seamOut.translationFromCache ? "HIT" : "miss"}`,
            );
            await refreshStats();
            return;
          }
        }

        const targetIndices =
          scope === "chapter"
            ? pagesRef.current.map((_, idx) => idx)
            : viewMode === "rtl-spread" &&
                activePageIndex + 1 < pagesRef.current.length &&
                scope === "page"
              ? [activePageIndex, activePageIndex + 1]
              : [activePageIndex];

        let anyOcrHit = false;
        let anyTrHit = false;
        let anyRan = false;

        for (const pageIdx of targetIndices) {
          if (controller.signal.aborted) {
            break;
          }
          const page = pagesRef.current[pageIdx];
          if (!page) continue;

          const activeCrop =
            scope === "region" && cropMode && cropBounds && pageIdx === activePageIndex
              ? cropBounds
              : undefined;

          const primaryBudget =
            settingsMgrRef.current?.getState().providers[deps.translation.primaryProviderId]
              ?.maxInputTokens;
          const { jobResult, nextRegions } = await runWebPageTranslation({
            page,
            getLivePage: () => pagesRef.current[pageIdx],
            cropBounds: activeCrop,
            glossary: sharedGlossary,
            contextWindow: buildPageContextWindow(pagesRef.current, pageIdx, 3, primaryBudget),
            pipelineSettings: deps,
            db,
            signal: controller.signal,
            onProgress: (prog) => setProgress(prog),
          });
          if (jobResult.metrics) {
            const chapterKey = archiveName || "chapter";
            setChapterMetrics((prev) => {
              const nextMetrics = recordPageSampleToChapterMetrics(prev, {
                chapterId: chapterKey,
                decodeMs: 0,
                ocrMs: jobResult.metrics?.ocrMs ?? 0,
                translateMs: jobResult.metrics?.translateMs ?? 0,
                renderMs: 0,
                inputTokens: jobResult.metrics?.tokens.input ?? 0,
                outputTokens: jobResult.metrics?.tokens.output ?? 0,
                retries: jobResult.metrics?.retries ?? 0,
                providerAcceptedCalls:
                  jobResult.translationFromCache || jobResult.status !== "completed" ? 0 : 1,
                cancelledOrSkippedJobs: jobResult.status === "cancelled" ? 1 : 0,
                ocrCacheHit: jobResult.ocrFromCache,
                translationCacheHit: jobResult.translationFromCache,
              });
              void db.saveChapterMetrics(nextMetrics);
              return nextMetrics;
            });
          }

          if (jobResult.stale) {
            setLastError({ message: "Discarded stale response after source replacement." });
            return;
          }
          if (jobResult.status === "cancelled") {
            setProgress(jobResult.progress);
            return;
          }
          if (jobResult.status === "failed" && jobResult.error) {
            const targetUrl =
              jobResult.error.stage === "ocr"
                ? deps.ocrWorker.baseUrl
                : ((deps.providers instanceof Map
                    ? deps.providers.get(deps.translation.primaryProviderId)?.baseUrl
                    : (deps.providers as Readonly<Record<string, ProviderConfig>>)[
                        deps.translation.primaryProviderId
                      ]?.baseUrl) ?? "");

            const pageOrigin =
              typeof window !== "undefined" ? window.location.origin : "http://127.0.0.1:3000";
            const looksNetwork =
              jobResult.error.code !== "refused" &&
              jobResult.error.code !== "invalid" &&
              (jobResult.error.code === "translation_failed" ||
                jobResult.error.code === "ocr_failed" ||
                jobResult.error.code === "unavailable" ||
                /fetch|network|mixed/i.test(jobResult.error.message));
            const diagnosis =
              looksNetwork && targetUrl
                ? diagnoseBlockedOriginOrMixedContent({
                    pageOrigin,
                    targetUrl,
                    error: jobResult.error.message,
                  })
                : undefined;

            setLastError({
              code: jobResult.error.code,
              message: jobResult.error.message,
              diagnosis,
            });
          }

          anyRan = true;
          if (jobResult.ocrFromCache) anyOcrHit = true;
          if (jobResult.translationFromCache) anyTrHit = true;

          const live = pagesRef.current[pageIdx];
          if (!live || live.generation !== page.generation) {
            return;
          }

          // Re-apply live manual edits if any arrived while translation was in flight
          const reconciledRegions = mergePageRegionsWithEdits({
            sourceId: live.entry.sourceId,
            generation: live.generation,
            baseRegions: nextRegions.filter((r) => !r.isAdded),
            editsById: live.editsById,
            addedRegions: live.addedRegions,
            removedRegionIds: live.removedRegionIds,
            readingDirection: live.directionOverride ?? currentDir,
            explicitOrder: live.explicitOrder,
            directionOverride: live.directionOverride,
          });

          const nextPage: WebPageState = {
            ...live,
            regions: reconciledRegions,
            lastOcrKey: jobResult.ocrKey,
            lastTranslationKey: jobResult.translationKey,
            ocrFromCache: jobResult.ocrFromCache,
            translationFromCache: jobResult.translationFromCache,
            detectedLanguage: jobResult.detectedLanguage,
          };

          const updatedList = [...pagesRef.current];
          updatedList[pageIdx] = nextPage;
          syncPages(updatedList);
          await persistPageEditsManifest(nextPage, db);

          if (!selectedRegionId && reconciledRegions[0]) {
            setSelectedRegionId(reconciledRegions[0].id);
          }
        }

        if (anyRan) {
          setLastCacheBadge(`OCR ${anyOcrHit ? "HIT" : "miss"} · TR ${anyTrHit ? "HIT" : "miss"}`);
          await refreshStats();
        }
      } catch (err) {
        if (!controller.signal.aborted) {
          const msg = err instanceof Error ? err.message : "Translation failed.";
          const pageOrigin =
            typeof window !== "undefined" ? window.location.origin : "http://127.0.0.1:3000";
          const targetUrl = mgr.getState().worker.baseUrl;
          setLastError({
            message: msg,
            diagnosis: /fetch|network/i.test(msg)
              ? diagnoseBlockedOriginOrMixedContent({ pageOrigin, targetUrl, error: err })
              : undefined,
          });
        }
      } finally {
        if (activeJobControllerRef.current === controller) {
          activeJobControllerRef.current = null;
          setIsTranslating(false);
        }
      }
    },
    [
      activeGlossary,
      activePageIndex,
      archiveName,
      buildPipelineDeps,
      cropBounds,
      cropMode,
      refreshStats,
      selectedRegionId,
      syncPages,
      viewMode,
    ],
  );

  const retrySingleRegion = useCallback(
    async (pageIndex: number, regionId: string, bypassCache = true): Promise<void> => {
      const db = dbRef.current;
      const mgr = settingsMgrRef.current;
      const initialPage = pagesRef.current[pageIndex];
      if (!db || !mgr || !initialPage) return;

      let activePage = initialPage;
      const existingEdit = initialPage.editsById.get(regionId);
      if (bypassCache && existingEdit?.correctedTranslation !== undefined) {
        // Explicit single-region retry clears prior manual English override on that region
        const nextEdits = new Map(initialPage.editsById);
        nextEdits.set(regionId, {
          regionId,
          revision: existingEdit.revision + 1,
          ...(existingEdit.correctedSourceText !== undefined
            ? { correctedSourceText: existingEdit.correctedSourceText }
            : {}),
          ...(existingEdit.textBox ? { textBox: existingEdit.textBox } : {}),
          ...(existingEdit.innerBox ? { innerBox: existingEdit.innerBox } : {}),
          ...(existingEdit.typography ? { typography: existingEdit.typography } : {}),
          ...(existingEdit.readingOrderOverride !== undefined
            ? { readingOrderOverride: existingEdit.readingOrderOverride }
            : {}),
        });
        activePage = { ...initialPage, editsById: nextEdits };
        const updatedList = [...pagesRef.current];
        updatedList[pageIndex] = activePage;
        syncPages(updatedList);
      }

      activeJobControllerRef.current?.abort();
      const controller = new AbortController();
      activeJobControllerRef.current = controller;
      setIsTranslating(true);
      setLastError(null);

      try {
        const deps = buildPipelineDeps();
        const sharedGlossary = toSharedSeriesGlossary(activeGlossary);

        const { jobResult, nextRegions } = await runWebPageTranslation({
          page: activePage,
          getLivePage: () => pagesRef.current[pageIndex],
          glossary: sharedGlossary,
          contextWindow: buildPageContextWindow(pagesRef.current, pageIndex),
          pipelineSettings: deps,
          db,
          onlyRegionIds: [regionId],
          bypassTranslationCache: bypassCache,
          signal: controller.signal,
          onProgress: (prog) => setProgress(prog),
        });

        if (jobResult.stale || jobResult.status === "cancelled") {
          return;
        }
        if (jobResult.status === "failed" && jobResult.error) {
          setLastError({ code: jobResult.error.code, message: jobResult.error.message });
        }

        const live = pagesRef.current[pageIndex];
        if (!live || live.generation !== activePage.generation) return;

        const currentDir = mgr.getState().worker.options.readingDirection;
        const reconciled = mergePageRegionsWithEdits({
          sourceId: live.entry.sourceId,
          generation: live.generation,
          baseRegions: nextRegions.filter((r) => !r.isAdded),
          editsById: live.editsById,
          addedRegions: live.addedRegions,
          removedRegionIds: live.removedRegionIds,
          readingDirection: live.directionOverride ?? currentDir,
          explicitOrder: live.explicitOrder,
          directionOverride: live.directionOverride,
        });

        const nextPage: WebPageState = {
          ...live,
          regions: reconciled,
          lastOcrKey: jobResult.ocrKey,
          lastTranslationKey: live.lastTranslationKey ?? jobResult.translationKey,
          ocrFromCache: jobResult.ocrFromCache,
          translationFromCache: jobResult.translationFromCache,
        };
        const updated = [...pagesRef.current];
        updated[pageIndex] = nextPage;
        syncPages(updated);
        await persistPageEditsManifest(nextPage, db);
        setLastCacheBadge(
          `OCR ${jobResult.ocrFromCache ? "HIT" : "miss"} · TR ${jobResult.translationFromCache ? "HIT" : "miss"}`,
        );
        await refreshStats();
      } finally {
        if (activeJobControllerRef.current === controller) {
          activeJobControllerRef.current = null;
          setIsTranslating(false);
        }
      }
    },
    [activeGlossary, buildPipelineDeps, refreshStats, syncPages],
  );

  const retryFailedRegions = useCallback(
    async (pageIndex: number): Promise<void> => {
      const db = dbRef.current;
      const mgr = settingsMgrRef.current;
      const activePage = pagesRef.current[pageIndex];
      if (!db || !mgr || !activePage) return;

      const failedIds = activePage.regions
        .filter((r) => !r.isAdded && (r.status === "failed" || r.status === "untranslated"))
        .map((r) => r.id);
      if (failedIds.length === 0) return;

      activeJobControllerRef.current?.abort();
      const controller = new AbortController();
      activeJobControllerRef.current = controller;
      setIsTranslating(true);
      setLastError(null);

      try {
        const deps = buildPipelineDeps();
        const sharedGlossary = toSharedSeriesGlossary(activeGlossary);
        const primaryBudget =
          mgr.getState().providers[deps.translation.primaryProviderId]?.maxInputTokens;

        const { jobResult, nextRegions } = await runWebPageTranslation({
          page: activePage,
          getLivePage: () => pagesRef.current[pageIndex],
          glossary: sharedGlossary,
          contextWindow: buildPageContextWindow(pagesRef.current, pageIndex, 3, primaryBudget),
          pipelineSettings: deps,
          db,
          onlyRegionIds: failedIds,
          bypassTranslationCache: true,
          signal: controller.signal,
          onProgress: (prog) => setProgress(prog),
        });

        if (jobResult.stale || jobResult.status === "cancelled") {
          return;
        }
        if (jobResult.status === "failed" && jobResult.error) {
          setLastError({ code: jobResult.error.code, message: jobResult.error.message });
        }

        const live = pagesRef.current[pageIndex];
        if (!live || live.generation !== activePage.generation) return;

        const currentDir = mgr.getState().worker.options.readingDirection;
        const reconciled = mergePageRegionsWithEdits({
          sourceId: live.entry.sourceId,
          generation: live.generation,
          baseRegions: nextRegions.filter((r) => !r.isAdded),
          editsById: live.editsById,
          addedRegions: live.addedRegions,
          removedRegionIds: live.removedRegionIds,
          readingDirection: live.directionOverride ?? currentDir,
          explicitOrder: live.explicitOrder,
          directionOverride: live.directionOverride,
        });

        const nextPage: WebPageState = {
          ...live,
          regions: reconciled,
          lastOcrKey: jobResult.ocrKey,
          lastTranslationKey: live.lastTranslationKey ?? jobResult.translationKey,
          ocrFromCache: jobResult.ocrFromCache,
          translationFromCache: jobResult.translationFromCache,
          detectedLanguage: jobResult.detectedLanguage,
        };
        const updated = [...pagesRef.current];
        updated[pageIndex] = nextPage;
        syncPages(updated);
        await persistPageEditsManifest(nextPage, db);
        setLastCacheBadge(
          `OCR ${jobResult.ocrFromCache ? "HIT" : "miss"} · TR ${jobResult.translationFromCache ? "HIT" : "miss"}`,
        );
        await refreshStats();
      } finally {
        if (activeJobControllerRef.current === controller) {
          activeJobControllerRef.current = null;
          setIsTranslating(false);
        }
      }
    },
    [activeGlossary, buildPipelineDeps, refreshStats, syncPages],
  );

  const rescanPage = useCallback(
    async (pageIndex: number): Promise<void> => {
      const db = dbRef.current;
      const mgr = settingsMgrRef.current;
      const activePage = pagesRef.current[pageIndex];
      if (!db || !mgr || !activePage) return;

      activeJobControllerRef.current?.abort();
      const controller = new AbortController();
      activeJobControllerRef.current = controller;
      setIsTranslating(true);
      setLastError(null);

      try {
        const deps = buildPipelineDeps();
        const sharedGlossary = toSharedSeriesGlossary(activeGlossary);
        const primaryBudget =
          mgr.getState().providers[deps.translation.primaryProviderId]?.maxInputTokens;

        const { jobResult, nextRegions } = await runWebPageTranslation({
          page: activePage,
          getLivePage: () => pagesRef.current[pageIndex],
          glossary: sharedGlossary,
          contextWindow: buildPageContextWindow(pagesRef.current, pageIndex, 3, primaryBudget),
          pipelineSettings: deps,
          db,
          bypassOcrCache: true,
          bypassTranslationCache: true,
          signal: controller.signal,
          onProgress: (prog) => setProgress(prog),
        });

        if (jobResult.stale || jobResult.status === "cancelled") {
          return;
        }
        if (jobResult.status === "failed" && jobResult.error) {
          setLastError({ code: jobResult.error.code, message: jobResult.error.message });
        }

        const live = pagesRef.current[pageIndex];
        if (!live || live.generation !== activePage.generation) return;

        const currentDir = mgr.getState().worker.options.readingDirection;
        const reconciled = mergePageRegionsWithEdits({
          sourceId: live.entry.sourceId,
          generation: live.generation,
          baseRegions: nextRegions.filter((r) => !r.isAdded),
          editsById: live.editsById,
          addedRegions: live.addedRegions,
          removedRegionIds: live.removedRegionIds,
          readingDirection: live.directionOverride ?? currentDir,
          explicitOrder: live.explicitOrder,
          directionOverride: live.directionOverride,
        });

        const nextPage: WebPageState = {
          ...live,
          regions: reconciled,
          lastOcrKey: jobResult.ocrKey,
          lastTranslationKey: jobResult.translationKey,
          ocrFromCache: jobResult.ocrFromCache,
          translationFromCache: jobResult.translationFromCache,
          detectedLanguage: jobResult.detectedLanguage,
        };
        const updated = [...pagesRef.current];
        updated[pageIndex] = nextPage;
        syncPages(updated);
        await persistPageEditsManifest(nextPage, db);
        setSelectedRegionId(reconciled[0]?.id ?? null);
        setLastCacheBadge("OCR miss · TR miss");
        await refreshStats();
      } finally {
        if (activeJobControllerRef.current === controller) {
          activeJobControllerRef.current = null;
          setIsTranslating(false);
        }
      }
    },
    [activeGlossary, buildPipelineDeps, refreshStats, syncPages],
  );

  const cancelTranslation = useCallback(() => {
    activeJobControllerRef.current?.abort();
  }, []);

  const regenerateExpiredPatches = useCallback(
    async (pageIndex: number): Promise<{ ok: boolean; regions?: StudioExportRegionInput[] }> => {
      const mgr = settingsMgrRef.current;
      const page = pagesRef.current[pageIndex];
      if (!mgr || !page) return { ok: false };
      const state = mgr.getState();
      const workerCfg = mgr.getOcrWorkerConfig();
      const inpaintCfg = {
        ...workerCfg,
        options: { ...workerCfg.options, cleaning: "inpaint" as const },
      };

      try {
        resolveOcrWorkerPolicy(inpaintCfg, state.network, "ocr");
        const workerImg = await convertEntryBytesForWorker(page.entry);
        const ocrPage = await requestWorkerOcr(
          workerImg.bytes,
          workerImg.mimeType,
          inpaintCfg,
          state.network,
        );
        const patchByWorkerId = new Map(ocrPage.patches.map((p) => [p.id, p]));
        const now = Date.now();
        const livePage = pagesRef.current[pageIndex] ?? page;
        const nextRegions = livePage.regions.map((r) => {
          if (livePage.editsById.get(r.id)?.textBox) return r;
          const patch = r.workerRegionId ? patchByWorkerId.get(r.workerRegionId) : undefined;
          if (!patch) {
            return { ...r, patchExpired: false };
          }
          return {
            ...r,
            transientPatch: patch,
            patchFetchedAt: now,
            hadTransientPatch: true,
            patchExpired: false,
          };
        });
        const updated = [...pagesRef.current];
        updated[pageIndex] = { ...livePage, regions: nextRegions };
        syncPages(updated);
        return { ok: true, regions: nextRegions };
      } catch (err) {
        setLastError({
          message: err instanceof Error ? err.message : "Unable to regenerate temporary patches.",
        });
        return { ok: false };
      }
    },
    [syncPages],
  );

  const mutatePageRegions = useCallback(
    async (
      pageIndex: number,
      mutator: (page: WebPageState, readingDirection: ReadingDirection) => WebPageState,
      recordUndo = true,
    ) => {
      const db = dbRef.current;
      const mgr = settingsMgrRef.current;
      const page = pagesRef.current[pageIndex];
      if (!db || !mgr || !page) return;
      if (recordUndo) {
        pushUndoSnapshot();
      }
      const dir = mgr.getState().worker.options.readingDirection;
      const nextPage = mutator(page, dir);
      const updated = [...pagesRef.current];
      updated[pageIndex] = nextPage;
      syncPages(updated);
      await persistPageEditsManifest(nextPage, db);
      await refreshStats();
    },
    [pushUndoSnapshot, refreshStats, syncPages],
  );

  const editRegionSourceText = useCallback(
    async (
      pageIndex: number,
      regionId: string,
      correctedSourceText: string,
      retranslate = true,
    ): Promise<void> => {
      await mutatePageRegions(pageIndex, (page, dir) => {
        const nextEdits = new Map(page.editsById);
        const prev = nextEdits.get(regionId);
        const rev = (prev?.revision ?? 0) + 1;
        // Clear manual English override when source OCR text is re-translated
        nextEdits.set(regionId, {
          regionId,
          revision: rev,
          correctedSourceText,
          ...(prev?.textBox ? { textBox: prev.textBox } : {}),
          ...(prev?.innerBox ? { innerBox: prev.innerBox } : {}),
          ...(prev?.typography ? { typography: prev.typography } : {}),
          ...(prev?.readingOrderOverride !== undefined
            ? { readingOrderOverride: prev.readingOrderOverride }
            : {}),
        });
        const nextRegions = mergePageRegionsWithEdits({
          sourceId: page.entry.sourceId,
          generation: page.generation,
          baseRegions: page.regions.filter((r) => !r.isAdded),
          editsById: nextEdits,
          addedRegions: page.addedRegions,
          removedRegionIds: page.removedRegionIds,
          readingDirection: dir,
          explicitOrder: page.explicitOrder,
          directionOverride: page.directionOverride,
        });
        return { ...page, editsById: nextEdits, regions: nextRegions };
      });

      if (retranslate) {
        await retrySingleRegion(pageIndex, regionId, false);
      }
    },
    [mutatePageRegions, retrySingleRegion],
  );

  const editRegionEnglishText = useCallback(
    async (pageIndex: number, regionId: string, correctedTranslation: string): Promise<void> => {
      await mutatePageRegions(pageIndex, (page, dir) => {
        const nextEdits = new Map(page.editsById);
        const prev = nextEdits.get(regionId);
        const rev = (prev?.revision ?? 0) + 1;
        nextEdits.set(regionId, {
          regionId,
          revision: rev,
          ...(prev?.correctedSourceText !== undefined
            ? { correctedSourceText: prev.correctedSourceText }
            : {}),
          correctedTranslation,
          ...(prev?.textBox ? { textBox: prev.textBox } : {}),
          ...(prev?.innerBox ? { innerBox: prev.innerBox } : {}),
          ...(prev?.typography ? { typography: prev.typography } : {}),
          ...(prev?.readingOrderOverride !== undefined
            ? { readingOrderOverride: prev.readingOrderOverride }
            : {}),
        });
        const nextRegions = mergePageRegionsWithEdits({
          sourceId: page.entry.sourceId,
          generation: page.generation,
          baseRegions: page.regions.filter((r) => !r.isAdded),
          editsById: nextEdits,
          addedRegions: page.addedRegions,
          removedRegionIds: page.removedRegionIds,
          readingDirection: dir,
          explicitOrder: page.explicitOrder,
          directionOverride: page.directionOverride,
        });
        return { ...page, editsById: nextEdits, regions: nextRegions };
      });
    },
    [mutatePageRegions],
  );

  const editRegionGeometryAndStyle = useCallback(
    async (
      pageIndex: number,
      regionId: string,
      patch: {
        textBox?: Box | undefined;
        innerBox?: Box | undefined;
        typography?: EditTypography | undefined;
      },
    ): Promise<void> => {
      await mutatePageRegions(pageIndex, (page, dir) => {
        const nextEdits = new Map(page.editsById);
        const prev = nextEdits.get(regionId);
        const rev = (prev?.revision ?? 0) + 1;
        const mergedTypography: EditTypography | undefined =
          patch.typography || prev?.typography
            ? { ...prev?.typography, ...patch.typography }
            : undefined;
        nextEdits.set(regionId, {
          regionId,
          revision: rev,
          ...(prev?.correctedSourceText !== undefined
            ? { correctedSourceText: prev.correctedSourceText }
            : {}),
          ...(prev?.correctedTranslation !== undefined
            ? { correctedTranslation: prev.correctedTranslation }
            : {}),
          ...(patch.textBox
            ? { textBox: patch.textBox }
            : prev?.textBox
              ? { textBox: prev.textBox }
              : {}),
          ...(patch.innerBox
            ? { innerBox: patch.innerBox }
            : prev?.innerBox
              ? { innerBox: prev.innerBox }
              : {}),
          ...(mergedTypography ? { typography: mergedTypography } : {}),
          ...(prev?.readingOrderOverride !== undefined
            ? { readingOrderOverride: prev.readingOrderOverride }
            : {}),
        });

        const nextRegions = mergePageRegionsWithEdits({
          sourceId: page.entry.sourceId,
          generation: page.generation,
          baseRegions: page.regions.filter((r) => !r.isAdded),
          editsById: nextEdits,
          addedRegions: page.addedRegions,
          removedRegionIds: page.removedRegionIds,
          readingDirection: dir,
          explicitOrder: page.explicitOrder,
          directionOverride: page.directionOverride,
        });
        return { ...page, editsById: nextEdits, regions: nextRegions };
      });
    },
    [mutatePageRegions],
  );

  const addStudioRegion = useCallback(
    async (
      pageIndex: number,
      input: {
        textBox: Box;
        innerBox?: Box | undefined;
        kind?: BubbleKind | undefined;
        sourceText: string;
        translatedText: string;
        typography?: EditTypography | undefined;
      },
    ): Promise<string> => {
      const page = pagesRef.current[pageIndex];
      const existingCount = page ? page.addedRegions.length + page.regions.length + 1 : 1;
      const workerId = `manual-${Date.now()}-${existingCount}`;
      const regionId = `${page?.entry.sourceId ?? "page"}::${workerId}`;

      await mutatePageRegions(pageIndex, (curr, dir) => {
        const added: WebAddedRegion = {
          id: regionId,
          workerRegionId: workerId,
          kind: input.kind ?? "speech",
          vertical: false,
          textBox: input.textBox,
          innerBox: input.innerBox ?? input.textBox,
          fillHex: input.typography?.fillHex ?? "#FFFFFF",
          sourceText: input.sourceText,
          translatedText: input.translatedText,
          ...(input.typography ? { typography: input.typography } : {}),
          orderIndex: curr.regions.length,
        };
        const nextAdded = [...curr.addedRegions, added];
        const nextRegions = mergePageRegionsWithEdits({
          sourceId: curr.entry.sourceId,
          generation: curr.generation,
          baseRegions: curr.regions.filter((r) => !r.isAdded),
          editsById: curr.editsById,
          addedRegions: nextAdded,
          removedRegionIds: curr.removedRegionIds,
          readingDirection: dir,
          explicitOrder: curr.explicitOrder,
          directionOverride: curr.directionOverride,
        });
        return { ...curr, addedRegions: nextAdded, regions: nextRegions };
      });

      setSelectedRegionId(regionId);
      return regionId;
    },
    [mutatePageRegions],
  );

  const removeStudioRegion = useCallback(
    async (pageIndex: number, regionId: string): Promise<void> => {
      await mutatePageRegions(pageIndex, (curr, dir) => {
        const nextRemoved = new Set(curr.removedRegionIds);
        nextRemoved.add(regionId);
        const nextAdded = curr.addedRegions.filter((a) => a.id !== regionId);
        const nextRegions = mergePageRegionsWithEdits({
          sourceId: curr.entry.sourceId,
          generation: curr.generation,
          baseRegions: curr.regions.filter((r) => !r.isAdded),
          editsById: curr.editsById,
          addedRegions: nextAdded,
          removedRegionIds: nextRemoved,
          readingDirection: dir,
          explicitOrder: curr.explicitOrder,
          directionOverride: curr.directionOverride,
        });
        return {
          ...curr,
          addedRegions: nextAdded,
          removedRegionIds: nextRemoved,
          regions: nextRegions,
        };
      });
      if (selectedRegionId === regionId) {
        setSelectedRegionId(pagesRef.current[pageIndex]?.regions[0]?.id ?? null);
      }
    },
    [mutatePageRegions, selectedRegionId],
  );

  const moveRegionOrder = useCallback(
    async (pageIndex: number, regionId: string, delta: -1 | 1): Promise<void> => {
      await mutatePageRegions(pageIndex, (curr, dir) => {
        const idx = curr.regions.findIndex((r) => r.id === regionId);
        const target = idx + delta;
        if (idx < 0 || target < 0 || target >= curr.regions.length) {
          return curr;
        }
        const reordered = [...curr.regions];
        const [moved] = reordered.splice(idx, 1);
        if (!moved) return curr;
        reordered.splice(target, 0, moved);
        const explicitOrder = reordered.map((r) => r.id);
        const nextRegions = mergePageRegionsWithEdits({
          sourceId: curr.entry.sourceId,
          generation: curr.generation,
          baseRegions: curr.regions.filter((r) => !r.isAdded),
          editsById: curr.editsById,
          addedRegions: curr.addedRegions,
          removedRegionIds: curr.removedRegionIds,
          readingDirection: dir,
          explicitOrder,
          directionOverride: curr.directionOverride,
        });
        return { ...curr, explicitOrder, regions: nextRegions };
      });
    },
    [mutatePageRegions],
  );

  const expireRegionPatchForReview = useCallback(
    (pageIndex: number, regionId: string) => {
      const page = pagesRef.current[pageIndex];
      if (!page) return;
      const nextRegions = page.regions.map((r) =>
        r.id === regionId
          ? {
              ...r,
              transientPatch: undefined,
              patchExpired: true,
              cleaningMode: "inpaint" as const,
            }
          : r,
      );
      const updated = [...pagesRef.current];
      updated[pageIndex] = { ...page, regions: nextRegions };
      syncPages(updated);
    },
    [syncPages],
  );

  const applySnapshot = useCallback(
    async (snap: ChapterUndoSnapshot) => {
      const db = dbRef.current;
      const nextPages = pagesRef.current.map((page) => {
        const match = snap.pages.find((sp) => sp.sourceId === page.entry.sourceId);
        if (!match) return page;
        return {
          ...page,
          regions: structuredClone(match.regions),
          editsById: new Map(
            [...match.editsById.entries()].map(([k, v]) => [k, structuredClone(v)]),
          ),
          addedRegions: structuredClone(match.addedRegions),
          removedRegionIds: new Set(match.removedRegionIds),
          explicitOrder: match.explicitOrder ? [...match.explicitOrder] : undefined,
          directionOverride: match.directionOverride,
        };
      });
      syncPages(nextPages);
      if (db) {
        for (const p of nextPages) {
          await persistPageEditsManifest(p, db);
        }
        await refreshStats();
      }
    },
    [refreshStats, syncPages],
  );

  const undo = useCallback(async () => {
    const prev = undoStackRef.current.pop();
    if (!prev) return;
    redoStackRef.current.push(cloneUndoSnapshot(pagesRef.current));
    syncUndoCounts();
    await applySnapshot(prev);
  }, [applySnapshot, syncUndoCounts]);

  const redo = useCallback(async () => {
    const next = redoStackRef.current.pop();
    if (!next) return;
    undoStackRef.current.push(cloneUndoSnapshot(pagesRef.current));
    syncUndoCounts();
    await applySnapshot(next);
  }, [applySnapshot, syncUndoCounts]);

  // Glossary actions
  const persistGlossary = useCallback(async (updated: WebGlossary) => {
    const db = dbRef.current;
    if (!db) return;
    await db.saveGlossary(updated);
    setGlossaries(await db.listGlossaries());
  }, []);

  const createGlossary = useCallback(
    async (seriesId: string, title: string, tone?: string) => {
      const cleanedId = seriesId.trim() || `series-${Date.now()}`;
      const next: WebGlossary = {
        seriesId: cleanedId,
        title: title.trim() || cleanedId,
        ...(tone?.trim() ? { tone: tone.trim() } : {}),
        terms: [],
        proposedTerms: [],
        updatedAt: Date.now(),
      };
      await persistGlossary(next);
      setActiveSeriesId(cleanedId);
    },
    [persistGlossary],
  );

  const updateGlossaryTone = useCallback(
    async (seriesId: string, tone: string) => {
      const target = glossaries.find((g) => g.seriesId === seriesId);
      if (!target) return;
      await persistGlossary({ ...target, tone, updatedAt: Date.now() });
    },
    [glossaries, persistGlossary],
  );

  const upsertGlossaryTerm = useCallback(
    async (seriesId: string, term: WebGlossaryTerm) => {
      const target =
        glossaries.find((g) => g.seriesId === seriesId) ?? createDefaultWebGlossary(seriesId);
      const existsIdx = target.terms.findIndex((t) => t.id === term.id);
      const nextTerms = [...target.terms];
      if (existsIdx >= 0) {
        nextTerms[existsIdx] = term;
      } else {
        nextTerms.push(term);
      }
      await persistGlossary({ ...target, terms: nextTerms, updatedAt: Date.now() });
    },
    [glossaries, persistGlossary],
  );

  const deleteGlossaryTerm = useCallback(
    async (seriesId: string, termId: string) => {
      const target = glossaries.find((g) => g.seriesId === seriesId);
      if (!target) return;
      await persistGlossary({
        ...target,
        terms: target.terms.filter((t) => t.id !== termId),
        updatedAt: Date.now(),
      });
    },
    [glossaries, persistGlossary],
  );

  const proposeGlossaryTermsFromCurrentPages = useCallback(async (): Promise<number> => {
    const allRegions = pagesRef.current.flatMap((p) =>
      p.regions.map((r) => ({
        id: r.id,
        workerRegionId: r.workerRegionId ?? r.id,
        sourceId: p.entry.sourceId,
        generation: p.generation,
        orderIndex: r.orderIndex,
        kind: r.kind,
        vertical: r.vertical,
        textBox: r.textBox,
        sourceText: r.sourceText,
        effectiveSourceText: r.sourceText,
        confidence: r.confidence ?? null,
        translatedText: r.translatedText,
        status: r.status,
      })),
    );
    const proposals = proposeTermsFromRegions(allRegions, activeGlossary);
    if (proposals.length === 0) return 0;
    await persistGlossary({
      ...activeGlossary,
      proposedTerms: [...activeGlossary.proposedTerms, ...proposals],
      updatedAt: Date.now(),
    });
    return proposals.length;
  }, [activeGlossary, persistGlossary]);

  const reviewProposedTerm = useCallback(
    async (
      seriesId: string,
      proposalId: string,
      decision: "approve" | "reject",
      overrideTarget?: string,
    ) => {
      const target = glossaries.find((g) => g.seriesId === seriesId);
      if (!target) return;
      const proposal = target.proposedTerms.find((p) => p.id === proposalId);
      if (!proposal) return;
      const remainingProposals: ProposedGlossaryTerm[] = target.proposedTerms.filter(
        (p) => p.id !== proposalId,
      );
      const nextTerms = [...target.terms];
      if (decision === "approve") {
        nextTerms.push({
          id: `term-${Date.now()}-${nextTerms.length + 1}`,
          source: proposal.source,
          target: (overrideTarget ?? proposal.target).trim() || proposal.target,
          aliases: [],
          ...(proposal.notes ? { notes: proposal.notes } : {}),
        });
      }
      await persistGlossary({
        ...target,
        terms: nextTerms,
        proposedTerms: remainingProposals,
        updatedAt: Date.now(),
      });
    },
    [glossaries, persistGlossary],
  );

  // Settings & transfer actions
  const updateNetworkMode = useCallback(
    async (network: NetworkMode) => {
      settingsMgrRef.current?.setNetworkMode(network);
      await persistSettings();
    },
    [persistSettings],
  );

  const updateQualityPreset = useCallback(
    async (quality: QualityPresetName) => {
      settingsMgrRef.current?.setQualityPreset(quality);
      await persistSettings();
    },
    [persistSettings],
  );

  const updatePrompt = useCallback(
    async (prompt: string) => {
      settingsMgrRef.current?.setPrompt(prompt);
      await persistSettings();
    },
    [persistSettings],
  );

  const updateCacheEnabled = useCallback(
    async (enabled: boolean) => {
      settingsMgrRef.current?.setCacheEnabled(enabled);
      await persistSettings();
    },
    [persistSettings],
  );

  const updateAllowSeamNeighbors = useCallback(
    async (enabled: boolean) => {
      settingsMgrRef.current?.setAllowSeamNeighbors(enabled);
      await persistSettings();
    },
    [persistSettings],
  );

  const updateShowSfx = useCallback(
    async (enabled: boolean) => {
      settingsMgrRef.current?.setShowSfx(enabled);
      await persistSettings();
    },
    [persistSettings],
  );

  const updateSfxPreference = useCallback(
    async (preference: SfxPreference) => {
      settingsMgrRef.current?.setSfxPreference(preference);
      await persistSettings();
    },
    [persistSettings],
  );

  const updateWorkerSettings = useCallback(
    async (
      patch: Omit<Partial<WebSettingsState["worker"]>, "options"> & {
        options?: Partial<WebSettingsState["worker"]["options"]>;
      },
    ) => {
      const mgr = settingsMgrRef.current;
      if (!mgr) return { originChanged: false };
      const mergedPatch: Partial<WebSettingsState["worker"]> = {
        ...patch,
        options: {
          ...mgr.getState().worker.options,
          ...(patch.options ?? {}),
        },
      };
      const res = mgr.updateWorkerConfig(mergedPatch);
      await persistSettings();
      return res;
    },
    [persistSettings],
  );

  const setWorkerConsent = useCallback(
    async (granted: boolean) => {
      settingsMgrRef.current?.setWorkerConsent(granted);
      await persistSettings();
    },
    [persistSettings],
  );

  const setWorkerToken = useCallback(
    async (origin: string, token: string) => {
      settingsMgrRef.current?.setWorkerToken(origin, token);
      await persistSettings();
    },
    [persistSettings],
  );

  const updateProviderConfig = useCallback(
    async (config: ProviderConfig) => {
      const mgr = settingsMgrRef.current;
      if (!mgr) return { originChanged: false, priorConsentCleared: false };
      const res = mgr.updateProviderConfig(config);
      await persistSettings();
      return res;
    },
    [persistSettings],
  );

  const setPrimaryProviderId = useCallback(
    async (providerId: string) => {
      settingsMgrRef.current?.setPrimaryProviderId(providerId);
      await persistSettings();
    },
    [persistSettings],
  );

  const setFallbackProviderId = useCallback(
    async (providerId: string | undefined) => {
      settingsMgrRef.current?.setFallbackProviderId(providerId);
      await persistSettings();
    },
    [persistSettings],
  );

  const setProviderConsent = useCallback(
    async (
      providerId: string,
      options: {
        allowVision: boolean;
        revoked: boolean;
        allowFallbackFromProviderId?: string | undefined;
        fallbackTriggers?: ConsentGrant["fallbackTriggers"] | undefined;
      },
    ) => {
      settingsMgrRef.current?.setProviderConsent(providerId, options);
      await persistSettings();
    },
    [persistSettings],
  );

  const setProviderCredential = useCallback(
    async (providerId: string, origin: string, apiKey: string) => {
      settingsMgrRef.current?.setProviderCredential(providerId, origin, apiKey);
      await persistSettings();
    },
    [persistSettings],
  );

  const hasProviderCredential = useCallback((providerId: string) => {
    return settingsMgrRef.current?.hasProviderCredential(providerId) ?? false;
  }, []);

  const setRememberCredentials = useCallback(
    async (enabled: boolean, riskAcknowledged: boolean) => {
      const mgr = settingsMgrRef.current;
      if (!mgr) return;
      if (enabled && !riskAcknowledged) {
        throw new Error("Acknowledge the local credential storage risk before saving on disk.");
      }
      const next = mgr.getState();
      next.rememberCredentials = enabled;
      mgr.replaceState(next);
      await persistSettings();
    },
    [persistSettings],
  );

  const testWorkerHealthAction = useCallback(async () => {
    const mgr = settingsMgrRef.current;
    if (!mgr) return { ok: false, message: "Settings unavailable." };
    const workerCfg = mgr.getOcrWorkerConfig();
    const state = mgr.getState();
    try {
      const health = await checkWorkerHealth(workerCfg, state.network);
      if (health.pipelineVersion && health.pipelineVersion !== state.worker.pipelineVersion) {
        mgr.updateWorkerConfig({ pipelineVersion: health.pipelineVersion });
        await persistSettings();
      }
      return {
        ok: true,
        message: `OK (${health.device}, pipeline v${health.pipelineVersion}, languages: ${health.languages.join("/")})`,
      };
    } catch (err) {
      const pageOrigin =
        typeof window !== "undefined" ? window.location.origin : "https://app.invalid";
      const diagnosis = diagnoseBlockedOriginOrMixedContent({
        pageOrigin,
        targetUrl: workerCfg.baseUrl,
        error: err,
      });
      return {
        ok: false,
        message: err instanceof Error ? err.message : "Worker health probe failed.",
        diagnosis,
      };
    }
  }, [persistSettings]);

  const fetchProviderModels = useCallback(async (providerId: string) => {
    const mgr = settingsMgrRef.current;
    if (!mgr) {
      return {
        ok: false,
        origin: "",
        modelsUrl: "",
        models: [],
        allowManualEntry: true,
        error: "Settings unavailable.",
      };
    }
    const state = mgr.getState();
    const provider = state.providers[providerId];
    if (!provider) {
      return {
        ok: false,
        origin: "",
        modelsUrl: "",
        models: [],
        allowManualEntry: true,
        error: `Unknown provider "${providerId}".`,
      };
    }
    try {
      const res = await fetchModels(provider, {
        network: state.network,
        consents: Object.values(state.consents),
        resolveCredential: ({ providerId: pid, origin }) =>
          mgr.resolveProviderCredential(pid, origin),
        fetchImpl: createWebAiFetch(),
      });
      if (!res.ok && res.error && /fetch|network/i.test(res.error)) {
        const pageOrigin =
          typeof window !== "undefined" ? window.location.origin : "https://app.invalid";
        return {
          ...res,
          diagnosis: diagnoseBlockedOriginOrMixedContent({
            pageOrigin,
            targetUrl: provider.baseUrl,
            error: res.error,
          }),
        };
      }
      return res;
    } catch (err) {
      const pageOrigin =
        typeof window !== "undefined" ? window.location.origin : "https://app.invalid";
      return {
        ok: false,
        origin: provider.baseUrl,
        modelsUrl: provider.baseUrl,
        models: [],
        allowManualEntry: true,
        error: err instanceof Error ? err.message : "Model fetch failed.",
        diagnosis: diagnoseBlockedOriginOrMixedContent({
          pageOrigin,
          targetUrl: provider.baseUrl,
          error: err,
        }),
      };
    }
  }, []);

  const previewProviderConnection = useCallback(async (providerId: string, probeVision = false) => {
    const mgr = settingsMgrRef.current;
    if (!mgr) throw new Error("Settings unavailable.");
    const state = mgr.getState();
    const provider = state.providers[providerId];
    if (!provider) throw new Error(`Unknown provider "${providerId}".`);
    const ctx = {
      network: state.network,
      consents: Object.values(state.consents),
      resolveCredential: ({ providerId: pid, origin }: { providerId: string; origin: string }) =>
        mgr.resolveProviderCredential(pid, origin),
    };
    // Build preview safely even before network test is sent
    const previewRes = await testConnection(provider, ctx, {
      previewOnly: true,
      probeVision,
    });
    return previewRes;
  }, []);

  const sendProviderConnectionTest = useCallback(
    async (providerId: string, probeVision = false) => {
      const mgr = settingsMgrRef.current;
      if (!mgr) throw new Error("Settings unavailable.");
      const state = mgr.getState();
      const provider = state.providers[providerId];
      if (!provider) throw new Error(`Unknown provider "${providerId}".`);
      const ctx = {
        network: state.network,
        consents: Object.values(state.consents),
        resolveCredential: ({ providerId: pid, origin }: { providerId: string; origin: string }) =>
          mgr.resolveProviderCredential(pid, origin),
        fetchImpl: createWebAiFetch(),
      };
      const result = await testConnection(provider, ctx, { previewOnly: false, probeVision });
      if (!result.ok && result.errorCategory === "network") {
        const pageOrigin =
          typeof window !== "undefined" ? window.location.origin : "https://app.invalid";
        return {
          ...result,
          diagnosis: diagnoseBlockedOriginOrMixedContent({
            pageOrigin,
            targetUrl: provider.baseUrl,
            error: result.error,
          }),
        };
      }
      return result;
    },
    [],
  );

  const exportRedactedTransferJson = useCallback(() => {
    const mgr = settingsMgrRef.current;
    if (!mgr) throw new Error("Settings unavailable.");
    const seriesList = serializeGlossariesForTransfer(glossaries);
    return mgr.exportRedactedTransfer(seriesList);
  }, [glossaries]);

  const reviewTransferImportJson = useCallback((rawJson: string) => {
    const mgr = settingsMgrRef.current;
    if (!mgr) throw new Error("Settings unavailable.");
    return mgr.reviewTransferImport(rawJson);
  }, []);

  const confirmTransferImport = useCallback(
    async (reviewed: ParsedTransferReview) => {
      const db = dbRef.current;
      const mgr = settingsMgrRef.current;
      if (!db || !mgr) return;
      const { importedGlossaries } = mgr.applyReviewedTransfer(reviewed, true);
      await persistSettings();
      if (importedGlossaries.length > 0) {
        const merged = mergeImportedGlossaries(glossaries, importedGlossaries);
        for (const g of merged) {
          await db.saveGlossary(g);
        }
        setGlossaries(await db.listGlossaries());
      }
    },
    [glossaries, persistSettings],
  );

  // Clear actions
  const clearCacheData = useCallback(async () => {
    await dbRef.current?.clearCacheOnly();
    await refreshStats();
  }, [refreshStats]);

  const clearHistoryData = useCallback(async () => {
    await dbRef.current?.clearHistoryOnly();
    setHistory([]);
  }, []);

  const clearEditsData = useCallback(async () => {
    await dbRef.current?.clearEditsOnly();
    undoStackRef.current = [];
    redoStackRef.current = [];
    syncUndoCounts();
    const cleared = pagesRef.current.map((p) => ({
      ...p,
      editsById: new Map(),
      addedRegions: [],
      removedRegionIds: new Set<string>(),
      explicitOrder: undefined,
      regions: p.regions.filter((r) => !r.isAdded),
    }));
    syncPages(cleared);
    await refreshStats();
  }, [refreshStats, syncPages, syncUndoCounts]);

  const clearGlossaryData = useCallback(async () => {
    const db = dbRef.current;
    if (!db) return;
    await db.clearGlossariesOnly();
    const def = createDefaultWebGlossary();
    await db.saveGlossary(def);
    setGlossaries([def]);
    setActiveSeriesId("default");
  }, []);

  const clearMetricsData = useCallback(async (chapterId?: string) => {
    setChapterMetrics((prev) => {
      const next = resetChapterMetrics(prev, chapterId);
      if (Object.keys(next).length === 0) {
        void dbRef.current?.clearMetricsOnly();
      } else {
        void dbRef.current?.saveChapterMetrics(next);
      }
      return next;
    });
  }, []);

  const clearCredentialsData = useCallback(async () => {
    settingsMgrRef.current?.clearCredentials();
    await dbRef.current?.clearCredentialsStore();
    await persistSettings();
  }, [persistSettings]);

  const clearAllLocalData = useCallback(async () => {
    activeJobControllerRef.current?.abort();
    closeChapter();
    settingsMgrRef.current?.clearAll();
    await dbRef.current?.clearAllLocalData();
    const def = createDefaultWebGlossary();
    await dbRef.current?.saveGlossary(def);
    setSettings(settingsMgrRef.current?.getState() ?? createWebSettingsManager().getState());
    setGlossaries([def]);
    setActiveSeriesId("default");
    setHistory([]);
    setChapterMetrics({});
    await refreshStats();
  }, [closeChapter, refreshStats]);

  const value: WebWorkspaceContextValue = {
    ready,
    fontLoaded,
    settings,
    cacheStats,
    glossaries,
    activeSeriesId,
    activeGlossary,
    history,
    historyEnabled,
    chapterMetrics,
    archiveName,
    sourceKind,
    pages,
    activePageIndex,
    viewMode,
    pageUrls,
    progress,
    isTranslating,
    lastCacheBadge,
    lastError,
    compareOriginal,
    holdCompare,
    selectedRegionId,
    cropMode,
    cropBounds,
    expiredPatchPolicy,
    canUndo: undoDepth.undo > 0,
    canRedo: undoDepth.redo > 0,

    loadFiles,
    focusPage,
    closeChapter,
    setViewMode,
    setSelectedRegionId,
    setCropMode,
    setCropBounds,
    setExpiredPatchPolicy,
    setCompareOriginal,
    setHoldCompare,
    clearError: () => setLastError(null),

    previewSelection,
    translateScope,
    retrySingleRegion,
    retryFailedRegions,
    rescanPage,
    cancelTranslation,
    regenerateExpiredPatches,

    editRegionSourceText,
    editRegionEnglishText,
    editRegionGeometryAndStyle,
    addStudioRegion,
    removeStudioRegion,
    moveRegionOrder,
    expireRegionPatchForReview,
    undo,
    redo,

    setActiveSeriesId,
    createGlossary,
    updateGlossaryTone,
    upsertGlossaryTerm,
    deleteGlossaryTerm,
    proposeGlossaryTermsFromCurrentPages,
    reviewProposedTerm,

    updateNetworkMode,
    updateQualityPreset,
    updatePrompt,
    updateCacheEnabled,
    updateHistoryEnabled: setHistoryEnabled,
    updateAllowSeamNeighbors,
    updateShowSfx,
    updateSfxPreference,
    updateWorkerSettings,
    setWorkerConsent,
    setWorkerToken,
    updateProviderConfig,
    setPrimaryProviderId,
    setFallbackProviderId,
    setProviderConsent,
    setProviderCredential,
    hasProviderCredential,
    setRememberCredentials,
    testWorkerHealth: testWorkerHealthAction,
    fetchProviderModels,
    previewProviderConnection,
    sendProviderConnectionTest,
    exportRedactedTransferJson,
    reviewTransferImportJson,
    confirmTransferImport,

    clearCacheData,
    clearHistoryData,
    clearEditsData,
    clearGlossaryData,
    clearMetricsData,
    clearCredentialsData,
    clearAllLocalData,
    refreshStats,
  };

  return <WebWorkspaceContext.Provider value={value}>{children}</WebWorkspaceContext.Provider>;
}

export function useWebWorkspace(): WebWorkspaceContextValue {
  const ctx = useContext(WebWorkspaceContext);
  if (!ctx) {
    throw new Error("useWebWorkspace must be used inside WebWorkspaceProvider.");
  }
  return ctx;
}
