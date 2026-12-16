import type { TranslatePageResponse } from "../contracts/index.js";

export type ProviderRoute = "loopback" | "paired" | "cloud";
export type ProviderMode = "text" | "vision";
export type JsonMode = "off" | "auto" | "required";
export type NetworkMode = "local-only" | "paired" | "online";
export type QualityPresetName = "speed" | "balanced" | "quality";

export interface ProviderEndpointOverrides {
  modelsPath?: string | undefined;
  chatCompletionsPath?: string | undefined;
}

export interface ProviderConfig {
  id: string;
  revision: number;
  baseUrl: string;
  model: string;
  route: ProviderRoute;
  mode: ProviderMode;
  jsonMode: JsonMode;
  timeoutMs: number;
  maxConcurrency: number;
  maxInputTokens?: number | undefined;
  maxOutputTokens?: number | undefined;
  temperature?: number | undefined;
  optionalParameters?: Record<string, string | number | boolean> | undefined;
  endpointOverrides?: ProviderEndpointOverrides | undefined;
}

export type ProviderPreset = Pick<ProviderConfig, "baseUrl" | "mode"> & {
  id: string;
  name: string;
  route: ProviderRoute;
  defaultModel: string;
  jsonMode: JsonMode;
};

export interface QualityPreset {
  name: QualityPresetName;
  description: string;
  temperature: number;
  maxInputTokens: number;
  maxOutputTokens: number;
  contextWindowPages: number;
  jsonMode: JsonMode;
}

export interface TranslationSettings {
  primaryProviderId: string;
  fallbackProviderId?: string | undefined;
  network: NetworkMode;
  quality: QualityPresetName;
  prompt: string;
  promptVersion?: string | undefined;
}

export type FallbackTrigger = "rate_limit" | "unavailable" | "timeout" | "error";

export interface ConsentGrant {
  providerId: string;
  origin: string;
  route: ProviderRoute;
  allowVision: boolean;
  allowFallbackFromProviderId?: string | undefined;
  fallbackTriggers?: FallbackTrigger[] | undefined;
  revoked: boolean;
  grantedAt: number;
}

export interface CredentialLookupRequest {
  providerId: string;
  origin: string;
  revision: number;
  route: ProviderRoute;
}

export type CredentialResolver = (
  request: CredentialLookupRequest,
) => Promise<string | null | undefined> | string | null | undefined;

export type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

export interface VisionImageInput {
  mimeType: "image/png" | "image/jpeg" | "image/webp";
  base64: string;
}

export interface ProviderCooldownTracker {
  getCooldownUntil(origin: string): number;
  setCooldownUntil(origin: string, untilMs: number): void;
  clear(origin?: string): void;
}

export interface ProviderClientContext {
  network: NetworkMode;
  consents: ReadonlyMap<string, ConsentGrant> | readonly ConsentGrant[];
  resolveCredential: CredentialResolver;
  fetchImpl?: FetchLike | undefined;
  now?: (() => number) | undefined;
  sleep?: ((ms: number, signal?: AbortSignal) => Promise<void>) | undefined;
  cooldownTracker?: ProviderCooldownTracker | undefined;
  prompt?: string | undefined;
  promptVersion?: string | undefined;
  visionImage?: VisionImageInput | undefined;
  singleRegionMode?: boolean | undefined;
  signal?: AbortSignal | undefined;
}

export type CapabilityState = "verified" | "unknown" | "unsupported";

export interface ProviderCapabilities {
  origin: string;
  model: string;
  text: CapabilityState;
  imageInput: CapabilityState;
  structuredJson: CapabilityState;
  tokenLimits:
    | {
        maxInputTokens?: number | undefined;
        maxOutputTokens?: number | undefined;
      }
    | "unknown";
  optionalParameters: Record<string, CapabilityState>;
}

export type ProviderErrorCategory =
  | "auth"
  | "permission"
  | "network"
  | "timeout"
  | "rate_limit"
  | "invalid_output"
  | "refused"
  | "unavailable"
  | "aborted";

export interface FetchModelsResult {
  ok: boolean;
  origin: string;
  modelsUrl: string;
  models: string[];
  allowManualEntry: boolean;
  error?: string | undefined;
}

export interface SyntheticConnectionPreview {
  origin: string;
  endpointUrl: string;
  model: string;
  mode: ProviderMode;
  payload: Record<string, unknown>;
}

export interface TokenUsageEstimate {
  promptTokens?: number | undefined;
  completionTokens?: number | undefined;
  totalTokens?: number | undefined;
  costEstimate: "unavailable";
}

export interface TestConnectionOptions {
  previewOnly?: boolean | undefined;
  probeVision?: boolean | undefined;
  syntheticVisionImage?: VisionImageInput | undefined;
}

export interface TestConnectionResult {
  ok: boolean;
  origin: string;
  endpointUrl: string;
  model: string;
  preview: SyntheticConnectionPreview;
  capabilities: ProviderCapabilities;
  usage: TokenUsageEstimate;
  errorCategory?: ProviderErrorCategory | undefined;
  error?: string | undefined;
}

export interface TranslationDiagnostics {
  totalAttempts: number;
  batchCount: number;
  errorCategory?: ProviderErrorCategory | undefined;
  httpStatus?: number | undefined;
  retryAfterMs?: number | undefined;
  permanentFailure?: boolean | undefined;
  unknownIds: string[];
  duplicateIds: string[];
  emptyLineIds: string[];
  truncatedResponses: number;
  strippedOptionalParameters: string[];
  requiresGeometryReview: boolean;
  usage: TokenUsageEstimate;
}

export interface TranslatePageDiagnosticsResult {
  response: TranslatePageResponse;
  diagnostics: TranslationDiagnostics;
}

export interface ChatMessageTextPart {
  type: "text";
  text: string;
}

export interface ChatMessageImagePart {
  type: "image_url";
  image_url: { url: string };
}

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string | Array<ChatMessageTextPart | ChatMessageImagePart>;
}
