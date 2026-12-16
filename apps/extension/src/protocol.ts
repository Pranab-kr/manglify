import type {
  ConsentGrant,
  NetworkMode,
  ParsedTransferReview,
  ProviderConfig,
  ProviderRoute,
  QualityPresetName,
  TranslationSettings,
} from "@manglify/shared/ai";
import type { CacheStoreStats } from "@manglify/shared/cache";
import type {
  Box,
  Cleaning,
  OcrOptions,
  PixelBox,
  ReadingDirection,
  SeriesGlossary,
  Size2D,
  SourceLanguage,
} from "@manglify/shared/contracts";
import type { SfxPreference } from "@manglify/shared/layout";
import type {
  ChapterMetricsRecord,
  LocalReadingHistoryEntry,
  PageJobProgress,
  PageJobResult,
  RegionEditState,
  ReviewedNameSuggestion,
} from "@manglify/shared/pipeline";

export type ActivationMethod = "action" | "context_menu" | "persistent_opt_in";
export type TranslationScope = "page" | "region" | "chapter";
export type PermissionRole = "site" | "cdn" | "worker" | "provider";
export type TranslationEngine = "ai-provider" | "chrome-builtin";

export interface ChromeTranslateDocumentRequest {
  type: "bg:chromeTranslateLines";
  generation: number;
  sourceLang: SourceLanguage | "unknown";
  lines: Array<{ id: string; text: string }>;
}

export type ChromeTranslateDocumentResponse =
  | {
      ok: true;
      sourceLanguage: string;
      lines: Array<{ id: string; text: string }>;
    }
  | {
      ok: false;
      code: string;
      sourceLanguage?: string | undefined;
      message: string;
    };

export interface ActiveTabSession {
  tabId: number;
  frameId: number;
  generation: number;
  origin: string;
  activatedBy: ActivationMethod;
  activatedAt: number;
  blockedCdnOrigin?: string | undefined;
  pendingIntent?:
    | {
        scope: TranslationScope;
        openInspect: boolean;
        autoTranslate: boolean;
      }
    | undefined;
}

export interface RegisteredImageDescriptor {
  id: string;
  url: string;
  origin: string;
  sameOrigin: boolean;
  width: number;
  height: number;
  naturalWidth: number;
  naturalHeight: number;
  rect: PixelBox;
  sourceKind: "img" | "canvas";
}

export interface SitePreference {
  origin: string;
  autoActivateOptIn: boolean;
  fabPosition: { x: number; y: number };
  sourceLang: SourceLanguage;
  readingDirection: ReadingDirection;
  showSfx: boolean;
  sfxPreference: SfxPreference;
  cleaning: Cleaning;
}

export interface WorkerConfig {
  baseUrl: string;
  route: ProviderRoute;
  pipelineVersion: string;
  options: OcrOptions;
  consentGranted: boolean;
  timeoutMs?: number | undefined;
}

export interface CdnConsentRecord {
  origin: string;
  grantedAt: number;
  revoked: boolean;
}

export interface PairingEntry {
  origin: string;
  deviceLabel: string;
  approvedAt: number;
  revoked: boolean;
}

export interface SanitizedJobMetadata {
  jobId: string;
  tabId: number;
  frameId: number;
  generation: number;
  origin: string;
  scope: TranslationScope;
  status:
    | "queued"
    | "recognizing"
    | "translating"
    | "rendering"
    | "completed"
    | "failed"
    | "cancelled"
    | "interrupted";
  totalRegions: number;
  completedRegions: number;
  failedRegions: number;
  interrupted: boolean;
  createdAt: number;
  updatedAt: number;
  errorMessage?: string | undefined;
}

export interface SanitizedProviderSummary extends ProviderConfig {
  origin: string;
  hasCredential: boolean;
}

export interface SanitizedWorkerSummary extends WorkerConfig {
  origin: string;
  hasToken: boolean;
}

export interface SanitizedExtensionSettingsSnapshot {
  version: 1;
  network: NetworkMode;
  quality: QualityPresetName;
  prompt: string;
  translationEngine: TranslationEngine;
  primaryProviderId: string;
  fallbackProviderId?: string | undefined;
  rememberCredentials: boolean;
  cacheEnabled: boolean;
  historyEnabled: boolean;
  glossariesCount: number;
  worker: SanitizedWorkerSummary;
  providers: Record<string, SanitizedProviderSummary>;
  consents: {
    workerGranted: boolean;
    providers: Record<string, ConsentGrant>;
    cdn: Record<string, CdnConsentRecord>;
    pairings: Record<string, PairingEntry>;
  };
  sitePreferences: Record<string, SitePreference>;
}

export interface LocalPixelPayload {
  bytes: Uint8Array;
  mimeType: "image/png" | "image/jpeg" | "image/webp";
  width: number;
  height: number;
}

export interface SenderInfo {
  id?: string | undefined;
  url?: string | undefined;
  origin?: string | undefined;
  tab?:
    | { id?: number | undefined; url?: string | undefined; windowId?: number | undefined }
    | undefined;
  frameId?: number | undefined;
}

export interface BrowserTabInfo {
  id?: number | undefined;
  active?: boolean | undefined;
  windowId?: number | undefined;
  url?: string | undefined;
}

export interface BrowserApiAdapter {
  runtimeId: string;
  extensionOrigin: string;
  getURL(path: string): string;
  storage: {
    get(keys: string | string[]): Promise<Record<string, unknown>>;
    set(items: Record<string, unknown>): Promise<void>;
    remove(keys: string | string[]): Promise<void>;
  };
  permissions: {
    contains(query: { origins: string[] }): Promise<boolean>;
    request(query: { origins: string[] }): Promise<boolean>;
    remove(query: { origins: string[] }): Promise<boolean>;
  };
  tabs: {
    get(tabId: number): Promise<BrowserTabInfo>;
    query(queryInfo: {
      active?: boolean;
      currentWindow?: boolean;
      lastFocusedWindow?: boolean;
    }): Promise<BrowserTabInfo[]>;
    captureVisibleTab(windowId: number, options: { format: "png" | "jpeg" }): Promise<string>;
    sendMessage?(tabId: number, message: unknown, options?: { frameId?: number }): Promise<unknown>;
  };
  scripting: {
    executeScript(details: {
      target: { tabId: number; frameIds?: number[] };
      files?: string[];
    }): Promise<unknown>;
  };
  openOptionsPage?: ((query?: string) => Promise<void>) | undefined;
}

export type ContentToBackgroundMessage =
  | {
      type: "content:bootstrap";
      origin: string;
    }
  | {
      type: "content:ready";
      tabId?: number | undefined;
      frameId?: number | undefined;
      generation: number;
      origin: string;
    }
  | {
      type: "content:registerImages";
      tabId?: number | undefined;
      frameId?: number | undefined;
      generation: number;
      origin: string;
      images: RegisteredImageDescriptor[];
    }
  | {
      type: "content:startTranslation";
      tabId?: number | undefined;
      frameId?: number | undefined;
      generation: number;
      scope: TranslationScope;
      imageId: string;
      localPixels?:
        | {
            base64: string;
            mimeType: "image/png" | "image/jpeg" | "image/webp";
            width: number;
            height: number;
          }
        | undefined;
      cropBoundsInSource?: Box | undefined;
      sourceLang?: SourceLanguage | undefined;
      readingDirection?: ReadingDirection | undefined;
      cleaning?: Cleaning | undefined;
      edits?: RegionEditState[] | undefined;
      priority?: "visible" | "background" | undefined;
    }
  | {
      type: "content:retryRegion";
      tabId?: number | undefined;
      frameId?: number | undefined;
      generation: number;
      sourceId: string;
      regionId: string;
      correctedSourceText?: string | undefined;
      correctedTranslation?: string | undefined;
      bypassTranslationCache?: boolean | undefined;
      localPixels?:
        | {
            base64: string;
            mimeType: "image/png" | "image/jpeg" | "image/webp";
            width: number;
            height: number;
          }
        | undefined;
    }
  | {
      type: "content:applyEdit";
      tabId?: number | undefined;
      frameId?: number | undefined;
      generation: number;
      sourceId: string;
      regionId: string;
      edit: RegionEditState;
      sourceDigest: string;
    }
  | {
      type: "content:cancelJob";
      tabId?: number | undefined;
      frameId?: number | undefined;
      generation: number;
    }
  | {
      type: "content:requestVisibleCapturePreview";
      tabId?: number | undefined;
      frameId?: number | undefined;
      generation: number;
      selectionViewportRect: PixelBox;
      viewportSize: Size2D;
      devicePixelRatio: number;
    }
  | {
      type: "content:confirmVisibleCapture";
      tabId?: number | undefined;
      frameId?: number | undefined;
      generation: number;
      captureId: string;
      sourceLang?: SourceLanguage | undefined;
      readingDirection?: ReadingDirection | undefined;
    }
  | {
      type: "content:getTabState";
      tabId?: number | undefined;
      frameId?: number | undefined;
      generation: number;
    }
  | {
      type: "content:saveSitePref";
      tabId?: number | undefined;
      frameId?: number | undefined;
      generation: number;
      origin: string;
      patch: Partial<SitePreference>;
    }
  | {
      type: "content:openOptions";
      tabId?: number | undefined;
      frameId?: number | undefined;
      generation: number;
      cdnOrigin?: string | undefined;
    }
  | {
      type: "content:bumpGeneration";
      tabId?: number | undefined;
      frameId?: number | undefined;
      generation: number;
      reason: "navigation" | "spa" | "manual";
      origin?: string | undefined;
    };

export type UiToBackgroundMessage =
  | { type: "ui:getState"; tabId?: number | undefined }
  | {
      type: "ui:activateTab";
      tabId: number;
      scope?: TranslationScope | undefined;
      openInspect?: boolean | undefined;
      autoTranslate?: boolean | undefined;
    }
  | {
      type: "ui:requestOriginPermission";
      origin: string;
      role: PermissionRole;
      providerId?: string | undefined;
      requestBrowserPermission?: boolean | undefined;
    }
  | {
      type: "ui:revokeOriginPermission";
      origin: string;
      role: PermissionRole | "all";
      providerId?: string | undefined;
      removeBrowserPermission?: boolean | undefined;
    }
  | {
      type: "ui:updateSettings";
      translation?: Partial<TranslationSettings> | undefined;
      translationEngine?: TranslationEngine | undefined;
      worker?: WorkerConfig | undefined;
      provider?: ProviderConfig | undefined;
      cacheEnabled?: boolean | undefined;
      rememberCredentials?: { enabled: boolean; riskAcknowledged: boolean } | undefined;
      pairing?: { origin: string; deviceLabel: string; approve: boolean } | undefined;
    }
  | {
      type: "ui:setProviderConsent";
      providerId: string;
      allowVision: boolean;
      revoked: boolean;
      allowFallbackFromProviderId?: string | undefined;
      fallbackTriggers?: ConsentGrant["fallbackTriggers"] | undefined;
    }
  | {
      type: "ui:setProviderCredential";
      providerId: string;
      origin: string;
      apiKey: string;
    }
  | {
      type: "ui:setWorkerToken";
      origin: string;
      token: string;
    }
  | { type: "ui:fetchModels"; providerId: string }
  | { type: "ui:testProviderPreview"; providerId: string; probeVision?: boolean | undefined }
  | { type: "ui:testProviderSend"; providerId: string; probeVision?: boolean | undefined }
  | { type: "ui:testWorkerHealth" }
  | { type: "ui:retryInterruptedJob"; jobId: string }
  | { type: "ui:cancelTabJob"; tabId: number; frameId?: number | undefined }
  | {
      type: "ui:clearData";
      target: "cache" | "history" | "edits" | "metrics" | "credentials" | "all";
    }
  | { type: "ui:exportSettings" }
  | { type: "ui:reviewImportSettings"; rawJson: string }
  | { type: "ui:confirmImportSettings"; rawJson: string; confirmed: boolean }
  | { type: "ui:importSettings"; rawJson: string }
  | { type: "ui:getGlossaries" }
  | { type: "ui:saveGlossary"; glossary: SeriesGlossary }
  | { type: "ui:deleteGlossary"; seriesId: string }
  | {
      type: "ui:extractNameSuggestions";
      seriesId: string;
      lines: { sourceText: string; translatedText?: string | undefined }[];
    }
  | {
      type: "ui:reviewNameSuggestion";
      suggestionId: string;
      decision: "accept" | "reject";
      editedTarget?: string | undefined;
    }
  | { type: "ui:setHistoryEnabled"; enabled: boolean }
  | { type: "ui:getReadingHistory" }
  | { type: "ui:getChapterMetrics" };

export type ExtensionRuntimeMessage = ContentToBackgroundMessage | UiToBackgroundMessage;

export type ExtensionResponse =
  | { ok: true; kind: "ack" }
  | {
      ok: true;
      kind: "tabState";
      session: ActiveTabSession;
      sitePreference: SitePreference;
      settingsSummary: {
        network: NetworkMode;
        translationEngine?: TranslationEngine | undefined;
        workerOrigin: string;
        workerConsent: boolean;
        providerOrigin: string;
        providerModel: string;
        providerConsent: boolean;
      };
      jobs: SanitizedJobMetadata[];
      interruptedJobs: SanitizedJobMetadata[];
      recentResult?: PageJobResult | undefined;
    }
  | {
      ok: true;
      kind: "jobResult";
      result: PageJobResult;
    }
  | {
      ok: true;
      kind: "visibleCapturePreview";
      captureId: string;
      previewBase64: string;
      mimeType: "image/png";
      width: number;
      height: number;
      selectionViewportRect: PixelBox;
    }
  | {
      ok: true;
      kind: "uiState";
      snapshot: SanitizedExtensionSettingsSnapshot;
      cacheStats: CacheStoreStats;
      jobs: SanitizedJobMetadata[];
      activeTab?:
        | {
            tabId: number;
            origin: string;
            session?: ActiveTabSession | undefined;
            browserSitePermission: boolean;
            browserWorkerPermission: boolean;
            browserProviderPermission: boolean;
          }
        | undefined;
    }
  | {
      ok: true;
      kind: "transferReview";
      review: ParsedTransferReview;
    }
  | {
      ok: true;
      kind: "glossariesData";
      glossaries: SeriesGlossary[];
      suggestions: ReviewedNameSuggestion[];
    }
  | {
      ok: true;
      kind: "telemetryData";
      historyEnabled: boolean;
      history: LocalReadingHistoryEntry[];
      metrics: Record<string, ChapterMetricsRecord>;
    }
  | { ok: true; kind: "data"; data: unknown }
  | { ok: false; code: string; message: string; progress?: PageJobProgress | undefined };
