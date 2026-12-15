import type {
  ConsentGrant,
  ProviderClientContext,
  ProviderConfig,
  ProviderEndpointOverrides,
} from "./types.js";

export type ProviderPolicyErrorCode =
  | "invalid_url"
  | "url_credentials_forbidden"
  | "insecure_transport"
  | "network_policy_denied"
  | "consent_required"
  | "consent_revoked"
  | "origin_mismatch"
  | "vision_consent_required"
  | "forbidden_optional_parameter"
  | "aborted";

export class ProviderPolicyError extends Error {
  readonly code: ProviderPolicyErrorCode;

  constructor(code: ProviderPolicyErrorCode, message: string) {
    super(message);
    this.name = "ProviderPolicyError";
    this.code = code;
  }
}

export interface ResolvedProviderUrls {
  origin: string;
  protocol: "http:" | "https:";
  hostname: string;
  isLoopback: boolean;
  basePrefix: string;
  modelsUrl: string;
  chatCompletionsUrl: string;
}

export interface VerifiedProviderPolicy {
  urls: ResolvedProviderUrls;
  grant: ConsentGrant;
}

export interface AuthorizedProviderRequest extends VerifiedProviderPolicy {
  apiKey: string | null;
}

const FORBIDDEN_OPTIONAL_KEYS = new Set([
  "messages",
  "model",
  "authorization",
  "api_key",
  "apikey",
  "baseurl",
  "base_url",
  "url",
  "endpoint",
  "destination",
  "headers",
  "stream",
  "tools",
  "tool_choice",
  "functions",
  "function_call",
  "response_format",
]);

function isIpv4Loopback(host: string): boolean {
  const parts = host.split(".");
  if (parts.length !== 4 || parts[0] !== "127") {
    return false;
  }
  return parts.every((segment) => {
    if (!/^\d{1,3}$/.test(segment)) {
      return false;
    }
    const n = Number(segment);
    return n >= 0 && n <= 255;
  });
}

export function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "");
  if (
    normalized === "localhost" ||
    normalized === "::1" ||
    normalized === "0:0:0:0:0:0:0:1" ||
    normalized === "::ffff:127.0.0.1"
  ) {
    return true;
  }
  return isIpv4Loopback(normalized);
}

function resolveOverridePath(origin: string, rawPath: string, label: string): string {
  const trimmed = rawPath.trim();
  if (!trimmed) {
    throw new ProviderPolicyError("invalid_url", `${label} cannot be empty.`);
  }
  if (/^https?:\/\//i.test(trimmed)) {
    const parsed = new URL(trimmed);
    if (parsed.username || parsed.password) {
      throw new ProviderPolicyError(
        "url_credentials_forbidden",
        "URL credentials are forbidden in provider endpoints.",
      );
    }
    if (parsed.origin !== origin) {
      throw new ProviderPolicyError(
        "origin_mismatch",
        `${label} cannot redirect to a different origin (${parsed.origin}).`,
      );
    }
    return parsed.toString().replace(/\/+$/, "");
  }

  const normalizedPath = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  const resolved = new URL(normalizedPath, origin);
  if (resolved.origin !== origin) {
    throw new ProviderPolicyError(
      "origin_mismatch",
      `${label} resolved outside provider origin ${origin}.`,
    );
  }
  return resolved.toString().replace(/\/+$/, "");
}

export function resolveProviderUrls(
  baseUrl: string,
  overrides?: ProviderEndpointOverrides,
): ResolvedProviderUrls {
  let parsed: URL;
  try {
    parsed = new URL(baseUrl.trim());
  } catch {
    throw new ProviderPolicyError("invalid_url", `Invalid provider baseUrl: "${baseUrl}".`);
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new ProviderPolicyError(
      "invalid_url",
      `Provider URL must use http or https, got "${parsed.protocol}".`,
    );
  }

  if (parsed.username !== "" || parsed.password !== "") {
    throw new ProviderPolicyError(
      "url_credentials_forbidden",
      "URL credentials (user:pass@host) are forbidden; use the trusted credential resolver.",
    );
  }

  const cleanPath = parsed.pathname.replace(/\/+$/, "");
  let basePrefix: string;
  if (cleanPath === "" || cleanPath === "/") {
    basePrefix = "/v1";
  } else if (cleanPath.endsWith("/chat/completions")) {
    basePrefix = cleanPath.slice(0, -"/chat/completions".length);
  } else if (cleanPath.endsWith("/models")) {
    basePrefix = cleanPath.slice(0, -"/models".length);
  } else {
    basePrefix = cleanPath;
  }

  const origin = parsed.origin;
  const modelsUrl = overrides?.modelsPath
    ? resolveOverridePath(origin, overrides.modelsPath, "modelsPath")
    : `${origin}${basePrefix}/models`;
  const chatCompletionsUrl = overrides?.chatCompletionsPath
    ? resolveOverridePath(origin, overrides.chatCompletionsPath, "chatCompletionsPath")
    : `${origin}${basePrefix}/chat/completions`;

  return {
    origin,
    protocol: parsed.protocol,
    hostname: parsed.hostname,
    isLoopback: isLoopbackHostname(parsed.hostname),
    basePrefix,
    modelsUrl,
    chatCompletionsUrl,
  };
}

export function validateOptionalParameters(
  optionalParameters?: Record<string, string | number | boolean>,
): Record<string, string | number | boolean> {
  if (!optionalParameters) {
    return {};
  }

  const validated: Record<string, string | number | boolean> = {};
  for (const [key, value] of Object.entries(optionalParameters)) {
    const normalizedKey = key.trim().toLowerCase();
    if (!normalizedKey || FORBIDDEN_OPTIONAL_KEYS.has(normalizedKey)) {
      throw new ProviderPolicyError(
        "forbidden_optional_parameter",
        `Optional parameter "${key}" is forbidden because it overrides protected request fields.`,
      );
    }
    if (
      typeof value !== "string" &&
      typeof value !== "boolean" &&
      (typeof value !== "number" || !Number.isFinite(value))
    ) {
      throw new ProviderPolicyError(
        "forbidden_optional_parameter",
        `Optional parameter "${key}" must be a finite number, string, or boolean.`,
      );
    }
    validated[key] = value;
  }
  return validated;
}

function findConsentGrant(
  consents: ReadonlyMap<string, ConsentGrant> | readonly ConsentGrant[],
  providerId: string,
): ConsentGrant | undefined {
  if (consents instanceof Map) {
    return consents.get(providerId);
  }
  if (Array.isArray(consents)) {
    let latest: ConsentGrant | undefined;
    for (const grant of consents) {
      if (grant.providerId !== providerId) {
        continue;
      }
      if (!latest || grant.grantedAt >= latest.grantedAt) {
        latest = grant;
      }
    }
    return latest;
  }
  return (consents as ReadonlyMap<string, ConsentGrant>).get(providerId);
}

export function verifyProviderPolicy(
  provider: ProviderConfig,
  context: ProviderClientContext,
  operation: "models" | "test" | "text" | "vision",
  signal?: AbortSignal,
): VerifiedProviderPolicy {
  const effectiveSignal = signal ?? context.signal;
  if (effectiveSignal?.aborted) {
    throw new ProviderPolicyError("aborted", "Operation aborted prior to provider request.");
  }

  validateOptionalParameters(provider.optionalParameters);
  const urls = resolveProviderUrls(provider.baseUrl, provider.endpointOverrides);

  // Enforce transport security independently of provider.route label
  if (!urls.isLoopback && urls.protocol !== "https:") {
    throw new ProviderPolicyError(
      "insecure_transport",
      `Remote ${provider.route} endpoint "${urls.origin}" must use HTTPS.`,
    );
  }

  // Enforce route label consistency with actual destination
  if (provider.route === "loopback" && !urls.isLoopback) {
    throw new ProviderPolicyError(
      "network_policy_denied",
      `Provider "${provider.id}" declares route "loopback" but points to non-loopback origin "${urls.origin}".`,
    );
  }

  // Enforce network mode independently of provider.route label
  if (context.network === "local-only") {
    if (!urls.isLoopback || provider.route !== "loopback") {
      throw new ProviderPolicyError(
        "network_policy_denied",
        `Network mode "local-only" blocks non-loopback destination "${urls.origin}".`,
      );
    }
  } else if (context.network === "paired") {
    if (provider.route === "cloud") {
      throw new ProviderPolicyError(
        "network_policy_denied",
        `Network mode "paired" blocks cloud provider "${provider.id}".`,
      );
    }
  }

  // Verify consent grant and origin binding before resolving any credential
  const grant = findConsentGrant(context.consents, provider.id);
  if (!grant) {
    throw new ProviderPolicyError(
      "consent_required",
      `Missing consent grant for provider "${provider.id}".`,
    );
  }
  if (grant.revoked) {
    throw new ProviderPolicyError(
      "consent_revoked",
      `Consent grant for provider "${provider.id}" has been revoked.`,
    );
  }
  if (grant.origin !== urls.origin) {
    throw new ProviderPolicyError(
      "origin_mismatch",
      `Consent origin "${grant.origin}" does not match resolved provider origin "${urls.origin}".`,
    );
  }
  if (grant.route !== provider.route) {
    throw new ProviderPolicyError(
      "network_policy_denied",
      `Consent route "${grant.route}" does not match provider route "${provider.route}".`,
    );
  }
  if (context.network === "paired" && !urls.isLoopback && grant.route !== "paired") {
    throw new ProviderPolicyError(
      "network_policy_denied",
      `Network mode "paired" requires an approved paired route grant for "${urls.origin}".`,
    );
  }

  if ((operation === "vision" || provider.mode === "vision") && !grant.allowVision) {
    throw new ProviderPolicyError(
      "vision_consent_required",
      `Vision request to "${urls.origin}" requires explicit vision consent.`,
    );
  }

  return { urls, grant };
}

export async function authorizeProviderRequest(
  provider: ProviderConfig,
  context: ProviderClientContext,
  operation: "models" | "test" | "text" | "vision",
  signal?: AbortSignal,
): Promise<AuthorizedProviderRequest> {
  const effectiveSignal = signal ?? context.signal;
  const { urls, grant } = verifyProviderPolicy(provider, context, operation, effectiveSignal);

  // Re-check abort immediately before reading trusted credential
  if (effectiveSignal?.aborted) {
    throw new ProviderPolicyError("aborted", "Operation aborted before credential lookup.");
  }

  const rawKey = await context.resolveCredential({
    providerId: provider.id,
    origin: urls.origin,
    revision: provider.revision,
    route: provider.route,
  });
  const trimmedKey = typeof rawKey === "string" ? rawKey.trim() : "";

  return {
    urls,
    grant,
    apiKey: trimmedKey.length > 0 ? trimmedKey : null,
  };
}

export interface OriginBoundCredentialStore {
  set(providerId: string, origin: string, apiKey: string): void;
  get(providerId: string, origin: string): string | null;
  clear(providerId?: string): void;
}

export function createOriginBoundCredentialStore(): OriginBoundCredentialStore {
  const bindings = new Map<string, { origin: string; apiKey: string }>();

  return {
    set(providerId: string, origin: string, apiKey: string): void {
      const normalizedOrigin = new URL(origin).origin;
      const trimmed = apiKey.trim();
      if (!trimmed) {
        bindings.delete(providerId);
        return;
      }
      bindings.set(providerId, { origin: normalizedOrigin, apiKey: trimmed });
    },
    get(providerId: string, origin: string): string | null {
      const entry = bindings.get(providerId);
      if (!entry) {
        return null;
      }
      let normalizedOrigin: string;
      try {
        normalizedOrigin = new URL(origin).origin;
      } catch {
        bindings.delete(providerId);
        return null;
      }
      if (entry.origin !== normalizedOrigin) {
        // Origin change clears prior key binding
        bindings.delete(providerId);
        return null;
      }
      return entry.apiKey;
    },
    clear(providerId?: string): void {
      if (providerId === undefined) {
        bindings.clear();
      } else {
        bindings.delete(providerId);
      }
    },
  };
}
