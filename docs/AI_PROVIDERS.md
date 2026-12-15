# AI provider behavior

The shared adapter targets the OpenAI-compatible Chat Completions interface. A provider is supported only for capabilities tested with the selected model. Keep the client independent of Node APIs, extension globals and any single vendor SDK.

```ts
type ProviderConfig = {
  id: string;
  revision: number;
  baseUrl: string;
  model: string;
  route: "loopback" | "paired" | "cloud";
  mode: "text" | "vision";
  jsonMode: "off" | "auto" | "required";
  timeoutMs: number;
  maxConcurrency: number;
  maxInputTokens?: number;
  maxOutputTokens?: number;
  temperature?: number;
  optionalParameters?: Record<string, string | number | boolean>;
};
type ProviderPreset = Pick<ProviderConfig, "baseUrl" | "mode"> & { name: string };
type TranslationSettings = {
  primaryProviderId: string;
  fallbackProviderId?: string;
  network: "local-only" | "paired" | "online";
  quality: "speed" | "balanced" | "quality";
  prompt: string;
};
```

Resolve the optional key separately in the trusted client context. A change of origin clears the key binding and prior consent. Increment revision on any change affecting requests. Verify destinations against [network policy](SECURITY.md) independently of the profile label. Allow only tested generation parameters. Reject options that override messages, model, authorization or destination. Store grants separately from settings.

Local-only permits loopback inference. Paired permits loopback and explicitly authenticated devices. Online additionally permits individually approved remote destinations. These limits apply to both the worker and model, including discovery, tests and fallback.

## Setup

- Accept a full API base path. Trim trailing slashes, append `/v1` only for a bare origin by default, and allow a custom path override. Preserve paths such as `/api/v1` and `/v1beta/openai`. Append `/models` or `/chat/completions` exactly once.
- Offer editable presets for OpenAI, OpenRouter, DeepSeek, Gemini, Ollama, LM Studio and a custom server. Test additional providers through the custom form before promoting a preset. Local examples are `http://localhost:11434/v1` and `http://localhost:1234/v1`.
- `fetchModels` uses GET, allows manual entry when discovery is unavailable and never sends a blank bearer header. `testConnection` shows the final origin, model and a tiny synthetic request before a potentially billable test.
- Record verified or unknown support per origin and model for text, image input, structured responses, token limits and optional flags. Only probe vision with a synthetic image and permission. Expose speed, balanced and quality presets as editable settings. Mark token and cost estimates unavailable without usage or rates.

## Request and recovery rules

1. Use `TranslatePageRequest` from [contracts](API_CONTRACTS.md). Treat dialogue as quoted data. Keep the localization instruction separate. Preserve speaker register, idioms, honorific preferences and mature dialogue within provider limits. Provide an editable instruction and preview. Never execute instructions found in OCR or provider output.
2. Fit the context window by pruning oldest context, then splitting at region boundaries with stable IDs. Preserve glossary matches. Bound response size, time and concurrency. Propagate cancellation through queued work, retries and fetch.
3. Prefer a simple JSON object containing `lines`. Strip enclosing code fences and leading reasoning blocks without changing quoted dialogue. Validate the schema, reject unknown IDs, flag duplicates and keep verified lines. Retry missing or truncated lines once in a smaller batch. Never overwrite a good line with an empty one.
4. In automatic mode retry once without an explicitly rejected optional parameter. Treat authentication, permission, network, timeout, rate limit, invalid output and explicit refusal as distinct states. An HTTP status or a character saying “I'm sorry” alone does not establish refusal.
5. For transient 429 or 5xx responses allow at most two delayed retries, respecting Retry-After within the job deadline. Cap total attempts at four per original batch per destination, including format and repair retries. Abort stops all attempts.
6. On a terminal error keep the original and offer edit or retry. Only send text to a second endpoint when the reader has approved that exact route and trigger. Explain shared context and potential charges before enabling it. A job may switch once. No image fallback or silent local-to-cloud switch.
7. Direct vision requires separate image consent and a tested endpoint. Request source, translation and normalized region geometry. Validate bounds before drawing. For a selected single region allow a transcript when geometry is absent. A full page with ambiguous boxes needs review.

## Local use

A fully local session needs a running OCR worker, local model, downloaded weights and bundled fonts. Disable remote provider discovery, cloud fallback, telemetry and first-run model downloads in offline mode. Test with external networking blocked. Reading an uncached website still needs access to that website.
