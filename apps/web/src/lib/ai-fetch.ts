import { type FetchLike, isLoopbackHostname } from "@manglify/shared/ai";

export interface DnsAddressRecord {
  address: string;
  family: number;
}

export type DnsLookupFn = (hostname: string) => Promise<readonly DnsAddressRecord[]>;

function normalizeHost(hostname: string): string {
  const lower = hostname.trim().toLowerCase();
  if (lower.startsWith("[") && lower.endsWith("]")) {
    return lower.slice(1, -1);
  }
  return lower;
}

function parseIpv4Octets(ip: string): [number, number, number, number] | null {
  const parts = ip.split(".");
  if (parts.length !== 4) {
    return null;
  }
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) {
      return null;
    }
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) {
      return null;
    }
    nums.push(n);
  }
  return [nums[0] as number, nums[1] as number, nums[2] as number, nums[3] as number];
}

/**
 * Returns true if the IPv4 or IPv6 literal belongs to a private, loopback,
 * link-local, metadata, multicast, or reserved address range.
 */
export function isPrivateOrLinkLocalIp(rawIp: string): boolean {
  const ip = normalizeHost(rawIp).split("%")[0] ?? "";
  if (!ip) {
    return true;
  }

  // Handle IPv4-mapped IPv6 addresses like ::ffff:169.254.169.254 or ::ffff:a9fe:a9fe
  if (ip.startsWith("::ffff:")) {
    const tail = ip.slice(7);
    if (tail.includes(".")) {
      return isPrivateOrLinkLocalIp(tail);
    }
    const hexParts = tail.split(":");
    if (hexParts.length === 2) {
      const hi = Number.parseInt(hexParts[0] ?? "", 16);
      const lo = Number.parseInt(hexParts[1] ?? "", 16);
      if (Number.isFinite(hi) && Number.isFinite(lo)) {
        const mapped = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
        return isPrivateOrLinkLocalIp(mapped);
      }
    }
    return true;
  }

  const v4 = parseIpv4Octets(ip);
  if (v4) {
    const [a, b] = v4;
    if (a === 0) return true; // 0.0.0.0/8
    if (a === 10) return true; // 10.0.0.0/8
    if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT)
    if (a === 127) return true; // 127.0.0.0/8 (loopback)
    if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local / cloud metadata)
    if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
    if (a === 192 && b === 0 && v4[2] === 0) return true; // 192.0.0.0/24
    if (a === 192 && b === 168) return true; // 192.168.0.0/16
    if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15
    if (a >= 224) return true; // multicast / reserved
    return false;
  }

  // IPv6 checks
  if (ip === "::" || ip === "::1") {
    return true;
  }
  const firstGroup = ip.split(":")[0] ?? "";
  const firstWord = Number.parseInt(firstGroup || "0", 16);
  if (!Number.isFinite(firstWord)) {
    return true;
  }
  if ((firstWord & 0xfe00) === 0xfc00) return true; // fc00::/7 (ULA)
  if ((firstWord & 0xffc0) === 0xfe80) return true; // fe80::/10 (link-local)
  if ((firstWord & 0xff00) === 0xff00) return true; // ff00::/8 (multicast)
  if (firstWord === 0 && !ip.includes(".")) return true; // unspecified / reserved
  return false;
}

/**
 * Only permit strictly-scoped OpenAI-compatible chat/completions (POST)
 * and models (GET) URLs without embedded credentials.
 */
export function isAllowedRelayEndpoint(rawUrl: string, method: string): boolean {
  const upperMethod = method.trim().toUpperCase();
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return false;
  }

  if (parsed.username !== "" || parsed.password !== "") {
    return false;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return false;
  }

  const loopback = isLoopbackHostname(parsed.hostname);
  if (parsed.protocol === "http:" && !loopback) {
    return false;
  }

  const pathname = parsed.pathname.replace(/\/+$/, "");
  if (upperMethod === "POST" && pathname.endsWith("/chat/completions")) {
    return true;
  }
  if (upperMethod === "GET" && pathname.endsWith("/models")) {
    return true;
  }
  return false;
}

export async function validateRelayTargetUrl(
  rawUrl: string,
  method: string,
  lookup: DnsLookupFn,
): Promise<{ ok: true; url: URL; isLoopback: boolean } | { ok: false; reason: string }> {
  if (!isAllowedRelayEndpoint(rawUrl, method)) {
    return {
      ok: false,
      reason:
        "Only HTTPS OpenAI-compatible /chat/completions (POST) and /models (GET) endpoints are allowed.",
    };
  }

  const parsed = new URL(rawUrl.trim());
  const host = normalizeHost(parsed.hostname);
  const loopback = isLoopbackHostname(host);

  if (loopback) {
    return { ok: true, url: parsed, isLoopback: true };
  }

  // If host is already an IP literal, reject private/link-local directly
  if (parseIpv4Octets(host) !== null || host.includes(":")) {
    if (isPrivateOrLinkLocalIp(host)) {
      return { ok: false, reason: "Private or link-local IP targets are blocked." };
    }
    return { ok: true, url: parsed, isLoopback: false };
  }

  let records: readonly DnsAddressRecord[];
  try {
    records = await lookup(host);
  } catch {
    return { ok: false, reason: `Unable to resolve host "${host}".` };
  }

  if (!records.length) {
    return { ok: false, reason: `No DNS records found for "${host}".` };
  }

  for (const rec of records) {
    if (isPrivateOrLinkLocalIp(rec.address)) {
      return {
        ok: false,
        reason: `Refused to connect to "${host}" because it resolves to a private or link-local address.`,
      };
    }
  }

  return { ok: true, url: parsed, isLoopback: false };
}

function readHeaderValue(headers: RequestInit["headers"], name: string): string | undefined {
  if (!headers) return undefined;
  const target = name.toLowerCase();
  if (headers instanceof Headers) {
    return headers.get(name) ?? undefined;
  }
  if (Array.isArray(headers)) {
    for (const [k, v] of headers) {
      if (k.toLowerCase() === target) {
        return v;
      }
    }
    return undefined;
  }
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target && typeof v === "string") {
      return v;
    }
  }
  return undefined;
}

/**
 * Browser fetch wrapper that ALWAYS tries direct browser-to-provider fetch first.
 * Only when a browser CORS TypeError blocks an OpenAI-compatible /chat/completions
 * or /models request on a local loopback web session does it retry through the
 * stateless same-origin /api/ai-relay fallback.
 */
export function createWebAiFetch(options?: {
  baseFetch?: FetchLike | undefined;
  getPageHostname?: (() => string) | undefined;
}): FetchLike {
  const baseFetch: FetchLike =
    options?.baseFetch ??
    ((input, init) => {
      return globalThis.fetch(input, init);
    });

  const getPageHostname =
    options?.getPageHostname ??
    (() => (typeof window !== "undefined" ? window.location.hostname : ""));

  return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const targetUrl =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = (
      init?.method ?? (input instanceof Request ? input.method : "GET")
    ).toUpperCase();

    try {
      return await baseFetch(input, init);
    } catch (err) {
      if (init?.signal?.aborted) {
        throw err;
      }
      const isNetworkTypeError = err instanceof TypeError;
      const pageHost = getPageHostname();
      const canUseLocalRelay =
        isNetworkTypeError &&
        pageHost.length > 0 &&
        isLoopbackHostname(pageHost) &&
        isAllowedRelayEndpoint(targetUrl, method);

      if (!canUseLocalRelay) {
        throw err;
      }

      const authorization = readHeaderValue(init?.headers, "authorization");
      const bodyText = typeof init?.body === "string" ? init.body : undefined;

      const relayRes = await baseFetch("/api/ai-relay", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({
          targetUrl,
          method,
          ...(authorization ? { authorization } : {}),
          ...(bodyText !== undefined ? { body: bodyText } : {}),
        }),
        ...(init?.signal !== undefined ? { signal: init.signal } : {}),
      });

      // If the relay route itself is unavailable (e.g. static export), surface original error
      if (relayRes.status === 404 && relayRes.headers.get("x-manglify-ai-relay") !== "1") {
        throw err;
      }
      return relayRes;
    }
  };
}
