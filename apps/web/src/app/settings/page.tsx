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
  const [diagnosis, setDiagnosis] = useState<BlockedConnectionDiagnosis | null>(null);
  const [pageOrigin, setPageOrigin] = useState("");

  useEffect(() => {
    setPageOrigin(window.location.origin);
  }, []);

  // Worker drafts
  const [workerUrlDraft, setWorkerUrlDraft] = useState(settings.worker.baseUrl);
  const [workerRouteDraft, setWorkerRouteDraft] = useState<ProviderRoute>(settings.worker.route);
  const [workerTokenDraft, setWorkerTokenDraft] = useState("");
  const [workerHealthMsg, setWorkerHealthMsg] = useState("");

  // Provider drafts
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
  const [rememberRiskAck, setRememberRiskAck] = useState(settings.rememberCredentials);
  const [discoveredModels, setDiscoveredModels] = useState<string[]>([]);
  const [testPreview, setTestPreview] = useState<TestConnectionResult | null>(null);

  // Fallback drafts
  const [fallbackIdDraft, setFallbackIdDraft] = useState(settings.fallbackProviderId ?? "");
  const [fallbackAck, setFallbackAck] = useState(false);
  const [fallbackTriggers, setFallbackTriggers] = useState<FallbackTrigger[]>([
    "rate_limit",
    "unavailable",
  ]);

  // Prompt & Transfer
  const [promptDraft, setPromptDraft] = useState(settings.prompt);
  const [exportedJson, setExportedJson] = useState("");
  const [importDraft, setImportDraft] = useState("");
  const [pendingReview, setPendingReview] = useState<ParsedTransferReview | null>(null);
  const [importError, setImportError] = useState("");

  useEffect(() => {
    setWorkerUrlDraft(settings.worker.baseUrl);
    setWorkerRouteDraft(settings.worker.route);
    setPromptDraft(settings.prompt);
    setRememberRiskAck(settings.rememberCredentials);
    setFallbackIdDraft(settings.fallbackProviderId ?? "");
  }, [
    settings.fallbackProviderId,
    settings.prompt,
    settings.rememberCredentials,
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

  const saveWorker = async () => {
    try {
      const res = await updateWorkerSettings({
        baseUrl: workerUrlDraft,
        route: workerRouteDraft,
      });
      setStatusMsg(
        res.originChanged
          ? "OCR worker origin changed: prior token and consent cleared."
          : "Saved OCR worker settings.",
      );
    } catch (err) {
      setStatusMsg(err instanceof Error ? err.message : "Invalid worker configuration.");
    }
  };

  const saveProvider = async () => {
    const existing = settings.providers[selectedProviderId];
    const nextCfg: ProviderConfig = {
      id: selectedProviderId,
      revision: (existing?.revision ?? 0) + 1,
      baseUrl: providerUrlDraft,
      model: providerModelDraft,
      route: providerRouteDraft,
      mode: providerModeDraft,
      jsonMode: providerJsonModeDraft,
      timeoutMs: existing?.timeoutMs ?? 30_000,
      maxConcurrency: existing?.maxConcurrency ?? (providerRouteDraft === "loopback" ? 1 : 2),
    };
    try {
      const res = await updateProviderConfig(nextCfg);
      await setPrimaryProviderId(selectedProviderId);
      setStatusMsg(
        res.originChanged
          ? "Saved provider: endpoint origin changed, so prior API key binding and consent were cleared."
          : "Saved provider configuration.",
      );
      return true;
    } catch (err) {
      setStatusMsg(err instanceof Error ? err.message : "Invalid provider configuration.");
      return false;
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
    <div className="mx-auto flex max-w-6xl flex-col gap-6 px-4 py-6">
      <section className="rounded-2xl border border-slate-800 bg-slate-900/80 p-5">
        <h1 className="text-xl font-bold text-white">Endpoints, Credentials &amp; Transfer</h1>
        <p className="mt-1 text-xs text-slate-300">
          All provider credentials stay memory-only by default and bind strictly to exact origins.
          Changing an endpoint origin clears its key binding and prior consent immediately.
        </p>

        {statusMsg && (
          <div
            data-testid="settings-status"
            className="mt-3 rounded-lg border border-sky-700/70 bg-sky-950/40 px-3 py-2 text-xs text-sky-200"
          >
            {statusMsg}
          </div>
        )}

        {(diagnosis || mixedContentHint?.blockedByMixedContent) && (
          <div
            data-testid="settings-mixed-content-advice"
            className="mt-3 rounded-xl border border-amber-700 bg-amber-950/40 p-3 text-xs text-amber-100"
          >
            <div className="font-bold">{(diagnosis ?? mixedContentHint)?.summary}</div>
            <ul className="mt-1.5 list-disc space-y-1 pl-5 text-amber-200">
              {(diagnosis ?? mixedContentHint)?.actions.map((act) => (
                <li key={act}>{act}</li>
              ))}
            </ul>
          </div>
        )}
      </section>

      {/* 1. Network Policy */}
      <section className="rounded-2xl border border-slate-800 bg-slate-900/80 p-5 text-xs">
        <h2 className="text-sm font-bold text-white">1. Network Mode</h2>
        <div className="mt-3 grid grid-cols-1 gap-3 md:grid-cols-3">
          {(
            [
              [
                "local-only",
                "Local-only",
                "Loopback endpoints only (127.0.0.1 / localhost). Blocks paired and cloud traffic.",
              ],
              [
                "paired",
                "Paired",
                "Permits loopback and explicitly authenticated paired devices over HTTPS.",
              ],
              [
                "online",
                "Online",
                "Additionally permits individually consented HTTPS remote AI providers.",
              ],
            ] as Array<[NetworkMode, string, string]>
          ).map(([mode, title, desc]) => (
            <button
              key={mode}
              type="button"
              data-testid={`network-mode-${mode}`}
              onClick={() => {
                void updateNetworkMode(mode);
                setStatusMsg(`Network mode set to "${mode}".`);
              }}
              className={`rounded-xl border p-3 text-left transition ${
                settings.network === mode
                  ? "border-sky-500 bg-sky-950/40 text-white"
                  : "border-slate-800 bg-slate-950/60 text-slate-300 hover:border-slate-700"
              }`}
            >
              <div className="font-bold">{title}</div>
              <div className="mt-1 text-[11px] text-slate-400">{desc}</div>
            </button>
          ))}
        </div>
        <div className="mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-slate-800 pt-3">
          <div>
            <div className="font-semibold text-slate-200">Sound Effects (SFX) Default</div>
            <div className="text-[11px] text-slate-400">
              Preserve leaves original SFX art untouched; Caption places adjacent translations;
              Clean &amp; Replace uses verified fill or transient patches with safe fallback.
            </div>
          </div>
          <select
            data-testid="settings-sfx-preference"
            value={settings.sfxPreference}
            onChange={(ev) => {
              const pref = ev.target.value as SfxPreference;
              void updateSfxPreference(pref);
              setStatusMsg(`SFX preference set to "${pref}".`);
            }}
            className="rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-xs text-slate-100"
          >
            <option value="preserve">Preserve art (default)</option>
            <option value="caption">Caption</option>
            <option value="clean-and-replace">Clean &amp; Replace</option>
          </select>
        </div>
      </section>

      {/* 2. OCR Worker */}
      <section className="rounded-2xl border border-slate-800 bg-slate-900/80 p-5 text-xs">
        <h2 className="text-sm font-bold text-white">2. OCR Worker</h2>
        <div className="mt-3 grid grid-cols-1 gap-3 md:grid-cols-3">
          <label className="flex flex-col gap-1 md:col-span-2">
            <span className="text-slate-300">Worker Base URL</span>
            <input
              data-testid="settings-worker-url"
              type="url"
              value={workerUrlDraft}
              onChange={(ev) => setWorkerUrlDraft(ev.target.value)}
              className="rounded border border-slate-700 bg-slate-950 px-3 py-1.5 font-mono"
            />
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-slate-300">Worker Route</span>
            <select
              data-testid="settings-worker-route"
              value={workerRouteDraft}
              onChange={(ev) => setWorkerRouteDraft(ev.target.value as ProviderRoute)}
              className="rounded border border-slate-700 bg-slate-950 px-3 py-1.5"
            >
              <option value="loopback">Loopback</option>
              <option value="paired">Paired Device</option>
              <option value="cloud">Remote HTTPS</option>
            </select>
          </label>
        </div>

        <div className="mt-3 flex flex-wrap items-center gap-3">
          <label className="flex cursor-pointer items-center gap-2">
            <input
              type="checkbox"
              data-testid="settings-worker-consent"
              checked={settings.worker.consentGranted}
              onChange={(ev) => {
                const nextChecked = ev.target.checked;
                try {
                  if (
                    settings.worker.baseUrl !== workerUrlDraft ||
                    settings.worker.route !== workerRouteDraft
                  ) {
                    void updateWorkerSettings({
                      baseUrl: workerUrlDraft,
                      route: workerRouteDraft,
                    }).catch((err) => {
                      setStatusMsg(err instanceof Error ? err.message : "Invalid worker URL.");
                    });
                  }
                  void setWorkerConsent(nextChecked);
                } catch (err) {
                  setStatusMsg(err instanceof Error ? err.message : "Invalid worker URL.");
                }
              }}
            />
            <span>Allow sending selected page crops/pixels to this OCR worker</span>
          </label>

          <input
            type="password"
            placeholder="Optional paired worker bearer token"
            value={workerTokenDraft}
            onChange={(ev) => setWorkerTokenDraft(ev.target.value)}
            className="rounded border border-slate-700 bg-slate-950 px-2.5 py-1 text-xs"
          />
          <button
            type="button"
            onClick={() => {
              void setWorkerToken(workerUrlDraft, workerTokenDraft);
              setWorkerTokenDraft("");
              setStatusMsg("Updated worker token binding.");
            }}
            className="rounded border border-slate-700 bg-slate-800 px-3 py-1.5 font-semibold"
          >
            Bind Token
          </button>
          <button
            type="button"
            data-testid="settings-save-worker"
            onClick={() => void saveWorker()}
            className="rounded bg-sky-600 px-3 py-1.5 font-semibold text-white"
          >
            Save Worker
          </button>
          <button
            type="button"
            data-testid="settings-test-worker"
            onClick={() => {
              void saveWorker().then(() =>
                testWorkerHealth().then((res) => {
                  setWorkerHealthMsg(res.message);
                  if (res.diagnosis) setDiagnosis(res.diagnosis);
                }),
              );
            }}
            className="rounded border border-emerald-700 bg-emerald-950 px-3 py-1.5 font-semibold text-emerald-200"
          >
            Test Worker /health
          </button>
        </div>
        {workerHealthMsg && (
          <div data-testid="settings-worker-health" className="mt-2 font-mono text-slate-300">
            {workerHealthMsg}
          </div>
        )}
      </section>

      {/* 3. AI Provider & Credentials */}
      <section className="rounded-2xl border border-slate-800 bg-slate-900/80 p-5 text-xs">
        <h2 className="text-sm font-bold text-white">3. Translation AI Provider</h2>
        <div className="mt-3 grid grid-cols-1 gap-3 md:grid-cols-3">
          <label className="flex flex-col gap-1">
            <span className="text-slate-300">Preset Profile</span>
            <select
              data-testid="settings-provider-preset"
              value={selectedProviderId}
              onChange={(ev) => setSelectedProviderId(ev.target.value)}
              className="rounded border border-slate-700 bg-slate-950 px-3 py-1.5"
            >
              {PROVIDER_PRESETS.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </label>
          <label className="flex flex-col gap-1 md:col-span-2">
            <span className="text-slate-300">API Base URL</span>
            <input
              data-testid="settings-provider-url"
              type="url"
              value={providerUrlDraft}
              onChange={(ev) => setProviderUrlDraft(ev.target.value)}
              className="rounded border border-slate-700 bg-slate-950 px-3 py-1.5 font-mono"
            />
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-slate-300">Model ID (Manual or Discovered)</span>
            <input
              data-testid="settings-provider-model"
              type="text"
              value={providerModelDraft}
              onChange={(ev) => setProviderModelDraft(ev.target.value)}
              className="rounded border border-slate-700 bg-slate-950 px-3 py-1.5 font-mono"
            />
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-slate-300">Route</span>
            <select
              data-testid="settings-provider-route"
              value={providerRouteDraft}
              onChange={(ev) => setProviderRouteDraft(ev.target.value as ProviderRoute)}
              className="rounded border border-slate-700 bg-slate-950 px-3 py-1.5"
            >
              <option value="loopback">Loopback</option>
              <option value="paired">Paired</option>
              <option value="cloud">Cloud (HTTPS)</option>
            </select>
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-slate-300">Mode / JSON</span>
            <div className="grid grid-cols-2 gap-2">
              <select
                value={providerModeDraft}
                onChange={(ev) => setProviderModeDraft(ev.target.value as "text" | "vision")}
                className="rounded border border-slate-700 bg-slate-950 px-2 py-1.5"
              >
                <option value="text">Text</option>
                <option value="vision">Vision</option>
              </select>
              <select
                value={providerJsonModeDraft}
                onChange={(ev) =>
                  setProviderJsonModeDraft(ev.target.value as "off" | "auto" | "required")
                }
                className="rounded border border-slate-700 bg-slate-950 px-2 py-1.5"
              >
                <option value="auto">JSON Auto</option>
                <option value="required">JSON Req</option>
                <option value="off">JSON Off</option>
              </select>
            </div>
          </label>
        </div>

        <div className="mt-2 font-mono text-[11px] text-slate-400">
          {"error" in urlPreview
            ? `URL error: ${urlPreview.error}`
            : `Resolved origin: ${urlPreview.origin} · Chat URL: ${urlPreview.chatCompletionsUrl}`}
        </div>

        {/* Memory-only API Key Binding */}
        <div className="mt-3 flex flex-wrap items-center gap-2 rounded-xl border border-slate-800 bg-slate-950/70 p-3">
          <input
            data-testid="settings-provider-key"
            type="password"
            placeholder="API key (memory-only by default)"
            value={providerKeyDraft}
            onChange={(ev) => setProviderKeyDraft(ev.target.value)}
            className="min-w-[220px] flex-1 rounded border border-slate-700 bg-slate-900 px-3 py-1.5"
          />
          <button
            type="button"
            data-testid="settings-bind-key"
            onClick={() => {
              if ("error" in urlPreview) {
                setStatusMsg("Enter a valid provider URL first.");
                return;
              }
              const targetOrigin = urlPreview.origin;
              const keyToBind = providerKeyDraft;
              void saveProvider().then((ok) => {
                if (!ok) return;
                void setProviderCredential(selectedProviderId, targetOrigin, keyToBind).then(() => {
                  setProviderKeyDraft("");
                  setStatusMsg(`API key bound strictly to origin ${targetOrigin}.`);
                });
              });
            }}
            className="rounded border border-slate-700 bg-slate-800 px-3 py-1.5 font-semibold"
          >
            Bind Key to Origin
          </button>
          <span data-testid="settings-key-status" className="text-slate-300">
            Bound key: {hasProviderCredential(selectedProviderId) ? "Yes" : "None"}
          </span>
        </div>

        <div className="mt-2 flex flex-wrap items-center gap-3 text-[11px] text-slate-300">
          <label className="flex cursor-pointer items-center gap-1.5">
            <input
              type="checkbox"
              checked={rememberRiskAck}
              onChange={(ev) => setRememberRiskAck(ev.target.checked)}
            />
            <span>
              Acknowledge risk: local browser storage is readable by scripts on this origin
            </span>
          </label>
          <label className="flex cursor-pointer items-center gap-1.5">
            <input
              type="checkbox"
              checked={settings.rememberCredentials}
              onChange={(ev) => {
                void setRememberCredentials(ev.target.checked, rememberRiskAck).catch((err) => {
                  setStatusMsg(
                    err instanceof Error ? err.message : "Failed to toggle persistence.",
                  );
                });
              }}
            />
            <span>Remember credentials on this device</span>
          </label>
        </div>

        {/* Consent & Probe Controls */}
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <label className="mr-2 flex cursor-pointer items-center gap-1.5">
            <input
              type="checkbox"
              data-testid="settings-provider-consent"
              checked={providerConsentActive}
              onChange={(ev) => {
                const nextChecked = ev.target.checked;
                const needsSave =
                  activeCfg?.baseUrl !== providerUrlDraft ||
                  activeCfg?.model !== providerModelDraft ||
                  activeCfg?.route !== providerRouteDraft ||
                  activeCfg?.mode !== providerModeDraft ||
                  activeCfg?.jsonMode !== providerJsonModeDraft;
                try {
                  if (needsSave) {
                    const existing = settings.providers[selectedProviderId];
                    void updateProviderConfig({
                      id: selectedProviderId,
                      revision: (existing?.revision ?? 0) + 1,
                      baseUrl: providerUrlDraft,
                      model: providerModelDraft,
                      route: providerRouteDraft,
                      mode: providerModeDraft,
                      jsonMode: providerJsonModeDraft,
                      timeoutMs: existing?.timeoutMs ?? 30_000,
                      maxConcurrency:
                        existing?.maxConcurrency ?? (providerRouteDraft === "loopback" ? 1 : 2),
                    }).catch((err) => {
                      setStatusMsg(
                        err instanceof Error ? err.message : "Invalid provider configuration.",
                      );
                    });
                    void setPrimaryProviderId(selectedProviderId);
                  }
                  void setProviderConsent(selectedProviderId, {
                    allowVision: providerModeDraft === "vision",
                    revoked: !nextChecked,
                  });
                } catch (err) {
                  setStatusMsg(
                    err instanceof Error ? err.message : "Invalid provider configuration.",
                  );
                }
              }}
            />
            <span>Approve sending dialogue/context to {selectedProviderId}</span>
          </label>

          <button
            type="button"
            data-testid="settings-save-provider"
            onClick={() => void saveProvider()}
            className="rounded bg-sky-600 px-3 py-1.5 font-semibold text-white"
          >
            Save Provider
          </button>
          <button
            type="button"
            data-testid="settings-fetch-models"
            onClick={() => {
              void saveProvider().then((ok) => {
                if (!ok) return;
                void fetchProviderModels(selectedProviderId).then((res) => {
                  if (res.ok) {
                    setDiscoveredModels(res.models);
                    setStatusMsg(`Fetched ${res.models.length} model(s) from ${res.origin}.`);
                  } else {
                    setStatusMsg(res.error ?? "Model fetch failed; enter model manually.");
                    if (res.diagnosis) setDiagnosis(res.diagnosis);
                  }
                });
              });
            }}
            className="rounded border border-slate-700 bg-slate-800 px-3 py-1.5 font-semibold"
          >
            Fetch Models
          </button>
          <button
            type="button"
            data-testid="settings-preview-probe"
            onClick={() => {
              void saveProvider().then((ok) => {
                if (!ok) return;
                void previewProviderConnection(selectedProviderId, false)
                  .then((res) => {
                    setTestPreview(res);
                    setStatusMsg(
                      "Preview ready; inspect exact endpoint and synthetic JSON before sending.",
                    );
                  })
                  .catch((err) =>
                    setStatusMsg(err instanceof Error ? err.message : "Preview blocked."),
                  );
              });
            }}
            className="rounded border border-slate-700 bg-slate-800 px-3 py-1.5 font-semibold"
          >
            Preview Connection Test
          </button>
          <button
            type="button"
            data-testid="settings-send-probe"
            onClick={() => {
              void sendProviderConnectionTest(selectedProviderId, false)
                .then((res) => {
                  setTestPreview(res);
                  setStatusMsg(
                    res.ok ? `Probe passed (${res.model}).` : (res.error ?? "Probe failed."),
                  );
                  if (res.diagnosis) setDiagnosis(res.diagnosis);
                })
                .catch((err) => setStatusMsg(err instanceof Error ? err.message : "Probe failed."));
            }}
            className="rounded border border-emerald-700 bg-emerald-950 px-3 py-1.5 font-semibold text-emerald-200"
          >
            Send Test Probe
          </button>
        </div>

        {discoveredModels.length > 0 && (
          <div className="mt-2 flex items-center gap-2">
            <span className="text-slate-400">Discovered:</span>
            <select
              data-testid="settings-discovered-models"
              value={providerModelDraft}
              onChange={(ev) => setProviderModelDraft(ev.target.value)}
              className="rounded border border-slate-700 bg-slate-950 px-2 py-1"
            >
              {discoveredModels.map((m) => (
                <option key={m} value={m}>
                  {m}
                </option>
              ))}
            </select>
          </div>
        )}

        {testPreview && (
          <div
            data-testid="settings-probe-preview"
            className="mt-3 rounded-xl border border-slate-800 bg-slate-950 p-3 font-mono text-[11px]"
          >
            <div>
              Endpoint: {testPreview.endpointUrl} · Model: {testPreview.model} · Text:{" "}
              {testPreview.capabilities.text}
            </div>
            <pre className="mt-1 max-h-40 overflow-auto text-slate-300">
              {JSON.stringify(testPreview.preview.payload, null, 2)}
            </pre>
          </div>
        )}

        {/* Quality Preset, Fallback & Prompt */}
        <div className="mt-4 grid grid-cols-1 gap-3 border-t border-slate-800 pt-4 md:grid-cols-2">
          <label className="flex flex-col gap-1">
            <span className="text-slate-300">Quality Preset</span>
            <select
              data-testid="settings-quality-preset"
              value={settings.quality}
              onChange={(ev) => void updateQualityPreset(ev.target.value as QualityPresetName)}
              className="rounded border border-slate-700 bg-slate-950 px-3 py-1.5"
            >
              {Object.values(QUALITY_PRESETS).map((q) => (
                <option key={q.name} value={q.name}>
                  {q.name} — {q.description}
                </option>
              ))}
            </select>
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-slate-300">Optional Fallback Provider</span>
            <select
              value={fallbackIdDraft}
              onChange={(ev) => {
                const next = ev.target.value;
                setFallbackIdDraft(next);
                if (!next) {
                  void setFallbackProviderId(undefined);
                }
              }}
              className="rounded border border-slate-700 bg-slate-950 px-3 py-1.5"
            >
              <option value="">None</option>
              {PROVIDER_PRESETS.filter((p) => p.id !== selectedProviderId).map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </label>
        </div>

        {fallbackIdDraft && (
          <div className="mt-2 rounded-lg border border-amber-700/70 bg-amber-950/30 p-3">
            <label className="flex items-start gap-2 text-amber-100">
              <input
                type="checkbox"
                checked={fallbackAck}
                onChange={(ev) => setFallbackAck(ev.target.checked)}
              />
              <span>
                Switching to fallback sends dialogue text and context to {fallbackIdDraft} and may
                incur charges. Direct vision never switches providers.
              </span>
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
                    setStatusMsg("Acknowledge fallback disclosure before approving fallback.");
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
                  setStatusMsg(
                    `Approved fallback from ${selectedProviderId} to ${fallbackIdDraft}.`,
                  );
                }}
                className="rounded bg-amber-600 px-2.5 py-1 font-semibold text-slate-950"
              >
                Approve Fallback
              </button>
            </div>
          </div>
        )}

        <label className="mt-3 flex flex-col gap-1">
          <span className="text-slate-300">Localization Prompt</span>
          <textarea
            data-testid="settings-prompt-input"
            rows={2}
            value={promptDraft}
            onChange={(ev) => setPromptDraft(ev.target.value)}
            onBlur={() => void updatePrompt(promptDraft)}
            className="rounded border border-slate-700 bg-slate-950 p-2 text-xs"
          />
        </label>
      </section>

      {/* 4. Cache & Redacted Settings/Glossary Transfer */}
      <section className="rounded-2xl border border-slate-800 bg-slate-900/80 p-5 text-xs">
        <h2 className="text-sm font-bold text-white">4. Cache &amp; Redacted Settings Transfer</h2>
        <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
          <label className="flex cursor-pointer items-center gap-2">
            <input
              type="checkbox"
              data-testid="settings-cache-enabled"
              checked={settings.cacheEnabled}
              onChange={(ev) => void updateCacheEnabled(ev.target.checked)}
            />
            <span>Enable local OCR &amp; translation cache (30-day TTL, 50 MiB LRU cap)</span>
          </label>
          <span data-testid="settings-cache-stats" className="text-slate-400">
            OCR: {cacheStats.ocrCount} · Translations: {cacheStats.translationCount} · Edits:{" "}
            {cacheStats.editCount} ({Math.round(cacheStats.cacheBytes / 1024)} KiB)
          </span>
        </div>

        <hr className="my-4 border-slate-800" />
        <p className="text-slate-300">
          Export and import settings plus {glossaries.length} series glossary/glossaries as redacted
          JSON. API keys, worker tokens, headers, cookies, reading history, and consent grants are
          strictly excluded, and all consents reset on import.
        </p>

        <div className="mt-3 flex flex-wrap items-center gap-2">
          <button
            type="button"
            data-testid="settings-export-transfer"
            onClick={() => {
              const json = exportRedactedTransferJson();
              setExportedJson(json);
              setStatusMsg("Generated redacted transfer JSON (secrets and consents omitted).");
            }}
            className="rounded border border-slate-700 bg-slate-800 px-3 py-1.5 font-semibold"
          >
            Export Redacted JSON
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
                setImportError(err instanceof Error ? err.message : "Transfer rejected.");
              }
            }}
            className="rounded bg-sky-600 px-3 py-1.5 font-semibold text-white"
          >
            Review Import JSON
          </button>
        </div>

        {exportedJson && (
          <textarea
            data-testid="settings-export-output"
            readOnly
            rows={5}
            value={exportedJson}
            className="mt-3 w-full rounded border border-slate-800 bg-slate-950 p-2 font-mono text-[11px]"
          />
        )}

        <textarea
          data-testid="settings-import-input"
          rows={4}
          placeholder="Paste redacted Manglify transfer JSON to review before importing..."
          value={importDraft}
          onChange={(ev) => setImportDraft(ev.target.value)}
          className="mt-3 w-full rounded border border-slate-800 bg-slate-950 p-2 font-mono text-[11px]"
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
            <h3 className="font-bold text-amber-200">
              Review Imported Destinations &amp; Glossaries
            </h3>
            <p className="mt-1 text-slate-300">
              Network mode: <strong>{pendingReview.review.network}</strong> · Quality:{" "}
              <strong>{pendingReview.review.quality}</strong> · Glossaries:{" "}
              <strong>{pendingReview.review.glossaryCount}</strong> (
              {pendingReview.review.totalGlossaryTerms} terms) · Consents reset:{" "}
              <strong>Yes (fresh approval required)</strong>
            </p>
            <ul className="mt-2 space-y-1 font-mono text-[11px] text-slate-200">
              {pendingReview.review.destinations.map((d) => (
                <li key={`${d.role}-${d.id}`}>
                  [{d.role}] {d.origin} · route={d.route} · mode={d.mode}
                  {d.model ? ` · model=${d.model}` : ""}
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
                    setStatusMsg(
                      "Transfer applied cleanly. Grant destination consent before sending requests.",
                    );
                  });
                }}
                className="rounded bg-emerald-600 px-3 py-1.5 font-semibold text-white"
              >
                Confirm &amp; Apply Import
              </button>
              <button
                type="button"
                onClick={() => setPendingReview(null)}
                className="rounded border border-slate-700 px-3 py-1.5"
              >
                Cancel
              </button>
            </div>
          </div>
        )}
      </section>
    </div>
  );
}
