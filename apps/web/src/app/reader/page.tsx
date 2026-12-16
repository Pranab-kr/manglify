"use client";

import type { Cleaning, ReadingDirection, SourceLanguage } from "@manglify/shared/contracts";
import type { SfxPreference } from "@manglify/shared/layout";
import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { Icon } from "@/components/Icon";
import { PageStage } from "@/components/PageStage";
import { type ReaderViewMode, useWebWorkspace } from "@/lib/workspace-context";

function formatStageLabel(stage: string | undefined): string {
  switch (stage) {
    case "recognizing":
      return "Detecting text bubbles…";
    case "translating":
      return "Translating…";
    case "completed":
      return "Done";
    case "failed":
      return "Translation failed";
    case "cancelled":
      return "Stopped";
    default:
      return "Ready";
  }
}

export default function ReaderPage() {
  const [inspectorOpen, setInspectorOpen] = useState(false);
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
    expiredPatchPolicy,
    loadFiles,
    focusPage,
    setViewMode,
    setSelectedRegionId,
    setCompareOriginal,
    setHoldCompare,
    translateScope,
    retrySingleRegion,
    retryFailedRegions,
    rescanPage,
    cancelTranslation,
    updateWorkerSettings,
    updateSfxPreference,
    updateAllowSeamNeighbors,
    clearError,
  } = useWebWorkspace();

  const [optionsOpen, setOptionsOpen] = useState(false);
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
      { threshold: [0, 0.15, 0.5] },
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
      const next = Math.max(0, Math.min(pages.length - 1, activePageIndex + delta * stepSize));
      if (viewMode === "vertical-strip")
        stripSlotRefs.current.get(next)?.scrollIntoView({ block: "start" });
      focusPage(next);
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

  const providerConsentActive = Boolean(
    settings.consents[settings.primaryProviderId] &&
      !settings.consents[settings.primaryProviderId]?.revoked,
  );
  const setupIncomplete = !settings.worker.consentGranted || !providerConsentActive;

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
  const failedOnCurrentPage = (currentPage?.regions ?? []).filter(
    (r) => !r.isAdded && r.status === "failed",
  ).length;

  return (
    <div className="workspace reader">
      {/* Clean Single-Row Toolbar */}
      <section className="tools toolbar rounded-xl border border-line bg-sheet p-3">
        <div className="flex flex-wrap items-center justify-between gap-2.5">
          {/* Primary actions */}
          <div className="flex flex-wrap items-center gap-2">
            <label className="cursor-pointer rounded-lg border border-edge bg-surface px-3 py-1.5 text-xs font-semibold text-ink hover:bg-raised">
              Open file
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

            <button
              type="button"
              data-testid="translate-page-btn"
              disabled={pages.length === 0 || isTranslating}
              onClick={() => void translateScope("page")}
              className="rounded-lg bg-action px-4 py-1.5 text-xs font-semibold text-white hover:bg-pressed disabled:opacity-50"
            >
              <Icon name="translate" />
              {isTranslating ? "Translating…" : "Translate page"}
            </button>

            {failedOnCurrentPage > 0 && !isTranslating && (
              <button
                type="button"
                data-testid="retry-failed-btn"
                onClick={() => void retryFailedRegions(activePageIndex)}
                className="rounded-lg border border-copper/35 bg-wash px-3 py-1.5 text-xs font-semibold text-copper hover:bg-raised"
              >
                Retry Failed ({failedOnCurrentPage})
              </button>
            )}

            {pages.length > 1 && !isTranslating && (
              <button
                type="button"
                data-testid="translate-chapter-btn"
                disabled={isTranslating}
                onClick={() => void translateScope("chapter")}
                className="rounded-lg border border-copper/35 bg-wash px-3 py-1.5 text-xs font-semibold text-copper hover:bg-raised disabled:opacity-50"
              >
                Translate all ({pages.length})
              </button>
            )}

            {isTranslating && (
              <button
                type="button"
                data-testid="cancel-translation-btn"
                onClick={cancelTranslation}
                className="rounded-lg border border-danger/35 bg-alert px-3 py-1.5 text-xs font-semibold text-danger hover:bg-alert"
              >
                Stop
              </button>
            )}
          </div>

          {/* Reading & View controls */}
          <div className="flex flex-wrap items-center gap-2">
            <fieldset
              aria-label="Page layout"
              className="m-0 inline-flex rounded-lg border border-edge bg-paper p-0.5"
            >
              {(
                [
                  ["single", "Single"],
                  ["rtl-spread", "Spread"],
                  ["vertical-strip", "Strip"],
                ] as Array<[ReaderViewMode, string]>
              ).map(([mode, label]) => (
                <button
                  key={mode}
                  type="button"
                  data-testid={`view-mode-${mode}`}
                  aria-pressed={viewMode === mode}
                  onClick={() => setViewMode(mode)}
                  className={`rounded-md px-2.5 py-1 text-xs font-semibold ${
                    viewMode === mode ? "bg-action text-white" : "text-secondary hover:text-ink"
                  }`}
                >
                  {label}
                </button>
              ))}
            </fieldset>

            <button
              type="button"
              data-testid="compare-toggle"
              aria-pressed={compareOriginal}
              onClick={() => setCompareOriginal(!compareOriginal)}
              className={`rounded-lg border px-2.5 py-1.5 text-xs font-semibold ${
                compareOriginal
                  ? "border-copper bg-wash text-copper"
                  : "border-edge bg-surface text-ink hover:bg-raised"
              }`}
            >
              <Icon name="compare" />
              {compareOriginal ? "Show English" : "Compare"}
            </button>

            <button
              type="button"
              data-testid="hold-compare"
              onPointerDown={() => setHoldCompare(true)}
              onPointerUp={() => setHoldCompare(false)}
              onPointerLeave={() => setHoldCompare(false)}
              onPointerCancel={() => setHoldCompare(false)}
              onBlur={() => setHoldCompare(false)}
              onKeyDown={(ev) => {
                if (ev.key === " " || ev.key === "Enter") setHoldCompare(true);
              }}
              onKeyUp={() => setHoldCompare(false)}
              className="rounded-lg border border-edge bg-surface px-2.5 py-1.5 text-xs font-semibold text-ink hover:bg-raised"
            >
              Hold for original
            </button>

            <button
              type="button"
              data-testid="reader-options-toggle"
              aria-expanded={optionsOpen}
              onClick={() => setOptionsOpen((v) => !v)}
              className={`rounded-lg border px-2.5 py-1.5 text-xs font-semibold ${
                optionsOpen
                  ? "border-copper bg-wash text-copper"
                  : "border-edge bg-surface text-ink hover:bg-raised"
              }`}
            >
              Options {optionsOpen ? "▴" : "▾"}
            </button>
          </div>
        </div>

        {/* Collapsible Options Panel (hidden by default to reduce clutter) */}
        {optionsOpen && (
          <div
            data-testid="reader-options-panel"
            className="options-panel mt-3 flex flex-wrap items-center justify-between gap-3 border-t border-line pt-3 text-xs"
          >
            <div className="flex flex-wrap items-center gap-3">
              <label className="flex items-center gap-1.5 text-secondary">
                <span>Language</span>
                <select
                  aria-label="Source language"
                  data-testid="reader-source-lang"
                  value={settings.worker.options.sourceLang}
                  onChange={(ev) => {
                    void updateWorkerSettings({
                      options: { sourceLang: ev.target.value as SourceLanguage },
                    });
                  }}
                  className="rounded-lg border border-edge bg-paper px-2.5 py-1 text-xs text-ink"
                >
                  <option value="auto">Auto-detect</option>
                  <option value="ja">Japanese</option>
                  <option value="ko">Korean</option>
                  <option value="zh">Chinese</option>
                </select>
              </label>

              <label className="flex items-center gap-1.5 text-secondary">
                <span>Order</span>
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
                  className="rounded-lg border border-edge bg-paper px-2.5 py-1 text-xs text-ink"
                >
                  <option value="rtl">Right to Left (Manga)</option>
                  <option value="ltr">Left to Right</option>
                  <option value="vertical-strip">Vertical Strip (Webtoon)</option>
                </select>
              </label>

              <label className="flex items-center gap-1.5 text-secondary">
                <span>Bubble Fill</span>
                <select
                  aria-label="Bubble fill style"
                  data-testid="reader-cleaning"
                  value={settings.worker.options.cleaning}
                  onChange={(ev) => {
                    void updateWorkerSettings({
                      options: { cleaning: ev.target.value as Cleaning },
                    });
                  }}
                  className="rounded-lg border border-edge bg-paper px-2.5 py-1 text-xs text-ink"
                >
                  <option value="solid">Clean fill (default)</option>
                  <option value="none">Floating captions</option>
                  <option value="inpaint">Smart patch (beta)</option>
                </select>
              </label>

              <label className="flex items-center gap-1.5 text-secondary">
                <span>Sound Effects</span>
                <select
                  data-testid="sfx-preference"
                  value={settings.sfxPreference}
                  onChange={(ev) => void updateSfxPreference(ev.target.value as SfxPreference)}
                  className="rounded-lg border border-edge bg-paper px-2.5 py-1 text-xs text-ink"
                >
                  <option value="preserve">Keep original art</option>
                  <option value="caption">Show caption</option>
                  <option value="clean-and-replace">Replace text</option>
                </select>
              </label>

              {viewMode === "vertical-strip" && (
                <label className="flex cursor-pointer items-center gap-1.5 text-secondary">
                  <input
                    type="checkbox"
                    data-testid="reader-seam-toggle"
                    checked={settings.allowSeamNeighbors}
                    onChange={(ev) => void updateAllowSeamNeighbors(ev.target.checked)}
                  />
                  <span>Join split strip bubbles</span>
                </label>
              )}
            </div>

            <div className="flex items-center gap-3">
              {pages.length > 0 && (
                <button
                  type="button"
                  data-testid="reader-rescan-btn"
                  disabled={isTranslating}
                  onClick={() => void rescanPage(activePageIndex)}
                  className="rounded-lg border border-edge bg-surface px-2.5 py-1 text-xs font-semibold text-ink hover:bg-raised disabled:opacity-40"
                >
                  Re-scan Page
                </button>
              )}
              <span data-testid="reader-cache-badge" className="text-[11px] text-muted">
                {lastCacheBadge}
              </span>
            </div>
          </div>
        )}

        {/* Compact Status / Setup Strip */}
        {(setupIncomplete || progress || totalRegions > 0) && (
          <div className="status-line mt-2.5 flex flex-wrap items-center justify-between gap-2 border-t border-line pt-2 text-xs">
            {setupIncomplete ? (
              <div className="flex flex-wrap items-center gap-2 text-secondary">
                <span className="hidden md:inline">
                  To translate, connect a scanner and translator.
                </span>
                <Link
                  href="/settings"
                  prefetch={true}
                  className="font-semibold text-copper underline underline-offset-2"
                >
                  Set up translation →
                </Link>
              </div>
            ) : (
              <div className="flex items-center gap-2 text-secondary">
                <span
                  data-testid="reader-progress-stage"
                  data-stage={progress?.stage ?? "idle"}
                  className={`rounded px-2 py-0.5 text-[11px] font-semibold ${
                    progress?.stage === "failed"
                      ? "bg-alert text-danger"
                      : progress?.stage === "completed"
                        ? "bg-wash text-copper"
                        : "bg-surface text-ink"
                  }`}
                >
                  {formatStageLabel(progress?.stage)}
                </span>
                {totalRegions > 0 && (
                  <span data-testid="reader-progress-counts" className="text-muted">
                    {totalTranslated} / {totalRegions} bubbles translated
                  </span>
                )}
              </div>
            )}

            {!optionsOpen && (
              <span data-testid="reader-cache-badge" className="sr-only">
                {lastCacheBadge}
              </span>
            )}
          </div>
        )}
      </section>

      {/* Plain-English Error Banner */}
      {lastError && (
        <div
          role="alert"
          data-testid="reader-error-banner"
          className="rounded-xl border border-danger/35 bg-alert p-3 text-xs text-danger"
        >
          <div className="flex items-start justify-between gap-3">
            <div>
              <p className="font-bold">{lastError.message}</p>
              {lastError.suggestion && <p className="mt-1">{lastError.suggestion}</p>}
              {lastError.diagnosis && (
                <div className="mt-2 rounded bg-paper p-2 text-copper">
                  <div className="font-semibold">{lastError.diagnosis.summary}</div>
                  <ul className="mt-1 list-disc pl-4">
                    {lastError.diagnosis.actions.map((act) => (
                      <li key={act}>{act}</li>
                    ))}
                  </ul>
                </div>
              )}
              <div className="mt-2">
                <Link
                  href="/settings"
                  prefetch={true}
                  className="font-semibold text-copper underline hover:text-copper"
                >
                  Check connection in Settings →
                </Link>
              </div>
            </div>
            <button
              type="button"
              onClick={clearError}
              className="rounded border border-danger/35 px-2 py-1 text-[11px]"
            >
              Dismiss
            </button>
          </div>
        </div>
      )}

      {/* Main Reader Area */}
      {pages.length === 0 ? (
        <div className="flex flex-col items-center justify-center rounded-2xl border border-dashed border-line bg-sheet p-12 text-center">
          <p className="text-sm font-semibold text-ink">No manga pages open yet.</p>
          <p className="mt-1 text-xs text-muted">
            Click <strong>Open file</strong> above, or drop images on the{" "}
            <Link href="/" prefetch={true} className="text-copper underline">
              Home page
            </Link>
            .
          </p>
        </div>
      ) : (
        <div className="work-area" data-expanded={inspectorOpen}>
          <div
            className="reading"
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
            {/* Pagination Bar (only when multiple pages or not vertical strip) */}
            {viewMode !== "vertical-strip" && (
              <div className="pager flex items-center justify-between text-sm">
                <button
                  type="button"
                  data-testid="reader-prev-page"
                  disabled={activePageIndex <= 0}
                  onClick={() => stepPage(-1)}
                  className="rounded border border-edge bg-surface px-3 py-1 font-semibold disabled:opacity-40"
                >
                  ← Prev
                </button>
                <span
                  data-testid="reader-page-indicator"
                  className="font-medium tabular-nums text-secondary"
                >
                  Page {activePageIndex + 1}
                  {spreadSecondPage ? `–${activePageIndex + 2}` : ""} / {pages.length}
                </span>
                <button
                  type="button"
                  data-testid="reader-next-page"
                  disabled={activePageIndex >= pages.length - (viewMode === "rtl-spread" ? 2 : 1)}
                  onClick={() => stepPage(1)}
                  className="rounded border border-edge bg-surface px-3 py-1 font-semibold disabled:opacity-40"
                >
                  Next →
                </button>
              </div>
            )}

            <div
              className="artwork"
              key={viewMode === "vertical-strip" ? viewMode : currentPage?.entry.sourceId}
            >
              {viewMode === "vertical-strip" ? (
                <div
                  data-testid="reader-vertical-strip"
                  className="mx-auto flex w-full max-w-[820px] flex-col gap-0 overflow-hidden rounded-xl border border-line bg-black"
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
                        cropMode={false}
                        cropBounds={null}
                        expiredPatchPolicy={expiredPatchPolicy}
                        stripMode={true}
                        onSelectRegion={(rid) => {
                          focusPage(idx);
                          setSelectedRegionId(rid);
                        }}
                      />
                    </div>
                  ))}
                </div>
              ) : viewMode === "rtl-spread" && currentPage ? (
                <div
                  data-testid="reader-rtl-spread"
                  className="grid grid-cols-1 items-start gap-2 md:grid-cols-2"
                >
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
                    cropMode={false}
                    cropBounds={null}
                    expiredPatchPolicy={expiredPatchPolicy}
                    onSelectRegion={setSelectedRegionId}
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
                    cropMode={false}
                    cropBounds={null}
                    expiredPatchPolicy={expiredPatchPolicy}
                    onSelectRegion={setSelectedRegionId}
                  />
                )
              )}
            </div>
          </div>
          <button
            type="button"
            className="inspector-toggle"
            aria-controls="inspector"
            aria-expanded={inspectorOpen}
            onClick={() => setInspectorOpen(!inspectorOpen)}
          >
            {inspectorOpen ? "Hide" : "Show"} text bubbles {inspectorOpen ? "▾" : "▴"}
          </button>
          <aside
            id="inspector"
            className="tools flex flex-col gap-3 rounded-xl border border-line bg-sheet p-4 text-xs"
          >
            <div className="flex items-center justify-between">
              <h2 className="font-bold text-ink">Text bubbles</h2>
              <Link
                href="/studio"
                prefetch={true}
                data-testid="reader-goto-studio"
                className="rounded bg-surface px-2 py-1 text-[11px] font-semibold text-copper hover:bg-raised"
              >
                Edit in Studio →
              </Link>
            </div>

            {selectedContext ? (
              <div data-testid="reader-region-detail" className="flex flex-col gap-2.5">
                <div>
                  <div className="text-[11px] font-semibold text-muted">Original</div>
                  <div className="mt-1 rounded-lg border border-line bg-paper p-2.5 text-ink">
                    {selectedContext.region.sourceText || "(empty)"}
                  </div>
                </div>

                <div>
                  <div className="text-[11px] font-semibold text-muted">English</div>
                  <div className="mt-1 rounded-lg border border-line bg-paper p-2.5 text-ink">
                    {selectedContext.region.translatedText ||
                      (selectedContext.region.status === "failed"
                        ? "Could not translate — original text kept"
                        : "Not translated yet")}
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
                  className="rounded-lg border border-copper/35 bg-wash px-3 py-1.5 font-semibold text-copper hover:bg-raised disabled:opacity-40"
                >
                  Retry Translation
                </button>

                <details className="text-[11px] text-muted">
                  <summary className="cursor-pointer select-none hover:text-ink">Details</summary>
                  <div className="mt-1.5 space-y-0.5 rounded border border-line bg-paper p-2">
                    <div>Type: {selectedContext.region.kind}</div>
                    <div>
                      OCR confidence:{" "}
                      {selectedContext.region.confidence !== null &&
                      selectedContext.region.confidence !== undefined
                        ? `${Math.round(selectedContext.region.confidence * 100)}%`
                        : "N/A"}
                    </div>
                    {selectedContext.region.model && (
                      <div>Model: {selectedContext.region.model}</div>
                    )}
                  </div>
                </details>
              </div>
            ) : (
              <p className="text-muted">
                Click <strong>Translate page</strong> to automatically find and translate every
                speech bubble. Click any bubble on the page to inspect or retry it.
              </p>
            )}

            {(currentPage?.regions ?? []).length > 0 && (
              <>
                <hr className="border-line" />
                <div className="flex max-h-80 flex-col gap-1.5 overflow-y-auto">
                  {(currentPage?.regions ?? []).map((reg) => {
                    const dotColor =
                      reg.status === "translated"
                        ? "bg-copper"
                        : reg.status === "failed"
                          ? "bg-danger"
                          : "bg-muted";
                    return (
                      <button
                        key={reg.id}
                        type="button"
                        onClick={() => setSelectedRegionId(reg.id)}
                        className={`rounded-lg border px-2.5 py-2 text-left transition ${
                          selectedRegionId === reg.id
                            ? "border-copper bg-wash"
                            : "border-line bg-paper hover:border-edge"
                        }`}
                      >
                        <div className="flex items-center gap-1.5 font-semibold text-ink">
                          <span className={`inline-block h-2 w-2 rounded-full ${dotColor}`} />
                          <span>Bubble #{reg.orderIndex + 1}</span>
                        </div>
                        <div className="mt-0.5 truncate text-[11px] text-muted">
                          {reg.translatedText || reg.sourceText}
                        </div>
                      </button>
                    );
                  })}
                </div>
              </>
            )}
          </aside>
        </div>
      )}
    </div>
  );
}
