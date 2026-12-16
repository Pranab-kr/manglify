import { describe, expect, it, vi } from "vitest";
import {
  createWebAiFetch,
  isAllowedRelayEndpoint,
  isPrivateOrLinkLocalIp,
  validateRelayTargetUrl,
} from "../src/lib/ai-fetch.js";
import { inferRouteFromBaseUrl } from "../src/lib/settings.js";

describe("Web AI CORS fallback relay validation and client fetch", () => {
  it("infers loopback vs cloud route cleanly from base URL", () => {
    expect(inferRouteFromBaseUrl("http://127.0.0.1:11434/v1")).toBe("loopback");
    expect(inferRouteFromBaseUrl("http://localhost:1234/v1")).toBe("loopback");
    expect(inferRouteFromBaseUrl("https://api.xkiro.com")).toBe("cloud");
    expect(inferRouteFromBaseUrl("https://api.openai.com/v1")).toBe("cloud");
  });

  it("identifies private, link-local, and metadata IP addresses for SSRF defense", () => {
    expect(isPrivateOrLinkLocalIp("10.0.0.1")).toBe(true);
    expect(isPrivateOrLinkLocalIp("172.16.5.2")).toBe(true);
    expect(isPrivateOrLinkLocalIp("192.168.1.10")).toBe(true);
    expect(isPrivateOrLinkLocalIp("169.254.169.254")).toBe(true);
    expect(isPrivateOrLinkLocalIp("100.64.0.1")).toBe(true);
    expect(isPrivateOrLinkLocalIp("127.0.0.1")).toBe(true);
    expect(isPrivateOrLinkLocalIp("0.0.0.0")).toBe(true);
    expect(isPrivateOrLinkLocalIp("::1")).toBe(true);
    expect(isPrivateOrLinkLocalIp("fe80::1")).toBe(true);
    expect(isPrivateOrLinkLocalIp("fc00::1")).toBe(true);
    expect(isPrivateOrLinkLocalIp("::ffff:169.254.169.254")).toBe(true);

    expect(isPrivateOrLinkLocalIp("8.8.8.8")).toBe(false);
    expect(isPrivateOrLinkLocalIp("104.21.44.12")).toBe(false);
    expect(isPrivateOrLinkLocalIp("2606:4700:4700::1111")).toBe(false);
  });

  it("allows only OpenAI-compatible chat/completions (POST) and models (GET) endpoints", () => {
    expect(isAllowedRelayEndpoint("https://api.xkiro.com/v1/chat/completions", "POST")).toBe(true);
    expect(isAllowedRelayEndpoint("https://api.xkiro.com/v1/models", "GET")).toBe(true);
    expect(isAllowedRelayEndpoint("http://localhost:11434/v1/chat/completions", "POST")).toBe(true);

    // Reject mismatched methods, non-AI paths, credentials, and remote HTTP
    expect(isAllowedRelayEndpoint("https://api.xkiro.com/v1/chat/completions", "GET")).toBe(false);
    expect(isAllowedRelayEndpoint("https://api.xkiro.com/v1/models", "POST")).toBe(false);
    expect(isAllowedRelayEndpoint("https://example.com/manga/page1.png", "GET")).toBe(false);
    expect(isAllowedRelayEndpoint("http://api.xkiro.com/v1/chat/completions", "POST")).toBe(false);
    expect(isAllowedRelayEndpoint("https://user:pass@api.xkiro.com/v1/models", "GET")).toBe(false);
  });

  it("validates relay targets against SSRF using resolved IPs", async () => {
    const publicOk = await validateRelayTargetUrl(
      "https://api.xkiro.com/v1/chat/completions",
      "POST",
      async () => [{ address: "104.21.44.12", family: 4 }],
    );
    expect(publicOk.ok).toBe(true);

    const metadataBlocked = await validateRelayTargetUrl(
      "https://metadata.evil.example/v1/chat/completions",
      "POST",
      async () => [{ address: "169.254.169.254", family: 4 }],
    );
    expect(metadataBlocked.ok).toBe(false);

    const lanBlocked = await validateRelayTargetUrl(
      "https://router.local/v1/models",
      "GET",
      async () => [{ address: "192.168.1.1", family: 4 }],
    );
    expect(lanBlocked.ok).toBe(false);

    const loopbackAllowed = await validateRelayTargetUrl(
      "http://127.0.0.1:11434/v1/chat/completions",
      "POST",
      async () => [{ address: "127.0.0.1", family: 4 }],
    );
    expect(loopbackAllowed.ok).toBe(true);
  });

  it("uses direct fetch first and falls back to /api/ai-relay only on browser CORS TypeError on loopback", async () => {
    const directSuccessFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response(JSON.stringify({ data: [{ id: "m1" }] }), { status: 200 }));
    const wrappedDirect = createWebAiFetch({
      baseFetch: directSuccessFetch,
      getPageHostname: () => "127.0.0.1",
    });

    const directRes = await wrappedDirect("https://api.xkiro.com/v1/models", { method: "GET" });
    expect(directRes.status).toBe(200);
    expect(directSuccessFetch).toHaveBeenCalledTimes(1);
    expect(directSuccessFetch.mock.calls[0]?.[0]).toBe("https://api.xkiro.com/v1/models");

    // Simulate CORS TypeError on direct call, then relay succeeds
    const corsFallbackFetch = vi
      .fn<typeof fetch>()
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ choices: [{ message: { content: "{}" } }] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );

    const wrappedFallback = createWebAiFetch({
      baseFetch: corsFallbackFetch,
      getPageHostname: () => "localhost",
    });

    const relayedRes = await wrappedFallback("https://api.xkiro.com/v1/chat/completions", {
      method: "POST",
      headers: {
        Authorization: "Bearer sk-test-token",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ model: "deepseek/deepseek-v4.1-flash-free", messages: [] }),
    });

    expect(relayedRes.status).toBe(200);
    expect(corsFallbackFetch).toHaveBeenCalledTimes(2);
    expect(corsFallbackFetch.mock.calls[1]?.[0]).toBe("/api/ai-relay");
    const relayInit = corsFallbackFetch.mock.calls[1]?.[1];
    expect(relayInit?.method).toBe("POST");
    const relayPayload = JSON.parse(String(relayInit?.body ?? "{}")) as {
      targetUrl: string;
      method: string;
      authorization?: string;
    };
    expect(relayPayload.targetUrl).toBe("https://api.xkiro.com/v1/chat/completions");
    expect(relayPayload.method).toBe("POST");
    expect(relayPayload.authorization).toBe("Bearer sk-test-token");
  });

  it("never falls back to relay when running on a non-loopback hosted origin or on non-AI URLs", async () => {
    const remoteFetch = vi.fn<typeof fetch>().mockRejectedValue(new TypeError("Failed to fetch"));
    const wrappedRemote = createWebAiFetch({
      baseFetch: remoteFetch,
      getPageHostname: () => "manglify.example.com",
    });
    await expect(
      wrappedRemote("https://api.xkiro.com/v1/chat/completions", { method: "POST", body: "{}" }),
    ).rejects.toThrow("Failed to fetch");
    expect(remoteFetch).toHaveBeenCalledTimes(1);

    const nonAiFetch = vi.fn<typeof fetch>().mockRejectedValue(new TypeError("Failed to fetch"));
    const wrappedNonAi = createWebAiFetch({
      baseFetch: nonAiFetch,
      getPageHostname: () => "127.0.0.1",
    });
    await expect(wrappedNonAi("https://example.com/image.png", { method: "GET" })).rejects.toThrow(
      "Failed to fetch",
    );
    expect(nonAiFetch).toHaveBeenCalledTimes(1);
  });
});
