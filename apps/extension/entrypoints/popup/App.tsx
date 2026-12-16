import type React from "react";
import { useCallback, useEffect, useState } from "react";
import { browser } from "wxt/browser";
import {
  requestOriginHostPermissionInUserGesture,
  sendExtensionMessage,
} from "../../src/browser-adapter.js";
import type {
  ActiveTabSession,
  SanitizedExtensionSettingsSnapshot,
  SanitizedJobMetadata,
} from "../../src/protocol.js";
import { ThemeButton } from "../../src/ThemeButton.js";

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

  const isChromeBuiltin = snapshot?.translationEngine === "chrome-builtin";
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
  const blockedCdnOrigin = activeTab?.session?.blockedCdnOrigin;
  const setupNeeded = !workerAllowed || (!isChromeBuiltin && !providerAllowed);

  async function handleActivate(
    scope: "page" | "region" | "chapter",
    autoTranslate: boolean,
    openInspect = false,
  ): Promise<void> {
    if (!activeTab) {
      setStatusMessage("Open a manga webpage first.");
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
      autoTranslate
        ? scope === "chapter"
          ? "Translating chapter (visible panels first)…"
          : "Translating visible manga panels…"
        : "Manglify controls opened on page.",
    );
    await refreshState();
  }

  async function handleAllowBlockedCdn(): Promise<void> {
    if (!blockedCdnOrigin || !activeTab) return;
    // Request browser host permission directly inside this Popup click handler (user gesture!)
    const perm = await requestOriginHostPermissionInUserGesture(blockedCdnOrigin);
    if (!perm.granted) {
      setStatusMessage(perm.error ?? `Permission was not granted for ${blockedCdnOrigin}.`);
      return;
    }
    const res = await sendExtensionMessage({
      type: "ui:requestOriginPermission",
      origin: blockedCdnOrigin,
      role: "cdn",
      requestBrowserPermission: false,
    });
    if (!res.ok) {
      setStatusMessage(res.message);
      return;
    }
    setStatusMessage(`Allowed images from ${blockedCdnOrigin}. Translating…`);
    await handleActivate("chapter", true);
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
      // Request browser host permission directly inside this Popup click handler (user gesture!)
      const perm = await requestOriginHostPermissionInUserGesture(activeTab.origin);
      if (!perm.granted) {
        setStatusMessage(perm.error ?? `Permission was not granted for ${activeTab.origin}.`);
        return;
      }
      const res = await sendExtensionMessage({
        type: "ui:requestOriginPermission",
        origin: activeTab.origin,
        role: "site",
        requestBrowserPermission: false,
      });
      if (!res.ok) setStatusMessage(res.message);
      else setStatusMessage(`Auto-translate enabled for ${activeTab.origin}.`);
    } else {
      await sendExtensionMessage({
        type: "ui:revokeOriginPermission",
        origin: activeTab.origin,
        role: "all",
        providerId: primaryProvider?.id,
        removeBrowserPermission: true,
      });
      setStatusMessage(`Permissions cleared for ${activeTab.origin}.`);
    }
    await refreshState();
  }

  async function handleRetryInterrupted(jobId: string): Promise<void> {
    const res = await sendExtensionMessage({ type: "ui:retryInterruptedJob", jobId });
    if (res.ok && activeTab) {
      await handleActivate("chapter", true);
    } else if (!res.ok) {
      setStatusMessage(res.message);
    }
    await refreshState();
  }

  if (loading) {
    return <div className="w-[340px] p-4 text-xs text-secondary">Loading Manglify…</div>;
  }

  return (
    <div className="popup w-[374px] max-w-full p-4 flex flex-col gap-3 text-ink">
      <header className="flex items-center justify-between border-b border-line pb-2.5">
        <div className="flex items-center gap-2">
          <span className="brand-icon" />
          <h1>Manglify</h1>
          <span
            data-testid="popup-activation-badge"
            className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${
              activeTab?.session
                ? "bg-wash text-copper border border-copper/35"
                : "bg-surface text-secondary border border-edge"
            }`}
          >
            {activeTab?.session ? "Active" : "Ready"}
          </span>
        </div>
        <button
          type="button"
          data-testid="popup-open-options"
          onClick={() => {
            void browser.runtime.openOptionsPage();
          }}
          className="secondary ml-auto mr-2 px-3 text-xs"
        >
          Settings
        </button>
        <ThemeButton />
      </header>

      {/* Setup prompt if OCR or AI is not yet configured */}
      {setupNeeded && (
        <section className="rounded-lg border border-copper/35 bg-wash p-2.5 flex items-center justify-between gap-2">
          <span className="text-xs text-copper">
            Connect your scanner and translator in Settings.
          </span>
          <button
            type="button"
            onClick={() => {
              void browser.runtime.openOptionsPage();
            }}
            className="shrink-0 rounded bg-action px-2 py-1 text-xs font-bold text-white hover:bg-pressed"
          >
            Set up
          </button>
        </section>
      )}

      {/* One-click CDN Permission Fix (when a manhwa site hosts images on a separate domain) */}
      {blockedCdnOrigin && (
        <section
          data-testid="popup-cdn-banner"
          className="rounded-lg border border-copper/35 bg-wash p-2.5 flex flex-col gap-2"
        >
          <div className="text-xs text-copper">
            This site loads manga images from{" "}
            <code className="font-mono text-copper">{blockedCdnOrigin}</code>. Allow access once to
            translate them.
          </div>
          <button
            type="button"
            data-testid="popup-allow-cdn"
            onClick={() => {
              void handleAllowBlockedCdn();
            }}
            className="rounded-lg bg-action px-3 py-1.5 text-xs font-semibold text-white hover:bg-pressed"
          >
            Allow Images &amp; Translate
          </button>
        </section>
      )}

      {/* Interrupted Jobs Warning */}
      {interruptedJobs.length > 0 && (
        <section
          data-testid="popup-interrupted-banner"
          className="rounded-lg border border-copper/35 bg-wash p-2.5 flex flex-col gap-1.5"
        >
          <div className="font-semibold text-copper">Previous translation was paused</div>
          <button
            type="button"
            data-testid="popup-retry-interrupted"
            onClick={() => {
              const firstJob = interruptedJobs[0];
              if (firstJob) void handleRetryInterrupted(firstJob.jobId);
            }}
            className="self-start rounded bg-action px-2.5 py-1 text-xs font-semibold text-white hover:bg-pressed"
          >
            Resume Translation
          </button>
        </section>
      )}

      {!activeTab && (
        <p className="text-secondary">
          Open a manga site in a regular browser tab to translate it.
        </p>
      )}
      {/* Primary Action */}
      <div className="flex flex-col gap-2">
        <button
          type="button"
          data-testid="popup-translate-page"
          disabled={!activeTab}
          onClick={() => {
            void handleActivate("chapter", true);
          }}
          className="primary w-full disabled:opacity-50"
        >
          <svg
            aria-hidden="true"
            width="19"
            height="19"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
          >
            <path d="M3 5h12M9 2v3M13 5Q11 14 3 17M5 9q2 4 6 6m1 6 5-12 5 12m-8-4h6" />
          </svg>
          Translate chapter
        </button>

        <div className="grid grid-cols-2 gap-2">
          <button
            type="button"
            data-testid="popup-inspect-mode"
            disabled={!activeTab}
            onClick={() => {
              void handleActivate("page", false, true);
            }}
            className="rounded-lg border border-edge bg-surface px-2.5 py-1.5 font-semibold hover:bg-raised disabled:opacity-50"
          >
            Edit bubbles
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
            className="rounded-lg border border-danger/35 bg-alert px-2.5 py-1.5 font-semibold text-danger hover:bg-alert disabled:opacity-50"
          >
            Stop
          </button>
        </div>
      </div>

      {/* Translation access */}
      <section className="rounded-lg border border-line bg-sheet p-2.5 flex flex-col gap-1.5">
        <div className="flex items-center justify-between text-xs text-muted">
          <span className="font-semibold text-ink">Translation access</span>
          <span>
            {snapshot?.network === "local-only"
              ? "Local only"
              : snapshot?.network === "online"
                ? "Online"
                : "Paired"}
          </span>
        </div>
        <label className="flex items-center gap-2 cursor-pointer text-xs">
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
          <span className="truncate">
            Scanner · <code className="text-copper">{snapshot?.worker.origin || "not set"}</code>
          </span>
        </label>
        {isChromeBuiltin ? (
          <div className="flex items-center justify-between text-xs text-copper">
            <span>Translator: Chrome Built-in (Free · On-device)</span>
          </div>
        ) : (
          <label className="flex items-center gap-2 cursor-pointer text-xs">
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
            <span className="truncate">
              Translator ·{" "}
              <code className="text-copper">{primaryProvider?.origin || "not set"}</code>
            </span>
          </label>
        )}
      </section>

      {/* Site Auto-Translate & Revoke */}
      {activeTab && (
        <section className="rounded-lg border border-line bg-sheet p-2.5 flex items-center justify-between gap-2">
          <div className="min-w-0 text-xs text-secondary">
            <div className="font-medium text-ink">{activeTab.origin}</div>
            <div className="text-muted">
              Auto-translate: {sitePref?.autoActivateOptIn ? "On" : "Off"}
            </div>
          </div>
          <div className="flex shrink-0 gap-1.5">
            {!sitePref?.autoActivateOptIn && (
              <button
                type="button"
                data-testid="popup-grant-site"
                onClick={() => {
                  void handleSitePermission(true);
                }}
                className="rounded border border-edge bg-surface px-2 py-1 text-xs font-semibold hover:bg-raised"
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
              className="rounded border border-danger/35 bg-alert px-2 py-1 text-xs font-semibold text-danger hover:bg-alert"
            >
              Revoke
            </button>
          </div>
        </section>
      )}

      {activeTabJobs.length > 0 && (
        <div className="text-xs text-muted">
          Status: <span className="text-ink">{activeTabJobs[0]?.status}</span> (
          {activeTabJobs[0]?.completedRegions}/{activeTabJobs[0]?.totalRegions} bubbles)
        </div>
      )}

      {statusMessage && (
        <div role="status" className="text-xs text-copper">
          {statusMessage}
        </div>
      )}
    </div>
  );
};
