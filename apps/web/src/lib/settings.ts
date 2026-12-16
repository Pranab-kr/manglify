import {
  type ConsentGrant,
  createOriginBoundCredentialStore,
  createProviderConfigFromPreset,
  DEFAULT_PROMPT_VERSION,
  DEFAULT_TRANSLATION_PROMPT,
  exportRedactedTransferPayload,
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
import type { OcrOptions, SeriesGlossary } from "@manglify/shared/contracts";
import { DEFAULT_SFX_PREFERENCE, type SfxPreference } from "@manglify/shared/layout";
import type { OcrWorkerConfig } from "@manglify/shared/pipeline";

export interface WebWorkerSettings {
  baseUrl: string;
  route: ProviderRoute;
  pipelineVersion: string;
  options: OcrOptions;
  consentGranted: boolean;
  timeoutMs: number;
}

export interface WebSettingsState {
  version: 1;
  network: NetworkMode;
  quality: QualityPresetName;
  prompt: string;
  promptVersion: string;
  primaryProviderId: string;
  fallbackProviderId?: string | undefined;
  cacheEnabled: boolean;
  rememberCredentials: boolean;
  allowSeamNeighbors: boolean;
  showSfx: boolean;
  sfxPreference: SfxPreference;
  worker: WebWorkerSettings;
  providers: Record<string, ProviderConfig>;
  consents: Record<string, ConsentGrant>;
}

export interface BlockedConnectionDiagnosis {
  blockedByMixedContent: boolean;
  isLocalTarget: boolean;
  targetOrigin: string;
  summary: string;
  actions: string[];
}

export const DEFAULT_WEB_WORKER_URL = "http://127.0.0.1:8000";
export const DEFAULT_OCR_PIPELINE_VERSION = "2.4.0";

export function inferRouteFromBaseUrl(rawUrl: string): ProviderRoute {
  try {
    const parsed = new URL(rawUrl.trim());
    if (isLoopbackHostname(parsed.hostname)) {
      return "loopback";
    }
  } catch {
    // Fall back to cloud for non-parseable URLs while typing
  }
  return "cloud";
}

function normalizeOriginSafe(rawUrl: string): string {
  const parsed = new URL(rawUrl.trim());
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Unsupported origin scheme "${parsed.protocol}".`);
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new Error("URL credentials are forbidden.");
  }
  return parsed.origin;
}

export function createDefaultWebSettingsState(): WebSettingsState {
  return {
    version: 1,
    network: "local-only",
    quality: "balanced",
    prompt: DEFAULT_TRANSLATION_PROMPT,
    promptVersion: DEFAULT_PROMPT_VERSION,
    primaryProviderId: "ollama",
    cacheEnabled: true,
    rememberCredentials: false,
    allowSeamNeighbors: true,
    showSfx: false,
    sfxPreference: DEFAULT_SFX_PREFERENCE,
    worker: {
      baseUrl: DEFAULT_WEB_WORKER_URL,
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
    providers: {
      ollama: createProviderConfigFromPreset("ollama"),
      lmstudio: createProviderConfigFromPreset("lmstudio"),
      openai: createProviderConfigFromPreset("openai"),
      openrouter: createProviderConfigFromPreset("openrouter"),
      deepseek: createProviderConfigFromPreset("deepseek"),
      gemini: createProviderConfigFromPreset("gemini"),
      custom: createProviderConfigFromPreset("custom"),
    },
    consents: {},
  };
}

export function diagnoseBlockedOriginOrMixedContent(params: {
  pageOrigin: string;
  targetUrl: string;
  error?: unknown;
}): BlockedConnectionDiagnosis {
  const { pageOrigin, targetUrl, error } = params;
  let parsedPage: URL | null = null;
  let parsedTarget: URL | null = null;
  try {
    parsedPage = new URL(pageOrigin);
  } catch {
    parsedPage = null;
  }
  try {
    parsedTarget = new URL(targetUrl.trim());
  } catch {
    parsedTarget = null;
  }

  const targetOrigin = parsedTarget ? parsedTarget.origin : targetUrl.trim();
  const isLoopback = parsedTarget ? isLoopbackHostname(parsedTarget.hostname) : false;
  const isHttpsPage = parsedPage?.protocol === "https:";
  const isHttpTarget = parsedTarget?.protocol === "http:";
  const blockedByMixedContent = Boolean(isHttpsPage && isHttpTarget);

  const rawMessage = error instanceof Error ? error.message : String(error ?? "");

  if (blockedByMixedContent) {
    return {
      blockedByMixedContent: true,
      isLocalTarget: isLoopback,
      targetOrigin,
      summary: `Your browser blocked connecting from this HTTPS page to an HTTP address (${targetOrigin}).`,
      actions: [
        `Use an HTTPS endpoint for ${targetOrigin}.`,
        "Or use the paired Manglify browser extension, which can connect directly to local services.",
        "Or run Manglify as a same-machine local reader at http://127.0.0.1:3000.",
      ],
    };
  }

  return {
    blockedByMixedContent: false,
    isLocalTarget: isLoopback,
    targetOrigin,
    summary: `Could not connect to ${targetOrigin}${rawMessage ? ` (${rawMessage})` : ""}.`,
    actions: isLoopback
      ? [
          `Make sure the local service at ${targetOrigin} is running.`,
          "Check that the port number matches your running OCR worker or local AI app.",
        ]
      : [
          `Check that ${targetOrigin} is reachable and your API URL and key are correct.`,
          "Make sure your API provider supports OpenAI-compatible chat completions.",
        ],
  };
}

export class WebSettingsManager {
  private state: WebSettingsState;
  private readonly credentials: OriginBoundCredentialStore = createOriginBoundCredentialStore();
  private readonly workerTokens = new Map<string, string>();
  private readonly now: () => number;

  constructor(initial?: WebSettingsState, now: () => number = Date.now) {
    this.state = initial ? structuredClone(initial) : createDefaultWebSettingsState();
    this.now = now;
  }

  getState(): WebSettingsState {
    return structuredClone(this.state);
  }

  replaceState(nextState: WebSettingsState): void {
    const cloned = structuredClone(nextState);
    const sfxPref = cloned.sfxPreference ?? (cloned.showSfx ? "caption" : DEFAULT_SFX_PREFERENCE);
    // Automatically upgrade legacy OCR cache keys so improved bubble segmentation takes effect
    const pipelineVersion =
      !cloned.worker.pipelineVersion ||
      cloned.worker.pipelineVersion === "2.0.0" ||
      cloned.worker.pipelineVersion === "2.1.0"
        ? DEFAULT_OCR_PIPELINE_VERSION
        : cloned.worker.pipelineVersion;

    // Migrate legacy 30s default timeout and strict jsonMode on custom third-party URLs
    const migratedProviders: Record<string, ProviderConfig> = {};
    for (const [id, cfg] of Object.entries(cloned.providers)) {
      const presetDefault = PROVIDER_PRESETS.find((p) => p.id === id)?.baseUrl;
      const isCustomUrl = Boolean(presetDefault && cfg.baseUrl !== presetDefault);
      migratedProviders[id] = {
        ...cfg,
        timeoutMs: cfg.timeoutMs === 30_000 || cfg.timeoutMs === 60_000 ? 90_000 : cfg.timeoutMs,
        jsonMode: isCustomUrl && cfg.jsonMode === "required" ? "auto" : cfg.jsonMode,
      };
    }

    this.state = {
      ...cloned,
      worker: {
        ...cloned.worker,
        pipelineVersion,
      },
      providers: migratedProviders,
      sfxPreference: sfxPref,
      showSfx: sfxPref !== "preserve",
    };
  }

  getTranslationSettings(): TranslationSettings {
    return {
      primaryProviderId: this.state.primaryProviderId,
      ...(this.state.fallbackProviderId !== undefined
        ? { fallbackProviderId: this.state.fallbackProviderId }
        : {}),
      network: this.state.network,
      quality: this.state.quality,
      prompt: this.state.prompt,
      promptVersion: this.state.promptVersion,
    };
  }

  getOcrWorkerConfig(): OcrWorkerConfig {
    let origin = "";
    try {
      origin = normalizeOriginSafe(this.state.worker.baseUrl);
    } catch {
      origin = "";
    }
    return {
      baseUrl: this.state.worker.baseUrl,
      route: this.state.worker.route,
      pipelineVersion: this.state.worker.pipelineVersion,
      options: { ...this.state.worker.options },
      consentGranted: this.state.worker.consentGranted,
      timeoutMs: this.state.worker.timeoutMs,
      authToken: origin ? (this.workerTokens.get(origin) ?? null) : null,
    };
  }

  setNetworkMode(network: NetworkMode): void {
    this.state.network = network;
  }

  setQualityPreset(quality: QualityPresetName): void {
    this.state.quality = quality;
  }

  setPrompt(prompt: string): void {
    this.state.prompt = prompt;
  }

  setCacheEnabled(enabled: boolean): void {
    this.state.cacheEnabled = enabled;
  }

  setAllowSeamNeighbors(enabled: boolean): void {
    this.state.allowSeamNeighbors = enabled;
  }

  setShowSfx(enabled: boolean): void {
    this.state.showSfx = enabled;
    this.state.sfxPreference = enabled ? "caption" : "preserve";
  }

  setSfxPreference(preference: SfxPreference): void {
    this.state.sfxPreference = preference;
    this.state.showSfx = preference !== "preserve";
  }

  setPrimaryProviderId(providerId: string): void {
    this.state.primaryProviderId = providerId;
  }

  setFallbackProviderId(providerId: string | undefined): void {
    this.state.fallbackProviderId = providerId;
  }

  setWorkerConsent(granted: boolean): void {
    this.state.worker.consentGranted = granted;
  }

  updateWorkerConfig(patch: Partial<WebWorkerSettings>): { originChanged: boolean } {
    let prevOrigin = "";
    try {
      prevOrigin = normalizeOriginSafe(this.state.worker.baseUrl);
    } catch {
      prevOrigin = "";
    }

    const nextBaseUrl = patch.baseUrl ?? this.state.worker.baseUrl;
    const nextOrigin = normalizeOriginSafe(nextBaseUrl);
    const originChanged = prevOrigin !== "" && prevOrigin !== nextOrigin;

    if (originChanged) {
      this.workerTokens.delete(prevOrigin);
      this.state.worker.consentGranted = false;
    }

    this.state.worker = {
      ...this.state.worker,
      ...patch,
      baseUrl: nextBaseUrl,
      options: {
        ...this.state.worker.options,
        ...(patch.options ?? {}),
      },
      consentGranted: originChanged
        ? false
        : (patch.consentGranted ?? this.state.worker.consentGranted),
    };

    return { originChanged };
  }

  setWorkerToken(rawOrigin: string, token: string): void {
    const origin = normalizeOriginSafe(rawOrigin);
    const trimmed = token.trim();
    if (!trimmed) {
      this.workerTokens.delete(origin);
    } else {
      this.workerTokens.set(origin, trimmed);
    }
  }

  getWorkerToken(rawOrigin: string): string | null {
    const origin = normalizeOriginSafe(rawOrigin);
    return this.workerTokens.get(origin) ?? null;
  }

  updateProviderConfig(config: ProviderConfig): {
    originChanged: boolean;
    priorConsentCleared: boolean;
  } {
    const prev = this.state.providers[config.id];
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
      // Origin change clears prior key binding and prior consent immediately
      this.credentials.clear(config.id);
      if (this.state.consents[config.id]) {
        delete this.state.consents[config.id];
        priorConsentCleared = true;
      }
    }

    this.state.providers[config.id] = {
      ...config,
      revision: Math.max(config.revision, (prev?.revision ?? 0) + (originChanged ? 1 : 0)),
    };

    return { originChanged, priorConsentCleared };
  }

  setProviderConsent(
    providerId: string,
    options: {
      allowVision: boolean;
      revoked: boolean;
      allowFallbackFromProviderId?: string | undefined;
      fallbackTriggers?: ConsentGrant["fallbackTriggers"] | undefined;
    },
  ): ConsentGrant {
    const provider = this.state.providers[providerId];
    if (!provider) {
      throw new Error(`Unknown provider "${providerId}".`);
    }
    const origin = resolveProviderUrls(provider.baseUrl, provider.endpointOverrides).origin;
    const grant: ConsentGrant = {
      providerId,
      origin,
      route: provider.route,
      allowVision: options.allowVision,
      revoked: options.revoked,
      grantedAt: this.now(),
      ...(options.allowFallbackFromProviderId !== undefined
        ? { allowFallbackFromProviderId: options.allowFallbackFromProviderId }
        : {}),
      ...(options.fallbackTriggers !== undefined
        ? { fallbackTriggers: [...options.fallbackTriggers] }
        : {}),
    };
    this.state.consents[providerId] = grant;
    return grant;
  }

  setProviderCredential(providerId: string, rawOrigin: string, apiKey: string): void {
    const origin = normalizeOriginSafe(rawOrigin);
    this.credentials.set(providerId, origin, apiKey);
  }

  resolveProviderCredential(providerId: string, rawOrigin: string): string | null {
    return this.credentials.get(providerId, rawOrigin);
  }

  hasProviderCredential(providerId: string): boolean {
    const cfg = this.state.providers[providerId];
    if (!cfg) return false;
    try {
      const origin = resolveProviderUrls(cfg.baseUrl, cfg.endpointOverrides).origin;
      return this.credentials.get(providerId, origin) !== null;
    } catch {
      return false;
    }
  }

  clearCredentials(): void {
    this.credentials.clear();
    this.workerTokens.clear();
  }

  clearAll(): void {
    this.clearCredentials();
    this.state = createDefaultWebSettingsState();
  }

  exportRedactedTransfer(glossaries: readonly SeriesGlossary[]): string {
    return exportRedactedTransferPayload({
      settings: {
        primaryProviderId: this.state.primaryProviderId,
        fallbackProviderId: this.state.fallbackProviderId,
        network: this.state.network,
        quality: this.state.quality,
        prompt: this.state.prompt,
        promptVersion: this.state.promptVersion,
        cacheEnabled: this.state.cacheEnabled,
      },
      worker: {
        baseUrl: this.state.worker.baseUrl,
        route: this.state.worker.route,
        pipelineVersion: this.state.worker.pipelineVersion,
        options: this.state.worker.options,
      },
      providers: this.state.providers,
      glossaries,
    });
  }

  reviewTransferImport(rawJson: string): ParsedTransferReview {
    return parseAndReviewTransferPayload(rawJson);
  }

  applyReviewedTransfer(
    reviewed: ParsedTransferReview,
    explicitUserConfirmed: boolean,
  ): { importedGlossaries: SeriesGlossary[] } {
    if (!explicitUserConfirmed) {
      throw new Error(
        "Transfer import requires explicit user confirmation after reviewing destinations.",
      );
    }

    const { payload } = reviewed;
    this.state.network = payload.settings.network;
    this.state.quality = payload.settings.quality;
    this.state.prompt = payload.settings.prompt;
    if (payload.settings.promptVersion) {
      this.state.promptVersion = payload.settings.promptVersion;
    }
    this.state.primaryProviderId = payload.settings.primaryProviderId;
    this.state.fallbackProviderId = payload.settings.fallbackProviderId;
    if (payload.settings.cacheEnabled !== undefined) {
      this.state.cacheEnabled = payload.settings.cacheEnabled;
    }

    if (payload.worker) {
      this.updateWorkerConfig({
        baseUrl: payload.worker.baseUrl,
        route: payload.worker.route,
        pipelineVersion: payload.worker.pipelineVersion,
        options: { ...payload.worker.options },
        consentGranted: false,
      });
    }

    for (const [id, cfg] of Object.entries(payload.providers)) {
      this.updateProviderConfig({
        id,
        revision: cfg.revision,
        baseUrl: cfg.baseUrl,
        model: cfg.model,
        route: cfg.route,
        mode: cfg.mode,
        jsonMode: cfg.jsonMode,
        timeoutMs: cfg.timeoutMs,
        maxConcurrency: cfg.maxConcurrency,
        ...(cfg.maxInputTokens !== undefined ? { maxInputTokens: cfg.maxInputTokens } : {}),
        ...(cfg.maxOutputTokens !== undefined ? { maxOutputTokens: cfg.maxOutputTokens } : {}),
        ...(cfg.temperature !== undefined ? { temperature: cfg.temperature } : {}),
        ...(cfg.optionalParameters !== undefined
          ? { optionalParameters: { ...cfg.optionalParameters } }
          : {}),
        ...(cfg.endpointOverrides !== undefined
          ? { endpointOverrides: { ...cfg.endpointOverrides } }
          : {}),
      });
    }

    // ALWAYS reset all consents on transfer import so every destination requires fresh user approval
    this.state.worker.consentGranted = false;
    this.state.consents = {};

    return {
      importedGlossaries: payload.glossaries.map((g) => structuredClone(g)),
    };
  }
}

export function createWebSettingsManager(initial?: WebSettingsState): WebSettingsManager {
  return new WebSettingsManager(initial);
}
