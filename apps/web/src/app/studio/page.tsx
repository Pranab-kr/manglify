"use client";

import type { Box, BubbleKind, EditTypography } from "@manglify/shared/contracts";
import type { PageRenderPlan, SfxPreference } from "@manglify/shared/layout";
import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { Icon } from "@/components/Icon";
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
  const [inspectorOpen, setInspectorOpen] = useState(false);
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
    previewSelection,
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
  const [selection, setSelection] = useState<{ regionId: string | null; box: Box | null } | null>(
    null,
  );
  const [newRegionKind, setNewRegionKind] = useState<BubbleKind>("speech");
  const [newRegionSource, setNewRegionSource] = useState("");
  const [newRegionEnglish, setNewRegionEnglish] = useState("");
  const [selectionError, setSelectionError] = useState("");
  const [scanning, setScanning] = useState(false);
  const scanRef = useRef<AbortController | null>(null);
  const artworkRef = useRef<HTMLDivElement>(null);
  const inspectorRef = useRef<HTMLElement>(null);

  function startSelection(adjust = false) {
    const region = adjust ? selectedRegion : null;
    setSelection({
      regionId: region?.id ?? null,
      box: region?.innerBox ?? region?.textBox ?? null,
    });
    setNewRegionSource("");
    setNewRegionEnglish("");
    setNewRegionKind("speech");
    setSelectionError("");
    setInspectorOpen(true);
    inspectorRef.current?.scrollTo(0, 0);
    if (region) {
      const target = artworkRef.current?.querySelector(
        `[data-region-id="${CSS.escape(region.id)}"]`,
      );
      requestAnimationFrame(() => target?.scrollIntoView({ block: "center" }));
    }
  }

  const endSelection = useCallback(() => {
    scanRef.current?.abort();
    setScanning(false);
    setSelection(null);
    setSelectionError("");
  }, []);

  useEffect(() => {
    if (!selection) return;
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") endSelection();
    };
    window.addEventListener("keydown", handleEscape);
    return () => window.removeEventListener("keydown", handleEscape);
  }, [selection, endSelection]);
  useEffect(() => () => scanRef.current?.abort(), []);

  async function scanSelection(box: Box) {
    const controller = new AbortController();
    scanRef.current = controller;
    setScanning(true);
    setSelectionError("");
    try {
      const result = await previewSelection(box, controller.signal);
      if (controller.signal.aborted) return;
      setNewRegionSource(result.source);
      setNewRegionEnglish(result.english);
    } catch (err) {
      if (!controller.signal.aborted)
        setSelectionError(err instanceof Error ? err.message : "Unable to translate this area.");
    } finally {
      if (!controller.signal.aborted) setScanning(false);
    }
  }

  function placeBox() {
    const viewport = artworkRef.current;
    const stage = viewport?.querySelector("[data-source-id]");
    if (!stage || !viewport || !selection) return;
    const r = stage.getBoundingClientRect();
    const visibleCenter = viewport.getBoundingClientRect().top + viewport.clientHeight / 2;
    const height = Math.min(0.4, 100 / r.height);
    const y = Math.max(0, Math.min(1 - height, (visibleCenter - r.top) / r.height - height / 2));
    setSelection({ ...selection, box: { x: 0.3, y, width: 0.4, height } });
    requestAnimationFrame(() =>
      viewport.querySelector<HTMLButtonElement>(".selection-move")?.focus(),
    );
  }

  async function applySelection() {
    if (!selection?.box || scanning) return;
    const { box, regionId } = selection;
    if (regionId) {
      await editRegionGeometryAndStyle(activePageIndex, regionId, { textBox: box, innerBox: box });
    } else {
      await addStudioRegion(activePageIndex, {
        textBox: box,
        innerBox: box,
        kind: newRegionKind,
        sourceText: newRegionSource.trim(),
        translatedText: newRegionEnglish.trim(),
      });
    }
    setCompareOriginal(false);
    endSelection();
    inspectorRef.current?.scrollTo(0, 0);
  }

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
        <div className="rounded-2xl border border-dashed border-line bg-sheet p-10">
          <h1 className="text-lg font-bold text-ink">Studio Editor</h1>
          <p className="mt-2 text-xs text-muted">
            Load local pages or a CBZ chapter first on the{" "}
            <Link href="/" prefetch={true} className="text-copper underline">
              Open
            </Link>{" "}
            or{" "}
            <Link href="/reader" prefetch={true} className="text-copper underline">
              Reader
            </Link>{" "}
            page.
          </p>
        </div>
      </div>
    );
  }

  return (
    <div className="workspace studio">
      {/* Studio Top Bar */}
      <section className="tools toolbar flex flex-wrap items-center justify-between gap-3 rounded-xl border border-line bg-sheet p-3 text-xs">
        <div className="flex flex-wrap items-center gap-2">
          <h1 className="text-sm font-bold text-ink">Studio</h1>
          <select
            aria-label="Select page"
            data-testid="studio-page-select"
            value={activePageIndex}
            onChange={(ev) => {
              endSelection();
              focusPage(Number(ev.target.value));
            }}
            className="rounded border border-edge bg-paper px-2 py-1 text-xs"
          >
            {pages.map((p, idx) => (
              <option key={p.entry.sourceId} value={idx}>
                Page {idx + 1}: {p.entry.fileName}
              </option>
            ))}
          </select>

          <button
            type="button"
            data-testid="studio-select-text"
            aria-pressed={!!selection}
            className="rounded-lg border border-copper/35 bg-wash px-3 py-1 font-semibold text-copper"
            onClick={() => (selection ? endSelection() : startSelection())}
          >
            <Icon name="select" />
            {selection ? "Cancel selection" : "Select text"}
          </button>
          {!selection && (
            <>
              <button
                type="button"
                data-testid="studio-undo"
                disabled={!canUndo}
                onClick={() => void undo()}
                className="rounded border border-edge bg-surface px-2.5 py-1 font-semibold disabled:opacity-40"
              >
                Undo
              </button>
              <button
                type="button"
                data-testid="studio-redo"
                disabled={!canRedo}
                onClick={() => void redo()}
                className="rounded border border-edge bg-surface px-2.5 py-1 font-semibold disabled:opacity-40"
              >
                Redo
              </button>
              <button
                type="button"
                data-testid="studio-compare"
                aria-pressed={compareOriginal}
                onClick={() => setCompareOriginal(!compareOriginal)}
                className={`rounded border px-2.5 py-1 font-semibold ${
                  compareOriginal ? "border-copper bg-wash text-copper" : "border-edge bg-surface"
                }`}
              >
                <Icon name="compare" />
                {compareOriginal ? "Show English" : "Compare"}
              </button>
            </>
          )}
        </div>

        {/* Export Controls */}
        {(!selection || exportBusy) && (
          <div className="flex flex-wrap items-center gap-2">
            <select
              aria-label="SFX rendering mode"
              data-testid="studio-sfx-preference"
              value={settings.sfxPreference}
              onChange={(ev) => void updateSfxPreference(ev.target.value as SfxPreference)}
              className="rounded border border-edge bg-paper px-2 py-1 text-xs"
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
              className="rounded border border-edge bg-paper px-2 py-1 text-xs"
            >
              <option value="png">PNG</option>
              <option value="webp">WebP</option>
            </select>
            <button
              type="button"
              data-testid="studio-export-page"
              disabled={exportBusy}
              onClick={() => void handleExportSinglePage(exportFormat)}
              className="rounded bg-action px-3 py-1.5 font-semibold text-white hover:bg-pressed disabled:opacity-40"
            >
              Export page
            </button>
            <button
              type="button"
              data-testid="studio-export-cbz"
              disabled={exportBusy}
              onClick={() => void handleExportChapterCbz()}
              className="rounded border border-copper/35 bg-wash px-3 py-1.5 font-semibold text-copper hover:bg-raised disabled:opacity-40"
            >
              Export CBZ ({pages.length}p)
            </button>
            {exportBusy && (
              <button
                type="button"
                data-testid="studio-export-cancel"
                disabled={!exportBusy}
                onClick={() => exportAbortRef.current?.abort()}
                className="rounded border border-danger/35 bg-alert px-2.5 py-1.5 font-semibold text-danger disabled:opacity-40"
              >
                Cancel Export
              </button>
            )}
          </div>
        )}
      </section>

      {/* Expired Patch Banner + Error */}
      {(expiredCount > 0 || lastError || exportStatus) && (
        <section className="flex flex-col gap-2 rounded-xl border border-line bg-sheet p-3 text-xs">
          {expiredCount > 0 && (
            <div
              data-testid="studio-expired-patch-banner"
              className="flex flex-wrap items-center justify-between gap-2 rounded border border-copper/35 bg-wash p-2 text-copper"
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
                  className="rounded border border-copper/35 bg-paper px-2 py-1 text-xs"
                >
                  <option value="caption-fallback">Preview/Export Caption Fallback</option>
                  <option value="regenerate-before-export">Regenerate After Consent</option>
                </select>
                <button
                  type="button"
                  data-testid="studio-regenerate-patches"
                  onClick={() => void regenerateExpiredPatches(activePageIndex)}
                  className="rounded bg-action px-2.5 py-1 font-semibold text-white"
                >
                  Regenerate Patches
                </button>
              </div>
            </div>
          )}

          {lastError && (
            <div className="flex items-center justify-between rounded border border-danger/35 bg-alert p-2 text-danger">
              <span>{lastError.message}</span>
              <button type="button" onClick={clearError} className="underline">
                Dismiss
              </button>
            </div>
          )}

          {exportStatus && (
            <div
              data-testid="studio-export-status"
              className="flex flex-wrap items-center justify-between gap-2 text-ink"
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
                  className="font-semibold text-copper underline"
                >
                  Download {lastDownloadName}
                </a>
              )}
            </div>
          )}
        </section>
      )}

      {/* Main Studio Workspace */}
      <div className="work-area" data-expanded={inspectorOpen}>
        <div className="artwork" ref={artworkRef} key={currentPage.entry.sourceId}>
          <PageStage
            page={currentPage}
            pageIndex={activePageIndex}
            objectUrl={pageUrls.get(activePageIndex)}
            fontLoaded={fontLoaded}
            showSfx={settings.showSfx}
            sfxPreference={settings.sfxPreference}
            compareOriginal={compareOriginal || !!selection}
            selectedRegionId={selectedRegionId}
            cropMode={!!selection}
            cropLocked={scanning}
            cropBounds={selection?.box ?? null}
            onChangeCropBounds={(box) => {
              if (selection) {
                setSelection({ ...selection, box });
                requestAnimationFrame(() =>
                  artworkRef.current
                    ?.querySelector(".selection-frame")
                    ?.scrollIntoView({ block: "nearest" }),
                );
                setSelectionError("");
              }
            }}
            expiredPatchPolicy={expiredPatchPolicy}
            onSelectRegion={(id) => {
              setSelectedRegionId(id);
              setInspectorOpen(true);
              inspectorRef.current?.scrollTo(0, 0);
            }}
          />

          {/* Native Export Canvas Preview & Coordinate Telemetry */}
          <div className={lastExportPlan ? "rounded-xl border border-line bg-sheet p-3" : "hidden"}>
            <div className="mb-2 flex items-center justify-between text-xs text-secondary">
              <span className="font-semibold">
                Export preview ({currentPage.entry.width}x{currentPage.entry.height})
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
              className="max-h-64 w-auto rounded border border-edge"
            />
          </div>
        </div>

        {/* Right Editor Inspector */}
        <button
          type="button"
          className="inspector-toggle"
          aria-controls="inspector"
          aria-expanded={inspectorOpen}
          onClick={() => setInspectorOpen(!inspectorOpen)}
        >
          {inspectorOpen ? "Hide" : "Show"} editing tools {inspectorOpen ? "▾" : "▴"}
        </button>
        <aside
          id="inspector"
          ref={inspectorRef}
          className="tools flex flex-col gap-4 rounded-xl border border-line bg-sheet p-4 text-xs"
        >
          {selection ? (
            <div className="selection-panel">
              <div className="flex items-center justify-between gap-2">
                <h2>{selection.regionId ? "Adjust area" : "Select text"}</h2>
              </div>
              {!selection.box ? (
                <>
                  <p>
                    Drag around the text on the page, or place a box and use the arrow keys to move
                    it. Hold Shift to resize.
                  </p>
                  <button type="button" className="secondary" onClick={placeBox}>
                    Place box
                  </button>
                </>
              ) : (
                <>
                  <p>Drag to move. Pull a corner to resize.</p>
                  <div className="flex flex-wrap gap-2">
                    <button
                      type="button"
                      className="secondary"
                      disabled={scanning}
                      onClick={() => {
                        setSelection({ ...selection, box: null });
                        setSelectionError("");
                      }}
                    >
                      Redraw
                    </button>
                    {selection.regionId ? (
                      <button
                        type="button"
                        className="primary flex-1"
                        onClick={() => void applySelection()}
                      >
                        Apply area
                      </button>
                    ) : scanning ? (
                      <button
                        type="button"
                        className="secondary flex-1"
                        onClick={() => {
                          scanRef.current?.abort();
                          setScanning(false);
                        }}
                      >
                        Stop
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="primary flex-1"
                        onClick={() => {
                          if (selection.box) void scanSelection(selection.box);
                        }}
                      >
                        <Icon name="translate" />
                        Translate selection
                      </button>
                    )}
                  </div>
                  {scanning && (
                    <p role="status" className="busy">
                      Reading and translating…
                    </p>
                  )}
                  {selectionError && (
                    <p role="alert" className="text-danger">
                      {selectionError}{" "}
                      <Link href="/settings" className="underline">
                        Settings
                      </Link>
                    </p>
                  )}
                  {!selection.regionId && (
                    <>
                      <div className="grid gap-2 max-[900px]:grid-cols-2">
                        <label>
                          Original (optional)
                          <textarea
                            rows={2}
                            data-testid="studio-new-source"
                            placeholder="Source text"
                            disabled={scanning}
                            value={newRegionSource}
                            onChange={(e) => setNewRegionSource(e.target.value)}
                          />
                        </label>
                        <label>
                          English
                          <textarea
                            rows={2}
                            data-testid="studio-new-english"
                            placeholder="Your translation"
                            disabled={scanning}
                            value={newRegionEnglish}
                            onChange={(e) => setNewRegionEnglish(e.target.value)}
                          />
                        </label>
                      </div>
                      <div className="flex gap-2">
                        <select
                          aria-label="New region kind"
                          data-testid="studio-new-kind"
                          value={newRegionKind}
                          onChange={(e) => setNewRegionKind(e.target.value as BubbleKind)}
                        >
                          <option value="speech">Speech</option>
                          <option value="caption">Caption</option>
                          <option value="sfx">Sound effect</option>
                        </select>
                        <button
                          type="button"
                          data-testid="studio-add-region"
                          className="primary flex-1"
                          disabled={scanning || !newRegionEnglish.trim()}
                          onClick={() => void applySelection()}
                        >
                          Add to page
                        </button>
                      </div>
                    </>
                  )}
                </>
              )}
            </div>
          ) : (
            <>
              <button type="button" className="primary" onClick={() => startSelection()}>
                <Icon name="select" />
                Select text on page
              </button>
              <div>
                <div className="flex items-center justify-between">
                  <h2 className="font-bold text-ink">Regions ({currentPage.regions.length})</h2>
                  {selectedRegion && (
                    <div className="flex gap-1">
                      <button
                        type="button"
                        data-testid="studio-order-earlier"
                        onClick={() => void moveRegionOrder(activePageIndex, selectedRegion.id, -1)}
                        className="rounded border border-edge px-2 py-0.5 hover:bg-surface"
                        title="Move earlier in reading order"
                      >
                        ▲
                      </button>
                      <button
                        type="button"
                        data-testid="studio-order-later"
                        onClick={() => void moveRegionOrder(activePageIndex, selectedRegion.id, 1)}
                        className="rounded border border-edge px-2 py-0.5 hover:bg-surface"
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
                          ? "border-copper bg-wash"
                          : "border-line bg-paper hover:border-edge"
                      }`}
                    >
                      <div className="flex items-center justify-between font-semibold text-ink">
                        <span>
                          #{reg.orderIndex + 1} {reg.kind}
                          {reg.seamClip ? " (seam clip)" : ""}
                        </span>
                        <span className="text-[10px] text-muted">{reg.status}</span>
                      </div>
                      <div className="truncate text-[11px] text-muted">
                        {reg.translatedText || reg.sourceText}
                      </div>
                    </button>
                  ))}
                </div>
              </div>

              {selectedRegion && (
                <div className="flex flex-col gap-3 border-t border-line pt-3">
                  {/* Source OCR Text */}
                  <div className="flex flex-col gap-1">
                    <label htmlFor="studio-source-input" className="font-semibold text-secondary">
                      Original text
                    </label>
                    <textarea
                      id="studio-source-input"
                      data-testid="studio-source-input"
                      rows={2}
                      value={sourceDraft}
                      onChange={(ev) => setSourceDraft(ev.target.value)}
                      className="rounded border border-edge bg-paper p-2 font-mono text-xs"
                    />
                    <button
                      type="button"
                      data-testid="studio-apply-source"
                      disabled={isTranslating}
                      onClick={() =>
                        void editRegionSourceText(
                          activePageIndex,
                          selectedRegion.id,
                          sourceDraft,
                          !selectedRegion.isAdded,
                        )
                      }
                      className="rounded bg-pressed px-2.5 py-1.5 font-semibold text-white hover:bg-action disabled:opacity-40"
                    >
                      {selectedRegion.isAdded ? "Save original text" : "Save and translate again"}
                    </button>
                  </div>

                  {/* English Translation */}
                  <div className="flex flex-col gap-1">
                    <label htmlFor="studio-english-input" className="font-semibold text-secondary">
                      English Translation
                    </label>
                    <textarea
                      id="studio-english-input"
                      data-testid="studio-english-input"
                      rows={2}
                      value={englishDraft}
                      onChange={(ev) => setEnglishDraft(ev.target.value)}
                      className="rounded border border-edge bg-paper p-2 text-xs"
                    />
                    <button
                      type="button"
                      data-testid="studio-apply-english"
                      onClick={() =>
                        void editRegionEnglishText(activePageIndex, selectedRegion.id, englishDraft)
                      }
                      className="rounded bg-pressed px-2.5 py-1.5 font-semibold text-white hover:bg-action"
                    >
                      Save English text
                    </button>
                  </div>

                  {/* Typography & Normalized Bounds */}
                  <div className="flex flex-col gap-2 border-t border-line pt-3">
                    <div className="font-semibold text-secondary">Lettering and position</div>
                    <select
                      aria-label="Font family"
                      data-testid="studio-font-family"
                      value={fontFamilyDraft}
                      onChange={(ev) => setFontFamilyDraft(ev.target.value)}
                      className="rounded border border-edge bg-paper px-2 py-1"
                    >
                      {FONT_CHOICES.map((f) => (
                        <option key={f.value} value={f.value}>
                          {f.label}
                        </option>
                      ))}
                    </select>

                    <div className="grid grid-cols-2 gap-2">
                      <label className="flex flex-col gap-1">
                        <span className="text-[11px] text-muted">Size in pixels (optional)</span>
                        <input
                          data-testid="studio-font-size"
                          type="number"
                          min={8}
                          max={72}
                          placeholder="auto"
                          value={fontSizeDraft}
                          onChange={(ev) => setFontSizeDraft(ev.target.value)}
                          className="rounded border border-edge bg-paper px-2 py-1"
                        />
                      </label>
                      <label className="flex flex-col gap-1">
                        <span className="text-[11px] text-muted">Align</span>
                        <select
                          data-testid="studio-align"
                          value={alignDraft}
                          onChange={(ev) =>
                            setAlignDraft(ev.target.value as "left" | "center" | "right")
                          }
                          className="rounded border border-edge bg-paper px-2 py-1"
                        >
                          <option value="center">Center</option>
                          <option value="left">Left</option>
                          <option value="right">Right</option>
                        </select>
                      </label>
                      <label className="flex flex-col gap-1">
                        <span className="text-[11px] text-muted">Text Color</span>
                        <input
                          data-testid="studio-color-hex"
                          type="text"
                          value={colorHexDraft}
                          onChange={(ev) => setColorHexDraft(ev.target.value)}
                          className="rounded border border-edge bg-paper px-2 py-1 font-mono"
                        />
                      </label>
                      <label className="flex flex-col gap-1">
                        <span className="text-[11px] text-muted">Bubble Fill</span>
                        <input
                          data-testid="studio-fill-hex"
                          type="text"
                          value={fillHexDraft}
                          onChange={(ev) => setFillHexDraft(ev.target.value)}
                          className="rounded border border-edge bg-paper px-2 py-1 font-mono"
                        />
                      </label>
                    </div>

                    <button
                      type="button"
                      className="secondary"
                      onClick={() => startSelection(true)}
                    >
                      <Icon name="select" />
                      Adjust area
                    </button>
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
                            typography,
                          });
                        }}
                        className="flex-1 rounded border border-edge bg-surface px-2.5 py-1.5 font-semibold hover:bg-raised"
                      >
                        Apply changes
                      </button>
                      <button
                        type="button"
                        data-testid="studio-remove-region"
                        onClick={() => void removeStudioRegion(activePageIndex, selectedRegion.id)}
                        className="rounded border border-danger/35 bg-alert px-2.5 py-1.5 font-semibold text-danger hover:bg-alert"
                      >
                        Remove
                      </button>
                    </div>

                    {selectedRegion.transientPatch && (
                      <button
                        type="button"
                        data-testid="studio-simulate-expired-patch"
                        onClick={() =>
                          expireRegionPatchForReview(activePageIndex, selectedRegion.id)
                        }
                        className="rounded border border-copper/35 bg-wash px-2 py-1 text-[11px] text-copper"
                      >
                        Preview without saved patch
                      </button>
                    )}
                  </div>
                </div>
              )}
            </>
          )}
        </aside>
      </div>
    </div>
  );
}
