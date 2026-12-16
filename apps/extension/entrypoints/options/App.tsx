import {
  type FallbackTrigger,
  type FetchModelsResult,
  isLoopbackHostname,
  type NetworkMode,
  type ParsedTransferReview,
  PROVIDER_PRESETS,
  type ProviderConfig,
  type ProviderRoute,
  QUALITY_PRESETS,
  type QualityPresetName,
  resolveProviderUrls,
  type TestConnectionResult,
} from "@manglify/shared/ai";
import type { CacheStoreStats } from "@manglify/shared/cache";
import type { SeriesGlossary } from "@manglify/shared/contracts";
import type {
  ChapterMetricsRecord,
  LocalReadingHistoryEntry,
  ReviewedNameSuggestion,
} from "@manglify/shared/pipeline";
import React, { useCallback, useEffect, useMemo, useState } from "react";
import {
  requestOriginHostPermissionInUserGesture,
  sendExtensionMessage,
} from "../../src/browser-adapter.js";
import type { SanitizedExtensionSettingsSnapshot, TranslationEngine } from "../../src/protocol.js";
import {
  type ChromeSampleResult,
  type ChromeSupportedSourceLang,
  type ChromeTranslatorAvailabilityResult,
  checkChromeTranslatorAvailability,
  runChromeTranslatorSample,
} from "../../src/translator.js";

function inferRouteFromUrl(rawUrl: string): ProviderRoute {
  try {
    const parsed = new URL(rawUrl.trim());
    if (isLoopbackHostname(parsed.hostname)) {
      return "loopback";
    }
  } catch {
    // Default to cloud while typing
  }
  return "cloud";
}

function isLoopbackUrl(rawUrl: string): boolean {
  try {
    return isLoopbackHostname(new URL(rawUrl.trim()).hostname);
  } catch {
    return false;
  }
}

export const OptionsApp: React.FC = () => {
  const [snapshot, setSnapshot] = useState<SanitizedExtensionSettingsSnapshot | null>(null);
  const [cacheStats, setCacheStats] = useState<CacheStoreStats | null>(null);
  const [statusMsg, setStatusMsg] = useState<string>("");
  const [statusKind, setStatusKind] = useState<"info" | "ok" | "error">("info");
  const [busyProvider, setBusyProvider] = useState(false);
  const [busyWorker, setBusyWorker] = useState(false);

  // Worker draft state
  const [workerUrl, setWorkerUrl] = useState("http://127.0.0.1:8000");
  const [workerRoute, setWorkerRoute] = useState<ProviderRoute>("loopback");
  const [workerTokenDraft, setWorkerTokenDraft] = useState("");
  const [workerHealthOut, setWorkerHealthOut] = useState<string>("");
  const [workerHealthOk, setWorkerHealthOk] = useState<boolean | null>(null);

  // Pairing draft state
  const [pairOriginDraft, setPairOriginDraft] = useState("");
  const [pairLabelDraft, setPairLabelDraft] = useState("Desktop PC");

  // Provider draft state
  const [selectedPresetId, setSelectedPresetId] = useState("ollama");
  const [providerUrlDraft, setProviderUrlDraft] = useState("http://localhost:11434/v1");
  const [providerModelDraft, setProviderModelDraft] = useState("qwen2.5:7b");
  const [providerRouteDraft, setProviderRouteDraft] = useState<ProviderRoute>("loopback");
  const [providerModeDraft, setProviderModeDraft] = useState<"text" | "vision">("text");
  const [providerKeyDraft, setProviderKeyDraft] = useState("");
  const [rememberRiskAck, setRememberRiskAck] = useState(false);
  const [discoveredModels, setDiscoveredModels] = useState<string[]>([]);
  const [testResult, setTestResult] = useState<TestConnectionResult | null>(null);

  // Chrome Built-in Translator state (free, on-device, no API key)
  const [chromeLang, setChromeLang] = useState<ChromeSupportedSourceLang>("ja");
  const [chromeAvailability, setChromeAvailability] =
    useState<ChromeTranslatorAvailabilityResult | null>(null);
  const [chromeDownloadPct, setChromeDownloadPct] = useState<number | null>(null);
  const [chromeSampleBusy, setChromeSampleBusy] = useState(false);
  const [chromeSampleResult, setChromeSampleResult] = useState<ChromeSampleResult | null>(null);

  // Fallback draft state
  const [fallbackProviderId, setFallbackProviderId] = useState<string>("");
  const [fallbackWarningAck, setFallbackWarningAck] = useState(false);
  const [fallbackTriggers, setFallbackTriggers] = useState<FallbackTrigger[]>([
    "rate_limit",
    "unavailable",
  ]);

  // Prompt, Transfer, Glossaries, History & CDN
  const [promptDraft, setPromptDraft] = useState("");
  const [importJsonDraft, setImportJsonDraft] = useState("");
  const [pendingTransferReview, setPendingTransferReview] = useState<ParsedTransferReview | null>(
    null,
  );
  const [exportJsonOut, setExportJsonOut] = useState("");
  const [glossaries, setGlossaries] = useState<SeriesGlossary[]>([]);
  const [suggestions, setSuggestions] = useState<ReviewedNameSuggestion[]>([]);
  const [glossarySeriesDraft, setGlossarySeriesDraft] = useState("default");
  const [glossarySourceDraft, setGlossarySourceDraft] = useState("");
  const [glossaryTargetDraft, setGlossaryTargetDraft] = useState("");
  const [historyEnabled, setHistoryEnabled] = useState(false);
  const [historyEntries, setHistoryEntries] = useState<LocalReadingHistoryEntry[]>([]);
  const [chapterMetrics, setChapterMetrics] = useState<Record<string, ChapterMetricsRecord>>({});
  const [cdnOriginDraft, setCdnOriginDraft] = useState(() => {
    const param = new URLSearchParams(window.location.search).get("cdnOrigin");
    return param ?? "";
  });
  const [requestedCdnBanner, setRequestedCdnBanner] = useState(() => {
    const param = new URLSearchParams(window.location.search).get("cdnOrigin");
    return param?.trim() ?? "";
  });

  const refreshSeqRef = React.useRef(0);

  const showNotice = useCallback((message: string, kind: "info" | "ok" | "error" = "info") => {
    setStatusMsg(message);
    setStatusKind(kind);
  }, []);

  const refreshSnapshot = useCallback(
    async (syncDrafts = false) => {
      const seq = ++refreshSeqRef.current;
      const res = await sendExtensionMessage({ type: "ui:getState" });
      if (seq !== refreshSeqRef.current) {
        return;
      }
      if (res.ok && res.kind === "uiState") {
        const snap = res.snapshot;
        setSnapshot(snap);
        setCacheStats(res.cacheStats);
        setHistoryEnabled(snap.historyEnabled);
        void sendExtensionMessage({ type: "ui:getGlossaries" }).then((gRes) => {
          if (gRes.ok && gRes.kind === "glossariesData") {
            setGlossaries(gRes.glossaries);
            setSuggestions(gRes.suggestions);
          }
        });
        void sendExtensionMessage({ type: "ui:getChapterMetrics" }).then((mRes) => {
          if (mRes.ok && mRes.kind === "telemetryData") {
            setHistoryEnabled(mRes.historyEnabled);
            setHistoryEntries(mRes.history);
            setChapterMetrics(mRes.metrics);
          }
        });
        if (syncDrafts) {
          setWorkerUrl(snap.worker.baseUrl);
          setWorkerRoute(snap.worker.route);
          setSelectedPresetId(snap.primaryProviderId);
          const primary = snap.providers[snap.primaryProviderId];
          if (primary) {
            setProviderUrlDraft(primary.baseUrl);
            setProviderModelDraft(primary.model);
            setProviderRouteDraft(primary.route);
            setProviderModeDraft(primary.mode);
          }
          setFallbackProviderId(snap.fallbackProviderId ?? "");
          setPromptDraft(snap.prompt);
          setRememberRiskAck(snap.rememberCredentials);
        }
      } else if (!res.ok) {
        showNotice(res.message, "error");
      }
    },
    [showNotice],
  );

  useEffect(() => {
    void refreshSnapshot(true);
  }, [refreshSnapshot]);

  const refreshChromeAvailability = useCallback(async (lang: ChromeSupportedSourceLang) => {
    const avail = await checkChromeTranslatorAvailability(lang, "en");
    setChromeAvailability(avail);
  }, []);

  useEffect(() => {
    void refreshChromeAvailability(chromeLang);
  }, [chromeLang, refreshChromeAvailability]);

  async function selectTranslationEngine(nextEngine: TranslationEngine): Promise<void> {
    const res = await sendExtensionMessage({
      type: "ui:updateSettings",
      translationEngine: nextEngine,
    });
    if (!res.ok) {
      showNotice(res.message, "error");
      return;
    }
    showNotice(
      nextEngine === "chrome-builtin"
        ? "Switched to Chrome Built-in Translator (free, on-device, no API key needed)."
        : "Switched to AI Provider.",
      "ok",
    );
    await loadState();
  }

  async function handleRunChromeSample(): Promise<void> {
    setChromeSampleBusy(true);
    setChromeDownloadPct(null);
    setChromeSampleResult(null);
    showNotice("Testing Chrome's built-in translator…", "info");
    try {
      const res = await runChromeTranslatorSample(chromeLang, {
        onDownloadProgress: (pct) => {
          setChromeDownloadPct(pct);
        },
      });
      setChromeSampleResult(res);
      if (res.ok) {
        showNotice("Chrome Built-in Translator is ready on this device!", "ok");
      } else {
        showNotice(res.message, "error");
      }
      await refreshChromeAvailability(chromeLang);
    } finally {
      setChromeSampleBusy(false);
    }
  }

  const normalizedUrlPreview = useMemo(() => {
    try {
      return resolveProviderUrls(providerUrlDraft);
    } catch (err) {
      return { error: err instanceof Error ? err.message : "Invalid URL" };
    }
  }, [providerUrlDraft]);

  if (!snapshot) {
    return (
      <div className="p-6 text-sm text-slate-300">
        {statusMsg ? `Settings error: ${statusMsg}` : "Loading settings…"}
      </div>
    );
  }

  const loadState = (): Promise<void> => refreshSnapshot(false);
  const activeProviderCfg = snapshot.providers[selectedPresetId];
  const activeProviderConsent = snapshot.consents.providers[selectedPresetId];
  const providerConsentActive = Boolean(activeProviderConsent && !activeProviderConsent.revoked);

  async function saveNetworkMode(network: NetworkMode): Promise<void> {
    await sendExtensionMessage({
      type: "ui:updateSettings",
      translation: { network },
    });
    showNotice(`Network access set to "${network}".`, "ok");
    await loadState();
  }

  async function grantCdnOriginDirect(rawOrigin: string): Promise<void> {
    const clean = rawOrigin.trim();
    if (!clean) return;
    // Request browser host permission directly inside this Options click handler (user gesture!)
    const perm = await requestOriginHostPermissionInUserGesture(clean);
    if (!perm.granted) {
      showNotice(
        perm.error ?? `Browser permission was not granted for ${clean}. Original page kept.`,
        "error",
      );
      return;
    }
    const res = await sendExtensionMessage({
      type: "ui:requestOriginPermission",
      origin: clean,
      role: "cdn",
      requestBrowserPermission: false,
    });
    if (res.ok) {
      showNotice(
        `Allowed images from ${clean}! Return to your manga tab and click Translate.`,
        "ok",
      );
      setCdnOriginDraft("");
      setRequestedCdnBanner("");
    } else {
      showNotice(res.message, "error");
    }
    await loadState();
  }

  async function saveWorker(
    options: { grantConsent?: boolean; requestHostPermission?: boolean; skipReload?: boolean } = {},
  ): Promise<boolean> {
    if (!snapshot) return false;
    const cleanUrl = workerUrl.trim();
    const inferredRoute: ProviderRoute =
      workerRoute === "paired" ? "paired" : inferRouteFromUrl(cleanUrl);
    setWorkerRoute(inferredRoute);

    // Non-loopback worker origins require browser host permission in this click handler
    if ((options.requestHostPermission || !isLoopbackUrl(cleanUrl)) && !isLoopbackUrl(cleanUrl)) {
      const perm = await requestOriginHostPermissionInUserGesture(cleanUrl);
      if (!perm.granted) {
        showNotice(perm.error ?? `Browser permission denied for ${cleanUrl}.`, "error");
        return false;
      }
    } else if (options.requestHostPermission) {
      const perm = await requestOriginHostPermissionInUserGesture(cleanUrl);
      if (!perm.granted) {
        showNotice(perm.error ?? `Browser permission denied for ${cleanUrl}.`, "error");
        return false;
      }
    }

    const current = snapshot.worker;
    const nextConsent = options.grantConsent ? true : current.consentGranted;
    const res = await sendExtensionMessage({
      type: "ui:updateSettings",
      worker: {
        baseUrl: cleanUrl,
        route: inferredRoute,
        pipelineVersion: current.pipelineVersion,
        options: current.options,
        consentGranted: nextConsent,
        timeoutMs: current.timeoutMs,
      },
      ...(inferredRoute === "cloud" && snapshot.network === "local-only"
        ? { translation: { network: "online" } }
        : {}),
    });
    if (!res.ok) {
      showNotice(res.message, "error");
      return false;
    }
    if (workerTokenDraft.trim()) {
      await sendExtensionMessage({
        type: "ui:setWorkerToken",
        origin: cleanUrl,
        token: workerTokenDraft.trim(),
      });
      setWorkerTokenDraft("");
    }
    if (options.grantConsent) {
      await sendExtensionMessage({
        type: "ui:requestOriginPermission",
        origin: cleanUrl,
        role: "worker",
        requestBrowserPermission: false,
      });
    }
    if (!options.skipReload) {
      await loadState();
    }
    return true;
  }

  async function testWorkerHealth(): Promise<void> {
    setBusyWorker(true);
    showNotice("Checking OCR text scanner…", "info");
    try {
      const ok = await saveWorker({ grantConsent: true });
      if (!ok) return;
      const res = await sendExtensionMessage({ type: "ui:testWorkerHealth" });
      if (res.ok && res.kind === "data") {
        setWorkerHealthOk(true);
        setWorkerHealthOut(JSON.stringify(res.data, null, 2));
        showNotice("OCR text scanner is connected and ready.", "ok");
        await loadState();
      } else if (!res.ok) {
        setWorkerHealthOk(false);
        setWorkerHealthOut(res.message);
        showNotice(res.message, "error");
      }
    } finally {
      setBusyWorker(false);
    }
  }

  async function saveWorkerToken(): Promise<void> {
    await sendExtensionMessage({
      type: "ui:setWorkerToken",
      origin: workerUrl.trim(),
      token: workerTokenDraft,
    });
    setWorkerTokenDraft("");
    showNotice("Paired OCR token saved.", "ok");
    await loadState();
  }

  async function commitProviderSettings(
    options: { grantConsent?: boolean; requestHostIfRemote?: boolean } = {},
  ): Promise<boolean> {
    if (!snapshot) return false;
    const cleanUrl = providerUrlDraft.trim();
    const cleanModel = providerModelDraft.trim();
    if (!cleanUrl || !cleanModel) {
      showNotice("Enter both an API URL and a Model name.", "error");
      return false;
    }

    let resolvedOrigin = "";
    try {
      resolvedOrigin = resolveProviderUrls(cleanUrl).origin;
    } catch (err) {
      showNotice(err instanceof Error ? err.message : "Invalid API URL.", "error");
      return false;
    }

    const inferredRoute: ProviderRoute =
      providerRouteDraft === "paired" ? "paired" : inferRouteFromUrl(cleanUrl);
    setProviderRouteDraft(inferredRoute);

    // Chrome/Edge/Firefox MV3 background fetch needs host permission for remote HTTPS origins!
    // Must be called directly inside this user click handler before awaiting unrelated messages.
    if (options.requestHostIfRemote && !isLoopbackUrl(resolvedOrigin)) {
      const perm = await requestOriginHostPermissionInUserGesture(resolvedOrigin);
      if (!perm.granted) {
        showNotice(
          perm.error ??
            `Browser permission is required for ${resolvedOrigin} so the extension can call your AI provider.`,
          "error",
        );
        return false;
      }
    }

    const existing = snapshot.providers[selectedPresetId];
    const presetDefault = PROVIDER_PRESETS.find((p) => p.id === selectedPresetId)?.baseUrl;
    const effectiveJsonMode =
      presetDefault && cleanUrl !== presetDefault && existing?.jsonMode === "required"
        ? "auto"
        : (existing?.jsonMode ?? "auto");

    const nextCfg: ProviderConfig = {
      id: selectedPresetId,
      revision: (existing?.revision ?? 0) + 1,
      baseUrl: cleanUrl,
      model: cleanModel,
      route: inferredRoute,
      mode: providerModeDraft,
      jsonMode: effectiveJsonMode,
      timeoutMs: Math.max(90_000, existing?.timeoutMs ?? 90_000),
      maxConcurrency: existing?.maxConcurrency ?? (inferredRoute === "loopback" ? 1 : 2),
    };

    const nextNetwork: NetworkMode =
      inferredRoute === "cloud" && snapshot.network === "local-only" ? "online" : snapshot.network;

    const updateRes = await sendExtensionMessage({
      type: "ui:updateSettings",
      translation: {
        primaryProviderId: selectedPresetId,
        prompt: promptDraft,
        network: nextNetwork,
      },
      provider: nextCfg,
    });
    if (!updateRes.ok) {
      showNotice(updateRes.message, "error");
      return false;
    }

    // Automatically bind the typed API key so users never miss a separate "Bind Key" click
    if (providerKeyDraft.trim()) {
      await sendExtensionMessage({
        type: "ui:setProviderCredential",
        providerId: selectedPresetId,
        origin: resolvedOrigin,
        apiKey: providerKeyDraft.trim(),
      });
      setProviderKeyDraft("");
    }

    if (options.grantConsent) {
      await sendExtensionMessage({
        type: "ui:setProviderConsent",
        providerId: selectedPresetId,
        allowVision: providerModeDraft === "vision",
        revoked: false,
      });
    }

    await loadState();
    return true;
  }

  async function saveProviderKey(): Promise<void> {
    if (!("origin" in normalizedUrlPreview)) {
      showNotice("Enter a valid API URL before saving an API key.", "error");
      return;
    }
    await sendExtensionMessage({
      type: "ui:setProviderCredential",
      providerId: selectedPresetId,
      origin: normalizedUrlPreview.origin,
      apiKey: providerKeyDraft,
    });
    setProviderKeyDraft("");
    showNotice(`API key saved for ${normalizedUrlPreview.origin}.`, "ok");
    await loadState();
  }

  async function toggleRememberCredentials(enabled: boolean): Promise<void> {
    const res = await sendExtensionMessage({
      type: "ui:updateSettings",
      rememberCredentials: { enabled, riskAcknowledged: true },
    });
    if (!res.ok) {
      showNotice(res.message, "error");
      return;
    }
    setRememberRiskAck(enabled);
    showNotice(
      enabled
        ? "API key will be remembered on this device."
        : "API key set to memory-only (clears when browser closes).",
      "ok",
    );
    await loadState();
  }

  async function handleFetchModels(): Promise<void> {
    setBusyProvider(true);
    try {
      const ok = await commitProviderSettings({ grantConsent: true, requestHostIfRemote: true });
      if (!ok) return;
      const res = await sendExtensionMessage({
        type: "ui:fetchModels",
        providerId: selectedPresetId,
      });
      if (res.ok && res.kind === "data") {
        const data = res.data as FetchModelsResult;
        if (data.ok) {
          setDiscoveredModels(data.models);
          showNotice(`Fetched ${data.models.length} model(s) from ${data.origin}.`, "ok");
        } else {
          showNotice(
            data.error ?? "Could not load model list — type the model name manually.",
            "error",
          );
        }
      } else if (!res.ok) {
        showNotice(res.message, "error");
      }
    } finally {
      setBusyProvider(false);
    }
  }

  async function handlePreviewTest(probeVision = false): Promise<void> {
    const ok = await commitProviderSettings({ grantConsent: false, requestHostIfRemote: false });
    if (!ok) return;
    const res = await sendExtensionMessage({
      type: "ui:testProviderPreview",
      providerId: selectedPresetId,
      probeVision,
    });
    if (res.ok && res.kind === "data") {
      setTestResult(res.data as TestConnectionResult);
      showNotice("Preview ready below.", "info");
    } else if (!res.ok) {
      showNotice(res.message, "error");
    }
  }

  async function handleSaveAndTestProvider(probeVision = false): Promise<void> {
    setBusyProvider(true);
    showNotice("Testing AI connection…", "info");
    try {
      const ok = await commitProviderSettings({ grantConsent: true, requestHostIfRemote: true });
      if (!ok) return;
      const res = await sendExtensionMessage({
        type: "ui:testProviderSend",
        providerId: selectedPresetId,
        probeVision,
      });
      if (res.ok && res.kind === "data") {
        const result = res.data as TestConnectionResult;
        setTestResult(result);
        if (result.ok) {
          showNotice(`Connected! Model "${result.model}" is ready to translate.`, "ok");
        } else {
          showNotice(result.error ?? "Connection test failed.", "error");
        }
      } else if (!res.ok) {
        showNotice(res.message, "error");
      }
    } finally {
      setBusyProvider(false);
    }
  }

  async function handleSaveFallback(): Promise<void> {
    if (!fallbackProviderId) {
      await sendExtensionMessage({
        type: "ui:updateSettings",
        translation: { fallbackProviderId: undefined },
      });
      showNotice("Backup provider cleared.", "ok");
      await loadState();
      return;
    }
    if (!fallbackWarningAck) {
      showNotice("Confirm the shared context & billing warning before enabling backup.", "error");
      return;
    }
    await sendExtensionMessage({
      type: "ui:updateSettings",
      translation: { fallbackProviderId },
    });
    await sendExtensionMessage({
      type: "ui:setProviderConsent",
      providerId: fallbackProviderId,
      allowVision: false,
      revoked: false,
      allowFallbackFromProviderId: selectedPresetId,
      fallbackTriggers,
    });
    showNotice(`Backup provider approved: ${fallbackProviderId}.`, "ok");
    await loadState();
  }

  return (
    <div className="mx-auto max-w-4xl p-6 flex flex-col gap-5 text-sm text-slate-100">
      <header className="flex items-center justify-between border-b border-slate-800 pb-4">
        <div>
          <h1 className="text-xl font-bold text-white">Manglify Extension Settings</h1>
          <p className="text-xs text-slate-400">
            Connect your AI translator and local OCR scanner. Your API keys stay on this device.
          </p>
        </div>
        <span className="rounded-full border border-slate-700 bg-slate-900 px-3 py-1 text-xs">
          Mode: <strong>{snapshot.network}</strong>
        </span>
      </header>

      {/* Prominent One-Click CDN Approval Banner (when opened from a manhwa site) */}
      {requestedCdnBanner && (
        <section
          data-testid="options-cdn-banner"
          className="rounded-xl border-2 border-sky-500 bg-sky-950/60 p-4 flex flex-wrap items-center justify-between gap-3"
        >
          <div className="text-xs text-sky-100">
            <div className="text-sm font-bold text-white">Allow Manga Image Server</div>
            <p className="mt-1">
              Allow Manglify to download comic images from{" "}
              <code className="font-mono text-sky-300">{requestedCdnBanner}</code> so it can detect
              and translate speech bubbles.
            </p>
          </div>
          <button
            type="button"
            data-testid="options-allow-banner-cdn"
            onClick={() => {
              void grantCdnOriginDirect(requestedCdnBanner);
            }}
            className="rounded-lg bg-sky-600 px-4 py-2 text-xs font-bold text-white hover:bg-sky-500"
          >
            Allow {requestedCdnBanner}
          </button>
        </section>
      )}

      {statusMsg && (
        <div
          role="status"
          data-testid="options-status"
          className={`rounded-xl border px-4 py-2.5 text-xs font-medium ${
            statusKind === "ok"
              ? "border-emerald-700/80 bg-emerald-950/50 text-emerald-200"
              : statusKind === "error"
                ? "border-rose-700/80 bg-rose-950/50 text-rose-200"
                : "border-sky-700/70 bg-sky-950/40 text-sky-200"
          }`}
        >
          {statusMsg}
        </div>
      )}

      {/* 1. Translation Engine (Chrome Built-in or AI Provider) */}
      <section className="rounded-2xl border border-slate-800 bg-slate-900/80 p-5 flex flex-col gap-4 text-xs">
        <div className="flex items-center justify-between gap-2">
          <div>
            <h2 className="text-sm font-bold text-white">1. Translator</h2>
            <p className="mt-0.5 text-slate-400">
              Choose Chrome&apos;s free on-device translator (no API key) or an AI provider for
              richer dialogue context.
            </p>
          </div>
          {snapshot.translationEngine === "chrome-builtin" ? (
            <span className="rounded-full bg-emerald-950 px-2.5 py-0.5 text-[11px] font-semibold text-emerald-300">
              Chrome On-Device (No Key)
            </span>
          ) : (
            <span
              className={`rounded-full px-2.5 py-0.5 text-[11px] font-semibold ${
                activeProviderCfg?.hasCredential
                  ? "bg-emerald-950 text-emerald-300"
                  : "bg-slate-800 text-slate-400"
              }`}
            >
              API Key: {activeProviderCfg?.hasCredential ? "Saved" : "Not set"}
            </span>
          )}
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
          <button
            type="button"
            data-testid="options-engine-chrome"
            aria-pressed={snapshot.translationEngine === "chrome-builtin"}
            onClick={() => {
              void selectTranslationEngine("chrome-builtin");
            }}
            className={`rounded-xl border p-3 text-left transition ${
              snapshot.translationEngine === "chrome-builtin"
                ? "border-emerald-500 bg-emerald-950/40"
                : "border-slate-700 bg-slate-950/60 hover:border-slate-500"
            }`}
          >
            <div className="flex items-center justify-between gap-2">
              <span className="font-bold text-white">Chrome Built-in Translator</span>
              <span className="rounded bg-emerald-900/70 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-200">
                Free · No API Key
              </span>
            </div>
            <p className="mt-1 text-[11px] text-slate-400">
              Runs locally on Chrome 138+ desktop after a one-time language download. Never sends
              dialogue to remote AI servers.
            </p>
          </button>

          <button
            type="button"
            data-testid="options-engine-ai"
            aria-pressed={snapshot.translationEngine !== "chrome-builtin"}
            onClick={() => {
              void selectTranslationEngine("ai-provider");
            }}
            className={`rounded-xl border p-3 text-left transition ${
              snapshot.translationEngine !== "chrome-builtin"
                ? "border-sky-500 bg-sky-950/40"
                : "border-slate-700 bg-slate-950/60 hover:border-slate-500"
            }`}
          >
            <div className="flex items-center justify-between gap-2">
              <span className="font-bold text-white">AI Provider (LLM)</span>
              <span className="rounded bg-sky-900/70 px-1.5 py-0.5 text-[10px] font-semibold text-sky-200">
                Best Dialogue Quality
              </span>
            </div>
            <p className="mt-1 text-[11px] text-slate-400">
              Uses OpenAI, DeepSeek, Gemini, OpenRouter, Ollama, or any OpenAI-compatible API with
              batched chapter requests.
            </p>
          </button>
        </div>

        {/* Chrome On-Device Translator Test & Download Panel */}
        <div
          data-testid="options-chrome-panel"
          className="rounded-xl border border-slate-800 bg-slate-950/70 p-3.5 flex flex-col gap-2.5"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="font-semibold text-slate-200">
              Chrome On-Device Language Pack &amp; Sample Test
            </div>
            {chromeAvailability && (
              <span
                data-testid="options-chrome-availability"
                className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${
                  chromeAvailability.status === "available"
                    ? "bg-emerald-950 text-emerald-300"
                    : chromeAvailability.status === "downloadable" ||
                        chromeAvailability.status === "downloading"
                      ? "bg-sky-950 text-sky-300"
                      : "bg-amber-950 text-amber-300"
                }`}
              >
                {chromeAvailability.status === "available"
                  ? "Installed & Ready"
                  : chromeAvailability.status === "downloadable"
                    ? "Ready to Download"
                    : chromeAvailability.status === "downloading"
                      ? "Downloading…"
                      : "Unsupported in this browser"}
              </span>
            )}
          </div>
          {chromeAvailability && (
            <p className="text-[11px] text-slate-400">{chromeAvailability.message}</p>
          )}
          <div className="flex flex-wrap items-center gap-2">
            <select
              data-testid="options-chrome-lang"
              aria-label="Chrome Translator test language"
              value={chromeLang}
              onChange={(e) => setChromeLang(e.target.value as ChromeSupportedSourceLang)}
              className="rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-slate-100"
            >
              <option value="ja">Japanese → English</option>
              <option value="ko">Korean → English</option>
              <option value="zh">Chinese → English</option>
            </select>
            <button
              type="button"
              data-testid="options-chrome-sample-btn"
              disabled={chromeSampleBusy}
              onClick={() => {
                void handleRunChromeSample();
              }}
              className="rounded-lg bg-emerald-600 px-3.5 py-1.5 font-semibold text-white hover:bg-emerald-500 disabled:opacity-50"
            >
              {chromeSampleBusy
                ? chromeDownloadPct !== null
                  ? `Downloading (${chromeDownloadPct}%)…`
                  : "Testing…"
                : chromeAvailability?.status === "downloadable"
                  ? "Download Pack & Test Sample"
                  : "Test Sample Translation"}
            </button>
          </div>
          {chromeSampleResult && (
            <div
              data-testid="options-chrome-sample-result"
              className={`rounded-lg border p-2.5 text-[11px] ${
                chromeSampleResult.ok
                  ? "border-emerald-800 bg-emerald-950/40 text-emerald-200"
                  : "border-rose-800 bg-rose-950/40 text-rose-200"
              }`}
            >
              {chromeSampleResult.ok ? (
                <div className="flex flex-col gap-1">
                  <div>
                    <span className="text-slate-400">Source:</span>{" "}
                    {chromeSampleResult.sampleSource}
                  </div>
                  <div>
                    <span className="text-slate-400">English:</span>{" "}
                    <strong>{chromeSampleResult.sampleTranslated}</strong>
                  </div>
                </div>
              ) : (
                chromeSampleResult.message
              )}
            </div>
          )}
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
          <label className="flex flex-col gap-1 text-slate-300">
            <span className="font-medium">Provider</span>
            <select
              data-testid="options-provider-preset"
              value={selectedPresetId}
              onChange={(e) => {
                const nextId = e.target.value;
                setSelectedPresetId(nextId);
                const existing = snapshot.providers[nextId];
                const preset = PROVIDER_PRESETS.find((p) => p.id === nextId);
                if (existing) {
                  setProviderUrlDraft(existing.baseUrl);
                  setProviderModelDraft(existing.model);
                  setProviderRouteDraft(existing.route);
                  setProviderModeDraft(existing.mode);
                } else if (preset) {
                  setProviderUrlDraft(preset.baseUrl);
                  setProviderModelDraft(preset.defaultModel);
                  setProviderRouteDraft(preset.route);
                  setProviderModeDraft(preset.mode);
                }
              }}
              className="rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-slate-100"
            >
              {PROVIDER_PRESETS.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </label>

          <label className="flex flex-col gap-1 text-slate-300">
            <span className="font-medium">API URL</span>
            <input
              data-testid="options-provider-url"
              type="url"
              placeholder="https://api.openai.com/v1"
              value={providerUrlDraft}
              onChange={(e) => {
                const nextUrl = e.target.value;
                setProviderUrlDraft(nextUrl);
                setProviderRouteDraft(inferRouteFromUrl(nextUrl));
              }}
              className="rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-slate-100"
            />
          </label>

          <label className="flex flex-col gap-1 text-slate-300">
            <span className="font-medium">Model</span>
            <div className="flex gap-2">
              <input
                data-testid="options-provider-model"
                type="text"
                placeholder="gpt-4.1-mini"
                value={providerModelDraft}
                onChange={(e) => setProviderModelDraft(e.target.value)}
                className="min-w-0 flex-1 rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-slate-100"
              />
              <button
                type="button"
                data-testid="options-fetch-models"
                disabled={busyProvider}
                onClick={() => {
                  void handleFetchModels();
                }}
                className="shrink-0 rounded-lg border border-slate-700 bg-slate-800 px-3 py-2 font-semibold hover:bg-slate-700 disabled:opacity-50"
              >
                Load Models
              </button>
            </div>
          </label>

          <label className="flex flex-col gap-1 text-slate-300">
            <span className="font-medium">
              API Key{" "}
              <span className="font-normal text-slate-500">
                {providerRouteDraft === "loopback" ? "(optional for local AI)" : ""}
              </span>
            </span>
            <div className="flex gap-2">
              <input
                data-testid="options-provider-key"
                type="password"
                autoComplete="off"
                placeholder={
                  activeProviderCfg?.hasCredential
                    ? "Key saved — paste a new key to replace"
                    : "Paste your API key"
                }
                value={providerKeyDraft}
                onChange={(e) => setProviderKeyDraft(e.target.value)}
                className="min-w-0 flex-1 rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-slate-100"
              />
              <button
                type="button"
                data-testid="options-save-key"
                onClick={() => {
                  void saveProviderKey();
                }}
                className="shrink-0 rounded-lg border border-slate-700 bg-slate-800 px-3 py-2 font-semibold hover:bg-slate-700"
              >
                Save Key
              </button>
            </div>
          </label>
        </div>

        {discoveredModels.length > 0 && (
          <div className="flex items-center gap-2">
            <span className="text-slate-400">Pick a model:</span>
            <select
              aria-label="Select discovered model"
              value={providerModelDraft}
              onChange={(e) => {
                if (e.target.value) setProviderModelDraft(e.target.value);
              }}
              className="rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-slate-100"
            >
              <option value="">Choose model…</option>
              {discoveredModels.map((m) => (
                <option key={m} value={m}>
                  {m}
                </option>
              ))}
            </select>
          </div>
        )}

        <div className="flex flex-col gap-2 text-slate-300">
          <label className="flex items-center gap-2 cursor-pointer">
            <input
              type="checkbox"
              data-testid="options-remember-key"
              checked={rememberRiskAck}
              onChange={(e) => {
                void toggleRememberCredentials(e.target.checked);
              }}
            />
            <span>Remember API key in this browser (stays on your device)</span>
          </label>
          <label className="flex items-center gap-2 cursor-pointer">
            <input
              type="checkbox"
              data-testid="options-provider-consent"
              checked={providerConsentActive}
              onChange={(e) => {
                const checked = e.target.checked;
                refreshSeqRef.current += 1;
                setSnapshot((prev) => {
                  if (!prev) return prev;
                  const cfg = prev.providers[selectedPresetId];
                  const nextProviders = { ...prev.consents.providers };
                  if (cfg) {
                    nextProviders[selectedPresetId] = {
                      providerId: selectedPresetId,
                      origin: cfg.origin,
                      route: cfg.route,
                      allowVision: Boolean(activeProviderConsent?.allowVision),
                      revoked: !checked,
                      grantedAt: Date.now(),
                    };
                  }
                  return {
                    ...prev,
                    consents: { ...prev.consents, providers: nextProviders },
                  };
                });
                void (async () => {
                  await sendExtensionMessage({
                    type: "ui:setProviderConsent",
                    providerId: selectedPresetId,
                    allowVision: Boolean(activeProviderConsent?.allowVision),
                    revoked: !checked,
                  });
                  await loadState();
                })();
              }}
            />
            <span>
              Allow sending extracted dialogue text to{" "}
              <code className="text-sky-300">
                {"origin" in normalizedUrlPreview ? normalizedUrlPreview.origin : providerUrlDraft}
              </code>
            </span>
          </label>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            data-testid="options-send-test"
            disabled={busyProvider}
            onClick={() => {
              void handleSaveAndTestProvider(false);
            }}
            className="rounded-lg bg-sky-600 px-4 py-2 font-semibold text-white hover:bg-sky-500 disabled:opacity-50"
          >
            {busyProvider ? "Testing…" : "Save & Test Connection"}
          </button>
          <button
            type="button"
            data-testid="options-save-provider"
            disabled={busyProvider}
            onClick={() => {
              void commitProviderSettings({ grantConsent: true, requestHostIfRemote: true }).then(
                (ok) => {
                  if (ok) showNotice("AI translator settings saved.", "ok");
                },
              );
            }}
            className="rounded-lg border border-slate-700 bg-slate-800 px-4 py-2 font-semibold hover:bg-slate-700 disabled:opacity-50"
          >
            Save
          </button>
        </div>

        {testResult && (
          <div
            data-testid="options-test-preview"
            className="rounded-lg border border-slate-700 bg-slate-950 p-3 text-[11px]"
          >
            <div>
              Destination: <strong>{testResult.endpointUrl}</strong> · Model:{" "}
              <strong>{testResult.model}</strong> · Text cap:{" "}
              <strong>{testResult.capabilities.text}</strong>
            </div>
            <pre className="mt-1 overflow-x-auto text-slate-300">
              {JSON.stringify(testResult.preview.payload, null, 2)}
            </pre>
          </div>
        )}
      </section>

      {/* 2. Local Text Scanner (OCR) */}
      <section className="rounded-2xl border border-slate-800 bg-slate-900/80 p-5 flex flex-col gap-3 text-xs">
        <div className="flex items-center justify-between gap-2">
          <div>
            <h2 className="text-sm font-bold text-white">2. Local Text Scanner (OCR)</h2>
            <p className="mt-0.5 text-slate-400">
              Automatically finds speech bubbles and reads Japanese, Korean, and Chinese text on
              your PC.
            </p>
          </div>
          {workerHealthOk !== null && (
            <span
              className={`rounded-full px-2.5 py-0.5 text-[11px] font-semibold ${
                workerHealthOk ? "bg-emerald-950 text-emerald-300" : "bg-rose-950 text-rose-300"
              }`}
            >
              {workerHealthOk ? "Connected" : "Offline"}
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-end gap-2">
          <label className="flex min-w-[240px] flex-1 flex-col gap-1 text-slate-300">
            <span className="font-medium">OCR Service URL</span>
            <input
              data-testid="options-worker-url"
              type="url"
              value={workerUrl}
              onChange={(e) => {
                setWorkerUrl(e.target.value);
                setWorkerRoute(inferRouteFromUrl(e.target.value));
              }}
              className="rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-slate-100"
            />
          </label>
          <button
            type="button"
            data-testid="options-test-worker"
            disabled={busyWorker}
            onClick={() => {
              void testWorkerHealth();
            }}
            className="rounded-lg bg-emerald-600 px-4 py-2 font-semibold text-white hover:bg-emerald-500 disabled:opacity-50"
          >
            {busyWorker ? "Checking…" : "Save & Check"}
          </button>
          <button
            type="button"
            data-testid="options-save-worker"
            disabled={busyWorker}
            onClick={() => {
              void saveWorker({ grantConsent: true }).then((ok) => {
                if (ok) showNotice("OCR settings saved.", "ok");
              });
            }}
            className="rounded-lg border border-slate-700 bg-slate-800 px-3 py-2 font-semibold hover:bg-slate-700 disabled:opacity-50"
          >
            Save
          </button>
        </div>

        <label className="flex items-center gap-2 text-slate-300 cursor-pointer">
          <input
            type="checkbox"
            data-testid="options-worker-consent"
            checked={snapshot.consents.workerGranted}
            onChange={(e) => {
              const checked = e.target.checked;
              refreshSeqRef.current += 1;
              setSnapshot((prev) =>
                prev
                  ? {
                      ...prev,
                      consents: { ...prev.consents, workerGranted: checked },
                    }
                  : prev,
              );
              void (async () => {
                await saveWorker({ skipReload: true });
                await sendExtensionMessage({
                  type: checked ? "ui:requestOriginPermission" : "ui:revokeOriginPermission",
                  origin: workerUrl.trim(),
                  role: "worker",
                  ...(checked
                    ? { requestBrowserPermission: false }
                    : { removeBrowserPermission: false }),
                });
                await loadState();
              })();
            }}
          />
          <span>Allow sending manga page images to this OCR scanner</span>
        </label>

        {workerHealthOut && (
          <pre
            data-testid="options-worker-health-out"
            className="rounded-lg bg-slate-950 p-2.5 text-[11px] text-emerald-300 overflow-x-auto"
          >
            {workerHealthOut}
          </pre>
        )}
      </section>

      {/* 3. Site & Image Server Permissions (always easy to find) */}
      <section className="rounded-2xl border border-slate-800 bg-slate-900/80 p-5 flex flex-col gap-3 text-xs">
        <h2 className="text-sm font-bold text-white">3. Site &amp; Image Server Permissions</h2>
        <p className="text-slate-400">
          Allow or revoke manga sites and image CDNs (for sites that host images on another domain).
        </p>
        <div className="flex flex-wrap gap-2">
          <input
            type="url"
            data-testid="options-cdn-origin"
            placeholder="https://img01.manhwa-site.example"
            value={cdnOriginDraft}
            onChange={(e) => setCdnOriginDraft(e.target.value)}
            className="flex-1 min-w-[220px] rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-slate-100"
          />
          <button
            type="button"
            data-testid="options-grant-cdn"
            onClick={() => {
              void grantCdnOriginDirect(cdnOriginDraft);
            }}
            className="rounded-lg border border-slate-700 bg-slate-800 px-3 py-2 font-semibold hover:bg-slate-700"
          >
            Allow Image Server
          </button>
        </div>

        <div className="flex flex-col gap-2">
          {Object.values(snapshot.sitePreferences).map((pref) => (
            <div
              key={pref.origin}
              className="flex items-center justify-between rounded-lg border border-slate-800 bg-slate-950 px-3 py-2"
            >
              <div>
                <strong>{pref.origin}</strong> · Auto-activate:{" "}
                {pref.autoActivateOptIn ? "On" : "Off"} · Lang: {pref.sourceLang} (
                {pref.readingDirection})
              </div>
              <button
                type="button"
                onClick={() => {
                  void sendExtensionMessage({
                    type: "ui:revokeOriginPermission",
                    origin: pref.origin,
                    role: "site",
                    removeBrowserPermission: true,
                  }).then(() => loadState());
                }}
                className="rounded border border-rose-800 bg-rose-950 px-2 py-1 text-[11px] text-rose-200"
              >
                Revoke Site
              </button>
            </div>
          ))}
          {Object.values(snapshot.consents.cdn).map((cdn) => (
            <div
              key={cdn.origin}
              className="flex items-center justify-between rounded-lg border border-slate-800 bg-slate-950 px-3 py-2"
            >
              <div>
                Image server <strong>{cdn.origin}</strong> ·{" "}
                {cdn.revoked ? "Revoked / Denied" : "Allowed"}
              </div>
              <button
                type="button"
                onClick={() => {
                  void sendExtensionMessage({
                    type: "ui:revokeOriginPermission",
                    origin: cdn.origin,
                    role: "cdn",
                    removeBrowserPermission: true,
                  }).then(() => loadState());
                }}
                className="rounded border border-rose-800 bg-rose-950 px-2 py-1 text-[11px] text-rose-200"
              >
                Revoke
              </button>
            </div>
          ))}
        </div>
      </section>

      {/* Collapsible Advanced Settings */}
      <details
        data-testid="options-advanced"
        className="rounded-2xl border border-slate-800 bg-slate-900/60 p-5 text-xs"
      >
        <summary
          data-testid="options-advanced-toggle"
          className="cursor-pointer select-none text-sm font-bold text-slate-200 hover:text-white"
        >
          Advanced Settings (Network Mode, Paired PC, Prompt, Glossaries, Privacy &amp; Backup)
        </summary>

        <div className="mt-4 flex flex-col gap-5">
          {/* Network Mode */}
          <div>
            <h3 className="font-semibold text-white">Network Access</h3>
            <div className="mt-2 grid grid-cols-1 md:grid-cols-3 gap-2.5">
              {(
                [
                  ["local-only", "Local only", "Only allow services running on this PC."],
                  ["paired", "Paired PC", "Allow local services and a paired PC over HTTPS."],
                  ["online", "Online", "Allow approved cloud AI providers over HTTPS."],
                ] as const
              ).map(([mode, label, desc]) => (
                <button
                  key={mode}
                  type="button"
                  data-testid={`network-mode-${mode}`}
                  onClick={() => {
                    void saveNetworkMode(mode);
                  }}
                  className={`rounded-xl border p-3 text-left ${
                    snapshot.network === mode
                      ? "border-sky-500 bg-sky-950/50"
                      : "border-slate-700 bg-slate-950 hover:border-slate-600"
                  }`}
                >
                  <div className="font-semibold">{label}</div>
                  <div className="text-[11px] text-slate-400 mt-1">{desc}</div>
                </button>
              ))}
            </div>
          </div>

          {/* Technical Route, Quality, Prompt & Test Preview */}
          <div className="border-t border-slate-800 pt-4 flex flex-col gap-3">
            <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
              <label className="flex flex-col gap-1 text-slate-300">
                OCR Route
                <select
                  data-testid="options-worker-route"
                  value={workerRoute}
                  onChange={(e) => setWorkerRoute(e.target.value as ProviderRoute)}
                  className="rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-slate-100"
                >
                  <option value="loopback">Local PC</option>
                  <option value="paired">Paired PC (HTTPS)</option>
                  <option value="cloud">Remote HTTPS</option>
                </select>
              </label>
              <label className="flex flex-col gap-1 text-slate-300">
                AI Route
                <select
                  data-testid="options-provider-route"
                  value={providerRouteDraft}
                  onChange={(e) => setProviderRouteDraft(e.target.value as ProviderRoute)}
                  className="rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-slate-100"
                >
                  <option value="loopback">Local PC</option>
                  <option value="paired">Paired PC</option>
                  <option value="cloud">Cloud HTTPS</option>
                </select>
              </label>
              <label className="flex flex-col gap-1 text-slate-300">
                Translation Style
                <select
                  value={snapshot.quality}
                  onChange={(e) => {
                    void sendExtensionMessage({
                      type: "ui:updateSettings",
                      translation: { quality: e.target.value as QualityPresetName },
                    }).then(() => loadState());
                  }}
                  className="rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-slate-100"
                >
                  {Object.values(QUALITY_PRESETS).map((q) => (
                    <option key={q.name} value={q.name}>
                      {q.name} — {q.description}
                    </option>
                  ))}
                </select>
              </label>
            </div>

            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                data-testid="options-grant-worker-host"
                onClick={() => {
                  void saveWorker({ requestHostPermission: true });
                }}
                className="rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 font-semibold hover:bg-slate-700"
              >
                Request OCR Browser Host Permission
              </button>
              <button
                type="button"
                data-testid="options-preview-test"
                onClick={() => {
                  void handlePreviewTest(false);
                }}
                className="rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 font-semibold hover:bg-slate-700"
              >
                Inspect Test Request
              </button>
            </div>

            <label className="flex flex-col gap-1 text-slate-300">
              Custom Translation Prompt
              <textarea
                rows={3}
                value={promptDraft}
                onChange={(e) => setPromptDraft(e.target.value)}
                className="rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-slate-100"
              />
            </label>

            <label className="flex flex-col gap-1 text-slate-300">
              Backup AI Provider (optional)
              <select
                value={fallbackProviderId}
                onChange={(e) => setFallbackProviderId(e.target.value)}
                className="rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-slate-100"
              >
                <option value="">None (recommended)</option>
                {PROVIDER_PRESETS.filter((p) => p.id !== selectedPresetId).map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            </label>

            {fallbackProviderId && (
              <div className="rounded border border-amber-700 bg-amber-950/50 p-3 flex flex-col gap-2">
                <label className="flex items-start gap-2 cursor-pointer text-amber-200">
                  <input
                    type="checkbox"
                    checked={fallbackWarningAck}
                    onChange={(e) => setFallbackWarningAck(e.target.checked)}
                  />
                  <span>
                    Switching to backup sends dialogue text &amp; context to {fallbackProviderId}{" "}
                    and may incur charges.
                  </span>
                </label>
                <div className="flex flex-wrap gap-2 items-center">
                  {(["rate_limit", "unavailable", "timeout", "error"] as const).map((trig) => (
                    <label key={trig} className="flex items-center gap-1">
                      <input
                        type="checkbox"
                        checked={fallbackTriggers.includes(trig)}
                        onChange={(e) => {
                          setFallbackTriggers((prev) =>
                            e.target.checked ? [...prev, trig] : prev.filter((t) => t !== trig),
                          );
                        }}
                      />
                      {trig}
                    </label>
                  ))}
                  <button
                    type="button"
                    onClick={() => {
                      void handleSaveFallback();
                    }}
                    className="rounded bg-amber-600 px-2.5 py-1 font-semibold text-slate-950"
                  >
                    Save Backup Consent
                  </button>
                </div>
              </div>
            )}
          </div>

          {/* Paired Phone-to-PC Authentication */}
          <div className="border-t border-slate-800 pt-4 flex flex-col gap-2">
            <h3 className="font-semibold text-white">
              Paired Phone-to-PC Connection ({snapshot.worker.hasToken ? "Token saved" : "No token"}
              )
            </h3>
            <div className="grid grid-cols-1 md:grid-cols-3 gap-2">
              <input
                type="url"
                data-testid="options-pair-origin"
                placeholder="https://pc-pair.example:8443"
                value={pairOriginDraft}
                onChange={(e) => setPairOriginDraft(e.target.value)}
                className="rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5"
              />
              <input
                type="text"
                data-testid="options-pair-label"
                placeholder="Device label"
                value={pairLabelDraft}
                onChange={(e) => setPairLabelDraft(e.target.value)}
                className="rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5"
              />
              <button
                type="button"
                data-testid="options-approve-pairing"
                onClick={() => {
                  if (!pairOriginDraft.trim()) return;
                  void sendExtensionMessage({
                    type: "ui:updateSettings",
                    pairing: {
                      origin: pairOriginDraft,
                      deviceLabel: pairLabelDraft,
                      approve: true,
                    },
                  }).then((res) => {
                    showNotice(
                      res.ok ? `Approved paired PC origin ${pairOriginDraft.trim()}.` : res.message,
                      res.ok ? "ok" : "error",
                    );
                    void loadState();
                  });
                }}
                className="rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 font-semibold hover:bg-slate-700"
              >
                Approve Paired PC
              </button>
            </div>
            <div className="flex gap-2">
              <input
                type="password"
                data-testid="options-worker-token"
                placeholder="Paired OCR Bearer token (never exported)"
                value={workerTokenDraft}
                onChange={(e) => setWorkerTokenDraft(e.target.value)}
                className="flex-1 rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5"
              />
              <button
                type="button"
                data-testid="options-save-worker-token"
                onClick={() => {
                  void saveWorkerToken();
                }}
                className="rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 font-semibold hover:bg-slate-700"
              >
                Save Paired Token
              </button>
            </div>
            {Object.values(snapshot.consents.pairings).length > 0 && (
              <div className="flex flex-col gap-1.5 pt-1">
                {Object.values(snapshot.consents.pairings).map((pair) => (
                  <div
                    key={pair.origin}
                    className="flex items-center justify-between rounded border border-slate-800 bg-slate-950 px-3 py-2"
                  >
                    <div>
                      <strong>{pair.deviceLabel}</strong> · <code>{pair.origin}</code> ·{" "}
                      {pair.revoked ? "Revoked" : "Approved"}
                    </div>
                    {!pair.revoked && (
                      <button
                        type="button"
                        data-testid="options-revoke-pairing"
                        onClick={() => {
                          void sendExtensionMessage({
                            type: "ui:updateSettings",
                            pairing: {
                              origin: pair.origin,
                              deviceLabel: pair.deviceLabel,
                              approve: false,
                            },
                          }).then((res) => {
                            showNotice(
                              res.ok
                                ? `Revoked pairing and cleared credentials for ${pair.origin}.`
                                : res.message,
                              res.ok ? "ok" : "error",
                            );
                            void loadState();
                          });
                        }}
                        className="rounded border border-rose-800 bg-rose-950 px-2 py-1 text-[11px] text-rose-200 hover:bg-rose-900"
                      >
                        Revoke Pairing
                      </button>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Glossaries & Name Suggestions */}
          <div className="border-t border-slate-800 pt-4 flex flex-col gap-2">
            <h3 className="font-semibold text-white">Series Glossaries &amp; Name Suggestions</h3>
            <div className="flex flex-wrap gap-2 items-center">
              <input
                type="text"
                placeholder="Series ID"
                value={glossarySeriesDraft}
                onChange={(e) => setGlossarySeriesDraft(e.target.value)}
                className="rounded border border-slate-700 bg-slate-950 px-2 py-1"
              />
              <input
                type="text"
                placeholder="Original term"
                value={glossarySourceDraft}
                onChange={(e) => setGlossarySourceDraft(e.target.value)}
                className="rounded border border-slate-700 bg-slate-950 px-2 py-1"
              />
              <input
                type="text"
                placeholder="English term"
                value={glossaryTargetDraft}
                onChange={(e) => setGlossaryTargetDraft(e.target.value)}
                className="rounded border border-slate-700 bg-slate-950 px-2 py-1"
              />
              <button
                type="button"
                data-testid="options-add-glossary-term"
                onClick={() => {
                  if (!glossarySourceDraft.trim() || !glossaryTargetDraft.trim()) return;
                  const existing = glossaries.find(
                    (g) => g.seriesId === glossarySeriesDraft.trim(),
                  ) ?? {
                    seriesId: glossarySeriesDraft.trim() || "default",
                    terms: [],
                  };
                  void sendExtensionMessage({
                    type: "ui:saveGlossary",
                    glossary: {
                      ...existing,
                      terms: [
                        ...existing.terms,
                        {
                          source: glossarySourceDraft.trim(),
                          target: glossaryTargetDraft.trim(),
                        },
                      ],
                    },
                  }).then((res) => {
                    if (res.ok && res.kind === "glossariesData") {
                      setGlossaries(res.glossaries);
                      setGlossarySourceDraft("");
                      setGlossaryTargetDraft("");
                    }
                  });
                }}
                className="rounded border border-slate-700 bg-slate-800 px-2.5 py-1 font-semibold"
              >
                Add Term
              </button>
            </div>
            {glossaries.length > 0 && (
              <div className="text-[11px] text-slate-300">
                Saved glossaries:{" "}
                {glossaries.map((g) => `${g.seriesId} (${g.terms.length})`).join(", ")}
              </div>
            )}
            {suggestions.length > 0 && (
              <div className="space-y-1 text-[11px]" data-testid="name-suggestions-list">
                {suggestions.map((sug) => (
                  <div key={sug.id} className="flex items-center justify-between gap-2">
                    <span>
                      {sug.source} → {sug.suggestedTarget} ({sug.status})
                    </span>
                    {sug.status === "pending" && (
                      <div className="flex gap-1">
                        <button
                          type="button"
                          onClick={() => {
                            void sendExtensionMessage({
                              type: "ui:reviewNameSuggestion",
                              suggestionId: sug.id,
                              decision: "accept",
                            }).then((res) => {
                              if (res.ok && res.kind === "glossariesData") {
                                setGlossaries(res.glossaries);
                                setSuggestions(res.suggestions);
                              }
                            });
                          }}
                          className="rounded border border-emerald-700 px-2 py-0.5 text-[11px]"
                        >
                          Accept
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            void sendExtensionMessage({
                              type: "ui:reviewNameSuggestion",
                              suggestionId: sug.id,
                              decision: "reject",
                            }).then((res) => {
                              if (res.ok && res.kind === "glossariesData") {
                                setGlossaries(res.glossaries);
                                setSuggestions(res.suggestions);
                              }
                            });
                          }}
                          className="rounded border border-slate-700 px-2 py-0.5 text-[11px]"
                        >
                          Reject
                        </button>
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Cache, History, Privacy & Settings Backup */}
          <div className="border-t border-slate-800 pt-4 flex flex-col gap-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label className="flex items-center gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  data-testid="options-cache-enabled"
                  checked={snapshot.cacheEnabled}
                  onChange={(e) => {
                    const checked = e.target.checked;
                    setSnapshot((prev) => (prev ? { ...prev, cacheEnabled: checked } : prev));
                    void sendExtensionMessage({
                      type: "ui:updateSettings",
                      cacheEnabled: checked,
                    }).then(() => loadState());
                  }}
                />
                <span>Cache translations locally (no images stored)</span>
              </label>
              {cacheStats && (
                <span className="text-slate-400">
                  OCR: {cacheStats.ocrCount} · Translations: {cacheStats.translationCount} · Edits:{" "}
                  {cacheStats.editCount} ({Math.round(cacheStats.cacheBytes / 1024)} KiB)
                </span>
              )}
            </div>

            <div className="flex flex-wrap gap-2">
              {(
                [
                  ["cache", "Clear Cache"],
                  ["history", "Clear History"],
                  ["edits", "Clear Edits"],
                  ["metrics", "Clear Stats"],
                  ["credentials", "Clear Keys"],
                  ["all", "Clear All Local Data"],
                ] as const
              ).map(([target, label]) => (
                <button
                  key={target}
                  type="button"
                  data-testid={`clear-${target}`}
                  onClick={() => {
                    void sendExtensionMessage({ type: "ui:clearData", target }).then(() => {
                      showNotice(`Cleared: ${target}.`, "ok");
                      void refreshSnapshot(target === "all");
                    });
                  }}
                  className={`rounded-lg border px-3 py-1.5 font-semibold ${
                    target === "all"
                      ? "border-rose-700 bg-rose-950 text-rose-200 hover:bg-rose-900"
                      : "border-slate-700 bg-slate-800 hover:bg-slate-700"
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>

            <div className="flex items-center justify-between gap-2">
              <label className="flex items-center gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  data-testid="options-history-toggle"
                  checked={historyEnabled}
                  onChange={(e) => {
                    void sendExtensionMessage({
                      type: "ui:setHistoryEnabled",
                      enabled: e.target.checked,
                    }).then((res) => {
                      if (res.ok && res.kind === "telemetryData") {
                        setHistoryEnabled(res.historyEnabled);
                        setHistoryEntries(res.history);
                      }
                    });
                  }}
                />
                <span>Keep local reading history (off by default)</span>
              </label>
              <span className="text-[11px] text-slate-400">
                {historyEntries.length} entries · {Object.keys(chapterMetrics).length} tracked
                chapters
              </span>
            </div>

            {Object.keys(chapterMetrics).length > 0 && (
              <div
                className="space-y-1 text-[11px] text-slate-300"
                data-testid="chapter-metrics-list"
              >
                {Object.values(chapterMetrics).map((rec) => (
                  <div
                    key={rec.chapterId}
                    className="flex justify-between gap-2 border-b border-slate-900 py-1"
                  >
                    <span>{rec.chapterId}</span>
                    <span>
                      {rec.pagesProcessed} pages · OCR {Math.round(rec.timingsMs.ocrMs)}ms · TR{" "}
                      {Math.round(rec.timingsMs.translateMs)}ms · {rec.tokens.total} tok
                    </span>
                  </div>
                ))}
              </div>
            )}

            <div className="flex flex-wrap gap-2 items-center pt-1">
              <button
                type="button"
                data-testid="options-export-settings"
                onClick={() => {
                  void sendExtensionMessage({ type: "ui:exportSettings" }).then((res) => {
                    if (res.ok && res.kind === "data") {
                      setExportJsonOut(String(res.data));
                      showNotice(
                        "Exported settings backup (API keys, tokens, history & consents excluded).",
                        "ok",
                      );
                    }
                  });
                }}
                className="rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 font-semibold"
              >
                Export Settings Backup
              </button>
              <button
                type="button"
                data-testid="options-review-import"
                onClick={() => {
                  void sendExtensionMessage({
                    type: "ui:reviewImportSettings",
                    rawJson: importJsonDraft,
                  }).then((res) => {
                    if (res.ok && res.kind === "transferReview") {
                      setPendingTransferReview(res.review);
                      showNotice(
                        `Review ${res.review.review.destinations.length} destinations and ${res.review.review.glossaryCount} glossaries before confirming import.`,
                        "info",
                      );
                    } else if (!res.ok) {
                      setPendingTransferReview(null);
                      showNotice(res.message, "error");
                    }
                  });
                }}
                className="rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 font-semibold"
              >
                Review Import
              </button>
              {pendingTransferReview && (
                <button
                  type="button"
                  data-testid="options-confirm-import"
                  onClick={() => {
                    void sendExtensionMessage({
                      type: "ui:confirmImportSettings",
                      rawJson: importJsonDraft,
                      confirmed: true,
                    }).then((res) => {
                      if (res.ok) {
                        setPendingTransferReview(null);
                        showNotice(
                          "Import complete. Re-approve destinations before translating.",
                          "ok",
                        );
                        void refreshSnapshot(true);
                      } else {
                        showNotice(res.message, "error");
                      }
                    });
                  }}
                  className="rounded-lg border border-emerald-700 bg-emerald-950 px-3 py-1.5 font-semibold text-emerald-200"
                >
                  Confirm Import
                </button>
              )}
            </div>

            {pendingTransferReview && (
              <div
                data-testid="transfer-review-summary"
                className="rounded border border-amber-800 bg-amber-950/40 p-2 text-amber-200 space-y-1"
              >
                <div>
                  Transfer summary: {pendingTransferReview.review.destinations.length} destinations,{" "}
                  {pendingTransferReview.review.glossaryCount} glossaries (
                  {pendingTransferReview.review.totalGlossaryTerms} terms). Consents will reset on
                  import.
                </div>
                <ul className="list-disc pl-4 text-[11px]">
                  {pendingTransferReview.review.destinations.map((dest) => (
                    <li key={`${dest.role}:${dest.id}`}>
                      {dest.role}: {dest.origin} ({dest.route})
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {exportJsonOut && (
              <textarea
                readOnly
                rows={4}
                value={exportJsonOut}
                className="rounded border border-slate-800 bg-slate-950 p-2 font-mono text-[11px]"
              />
            )}
            <textarea
              rows={2}
              placeholder="Paste exported settings JSON here to import…"
              value={importJsonDraft}
              onChange={(e) => {
                setImportJsonDraft(e.target.value);
                setPendingTransferReview(null);
              }}
              className="rounded border border-slate-800 bg-slate-950 p-2 font-mono text-[11px]"
            />
          </div>
        </div>
      </details>
    </div>
  );
};
