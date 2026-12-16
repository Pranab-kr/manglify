"use client";

import {
  type FallbackTrigger,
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
import type { SfxPreference } from "@manglify/shared/layout";
import { useEffect, useMemo, useState } from "react";
import {
  type BlockedConnectionDiagnosis,
  diagnoseBlockedOriginOrMixedContent,
  inferRouteFromBaseUrl,
} from "@/lib/settings";
import { useWebWorkspace } from "@/lib/workspace-context";

export default function SettingsPage() {
  const {
    settings,
    cacheStats,
    glossaries,
    updateNetworkMode,
    updateQualityPreset,
    updatePrompt,
    updateCacheEnabled,
    updateSfxPreference,
    updateWorkerSettings,
    setWorkerConsent,
    setWorkerToken,
    updateProviderConfig,
    setPrimaryProviderId,
    setFallbackProviderId,
    setProviderConsent,
    setProviderCredential,
    hasProviderCredential,
    setRememberCredentials,
    testWorkerHealth,
    fetchProviderModels,
    previewProviderConnection,
    sendProviderConnectionTest,
    exportRedactedTransferJson,
    reviewTransferImportJson,
    confirmTransferImport,
  } = useWebWorkspace();

  const [statusMsg, setStatusMsg] = useState("");
  const [statusKind, setStatusKind] = useState<"info" | "ok" | "error">("info");
  const [diagnosis, setDiagnosis] = useState<BlockedConnectionDiagnosis | null>(null);
  const [pageOrigin, setPageOrigin] = useState("");
  const [busyProvider, setBusyProvider] = useState(false);
  const [busyWorker, setBusyWorker] = useState(false);

  useEffect(() => {
    setPageOrigin(window.location.origin);
  }, []);

  // OCR Worker drafts
  const [workerUrlDraft, setWorkerUrlDraft] = useState(settings.worker.baseUrl);
  const [workerRouteDraft, setWorkerRouteDraft] = useState<ProviderRoute>(settings.worker.route);
  const [workerTokenDraft, setWorkerTokenDraft] = useState("");
  const [workerHealthMsg, setWorkerHealthMsg] = useState("");
  const [workerHealthOk, setWorkerHealthOk] = useState<boolean | null>(null);

  // AI Provider drafts
  const [selectedProviderId, setSelectedProviderId] = useState(settings.primaryProviderId);
  const activeCfg = settings.providers[selectedProviderId] ?? settings.providers.ollama;
  const [providerUrlDraft, setProviderUrlDraft] = useState(activeCfg?.baseUrl ?? "");
  const [providerModelDraft, setProviderModelDraft] = useState(activeCfg?.model ?? "");
  const [providerRouteDraft, setProviderRouteDraft] = useState<ProviderRoute>(
    activeCfg?.route ?? "loopback",
  );
  const [providerModeDraft, setProviderModeDraft] = useState<"text" | "vision">(
    activeCfg?.mode ?? "text",
  );
  const [providerJsonModeDraft, setProviderJsonModeDraft] = useState<"off" | "auto" | "required">(
    activeCfg?.jsonMode ?? "auto",
  );
  const [providerKeyDraft, setProviderKeyDraft] = useState("");
  const [discoveredModels, setDiscoveredModels] = useState<string[]>([]);
  const [testPreview, setTestPreview] = useState<TestConnectionResult | null>(null);

  // Fallback & Advanced drafts
  const [fallbackIdDraft, setFallbackIdDraft] = useState(settings.fallbackProviderId ?? "");
  const [fallbackAck, setFallbackAck] = useState(false);
  const [fallbackTriggers, setFallbackTriggers] = useState<FallbackTrigger[]>([
    "rate_limit",
    "unavailable",
  ]);
  const [promptDraft, setPromptDraft] = useState(settings.prompt);
  const [exportedJson, setExportedJson] = useState("");
  const [importDraft, setImportDraft] = useState("");
  const [pendingReview, setPendingReview] = useState<ParsedTransferReview | null>(null);
  const [importError, setImportError] = useState("");

  useEffect(() => {
    setWorkerUrlDraft(settings.worker.baseUrl);
    setWorkerRouteDraft(settings.worker.route);
    setPromptDraft(settings.prompt);
    setFallbackIdDraft(settings.fallbackProviderId ?? "");
  }, [
    settings.fallbackProviderId,
    settings.prompt,
    settings.worker.baseUrl,
    settings.worker.route,
  ]);

  useEffect(() => {
    const cfg = settings.providers[selectedProviderId];
    if (!cfg) return;
    setProviderUrlDraft(cfg.baseUrl);
    setProviderModelDraft(cfg.model);
    setProviderRouteDraft(cfg.route);
    setProviderModeDraft(cfg.mode);
    setProviderJsonModeDraft(cfg.jsonMode);
  }, [selectedProviderId, settings.providers]);

  const urlPreview = useMemo(() => {
    try {
      return resolveProviderUrls(providerUrlDraft);
    } catch (err) {
      return { error: err instanceof Error ? err.message : "Invalid URL" };
    }
  }, [providerUrlDraft]);

  const activeConsent = settings.consents[selectedProviderId];
  const providerConsentActive = Boolean(activeConsent && !activeConsent.revoked);

  const showNotice = (message: string, kind: "info" | "ok" | "error" = "info") => {
    setStatusMsg(message);
    setStatusKind(kind);
  };

  /**
   * Save OCR worker URL, auto-inferring local vs remote route and saving optional token.
   * When grantConsent is true (e.g. clicking "Save & Check"), also approves sending pages.
   */
  const commitWorkerSettings = async (grantConsent: boolean): Promise<boolean> => {
    const inferredRoute =
      workerRouteDraft === "paired" ? "paired" : inferRouteFromBaseUrl(workerUrlDraft);
    setWorkerRouteDraft(inferredRoute);
    try {
      await updateWorkerSettings({
        baseUrl: workerUrlDraft.trim(),
        route: inferredRoute,
      });
      if (workerTokenDraft.trim()) {
        await setWorkerToken(workerUrlDraft.trim(), workerTokenDraft.trim());
        setWorkerTokenDraft("");
      }
      if (grantConsent) {
        if (inferredRoute === "cloud" && settings.network === "local-only") {
          await updateNetworkMode("online");
        }
        await setWorkerConsent(true);
      }
      return true;
    } catch (err) {
      showNotice(err instanceof Error ? err.message : "Invalid OCR URL.", "error");
      return false;
    }
  };

  /**
   * Save AI provider URL, model, auto-inferred route, typed API key, and (when requested)
   * automatically enable online mode for HTTPS URLs and grant permission for this origin.
   */
  const commitProviderSettings = async (grantConsent: boolean): Promise<boolean> => {
    const cleanUrl = providerUrlDraft.trim();
    const cleanModel = providerModelDraft.trim();
    if (!cleanUrl || !cleanModel) {
      showNotice("Please enter both an API URL and a Model name.", "error");
      return false;
    }

    let resolvedOrigin = "";
    try {
      resolvedOrigin = resolveProviderUrls(cleanUrl).origin;
    } catch (err) {
      showNotice(err instanceof Error ? err.message : "Invalid API URL.", "error");
      return false;
    }

    const inferredRoute =
      providerRouteDraft === "paired" ? "paired" : inferRouteFromBaseUrl(cleanUrl);
    setProviderRouteDraft(inferredRoute);

    // Custom OpenAI-compatible gateways often reject strict json_object mode — auto-adjust safely
    const presetDefaultUrl = PROVIDER_PRESETS.find((p) => p.id === selectedProviderId)?.baseUrl;
    const effectiveJsonMode =
      presetDefaultUrl && cleanUrl !== presetDefaultUrl && providerJsonModeDraft === "required"
        ? "auto"
        : providerJsonModeDraft;
    if (effectiveJsonMode !== providerJsonModeDraft) {
      setProviderJsonModeDraft(effectiveJsonMode);
    }

    const existing = settings.providers[selectedProviderId];
    const nextCfg: ProviderConfig = {
      id: selectedProviderId,
      revision: (existing?.revision ?? 0) + 1,
      baseUrl: cleanUrl,
      model: cleanModel,
      route: inferredRoute,
      mode: providerModeDraft,
      jsonMode: effectiveJsonMode,
      timeoutMs: Math.max(90_000, existing?.timeoutMs ?? 90_000),
      maxConcurrency: existing?.maxConcurrency ?? (inferredRoute === "loopback" ? 1 : 2),
    };

    try {
      await updateProviderConfig(nextCfg);
      await setPrimaryProviderId(selectedProviderId);

      // Automatically save the typed API key — never require a separate "Bind Key" click
      if (providerKeyDraft.trim()) {
        await setProviderCredential(selectedProviderId, resolvedOrigin, providerKeyDraft.trim());
        setProviderKeyDraft("");
      }

      if (inferredRoute === "cloud" && settings.network === "local-only") {
        await updateNetworkMode("online");
      }

      if (grantConsent) {
        await setProviderConsent(selectedProviderId, {
          allowVision: providerModeDraft === "vision",
          revoked: false,
        });
      }

      return true;
    } catch (err) {
      showNotice(err instanceof Error ? err.message : "Invalid AI provider settings.", "error");
      return false;
    }
  };

  const handleSaveAndTestProvider = async () => {
    setBusyProvider(true);
    setDiagnosis(null);
    showNotice("Testing AI connection…", "info");
    try {
      const ok = await commitProviderSettings(true);
      if (!ok) return;
      const res = await sendProviderConnectionTest(selectedProviderId, false);
      setTestPreview(res);
      if (res.ok) {
        showNotice(`Connected! Model "${res.model}" is ready to translate.`, "ok");
      } else {
        showNotice(res.error ?? "Connection test failed.", "error");
        if (res.diagnosis) setDiagnosis(res.diagnosis);
      }
    } catch (err) {
      showNotice(err instanceof Error ? err.message : "Connection test failed.", "error");
    } finally {
      setBusyProvider(false);
    }
  };

  const handleFetchModels = async () => {
    setBusyProvider(true);
    setDiagnosis(null);
    try {
      const ok = await commitProviderSettings(true);
      if (!ok) return;
      const res = await fetchProviderModels(selectedProviderId);
      if (res.ok) {
        setDiscoveredModels(res.models);
        showNotice(`Loaded ${res.models.length} model(s).`, "ok");
      } else {
        showNotice(
          res.error
            ? `${res.error} You can still type the model name manually.`
            : "Could not load model list — type the model name manually.",
          "error",
        );
        if (res.diagnosis) setDiagnosis(res.diagnosis);
      }
    } finally {
      setBusyProvider(false);
    }
  };

  const handleSaveAndCheckWorker = async () => {
    setBusyWorker(true);
    setDiagnosis(null);
    showNotice("Checking OCR scanner…", "info");
    try {
      const ok = await commitWorkerSettings(true);
      if (!ok) return;
      const res = await testWorkerHealth();
      setWorkerHealthOk(res.ok);
      setWorkerHealthMsg(res.ok ? `Connected — ${res.message}` : `Not connected — ${res.message}`);
      if (res.ok) {
        showNotice("OCR text scanner is connected and ready.", "ok");
      } else if (res.diagnosis) {
        setDiagnosis(res.diagnosis);
      }
    } finally {
      setBusyWorker(false);
    }
  };

  const mixedContentHint = useMemo(() => {
    if (!pageOrigin) return null;
    const targetToCheck = providerUrlDraft.startsWith("http://")
      ? providerUrlDraft
      : workerUrlDraft.startsWith("http://")
        ? workerUrlDraft
        : "";
    if (!targetToCheck) return null;
    return diagnoseBlockedOriginOrMixedContent({
      pageOrigin,
      targetUrl: targetToCheck,
    });
  }, [pageOrigin, providerUrlDraft, workerUrlDraft]);

  return (
    <div className="mx-auto flex max-w-4xl flex-col gap-5 px-4 py-6">
      <div className="flex flex-col gap-1">
        <h1 className="text-xl font-bold text-white">Settings</h1>
        <p className="text-xs text-slate-400">
          Connect your AI translator and local OCR scanner. Your API keys stay on this device.
        </p>
      </div>

      {statusMsg && (
        <div
          data-testid="settings-status"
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

      {(diagnosis || mixedContentHint?.blockedByMixedContent) && (
        <div
          data-testid="settings-mixed-content-advice"
          className="rounded-xl border border-amber-700 bg-amber-950/40 p-3.5 text-xs text-amber-100"
        >
          <div className="font-bold">{(diagnosis ?? mixedContentHint)?.summary}</div>
          <ul className="mt-1.5 list-disc space-y-1 pl-5 text-amber-200">
            {(diagnosis ?? mixedContentHint)?.actions.map((act) => (
              <li key={act}>{act}</li>
            ))}
          </ul>
        </div>
      )}

      {/* 1. AI Translator (Quick Setup) */}
      <section className="rounded-2xl border border-slate-800 bg-slate-900/80 p-5 text-xs">
        <div className="flex items-center justify-between gap-2">
          <div>
            <h2 className="text-sm font-bold text-white">1. AI Translator</h2>
            <p className="mt-0.5 text-slate-400">
              Translates the detected manga dialogue into natural English.
            </p>
          </div>
          <span
            data-testid="settings-key-status"
            className={`rounded-full px-2.5 py-0.5 text-[11px] font-semibold ${
              hasProviderCredential(selectedProviderId)
                ? "bg-emerald-950 text-emerald-300"
                : "bg-slate-800 text-slate-400"
            }`}
          >
            API Key: {hasProviderCredential(selectedProviderId) ? "Saved" : "Not set"}
          </span>
        </div>

        <div className="mt-4 grid grid-cols-1 gap-3 md:grid-cols-2">
          <label className="flex flex-col gap-1">
            <span className="font-medium text-slate-300">Provider</span>
            <select
              data-testid="settings-provider-preset"
              value={selectedProviderId}
              onChange={(ev) => setSelectedProviderId(ev.target.value)}
              className="rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-slate-100"
            >
              {PROVIDER_PRESETS.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </label>

          <label className="flex flex-col gap-1">
            <span className="font-medium text-slate-300">API URL</span>
            <input
              data-testid="settings-provider-url"
              type="url"
              placeholder="https://api.openai.com/v1"
              value={providerUrlDraft}
              onChange={(ev) => {
                const nextUrl = ev.target.value;
                setProviderUrlDraft(nextUrl);
                setProviderRouteDraft(inferRouteFromBaseUrl(nextUrl));
              }}
              className="rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-slate-100"
            />
          </label>

          <label className="flex flex-col gap-1">
            <span className="font-medium text-slate-300">Model</span>
            <div className="flex gap-2">
              <input
                data-testid="settings-provider-model"
                type="text"
                placeholder="gpt-4.1-mini"
                value={providerModelDraft}
                onChange={(ev) => setProviderModelDraft(ev.target.value)}
                className="min-w-0 flex-1 rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-slate-100"
              />
              <button
                type="button"
                data-testid="settings-fetch-models"
                disabled={busyProvider}
                onClick={() => void handleFetchModels()}
                className="shrink-0 rounded-lg border border-slate-700 bg-slate-800 px-3 py-2 font-semibold text-slate-200 hover:bg-slate-700 disabled:opacity-50"
              >
                Load Models
              </button>
            </div>
          </label>

          <label className="flex flex-col gap-1">
            <span className="font-medium text-slate-300">
              API Key{" "}
              <span className="font-normal text-slate-500">
                {providerRouteDraft === "loopback" ? "(optional for local AI)" : ""}
              </span>
            </span>
            <input
              data-testid="settings-provider-key"
              type="password"
              placeholder={
                hasProviderCredential(selectedProviderId)
                  ? "Key saved — paste a new key to replace"
                  : "Paste your API key"
              }
              value={providerKeyDraft}
              onChange={(ev) => setProviderKeyDraft(ev.target.value)}
              className="rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-slate-100"
            />
          </label>
        </div>

        {discoveredModels.length > 0 && (
          <div className="mt-3 flex items-center gap-2">
            <span className="text-slate-400">Pick a model:</span>
            <select
              data-testid="settings-discovered-models"
              value={providerModelDraft}
              onChange={(ev) => setProviderModelDraft(ev.target.value)}
              className="rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-slate-100"
            >
              {discoveredModels.map((m) => (
                <option key={m} value={m}>
                  {m}
                </option>
              ))}
            </select>
          </div>
        )}

        <div className="mt-4 flex flex-col gap-2 text-slate-300">
          <label className="flex cursor-pointer items-center gap-2">
            <input
              type="checkbox"
              data-testid="settings-remember-key"
              checked={settings.rememberCredentials}
              onChange={(ev) => {
                void setRememberCredentials(ev.target.checked, true).catch((err) => {
                  showNotice(
                    err instanceof Error ? err.message : "Could not update key storage.",
                    "error",
                  );
                });
              }}
            />
            <span>Remember API key in this browser (stays on your device)</span>
          </label>

          <label className="flex cursor-pointer items-center gap-2">
            <input
              type="checkbox"
              data-testid="settings-provider-consent"
              checked={providerConsentActive}
              onChange={(ev) => {
                const allow = ev.target.checked;
                void commitProviderSettings(false).then((ok) => {
                  if (!ok) return;
                  void setProviderConsent(selectedProviderId, {
                    allowVision: providerModeDraft === "vision",
                    revoked: !allow,
                  });
                });
              }}
            />
            <span>
              Allow sending extracted dialogue text to{" "}
              <code className="text-sky-300">
                {"error" in urlPreview ? providerUrlDraft : urlPreview.origin}
              </code>
            </span>
          </label>
        </div>

        <div className="mt-4 flex flex-wrap items-center gap-2">
          <button
            type="button"
            data-testid="settings-send-probe"
            disabled={busyProvider}
            onClick={() => void handleSaveAndTestProvider()}
            className="rounded-lg bg-sky-600 px-4 py-2 font-semibold text-white hover:bg-sky-500 disabled:opacity-50"
          >
            {busyProvider ? "Testing…" : "Save & Test Connection"}
          </button>
          <button
            type="button"
            data-testid="settings-save-provider"
            disabled={busyProvider}
            onClick={() => {
              void commitProviderSettings(true).then((ok) => {
                if (ok) showNotice("AI translator settings saved.", "ok");
              });
            }}
            className="rounded-lg border border-slate-700 bg-slate-800 px-4 py-2 font-semibold text-slate-200 hover:bg-slate-700 disabled:opacity-50"
          >
            Save
          </button>
        </div>
      </section>

      {/* 2. Text Scanner (Local OCR) */}
      <section className="rounded-2xl border border-slate-800 bg-slate-900/80 p-5 text-xs">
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

        <div className="mt-4 flex flex-wrap items-end gap-2">
          <label className="flex min-w-[240px] flex-1 flex-col gap-1">
            <span className="font-medium text-slate-300">OCR Service URL</span>
            <input
              data-testid="settings-worker-url"
              type="url"
              value={workerUrlDraft}
              onChange={(ev) => {
                setWorkerUrlDraft(ev.target.value);
                setWorkerRouteDraft(inferRouteFromBaseUrl(ev.target.value));
              }}
              className="rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-slate-100"
            />
          </label>
          <button
            type="button"
            data-testid="settings-test-worker"
            disabled={busyWorker}
            onClick={() => void handleSaveAndCheckWorker()}
            className="rounded-lg bg-emerald-600 px-4 py-2 font-semibold text-white hover:bg-emerald-500 disabled:opacity-50"
          >
            {busyWorker ? "Checking…" : "Save & Check"}
          </button>
        </div>

        <label className="mt-3 flex cursor-pointer items-center gap-2 text-slate-300">
          <input
            type="checkbox"
            data-testid="settings-worker-consent"
            checked={settings.worker.consentGranted}
            onChange={(ev) => {
              const allow = ev.target.checked;
              void commitWorkerSettings(false).then((ok) => {
                if (ok) void setWorkerConsent(allow);
              });
            }}
          />
          <span>Allow sending opened manga pages to this OCR service</span>
        </label>

        {workerHealthMsg && (
          <div data-testid="settings-worker-health" className="mt-2 font-mono text-slate-300">
            {workerHealthMsg}
          </div>
        )}
      </section>

      {/* Collapsible Advanced Settings */}
      <details
        data-testid="settings-advanced"
        className="rounded-2xl border border-slate-800 bg-slate-900/60 p-5 text-xs"
      >
        <summary
          data-testid="settings-advanced-toggle"
          className="cursor-pointer select-none text-sm font-bold text-slate-200 hover:text-white"
        >
          Advanced Settings (Network Policy, Prompt, Sound Effects, Backup)
        </summary>

        <div className="mt-4 flex flex-col gap-5">
          {/* Network Mode */}
          <div>
            <h3 className="font-semibold text-white">Network Access</h3>
            <div className="mt-2 grid grid-cols-1 gap-2.5 md:grid-cols-3">
              {(
                [
                  ["local-only", "Local only", "Only allow services running on this PC."],
                  ["paired", "Paired PC", "Allow local services and a paired PC over HTTPS."],
                  ["online", "Online", "Allow approved cloud AI providers over HTTPS."],
                ] as Array<[NetworkMode, string, string]>
              ).map(([mode, title, desc]) => (
                <button
                  key={mode}
                  type="button"
                  data-testid={`network-mode-${mode}`}
                  onClick={() => {
                    void updateNetworkMode(mode);
                    showNotice(`Network access set to "${title}".`);
                  }}
                  className={`rounded-xl border p-3 text-left transition ${
                    settings.network === mode
                      ? "border-sky-500 bg-sky-950/40 text-white"
                      : "border-slate-800 bg-slate-950/60 text-slate-300 hover:border-slate-700"
                  }`}
                >
                  <div className="font-bold">{title}</div>
                  <div className="mt-0.5 text-[11px] text-slate-400">{desc}</div>
                </button>
              ))}
            </div>
          </div>

          {/* Sound Effects & Quality */}
          <div className="grid grid-cols-1 gap-3 border-t border-slate-800 pt-4 md:grid-cols-2">
            <label className="flex flex-col gap-1">
              <span className="font-medium text-slate-300">Default Sound Effects (SFX)</span>
              <select
                data-testid="settings-sfx-preference"
                value={settings.sfxPreference}
                onChange={(ev) => {
                  const pref = ev.target.value as SfxPreference;
                  void updateSfxPreference(pref);
                }}
                className="rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-slate-100"
              >
                <option value="preserve">Keep original art (default)</option>
                <option value="caption">Show caption</option>
                <option value="clean-and-replace">Replace text</option>
              </select>
            </label>

            <label className="flex flex-col gap-1">
              <span className="font-medium text-slate-300">Translation Style</span>
              <select
                data-testid="settings-quality-preset"
                value={settings.quality}
                onChange={(ev) => void updateQualityPreset(ev.target.value as QualityPresetName)}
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

          {/* Technical Provider & Paired OCR Options */}
          <div className="grid grid-cols-1 gap-3 border-t border-slate-800 pt-4 md:grid-cols-3">
            <label className="flex flex-col gap-1">
              <span className="text-slate-300">AI Route</span>
              <select
                data-testid="settings-provider-route"
                value={providerRouteDraft}
                onChange={(ev) => setProviderRouteDraft(ev.target.value as ProviderRoute)}
                className="rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-slate-100"
              >
                <option value="loopback">Local PC</option>
                <option value="paired">Paired PC</option>
                <option value="cloud">Cloud (HTTPS)</option>
              </select>
            </label>

            <label className="flex flex-col gap-1">
              <span className="text-slate-300">AI Mode / JSON</span>
              <div className="grid grid-cols-2 gap-2">
                <select
                  value={providerModeDraft}
                  onChange={(ev) => setProviderModeDraft(ev.target.value as "text" | "vision")}
                  className="rounded-lg border border-slate-700 bg-slate-950 px-2 py-1.5 text-slate-100"
                >
                  <option value="text">Text</option>
                  <option value="vision">Vision</option>
                </select>
                <select
                  value={providerJsonModeDraft}
                  onChange={(ev) =>
                    setProviderJsonModeDraft(ev.target.value as "off" | "auto" | "required")
                  }
                  className="rounded-lg border border-slate-700 bg-slate-950 px-2 py-1.5 text-slate-100"
                >
                  <option value="auto">Auto JSON</option>
                  <option value="required">Strict JSON</option>
                  <option value="off">Plain Text</option>
                </select>
              </div>
            </label>

            <label className="flex flex-col gap-1">
              <span className="text-slate-300">Paired OCR Token (optional)</span>
              <input
                type="password"
                placeholder="Only needed for remote OCR"
                value={workerTokenDraft}
                onChange={(ev) => setWorkerTokenDraft(ev.target.value)}
                className="rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-slate-100"
              />
            </label>
          </div>

          {/* Optional Request Preview */}
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              data-testid="settings-preview-probe"
              onClick={() => {
                void commitProviderSettings(false).then((ok) => {
                  if (!ok) return;
                  void previewProviderConnection(selectedProviderId, false)
                    .then((res) => {
                      setTestPreview(res);
                      showNotice("Preview ready below.");
                    })
                    .catch((err) =>
                      showNotice(err instanceof Error ? err.message : "Preview blocked.", "error"),
                    );
                });
              }}
              className="rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 font-semibold text-slate-200 hover:bg-slate-700"
            >
              Inspect Test Request
            </button>
          </div>

          {testPreview && (
            <div
              data-testid="settings-probe-preview"
              className="rounded-xl border border-slate-800 bg-slate-950 p-3 font-mono text-[11px]"
            >
              <div>
                Endpoint: {testPreview.endpointUrl} · Model: {testPreview.model} · Status:{" "}
                {testPreview.capabilities.text}
              </div>
              <pre className="mt-1 max-h-40 overflow-auto text-slate-300">
                {JSON.stringify(testPreview.preview.payload, null, 2)}
              </pre>
            </div>
          )}

          {/* Backup Provider & Custom Prompt */}
          <div className="grid grid-cols-1 gap-3 border-t border-slate-800 pt-4">
            <label className="flex flex-col gap-1">
              <span className="font-medium text-slate-300">Backup AI Provider (optional)</span>
              <select
                value={fallbackIdDraft}
                onChange={(ev) => {
                  const next = ev.target.value;
                  setFallbackIdDraft(next);
                  if (!next) void setFallbackProviderId(undefined);
                }}
                className="rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-slate-100"
              >
                <option value="">None</option>
                {PROVIDER_PRESETS.filter((p) => p.id !== selectedProviderId).map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            </label>

            {fallbackIdDraft && (
              <div className="rounded-lg border border-amber-700/70 bg-amber-950/30 p-3">
                <label className="flex items-start gap-2 text-amber-100">
                  <input
                    type="checkbox"
                    checked={fallbackAck}
                    onChange={(ev) => setFallbackAck(ev.target.checked)}
                  />
                  <span>Allow automatic fallback to {fallbackIdDraft} if the main AI fails.</span>
                </label>
                <div className="mt-2 flex flex-wrap items-center gap-3">
                  {(["rate_limit", "unavailable", "timeout", "error"] as const).map((t) => (
                    <label key={t} className="flex items-center gap-1">
                      <input
                        type="checkbox"
                        checked={fallbackTriggers.includes(t)}
                        onChange={(ev) =>
                          setFallbackTriggers((prev) =>
                            ev.target.checked ? [...prev, t] : prev.filter((x) => x !== t),
                          )
                        }
                      />
                      {t}
                    </label>
                  ))}
                  <button
                    type="button"
                    onClick={() => {
                      if (!fallbackAck) {
                        showNotice(
                          "Check the confirmation box before enabling backup AI.",
                          "error",
                        );
                        return;
                      }
                      void setFallbackProviderId(fallbackIdDraft).then(() =>
                        setProviderConsent(fallbackIdDraft, {
                          allowVision: false,
                          revoked: false,
                          allowFallbackFromProviderId: selectedProviderId,
                          fallbackTriggers,
                        }),
                      );
                      showNotice(`Backup AI enabled (${fallbackIdDraft}).`, "ok");
                    }}
                    className="rounded bg-amber-600 px-2.5 py-1 font-semibold text-slate-950"
                  >
                    Enable Backup
                  </button>
                </div>
              </div>
            )}

            <label className="flex flex-col gap-1">
              <span className="font-medium text-slate-300">Translation Instructions (Prompt)</span>
              <textarea
                data-testid="settings-prompt-input"
                rows={2}
                value={promptDraft}
                onChange={(ev) => setPromptDraft(ev.target.value)}
                onBlur={() => void updatePrompt(promptDraft)}
                className="rounded-lg border border-slate-700 bg-slate-950 p-2 text-xs text-slate-100"
              />
            </label>
          </div>

          {/* Cache & Settings Transfer */}
          <div className="border-t border-slate-800 pt-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label className="flex cursor-pointer items-center gap-2">
                <input
                  type="checkbox"
                  data-testid="settings-cache-enabled"
                  checked={settings.cacheEnabled}
                  onChange={(ev) => void updateCacheEnabled(ev.target.checked)}
                />
                <span>Save translations locally so revisited pages load instantly</span>
              </label>
              <span data-testid="settings-cache-stats" className="text-slate-400">
                Cached: {cacheStats.ocrCount} scans · {cacheStats.translationCount} translations ·{" "}
                {cacheStats.editCount} edits ({Math.round(cacheStats.cacheBytes / 1024)} KiB)
              </span>
            </div>

            <div className="mt-4">
              <h3 className="font-semibold text-white">
                Export / Import Settings &amp; Glossaries
              </h3>
              <p className="mt-1 text-slate-400">
                Exports your settings and {glossaries.length} glossary/glossaries without API keys
                or permissions. Imported permissions always start turned off until you approve them.
              </p>

              <div className="mt-2.5 flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  data-testid="settings-export-transfer"
                  onClick={() => {
                    const json = exportRedactedTransferJson();
                    setExportedJson(json);
                    showNotice("Exported settings without API keys or permissions.", "ok");
                  }}
                  className="rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 font-semibold"
                >
                  Export Settings
                </button>
                <button
                  type="button"
                  data-testid="settings-review-transfer"
                  onClick={() => {
                    setImportError("");
                    try {
                      const review = reviewTransferImportJson(importDraft);
                      setPendingReview(review);
                    } catch (err) {
                      setPendingReview(null);
                      setImportError(err instanceof Error ? err.message : "Invalid settings JSON.");
                    }
                  }}
                  className="rounded-lg bg-sky-600 px-3 py-1.5 font-semibold text-white"
                >
                  Review Import
                </button>
              </div>

              {exportedJson && (
                <textarea
                  data-testid="settings-export-output"
                  readOnly
                  rows={5}
                  value={exportedJson}
                  className="mt-3 w-full rounded-lg border border-slate-800 bg-slate-950 p-2 font-mono text-[11px]"
                />
              )}

              <textarea
                data-testid="settings-import-input"
                rows={3}
                placeholder="Paste exported Manglify settings JSON here..."
                value={importDraft}
                onChange={(ev) => setImportDraft(ev.target.value)}
                className="mt-3 w-full rounded-lg border border-slate-800 bg-slate-950 p-2 font-mono text-[11px]"
              />

              {importError && (
                <div
                  data-testid="settings-import-error"
                  className="mt-2 rounded border border-rose-700 bg-rose-950/50 p-2 text-rose-200"
                >
                  {importError}
                </div>
              )}

              {pendingReview && (
                <div
                  data-testid="settings-import-review-panel"
                  className="mt-3 rounded-xl border border-amber-700 bg-amber-950/30 p-4"
                >
                  <h4 className="font-bold text-amber-200">Review Import Before Applying</h4>
                  <p className="mt-1 text-slate-300">
                    Network: <strong>{pendingReview.review.network}</strong> · Glossaries:{" "}
                    <strong>{pendingReview.review.glossaryCount}</strong> (
                    {pendingReview.review.totalGlossaryTerms} terms) · Consents reset:{" "}
                    <strong>Yes (fresh approval required)</strong>
                  </p>
                  <ul className="mt-2 space-y-1 font-mono text-[11px] text-slate-200">
                    {pendingReview.review.destinations.map((d) => (
                      <li key={`${d.role}-${d.id}`}>
                        [{d.role}] {d.origin}
                        {d.model ? ` (${d.model})` : ""}
                      </li>
                    ))}
                  </ul>
                  {pendingReview.review.warnings.length > 0 && (
                    <ul className="mt-2 list-disc pl-4 text-amber-200">
                      {pendingReview.review.warnings.map((w) => (
                        <li key={w}>{w}</li>
                      ))}
                    </ul>
                  )}
                  <div className="mt-3 flex gap-2">
                    <button
                      type="button"
                      data-testid="settings-confirm-import"
                      onClick={() => {
                        void confirmTransferImport(pendingReview).then(() => {
                          setPendingReview(null);
                          setImportDraft("");
                          showNotice(
                            "Settings imported. Re-check OCR and AI connections before translating.",
                            "ok",
                          );
                        });
                      }}
                      className="rounded-lg bg-emerald-600 px-3 py-1.5 font-semibold text-white"
                    >
                      Apply Import
                    </button>
                    <button
                      type="button"
                      onClick={() => setPendingReview(null)}
                      className="rounded-lg border border-slate-700 px-3 py-1.5"
                    >
                      Cancel
                    </button>
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>
      </details>
    </div>
  );
}
