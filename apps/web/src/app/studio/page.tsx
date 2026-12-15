"use client";

import type { Box, BubbleKind, EditTypography } from "@manglify/shared/contracts";
import type { PageRenderPlan, SfxPreference } from "@manglify/shared/layout";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { PageStage } from "@/components/PageStage";
import {
  type ExportChapterProgress,
  type ExportImageFormat,
  exportChapterToCbz,
  exportPageToBlob,
  isRegionPatchExpired,
} from "@/lib/export";
import { useWebWorkspace } from "@/lib/workspace-context";

const FONT_CHOICES = [
  { label: "Comic Neue (Bundled)", value: '"Comic Neue", "Trebuchet MS", sans-serif' },
  { label: "Trebuchet / Sans", value: '"Trebuchet MS", system-ui, sans-serif' },
  { label: "Editorial Serif", value: "Georgia, serif" },
  { label: "Monospace", value: "ui-monospace, monospace" },
];

function triggerBlobDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export default function StudioPage() {
  const {
    fontLoaded,
    settings,
    archiveName,
    pages,
    activePageIndex,
    pageUrls,
    compareOriginal,
    selectedRegionId,
    expiredPatchPolicy,
    canUndo,
    canRedo,
    isTranslating,
    lastError,
    focusPage,
    setSelectedRegionId,
    setCompareOriginal,
    setExpiredPatchPolicy,
    updateSfxPreference,
    editRegionSourceText,
    editRegionEnglishText,
    editRegionGeometryAndStyle,
    addStudioRegion,
    removeStudioRegion,
    moveRegionOrder,
    expireRegionPatchForReview,
    regenerateExpiredPatches,
    undo,
    redo,
    clearError,
  } = useWebWorkspace();

  const currentPage = pages[activePageIndex];
  const selectedRegion = currentPage?.regions.find((r) => r.id === selectedRegionId) ?? null;

  const [sourceDraft, setSourceDraft] = useState("");
  const [englishDraft, setEnglishDraft] = useState("");
  const [fontFamilyDraft, setFontFamilyDraft] = useState(FONT_CHOICES[0]?.value ?? "");
  const [fontSizeDraft, setFontSizeDraft] = useState("");
  const [colorHexDraft, setColorHexDraft] = useState("#111111");
  const [fillHexDraft, setFillHexDraft] = useState("#FFFFFF");
  const [alignDraft, setAlignDraft] = useState<"left" | "center" | "right">("center");
  const [boundsDraft, setBoundsDraft] = useState<Box>({ x: 0.1, y: 0.1, width: 0.3, height: 0.2 });

  const [newRegionKind, setNewRegionKind] = useState<BubbleKind>("speech");
  const [newRegionSource, setNewRegionSource] = useState("新しいセリフ");
  const [newRegionEnglish, setNewRegionEnglish] = useState("New added bubble");
  const [newRegionBox, setNewRegionBox] = useState<Box>({
    x: 0.15,
    y: 0.72,
    width: 0.32,
    height: 0.18,
  });

  const [exportFormat, setExportFormat] = useState<ExportImageFormat>("png");
  const [exportBusy, setExportBusy] = useState(false);
  const [exportProgress, setExportProgress] = useState<ExportChapterProgress | null>(null);
  const [exportStatus, setExportStatus] = useState("");
  const [lastExportPlan, setLastExportPlan] = useState<PageRenderPlan | null>(null);
  const [lastDownloadUrl, setLastDownloadUrl] = useState<string | null>(null);
  const [lastDownloadName, setLastDownloadName] = useState<string>("");

  const exportCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const exportAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    if (!selectedRegion) return;
    setSourceDraft(selectedRegion.sourceText);
    setEnglishDraft(selectedRegion.translatedText ?? "");
    setFontFamilyDraft(
      selectedRegion.typography?.fontFamily ?? FONT_CHOICES[0]?.value ?? '"Comic Neue", sans-serif',
    );
    setFontSizeDraft(
      selectedRegion.typography?.fontSizePx !== undefined
        ? String(selectedRegion.typography.fontSizePx)
        : "",
    );
    setColorHexDraft(selectedRegion.typography?.colorHex ?? "#111111");
    setFillHexDraft(selectedRegion.typography?.fillHex ?? selectedRegion.fillHex ?? "#FFFFFF");
    setAlignDraft(selectedRegion.typography?.align ?? "center");
    setBoundsDraft(selectedRegion.innerBox ?? selectedRegion.textBox);
  }, [selectedRegion]);

  useEffect(() => {
    return () => {
      if (lastDownloadUrl) {
        URL.revokeObjectURL(lastDownloadUrl);
      }
      exportAbortRef.current?.abort();
    };
  }, [lastDownloadUrl]);

  const expiredCount = currentPage
    ? currentPage.regions.filter((r) => isRegionPatchExpired(r)).length
    : 0;

  const handleExportSinglePage = async (format: ExportImageFormat) => {
    if (!currentPage) return;
    exportAbortRef.current?.abort();
    const controller = new AbortController();
    exportAbortRef.current = controller;
    setExportBusy(true);
    setExportStatus(`Rendering ${currentPage.entry.fileName} as ${format.toUpperCase()}...`);

    try {
      let regionsForExport = currentPage.regions;
      if (expiredCount > 0 && expiredPatchPolicy === "regenerate-before-export") {
        const regen = await regenerateExpiredPatches(activePageIndex);
        if (!regen.ok || !regen.regions) {
          setExportStatus("Patch regeneration requires worker authorization; export aborted.");
          return;
        }
        regionsForExport = regen.regions;
      }

      const result = await exportPageToBlob({
        entry: currentPage.entry,
        regions: regionsForExport,
        format,
        showSfx: settings.showSfx,
        sfxPreference: settings.sfxPreference,
        expiredPatchPolicy,
        signal: controller.signal,
      });

      setLastExportPlan(result.plan);

      // Draw exported image onto preview canvas for visual verification
      const previewCanvas = exportCanvasRef.current;
      if (previewCanvas) {
        const imgUrl = URL.createObjectURL(result.blob);
        try {
          const img = await new Promise<HTMLImageElement>((resolve, reject) => {
            const el = new Image();
            el.onload = () => resolve(el);
            el.onerror = () => reject(new Error("Preview decode failed."));
            el.src = imgUrl;
          });
          previewCanvas.width = currentPage.entry.width;
          previewCanvas.height = currentPage.entry.height;
          const ctx = previewCanvas.getContext("2d");
          ctx?.drawImage(img, 0, 0);
        } finally {
          URL.revokeObjectURL(imgUrl);
        }
      }

      if (lastDownloadUrl) {
        URL.revokeObjectURL(lastDownloadUrl);
      }
      const nextUrl = URL.createObjectURL(result.blob);
      const outName = `${currentPage.entry.fileName.replace(/\.[^.]+$/, "")}-translated.${format}`;
      setLastDownloadUrl(nextUrl);
      setLastDownloadName(outName);
      triggerBlobDownload(result.blob, outName);
      setExportStatus(`Exported ${outName} (${Math.round(result.blob.size / 1024)} KiB).`);
    } catch (err) {
      if (controller.signal.aborted || (err instanceof DOMException && err.name === "AbortError")) {
        setExportStatus("Export cancelled; temporary buffers released.");
      } else {
        setExportStatus(err instanceof Error ? err.message : "Export failed.");
      }
    } finally {
      if (exportAbortRef.current === controller) {
        exportAbortRef.current = null;
        setExportBusy(false);
      }
    }
  };

  const handleExportChapterCbz = async () => {
    if (pages.length === 0) return;
    exportAbortRef.current?.abort();
    const controller = new AbortController();
    exportAbortRef.current = controller;
    setExportBusy(true);
    setExportProgress({ completedPages: 0, totalPages: pages.length, currentFileName: "" });
    setExportStatus("Streaming chapter pages into CBZ archive...");

    try {
      const exportPages = [];
      for (let idx = 0; idx < pages.length; idx += 1) {
        const p = pages[idx];
        if (!p) continue;
        let regions = p.regions;
        if (
          expiredPatchPolicy === "regenerate-before-export" &&
          p.regions.some((r) => isRegionPatchExpired(r))
        ) {
          const regen = await regenerateExpiredPatches(idx);
          if (!regen.ok || !regen.regions) {
            setExportStatus(`Patch regeneration failed for page ${idx + 1}; CBZ export aborted.`);
            return;
          }
          regions = regen.regions;
        }
        exportPages.push({ entry: p.entry, regions });
      }

      const res = await exportChapterToCbz({
        pages: exportPages,
        format: exportFormat,
        showSfx: settings.showSfx,
        sfxPreference: settings.sfxPreference,
        expiredPatchPolicy,
        signal: controller.signal,
        onProgress: (p) => setExportProgress(p),
      });

      if (lastDownloadUrl) {
        URL.revokeObjectURL(lastDownloadUrl);
      }
      const nextUrl = URL.createObjectURL(res.blob);
      const outName = `${(archiveName || "chapter").replace(/\.[^.]+$/, "")}-translated.cbz`;
      setLastDownloadUrl(nextUrl);
      setLastDownloadName(outName);
      triggerBlobDownload(res.blob, outName);
      setExportStatus(
        `Exported ${outName} (${res.exportedCount}/${res.totalPages} pages, ${Math.round(res.byteLength / 1024)} KiB${
          res.failedPages.length > 0 ? `, ${res.failedPages.length} failed` : ""
        }).`,
      );
    } catch (err) {
      if (controller.signal.aborted || (err instanceof DOMException && err.name === "AbortError")) {
        setExportStatus("CBZ export cancelled cleanly; buffered chunks released.");
      } else {
        setExportStatus(err instanceof Error ? err.message : "CBZ export failed.");
      }
    } finally {
      if (exportAbortRef.current === controller) {
        exportAbortRef.current = null;
        setExportBusy(false);
      }
    }
  };

  if (pages.length === 0 || !currentPage) {
    return (
      <div className="mx-auto max-w-5xl px-4 py-12 text-center">
        <div className="rounded-2xl border border-dashed border-slate-800 bg-slate-900/50 p-10">
          <h1 className="text-lg font-bold text-white">Studio Editor</h1>
          <p className="mt-2 text-xs text-slate-400">
            Load local pages or a CBZ chapter first on the{" "}
            <Link href="/" prefetch={true} className="text-sky-400 underline">
              Open
            </Link>{" "}
            or{" "}
            <Link href="/reader" prefetch={true} className="text-sky-400 underline">
              Reader
            </Link>{" "}
            page.
          </p>
        </div>
      </div>
    );
  }

  return (
    <div className="mx-auto flex max-w-7xl flex-col gap-4 px-4 py-4">
      {/* Studio Top Bar */}
      <section className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-800 bg-slate-900 p-3 text-xs">
        <div className="flex flex-wrap items-center gap-2">
          <h1 className="text-sm font-bold text-white">Typesetting Studio</h1>
          <select
            aria-label="Select page"
            data-testid="studio-page-select"
            value={activePageIndex}
            onChange={(ev) => focusPage(Number(ev.target.value))}
            className="rounded border border-slate-700 bg-slate-950 px-2 py-1 text-xs"
          >
            {pages.map((p, idx) => (
              <option key={p.entry.sourceId} value={idx}>
                Page {idx + 1}: {p.entry.fileName}
              </option>
            ))}
          </select>

          <button
            type="button"
            data-testid="studio-undo"
            disabled={!canUndo}
            onClick={() => void undo()}
            className="rounded border border-slate-700 bg-slate-800 px-2.5 py-1 font-semibold disabled:opacity-40"
          >
            Undo
          </button>
          <button
            type="button"
            data-testid="studio-redo"
            disabled={!canRedo}
            onClick={() => void redo()}
            className="rounded border border-slate-700 bg-slate-800 px-2.5 py-1 font-semibold disabled:opacity-40"
          >
            Redo
          </button>
          <button
            type="button"
            data-testid="studio-compare"
            aria-pressed={compareOriginal}
            onClick={() => setCompareOriginal(!compareOriginal)}
            className={`rounded border px-2.5 py-1 font-semibold ${
              compareOriginal
                ? "border-amber-500 bg-amber-950/60 text-amber-200"
                : "border-slate-700 bg-slate-800"
            }`}
          >
            {compareOriginal ? "View: Original" : "View: English"}
          </button>
        </div>

        {/* Export Controls */}
        <div className="flex flex-wrap items-center gap-2">
          <select
            aria-label="SFX rendering mode"
            data-testid="studio-sfx-preference"
            value={settings.sfxPreference}
            onChange={(ev) => void updateSfxPreference(ev.target.value as SfxPreference)}
            className="rounded border border-slate-700 bg-slate-950 px-2 py-1 text-xs"
          >
            <option value="preserve">SFX: Preserve</option>
            <option value="caption">SFX: Caption</option>
            <option value="clean-and-replace">SFX: Clean &amp; Replace</option>
          </select>
          <select
            aria-label="Export image format"
            data-testid="studio-export-format"
            value={exportFormat}
            onChange={(ev) => setExportFormat(ev.target.value as ExportImageFormat)}
            className="rounded border border-slate-700 bg-slate-950 px-2 py-1 text-xs"
          >
            <option value="png">PNG</option>
            <option value="webp">WebP</option>
          </select>
          <button
            type="button"
            data-testid="studio-export-page"
            disabled={exportBusy}
            onClick={() => void handleExportSinglePage(exportFormat)}
            className="rounded bg-emerald-600 px-3 py-1.5 font-semibold text-white hover:bg-emerald-500 disabled:opacity-40"
          >
            Export Page ({exportFormat.toUpperCase()})
          </button>
          <button
            type="button"
            data-testid="studio-export-cbz"
            disabled={exportBusy}
            onClick={() => void handleExportChapterCbz()}
            className="rounded border border-emerald-700 bg-emerald-950 px-3 py-1.5 font-semibold text-emerald-200 hover:bg-emerald-900 disabled:opacity-40"
          >
            Export CBZ ({pages.length}p)
          </button>
          <button
            type="button"
            data-testid="studio-export-cancel"
            disabled={!exportBusy}
            onClick={() => exportAbortRef.current?.abort()}
            className="rounded border border-rose-700 bg-rose-950 px-2.5 py-1.5 font-semibold text-rose-200 disabled:opacity-40"
          >
            Cancel Export
          </button>
        </div>
      </section>

      {/* Expired Patch Banner + Error */}
      {(expiredCount > 0 || lastError || exportStatus) && (
        <section className="flex flex-col gap-2 rounded-xl border border-slate-800 bg-slate-900/80 p-3 text-xs">
          {expiredCount > 0 && (
            <div
              data-testid="studio-expired-patch-banner"
              className="flex flex-wrap items-center justify-between gap-2 rounded border border-amber-700 bg-amber-950/40 p-2 text-amber-200"
            >
              <div>
                <strong>{expiredCount} region(s)</strong> have expired temporary cleaning patches.
                Preview uses caption fallback unless regenerated with worker consent.
              </div>
              <div className="flex items-center gap-2">
                <select
                  aria-label="Expired patch policy"
                  data-testid="studio-expired-patch-policy"
                  value={expiredPatchPolicy}
                  onChange={(ev) =>
                    setExpiredPatchPolicy(
                      ev.target.value as "caption-fallback" | "regenerate-before-export",
                    )
                  }
                  className="rounded border border-amber-700 bg-slate-950 px-2 py-1 text-xs"
                >
                  <option value="caption-fallback">Preview/Export Caption Fallback</option>
                  <option value="regenerate-before-export">Regenerate After Consent</option>
                </select>
                <button
                  type="button"
                  data-testid="studio-regenerate-patches"
                  onClick={() => void regenerateExpiredPatches(activePageIndex)}
                  className="rounded bg-amber-600 px-2.5 py-1 font-semibold text-slate-950"
                >
                  Regenerate Patches
                </button>
              </div>
            </div>
          )}

          {lastError && (
            <div className="flex items-center justify-between rounded border border-rose-700 bg-rose-950/50 p-2 text-rose-100">
              <span>{lastError.message}</span>
              <button type="button" onClick={clearError} className="underline">
                Dismiss
              </button>
            </div>
          )}

          {exportStatus && (
            <div
              data-testid="studio-export-status"
              className="flex flex-wrap items-center justify-between gap-2 text-slate-200"
            >
              <span>
                {exportStatus}
                {exportProgress
                  ? ` (${exportProgress.completedPages}/${exportProgress.totalPages})`
                  : ""}
              </span>
              {lastDownloadUrl && (
                <a
                  data-testid="studio-download-link"
                  href={lastDownloadUrl}
                  download={lastDownloadName}
                  className="font-semibold text-emerald-300 underline"
                >
                  Download {lastDownloadName}
                </a>
              )}
            </div>
          )}
        </section>
      )}

      {/* Main Studio Workspace */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-[1fr_360px]">
        <div className="flex flex-col gap-4">
          <PageStage
            page={currentPage}
            pageIndex={activePageIndex}
            objectUrl={pageUrls.get(activePageIndex)}
            fontLoaded={fontLoaded}
            showSfx={settings.showSfx}
            sfxPreference={settings.sfxPreference}
            compareOriginal={compareOriginal}
            selectedRegionId={selectedRegionId}
            cropMode={false}
            cropBounds={null}
            expiredPatchPolicy={expiredPatchPolicy}
            onSelectRegion={setSelectedRegionId}
          />

          {/* Native Export Canvas Preview & Coordinate Telemetry */}
          <div
            className={
              lastExportPlan ? "rounded-xl border border-slate-800 bg-slate-900 p-3" : "hidden"
            }
          >
            <div className="mb-2 flex items-center justify-between text-xs text-slate-300">
              <span className="font-semibold">
                Native Export Preview ({currentPage.entry.width}x{currentPage.entry.height})
              </span>
              {lastExportPlan && (
                <span data-testid="studio-export-plan-json" className="sr-only">
                  {JSON.stringify(
                    lastExportPlan.items.map((it) => ({
                      id: it.id,
                      mode: it.mode,
                      boxPx: it.boxPx,
                      clipRectPx: it.clipRectPx,
                    })),
                  )}
                </span>
              )}
            </div>
            <canvas
              ref={exportCanvasRef}
              data-testid="studio-export-canvas"
              className="max-h-64 w-auto rounded border border-slate-700"
            />
          </div>
        </div>

        {/* Right Editor Inspector */}
        <aside className="flex flex-col gap-4 rounded-xl border border-slate-800 bg-slate-900 p-4 text-xs">
          <div>
            <div className="flex items-center justify-between">
              <h2 className="font-bold text-white">Regions ({currentPage.regions.length})</h2>
              {selectedRegion && (
                <div className="flex gap-1">
                  <button
                    type="button"
                    data-testid="studio-order-earlier"
                    onClick={() => void moveRegionOrder(activePageIndex, selectedRegion.id, -1)}
                    className="rounded border border-slate-700 px-2 py-0.5 hover:bg-slate-800"
                    title="Move earlier in reading order"
                  >
                    ▲
                  </button>
                  <button
                    type="button"
                    data-testid="studio-order-later"
                    onClick={() => void moveRegionOrder(activePageIndex, selectedRegion.id, 1)}
                    className="rounded border border-slate-700 px-2 py-0.5 hover:bg-slate-800"
                    title="Move later in reading order"
                  >
                    ▼
                  </button>
                </div>
              )}
            </div>
            <div className="mt-2 flex max-h-36 flex-col gap-1 overflow-y-auto">
              {currentPage.regions.map((reg) => (
                <button
                  key={reg.id}
                  type="button"
                  data-testid={`studio-region-item-${reg.id}`}
                  onClick={() => setSelectedRegionId(reg.id)}
                  className={`rounded border px-2 py-1 text-left ${
                    selectedRegionId === reg.id
                      ? "border-sky-500 bg-sky-950/50"
                      : "border-slate-800 bg-slate-950 hover:border-slate-700"
                  }`}
                >
                  <div className="flex items-center justify-between font-semibold text-slate-200">
                    <span>
                      #{reg.orderIndex + 1} {reg.kind}
                      {reg.seamClip ? " (seam clip)" : ""}
                    </span>
                    <span className="text-[10px] text-slate-400">{reg.status}</span>
                  </div>
                  <div className="truncate text-[11px] text-slate-400">
                    {reg.translatedText || reg.sourceText}
                  </div>
                </button>
              ))}
            </div>
          </div>

          {selectedRegion && (
            <div className="flex flex-col gap-3 border-t border-slate-800 pt-3">
              {/* Source OCR Text */}
              <div className="flex flex-col gap-1">
                <label htmlFor="studio-source-input" className="font-semibold text-slate-300">
                  OCR Source Text
                </label>
                <textarea
                  id="studio-source-input"
                  data-testid="studio-source-input"
                  rows={2}
                  value={sourceDraft}
                  onChange={(ev) => setSourceDraft(ev.target.value)}
                  className="rounded border border-slate-700 bg-slate-950 p-2 font-mono text-xs"
                />
                <button
                  type="button"
                  data-testid="studio-apply-source"
                  disabled={isTranslating}
                  onClick={() =>
                    void editRegionSourceText(activePageIndex, selectedRegion.id, sourceDraft, true)
                  }
                  className="rounded bg-sky-700 px-2.5 py-1.5 font-semibold text-white hover:bg-sky-600 disabled:opacity-40"
                >
                  Apply Source &amp; Re-translate (OCR Cache HIT)
                </button>
              </div>

              {/* English Translation */}
              <div className="flex flex-col gap-1">
                <label htmlFor="studio-english-input" className="font-semibold text-slate-300">
                  English Translation
                </label>
                <textarea
                  id="studio-english-input"
                  data-testid="studio-english-input"
                  rows={2}
                  value={englishDraft}
                  onChange={(ev) => setEnglishDraft(ev.target.value)}
                  className="rounded border border-slate-700 bg-slate-950 p-2 text-xs"
                />
                <button
                  type="button"
                  data-testid="studio-apply-english"
                  onClick={() =>
                    void editRegionEnglishText(activePageIndex, selectedRegion.id, englishDraft)
                  }
                  className="rounded bg-emerald-700 px-2.5 py-1.5 font-semibold text-white hover:bg-emerald-600"
                >
                  Save English Override
                </button>
              </div>

              {/* Typography & Normalized Bounds */}
              <div className="flex flex-col gap-2 border-t border-slate-800 pt-3">
                <div className="font-semibold text-slate-300">Typography &amp; Normalized Box</div>
                <select
                  aria-label="Font family"
                  data-testid="studio-font-family"
                  value={fontFamilyDraft}
                  onChange={(ev) => setFontFamilyDraft(ev.target.value)}
                  className="rounded border border-slate-700 bg-slate-950 px-2 py-1"
                >
                  {FONT_CHOICES.map((f) => (
                    <option key={f.value} value={f.value}>
                      {f.label}
                    </option>
                  ))}
                </select>

                <div className="grid grid-cols-2 gap-2">
                  <label className="flex flex-col gap-1">
                    <span className="text-[11px] text-slate-400">Size (px, blank=auto)</span>
                    <input
                      data-testid="studio-font-size"
                      type="number"
                      min={8}
                      max={72}
                      placeholder="auto"
                      value={fontSizeDraft}
                      onChange={(ev) => setFontSizeDraft(ev.target.value)}
                      className="rounded border border-slate-700 bg-slate-950 px-2 py-1"
                    />
                  </label>
                  <label className="flex flex-col gap-1">
                    <span className="text-[11px] text-slate-400">Align</span>
                    <select
                      data-testid="studio-align"
                      value={alignDraft}
                      onChange={(ev) =>
                        setAlignDraft(ev.target.value as "left" | "center" | "right")
                      }
                      className="rounded border border-slate-700 bg-slate-950 px-2 py-1"
                    >
                      <option value="center">Center</option>
                      <option value="left">Left</option>
                      <option value="right">Right</option>
                    </select>
                  </label>
                  <label className="flex flex-col gap-1">
                    <span className="text-[11px] text-slate-400">Text Color</span>
                    <input
                      data-testid="studio-color-hex"
                      type="text"
                      value={colorHexDraft}
                      onChange={(ev) => setColorHexDraft(ev.target.value)}
                      className="rounded border border-slate-700 bg-slate-950 px-2 py-1 font-mono"
                    />
                  </label>
                  <label className="flex flex-col gap-1">
                    <span className="text-[11px] text-slate-400">Bubble Fill</span>
                    <input
                      data-testid="studio-fill-hex"
                      type="text"
                      value={fillHexDraft}
                      onChange={(ev) => setFillHexDraft(ev.target.value)}
                      className="rounded border border-slate-700 bg-slate-950 px-2 py-1 font-mono"
                    />
                  </label>
                </div>

                <div className="grid grid-cols-4 gap-1.5">
                  {(["x", "y", "width", "height"] as const).map((field) => (
                    <label key={field} className="flex flex-col gap-0.5">
                      <span className="text-[10px] text-slate-400">{field}</span>
                      <input
                        data-testid={`studio-bound-${field}`}
                        type="number"
                        step="0.01"
                        min={field === "x" || field === "y" ? 0 : 0.02}
                        max={1}
                        value={Number(boundsDraft[field].toFixed(3))}
                        onChange={(ev) => {
                          const v = Number(ev.target.value);
                          if (!Number.isFinite(v)) return;
                          const clamped = Math.max(0, Math.min(1, v));
                          const next = { ...boundsDraft, [field]: clamped };
                          next.width = Math.max(0.02, Math.min(next.width, 1 - next.x));
                          next.height = Math.max(0.02, Math.min(next.height, 1 - next.y));
                          setBoundsDraft(next);
                        }}
                        className="rounded border border-slate-700 bg-slate-950 px-1.5 py-1 font-mono text-[11px]"
                      />
                    </label>
                  ))}
                </div>

                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    data-testid="studio-apply-style-bounds"
                    onClick={() => {
                      const parsedSize = Number(fontSizeDraft);
                      const validColor = /^#[0-9A-Fa-f]{6}$/.test(colorHexDraft)
                        ? colorHexDraft
                        : "#111111";
                      const validFill = /^#[0-9A-Fa-f]{6}$/.test(fillHexDraft)
                        ? fillHexDraft
                        : "#FFFFFF";
                      const typography: EditTypography = {
                        fontFamily: fontFamilyDraft,
                        align: alignDraft,
                        colorHex: validColor,
                        fillHex: validFill,
                        ...(Number.isFinite(parsedSize) && parsedSize >= 8
                          ? { fontSizePx: parsedSize }
                          : {}),
                      };
                      void editRegionGeometryAndStyle(activePageIndex, selectedRegion.id, {
                        textBox: boundsDraft,
                        innerBox: boundsDraft,
                        typography,
                      });
                    }}
                    className="flex-1 rounded border border-slate-700 bg-slate-800 px-2.5 py-1.5 font-semibold hover:bg-slate-700"
                  >
                    Apply Style &amp; Bounds
                  </button>
                  <button
                    type="button"
                    data-testid="studio-remove-region"
                    onClick={() => void removeStudioRegion(activePageIndex, selectedRegion.id)}
                    className="rounded border border-rose-700 bg-rose-950 px-2.5 py-1.5 font-semibold text-rose-200 hover:bg-rose-900"
                  >
                    Remove
                  </button>
                </div>

                {selectedRegion.transientPatch && (
                  <button
                    type="button"
                    data-testid="studio-simulate-expired-patch"
                    onClick={() => expireRegionPatchForReview(activePageIndex, selectedRegion.id)}
                    className="rounded border border-amber-700/70 bg-amber-950/40 px-2 py-1 text-[11px] text-amber-200"
                  >
                    Simulate Expired Patch Fallback
                  </button>
                )}
              </div>
            </div>
          )}

          {/* Add New Region */}
          <div className="flex flex-col gap-2 border-t border-slate-800 pt-3">
            <h3 className="font-bold text-white">Add New Region</h3>
            <div className="grid grid-cols-2 gap-2">
              <select
                aria-label="New region kind"
                data-testid="studio-new-kind"
                value={newRegionKind}
                onChange={(ev) => setNewRegionKind(ev.target.value as BubbleKind)}
                className="rounded border border-slate-700 bg-slate-950 px-2 py-1"
              >
                <option value="speech">Speech</option>
                <option value="caption">Caption</option>
                <option value="sfx">SFX</option>
              </select>
              <button
                type="button"
                data-testid="studio-add-region"
                onClick={() =>
                  void addStudioRegion(activePageIndex, {
                    textBox: newRegionBox,
                    innerBox: newRegionKind === "speech" ? newRegionBox : undefined,
                    kind: newRegionKind,
                    sourceText: newRegionSource,
                    translatedText: newRegionEnglish,
                  })
                }
                className="rounded bg-sky-600 px-2.5 py-1 font-semibold text-white hover:bg-sky-500"
              >
                + Add Region
              </button>
            </div>
            <input
              data-testid="studio-new-source"
              type="text"
              placeholder="Source text"
              value={newRegionSource}
              onChange={(ev) => setNewRegionSource(ev.target.value)}
              className="rounded border border-slate-700 bg-slate-950 px-2 py-1 font-mono"
            />
            <input
              data-testid="studio-new-english"
              type="text"
              placeholder="English translation"
              value={newRegionEnglish}
              onChange={(ev) => setNewRegionEnglish(ev.target.value)}
              className="rounded border border-slate-700 bg-slate-950 px-2 py-1"
            />
            <div className="grid grid-cols-4 gap-1.5">
              {(["x", "y", "width", "height"] as const).map((field) => (
                <input
                  key={field}
                  aria-label={`New region ${field}`}
                  type="number"
                  step="0.02"
                  min={0}
                  max={1}
                  value={newRegionBox[field]}
                  onChange={(ev) => {
                    const v = Number(ev.target.value);
                    if (!Number.isFinite(v)) return;
                    setNewRegionBox((prev) => ({
                      ...prev,
                      [field]: Math.max(0.02, Math.min(1, v)),
                    }));
                  }}
                  className="rounded border border-slate-700 bg-slate-950 px-1.5 py-1 font-mono text-[11px]"
                />
              ))}
            </div>
          </div>
        </aside>
      </div>
    </div>
  );
}
