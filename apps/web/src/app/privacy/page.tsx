"use client";

import { useState } from "react";
import { useWebWorkspace } from "@/lib/workspace-context";

export default function PrivacyPage() {
  const {
    cacheStats,
    history,
    historyEnabled,
    glossaries,
    chapterMetrics,
    updateHistoryEnabled,
    clearCacheData,
    clearHistoryData,
    clearEditsData,
    clearGlossaryData,
    clearMetricsData,
    clearCredentialsData,
    clearAllLocalData,
  } = useWebWorkspace();

  const [statusMsg, setStatusMsg] = useState("");

  return (
    <div className="preferences mx-auto flex max-w-5xl flex-col gap-6 px-4 py-6">
      <section className="rounded-2xl border border-line bg-sheet p-6">
        <h1 className="text-xl font-bold text-ink">Privacy and local data</h1>
        <p className="mt-2 text-xs text-secondary">
          You can read local files without uploading them. Translation uses the services you
          approve. Reopen the same files after a refresh to restore your saved edits.
        </p>

        {statusMsg && (
          <div
            data-testid="privacy-status"
            className="mt-3 rounded-lg border border-copper/35 bg-wash px-3 py-2 text-xs text-copper"
          >
            {statusMsg}
          </div>
        )}

        <div className="mt-4 overflow-x-auto rounded-xl border border-line">
          <table className="w-full min-w-[640px] text-left text-xs">
            <thead className="bg-paper text-secondary">
              <tr>
                <th className="px-3 py-2">Action</th>
                <th className="px-3 py-2">What gets sent</th>
                <th className="px-3 py-2">What gets saved</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line bg-sheet text-secondary">
              <tr>
                <td className="px-3 py-2 font-semibold text-ink">Local File Reading</td>
                <td className="px-3 py-2">None (zero files sent to Next.js server).</td>
                <td className="px-3 py-2">
                  Archives, object URLs, and decoded images live in session memory only and are
                  released on navigation or close.
                </td>
              </tr>
              <tr>
                <td className="px-3 py-2 font-semibold text-ink">Text scanner (OCR)</td>
                <td className="px-3 py-2">
                  The selected page or crop, language, reading direction and cleaning options go to
                  your scanner.
                </td>
                <td className="px-3 py-2">
                  Worker processes images in memory (max 16 MiB / 32 MP, zero temp files, zero
                  request-body logs). Temporary cleaning patches stay in browser session memory
                  only; text-only OCR records cache up to 30 days / 50 MiB LRU when enabled.
                </td>
              </tr>
              <tr>
                <td className="px-3 py-2 font-semibold text-ink">Text translation</td>
                <td className="px-3 py-2">
                  Ordered dialogue, matching glossary entries, instructions, and bounded prior-page
                  text context (&lt;= 3 prior pages) to your approved OpenAI-compatible endpoint.
                  Direct browser fetch runs first; on local loopback sessions, if a provider omits
                  CORS headers, requests fall back through the stateless same-origin{" "}
                  <code>/api/ai-relay</code> route (zero logs, zero key storage, SSRF-protected).
                </td>
                <td className="px-3 py-2">
                  Remote AI providers follow their own retention and training policies; Manglify
                  cannot guarantee deletion on third-party servers.
                </td>
              </tr>
              <tr>
                <td className="px-3 py-2 font-semibold text-ink">Direct Vision (experimental)</td>
                <td className="px-3 py-2">
                  Selected crop/page pixels and localization prompt sent directly to a single
                  verified vision endpoint only after separate image consent (
                  <code>allowVision</code>).
                </td>
                <td className="px-3 py-2">
                  Automatic fallback forwarding of images to alternate providers is disabled. No
                  persistent image crops, masks, or patches are stored locally.
                </td>
              </tr>
              <tr>
                <td className="px-3 py-2 font-semibold text-ink">Redacted Settings Transfer</td>
                <td className="px-3 py-2">
                  Only exported manually as JSON (<code>manglify-settings-transfer</code> v1) to a
                  file or clipboard destination you choose.
                </td>
                <td className="px-3 py-2">
                  Strictly strips API keys, worker tokens, custom headers, cookies, reading history,
                  and consent grants. Imports require destination review and reset all consents.
                </td>
              </tr>
              <tr>
                <td className="px-3 py-2 font-semibold text-ink">Studio Edits &amp; Glossaries</td>
                <td className="px-3 py-2">None unless exported intentionally.</td>
                <td className="px-3 py-2">
                  Stored locally in browser IndexedDB without images, patches, prompts, or secrets
                  until you clear them below.
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>

      {/* Extension Permissions, Isolation & Limitations */}
      <div className="grid grid-cols-1 gap-6 md:grid-cols-2">
        <section className="rounded-2xl border border-line bg-sheet p-5 text-xs text-secondary">
          <h2 className="text-sm font-bold text-ink">Extension permissions</h2>
          <ul className="mt-3 space-y-2">
            <li>
              <strong className="text-ink">Minimal MV3 Permissions:</strong> Requests only{" "}
              <code>storage</code>, <code>activeTab</code>, <code>scripting</code>, and{" "}
              <code>contextMenus</code>, with <code>optional_host_permissions</code> requested per
              origin on user action. Zero static <code>host_permissions</code> or static{" "}
              <code>content_scripts</code>.
            </li>
            <li>
              <strong className="text-ink">Firefox Data Declaration:</strong> Declares{" "}
              <code>websiteContent</code> as required under Gecko built-in data consent (
              <code>browser_specific_settings.gecko.data_collection_permissions</code>) because
              selected page images/dialogue are sent to your configured OCR/AI endpoints.
            </li>
            <li>
              <strong className="text-ink">Network Isolation Modes:</strong> <code>local-only</code>{" "}
              permits loopback (<code>127.0.0.1</code> / <code>localhost</code>) endpoints only and
              blocks all paired or cloud routing; <code>paired</code> adds authenticated HTTPS
              paired PC routes; <code>online</code> requires per-origin consent.
            </li>
            <li>
              <strong className="text-ink">Credential Handling:</strong> API keys and paired tokens
              stay in memory by default and bind strictly to exact origins (origin changes clear
              prior key bindings and consent). Bundled offline Comic Neue fonts make zero external
              font CDN calls.
            </li>
          </ul>
        </section>

        <section className="rounded-2xl border border-line bg-sheet p-5 text-xs text-secondary">
          <h2 className="text-sm font-bold text-ink">Limitations and support</h2>
          <ul className="mt-3 space-y-2">
            <li>
              <strong className="text-ink">Unsupported Archives:</strong> CBR / RAR archives are not
              supported (<code>unsupported_cbr</code>); convert <code>.cbr</code> files to{" "}
              <code>.cbz</code>/<code>.zip</code> before opening.
            </li>
            <li>
              <strong className="text-ink">Extension Signing Status:</strong> Current Chrome and
              Firefox MV3 release zips are <strong>unsigned</strong> release candidates built from
              lockfiles for self-loading/review and have not been published to Chrome Web Store or
              Firefox AMO.
            </li>
            <li>
              <strong className="text-ink">Self-Hosted Reverse Proxies:</strong> Operators deploying
              the OCR worker behind TLS ingress must disable request body logging and disk buffering
              (<code>proxy_request_buffering off</code>) before making memory-only claims.
            </li>
            <li>
              <strong className="text-ink">Operator &amp; Support Contact:</strong> For hosted
              instances, contact your deployment operator. For upstream codebase issues or privacy
              inquiries (<code>manglify@manglify.app</code> extension ID), use the project
              repository issue tracker.
            </li>
          </ul>
        </section>
      </div>

      {/* Step-by-step Deletion Instructions */}
      <section className="rounded-2xl border border-line bg-sheet p-5 text-xs text-secondary">
        <h2 className="text-sm font-bold text-ink">Data deletion</h2>
        <ol className="mt-2 list-decimal space-y-1.5 pl-5">
          <li>
            Click individual controls below (or <strong>Clear All Local Data</strong>) to delete
            cached OCR/translation records, optional reading history, Studio edits, glossaries,
            sanitized chapter metrics, and in-memory/remembered credentials.
          </li>
          <li>
            In the browser extension Popup or Options page, click <strong>Revoke</strong> /{" "}
            <strong>Revoke Site</strong> / <strong>Revoke CDN</strong> /{" "}
            <strong>Revoke Pairing</strong> to cancel site opt-ins, remove optional host
            permissions, and clear paired PC bearer tokens.
          </li>
          <li>
            To remove all browser storage directly, clear site data / IndexedDB (
            <code>manglify-web-store</code>, <code>manglify-web-workspace</code>,{" "}
            <code>manglify-extension-store</code>) in browser settings or remove the extension. No
            Manglify server holds your chapters; remote AI providers remain subject to their own
            deletion policies.
          </li>
        </ol>
      </section>

      {/* Optional History Toggle */}
      <section className="rounded-2xl border border-line bg-sheet p-5 text-xs">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <label className="flex cursor-pointer items-center gap-2">
            <input
              type="checkbox"
              data-testid="privacy-history-toggle"
              checked={historyEnabled}
              onChange={(ev) => updateHistoryEnabled(ev.target.checked)}
            />
            <span className="font-semibold text-ink">
              Enable optional local chapter title history (off by default; stores zero images)
            </span>
          </label>
          <span className="text-muted">{history.length} recorded entry/entries</span>
        </div>
      </section>

      {/* Clear saved data */}
      <section className="rounded-2xl border border-line bg-sheet p-5 text-xs">
        <h2 className="text-sm font-bold text-ink">Independent Clear Controls</h2>
        <p className="mt-1 text-muted">
          OCR records: {cacheStats.ocrCount} · Translation records: {cacheStats.translationCount} ·
          Edit records: {cacheStats.editCount} · Glossaries: {glossaries.length} · History:{" "}
          {history.length}
        </p>

        <div className="mt-4 flex flex-wrap gap-2">
          <button
            type="button"
            data-testid="privacy-clear-cache"
            onClick={() =>
              void clearCacheData().then(() => setStatusMsg("Cleared OCR and translation cache."))
            }
            className="rounded-lg border border-edge bg-surface px-3 py-2 font-semibold hover:bg-raised"
          >
            Clear Cache
          </button>
          <button
            type="button"
            data-testid="privacy-clear-history"
            onClick={() =>
              void clearHistoryData().then(() => setStatusMsg("Cleared optional reading history."))
            }
            className="rounded-lg border border-edge bg-surface px-3 py-2 font-semibold hover:bg-raised"
          >
            Clear History
          </button>
          <button
            type="button"
            data-testid="privacy-clear-edits"
            onClick={() =>
              void clearEditsData().then(() => setStatusMsg("Cleared saved Studio edits."))
            }
            className="rounded-lg border border-edge bg-surface px-3 py-2 font-semibold hover:bg-raised"
          >
            Clear Edits
          </button>
          <button
            type="button"
            data-testid="privacy-clear-glossaries"
            onClick={() =>
              void clearGlossaryData().then(() => setStatusMsg("Cleared local glossaries."))
            }
            className="rounded-lg border border-edge bg-surface px-3 py-2 font-semibold hover:bg-raised"
          >
            Clear Glossaries
          </button>
          <button
            type="button"
            data-testid="privacy-clear-metrics"
            onClick={() =>
              void clearMetricsData().then(() => setStatusMsg("Cleared per-chapter metrics."))
            }
            className="rounded-lg border border-edge bg-surface px-3 py-2 font-semibold hover:bg-raised"
          >
            Clear Chapter Metrics
          </button>
          <button
            type="button"
            data-testid="privacy-clear-credentials"
            onClick={() =>
              void clearCredentialsData().then(() =>
                setStatusMsg("Cleared all in-memory and device-remembered credentials."),
              )
            }
            className="rounded-lg border border-edge bg-surface px-3 py-2 font-semibold hover:bg-raised"
          >
            Clear Credentials
          </button>
          <button
            type="button"
            data-testid="privacy-clear-all"
            onClick={() =>
              void clearAllLocalData().then(() =>
                setStatusMsg(
                  "Cleared all local caches, history, edits, glossaries, settings, and credentials.",
                ),
              )
            }
            className="rounded-lg border border-danger/35 bg-alert px-3 py-2 font-semibold text-danger hover:bg-alert"
          >
            Clear All Local Data
          </button>
        </div>

        <div className="mt-4 rounded-xl border border-line bg-paper p-3 text-xs text-secondary">
          <div className="font-semibold text-ink">
            Sanitized Per-Chapter Metrics ({Object.keys(chapterMetrics).length} chapters)
          </div>
          {Object.keys(chapterMetrics).length === 0 ? (
            <div className="mt-1 text-muted">No chapter metrics recorded yet.</div>
          ) : (
            <div className="mt-2 space-y-1">
              {Object.values(chapterMetrics).map((rec) => (
                <div
                  key={rec.chapterId}
                  className="flex flex-wrap items-center justify-between gap-2 border-b border-line py-1"
                >
                  <span>
                    {rec.chapterId} — {rec.pagesProcessed} pages · OCR{" "}
                    {Math.round(rec.timingsMs.ocrMs)}ms · TR {Math.round(rec.timingsMs.translateMs)}
                    ms · {rec.tokens.total} tok · {rec.retries} retries · hits {rec.cache.ocrHits}/
                    {rec.cache.translationHits}
                  </span>
                  <button
                    type="button"
                    onClick={() => void clearMetricsData(rec.chapterId)}
                    className="rounded border border-edge px-2 py-0.5 text-[11px] hover:bg-surface"
                  >
                    Reset
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
