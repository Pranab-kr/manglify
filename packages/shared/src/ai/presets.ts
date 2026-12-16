import type { ProviderConfig, ProviderPreset, QualityPreset, QualityPresetName } from "./types.js";

export const PROVIDER_PRESETS: readonly ProviderPreset[] = [
  {
    id: "openai",
    name: "OpenAI",
    baseUrl: "https://api.openai.com/v1",
    mode: "text",
    route: "cloud",
    defaultModel: "gpt-4.1-mini",
    jsonMode: "required",
  },
  {
    id: "openrouter",
    name: "OpenRouter",
    baseUrl: "https://openrouter.ai/api/v1",
    mode: "text",
    route: "cloud",
    defaultModel: "openai/gpt-4.1-mini",
    jsonMode: "auto",
  },
  {
    id: "deepseek",
    name: "DeepSeek",
    baseUrl: "https://api.deepseek.com/v1",
    mode: "text",
    route: "cloud",
    defaultModel: "deepseek-chat",
    jsonMode: "required",
  },
  {
    id: "gemini",
    name: "Google Gemini (OpenAI-compatible)",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
    mode: "text",
    route: "cloud",
    defaultModel: "gemini-2.5-flash",
    jsonMode: "auto",
  },
  {
    id: "ollama",
    name: "Ollama (Local)",
    baseUrl: "http://localhost:11434/v1",
    mode: "text",
    route: "loopback",
    defaultModel: "qwen2.5:7b",
    jsonMode: "auto",
  },
  {
    id: "lmstudio",
    name: "LM Studio (Local)",
    baseUrl: "http://localhost:1234/v1",
    mode: "text",
    route: "loopback",
    defaultModel: "local-model",
    jsonMode: "auto",
  },
  {
    id: "custom",
    name: "Custom OpenAI-compatible",
    baseUrl: "http://localhost:8080/v1",
    mode: "text",
    route: "loopback",
    defaultModel: "custom-model",
    jsonMode: "auto",
  },
];

export const QUALITY_PRESETS: Readonly<Record<QualityPresetName, QualityPreset>> = {
  speed: {
    name: "speed",
    description: "Minimal context and lower output cap for fast page turns.",
    temperature: 0.2,
    maxInputTokens: 2048,
    maxOutputTokens: 1024,
    contextWindowPages: 1,
    jsonMode: "auto",
  },
  balanced: {
    name: "balanced",
    description: "Balanced context window, glossary matching, and natural dialogue register.",
    temperature: 0.3,
    maxInputTokens: 4096,
    maxOutputTokens: 2048,
    contextWindowPages: 3,
    jsonMode: "auto",
  },
  quality: {
    name: "quality",
    description: "Larger previous-page context and higher output budget for nuanced localization.",
    temperature: 0.4,
    maxInputTokens: 8192,
    maxOutputTokens: 4096,
    contextWindowPages: 6,
    jsonMode: "required",
  },
};

export function cloneQualityPreset(name: QualityPresetName): QualityPreset {
  return { ...QUALITY_PRESETS[name] };
}

export function createProviderConfigFromPreset(
  presetId: string,
  overrides: Partial<ProviderConfig> = {},
): ProviderConfig {
  const preset = PROVIDER_PRESETS.find((item) => item.id === presetId);
  if (!preset) {
    throw new Error(`Unknown provider preset "${presetId}".`);
  }

  return {
    id: overrides.id ?? preset.id,
    revision: overrides.revision ?? 1,
    baseUrl: overrides.baseUrl ?? preset.baseUrl,
    model: overrides.model ?? preset.defaultModel,
    route: overrides.route ?? preset.route,
    mode: overrides.mode ?? preset.mode,
    jsonMode: overrides.jsonMode ?? preset.jsonMode,
    timeoutMs: overrides.timeoutMs ?? 60_000,
    maxConcurrency: overrides.maxConcurrency ?? (preset.route === "loopback" ? 1 : 2),
    ...(overrides.maxInputTokens !== undefined ? { maxInputTokens: overrides.maxInputTokens } : {}),
    ...(overrides.maxOutputTokens !== undefined
      ? { maxOutputTokens: overrides.maxOutputTokens }
      : {}),
    ...(overrides.temperature !== undefined ? { temperature: overrides.temperature } : {}),
    ...(overrides.optionalParameters !== undefined
      ? { optionalParameters: { ...overrides.optionalParameters } }
      : {}),
    ...(overrides.endpointOverrides !== undefined
      ? { endpointOverrides: { ...overrides.endpointOverrides } }
      : {}),
  };
}
