"use client";

import type { Cleaning, ReadingDirection, SourceLanguage } from "@manglify/shared/contracts";
import type { SfxPreference } from "@manglify/shared/layout";
import Link from "next/link";
import { useCallback, useEffect, useRef } from "react";
import { PageStage } from "@/components/PageStage";
import { type ReaderViewMode, useWebWorkspace } from "@/lib/workspace-context";

export default function ReaderPage() {
  const {
    fontLoaded,
    settings,
    pages,
    activePageIndex,
    viewMode,
    pageUrls,
    progress,
    isTranslating,
    lastCacheBadge,
    lastError,
    compareOriginal,
    holdCompare,
    selectedRegionId,
    cropMode,
    cropBounds,
    expiredPatchPolicy,
    activeGlossary,
    loadFiles,
    focusPage,
    setViewMode,
    setSelectedRegionId,
    setCropMode,
    setCropBounds,
    setCompareOriginal,
    setHoldCompare,
    translateScope,
    retrySingleRegion,
    cancelTranslation,
    updateWorkerSettings,
    updateSfxPreference,
    updateAllowSeamNeighbors,
    setWorkerConsent,
    setProviderConsent,
    clearError,
  } = useWebWorkspace();

  const touchStartRef = useRef<{ x: number; y: number } | null>(null);
  const stripSlotRefs = useRef<Map<number, HTMLDivElement>>(new Map());
  const effectiveCompare = compareOriginal || holdCompare;

  // Automatically focus visible vertical-strip pages so the bounded decode window slides on scroll
  useEffect(() => {
    if (viewMode !== "vertical-strip" || pages.length === 0) return;
    if (typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(
      (entries) => {
        let bestIdx = -1;
        let bestRatio = 0;
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          const idx = Number((entry.target as HTMLElement).dataset.stripIndex);
          if (Number.isInteger(idx) && entry.intersectionRatio > bestRatio) {
            bestRatio = entry.intersectionRatio;
            bestIdx = idx;
          }
        }
        if (bestIdx >= 0) {
          focusPage(bestIdx);
        }
      },
      { threshold: [0.15, 0.5] },
    );
    for (const el of stripSlotRefs.current.values()) {
      observer.observe(el);
    }
    return () => observer.disconnect();
  }, [focusPage, pages.length, viewMode]);

  const currentPage = pages[activePageIndex];
  const spreadSecondPage =
    viewMode === "rtl-spread" && activePageIndex + 1 < pages.length
      ? pages[activePageIndex + 1]
      : undefined;

  const stepPage = useCallback(
    (delta: number) => {
      if (pages.length === 0) return;
      const stepSize = viewMode === "rtl-spread" ? 2 : 1;
      focusPage(activePageIndex + delta * stepSize);
    },
    [activePageIndex, focusPage, pages.length, viewMode],
  );

  // Keyboard navigation
  useEffect(() => {
    const onKeyDown = (ev: KeyboardEvent) => {
      const target = ev.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT")
      ) {
        return;
      }
      if (ev.key === "ArrowLeft") {
        ev.preventDefault();
        // In RTL manga mode, ArrowLeft advances to next page; LTR goes previous
        stepPage(settings.worker.options.readingDirection === "rtl" ? 1 : -1);
      } else if (ev.key === "ArrowRight") {
        ev.preventDefault();
        stepPage(settings.worker.options.readingDirection === "rtl" ? -1 : 1);
      } else if (ev.key === "ArrowDown" && viewMode !== "vertical-strip") {
        ev.preventDefault();
        stepPage(1);
      } else if (ev.key === "ArrowUp" && viewMode !== "vertical-strip") {
        ev.preventDefault();
        stepPage(-1);
      } else if (ev.key.toLowerCase() === "c") {
        setCompareOriginal(!compareOriginal);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    compareOriginal,
    setCompareOriginal,
    settings.worker.options.readingDirection,
    stepPage,
    viewMode,
  ]);

  const primaryProvider = settings.providers[settings.primaryProviderId];
  const providerConsentActive = Boolean(
    settings.consents[settings.primaryProviderId] &&
      !settings.consents[settings.primaryProviderId]?.revoked,
  );

  const selectedContext = (() => {
    for (let pIdx = 0; pIdx < pages.length; pIdx += 1) {
      const p = pages[pIdx];
      const reg = p?.regions.find((r) => r.id === selectedRegionId);
      if (p && reg) {
        return { pageIndex: pIdx, page: p, region: reg };
      }
    }
    return null;
  })();

  const totalTranslated = pages.reduce(
    (sum, p) => sum + p.regions.filter((r) => r.status === "translated").length,
    0,
  );
  const totalRegions = pages.reduce((sum, p) => sum + p.regions.length, 0);

  return (
    <div className="mx-auto flex max-w-7xl flex-col gap-4 px-4 py-4">
      {/* Control Toolbar */}
      <section className="rounded-xl border border-slate-800 bg-slate-900/90 p-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <label className="cursor-pointer rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-semibold hover:bg-slate-700">
              Load File / CBZ
              <input
                data-testid="reader-file-input"
                type="file"
                multiple
                accept="image/jpeg,image/png,image/webp,image/avif,.cbz,.zip,.cbr,.rar"
                className="sr-only"
                onChange={(ev) => {
                  if (ev.target.files && ev.target.files.length > 0) {
                    void loadFiles(ev.target.files);
                  }
                  ev.target.value = "";
                }}
              />
            </label>

            {/* View mode switcher */}
            <fieldset
              aria-label="Reading layout"
              className="m-0 inline-flex rounded-lg border border-slate-700 bg-slate-950 p-0.5"
            >
              {(
                [
                  ["single", "Single"],
                  ["rtl-spread", "RTL Spread"],
                  ["vertical-strip", "Vertical Strip"],
                ] as Array<[ReaderViewMode, string]>
              ).map(([mode, label]) => (
                <button
                  key={mode}
                  type="button"
                  data-testid={`view-mode-${mode}`}
                  aria-pressed={viewMode === mode}
                  onClick={() => setViewMode(mode)}
                  className={`rounded-md px-2.5 py-1 text-xs font-semibold ${
                    viewMode === mode ? "bg-sky-600 text-white" : "text-slate-300 hover:text-white"
                  }`}
                >
                  {label}
                </button>
              ))}
            </fieldset>

            <select
              aria-label="Source language"
              data-testid="reader-source-lang"
              value={settings.worker.options.sourceLang}
              onChange={(ev) => {
                void updateWorkerSettings({
                  options: { sourceLang: ev.target.value as SourceLanguage },
                });
              }}
              className="rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-xs"
            >
              <option value="auto">Lang: Auto</option>
              <option value="ja">Japanese (JA)</option>
              <option value="ko">Korean (KO)</option>
              <option value="zh">Chinese (ZH)</option>
            </select>

            <select
              aria-label="Reading direction"
              data-testid="reader-reading-dir"
              value={settings.worker.options.readingDirection}
              onChange={(ev) => {
                const dir = ev.target.value as ReadingDirection;
                void updateWorkerSettings({ options: { readingDirection: dir } });
                if (dir === "vertical-strip") {
                  setViewMode("vertical-strip");
                }
              }}
              className="rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-xs"
            >
              <option value="rtl">Order: RTL</option>
              <option value="ltr">Order: LTR</option>
              <option value="vertical-strip">Order: Vertical Strip</option>
            </select>

            <select
              aria-label="Cleaning mode"
              data-testid="reader-cleaning"
              value={settings.worker.options.cleaning}
              onChange={(ev) => {
                void updateWorkerSettings({ options: { cleaning: ev.target.value as Cleaning } });
              }}
              className="rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-xs"
            >
              <option value="solid">Cleaning: Solid</option>
              <option value="none">Cleaning: Caption Only</option>
              <option value="inpaint">Cleaning: Patch</option>
            </select>
          </div>

          {/* Scope & Compare Controls */}
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              data-testid="scope-region-btn"
              aria-pressed={cropMode}
              onClick={() => {
                const next = !cropMode;
                setCropMode(next);
                if (next && !cropBounds) {
                  setCropBounds({ x: 0.1, y: 0.1, width: 0.5, height: 0.4 });
                }
              }}
              className={`rounded-lg border px-2.5 py-1.5 text-xs font-semibold ${
                cropMode
                  ? "border-sky-500 bg-sky-950 text-sky-200"
                  : "border-slate-700 bg-slate-800 text-slate-200"
              }`}
            >
              {cropMode ? "Region Selected" : "Select Region"}
            </button>

            <button
              type="button"
              data-testid="translate-page-btn"
              disabled={pages.length === 0 || isTranslating}
              onClick={() => {
                void translateScope(cropMode && cropBounds ? "region" : "page");
              }}
              className="rounded-lg bg-sky-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-sky-500 disabled:opacity-50"
            >
              {cropMode && cropBounds ? "Translate Region" : "Translate Page"}
            </button>

            <button
              type="button"
              data-testid="translate-chapter-btn"
              disabled={pages.length === 0 || isTranslating}
              onClick={() => {
                void translateScope("chapter");
              }}
              className="rounded-lg border border-sky-700 bg-sky-950/60 px-3 py-1.5 text-xs font-semibold text-sky-200 hover:bg-sky-900/60 disabled:opacity-50"
            >
              Translate Chapter ({pages.length}p)
            </button>

            <button
              type="button"
              data-testid="cancel-translation-btn"
              disabled={!isTranslating}
              onClick={cancelTranslation}
              className="rounded-lg border border-rose-700 bg-rose-950/60 px-2.5 py-1.5 text-xs font-semibold text-rose-200 disabled:opacity-40"
            >
              Cancel
            </button>

            <button
              type="button"
              data-testid="compare-toggle"
              aria-pressed={compareOriginal}
              onClick={() => setCompareOriginal(!compareOriginal)}
              className={`rounded-lg border px-2.5 py-1.5 text-xs font-semibold ${
                compareOriginal
                  ? "border-amber-500 bg-amber-950/60 text-amber-200"
                  : "border-slate-700 bg-slate-800 text-slate-200"
              }`}
            >
              {compareOriginal ? "View: Original" : "View: English"}
            </button>

            <button
              type="button"
              data-testid="hold-compare"
              onPointerDown={() => setHoldCompare(true)}
              onPointerUp={() => setHoldCompare(false)}
              onPointerLeave={() => setHoldCompare(false)}
              onKeyDown={(ev) => {
                if (ev.key === " " || ev.key === "Enter") setHoldCompare(true);
              }}
              onKeyUp={() => setHoldCompare(false)}
              className="rounded-lg border border-slate-700 bg-slate-800 px-2.5 py-1.5 text-xs font-semibold text-slate-200 hover:bg-slate-700"
            >
              Hold Original
            </button>

            <label className="flex items-center gap-1.5 text-xs text-slate-300">
              <span>SFX</span>
              <select
                data-testid="sfx-preference"
                value={settings.sfxPreference}
                onChange={(ev) => void updateSfxPreference(ev.target.value as SfxPreference)}
                className="rounded-lg border border-slate-700 bg-slate-950 px-2 py-1 text-xs text-slate-100"
              >
                <option value="preserve">Preserve art (default)</option>
                <option value="caption">Caption</option>
                <option value="clean-and-replace">Clean &amp; Replace</option>
              </select>
            </label>
          </div>
        </div>

        {/* Consent / Destination Disclosure + Progress Row */}
        <div className="mt-2.5 flex flex-wrap items-center justify-between gap-3 border-t border-slate-800 pt-2.5 text-[11px] text-slate-300">
          <div className="flex flex-wrap items-center gap-3">
            <label className="flex cursor-pointer items-center gap-1.5">
              <input
                type="checkbox"
                data-testid="reader-consent-ocr"
                checked={settings.worker.consentGranted}
                onChange={(ev) => void setWorkerConsent(ev.target.checked)}
              />
              <span>
                OCR Worker: <code className="text-sky-300">{settings.worker.baseUrl}</code>
              </span>
            </label>

            <label className="flex cursor-pointer items-center gap-1.5">
              <input
                type="checkbox"
                data-testid="reader-consent-provider"
                checked={providerConsentActive}
                onChange={(ev) => {
                  if (primaryProvider) {
                    void setProviderConsent(primaryProvider.id, {
                      allowVision: false,
                      revoked: !ev.target.checked,
                    });
                  }
                }}
              />
              <span>
                AI Text:{" "}
                <code className="text-sky-300">
                  {primaryProvider?.baseUrl ?? "none"} ({primaryProvider?.model ?? "none"})
                </code>
              </span>
            </label>

            {viewMode === "vertical-strip" && (
              <label className="flex cursor-pointer items-center gap-1.5">
                <input
                  type="checkbox"
                  data-testid="reader-seam-toggle"
                  checked={settings.allowSeamNeighbors}
                  onChange={(ev) => void updateAllowSeamNeighbors(ev.target.checked)}
                />
                <span>Cross-file seams</span>
              </label>
            )}

            <span className="text-slate-400">
              Glossary: <strong className="text-slate-200">{activeGlossary.seriesId}</strong> (
              {activeGlossary.terms.length} terms)
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-3">
            <span
              data-testid="reader-progress-stage"
              data-stage={progress?.stage ?? "idle"}
              className="rounded bg-slate-800 px-2 py-0.5 font-semibold text-slate-200"
            >
              {progress?.stage ?? "idle"}
            </span>
            <span data-testid="reader-progress-counts">
              {totalTranslated} / {totalRegions} translated
            </span>
            <span data-testid="reader-cache-badge" className="text-slate-400">
              {lastCacheBadge}
            </span>
            <span className="text-slate-500">metrics: {fontLoaded ? "canvas" : "fallback"}</span>
          </div>
        </div>

        {/* Numeric/Keyboard Corner Adjustment when Region Selection is Active */}
        {cropMode && cropBounds && (
          <div
            data-testid="reader-crop-controls"
            className="mt-2.5 flex flex-wrap items-center gap-3 border-t border-slate-800 pt-2 text-xs"
          >
            <span className="font-semibold text-sky-300">Region Box (normalized):</span>
            {(["x", "y", "width", "height"] as const).map((field) => (
              <label key={field} className="flex items-center gap-1">
                <span className="text-slate-400">{field}</span>
                <input
                  type="number"
                  step="0.02"
                  min={field === "x" || field === "y" ? 0 : 0.05}
                  max={1}
                  value={Number(cropBounds[field].toFixed(2))}
                  onChange={(ev) => {
                    const raw = Number(ev.target.value);
                    if (!Number.isFinite(raw)) return;
                    const next = { ...cropBounds, [field]: Math.max(0, Math.min(1, raw)) };
                    next.width = Math.max(0.05, Math.min(next.width, 1 - next.x));
                    next.height = Math.max(0.05, Math.min(next.height, 1 - next.y));
                    setCropBounds(next);
                  }}
                  className="w-16 rounded border border-slate-700 bg-slate-950 px-1.5 py-0.5 font-mono text-xs"
                />
              </label>
            ))}
            <button
              type="button"
              onClick={() => {
                setCropMode(false);
                setCropBounds(null);
              }}
              className="rounded border border-slate-700 px-2 py-0.5 text-xs hover:bg-slate-800"
            >
              Clear Crop
            </button>
          </div>
        )}
      </section>

      {/* Error + Blocked Origin Mixed Content Diagnosis */}
      {lastError && (
        <div
          role="alert"
          data-testid="reader-error-banner"
          className="rounded-xl border border-rose-700 bg-rose-950/60 p-3 text-xs text-rose-100"
        >
          <div className="flex items-start justify-between gap-3">
            <div>
              <p className="font-bold">{lastError.message}</p>
              {lastError.suggestion && <p className="mt-1">{lastError.suggestion}</p>}
              {lastError.diagnosis && (
                <div className="mt-2 rounded bg-slate-950/70 p-2 text-amber-200">
                  <div className="font-semibold">{lastError.diagnosis.summary}</div>
                  <ul className="mt-1 list-disc pl-4">
                    {lastError.diagnosis.actions.map((act) => (
                      <li key={act}>{act}</li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
            <button
              type="button"
              onClick={clearError}
              className="rounded border border-rose-700 px-2 py-1 text-[11px]"
            >
              Dismiss
            </button>
          </div>
        </div>
      )}

      {/* Main Reader Area */}
      {pages.length === 0 ? (
        <div className="flex flex-col items-center justify-center rounded-2xl border border-dashed border-slate-800 bg-slate-900/40 p-12 text-center">
          <p className="text-sm font-semibold text-slate-200">No chapter loaded in this session.</p>
          <p className="mt-1 text-xs text-slate-400">
            Select local images or a CBZ/ZIP file above, or open from the{" "}
            <Link href="/" prefetch={true} className="text-sky-400 underline">
              Home dropzone
            </Link>
            .
          </p>
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-[1fr_300px]">
          <div
            className="flex flex-col gap-3"
            onTouchStart={(ev) => {
              const t = ev.touches[0];
              if (t) {
                touchStartRef.current = { x: t.clientX, y: t.clientY };
              }
            }}
            onTouchEnd={(ev) => {
              if (viewMode === "vertical-strip" || !touchStartRef.current) return;
              const t = ev.changedTouches[0];
              if (!t) return;
              const dx = t.clientX - touchStartRef.current.x;
              const dy = t.clientY - touchStartRef.current.y;
              touchStartRef.current = null;
              if (Math.abs(dx) > 48 && Math.abs(dx) > Math.abs(dy) * 1.4) {
                const rtl = settings.worker.options.readingDirection === "rtl";
                stepPage(dx < 0 ? (rtl ? -1 : 1) : rtl ? 1 : -1);
              }
            }}
          >
            {/* Pagination Bar (Single & RTL Spread) */}
            {viewMode !== "vertical-strip" && (
              <div className="flex items-center justify-between rounded-xl border border-slate-800 bg-slate-900 px-3 py-2 text-xs">
                <button
                  type="button"
                  data-testid="reader-prev-page"
                  disabled={activePageIndex <= 0}
                  onClick={() => stepPage(-1)}
                  className="rounded border border-slate-700 bg-slate-800 px-3 py-1 font-semibold disabled:opacity-40"
                >
                  ← Prev
                </button>
                <span data-testid="reader-page-indicator" className="font-mono text-slate-300">
                  Page {activePageIndex + 1}
                  {spreadSecondPage ? `–${activePageIndex + 2}` : ""} / {pages.length}
                </span>
                <button
                  type="button"
                  data-testid="reader-next-page"
                  disabled={activePageIndex >= pages.length - (viewMode === "rtl-spread" ? 2 : 1)}
                  onClick={() => stepPage(1)}
                  className="rounded border border-slate-700 bg-slate-800 px-3 py-1 font-semibold disabled:opacity-40"
                >
                  Next →
                </button>
              </div>
            )}

            {/* Stages */}
            {viewMode === "vertical-strip" ? (
              <div
                data-testid="reader-vertical-strip"
                className="mx-auto flex w-full max-w-[820px] flex-col gap-0 overflow-hidden rounded-xl border border-slate-800 bg-black"
              >
                {pages.map((page, idx) => (
                  <div
                    key={page.entry.sourceId}
                    data-strip-index={idx}
                    ref={(el) => {
                      if (el) {
                        stripSlotRefs.current.set(idx, el);
                      } else {
                        stripSlotRefs.current.delete(idx);
                      }
                    }}
                  >
                    <PageStage
                      page={page}
                      pageIndex={idx}
                      objectUrl={pageUrls.get(idx)}
                      fontLoaded={fontLoaded}
                      showSfx={settings.showSfx}
                      sfxPreference={settings.sfxPreference}
                      compareOriginal={effectiveCompare}
                      selectedRegionId={selectedRegionId}
                      cropMode={cropMode && idx === activePageIndex}
                      cropBounds={cropBounds}
                      expiredPatchPolicy={expiredPatchPolicy}
                      stripMode={true}
                      onSelectRegion={(rid) => {
                        focusPage(idx);
                        setSelectedRegionId(rid);
                      }}
                      onChangeCropBounds={setCropBounds}
                    />
                  </div>
                ))}
              </div>
            ) : viewMode === "rtl-spread" && currentPage ? (
              <div
                data-testid="reader-rtl-spread"
                className="grid grid-cols-1 gap-3 md:grid-cols-2"
              >
                {/* Right-to-left spread puts next page on the left and current page on the right */}
                {spreadSecondPage ? (
                  <PageStage
                    page={spreadSecondPage}
                    pageIndex={activePageIndex + 1}
                    objectUrl={pageUrls.get(activePageIndex + 1)}
                    fontLoaded={fontLoaded}
                    showSfx={settings.showSfx}
                    sfxPreference={settings.sfxPreference}
                    compareOriginal={effectiveCompare}
                    selectedRegionId={selectedRegionId}
                    cropMode={false}
                    cropBounds={null}
                    expiredPatchPolicy={expiredPatchPolicy}
                    onSelectRegion={setSelectedRegionId}
                  />
                ) : (
                  <div className="hidden md:block" />
                )}
                <PageStage
                  page={currentPage}
                  pageIndex={activePageIndex}
                  objectUrl={pageUrls.get(activePageIndex)}
                  fontLoaded={fontLoaded}
                  showSfx={settings.showSfx}
                  sfxPreference={settings.sfxPreference}
                  compareOriginal={effectiveCompare}
                  selectedRegionId={selectedRegionId}
                  cropMode={cropMode}
                  cropBounds={cropBounds}
                  expiredPatchPolicy={expiredPatchPolicy}
                  onSelectRegion={setSelectedRegionId}
                  onChangeCropBounds={setCropBounds}
                />
              </div>
            ) : (
              currentPage && (
                <PageStage
                  page={currentPage}
                  pageIndex={activePageIndex}
                  objectUrl={pageUrls.get(activePageIndex)}
                  fontLoaded={fontLoaded}
                  showSfx={settings.showSfx}
                  sfxPreference={settings.sfxPreference}
                  compareOriginal={effectiveCompare}
                  selectedRegionId={selectedRegionId}
                  cropMode={cropMode}
                  cropBounds={cropBounds}
                  expiredPatchPolicy={expiredPatchPolicy}
                  onSelectRegion={setSelectedRegionId}
                  onChangeCropBounds={setCropBounds}
                />
              )
            )}
          </div>

          {/* Right Inspect Panel */}
          <aside className="flex flex-col gap-3 rounded-xl border border-slate-800 bg-slate-900/90 p-3 text-xs">
            <div className="flex items-center justify-between">
              <h2 className="font-bold text-white">Region Inspector</h2>
              <Link
                href="/studio"
                prefetch={true}
                data-testid="reader-goto-studio"
                className="rounded bg-slate-800 px-2 py-1 text-[11px] font-semibold text-sky-300 hover:bg-slate-700"
              >
                Edit in Studio →
              </Link>
            </div>

            {selectedContext ? (
              <div data-testid="reader-region-detail" className="flex flex-col gap-2">
                <div className="rounded border border-slate-800 bg-slate-950 p-2">
                  <div className="text-[11px] text-slate-400">
                    ID:{" "}
                    <span className="font-mono text-slate-200">{selectedContext.region.id}</span>
                  </div>
                  <div className="mt-0.5 text-[11px] text-slate-400">
                    Kind: {selectedContext.region.kind} · Status: {selectedContext.region.status}
                  </div>
                  <div className="mt-0.5 text-[11px] text-slate-400">
                    OCR Confidence:{" "}
                    {selectedContext.region.confidence !== null &&
                    selectedContext.region.confidence !== undefined
                      ? `${Math.round(selectedContext.region.confidence * 100)}%`
                      : "Unavailable"}
                  </div>
                  <div className="mt-0.5 text-[11px] text-slate-400">
                    Provider:{" "}
                    {selectedContext.region.providerId && selectedContext.region.model
                      ? `${selectedContext.region.providerId} / ${selectedContext.region.model}`
                      : "None"}
                  </div>
                </div>

                <div>
                  <div className="text-[11px] font-semibold text-slate-400">Source Text</div>
                  <div className="mt-1 rounded border border-slate-800 bg-slate-950 p-2 font-mono text-slate-200">
                    {selectedContext.region.sourceText || "(empty)"}
                  </div>
                </div>

                <div>
                  <div className="text-[11px] font-semibold text-slate-400">
                    English Translation
                  </div>
                  <div className="mt-1 rounded border border-slate-800 bg-slate-950 p-2 text-slate-100">
                    {selectedContext.region.translatedText || "(original preserved)"}
                  </div>
                </div>

                <button
                  type="button"
                  data-testid="reader-retry-region"
                  disabled={isTranslating}
                  onClick={() => {
                    void retrySingleRegion(
                      selectedContext.pageIndex,
                      selectedContext.region.id,
                      true,
                    );
                  }}
                  className="rounded-lg border border-sky-700 bg-sky-950 px-3 py-1.5 font-semibold text-sky-200 hover:bg-sky-900 disabled:opacity-40"
                >
                  Retry Selected Region
                </button>
              </div>
            ) : (
              <p className="text-slate-400">
                Translate a page or click any overlay region to inspect OCR source text, confidence,
                provider provenance, or retry a single bubble.
              </p>
            )}

            <hr className="border-slate-800" />
            <div className="flex flex-col gap-1.5 max-h-72 overflow-y-auto">
              {(currentPage?.regions ?? []).map((reg) => (
                <button
                  key={reg.id}
                  type="button"
                  onClick={() => setSelectedRegionId(reg.id)}
                  className={`rounded border px-2 py-1.5 text-left ${
                    selectedRegionId === reg.id
                      ? "border-sky-500 bg-sky-950/40"
                      : "border-slate-800 bg-slate-950/70 hover:border-slate-700"
                  }`}
                >
                  <div className="font-semibold text-slate-200">
                    #{reg.orderIndex + 1} {reg.kind} ({reg.status})
                  </div>
                  <div className="truncate text-[11px] text-slate-400">
                    {reg.translatedText || reg.sourceText}
                  </div>
                </button>
              ))}
            </div>
          </aside>
        </div>
      )}
    </div>
  );
}
