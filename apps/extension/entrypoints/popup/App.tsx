import type React from "react";
import { useCallback, useEffect, useState } from "react";
import { browser } from "wxt/browser";
import { sendExtensionMessage } from "../../src/browser-adapter.js";
import type {
  ActiveTabSession,
  SanitizedExtensionSettingsSnapshot,
  SanitizedJobMetadata,
} from "../../src/protocol.js";

interface ActiveTabInfo {
  tabId: number;
  origin: string;
  session?: ActiveTabSession | undefined;
  browserSitePermission: boolean;
  browserWorkerPermission: boolean;
  browserProviderPermission: boolean;
}

export const PopupApp: React.FC = () => {
  const [snapshot, setSnapshot] = useState<SanitizedExtensionSettingsSnapshot | null>(null);
  const [activeTab, setActiveTab] = useState<ActiveTabInfo | undefined>(undefined);
  const [jobs, setJobs] = useState<SanitizedJobMetadata[]>([]);
  const [statusMessage, setStatusMessage] = useState<string>("");
  const [loading, setLoading] = useState(true);

  const requestedTabId = (() => {
    const raw = new URLSearchParams(window.location.search).get("tabId");
    const num = raw ? Number.parseInt(raw, 10) : Number.NaN;
    return Number.isFinite(num) ? num : undefined;
  })();

  const refreshState = useCallback(async () => {
    const res = await sendExtensionMessage({
      type: "ui:getState",
      ...(requestedTabId !== undefined ? { tabId: requestedTabId } : {}),
    });
    if (res.ok && res.kind === "uiState") {
      setSnapshot(res.snapshot);
      setActiveTab(res.activeTab);
      setJobs(res.jobs);
    } else if (!res.ok) {
      setStatusMessage(res.message);
    }
    setLoading(false);
  }, [requestedTabId]);

  useEffect(() => {
    void refreshState();
  }, [refreshState]);

  const primaryProvider = snapshot ? snapshot.providers[snapshot.primaryProviderId] : undefined;
  const providerConsent = snapshot
    ? snapshot.consents.providers[snapshot.primaryProviderId]
    : undefined;
  const providerAllowed = Boolean(providerConsent && !providerConsent.revoked);
  const workerAllowed = Boolean(snapshot?.consents.workerGranted);
  const interruptedJobs = jobs.filter((j) => j.interrupted);
  const activeTabJobs = jobs.filter(
    (j) => activeTab && j.tabId === activeTab.tabId && !j.interrupted,
  );
  const sitePref = activeTab && snapshot ? snapshot.sitePreferences[activeTab.origin] : undefined;

  async function handleActivate(
    scope: "page" | "region",
    autoTranslate: boolean,
    openInspect = false,
  ): Promise<void> {
    if (!activeTab) {
      setStatusMessage("Open an http/https manga page tab first.");
      return;
    }
    const res = await sendExtensionMessage({
      type: "ui:activateTab",
      tabId: activeTab.tabId,
      scope,
      autoTranslate,
      openInspect,
    });
    if (!res.ok) {
      setStatusMessage(res.message);
      return;
    }
    setStatusMessage(
      autoTranslate ? "Activated and translating this page." : `Activated (${scope} mode).`,
    );
    await refreshState();
  }

  async function handleToggleWorkerConsent(granted: boolean): Promise<void> {
    if (!snapshot) return;
    if (granted) {
      await sendExtensionMessage({
        type: "ui:requestOriginPermission",
        origin: snapshot.worker.origin,
        role: "worker",
        requestBrowserPermission: false,
      });
    } else {
      await sendExtensionMessage({
        type: "ui:revokeOriginPermission",
        origin: snapshot.worker.origin,
        role: "worker",
        removeBrowserPermission: false,
      });
    }
    await refreshState();
  }

  async function handleToggleProviderConsent(granted: boolean): Promise<void> {
    if (!snapshot || !primaryProvider) return;
    await sendExtensionMessage({
      type: "ui:setProviderConsent",
      providerId: primaryProvider.id,
      allowVision: false,
      revoked: !granted,
    });
    await refreshState();
  }

  async function handleSitePermission(grant: boolean): Promise<void> {
    if (!activeTab) return;
    if (grant) {
      const res = await sendExtensionMessage({
        type: "ui:requestOriginPermission",
        origin: activeTab.origin,
        role: "site",
        requestBrowserPermission: true,
      });
      if (!res.ok) setStatusMessage(res.message);
    } else {
      await sendExtensionMessage({
        type: "ui:revokeOriginPermission",
        origin: activeTab.origin,
        role: "all",
        providerId: primaryProvider?.id,
        removeBrowserPermission: true,
      });
      setStatusMessage(`Revoked origin permissions for ${activeTab.origin}.`);
    }
    await refreshState();
  }

  async function handleRetryInterrupted(jobId: string): Promise<void> {
    const res = await sendExtensionMessage({ type: "ui:retryInterruptedJob", jobId });
    if (res.ok && activeTab) {
      await handleActivate("page", true);
    } else if (!res.ok) {
      setStatusMessage(res.message);
    }
    await refreshState();
  }

  if (loading) {
    return <div className="w-[360px] p-4 text-xs text-slate-300">Loading Manglify...</div>;
  }

  return (
    <div className="w-[380px] max-w-full p-4 flex flex-col gap-3 text-xs text-slate-100">
      <header className="flex items-center justify-between border-b border-slate-800 pb-2">
        <div>
          <h1 className="text-base font-bold tracking-tight text-sky-400">Manglify</h1>
          <p className="text-[11px] text-slate-400">
            Network: <span className="font-semibold text-slate-200">{snapshot?.network}</span>
          </p>
        </div>
        <button
          type="button"
          data-testid="popup-open-options"
          onClick={() => {
            void browser.runtime.openOptionsPage();
          }}
          className="rounded border border-slate-700 bg-slate-800 px-2.5 py-1 text-xs font-semibold hover:bg-slate-700"
        >
          Options
        </button>
      </header>

      {/* Active Tab Status */}
      <section className="rounded-lg border border-slate-800 bg-slate-900 p-2.5 flex flex-col gap-1.5">
        <div className="flex items-center justify-between">
          <span className="text-slate-400">Active Tab</span>
          <span
            data-testid="popup-activation-badge"
            className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${
              activeTab?.session
                ? "bg-emerald-950 text-emerald-300 border border-emerald-700"
                : "bg-slate-800 text-slate-300 border border-slate-700"
            }`}
          >
            {activeTab?.session ? `Active (gen ${activeTab.session.generation})` : "Not activated"}
          </span>
        </div>
        <div className="font-mono text-[11px] text-slate-200 break-all">
          {activeTab ? activeTab.origin : "No http/https tab selected"}
        </div>
        <p className="text-[11px] text-slate-400">
          First activation uses temporary active-tab access only when you click below.
        </p>
      </section>

      {/* Destinations & Data Categories Disclosure */}
      <section className="rounded-lg border border-slate-800 bg-slate-900 p-2.5 flex flex-col gap-2">
        <div className="font-semibold text-slate-200">Destinations &amp; Data Leaving Device</div>
        <label className="flex items-start gap-2 cursor-pointer">
          <input
            type="checkbox"
            data-testid="popup-consent-worker"
            checked={workerAllowed}
            onChange={(e) => {
              const checked = e.target.checked;
              setSnapshot((prev) =>
                prev ? { ...prev, consents: { ...prev.consents, workerGranted: checked } } : prev,
              );
              void handleToggleWorkerConsent(checked);
            }}
          />
          <span>
            <strong>Selected pixels</strong> → OCR Worker (
            <code className="text-sky-300">{snapshot?.worker.origin || "unconfigured"}</code>)
          </span>
        </label>
        <label className="flex items-start gap-2 cursor-pointer">
          <input
            type="checkbox"
            data-testid="popup-consent-provider"
            checked={providerAllowed}
            onChange={(e) => {
              const checked = e.target.checked;
              setSnapshot((prev) => {
                if (!prev || !primaryProvider) return prev;
                return {
                  ...prev,
                  consents: {
                    ...prev.consents,
                    providers: {
                      ...prev.consents.providers,
                      [primaryProvider.id]: {
                        providerId: primaryProvider.id,
                        origin: primaryProvider.origin,
                        route: primaryProvider.route,
                        allowVision: false,
                        revoked: !checked,
                        grantedAt: Date.now(),
                      },
                    },
                  },
                };
              });
              void handleToggleProviderConsent(checked);
            }}
          />
          <span>
            <strong>Dialogue text &amp; glossary</strong> →{" "}
            <code className="text-sky-300">{primaryProvider?.origin || "unconfigured"}</code> (
            {primaryProvider?.model})
          </span>
        </label>
        {snapshot?.fallbackProviderId && (
          <div className="text-[11px] text-amber-300">
            Approved fallback configured: {snapshot.fallbackProviderId}
          </div>
        )}
      </section>

      {/* Interrupted Jobs Warning */}
      {interruptedJobs.length > 0 && (
        <section
          data-testid="popup-interrupted-banner"
          className="rounded-lg border border-amber-700 bg-amber-950/60 p-2.5 flex flex-col gap-1.5"
        >
          <div className="font-semibold text-amber-200">
            Interrupted job(s) paused after background restart
          </div>
          <p className="text-[11px] text-amber-300">
            Manglify never auto-replays paid requests. Confirm below to retry.
          </p>
          <button
            type="button"
            data-testid="popup-retry-interrupted"
            onClick={() => {
              const firstJob = interruptedJobs[0];
              if (firstJob) void handleRetryInterrupted(firstJob.jobId);
            }}
            className="self-start rounded bg-amber-600 px-2.5 py-1 text-xs font-semibold text-slate-950 hover:bg-amber-500"
          >
            Retry Interrupted Job
          </button>
        </section>
      )}

      {/* Primary Reader Actions */}
      <div className="grid grid-cols-2 gap-2">
        <button
          type="button"
          data-testid="popup-translate-page"
          disabled={!activeTab}
          onClick={() => {
            void handleActivate("page", true);
          }}
          className="rounded bg-sky-600 px-3 py-2 font-semibold text-white hover:bg-sky-500 disabled:opacity-50"
        >
          Translate Page
        </button>
        <button
          type="button"
          data-testid="popup-select-region"
          disabled={!activeTab}
          onClick={() => {
            void handleActivate("region", false);
          }}
          className="rounded border border-slate-700 bg-slate-800 px-3 py-2 font-semibold hover:bg-slate-700 disabled:opacity-50"
        >
          Select Region
        </button>
        <button
          type="button"
          data-testid="popup-inspect-mode"
          disabled={!activeTab}
          onClick={() => {
            void handleActivate("page", false, true);
          }}
          className="rounded border border-slate-700 bg-slate-800 px-3 py-1.5 font-semibold hover:bg-slate-700 disabled:opacity-50"
        >
          Inspect Regions
        </button>
        <button
          type="button"
          data-testid="popup-cancel-jobs"
          disabled={!activeTab}
          onClick={() => {
            if (!activeTab) return;
            void sendExtensionMessage({ type: "ui:cancelTabJob", tabId: activeTab.tabId }).then(
              () => refreshState(),
            );
          }}
          className="rounded border border-rose-700 bg-rose-950 px-3 py-1.5 font-semibold text-rose-200 hover:bg-rose-900 disabled:opacity-50"
        >
          Cancel Jobs
        </button>
      </div>

      {/* Per-Origin Site & Revocation Controls */}
      {activeTab && (
        <section className="rounded-lg border border-slate-800 bg-slate-900 p-2.5 flex items-center justify-between gap-2">
          <div className="text-[11px] text-slate-300">
            Site auto-activate:{" "}
            <strong>{sitePref?.autoActivateOptIn ? "Opted in" : "Manual only"}</strong>
          </div>
          <div className="flex gap-1.5">
            {!sitePref?.autoActivateOptIn && (
              <button
                type="button"
                data-testid="popup-grant-site"
                onClick={() => {
                  void handleSitePermission(true);
                }}
                className="rounded border border-slate-700 bg-slate-800 px-2 py-1 text-[11px] font-semibold hover:bg-slate-700"
              >
                Allow Site
              </button>
            )}
            <button
              type="button"
              data-testid="popup-revoke-origin"
              onClick={() => {
                void handleSitePermission(false);
              }}
              className="rounded border border-rose-800 bg-rose-950/70 px-2 py-1 text-[11px] font-semibold text-rose-200 hover:bg-rose-900"
            >
              Revoke
            </button>
          </div>
        </section>
      )}

      {activeTabJobs.length > 0 && (
        <div className="text-[11px] text-slate-400">
          Last job: <span className="text-slate-200">{activeTabJobs[0]?.status}</span> (
          {activeTabJobs[0]?.completedRegions}/{activeTabJobs[0]?.totalRegions} regions)
        </div>
      )}

      {statusMessage && (
        <div role="status" className="text-[11px] text-sky-300">
          {statusMessage}
        </div>
      )}
    </div>
  );
};
