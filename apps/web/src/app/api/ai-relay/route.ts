import { lookup } from "node:dns/promises";
import { isLoopbackHostname } from "@manglify/shared/ai";
import { NextResponse } from "next/server";
import { validateRelayTargetUrl } from "@/lib/ai-fetch";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_RELAY_REQUEST_BYTES = 2 * 1024 * 1024;
const MAX_RELAY_TIMEOUT_MS = 60_000;

interface RelayRequestPayload {
  targetUrl?: unknown;
  method?: unknown;
  authorization?: unknown;
  body?: unknown;
}

function extractHostOnly(hostHeader: string): string {
  const trimmed = hostHeader.trim().toLowerCase();
  if (trimmed.startsWith("[")) {
    const close = trimmed.indexOf("]");
    return close > 0 ? trimmed.slice(1, close) : trimmed;
  }
  const colon = trimmed.indexOf(":");
  return colon >= 0 ? trimmed.slice(0, colon) : trimmed;
}

function relayJsonError(message: string, status: number): NextResponse {
  return NextResponse.json(
    { error: { message } },
    {
      status,
      headers: {
        "x-manglify-ai-relay": "1",
        "Cache-Control": "no-store",
      },
    },
  );
}

export async function POST(request: Request): Promise<NextResponse> {
  const hostHeader = request.headers.get("host") ?? "";
  const requestHost = extractHostOnly(hostHeader);
  const explicitlyAllowed = process.env.MANGLIFY_ALLOW_AI_RELAY === "1";

  if (!explicitlyAllowed && !isLoopbackHostname(requestHost)) {
    return relayJsonError("Local AI relay is only available on loopback sessions.", 403);
  }

  // Enforce same-origin when Origin header is present
  const originHeader = request.headers.get("origin");
  if (originHeader) {
    try {
      const parsedOrigin = new URL(originHeader);
      if (parsedOrigin.host.toLowerCase() !== hostHeader.trim().toLowerCase()) {
        return relayJsonError("Cross-origin access to local AI relay is forbidden.", 403);
      }
    } catch {
      return relayJsonError("Invalid Origin header.", 403);
    }
  }

  const rawText = await request.text();
  if (Buffer.byteLength(rawText, "utf8") > MAX_RELAY_REQUEST_BYTES) {
    return relayJsonError("AI request payload exceeds 2 MiB limit.", 413);
  }

  let parsed: RelayRequestPayload;
  try {
    parsed = JSON.parse(rawText) as RelayRequestPayload;
  } catch {
    return relayJsonError("Invalid JSON body.", 400);
  }

  const targetUrl = typeof parsed.targetUrl === "string" ? parsed.targetUrl : "";
  const method = typeof parsed.method === "string" ? parsed.method.toUpperCase() : "";
  const authorization =
    typeof parsed.authorization === "string" && parsed.authorization.trim().length > 0
      ? parsed.authorization.trim()
      : undefined;
  const forwardBody = typeof parsed.body === "string" ? parsed.body : undefined;

  const validation = await validateRelayTargetUrl(targetUrl, method, async (hostname) => {
    return await lookup(hostname, { all: true });
  });
  if (!validation.ok) {
    return relayJsonError(validation.reason, 400);
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), MAX_RELAY_TIMEOUT_MS);

  try {
    const upstreamHeaders: Record<string, string> = {
      Accept: "application/json",
    };
    if (authorization) {
      upstreamHeaders.Authorization = authorization;
    }
    if (method === "POST") {
      upstreamHeaders["Content-Type"] = "application/json";
    }

    const upstreamRes = await fetch(validation.url.toString(), {
      method,
      headers: upstreamHeaders,
      ...(method === "POST" && forwardBody !== undefined ? { body: forwardBody } : {}),
      redirect: "error",
      signal: controller.signal,
    });

    const responseText = await upstreamRes.text();
    const contentType = upstreamRes.headers.get("content-type") ?? "application/json";
    const retryAfter = upstreamRes.headers.get("retry-after");

    const outHeaders = new Headers({
      "Content-Type": contentType,
      "Cache-Control": "no-store",
      "x-manglify-ai-relay": "1",
    });
    if (retryAfter) {
      outHeaders.set("Retry-After", retryAfter);
    }

    return new NextResponse(responseText, {
      status: upstreamRes.status,
      headers: outHeaders,
    });
  } catch (err) {
    const msg =
      err instanceof Error && err.name === "AbortError"
        ? "AI provider request timed out."
        : err instanceof Error
          ? err.message
          : "Could not reach AI provider.";
    return relayJsonError(msg, 502);
  } finally {
    clearTimeout(timer);
  }
}
