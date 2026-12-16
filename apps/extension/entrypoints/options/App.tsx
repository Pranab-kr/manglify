import {
  type FallbackTrigger,
  type FetchModelsResult,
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
import { sendExtensionMessage } from "../../src/browser-adapter.js";
import type { SanitizedExtensionSettingsSnapshot } from "../../src/protocol.js";

export const OptionsApp: React.FC = () => {
  const [snapshot, setSnapshot] = useState<SanitizedExtensionSettingsSnapshot | null>(null);
  const [cacheStats, setCacheStats] = useState<CacheStoreStats | null>(null);
  const [statusMsg, setStatusMsg] = useState<string>("");

  // Worker draft state
  const [workerUrl, setWorkerUrl] = useState("http://127.0.0.1:8000");
  const [workerRoute, setWorkerRoute] = useState<ProviderRoute>("loopback");
  const [workerTokenDraft, setWorkerTokenDraft] = useState("");
  const [workerHealthOut, setWorkerHealthOut] = useState<string>("");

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

  // Fallback draft state
  const [fallbackProviderId, setFallbackProviderId] = useState<string>("");
  const [fallbackWarningAck, setFallbackWarningAck] = useState(false);
  const [fallbackTriggers, setFallbackTriggers] = useState<FallbackTrigger[]>([
    "rate_limit",
    "unavailable",
  ]);

  // Prompt & Transfer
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

  const refreshSeqRef = React.useRef(0);

  const refreshSnapshot = useCallback(async (syncDrafts = false) => {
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
      setStatusMsg(res.message);
    }
  }, []);

  useEffect(() => {
    void refreshSnapshot(true);
  }, [refreshSnapshot]);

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
        {statusMsg ? `Settings error: ${statusMsg}` : "Loading settings..."}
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
    setStatusMsg(`Network mode set to "${network}".`);
    await loadState();
  }

  async function saveWorker(requestBrowserPermission = false, skipReload = false): Promise<void> {
    if (!snapshot) return;
    const current = snapshot.worker;
    const res = await sendExtensionMessage({
      type: "ui:updateSettings",
      worker: {
        baseUrl: workerUrl,
        route: workerRoute,
        pipelineVersion: current.pipelineVersion,
        options: current.options,
        consentGranted: current.consentGranted,
        timeoutMs: current.timeoutMs,
      },
    });
    if (res.ok && requestBrowserPermission) {
      await sendExtensionMessage({
        type: "ui:requestOriginPermission",
        origin: workerUrl,
        role: "worker",
        requestBrowserPermission: true,
      });
    }
    setStatusMsg("Saved OCR worker settings.");
    if (!skipReload) {
      await loadState();
    }
  }

  async function saveWorkerToken(): Promise<void> {
    await sendExtensionMessage({
      type: "ui:setWorkerToken",
      origin: workerUrl,
      token: workerTokenDraft,
    });
    setWorkerTokenDraft("");
    setStatusMsg("Saved paired worker authentication token in trusted store.");
    await loadState();
  }

  async function testWorkerHealth(): Promise<void> {
    await saveWorker(false);
    const res = await sendExtensionMessage({ type: "ui:testWorkerHealth" });
    if (res.ok && res.kind === "data") {
      setWorkerHealthOut(JSON.stringify(res.data, null, 2));
      setStatusMsg("OCR worker /health check passed.");
    } else if (!res.ok) {
      setWorkerHealthOut(res.message);
      setStatusMsg(res.message);
    }
  }

  async function saveProvider(withOriginClearNotice = true): Promise<void> {
    if (!snapshot) return;
    const existing = snapshot.providers[selectedPresetId];
    const nextCfg: ProviderConfig = {
      id: selectedPresetId,
      revision: (existing?.revision ?? 0) + 1,
      baseUrl: providerUrlDraft,
      model: providerModelDraft,
      route: providerRouteDraft,
      mode: providerModeDraft,
      jsonMode: existing?.jsonMode ?? "auto",
      timeoutMs: existing?.timeoutMs ?? 30_000,
      maxConcurrency: existing?.maxConcurrency ?? (providerRouteDraft === "loopback" ? 1 : 2),
    };
    await sendExtensionMessage({
      type: "ui:updateSettings",
      translation: { primaryProviderId: selectedPresetId, prompt: promptDraft },
      provider: nextCfg,
    });
    if (withOriginClearNotice) {
      setStatusMsg("Saved provider configuration (origin change clears prior key & consent).");
    }
    await loadState();
  }

  async function saveProviderKey(): Promise<void> {
    if (!("origin" in normalizedUrlPreview)) {
      setStatusMsg("Enter a valid provider base URL before saving a key.");
      return;
    }
    await sendExtensionMessage({
      type: "ui:setProviderCredential",
      providerId: selectedPresetId,
      origin: normalizedUrlPreview.origin,
      apiKey: providerKeyDraft,
    });
    setProviderKeyDraft("");
    setStatusMsg(`API key bound strictly to ${normalizedUrlPreview.origin}.`);
    await loadState();
  }

  async function toggleRememberCredentials(enabled: boolean): Promise<void> {
    if (enabled && !rememberRiskAck) {
      setStatusMsg("Acknowledge the local storage risk warning before saving keys on disk.");
      return;
    }
    const res = await sendExtensionMessage({
      type: "ui:updateSettings",
      rememberCredentials: { enabled, riskAcknowledged: rememberRiskAck },
    });
    if (!res.ok) {
      setStatusMsg(res.message);
      return;
    }
    setStatusMsg(
      enabled ? "Remember credentials enabled." : "Credentials switched to memory-only.",
    );
    await loadState();
  }

  async function handleFetchModels(): Promise<void> {
    await saveProvider(false);
    const res = await sendExtensionMessage({
      type: "ui:fetchModels",
      providerId: selectedPresetId,
    });
    if (res.ok && res.kind === "data") {
      const data = res.data as FetchModelsResult;
      if (data.ok) {
        setDiscoveredModels(data.models);
        setStatusMsg(`Fetched ${data.models.length} model(s) from ${data.origin}.`);
      } else {
        setStatusMsg(data.error ?? "Model discovery unavailable; enter model manually.");
      }
    } else if (!res.ok) {
      setStatusMsg(res.message);
    }
  }

  async function handlePreviewTest(probeVision = false): Promise<void> {
    await saveProvider(false);
    const res = await sendExtensionMessage({
      type: "ui:testProviderPreview",
      providerId: selectedPresetId,
      probeVision,
    });
    if (res.ok && res.kind === "data") {
      setTestResult(res.data as TestConnectionResult);
      setStatusMsg(
        "Preview ready. Review destination, model, and synthetic payload before sending.",
      );
    } else if (!res.ok) {
      setStatusMsg(res.message);
    }
  }

  async function handleSendTest(probeVision = false): Promise<void> {
    const res = await sendExtensionMessage({
      type: "ui:testProviderSend",
      providerId: selectedPresetId,
      probeVision,
    });
    if (res.ok && res.kind === "data") {
      const result = res.data as TestConnectionResult;
      setTestResult(result);
      setStatusMsg(
        result.ok
          ? `Probe passed for ${result.origin} (${result.model}).`
          : (result.error ?? "Probe failed."),
      );
    } else if (!res.ok) {
      setStatusMsg(res.message);
    }
  }

  async function handleSaveFallback(): Promise<void> {
    if (!fallbackProviderId) {
      await sendExtensionMessage({
        type: "ui:updateSettings",
        translation: { fallbackProviderId: undefined },
      });
      setStatusMsg("Fallback provider cleared.");
      await loadState();
      return;
    }
    if (!fallbackWarningAck) {
      setStatusMsg("Confirm the shared context & billing warning before enabling fallback.");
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
    setStatusMsg(`Fallback approved from ${selectedPresetId} to ${fallbackProviderId}.`);
    await loadState();
  }

  return (
    <div className="mx-auto max-w-4xl p-6 flex flex-col gap-6 text-sm text-slate-100">
      <header className="flex items-center justify-between border-b border-slate-800 pb-4">
        <div>
          <h1 className="text-2xl font-bold text-sky-400">Manglify Extension Settings</h1>
          <p className="text-xs text-slate-400">
            Credentials remain strictly in trusted background memory unless explicitly opted in.
          </p>
        </div>
        <span className="rounded-full border border-slate-700 bg-slate-900 px-3 py-1 text-xs">
          Mode: <strong>{snapshot.network}</strong>
        </span>
      </header>

      {statusMsg && (
        <div
          role="status"
          data-testid="options-status"
          className="rounded-lg border border-sky-700 bg-sky-950/60 px-4 py-2 text-xs text-sky-200"
        >
          {statusMsg}
        </div>
      )}

      {/* Network Mode */}
      <section className="rounded-xl border border-slate-800 bg-slate-900 p-4 flex flex-col gap-3">
        <h2 className="text-base font-bold">1. Network Policy</h2>
        <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
          {(
            [
              [
                "local-only",
                "Local-only",
                "Loopback endpoints only. Blocks paired & cloud traffic.",
              ],
              ["paired", "Paired", "Loopback + explicitly authenticated HTTPS paired PC routes."],
              ["online", "Online", "Allows individually approved HTTPS cloud providers."],
            ] as const
          ).map(([mode, label, desc]) => (
            <button
              key={mode}
              type="button"
              data-testid={`network-mode-${mode}`}
              onClick={() => {
                void saveNetworkMode(mode);
              }}
              className={`rounded-lg border p-3 text-left ${
                snapshot.network === mode
                  ? "border-sky-500 bg-sky-950/50"
                  : "border-slate-700 bg-slate-950 hover:border-slate-600"
              }`}
            >
              <div className="font-semibold">{label}</div>
              <div className="text-xs text-slate-400 mt-1">{desc}</div>
            </button>
          ))}
        </div>
      </section>

      {/* OCR Worker & Phone-to-PC Pairing */}
      <section className="rounded-xl border border-slate-800 bg-slate-900 p-4 flex flex-col gap-3">
        <h2 className="text-base font-bold">2. OCR Worker &amp; Paired PC Connection</h2>
        <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
          <label className="flex flex-col gap-1 text-xs text-slate-300 md:col-span-2">
            OCR Worker Base URL
            <input
              data-testid="options-worker-url"
              type="url"
              value={workerUrl}
              onChange={(e) => setWorkerUrl(e.target.value)}
              className="rounded border border-slate-700 bg-slate-950 px-3 py-1.5 text-sm"
            />
          </label>
          <label className="flex flex-col gap-1 text-xs text-slate-300">
            Route
            <select
              data-testid="options-worker-route"
              value={workerRoute}
              onChange={(e) => setWorkerRoute(e.target.value as ProviderRoute)}
              className="rounded border border-slate-700 bg-slate-950 px-3 py-1.5 text-sm"
            >
              <option value="loopback">Loopback (This device)</option>
              <option value="paired">Paired PC (Authenticated HTTPS)</option>
              <option value="cloud">Remote HTTPS</option>
            </select>
          </label>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <label className="flex items-center gap-2 text-xs cursor-pointer">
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
                  await saveWorker(false, true);
                  await sendExtensionMessage({
                    type: checked ? "ui:requestOriginPermission" : "ui:revokeOriginPermission",
                    origin: workerUrl,
                    role: "worker",
                    ...(checked
                      ? { requestBrowserPermission: false }
                      : { removeBrowserPermission: false }),
                  });
                  await loadState();
                })();
              }}
            />
            Grant pixel transmission consent to OCR worker origin
          </label>
          <button
            type="button"
            data-testid="options-save-worker"
            onClick={() => {
              void saveWorker(false);
            }}
            className="rounded bg-sky-600 px-3 py-1.5 text-xs font-semibold hover:bg-sky-500"
          >
            Save Worker
          </button>
          <button
            type="button"
            data-testid="options-grant-worker-host"
            onClick={() => {
              void saveWorker(true);
            }}
            className="rounded border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-semibold hover:bg-slate-700"
          >
            Request Browser Host Permission
          </button>
          <button
            type="button"
            data-testid="options-test-worker"
            onClick={() => {
              void testWorkerHealth();
            }}
            className="rounded border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-semibold hover:bg-slate-700"
          >
            Test Worker /health
          </button>
        </div>

        {workerHealthOut && (
          <pre
            data-testid="options-worker-health-out"
            className="rounded bg-slate-950 p-2.5 text-[11px] text-emerald-300 overflow-x-auto"
          >
            {workerHealthOut}
          </pre>
        )}

        <hr className="border-slate-800" />

        <div className="text-xs font-semibold text-slate-300">
          Paired Phone-to-PC Authentication (
          {snapshot.worker.hasToken ? "Token stored" : "No token"})
        </div>
        <div className="grid grid-cols-1 md:grid-cols-3 gap-2">
          <input
            type="url"
            data-testid="options-pair-origin"
            placeholder="https://pc-pair.example:8443"
            value={pairOriginDraft}
            onChange={(e) => setPairOriginDraft(e.target.value)}
            className="rounded border border-slate-700 bg-slate-950 px-3 py-1.5 text-xs"
          />
          <input
            type="text"
            data-testid="options-pair-label"
            placeholder="Device label"
            value={pairLabelDraft}
            onChange={(e) => setPairLabelDraft(e.target.value)}
            className="rounded border border-slate-700 bg-slate-950 px-3 py-1.5 text-xs"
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
                setStatusMsg(
                  res.ok ? `Approved paired PC origin ${pairOriginDraft.trim()}.` : res.message,
                );
                void loadState();
              });
            }}
            className="rounded border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-semibold hover:bg-slate-700"
          >
            Approve Paired Origin
          </button>
        </div>
        <div className="flex gap-2">
          <input
            type="password"
            data-testid="options-worker-token"
            placeholder="Paired worker Bearer token (not exported)"
            value={workerTokenDraft}
            onChange={(e) => setWorkerTokenDraft(e.target.value)}
            className="flex-1 rounded border border-slate-700 bg-slate-950 px-3 py-1.5 text-xs"
          />
          <button
            type="button"
            data-testid="options-save-worker-token"
            onClick={() => {
              void saveWorkerToken();
            }}
            className="rounded border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-semibold hover:bg-slate-700"
          >
            Bind Token to Worker Origin
          </button>
        </div>
        {Object.values(snapshot.consents.pairings).length > 0 && (
          <div className="flex flex-col gap-1.5 pt-1">
            {Object.values(snapshot.consents.pairings).map((pair) => (
              <div
                key={pair.origin}
                className="flex items-center justify-between rounded border border-slate-800 bg-slate-950 px-3 py-2 text-xs"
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
                        setStatusMsg(
                          res.ok
                            ? `Revoked pairing and cleared credentials for ${pair.origin}.`
                            : res.message,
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
      </section>

      {/* AI Provider Setup */}
      <section className="rounded-xl border border-slate-800 bg-slate-900 p-4 flex flex-col gap-3">
        <h2 className="text-base font-bold">3. AI Translation Provider</h2>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
          <label className="flex flex-col gap-1 text-xs text-slate-300">
            Preset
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
              className="rounded border border-slate-700 bg-slate-950 px-3 py-1.5 text-sm"
            >
              {PROVIDER_PRESETS.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </label>

          <label className="flex flex-col gap-1 text-xs text-slate-300">
            Route
            <select
              data-testid="options-provider-route"
              value={providerRouteDraft}
              onChange={(e) => setProviderRouteDraft(e.target.value as ProviderRoute)}
              className="rounded border border-slate-700 bg-slate-950 px-3 py-1.5 text-sm"
            >
              <option value="loopback">Loopback</option>
              <option value="paired">Paired PC</option>
              <option value="cloud">Cloud HTTPS</option>
            </select>
          </label>
        </div>

        <label className="flex flex-col gap-1 text-xs text-slate-300">
          Base URL
          <input
            data-testid="options-provider-url"
            type="url"
            value={providerUrlDraft}
            onChange={(e) => setProviderUrlDraft(e.target.value)}
            className="rounded border border-slate-700 bg-slate-950 px-3 py-1.5 text-sm"
          />
          <span className="text-[11px] text-slate-400">
            {"chatCompletionsUrl" in normalizedUrlPreview
              ? `Resolved endpoint: ${normalizedUrlPreview.chatCompletionsUrl}`
              : normalizedUrlPreview.error}
          </span>
        </label>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
          <label className="flex flex-col gap-1 text-xs text-slate-300">
            Model (manual entry or discovered)
            <input
              data-testid="options-provider-model"
              type="text"
              value={providerModelDraft}
              onChange={(e) => setProviderModelDraft(e.target.value)}
              className="rounded border border-slate-700 bg-slate-950 px-3 py-1.5 text-sm"
            />
          </label>
          <div className="flex items-end gap-2">
            <button
              type="button"
              data-testid="options-fetch-models"
              onClick={() => {
                void handleFetchModels();
              }}
              className="rounded border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-semibold hover:bg-slate-700"
            >
              Fetch Models
            </button>
            {discoveredModels.length > 0 && (
              <select
                aria-label="Select discovered model"
                onChange={(e) => {
                  if (e.target.value) setProviderModelDraft(e.target.value);
                }}
                className="flex-1 rounded border border-slate-700 bg-slate-950 px-2 py-1.5 text-xs"
              >
                <option value="">Choose model...</option>
                {discoveredModels.map((m) => (
                  <option key={m} value={m}>
                    {m}
                  </option>
                ))}
              </select>
            )}
          </div>
        </div>

        {/* Key Management */}
        <div className="rounded-lg border border-slate-800 bg-slate-950 p-3 flex flex-col gap-2">
          <div className="text-xs font-semibold">
            API Key ({activeProviderCfg?.hasCredential ? "Bound to origin" : "Not set"})
          </div>
          <div className="flex gap-2">
            <input
              data-testid="options-provider-key"
              type="password"
              autoComplete="off"
              placeholder="API key (never sent to page scripts or exports)"
              value={providerKeyDraft}
              onChange={(e) => setProviderKeyDraft(e.target.value)}
              className="flex-1 rounded border border-slate-700 bg-slate-900 px-3 py-1.5 text-xs"
            />
            <button
              type="button"
              data-testid="options-save-key"
              onClick={() => {
                void saveProviderKey();
              }}
              className="rounded border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-semibold hover:bg-slate-700"
            >
              Bind Key
            </button>
          </div>
          <label className="flex items-start gap-2 text-[11px] text-amber-300 cursor-pointer">
            <input
              type="checkbox"
              checked={rememberRiskAck}
              onChange={(e) => setRememberRiskAck(e.target.checked)}
            />
            <span>
              I understand browser local storage is unencrypted on disk if I enable
              remember-on-device.
            </span>
          </label>
          <div className="flex gap-2">
            <button
              type="button"
              onClick={() => {
                void toggleRememberCredentials(true);
              }}
              className="rounded border border-slate-700 bg-slate-800 px-2.5 py-1 text-[11px] font-semibold"
            >
              Remember on This Device
            </button>
            <button
              type="button"
              onClick={() => {
                void toggleRememberCredentials(false);
              }}
              className="rounded border border-slate-700 bg-slate-800 px-2.5 py-1 text-[11px] font-semibold"
            >
              Memory-Only (Default)
            </button>
          </div>
        </div>

        {/* Consent & Connection Test */}
        <div className="flex flex-wrap items-center gap-3">
          <label className="flex items-center gap-2 text-xs cursor-pointer">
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
            Grant dialogue consent to selected provider origin
          </label>
          <button
            type="button"
            data-testid="options-save-provider"
            onClick={() => {
              void saveProvider(true);
            }}
            className="rounded bg-sky-600 px-3 py-1.5 text-xs font-semibold hover:bg-sky-500"
          >
            Save Provider
          </button>
          <button
            type="button"
            data-testid="options-preview-test"
            onClick={() => {
              void handlePreviewTest(false);
            }}
            className="rounded border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-semibold hover:bg-slate-700"
          >
            Preview Connection Test
          </button>
          <button
            type="button"
            data-testid="options-send-test"
            onClick={() => {
              void handleSendTest(false);
            }}
            className="rounded border border-emerald-700 bg-emerald-950 px-3 py-1.5 text-xs font-semibold text-emerald-200 hover:bg-emerald-900"
          >
            Send Test Probe
          </button>
        </div>

        {testResult && (
          <div
            data-testid="options-test-preview"
            className="rounded border border-slate-700 bg-slate-950 p-3 text-[11px]"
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

        {/* Quality Preset & Editable Prompt */}
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
          <label className="flex flex-col gap-1 text-xs text-slate-300">
            Quality Preset
            <select
              value={snapshot.quality}
              onChange={(e) => {
                void sendExtensionMessage({
                  type: "ui:updateSettings",
                  translation: { quality: e.target.value as QualityPresetName },
                }).then(() => loadState());
              }}
              className="rounded border border-slate-700 bg-slate-950 px-3 py-1.5 text-xs"
            >
              {Object.values(QUALITY_PRESETS).map((q) => (
                <option key={q.name} value={q.name}>
                  {q.name} — {q.description}
                </option>
              ))}
            </select>
          </label>
          <label className="flex flex-col gap-1 text-xs text-slate-300">
            Optional Fallback Provider
            <select
              value={fallbackProviderId}
              onChange={(e) => setFallbackProviderId(e.target.value)}
              className="rounded border border-slate-700 bg-slate-950 px-3 py-1.5 text-xs"
            >
              <option value="">None (recommended)</option>
              {PROVIDER_PRESETS.filter((p) => p.id !== selectedPresetId).map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </label>
        </div>

        {fallbackProviderId && (
          <div className="rounded border border-amber-700 bg-amber-950/50 p-3 flex flex-col gap-2 text-xs">
            <label className="flex items-start gap-2 cursor-pointer text-amber-200">
              <input
                type="checkbox"
                checked={fallbackWarningAck}
                onChange={(e) => setFallbackWarningAck(e.target.checked)}
              />
              <span>
                Switching to fallback sends dialogue text &amp; context to {fallbackProviderId} and
                may incur charges. Never switches images or silent local-to-cloud without approval.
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
                Save Fallback Consent
              </button>
            </div>
          </div>
        )}

        <label className="flex flex-col gap-1 text-xs text-slate-300">
          Translation Instruction Prompt
          <textarea
            rows={3}
            value={promptDraft}
            onChange={(e) => setPromptDraft(e.target.value)}
            className="rounded border border-slate-700 bg-slate-950 px-3 py-1.5 text-xs"
          />
        </label>
      </section>

      {/* Site Preferences & Per-Origin Permissions */}
      <section className="rounded-xl border border-slate-800 bg-slate-900 p-4 flex flex-col gap-3">
        <h2 className="text-base font-bold">4. Site Preferences &amp; Per-Origin Permissions</h2>
        <div className="text-xs text-slate-400">
          Grant or revoke individual site opt-ins, CDN image origins, or paired device origins at
          any time.
        </div>
        <div className="flex flex-wrap gap-2">
          <input
            type="url"
            data-testid="options-cdn-origin"
            placeholder="https://cdn.reader.example"
            value={cdnOriginDraft}
            onChange={(e) => setCdnOriginDraft(e.target.value)}
            className="flex-1 min-w-[220px] rounded border border-slate-700 bg-slate-950 px-3 py-1.5 text-xs"
          />
          <button
            type="button"
            data-testid="options-grant-cdn"
            onClick={() => {
              if (!cdnOriginDraft.trim()) return;
              void sendExtensionMessage({
                type: "ui:requestOriginPermission",
                origin: cdnOriginDraft.trim(),
                role: "cdn",
                requestBrowserPermission: true,
              }).then((res) => {
                setStatusMsg(
                  res.ok ? `Granted CDN access for ${cdnOriginDraft.trim()}.` : res.message,
                );
                if (res.ok) setCdnOriginDraft("");
                void loadState();
              });
            }}
            className="rounded border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-semibold hover:bg-slate-700"
          >
            Grant CDN Origin
          </button>
        </div>
        <div className="flex flex-col gap-2">
          {Object.values(snapshot.sitePreferences).length === 0 && (
            <div className="text-xs text-slate-500">No per-site preferences recorded yet.</div>
          )}
          {Object.values(snapshot.sitePreferences).map((pref) => (
            <div
              key={pref.origin}
              className="flex items-center justify-between rounded border border-slate-800 bg-slate-950 px-3 py-2 text-xs"
            >
              <div>
                <strong>{pref.origin}</strong> · Auto-activate:{" "}
                {pref.autoActivateOptIn ? "Yes" : "No"} · Lang: {pref.sourceLang} (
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
              className="flex items-center justify-between rounded border border-slate-800 bg-slate-950 px-3 py-2 text-xs"
            >
              <div>
                CDN <strong>{cdn.origin}</strong> · {cdn.revoked ? "Revoked / Denied" : "Granted"}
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
                Revoke CDN
              </button>
            </div>
          ))}
        </div>
      </section>

      {/* Privacy, Cache & Sanitized Transfer */}
      <section className="rounded-xl border border-slate-800 bg-slate-900 p-4 flex flex-col gap-3">
        <h2 className="text-base font-bold">5. Privacy, Cache &amp; Sanitized Transfer</h2>
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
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
            Enable local OCR &amp; translation cache (30-day TTL / 50 MiB LRU cap; zero image crops
            stored)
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
              ["metrics", "Clear Chapter Metrics"],
              ["credentials", "Clear Credentials"],
              ["all", "Clear All Local Data"],
            ] as const
          ).map(([target, label]) => (
            <button
              key={target}
              type="button"
              data-testid={`clear-${target}`}
              onClick={() => {
                void sendExtensionMessage({ type: "ui:clearData", target }).then(() => {
                  setStatusMsg(`Cleared: ${target}.`);
                  void refreshSnapshot(target === "all");
                });
              }}
              className={`rounded border px-3 py-1.5 text-xs font-semibold ${
                target === "all"
                  ? "border-rose-700 bg-rose-950 text-rose-200 hover:bg-rose-900"
                  : "border-slate-700 bg-slate-800 hover:bg-slate-700"
              }`}
            >
              {label}
            </button>
          ))}
        </div>

        <hr className="border-slate-800" />

        <div className="space-y-2 rounded border border-slate-800 bg-slate-950/60 p-3">
          <div className="flex items-center justify-between gap-2">
            <label className="flex items-center gap-2 text-xs">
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
              Enable optional local reading history (off by default, stored separately from caches)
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
                    {Math.round(rec.timingsMs.translateMs)}ms · {rec.tokens.total} tok ·{" "}
                    {rec.retries} retries · hits {rec.cache.ocrHits}/{rec.cache.translationHits}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="space-y-2 rounded border border-slate-800 bg-slate-950/60 p-3">
          <div className="text-xs font-semibold text-slate-200">
            Series Glossaries &amp; Reviewed Name Suggestions
          </div>
          <div className="flex flex-wrap gap-2 items-center">
            <input
              type="text"
              placeholder="Series ID"
              value={glossarySeriesDraft}
              onChange={(e) => setGlossarySeriesDraft(e.target.value)}
              className="rounded border border-slate-700 bg-slate-950 px-2 py-1 text-xs"
            />
            <input
              type="text"
              placeholder="Source term"
              value={glossarySourceDraft}
              onChange={(e) => setGlossarySourceDraft(e.target.value)}
              className="rounded border border-slate-700 bg-slate-950 px-2 py-1 text-xs"
            />
            <input
              type="text"
              placeholder="Target term"
              value={glossaryTargetDraft}
              onChange={(e) => setGlossaryTargetDraft(e.target.value)}
              className="rounded border border-slate-700 bg-slate-950 px-2 py-1 text-xs"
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
              className="rounded border border-slate-700 bg-slate-800 px-2.5 py-1 text-xs"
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

        <hr className="border-slate-800" />

        <div className="flex flex-wrap gap-2 items-center">
          <button
            type="button"
            data-testid="options-export-settings"
            onClick={() => {
              void sendExtensionMessage({ type: "ui:exportSettings" }).then((res) => {
                if (res.ok && res.kind === "data") {
                  setExportJsonOut(String(res.data));
                  setStatusMsg(
                    "Exported sanitized settings transfer bundle (API keys, tokens, history & consents omitted).",
                  );
                }
              });
            }}
            className="rounded border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-semibold"
          >
            Export Sanitized Settings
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
                  setStatusMsg(
                    `Review ${res.review.review.destinations.length} destinations and ${res.review.review.glossaryCount} glossaries before confirming import.`,
                  );
                } else if (!res.ok) {
                  setPendingTransferReview(null);
                  setStatusMsg(res.message);
                }
              });
            }}
            className="rounded border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-semibold"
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
                    setStatusMsg(
                      "Confirmed import; all destination consents reset — grant consent before use.",
                    );
                    void refreshSnapshot(true);
                  } else {
                    setStatusMsg(res.message);
                  }
                });
              }}
              className="rounded border border-emerald-700 bg-emerald-950 px-3 py-1.5 text-xs font-semibold text-emerald-200"
            >
              Confirm Import (Reset Consents)
            </button>
          )}
        </div>

        {pendingTransferReview && (
          <div
            data-testid="transfer-review-summary"
            className="rounded border border-amber-800 bg-amber-950/40 p-2 text-xs text-amber-200 space-y-1"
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
            rows={5}
            value={exportJsonOut}
            className="rounded border border-slate-800 bg-slate-950 p-2 font-mono text-[11px]"
          />
        )}
        <textarea
          rows={3}
          placeholder="Paste exported sanitized settings JSON here to import..."
          value={importJsonDraft}
          onChange={(e) => {
            setImportJsonDraft(e.target.value);
            setPendingTransferReview(null);
          }}
          className="rounded border border-slate-800 bg-slate-950 p-2 font-mono text-[11px]"
        />
      </section>
    </div>
  );
};
