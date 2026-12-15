import type { Line, TranslatePageRequest, TranslatePageResponse } from "../contracts/index.js";
import { translatePageWithDiagnostics } from "./client.js";
import { ProviderPolicyError, verifyProviderPolicy } from "./policy.js";
import type {
  ConsentGrant,
  FallbackTrigger,
  ProviderClientContext,
  ProviderConfig,
  ProviderErrorCategory,
  TranslationDiagnostics,
  TranslationSettings,
} from "./types.js";

export interface LineProvenance {
  id: string;
  status: "translated" | "failed";
  text?: string | undefined;
  failureCode?: "missing" | "invalid" | "refused" | "unavailable" | undefined;
  providerId: string;
  model: string;
}

export interface RouterTranslationResult {
  responses: TranslatePageResponse[];
  diagnosticsByProvider: TranslationDiagnostics[];
  switchedToFallback: boolean;
  fallbackBlockedReason?: string | undefined;
  provenanceById: Record<string, LineProvenance>;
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

function mapErrorCategoryToTrigger(category?: ProviderErrorCategory): FallbackTrigger {
  switch (category) {
    case "rate_limit":
      return "rate_limit";
    case "timeout":
      return "timeout";
    case "unavailable":
      return "unavailable";
    default:
      return "error";
  }
}

export async function translateWithRouter(
  request: TranslatePageRequest,
  settings: TranslationSettings,
  providers: ReadonlyMap<string, ProviderConfig> | Readonly<Record<string, ProviderConfig>>,
  context: ProviderClientContext,
  signalArg?: AbortSignal,
): Promise<RouterTranslationResult> {
  const signal = signalArg ?? context.signal;
  const primaryProvider = getProviderFromRegistry(providers, settings.primaryProviderId);
  if (!primaryProvider) {
    throw new Error(`Primary provider "${settings.primaryProviderId}" not found.`);
  }

  const effectiveContext: ProviderClientContext = {
    ...context,
    network: settings.network,
    prompt: context.prompt ?? settings.prompt,
    promptVersion: context.promptVersion ?? settings.promptVersion,
    signal,
  };

  const primaryResult = await translatePageWithDiagnostics(
    request,
    primaryProvider,
    effectiveContext,
    signal,
  );

  const responses: TranslatePageResponse[] = [primaryResult.response];
  const diagnosticsByProvider: TranslationDiagnostics[] = [primaryResult.diagnostics];
  const provenanceById: Record<string, LineProvenance> = {};

  for (const line of primaryResult.response.lines) {
    provenanceById[line.id] = {
      id: line.id,
      status: "translated",
      text: line.text,
      providerId: primaryProvider.id,
      model: primaryProvider.model,
    };
  }
  for (const failure of primaryResult.response.failures) {
    provenanceById[failure.id] = {
      id: failure.id,
      status: "failed",
      failureCode: failure.code,
      providerId: primaryProvider.id,
      model: primaryProvider.model,
    };
  }

  if (
    signal?.aborted ||
    primaryResult.response.failures.length === 0 ||
    !settings.fallbackProviderId
  ) {
    return {
      responses,
      diagnosticsByProvider,
      switchedToFallback: false,
      provenanceById,
    };
  }

  // Never allow image/vision fallback
  if (primaryProvider.mode === "vision") {
    return {
      responses,
      diagnosticsByProvider,
      switchedToFallback: false,
      fallbackBlockedReason: "Vision requests never switch to fallback providers.",
      provenanceById,
    };
  }

  const fallbackProvider = getProviderFromRegistry(providers, settings.fallbackProviderId);
  if (!fallbackProvider) {
    return {
      responses,
      diagnosticsByProvider,
      switchedToFallback: false,
      fallbackBlockedReason: `Fallback provider "${settings.fallbackProviderId}" not found.`,
      provenanceById,
    };
  }

  if (fallbackProvider.mode === "vision") {
    return {
      responses,
      diagnosticsByProvider,
      switchedToFallback: false,
      fallbackBlockedReason: "Fallback provider cannot be in vision mode.",
      provenanceById,
    };
  }

  let fallbackGrant: ConsentGrant;
  try {
    const policy = verifyProviderPolicy(fallbackProvider, effectiveContext, "text", signal);
    fallbackGrant = policy.grant;
  } catch (err) {
    if (err instanceof ProviderPolicyError && err.code === "aborted") {
      throw err;
    }
    return {
      responses,
      diagnosticsByProvider,
      switchedToFallback: false,
      fallbackBlockedReason:
        err instanceof Error ? err.message : "Fallback provider denied by policy.",
      provenanceById,
    };
  }

  // Require explicit consent binding fallback to this exact primary provider
  if (fallbackGrant.allowFallbackFromProviderId !== primaryProvider.id) {
    return {
      responses,
      diagnosticsByProvider,
      switchedToFallback: false,
      fallbackBlockedReason:
        "Fallback requires explicit consent approving switching from the primary provider.",
      provenanceById,
    };
  }

  const trigger = mapErrorCategoryToTrigger(primaryResult.diagnostics.errorCategory);
  const allowedTriggers = fallbackGrant.fallbackTriggers ?? [];
  if (!allowedTriggers.includes(trigger)) {
    return {
      responses,
      diagnosticsByProvider,
      switchedToFallback: false,
      fallbackBlockedReason: `Fallback trigger "${trigger}" not approved in consent grant.`,
      provenanceById,
    };
  }

  const failedIds = new Set(primaryResult.response.failures.map((failure) => failure.id));
  const retryLines: Line[] = request.lines.filter((line) => failedIds.has(line.id));
  const fallbackRequest: TranslatePageRequest = {
    ...request,
    lines: retryLines,
  };

  const fallbackResult = await translatePageWithDiagnostics(
    fallbackRequest,
    fallbackProvider,
    effectiveContext,
    signal,
  );

  responses.push(fallbackResult.response);
  diagnosticsByProvider.push(fallbackResult.diagnostics);

  for (const line of fallbackResult.response.lines) {
    provenanceById[line.id] = {
      id: line.id,
      status: "translated",
      text: line.text,
      providerId: fallbackProvider.id,
      model: fallbackProvider.model,
    };
  }
  for (const failure of fallbackResult.response.failures) {
    provenanceById[failure.id] = {
      id: failure.id,
      status: "failed",
      failureCode: failure.code,
      providerId: fallbackProvider.id,
      model: fallbackProvider.model,
    };
  }

  return {
    responses,
    diagnosticsByProvider,
    switchedToFallback: true,
    provenanceById,
  };
}
