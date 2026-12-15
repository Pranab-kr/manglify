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
    <div className="mx-auto flex max-w-5xl flex-col gap-6 px-4 py-6">
      <section className="rounded-2xl border border-slate-800 bg-slate-900/80 p-6">
        <h1 className="text-xl font-bold text-white">
          Privacy Disclosures &amp; Local Data Controls
        </h1>
        <p className="mt-2 text-xs text-slate-300">
          Manglify processes local images and archives inside your browser. Reopening a local
          chapter after closing the tab or refreshing requires reselecting the file; saved edits
          attach automatically by SHA-256 content digest until cleared.
        </p>

        {statusMsg && (
          <div
            data-testid="privacy-status"
            className="mt-3 rounded-lg border border-emerald-700/70 bg-emerald-950/40 px-3 py-2 text-xs text-emerald-200"
          >
            {statusMsg}
          </div>
        )}

        <div className="mt-4 overflow-x-auto rounded-xl border border-slate-800">
          <table className="w-full text-left text-xs">
            <thead className="bg-slate-950 text-slate-300">
              <tr>
                <th className="px-3 py-2">Operation</th>
                <th className="px-3 py-2">Data Leaving Browser</th>
                <th className="px-3 py-2">Manglify Local Retention vs Third-Party Policies</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800 bg-slate-900/50 text-slate-300">
              <tr>
                <td className="px-3 py-2 font-semibold text-white">Local File Reading</td>
                <td className="px-3 py-2">None (zero files sent to Next.js server).</td>
                <td className="px-3 py-2">
                  Archives, object URLs, and decoded images live in session memory only and are
                  released on navigation or close.
                </td>
              </tr>
              <tr>
                <td className="px-3 py-2 font-semibold text-white">OCR Worker</td>
                <td className="px-3 py-2">
                  Selected page/crop pixels and OCR options to chosen worker.
                </td>
                <td className="px-3 py-2">
                  Temporary cleaning patches stay in session memory only. Text-only OCR box records
                  cache up to 30 days / 50 MiB LRU when cache is enabled.
                </td>
              </tr>
              <tr>
                <td className="px-3 py-2 font-semibold text-white">Text Translation</td>
                <td className="px-3 py-2">
                  Ordered dialogue, matching glossary entries, instructions, and bounded prior-page
                  text context to your approved endpoint.
                </td>
                <td className="px-3 py-2">
                  Remote AI providers follow their own retention and training policies; Manglify
                  cannot guarantee deletion on third-party servers.
                </td>
              </tr>
              <tr>
                <td className="px-3 py-2 font-semibold text-white">
                  Studio Edits &amp; Glossaries
                </td>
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

      {/* Optional History Toggle */}
      <section className="rounded-2xl border border-slate-800 bg-slate-900/80 p-5 text-xs">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <label className="flex cursor-pointer items-center gap-2">
            <input
              type="checkbox"
              data-testid="privacy-history-toggle"
              checked={historyEnabled}
              onChange={(ev) => updateHistoryEnabled(ev.target.checked)}
            />
            <span className="font-semibold text-white">
              Enable optional local chapter title history (off by default; stores zero images)
            </span>
          </label>
          <span className="text-slate-400">{history.length} recorded entry/entries</span>
        </div>
      </section>

      {/* Independent Clear Controls */}
      <section className="rounded-2xl border border-slate-800 bg-slate-900/80 p-5 text-xs">
        <h2 className="text-sm font-bold text-white">Independent Clear Controls</h2>
        <p className="mt-1 text-slate-400">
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
            className="rounded-lg border border-slate-700 bg-slate-800 px-3 py-2 font-semibold hover:bg-slate-700"
          >
            Clear Cache
          </button>
          <button
            type="button"
            data-testid="privacy-clear-history"
            onClick={() =>
              void clearHistoryData().then(() => setStatusMsg("Cleared optional reading history."))
            }
            className="rounded-lg border border-slate-700 bg-slate-800 px-3 py-2 font-semibold hover:bg-slate-700"
          >
            Clear History
          </button>
          <button
            type="button"
            data-testid="privacy-clear-edits"
            onClick={() =>
              void clearEditsData().then(() => setStatusMsg("Cleared saved Studio edits."))
            }
            className="rounded-lg border border-slate-700 bg-slate-800 px-3 py-2 font-semibold hover:bg-slate-700"
          >
            Clear Edits
          </button>
          <button
            type="button"
            data-testid="privacy-clear-glossaries"
            onClick={() =>
              void clearGlossaryData().then(() => setStatusMsg("Cleared local glossaries."))
            }
            className="rounded-lg border border-slate-700 bg-slate-800 px-3 py-2 font-semibold hover:bg-slate-700"
          >
            Clear Glossaries
          </button>
          <button
            type="button"
            data-testid="privacy-clear-metrics"
            onClick={() =>
              void clearMetricsData().then(() => setStatusMsg("Cleared per-chapter metrics."))
            }
            className="rounded-lg border border-slate-700 bg-slate-800 px-3 py-2 font-semibold hover:bg-slate-700"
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
            className="rounded-lg border border-slate-700 bg-slate-800 px-3 py-2 font-semibold hover:bg-slate-700"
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
            className="rounded-lg border border-rose-700 bg-rose-950 px-3 py-2 font-semibold text-rose-200 hover:bg-rose-900"
          >
            Clear All Local Data
          </button>
        </div>

        <div className="mt-4 rounded-xl border border-slate-800 bg-slate-950/60 p-3 text-xs text-slate-300">
          <div className="font-semibold text-slate-200">
            Sanitized Per-Chapter Metrics ({Object.keys(chapterMetrics).length} chapters)
          </div>
          {Object.keys(chapterMetrics).length === 0 ? (
            <div className="mt-1 text-slate-400">No chapter metrics recorded yet.</div>
          ) : (
            <div className="mt-2 space-y-1">
              {Object.values(chapterMetrics).map((rec) => (
                <div
                  key={rec.chapterId}
                  className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-900 py-1"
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
                    className="rounded border border-slate-700 px-2 py-0.5 text-[11px] hover:bg-slate-800"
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
