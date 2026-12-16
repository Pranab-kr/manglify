import {
  type ConsentGrant,
  createOriginBoundCredentialStore,
  createProviderConfigFromPreset,
  DEFAULT_TRANSLATION_PROMPT,
  exportRedactedTransferPayload,
  type FetchLike,
  isLoopbackHostname,
  type NetworkMode,
  type OriginBoundCredentialStore,
  type ParsedTransferReview,
  PROVIDER_PRESETS,
  type ProviderConfig,
  type ProviderRoute,
  parseAndReviewTransferPayload,
  type QualityPresetName,
  resolveProviderUrls,
  type TranslationSettings,
} from "@manglify/shared/ai";
import type { SeriesGlossary } from "@manglify/shared/contracts";
import { DEFAULT_SFX_PREFERENCE } from "@manglify/shared/layout";
import {
  appendLocalHistoryEntry,
  applyAcceptedSuggestionToGlossary,
  type ChapterMetricsRecord,
  clearLocalHistory,
  createDefaultLocalHistoryState,
  extractLocalNameSuggestions,
  type LocalReadingHistoryEntry,
  type LocalReadingHistoryState,
  type PageMetricsSample,
  type ReviewedNameSuggestion,
  recordPageSampleToChapterMetrics,
  resetChapterMetrics,
  resolveOcrWorkerPolicy,
  reviewNameSuggestion,
  setLocalHistoryEnabled,
  WorkerPolicyError,
} from "@manglify/shared/pipeline";
import type {
  ActiveTabSession,
  BrowserApiAdapter,
  CdnConsentRecord,
  PairingEntry,
  SanitizedExtensionSettingsSnapshot,
  SanitizedProviderSummary,
  SenderInfo,
  SitePreference,
  TranslationEngine,
  WorkerConfig,
} from "./protocol.js";

const STORAGE_SETTINGS_KEY = "manglify:settings:v1";
const STORAGE_CONSENTS_KEY = "manglify:consents:v1";
const STORAGE_SITE_PREFS_KEY = "manglify:site_prefs:v1";
const STORAGE_CREDENTIALS_KEY = "manglify:remembered_credentials:v1";
const STORAGE_GLOSSARIES_KEY = "manglify:glossaries:v1";
const STORAGE_HISTORY_KEY = "manglify:reading_history:v1";
const STORAGE_METRICS_KEY = "manglify:chapter_metrics:v1";

const DEFAULT_OCR_WORKER_URL = "http://127.0.0.1:8000";
const DEFAULT_OCR_PIPELINE_VERSION = "2.4.0";
const DEFAULT_MAX_IMAGE_RESPONSE_BYTES = 16 * 1024 * 1024;
const ALLOWED_IMAGE_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/jpg",
  "image/webp",
  "image/avif",
  "image/gif",
  "image/bmp",
]);

export function sniffImageMime(
  bytes: Uint8Array,
): "image/png" | "image/jpeg" | "image/webp" | null {
  if (
    bytes.byteLength >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  ) {
    return "image/png";
  }
  if (bytes.byteLength >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (
    bytes.byteLength >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return "image/webp";
  }
  return null;
}

export function isTranscodableImageBytes(bytes: Uint8Array): boolean {
  if (bytes.byteLength >= 6) {
    // GIF87a / GIF89a
    if (
      bytes[0] === 0x47 &&
      bytes[1] === 0x49 &&
      bytes[2] === 0x46 &&
      bytes[3] === 0x38 &&
      (bytes[4] === 0x37 || bytes[4] === 0x39) &&
      bytes[5] === 0x61
    ) {
      return true;
    }
  }
  if (bytes.byteLength >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) {
    // BMP
    return true;
  }
  if (
    bytes.byteLength >= 12 &&
    bytes[4] === 0x66 &&
    bytes[5] === 0x74 &&
    bytes[6] === 0x79 &&
    bytes[7] === 0x70
  ) {
    // ISO BMFF (AVIF / HEIC / HEIF)
    const brand = String.fromCharCode(
      bytes[8] ?? 0,
      bytes[9] ?? 0,
      bytes[10] ?? 0,
      bytes[11] ?? 0,
    ).toLowerCase();
    if (
      brand === "avif" ||
      brand === "avis" ||
      brand === "mif1" ||
      brand === "msf1" ||
      brand === "heic" ||
      brand === "heix"
    ) {
      return true;
    }
  }
  return false;
}

export function isLikelyHtmlOrTextBytes(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 5) {
    return false;
  }
  let start = 0;
  while (
    start < Math.min(bytes.byteLength, 32) &&
    (bytes[start] === 0x20 ||
      bytes[start] === 0x09 ||
      bytes[start] === 0x0a ||
      bytes[start] === 0x0d)
  ) {
    start += 1;
  }
  const sample = String.fromCharCode(
    ...bytes.slice(start, Math.min(bytes.byteLength, start + 16)),
  ).toLowerCase();
  return (
    sample.startsWith("<!doctype") ||
    sample.startsWith("<html") ||
    sample.startsWith("<head") ||
    sample.startsWith("<body") ||
    sample.startsWith("<svg") ||
    sample.startsWith("<?xml") ||
    sample.startsWith('{"error')
  );
}

interface PersistedSettingsPayload {
  version: 1;
  network: NetworkMode;
  quality: QualityPresetName;
  prompt: string;
  translationEngine?: TranslationEngine | undefined;
  primaryProviderId: string;
  fallbackProviderId?: string | undefined;
  rememberCredentials: boolean;
  cacheEnabled: boolean;
  worker: WorkerConfig;
  providers: Record<string, ProviderConfig>;
}

interface PersistedConsentsPayload {
  version: 1;
  workerGranted: boolean;
  providers: Record<string, ConsentGrant>;
  cdn: Record<string, CdnConsentRecord>;
  pairings: Record<string, PairingEntry>;
  browserRequiredOrigins?: string[] | undefined;
  browserDeniedOrigins?: string[] | undefined;
}

const FORBIDDEN_IMPORT_KEYS = new Set([
  "apikey",
  "api_key",
  "token",
  "workertoken",
  "worker_token",
  "credentials",
  "secret",
  "password",
  "authorization",
  "headers",
  "consents",
  "consentgranted",
  "consent_granted",
  "cookie",
  "cookies",
]);

function assertNoForbiddenImportKeys(value: unknown, path = "$"): void {
  if (!value || typeof value !== "object") {
    return;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      assertNoForbiddenImportKeys(value[i], `${path}[${i}]`);
    }
    return;
  }
  for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
    if (FORBIDDEN_IMPORT_KEYS.has(key.toLowerCase())) {
      throw new Error(`Settings import rejected forbidden secret/consent field "${path}.${key}".`);
    }
    assertNoForbiddenImportKeys(nested, `${path}.${key}`);
  }
}

interface PersistedCredentialsPayload {
  version: 1;
  providerKeys: Record<string, { origin: string; apiKey: string }>;
  workerTokens: Record<string, string>;
}

export function normalizeOrigin(rawUrl: string): string {
  const parsed = new URL(rawUrl.trim());
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Unsupported origin scheme "${parsed.protocol}".`);
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new Error("URL credentials are forbidden.");
  }
  return parsed.origin;
}

export function originToHostPermissionPattern(rawOrigin: string): string {
  const parsed = new URL(rawOrigin.trim());
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Unsupported origin scheme "${parsed.protocol}".`);
  }
  return `${parsed.protocol}//${parsed.hostname}/*`;
}

export function validateRegisteredImageUrl(rawUrl: string): URL {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new Error("Registered image URL cannot be empty.");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("Registered image URL is malformed.");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Disallowed image URL scheme "${parsed.protocol}".`);
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new Error("Embedded URL credentials are forbidden.");
  }
  return parsed;
}

export function validateContentSender(
  sender: SenderInfo,
  expectedSession: ActiveTabSession | undefined,
  message: {
    tabId?: number | undefined;
    frameId?: number | undefined;
    generation?: number | undefined;
    origin?: string | undefined;
  },
  expectedRuntimeId: string,
):
  | { ok: true; tabId: number; frameId: number; origin: string }
  | { ok: false; code: string; message: string } {
  if (!expectedRuntimeId || sender.id !== expectedRuntimeId) {
    return { ok: false, code: "untrusted_sender", message: "Sender extension ID rejected." };
  }
  if (!sender.tab || typeof sender.tab.id !== "number") {
    return { ok: false, code: "missing_tab", message: "Content sender lacks a valid tab." };
  }
  const tabId = sender.tab.id;
  if (message.tabId !== undefined && message.tabId !== tabId) {
    return { ok: false, code: "tab_mismatch", message: "Message tabId does not match sender." };
  }

  const frameId = sender.frameId ?? 0;
  if (message.frameId !== undefined && message.frameId !== frameId) {
    return { ok: false, code: "frame_mismatch", message: "Message frameId does not match sender." };
  }

  if (!sender.url) {
    return { ok: false, code: "missing_sender_url", message: "Sender URL is required." };
  }

  let parsedSenderUrl: URL;
  try {
    parsedSenderUrl = new URL(sender.url);
  } catch {
    return { ok: false, code: "invalid_sender_url", message: "Sender URL is invalid." };
  }
  if (parsedSenderUrl.protocol !== "http:" && parsedSenderUrl.protocol !== "https:") {
    return {
      ok: false,
      code: "disallowed_sender_scheme",
      message: `Sender scheme "${parsedSenderUrl.protocol}" is not permitted.`,
    };
  }

  if (!expectedSession) {
    return {
      ok: false,
      code: "tab_not_activated",
      message: "Manglify has not been activated on this tab by user action.",
    };
  }
  if (expectedSession.tabId !== tabId || expectedSession.frameId !== frameId) {
    return {
      ok: false,
      code: "session_mismatch",
      message: "Sender tab/frame does not match the active reader session.",
    };
  }
  if (expectedSession.origin !== parsedSenderUrl.origin) {
    return {
      ok: false,
      code: "origin_mismatch",
      message: "Sender origin does not match the authorized tab origin.",
    };
  }
  if (message.origin !== undefined && message.origin !== expectedSession.origin) {
    return {
      ok: false,
      code: "origin_mismatch",
      message: "Message origin does not match authorized session origin.",
    };
  }
  if (message.generation !== expectedSession.generation) {
    return {
      ok: false,
      code: "stale_generation",
      message: "Message generation is stale.",
    };
  }

  return { ok: true, tabId, frameId, origin: parsedSenderUrl.origin };
}

export function isTrustedExtensionPageSender(
  sender: SenderInfo,
  runtimeId: string,
  extensionOrigin: string,
): boolean {
  if (sender.id !== runtimeId) {
    return false;
  }
  if (!sender.url) {
    return false;
  }
  try {
    const parsedSender = new URL(sender.url);
    const parsedExpected = new URL(extensionOrigin);
    return (
      parsedSender.protocol === parsedExpected.protocol &&
      parsedSender.host === parsedExpected.host &&
      parsedSender.host.length > 0 &&
      sender.url.startsWith(`${extensionOrigin}/`)
    );
  } catch {
    return false;
  }
}

function defaultSitePreference(origin: string): SitePreference {
  return {
    origin,
    autoActivateOptIn: false,
    fabPosition: { x: 64, y: 120 },
    sourceLang: "auto",
    readingDirection: "rtl",
    showSfx: false,
    sfxPreference: DEFAULT_SFX_PREFERENCE,
    cleaning: "solid",
  };
}

function createDefaultProviders(): Record<string, ProviderConfig> {
  return {
    ollama: createProviderConfigFromPreset("ollama"),
    openai: createProviderConfigFromPreset("openai"),
    openrouter: createProviderConfigFromPreset("openrouter"),
    deepseek: createProviderConfigFromPreset("deepseek"),
    gemini: createProviderConfigFromPreset("gemini"),
    lmstudio: createProviderConfigFromPreset("lmstudio"),
    custom: createProviderConfigFromPreset("custom"),
  };
}

function createDefaultSettings(): PersistedSettingsPayload {
  return {
    version: 1,
    network: "local-only",
    quality: "balanced",
    prompt: DEFAULT_TRANSLATION_PROMPT,
    translationEngine: "ai-provider",
    primaryProviderId: "ollama",
    rememberCredentials: false,
    cacheEnabled: true,
    worker: {
      baseUrl: DEFAULT_OCR_WORKER_URL,
      route: "loopback",
      pipelineVersion: DEFAULT_OCR_PIPELINE_VERSION,
      options: {
        sourceLang: "auto",
        readingDirection: "rtl",
        cleaning: "solid",
      },
      consentGranted: false,
      timeoutMs: 60_000,
    },
    providers: createDefaultProviders(),
  };
}

async function readBoundedImageResponse(response: Response, maxBytes: number): Promise<Response> {
  const rawType = response.headers.get("content-type") ?? "";
  const mime = rawType.split(";")[0]?.trim().toLowerCase() ?? "";
  const needsMagicCheck = mime === "application/octet-stream" || mime === "";
  if (!ALLOWED_IMAGE_MIMES.has(mime) && !needsMagicCheck) {
    throw new Error(`Unsupported CDN image MIME type "${mime || "unknown"}".`);
  }

  const contentLengthHeader = response.headers.get("content-length");
  if (contentLengthHeader) {
    const declared = Number.parseInt(contentLengthHeader, 10);
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new Error(`CDN image payload (${declared} bytes) exceeds ${maxBytes} byte limit.`);
    }
  }

  let combined: Uint8Array;
  if (!response.body) {
    combined = new Uint8Array(await response.arrayBuffer());
    if (combined.byteLength > maxBytes) {
      throw new Error(
        `CDN image payload (${combined.byteLength} bytes) exceeds ${maxBytes} byte limit.`,
      );
    }
  } else {
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        if (!value) {
          continue;
        }
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => undefined);
          throw new Error(`CDN image stream exceeded ${maxBytes} byte limit.`);
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }

    combined = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      combined.set(chunk, offset);
      offset += chunk.byteLength;
    }
  }

  const outHeaders = new Headers(response.headers);
  const sniffed = sniffImageMime(combined);
  if (sniffed) {
    // Always align Content-Type with true magic bytes (fixes CDNs serving WebP/PNG on .jpg URLs)
    outHeaders.set("content-type", sniffed);
  } else if (isLikelyHtmlOrTextBytes(combined)) {
    throw new Error(
      "Image server returned an HTML/text page instead of a comic image. Try reloading the page or using Select Region.",
    );
  } else if (needsMagicCheck) {
    if (!isTranscodableImageBytes(combined)) {
      throw new Error(`Unsupported CDN image MIME type "${mime || "unknown"}".`);
    }
    outHeaders.set("content-type", "application/octet-stream");
  } else if (mime === "image/jpg") {
    outHeaders.set("content-type", "image/jpeg");
  }

  const bodyCopy = new Uint8Array(combined.byteLength);
  bodyCopy.set(combined);
  return new Response(bodyCopy, { status: response.status, headers: outHeaders });
}

export class PermissionRegistry {
  private readonly browserApi: BrowserApiAdapter;
  private readonly now: () => number;
  private readonly providerCredentials: OriginBoundCredentialStore =
    createOriginBoundCredentialStore();
  private readonly workerTokens = new Map<string, string>();
  private readonly browserDeniedOrigins = new Set<string>();
  private readonly browserRequiredOrigins = new Set<string>();

  private settings: PersistedSettingsPayload = createDefaultSettings();
  private consents: PersistedConsentsPayload = {
    version: 1,
    workerGranted: false,
    providers: {},
    cdn: {},
    pairings: {},
  };
  private sitePreferences: Record<string, SitePreference> = {};
  private glossaries: SeriesGlossary[] = [];
  private readingHistory: LocalReadingHistoryState = createDefaultLocalHistoryState();
  private chapterMetrics: Record<string, ChapterMetricsRecord> = {};
  private pendingSuggestions: ReviewedNameSuggestion[] = [];
  private pendingSuggestionSeriesId = "default";

  constructor(deps: { browserApi: BrowserApiAdapter; now?: (() => number) | undefined }) {
    this.browserApi = deps.browserApi;
    this.now = deps.now ?? Date.now;
  }

  async loadFromStorage(): Promise<void> {
    const raw = await this.browserApi.storage.get([
      STORAGE_SETTINGS_KEY,
      STORAGE_CONSENTS_KEY,
      STORAGE_SITE_PREFS_KEY,
      STORAGE_CREDENTIALS_KEY,
      STORAGE_GLOSSARIES_KEY,
      STORAGE_HISTORY_KEY,
      STORAGE_METRICS_KEY,
    ]);

    const savedSettings = raw[STORAGE_SETTINGS_KEY] as
      | Partial<PersistedSettingsPayload>
      | undefined;
    if (savedSettings && savedSettings.version === 1) {
      const defaults = createDefaultSettings();
      const mergedWorker = { ...defaults.worker, ...savedSettings.worker };
      if (
        !mergedWorker.pipelineVersion ||
        mergedWorker.pipelineVersion === "2.0.0" ||
        mergedWorker.pipelineVersion === "2.1.0"
      ) {
        mergedWorker.pipelineVersion = DEFAULT_OCR_PIPELINE_VERSION;
      }
      const mergedProviders = { ...defaults.providers, ...savedSettings.providers };
      const migratedProviders: Record<string, ProviderConfig> = {};
      for (const [id, cfg] of Object.entries(mergedProviders)) {
        const presetDefault = PROVIDER_PRESETS.find((p) => p.id === id)?.baseUrl;
        const isCustomUrl = Boolean(presetDefault && cfg.baseUrl !== presetDefault);
        migratedProviders[id] = {
          ...cfg,
          timeoutMs: cfg.timeoutMs === 30_000 || cfg.timeoutMs === 60_000 ? 90_000 : cfg.timeoutMs,
          jsonMode: isCustomUrl && cfg.jsonMode === "required" ? "auto" : cfg.jsonMode,
        };
      }
      this.settings = {
        ...defaults,
        ...savedSettings,
        worker: mergedWorker,
        providers: migratedProviders,
      };
    }

    const savedConsents = raw[STORAGE_CONSENTS_KEY] as
      | Partial<PersistedConsentsPayload>
      | undefined;
    if (savedConsents && savedConsents.version === 1) {
      this.consents = {
        version: 1,
        workerGranted: Boolean(savedConsents.workerGranted),
        providers: { ...(savedConsents.providers ?? {}) },
        cdn: { ...(savedConsents.cdn ?? {}) },
        pairings: { ...(savedConsents.pairings ?? {}) },
      };
      this.browserRequiredOrigins.clear();
      for (const orig of savedConsents.browserRequiredOrigins ?? []) {
        if (typeof orig === "string") this.browserRequiredOrigins.add(orig);
      }
      this.browserDeniedOrigins.clear();
      for (const orig of savedConsents.browserDeniedOrigins ?? []) {
        if (typeof orig === "string") this.browserDeniedOrigins.add(orig);
      }
      this.settings.worker.consentGranted = this.consents.workerGranted;
    }

    const savedPrefs = raw[STORAGE_SITE_PREFS_KEY] as Record<string, SitePreference> | undefined;
    if (savedPrefs && typeof savedPrefs === "object") {
      const normalized: Record<string, SitePreference> = {};
      for (const [orig, pref] of Object.entries(savedPrefs)) {
        const sfxPref =
          pref.sfxPreference === "preserve" ||
          pref.sfxPreference === "caption" ||
          pref.sfxPreference === "clean-and-replace"
            ? pref.sfxPreference
            : pref.showSfx
              ? "caption"
              : DEFAULT_SFX_PREFERENCE;
        normalized[orig] = {
          ...defaultSitePreference(orig),
          ...pref,
          sfxPreference: sfxPref,
          showSfx: sfxPref !== "preserve",
        };
      }
      this.sitePreferences = normalized;
    }

    const savedGlossaries = raw[STORAGE_GLOSSARIES_KEY] as SeriesGlossary[] | undefined;
    if (Array.isArray(savedGlossaries)) {
      this.glossaries = structuredClone(savedGlossaries);
    }

    const savedHistory = raw[STORAGE_HISTORY_KEY] as Partial<LocalReadingHistoryState> | undefined;
    if (savedHistory && typeof savedHistory === "object") {
      this.readingHistory = {
        enabled: Boolean(savedHistory.enabled),
        entries: Array.isArray(savedHistory.entries) ? structuredClone(savedHistory.entries) : [],
      };
    }

    const savedMetrics = raw[STORAGE_METRICS_KEY] as
      | Record<string, ChapterMetricsRecord>
      | undefined;
    if (savedMetrics && typeof savedMetrics === "object") {
      this.chapterMetrics = structuredClone(savedMetrics);
    }

    this.providerCredentials.clear();
    this.workerTokens.clear();
    if (this.settings.rememberCredentials) {
      const savedCreds = raw[STORAGE_CREDENTIALS_KEY] as
        | Partial<PersistedCredentialsPayload>
        | undefined;
      if (savedCreds && savedCreds.version === 1) {
        for (const [providerId, entry] of Object.entries(savedCreds.providerKeys ?? {})) {
          const provider = this.settings.providers[providerId];
          if (!provider) continue;
          try {
            const currentOrigin = resolveProviderUrls(
              provider.baseUrl,
              provider.endpointOverrides,
            ).origin;
            if (entry.origin === currentOrigin && entry.apiKey.trim()) {
              this.providerCredentials.set(providerId, currentOrigin, entry.apiKey);
            }
          } catch {
            // Skip invalid provider config
          }
        }
        try {
          const workerOrigin = normalizeOrigin(this.settings.worker.baseUrl);
          const tok = savedCreds.workerTokens?.[workerOrigin];
          if (typeof tok === "string" && tok.trim()) {
            this.workerTokens.set(workerOrigin, tok.trim());
          }
        } catch {
          // Ignore invalid worker URL
        }
      }
    }
  }

  private async saveSettings(): Promise<void> {
    await this.browserApi.storage.set({ [STORAGE_SETTINGS_KEY]: this.settings });
  }

  private async saveConsents(): Promise<void> {
    const payload: PersistedConsentsPayload = {
      ...this.consents,
      browserRequiredOrigins: [...this.browserRequiredOrigins],
      browserDeniedOrigins: [...this.browserDeniedOrigins],
    };
    await this.browserApi.storage.set({ [STORAGE_CONSENTS_KEY]: payload });
  }

  private async saveSitePrefs(): Promise<void> {
    await this.browserApi.storage.set({ [STORAGE_SITE_PREFS_KEY]: this.sitePreferences });
  }

  private async syncRememberedCredentials(): Promise<void> {
    if (!this.settings.rememberCredentials) {
      await this.browserApi.storage.remove(STORAGE_CREDENTIALS_KEY);
      return;
    }

    const providerKeys: Record<string, { origin: string; apiKey: string }> = {};
    for (const [providerId, provider] of Object.entries(this.settings.providers)) {
      try {
        const origin = resolveProviderUrls(provider.baseUrl, provider.endpointOverrides).origin;
        const key = this.providerCredentials.get(providerId, origin);
        if (key) {
          providerKeys[providerId] = { origin, apiKey: key };
        }
      } catch {
        // Ignore invalid provider URL
      }
    }

    const workerTokens: Record<string, string> = {};
    for (const [origin, tok] of this.workerTokens.entries()) {
      workerTokens[origin] = tok;
    }

    const payload: PersistedCredentialsPayload = {
      version: 1,
      providerKeys,
      workerTokens,
    };
    await this.browserApi.storage.set({ [STORAGE_CREDENTIALS_KEY]: payload });
  }

  getNetworkMode(): NetworkMode {
    return this.settings.network;
  }

  getTranslationEngine(): TranslationEngine {
    return this.settings.translationEngine === "chrome-builtin" ? "chrome-builtin" : "ai-provider";
  }

  async setTranslationEngine(engine: TranslationEngine): Promise<void> {
    this.settings.translationEngine =
      engine === "chrome-builtin" ? "chrome-builtin" : "ai-provider";
    await this.saveSettings();
  }

  async setNetworkMode(network: NetworkMode): Promise<void> {
    this.settings.network = network;
    await this.saveSettings();
  }

  getCacheEnabled(): boolean {
    return this.settings.cacheEnabled;
  }

  async setCacheEnabled(enabled: boolean): Promise<void> {
    this.settings.cacheEnabled = enabled;
    await this.saveSettings();
  }

  getTranslationSettings(): TranslationSettings {
    return {
      primaryProviderId: this.settings.primaryProviderId,
      ...(this.settings.fallbackProviderId !== undefined
        ? { fallbackProviderId: this.settings.fallbackProviderId }
        : {}),
      network: this.settings.network,
      quality: this.settings.quality,
      prompt: this.settings.prompt,
      promptVersion: "1.0.0",
    };
  }

  async updateTranslationSettings(patch: Partial<TranslationSettings>): Promise<void> {
    if (patch.network !== undefined) this.settings.network = patch.network;
    if (patch.quality !== undefined) this.settings.quality = patch.quality;
    if (patch.prompt !== undefined) this.settings.prompt = patch.prompt;
    if (patch.primaryProviderId !== undefined) {
      this.settings.primaryProviderId = patch.primaryProviderId;
    }
    if ("fallbackProviderId" in patch) {
      this.settings.fallbackProviderId = patch.fallbackProviderId;
    }
    await this.saveSettings();
  }

  getWorkerConfig(): WorkerConfig {
    return {
      ...this.settings.worker,
      options: { ...this.settings.worker.options },
      consentGranted: this.consents.workerGranted,
    };
  }

  getWorkerOrigin(): string {
    return normalizeOrigin(this.settings.worker.baseUrl);
  }

  async syncWorkerPipelineVersion(pipelineVersion: string): Promise<void> {
    const trimmed = pipelineVersion.trim();
    if (!trimmed || trimmed === this.settings.worker.pipelineVersion) {
      return;
    }
    this.settings.worker = {
      ...this.settings.worker,
      pipelineVersion: trimmed,
    };
    await this.saveSettings();
  }

  getProviderConfig(providerId: string): ProviderConfig | undefined {
    const cfg = this.settings.providers[providerId];
    return cfg ? { ...cfg } : undefined;
  }

  getAllProviders(): Record<string, ProviderConfig> {
    return { ...this.settings.providers };
  }

  getProviderConsentsMap(): ReadonlyMap<string, ConsentGrant> {
    return new Map(Object.entries(this.consents.providers));
  }

  resolveProviderCredential(providerId: string, origin: string): string | null {
    return this.providerCredentials.get(providerId, origin);
  }

  getSitePreference(rawOrigin: string): SitePreference {
    const origin = normalizeOrigin(rawOrigin);
    const existing = this.sitePreferences[origin];
    if (!existing) {
      return defaultSitePreference(origin);
    }
    const sfxPreference =
      existing.sfxPreference ?? (existing.showSfx ? "caption" : DEFAULT_SFX_PREFERENCE);
    return {
      ...existing,
      sfxPreference,
      showSfx: sfxPreference !== "preserve",
      fabPosition: { ...existing.fabPosition },
    };
  }

  async setSitePreference(
    rawOrigin: string,
    patch: Partial<SitePreference>,
  ): Promise<SitePreference> {
    const origin = normalizeOrigin(rawOrigin);
    const current = this.getSitePreference(origin);
    let nextSfxPreference = current.sfxPreference;
    if (patch.sfxPreference !== undefined) {
      nextSfxPreference = patch.sfxPreference;
    } else if (patch.showSfx !== undefined) {
      nextSfxPreference = patch.showSfx ? "caption" : "preserve";
    }
    const next: SitePreference = {
      ...current,
      ...patch,
      origin,
      sfxPreference: nextSfxPreference,
      showSfx: nextSfxPreference !== "preserve",
      fabPosition: patch.fabPosition ? { ...patch.fabPosition } : current.fabPosition,
    };
    this.sitePreferences[origin] = next;
    await this.saveSitePrefs();
    return { ...next };
  }

  async requestBrowserHostPermission(rawOrigin: string): Promise<boolean> {
    const origin = normalizeOrigin(rawOrigin);
    const pattern = originToHostPermissionPattern(origin);
    const already = await this.browserApi.permissions.contains({ origins: [pattern] });
    if (already) {
      this.browserDeniedOrigins.delete(origin);
      this.browserRequiredOrigins.add(origin);
      return true;
    }
    const granted = await this.browserApi.permissions.request({ origins: [pattern] });
    if (granted) {
      this.browserDeniedOrigins.delete(origin);
      this.browserRequiredOrigins.add(origin);
    } else {
      this.browserDeniedOrigins.add(origin);
    }
    await this.saveConsents();
    return granted;
  }

  async hasBrowserHostPermission(rawOrigin: string): Promise<boolean> {
    const origin = normalizeOrigin(rawOrigin);
    const pattern = originToHostPermissionPattern(origin);
    return await this.browserApi.permissions.contains({ origins: [pattern] });
  }

  async grantCdnAccess(
    rawOrigin: string,
    requestBrowserPermission = true,
  ): Promise<{ granted: boolean; reason?: string }> {
    const origin = normalizeOrigin(rawOrigin);
    if (requestBrowserPermission) {
      const browserGranted = await this.requestBrowserHostPermission(origin);
      if (!browserGranted) {
        this.consents.cdn[origin] = {
          origin,
          grantedAt: this.now(),
          revoked: true,
        };
        await this.saveConsents();
        return {
          granted: false,
          reason: `Host permission denied for CDN origin ${origin}. Original page preserved.`,
        };
      }
    } else {
      const browserGranted = await this.hasBrowserHostPermission(origin);
      if (!browserGranted) {
        return {
          granted: false,
          reason: `Browser host permission is missing for CDN origin ${origin}.`,
        };
      }
    }

    this.browserDeniedOrigins.delete(origin);
    this.browserRequiredOrigins.add(origin);
    this.consents.cdn[origin] = {
      origin,
      grantedAt: this.now(),
      revoked: false,
    };
    await this.saveConsents();
    return { granted: true };
  }

  async revokeCdnAccess(rawOrigin: string, removeBrowserPermission = false): Promise<void> {
    const origin = normalizeOrigin(rawOrigin);
    this.consents.cdn[origin] = {
      origin,
      grantedAt: this.now(),
      revoked: true,
    };
    await this.saveConsents();
    if (removeBrowserPermission) {
      const pattern = originToHostPermissionPattern(origin);
      await this.browserApi.permissions.remove({ origins: [pattern] });
      this.browserDeniedOrigins.add(origin);
      await this.saveConsents();
    }
  }

  async hasCdnAccess(rawOrigin: string): Promise<{
    allowed: boolean;
    browserGranted: boolean;
    consentGranted: boolean;
    reason?: string;
  }> {
    const origin = normalizeOrigin(rawOrigin);
    const browserGranted = await this.hasBrowserHostPermission(origin);
    const record = this.consents.cdn[origin];
    const consentGranted = Boolean(record && !record.revoked);

    if (!browserGranted) {
      return {
        allowed: false,
        browserGranted: false,
        consentGranted,
        reason: `Browser host permission is not granted for CDN ${origin}.`,
      };
    }
    if (!consentGranted) {
      return {
        allowed: false,
        browserGranted: true,
        consentGranted: false,
        reason: `Manglify CDN consent is not granted or was revoked for ${origin}.`,
      };
    }
    return { allowed: true, browserGranted: true, consentGranted: true };
  }

  async setWorkerConfig(
    config: WorkerConfig,
    requestBrowserPermission = false,
  ): Promise<{ consentGranted: boolean; originChanged: boolean }> {
    const prevOrigin = (() => {
      try {
        return normalizeOrigin(this.settings.worker.baseUrl);
      } catch {
        return "";
      }
    })();
    const nextOrigin = normalizeOrigin(config.baseUrl);
    const originChanged = prevOrigin !== "" && prevOrigin !== nextOrigin;
    const hadPriorConsent = this.consents.workerGranted;

    if (originChanged) {
      this.workerTokens.delete(prevOrigin);
      this.consents.workerGranted = false;
    }

    let consentGranted = originChanged && hadPriorConsent ? false : config.consentGranted;
    if (requestBrowserPermission && consentGranted) {
      const ok = await this.requestBrowserHostPermission(nextOrigin);
      if (!ok) {
        consentGranted = false;
      }
    }

    this.settings.worker = {
      ...config,
      options: { ...config.options },
      consentGranted,
    };
    this.consents.workerGranted = consentGranted;

    await this.saveSettings();
    await this.saveConsents();
    await this.syncRememberedCredentials();
    return { consentGranted, originChanged };
  }

  async setWorkerConsent(granted: boolean, requestBrowserPermission = false): Promise<boolean> {
    const origin = this.getWorkerOrigin();
    let effective = granted;
    if (effective && requestBrowserPermission) {
      const ok = await this.requestBrowserHostPermission(origin);
      if (!ok) {
        effective = false;
      }
    }
    this.consents.workerGranted = effective;
    this.settings.worker.consentGranted = effective;
    await this.saveConsents();
    await this.saveSettings();
    return effective;
  }

  async revokeWorkerAccess(removeBrowserPermission = false): Promise<void> {
    const origin = this.getWorkerOrigin();
    this.consents.workerGranted = false;
    this.settings.worker.consentGranted = false;
    await this.saveConsents();
    await this.saveSettings();
    if (removeBrowserPermission) {
      await this.browserApi.permissions.remove({
        origins: [originToHostPermissionPattern(origin)],
      });
      this.browserDeniedOrigins.add(origin);
      await this.saveConsents();
    }
  }

  async setWorkerToken(rawOrigin: string, token: string): Promise<void> {
    const origin = normalizeOrigin(rawOrigin);
    const trimmed = token.trim();
    if (!trimmed) {
      this.workerTokens.delete(origin);
    } else {
      this.workerTokens.set(origin, trimmed);
    }
    await this.syncRememberedCredentials();
  }

  hasWorkerToken(rawOrigin: string): boolean {
    const origin = normalizeOrigin(rawOrigin);
    return (this.workerTokens.get(origin)?.length ?? 0) > 0;
  }

  getWorkerToken(rawOrigin: string): string | null {
    const origin = normalizeOrigin(rawOrigin);
    return this.workerTokens.get(origin) ?? null;
  }

  async setProviderConfig(
    config: ProviderConfig,
  ): Promise<{ originChanged: boolean; priorConsentCleared: boolean }> {
    const prev = this.settings.providers[config.id];
    const nextOrigin = resolveProviderUrls(config.baseUrl, config.endpointOverrides).origin;
    let prevOrigin = "";
    if (prev) {
      try {
        prevOrigin = resolveProviderUrls(prev.baseUrl, prev.endpointOverrides).origin;
      } catch {
        prevOrigin = "";
      }
    }

    const originChanged = prevOrigin !== "" && prevOrigin !== nextOrigin;
    let priorConsentCleared = false;

    if (originChanged) {
      // Origin change clears prior key binding and prior consent
      this.providerCredentials.clear(config.id);
      if (this.consents.providers[config.id]) {
        delete this.consents.providers[config.id];
        priorConsentCleared = true;
      }
    }

    this.settings.providers[config.id] = {
      ...config,
      revision: Math.max(config.revision, (prev?.revision ?? 0) + (originChanged ? 1 : 0)),
    };

    await this.saveSettings();
    if (priorConsentCleared) {
      await this.saveConsents();
    }
    await this.syncRememberedCredentials();
    return { originChanged, priorConsentCleared };
  }

  async setProviderConsent(
    providerId: string,
    options: {
      allowVision: boolean;
      revoked: boolean;
      allowFallbackFromProviderId?: string | undefined;
      fallbackTriggers?: ConsentGrant["fallbackTriggers"] | undefined;
      grantedAt?: number | undefined;
      requestBrowserPermission?: boolean | undefined;
    },
  ): Promise<ConsentGrant> {
    const provider = this.settings.providers[providerId];
    if (!provider) {
      throw new Error(`Unknown provider "${providerId}".`);
    }
    const origin = resolveProviderUrls(provider.baseUrl, provider.endpointOverrides).origin;
    let revoked = options.revoked;

    if (!revoked && options.requestBrowserPermission) {
      const ok = await this.requestBrowserHostPermission(origin);
      if (!ok) {
        revoked = true;
      }
    }

    const grant: ConsentGrant = {
      providerId,
      origin,
      route: provider.route,
      allowVision: options.allowVision,
      revoked,
      grantedAt: options.grantedAt ?? this.now(),
      ...(options.allowFallbackFromProviderId !== undefined
        ? { allowFallbackFromProviderId: options.allowFallbackFromProviderId }
        : {}),
      ...(options.fallbackTriggers !== undefined
        ? { fallbackTriggers: [...options.fallbackTriggers] }
        : {}),
    };
    this.consents.providers[providerId] = grant;
    await this.saveConsents();
    return grant;
  }

  async revokeProviderAccess(providerId: string, removeBrowserPermission = false): Promise<void> {
    const provider = this.settings.providers[providerId];
    const existing = this.consents.providers[providerId];
    if (existing) {
      this.consents.providers[providerId] = { ...existing, revoked: true };
      await this.saveConsents();
    }
    if (removeBrowserPermission && provider) {
      const origin = resolveProviderUrls(provider.baseUrl, provider.endpointOverrides).origin;
      await this.browserApi.permissions.remove({
        origins: [originToHostPermissionPattern(origin)],
      });
      this.browserDeniedOrigins.add(origin);
      await this.saveConsents();
    }
  }

  async setProviderCredential(
    providerId: string,
    rawOrigin: string,
    apiKey: string,
  ): Promise<void> {
    const origin = normalizeOrigin(rawOrigin);
    this.providerCredentials.set(providerId, origin, apiKey);
    await this.syncRememberedCredentials();
  }

  async setRememberCredentials(enabled: boolean, riskAcknowledged: boolean): Promise<void> {
    if (enabled && !riskAcknowledged) {
      throw new Error("Local credential persistence requires acknowledging local storage risk.");
    }
    this.settings.rememberCredentials = enabled;
    await this.saveSettings();
    await this.syncRememberedCredentials();
  }

  async approvePairingOrigin(rawOrigin: string, deviceLabel = "Paired PC"): Promise<void> {
    const origin = normalizeOrigin(rawOrigin);
    const parsed = new URL(origin);
    if (!isLoopbackHostname(parsed.hostname) && parsed.protocol !== "https:") {
      throw new Error("Remote paired PC routes must use HTTPS.");
    }
    this.consents.pairings[origin] = {
      origin,
      deviceLabel: deviceLabel.trim() || "Paired PC",
      approvedAt: this.now(),
      revoked: false,
    };
    await this.saveConsents();
  }

  async revokePairingOrigin(rawOrigin: string): Promise<void> {
    const origin = normalizeOrigin(rawOrigin);
    const existing = this.consents.pairings[origin];
    if (existing) {
      this.consents.pairings[origin] = { ...existing, revoked: true };
    }
    this.workerTokens.delete(origin);

    let settingsChanged = false;
    if (this.settings.worker.route === "paired") {
      try {
        if (normalizeOrigin(this.settings.worker.baseUrl) === origin) {
          this.settings.worker = {
            ...this.settings.worker,
            consentGranted: false,
          };
          this.consents.workerGranted = false;
          settingsChanged = true;
        }
      } catch {
        // Ignore invalid worker URL during revocation cleanup
      }
    }

    for (const [providerId, cfg] of Object.entries(this.settings.providers)) {
      if (cfg.route !== "paired") {
        continue;
      }
      try {
        const providerOrigin = resolveProviderUrls(cfg.baseUrl, cfg.endpointOverrides).origin;
        if (providerOrigin !== origin) {
          continue;
        }
        this.providerCredentials.clear(providerId);
        const existingConsent = this.consents.providers[providerId];
        if (existingConsent) {
          this.consents.providers[providerId] = { ...existingConsent, revoked: true };
        }
      } catch {
        // Ignore invalid provider URL during revocation cleanup
      }
    }

    if (settingsChanged) {
      await this.saveSettings();
    }
    await this.saveConsents();
    await this.syncRememberedCredentials();
  }

  isPairingApproved(rawOrigin: string): boolean {
    const origin = normalizeOrigin(rawOrigin);
    const entry = this.consents.pairings[origin];
    return Boolean(entry && !entry.revoked);
  }

  async onBrowserPermissionsRemoved(origins: readonly string[]): Promise<void> {
    const removedPatterns = new Set(origins);
    let consentsChanged = false;

    for (const [cdnOrigin, rec] of Object.entries(this.consents.cdn)) {
      if (
        removedPatterns.has(originToHostPermissionPattern(cdnOrigin)) ||
        removedPatterns.has(`${cdnOrigin}/*`)
      ) {
        this.consents.cdn[cdnOrigin] = { ...rec, revoked: true };
        this.browserDeniedOrigins.add(cdnOrigin);
        consentsChanged = true;
      }
    }

    try {
      const workerOrigin = this.getWorkerOrigin();
      if (
        removedPatterns.has(originToHostPermissionPattern(workerOrigin)) ||
        removedPatterns.has(`${workerOrigin}/*`)
      ) {
        this.consents.workerGranted = false;
        this.settings.worker.consentGranted = false;
        this.browserDeniedOrigins.add(workerOrigin);
        consentsChanged = true;
        await this.saveSettings();
      }
    } catch {
      // Ignore malformed URL
    }

    for (const [providerId, provider] of Object.entries(this.settings.providers)) {
      try {
        const origin = resolveProviderUrls(provider.baseUrl, provider.endpointOverrides).origin;
        if (
          removedPatterns.has(originToHostPermissionPattern(origin)) ||
          removedPatterns.has(`${origin}/*`)
        ) {
          const existing = this.consents.providers[providerId];
          if (existing) {
            this.consents.providers[providerId] = { ...existing, revoked: true };
            consentsChanged = true;
          }
          this.browserDeniedOrigins.add(origin);
        }
      } catch {
        // Ignore malformed URL
      }
    }

    if (consentsChanged) {
      await this.saveConsents();
    }
  }

  async verifyWorkerAccess(
    network: NetworkMode,
  ): Promise<{ origin: string; authToken: string | null }> {
    const worker = this.getWorkerConfig();
    const policy = resolveOcrWorkerPolicy(worker, network, "ocr");
    if (this.browserDeniedOrigins.has(policy.origin)) {
      throw new WorkerPolicyError(
        "permission_revoked",
        `Browser permission denied for worker ${policy.origin}.`,
      );
    }
    if (this.browserRequiredOrigins.has(policy.origin)) {
      const stillGranted = await this.hasBrowserHostPermission(policy.origin);
      if (!stillGranted) {
        throw new WorkerPolicyError(
          "permission_revoked",
          `Browser permission revoked for worker ${policy.origin}.`,
        );
      }
    }
    if (worker.route === "paired") {
      if (!this.isPairingApproved(policy.origin)) {
        throw new WorkerPolicyError(
          "pairing_required",
          `Paired worker origin ${policy.origin} is not explicitly paired/approved.`,
        );
      }
      const token = this.getWorkerToken(policy.origin);
      if (!token) {
        throw new WorkerPolicyError(
          "pairing_auth_required",
          `Paired worker ${policy.origin} requires an authentication token.`,
        );
      }
      return { origin: policy.origin, authToken: token };
    }

    return { origin: policy.origin, authToken: this.getWorkerToken(policy.origin) };
  }

  verifyPairedProviderAccess(provider: ProviderConfig): void {
    if (provider.route !== "paired") {
      return;
    }
    const urls = resolveProviderUrls(provider.baseUrl, provider.endpointOverrides);
    if (!this.isPairingApproved(urls.origin)) {
      throw new Error(`Paired provider origin "${urls.origin}" is not explicitly paired/approved.`);
    }
    const key = this.providerCredentials.get(provider.id, urls.origin);
    if (!key) {
      throw new Error(`Paired provider "${provider.id}" requires an authentication token.`);
    }
  }

  createGuardedFetch(
    role: "cdn" | "same_origin" | "worker" | "provider",
    expectedOrigin: string,
    options: {
      providerId?: string | undefined;
      route?: ProviderRoute | undefined;
      operation?: "ocr" | "health" | undefined;
      maxResponseBytes?: number | undefined;
      baseFetch?: FetchLike | undefined;
    } = {},
  ): FetchLike {
    const normalizedExpected = normalizeOrigin(expectedOrigin);
    const maxBytes = options.maxResponseBytes ?? DEFAULT_MAX_IMAGE_RESPONSE_BYTES;
    const baseFetch = options.baseFetch ?? globalThis.fetch.bind(globalThis);
    const workerOp = options.operation ?? "ocr";

    return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      if (init?.signal?.aborted) {
        throw new DOMException("Aborted prior to guarded fetch.", "AbortError");
      }

      const rawUrl =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const parsed = validateRegisteredImageUrl(rawUrl);

      if (parsed.origin !== normalizedExpected) {
        throw new Error(
          `Destination origin "${parsed.origin}" mismatched expected "${normalizedExpected}".`,
        );
      }

      if (this.browserDeniedOrigins.has(normalizedExpected)) {
        throw new Error(`Browser permission for "${normalizedExpected}" was denied or revoked.`);
      }

      if (role === "cdn") {
        const cdnCheck = await this.hasCdnAccess(normalizedExpected);
        if (!cdnCheck.allowed) {
          throw new Error(cdnCheck.reason ?? `CDN access denied for ${normalizedExpected}.`);
        }
      } else if (role === "worker") {
        if (workerOp === "ocr") {
          if (!this.consents.workerGranted) {
            throw new Error(`Worker consent revoked or missing for ${normalizedExpected}.`);
          }
          await this.verifyWorkerAccess(this.settings.network);
        } else {
          const worker = this.getWorkerConfig();
          resolveOcrWorkerPolicy(worker, this.settings.network, "health");
          if (worker.route === "paired" && !this.isPairingApproved(normalizedExpected)) {
            throw new Error(
              `Paired worker origin ${normalizedExpected} is not explicitly paired/approved.`,
            );
          }
        }
      } else if (role === "provider") {
        const providerId = options.providerId;
        if (!providerId) {
          throw new Error("Guarded provider fetch requires providerId.");
        }
        const grant = this.consents.providers[providerId];
        if (!grant || grant.revoked || grant.origin !== normalizedExpected) {
          throw new Error(`Provider consent revoked or origin mismatch for "${providerId}".`);
        }
        const provider = this.settings.providers[providerId];
        if (!provider) {
          throw new Error(`Provider "${providerId}" not found.`);
        }
        if (
          this.settings.network === "local-only" &&
          (!isLoopbackHostname(parsed.hostname) || provider.route !== "loopback")
        ) {
          throw new Error(`Network mode "local-only" blocks "${normalizedExpected}".`);
        }
        if (this.settings.network === "paired" && provider.route === "cloud") {
          throw new Error(`Network mode "paired" blocks cloud provider "${providerId}".`);
        }
        this.verifyPairedProviderAccess(provider);
        if (this.browserRequiredOrigins.has(normalizedExpected)) {
          const ok = await this.hasBrowserHostPermission(normalizedExpected);
          if (!ok) {
            throw new Error(`Browser host permission revoked for provider ${normalizedExpected}.`);
          }
        }
      }

      const response = await baseFetch(parsed.toString(), {
        ...init,
        credentials: "omit",
        redirect: "error",
      });

      if (response.status >= 300 && response.status < 400) {
        throw new Error(
          `Redirect response (${response.status}) rejected for "${normalizedExpected}".`,
        );
      }

      if ((role === "cdn" || role === "same_origin") && response.ok) {
        return await readBoundedImageResponse(response, maxBytes);
      }

      return response;
    };
  }

  async clearCredentials(): Promise<void> {
    this.providerCredentials.clear();
    this.workerTokens.clear();
    await this.browserApi.storage.remove(STORAGE_CREDENTIALS_KEY);
  }

  async clearAllConsentsAndPrefs(): Promise<void> {
    await this.clearCredentials();
    this.browserRequiredOrigins.clear();
    this.browserDeniedOrigins.clear();
    this.consents = {
      version: 1,
      workerGranted: false,
      providers: {},
      cdn: {},
      pairings: {},
    };
    this.settings = createDefaultSettings();
    this.sitePreferences = {};
    this.glossaries = [];
    this.readingHistory = createDefaultLocalHistoryState();
    this.chapterMetrics = {};
    this.pendingSuggestions = [];
    await this.browserApi.storage.remove([
      STORAGE_SETTINGS_KEY,
      STORAGE_CONSENTS_KEY,
      STORAGE_SITE_PREFS_KEY,
      STORAGE_CREDENTIALS_KEY,
      STORAGE_GLOSSARIES_KEY,
      STORAGE_HISTORY_KEY,
      STORAGE_METRICS_KEY,
    ]);
  }

  getSanitizedSnapshot(): SanitizedExtensionSettingsSnapshot {
    const providers: Record<string, SanitizedProviderSummary> = {};
    for (const [id, cfg] of Object.entries(this.settings.providers)) {
      let origin = "";
      try {
        origin = resolveProviderUrls(cfg.baseUrl, cfg.endpointOverrides).origin;
      } catch {
        origin = "";
      }
      providers[id] = {
        ...cfg,
        origin,
        hasCredential: origin ? this.providerCredentials.get(id, origin) !== null : false,
      };
    }

    let workerOrigin = "";
    try {
      workerOrigin = this.getWorkerOrigin();
    } catch {
      workerOrigin = "";
    }

    return {
      version: 1,
      network: this.settings.network,
      quality: this.settings.quality,
      prompt: this.settings.prompt,
      translationEngine: this.getTranslationEngine(),
      primaryProviderId: this.settings.primaryProviderId,
      ...(this.settings.fallbackProviderId !== undefined
        ? { fallbackProviderId: this.settings.fallbackProviderId }
        : {}),
      rememberCredentials: this.settings.rememberCredentials,
      cacheEnabled: this.settings.cacheEnabled,
      historyEnabled: this.readingHistory.enabled,
      glossariesCount: this.glossaries.length,
      worker: {
        ...this.settings.worker,
        options: { ...this.settings.worker.options },
        consentGranted: this.consents.workerGranted,
        origin: workerOrigin,
        hasToken: workerOrigin ? this.hasWorkerToken(workerOrigin) : false,
      },
      providers,
      consents: {
        workerGranted: this.consents.workerGranted,
        providers: structuredClone(this.consents.providers),
        cdn: structuredClone(this.consents.cdn),
        pairings: structuredClone(this.consents.pairings),
      },
      sitePreferences: structuredClone(this.sitePreferences),
    };
  }

  exportSanitizedSettings(): string {
    return exportRedactedTransferPayload({
      settings: {
        primaryProviderId: this.settings.primaryProviderId,
        ...(this.settings.fallbackProviderId !== undefined
          ? { fallbackProviderId: this.settings.fallbackProviderId }
          : {}),
        network: this.settings.network,
        quality: this.settings.quality,
        prompt: this.settings.prompt,
        cacheEnabled: this.settings.cacheEnabled,
      },
      worker: {
        baseUrl: this.settings.worker.baseUrl,
        route: this.settings.worker.route,
        pipelineVersion: this.settings.worker.pipelineVersion,
        options: { ...this.settings.worker.options },
      },
      providers: this.settings.providers,
      glossaries: this.glossaries,
    });
  }

  reviewTransferImport(rawJson: string): ParsedTransferReview {
    return parseAndReviewTransferPayload(rawJson);
  }

  async applyReviewedTransfer(
    reviewed: ParsedTransferReview,
    explicitUserConfirmed: boolean,
  ): Promise<{ importedGlossaries: SeriesGlossary[] }> {
    if (!explicitUserConfirmed) {
      throw new Error(
        "Transfer import requires explicit user confirmation after reviewing destinations.",
      );
    }

    const { payload } = reviewed;
    this.settings.network = payload.settings.network;
    this.settings.quality = payload.settings.quality;
    this.settings.prompt = payload.settings.prompt;
    this.settings.primaryProviderId = payload.settings.primaryProviderId;
    this.settings.fallbackProviderId = payload.settings.fallbackProviderId;
    if (payload.settings.cacheEnabled !== undefined) {
      this.settings.cacheEnabled = payload.settings.cacheEnabled;
    }

    if (payload.worker) {
      normalizeOrigin(payload.worker.baseUrl);
      await this.setWorkerConfig(
        {
          baseUrl: payload.worker.baseUrl,
          route: payload.worker.route,
          pipelineVersion: payload.worker.pipelineVersion,
          options: { ...payload.worker.options },
          consentGranted: false,
        },
        false,
      );
    }

    for (const [id, cfg] of Object.entries(payload.providers)) {
      resolveProviderUrls(cfg.baseUrl, cfg.endpointOverrides);
      await this.setProviderConfig({ ...cfg, id });
    }

    for (const glossary of payload.glossaries) {
      await this.saveGlossary(glossary);
    }

    this.consents.workerGranted = false;
    this.consents.providers = {};
    this.consents.pairings = {};
    this.settings.worker.consentGranted = false;

    await this.saveSettings();
    await this.saveConsents();
    return { importedGlossaries: structuredClone(payload.glossaries) };
  }

  getGlossaries(): SeriesGlossary[] {
    return structuredClone(this.glossaries);
  }

  async saveGlossary(glossary: SeriesGlossary): Promise<SeriesGlossary[]> {
    const cleanTerms = glossary.terms
      .map((t) => ({
        source: t.source.trim(),
        target: t.target.trim(),
        ...(t.notes !== undefined && t.notes.trim().length > 0 ? { notes: t.notes.trim() } : {}),
      }))
      .filter((t) => t.source.length > 0 && t.target.length > 0);
    const normalized: SeriesGlossary = {
      seriesId: glossary.seriesId.trim() || "default",
      terms: cleanTerms,
      ...(glossary.tone !== undefined && glossary.tone.trim().length > 0
        ? { tone: glossary.tone.trim() }
        : {}),
    };
    const next = this.glossaries.filter((g) => g.seriesId !== normalized.seriesId);
    next.push(normalized);
    this.glossaries = next;
    await this.browserApi.storage.set({ [STORAGE_GLOSSARIES_KEY]: this.glossaries });
    return this.getGlossaries();
  }

  async deleteGlossary(seriesId: string): Promise<SeriesGlossary[]> {
    this.glossaries = this.glossaries.filter((g) => g.seriesId !== seriesId);
    await this.browserApi.storage.set({ [STORAGE_GLOSSARIES_KEY]: this.glossaries });
    return this.getGlossaries();
  }

  extractLocalNameSuggestions(
    seriesId: string,
    lines: readonly { sourceText: string; translatedText?: string | undefined }[],
  ): ReviewedNameSuggestion[] {
    const cleanSeries = seriesId.trim() || "default";
    const existingGlossary: SeriesGlossary = this.glossaries.find(
      (g) => g.seriesId === cleanSeries,
    ) ?? {
      seriesId: cleanSeries,
      terms: [],
    };
    this.pendingSuggestionSeriesId = cleanSeries;
    this.pendingSuggestions = extractLocalNameSuggestions(lines, existingGlossary);
    return structuredClone(this.pendingSuggestions);
  }

  getPendingSuggestions(): ReviewedNameSuggestion[] {
    return structuredClone(this.pendingSuggestions);
  }

  async reviewNameSuggestion(
    suggestionId: string,
    decision: "accept" | "reject",
    editedTarget?: string,
  ): Promise<{
    suggestions: ReviewedNameSuggestion[];
    glossaries: SeriesGlossary[];
  }> {
    const reviewed = reviewNameSuggestion(
      this.pendingSuggestions,
      suggestionId,
      decision,
      editedTarget,
    );
    this.pendingSuggestions = reviewed.updatedSuggestions;
    if (reviewed.acceptedSuggestion) {
      const seriesId = this.pendingSuggestionSeriesId || "default";
      const existing: SeriesGlossary = this.glossaries.find((g) => g.seriesId === seriesId) ?? {
        seriesId,
        terms: [],
      };
      const updatedGlossary = applyAcceptedSuggestionToGlossary(
        existing,
        reviewed.acceptedSuggestion,
      );
      await this.saveGlossary(updatedGlossary);
    }
    return {
      suggestions: this.getPendingSuggestions(),
      glossaries: this.getGlossaries(),
    };
  }

  async setHistoryEnabled(enabled: boolean): Promise<boolean> {
    this.readingHistory = setLocalHistoryEnabled(this.readingHistory, enabled);
    await this.browserApi.storage.set({ [STORAGE_HISTORY_KEY]: this.readingHistory });
    return this.readingHistory.enabled;
  }

  getHistoryEnabled(): boolean {
    return this.readingHistory.enabled;
  }

  async recordReadingHistory(input: {
    seriesId: string;
    chapterLabel: string;
    pageIndex: number;
  }): Promise<void> {
    if (!this.readingHistory.enabled) {
      return;
    }
    this.readingHistory = appendLocalHistoryEntry(this.readingHistory, {
      seriesId: input.seriesId,
      chapterLabel: input.chapterLabel,
      pageIndex: input.pageIndex,
      updatedAt: new Date(this.now()).toISOString(),
    });
    await this.browserApi.storage.set({ [STORAGE_HISTORY_KEY]: this.readingHistory });
  }

  getReadingHistory(): LocalReadingHistoryEntry[] {
    return structuredClone(this.readingHistory.entries);
  }

  async clearReadingHistory(): Promise<void> {
    this.readingHistory = clearLocalHistory(this.readingHistory);
    await this.browserApi.storage.set({ [STORAGE_HISTORY_KEY]: this.readingHistory });
  }

  async recordChapterMetricSample(sample: Omit<PageMetricsSample, "nowIso">): Promise<void> {
    this.chapterMetrics = recordPageSampleToChapterMetrics(this.chapterMetrics, {
      ...sample,
      nowIso: new Date(this.now()).toISOString(),
    });
    await this.browserApi.storage.set({ [STORAGE_METRICS_KEY]: this.chapterMetrics });
  }

  getChapterMetrics(): Record<string, ChapterMetricsRecord> {
    return structuredClone(this.chapterMetrics);
  }

  async clearChapterMetrics(chapterId?: string): Promise<void> {
    this.chapterMetrics = resetChapterMetrics(this.chapterMetrics, chapterId);
    if (Object.keys(this.chapterMetrics).length === 0) {
      await this.browserApi.storage.remove(STORAGE_METRICS_KEY);
    } else {
      await this.browserApi.storage.set({ [STORAGE_METRICS_KEY]: this.chapterMetrics });
    }
  }

  async importSanitizedSettings(rawJson: string): Promise<void> {
    const parsed = JSON.parse(rawJson) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || parsed.version !== 1) {
      throw new Error("Unsupported settings transfer payload.");
    }

    if (parsed.kind === "manglify-settings-transfer") {
      const reviewed = this.reviewTransferImport(rawJson);
      await this.applyReviewedTransfer(reviewed, true);
      return;
    }

    // Recursively reject secret, credential, custom header, or pre-approved consent fields
    assertNoForbiddenImportKeys(parsed);

    const nextNetwork = parsed.network;
    if (nextNetwork === "local-only" || nextNetwork === "paired" || nextNetwork === "online") {
      this.settings.network = nextNetwork;
    }
    if (
      parsed.quality === "speed" ||
      parsed.quality === "balanced" ||
      parsed.quality === "quality"
    ) {
      this.settings.quality = parsed.quality;
    }
    if (typeof parsed.prompt === "string" && parsed.prompt.trim().length > 0) {
      this.settings.prompt = parsed.prompt;
    }
    if (typeof parsed.primaryProviderId === "string") {
      this.settings.primaryProviderId = parsed.primaryProviderId;
    }
    if (typeof parsed.cacheEnabled === "boolean") {
      this.settings.cacheEnabled = parsed.cacheEnabled;
    }

    if (parsed.worker && typeof parsed.worker === "object") {
      const w = parsed.worker as Partial<WorkerConfig>;
      if (typeof w.baseUrl === "string") {
        normalizeOrigin(w.baseUrl);
        await this.setWorkerConfig(
          {
            baseUrl: w.baseUrl,
            route: w.route === "paired" || w.route === "cloud" ? w.route : "loopback",
            pipelineVersion: typeof w.pipelineVersion === "string" ? w.pipelineVersion : "2.0.0",
            options: {
              sourceLang:
                w.options?.sourceLang === "ja" ||
                w.options?.sourceLang === "ko" ||
                w.options?.sourceLang === "zh" ||
                w.options?.sourceLang === "auto"
                  ? w.options.sourceLang
                  : this.settings.worker.options.sourceLang,
              readingDirection:
                w.options?.readingDirection === "rtl" ||
                w.options?.readingDirection === "ltr" ||
                w.options?.readingDirection === "vertical-strip"
                  ? w.options.readingDirection
                  : this.settings.worker.options.readingDirection,
              cleaning:
                w.options?.cleaning === "none" ||
                w.options?.cleaning === "solid" ||
                w.options?.cleaning === "inpaint"
                  ? w.options.cleaning
                  : this.settings.worker.options.cleaning,
            },
            consentGranted: false,
          },
          false,
        );
      }
    }

    if (parsed.providers && typeof parsed.providers === "object") {
      for (const [id, rawProvider] of Object.entries(
        parsed.providers as Record<string, Partial<ProviderConfig>>,
      )) {
        if (!rawProvider || typeof rawProvider.baseUrl !== "string") continue;
        // Reject embedded credentials or invalid URLs before saving
        resolveProviderUrls(rawProvider.baseUrl, rawProvider.endpointOverrides);
        const existing = this.settings.providers[id];
        const safeConfig: ProviderConfig = {
          id,
          revision:
            typeof rawProvider.revision === "number" && Number.isFinite(rawProvider.revision)
              ? Math.max(1, Math.round(rawProvider.revision))
              : (existing?.revision ?? 0) + 1,
          baseUrl: rawProvider.baseUrl,
          model:
            typeof rawProvider.model === "string" ? rawProvider.model : (existing?.model ?? ""),
          route:
            rawProvider.route === "loopback" ||
            rawProvider.route === "paired" ||
            rawProvider.route === "cloud"
              ? rawProvider.route
              : (existing?.route ?? "loopback"),
          mode:
            rawProvider.mode === "vision" || rawProvider.mode === "text"
              ? rawProvider.mode
              : (existing?.mode ?? "text"),
          jsonMode:
            rawProvider.jsonMode === "off" ||
            rawProvider.jsonMode === "auto" ||
            rawProvider.jsonMode === "required"
              ? rawProvider.jsonMode
              : (existing?.jsonMode ?? "auto"),
          timeoutMs:
            typeof rawProvider.timeoutMs === "number" && Number.isFinite(rawProvider.timeoutMs)
              ? Math.max(1_000, Math.round(rawProvider.timeoutMs))
              : (existing?.timeoutMs ?? 30_000),
          maxConcurrency:
            typeof rawProvider.maxConcurrency === "number" &&
            Number.isFinite(rawProvider.maxConcurrency)
              ? Math.max(1, Math.min(8, Math.round(rawProvider.maxConcurrency)))
              : (existing?.maxConcurrency ?? 1),
          ...(typeof rawProvider.maxInputTokens === "number" &&
          Number.isFinite(rawProvider.maxInputTokens)
            ? { maxInputTokens: Math.round(rawProvider.maxInputTokens) }
            : {}),
          ...(typeof rawProvider.maxOutputTokens === "number" &&
          Number.isFinite(rawProvider.maxOutputTokens)
            ? { maxOutputTokens: Math.round(rawProvider.maxOutputTokens) }
            : {}),
          ...(typeof rawProvider.temperature === "number" &&
          Number.isFinite(rawProvider.temperature)
            ? { temperature: rawProvider.temperature }
            : {}),
        };
        await this.setProviderConfig(safeConfig);
      }
    }

    // Clear all consents on import so routes require fresh explicit user approval
    this.consents.workerGranted = false;
    this.consents.providers = {};
    this.consents.pairings = {};
    this.settings.worker.consentGranted = false;

    await this.saveSettings();
    await this.saveConsents();
  }
}
