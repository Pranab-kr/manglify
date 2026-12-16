import type {
  Box,
  Cleaning,
  PixelBox,
  ReadingDirection,
  Size2D,
  SourceLanguage,
} from "@manglify/shared/contracts";
import {
  buildPageRenderPlan,
  createCanvasTextMeasurer,
  createFallbackTextMeasurer,
  DEFAULT_SFX_PREFERENCE,
  type PageRenderPlan,
  type RenderPlanOverlayItem,
  type RenderPlanRegionInput,
  type SfxPreference,
  type TextMeasurer,
} from "@manglify/shared/layout";
import type { PageJobProgress, PageRegionResult } from "@manglify/shared/pipeline";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { SanitizedJobMetadata, TranslationScope } from "./protocol.js";
import { computeElementContentRect } from "./scanner.js";

export const PAGE_TURN_MARGIN_PX = 48;
const FAB_SIZE_PX = 48;
const VERTICAL_SAFE_MARGIN_PX = 16;

export interface OverlayPageEntry {
  sourceId: string;
  generation: number;
  element: HTMLElement;
  sourceSize: Size2D;
  regions: PageRegionResult[];
}

export interface VisibleCapturePreviewData {
  captureId: string;
  previewBase64: string;
  width: number;
  height: number;
  selectionViewportRect: PixelBox;
}

export interface OverlayErrorNotice {
  code: string;
  message: string;
  blockedCdnOrigin?: string | undefined;
  chromePackLang?: "ja" | "ko" | "zh" | undefined;
}

export interface ChapterProgressSummary {
  total: number;
  completed: number;
  emptyPanels?: { sourceId: string; number: number }[];
  pending: number;
  failed: number;
  status: "idle" | "running" | "completed" | "paused" | "cancelled";
  message?: string | undefined;
}

export interface OverlayControllerProps {
  origin: string;
  sourceLang: SourceLanguage;
  readingDirection: ReadingDirection;
  cleaning?: Cleaning | undefined;
  scope: TranslationScope;
  showSfx: boolean;
  sfxPreference?: SfxPreference | undefined;
  compareOriginal: boolean;
  inspectMode: boolean;
  drawerOpen: boolean;
  autoScrollTranslate?: boolean | undefined;
  fabPosition: { x: number; y: number };
  progress: PageJobProgress | null;
  chapterProgress?: ChapterProgressSummary | null | undefined;
  pages: OverlayPageEntry[];
  manualSelection?: Box | undefined;
  interruptedJobs?: SanitizedJobMetadata[] | undefined;
  visibleCapturePreview?: VisibleCapturePreviewData | null | undefined;
  errorNotice?: OverlayErrorNotice | null | undefined;
  estimatedChapterPages?: number | undefined;
  onTranslate: () => void;
  onCancel: () => void;
  onRetryFailed?: (() => void) | undefined;
  onRetryRegion: (sourceId: string, regionId: string) => void;
  onApplyEnglishEdit: (sourceId: string, regionId: string, text: string) => void;
  onApplyOcrEdit: (sourceId: string, regionId: string, text: string) => void;
  onChangeProps: (
    patch: Partial<
      Pick<
        OverlayControllerProps,
        | "sourceLang"
        | "readingDirection"
        | "cleaning"
        | "scope"
        | "showSfx"
        | "sfxPreference"
        | "compareOriginal"
        | "inspectMode"
        | "drawerOpen"
        | "autoScrollTranslate"
        | "manualSelection"
      >
    >,
  ) => void;
  onSaveFabPosition: (pos: { x: number; y: number }) => void;
  onRequestVisibleCapture: (rect: PixelBox) => void;
  onConfirmVisibleCapture: (captureId: string) => void;
  onCancelVisibleCapture?: (() => void) | undefined;
  onRetryInterruptedJob: (jobId: string) => void;
  onRequestCdnPermission?: ((origin: string) => void) | undefined;
  onOpenOptions?: (() => void) | undefined;
  onDownloadChromePack?: ((lang: "ja" | "ko" | "zh") => void) | undefined;
  onTranslateRegionSelection?:
    | ((payload: { sourceId: string; cropBounds: Box }) => void)
    | undefined;
}

export function clampFabPosition(
  x: number,
  y: number,
  viewportWidth: number,
  viewportHeight: number,
): { x: number; y: number } {
  const safeVw = Math.max(PAGE_TURN_MARGIN_PX * 2 + FAB_SIZE_PX, viewportWidth);
  const safeVh = Math.max(VERTICAL_SAFE_MARGIN_PX * 2 + FAB_SIZE_PX, viewportHeight);
  const minX = PAGE_TURN_MARGIN_PX;
  const maxX = Math.max(minX, safeVw - PAGE_TURN_MARGIN_PX - FAB_SIZE_PX);
  const minY = VERTICAL_SAFE_MARGIN_PX;
  const maxY = Math.max(minY, safeVh - VERTICAL_SAFE_MARGIN_PX - FAB_SIZE_PX);
  return {
    x: Math.round(Math.max(minX, Math.min(maxX, x))),
    y: Math.round(Math.max(minY, Math.min(maxY, y))),
  };
}

function toRenderPlanRegion(region: PageRegionResult): RenderPlanRegionInput {
  return {
    id: region.id,
    workerRegionId: region.workerRegionId,
    kind: region.kind,
    vertical: region.vertical,
    textBox: region.textBox,
    ...(region.innerBox !== undefined ? { innerBox: region.innerBox } : {}),
    ...(region.fillHex !== undefined ? { fillHex: region.fillHex } : {}),
    sourceText: region.effectiveSourceText,
    ...(region.translatedText !== undefined ? { translatedText: region.translatedText } : {}),
    status: region.status,
    confidence: region.confidence,
    ...(region.providerId !== undefined ? { providerId: region.providerId } : {}),
    ...(region.model !== undefined ? { model: region.model } : {}),
    orderIndex: region.orderIndex,
    ...(region.typography !== undefined ? { typography: region.typography } : {}),
    ...(region.transientPatch !== undefined ? { transientPatch: region.transientPatch } : {}),
  };
}

function createOverlayMeasurer(fontsLoaded: boolean): TextMeasurer {
  if (typeof document !== "undefined") {
    try {
      const canvas = document.createElement("canvas");
      const ctx = canvas.getContext("2d");
      if (ctx) {
        return createCanvasTextMeasurer(ctx, { isFontLoaded: fontsLoaded });
      }
    } catch {
      // Fallback in non-canvas environments
    }
  }
  return createFallbackTextMeasurer({ isFontLoaded: fontsLoaded });
}

function formatConfidence(confidence: number | null | undefined): string {
  if (confidence === null || confidence === undefined || !Number.isFinite(confidence)) {
    return "Unavailable";
  }
  return `${Math.round(confidence * 100)}%`;
}

function clampNormBox(box: Box): Box {
  const width = Math.max(0.05, Math.min(1, box.width));
  const height = Math.max(0.05, Math.min(1, box.height));
  const x = Math.max(0, Math.min(1 - width, box.x));
  const y = Math.max(0, Math.min(1 - height, box.y));
  return {
    x: Number(x.toFixed(4)),
    y: Number(y.toFixed(4)),
    width: Number(width.toFixed(4)),
    height: Number(height.toFixed(4)),
  };
}

interface ComputedPageOverlay {
  sourceId: string;
  elementRect: PixelBox;
  plan: PageRenderPlan;
}

export const ManglifyOverlay: React.FC<OverlayControllerProps> = (props) => {
  const [holdCompare, setHoldCompare] = useState(false);
  const [layoutTick, setLayoutTick] = useState(0);
  const [fontsLoaded, setFontsLoaded] = useState(false);
  const [selectedRegionKey, setSelectedRegionKey] = useState<{
    sourceId: string;
    regionId: string;
  } | null>(null);
  const [ocrDraft, setOcrDraft] = useState("");
  const [englishDraft, setEnglishDraft] = useState("");
  const [draggingFab, setDraggingFab] = useState<{
    startX: number;
    startY: number;
    origX: number;
    origY: number;
    moved: boolean;
  } | null>(null);
  const [fineTune, setFineTune] = useState(false);
  const [draggingSelection, setDraggingSelection] = useState<{
    mode: "move" | "resize";
    startX: number;
    startY: number;
    origBox: Box;
    pageWidth: number;
    pageHeight: number;
  } | null>(null);
  const [regionDragRect, setRegionDragRect] = useState<{
    startX: number;
    startY: number;
    currX: number;
    currY: number;
  } | null>(null);
  const regionDragRef = useRef<{
    startX: number;
    startY: number;
    currX: number;
    currY: number;
  } | null>(null);
  const lastNonRegionScopeRef = useRef<"page" | "chapter">("chapter");
  const [liveFabPos, setLiveFabPos] = useState<{ x: number; y: number } | null>(null);
  const drawerRef = useRef<HTMLElement | null>(null);
  const fabRef = useRef<HTMLButtonElement | null>(null);

  const viewportW = typeof window !== "undefined" ? window.innerWidth || 1024 : 1024;
  const viewportH = typeof window !== "undefined" ? window.innerHeight || 768 : 768;

  const clampedFab = useMemo(() => {
    const raw = liveFabPos ?? props.fabPosition;
    return clampFabPosition(raw.x, raw.y, viewportW, viewportH);
  }, [liveFabPos, props.fabPosition, viewportW, viewportH]);

  const selectionBox: Box = props.manualSelection ?? { x: 0.12, y: 0.12, width: 0.5, height: 0.35 };

  // Recompute overlay positions on scroll, resize, visualViewport zoom, orientationchange, and font load
  useEffect(() => {
    let rafId = 0;
    const schedule = (): void => {
      if (rafId) return;
      if (typeof requestAnimationFrame === "function") {
        rafId = requestAnimationFrame(() => {
          rafId = 0;
          setLayoutTick((t) => t + 1);
        });
      } else {
        setLayoutTick((t) => t + 1);
      }
    };

    const resizeObserver =
      typeof ResizeObserver !== "undefined" ? new ResizeObserver(schedule) : null;
    const intersectionObserver =
      typeof IntersectionObserver !== "undefined" ? new IntersectionObserver(schedule) : null;

    for (const page of props.pages) {
      resizeObserver?.observe(page.element);
      intersectionObserver?.observe(page.element);
    }

    if (typeof window !== "undefined") {
      window.addEventListener("scroll", schedule, { passive: true, capture: true });
      window.addEventListener("resize", schedule, { passive: true });
      window.addEventListener("orientationchange", schedule);
      window.visualViewport?.addEventListener("resize", schedule);
      window.visualViewport?.addEventListener("scroll", schedule);
    }

    let fontActive = true;
    if (typeof document !== "undefined" && document.fonts?.ready) {
      void document.fonts.ready.then(() => {
        if (fontActive) {
          setFontsLoaded(true);
          schedule();
        }
      });
    }

    return () => {
      fontActive = false;
      if (rafId && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(rafId);
      }
      resizeObserver?.disconnect();
      intersectionObserver?.disconnect();
      if (typeof window !== "undefined") {
        window.removeEventListener("scroll", schedule, true);
        window.removeEventListener("resize", schedule);
        window.removeEventListener("orientationchange", schedule);
        window.visualViewport?.removeEventListener("resize", schedule);
        window.visualViewport?.removeEventListener("scroll", schedule);
      }
    };
  }, [props.pages]);

  const measurer = useMemo(() => createOverlayMeasurer(fontsLoaded), [fontsLoaded]);

  const effectiveSfxPreference: SfxPreference =
    props.sfxPreference ?? (props.showSfx === true ? "caption" : DEFAULT_SFX_PREFERENCE);

  const computedPages = useMemo<ComputedPageOverlay[]>(() => {
    void layoutTick;
    return props.pages.map((page) => {
      const domRect = page.element.getBoundingClientRect();
      const contentRect = computeElementContentRect(page.element);

      const plan = buildPageRenderPlan({
        sourceId: page.sourceId,
        generation: page.generation,
        sourceSize: page.sourceSize,
        contentRect,
        regions: page.regions.map(toRenderPlanRegion),
        measurer,
        options: {
          sfxPreference: effectiveSfxPreference,
        },
      });

      return {
        sourceId: page.sourceId,
        elementRect: {
          x: domRect.left,
          y: domRect.top,
          width: domRect.width,
          height: domRect.height,
        },
        plan,
      };
    });
  }, [props.pages, effectiveSfxPreference, measurer, layoutTick]);

  const selectedRegion = useMemo(() => {
    if (!selectedRegionKey) return null;
    const page = props.pages.find((p) => p.sourceId === selectedRegionKey.sourceId);
    return page?.regions.find((r) => r.id === selectedRegionKey.regionId) ?? null;
  }, [props.pages, selectedRegionKey]);

  useEffect(() => {
    if (selectedRegion) {
      setOcrDraft(selectedRegion.effectiveSourceText);
      setEnglishDraft(selectedRegion.translatedText ?? "");
    }
  }, [selectedRegion]);

  const isComparing = props.compareOriginal || holdCompare;

  const handleSelectRegionItem = useCallback(
    (sourceId: string, item: RenderPlanOverlayItem) => {
      if (!props.inspectMode) return;
      setSelectedRegionKey({ sourceId, regionId: item.id });
    },
    [props.inspectMode],
  );

  const handleSelectionKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLElement>) => {
      const step = 0.02;
      let next: Box | null = null;
      if (e.shiftKey) {
        if (e.key === "ArrowRight") next = { ...selectionBox, width: selectionBox.width + step };
        if (e.key === "ArrowLeft") next = { ...selectionBox, width: selectionBox.width - step };
        if (e.key === "ArrowDown") next = { ...selectionBox, height: selectionBox.height + step };
        if (e.key === "ArrowUp") next = { ...selectionBox, height: selectionBox.height - step };
      } else {
        if (e.key === "ArrowRight") next = { ...selectionBox, x: selectionBox.x + step };
        if (e.key === "ArrowLeft") next = { ...selectionBox, x: selectionBox.x - step };
        if (e.key === "ArrowDown") next = { ...selectionBox, y: selectionBox.y + step };
        if (e.key === "ArrowUp") next = { ...selectionBox, y: selectionBox.y - step };
      }
      if (next) {
        e.preventDefault();
        props.onChangeProps({ manualSelection: clampNormBox(next) });
      }
    },
    [selectionBox, props],
  );

  useEffect(() => {
    if (props.scope !== "region") {
      setFineTune(false);
      lastNonRegionScopeRef.current = props.scope;
      regionDragRef.current = null;
      setRegionDragRect(null);
    }
  }, [props.scope]);

  useEffect(() => {
    if (props.scope !== "region" || typeof window === "undefined") return;
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key === "Escape") {
        regionDragRef.current = null;
        setRegionDragRect(null);
        props.onChangeProps({ scope: lastNonRegionScopeRef.current });
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [props.scope, props.onChangeProps]);

  const activeSelectionPage = useMemo(() => {
    void layoutTick;
    if (props.pages.length === 0) return undefined;
    let bestPage = props.pages[0];
    let bestVisibleOverlap = -1;
    for (const page of props.pages) {
      const r = page.element.getBoundingClientRect();
      const visTop = Math.max(0, r.top);
      const visBot = Math.min(viewportH, r.bottom);
      const visLeft = Math.max(0, r.left);
      const visRight = Math.min(viewportW, r.right);
      const overlap = Math.max(0, visBot - visTop) * Math.max(0, visRight - visLeft);
      if (overlap > bestVisibleOverlap) {
        bestVisibleOverlap = overlap;
        bestPage = page;
      }
    }
    return bestPage;
  }, [props.pages, layoutTick, viewportW, viewportH]);

  const firstPage = activeSelectionPage;
  const computeSelectionRect = (tick: number): PixelBox | null => {
    void tick;
    if (props.scope !== "region" || !firstPage) return null;
    const domRect = firstPage.element.getBoundingClientRect();
    const w = domRect.width || 800;
    const h = domRect.height || 1200;
    return {
      x: Math.round(domRect.left + selectionBox.x * w),
      y: Math.round(domRect.top + selectionBox.y * h),
      width: Math.round(selectionBox.width * w),
      height: Math.round(selectionBox.height * h),
    };
  };
  const selectionPixelRect = computeSelectionRect(layoutTick);

  const finishRegionDrag = useCallback(
    (startX: number, startY: number, endX: number, endY: number) => {
      const left = Math.min(startX, endX);
      const top = Math.min(startY, endY);
      const width = Math.abs(endX - startX);
      const height = Math.abs(endY - startY);
      if (width < 12 || height < 12) {
        return;
      }
      const dragRect: PixelBox = {
        x: Math.round(left),
        y: Math.round(top),
        width: Math.round(width),
        height: Math.round(height),
      };

      // Find whichever panel overlaps the user's dragged box the most
      let matchedPage: OverlayPageEntry | null = null;
      let matchedContentRect: PixelBox | null = null;
      let bestOverlap = 0;
      for (const page of props.pages) {
        const domRect = page.element.getBoundingClientRect();
        const contentRect = computeElementContentRect(page.element);
        const absContent: PixelBox = {
          x: domRect.left + contentRect.x,
          y: domRect.top + contentRect.y,
          width: Math.max(1, contentRect.width),
          height: Math.max(1, contentRect.height),
        };
        const ix0 = Math.max(dragRect.x, absContent.x);
        const iy0 = Math.max(dragRect.y, absContent.y);
        const ix1 = Math.min(dragRect.x + dragRect.width, absContent.x + absContent.width);
        const iy1 = Math.min(dragRect.y + dragRect.height, absContent.y + absContent.height);
        const ov = Math.max(0, ix1 - ix0) * Math.max(0, iy1 - iy0);
        if (ov > bestOverlap) {
          bestOverlap = ov;
          matchedPage = page;
          matchedContentRect = absContent;
        }
      }

      if (matchedPage && matchedContentRect) {
        // Clip to the actual intersection. A small bubble on a tall strip can
        // occupy much less than the numeric editor's 5% minimum.
        const { x, y, width, height } = matchedContentRect;
        const left = Math.max(x, dragRect.x);
        const top = Math.max(y, dragRect.y);
        const right = Math.min(x + width, dragRect.x + dragRect.width);
        const bottom = Math.min(y + height, dragRect.y + dragRect.height);
        if (right - left < 2 || bottom - top < 2) return;
        const cropBounds = {
          x: (left - x) / width,
          y: (top - y) / height,
          width: (right - left) / width,
          height: (bottom - top) / height,
        };
        props.onChangeProps({ manualSelection: cropBounds });
        if (props.onTranslateRegionSelection) {
          props.onTranslateRegionSelection({ sourceId: matchedPage.sourceId, cropBounds });
        } else {
          props.onTranslate();
        }
        return;
      }

      props.onRequestVisibleCapture(dragRect);
    },
    [props],
  );

  return (
    <div
      data-testid="manglify-overlay-root"
      style={{
        position: "fixed",
        inset: 0,
        pointerEvents: "none",
      }}
    >
      {/* Page overlays layer: pointer-events none outside inspect mode */}
      <div
        data-testid="pages-overlay-layer"
        data-comparing={String(isComparing)}
        style={{
          position: "fixed",
          inset: 0,
          pointerEvents: "none",
        }}
      >
        {!isComparing &&
          computedPages.map((pageOverlay) => {
            // Two-pass stacking per page: render ALL bubble fills/patches first (zIndex 1),
            // then ALL bubble text/inspect layers on top (zIndex 2+) with transparent background
            // for filled bubbles so a neighboring white fill can NEVER mask another bubble's text.
            const fillLayerNodes = pageOverlay.plan.items.map((item) => {
              if (!item.renderOverlay) {
                return null;
              }
              const patchNode = item.transientPatch ? (
                <img
                  data-testid="region-patch"
                  alt=""
                  src={`data:image/webp;base64,${item.transientPatch.webpBase64}`}
                  style={{
                    position: "absolute",
                    zIndex: 1,
                    left: `${item.transientPatch.boundsPx.x}px`,
                    top: `${item.transientPatch.boundsPx.y}px`,
                    width: `${item.transientPatch.boundsPx.width}px`,
                    height: `${item.transientPatch.boundsPx.height}px`,
                    pointerEvents: "none",
                  }}
                />
              ) : null;

              if (item.mode !== "bubble" || !item.fillHex || item.transientPatch) {
                return patchNode ? (
                  <React.Fragment key={`fill-${item.id}`}>{patchNode}</React.Fragment>
                ) : null;
              }

              const textCoverPadPx = 2;
              const maxBleedFromBoxPx = 8;
              const coverLeft = Math.max(
                0,
                Math.max(item.boxPx.x - maxBleedFromBoxPx, item.textBoxPx.x - textCoverPadPx),
              );
              const coverTop = Math.max(
                0,
                Math.max(item.boxPx.y - maxBleedFromBoxPx, item.textBoxPx.y - textCoverPadPx),
              );
              const coverRight = Math.min(
                item.boxPx.x + item.boxPx.width + maxBleedFromBoxPx,
                item.textBoxPx.x + item.textBoxPx.width + textCoverPadPx,
              );
              const coverBottom = Math.min(
                item.boxPx.y + item.boxPx.height + maxBleedFromBoxPx,
                item.textBoxPx.y + item.textBoxPx.height + textCoverPadPx,
              );
              const coverWidth = Math.max(0, coverRight - coverLeft);
              const coverHeight = Math.max(0, coverBottom - coverTop);
              return (
                <React.Fragment key={`fill-${item.id}`}>
                  {coverWidth > 0 && coverHeight > 0 && (
                    <div
                      data-bubble-fill="true"
                      data-bubble-fill-for={item.id}
                      aria-hidden="true"
                      style={{
                        position: "absolute",
                        zIndex: 1,
                        left: `${coverLeft}px`,
                        top: `${coverTop}px`,
                        width: `${coverWidth}px`,
                        height: `${coverHeight}px`,
                        background: item.fillHex,
                        borderRadius: "10px",
                        pointerEvents: "none",
                      }}
                    />
                  )}
                  <div
                    data-bubble-fill="true"
                    data-bubble-fill-box-for={item.id}
                    aria-hidden="true"
                    style={{
                      position: "absolute",
                      zIndex: 1,
                      left: `${item.boxPx.x}px`,
                      top: `${item.boxPx.y}px`,
                      width: `${item.boxPx.width}px`,
                      height: `${item.boxPx.height}px`,
                      background: item.fillHex,
                      borderRadius: "14px",
                      pointerEvents: "none",
                    }}
                  />
                </React.Fragment>
              );
            });

            const textLayerNodes = pageOverlay.plan.items.map((item) => {
              if (!item.renderOverlay && !props.inspectMode) {
                return null;
              }
              const isSelected =
                selectedRegionKey?.sourceId === pageOverlay.sourceId &&
                selectedRegionKey?.regionId === item.id;

              if (!item.renderOverlay) {
                return (
                  <button
                    key={item.id}
                    type="button"
                    data-region-id={item.id}
                    aria-label={`Untranslated or failed region ${item.sourceText}`}
                    onClick={() => handleSelectRegionItem(pageOverlay.sourceId, item)}
                    style={{
                      position: "absolute",
                      zIndex: isSelected ? 3 : 2,
                      left: `${item.textBoxPx.x}px`,
                      top: `${item.textBoxPx.y}px`,
                      width: `${item.textBoxPx.width}px`,
                      height: `${item.textBoxPx.height}px`,
                      border: "1px dashed var(--copper)",
                      background: "transparent",
                      pointerEvents: props.inspectMode ? "auto" : "none",
                      cursor: props.inspectMode ? "pointer" : "default",
                    }}
                  />
                );
              }

              const hasSeparateFill =
                item.transientPatch !== undefined ||
                (item.mode === "bubble" && Boolean(item.fillHex));
              const bubbleStyle: React.CSSProperties = {
                position: "absolute",
                zIndex: isSelected ? 3 : 2,
                boxSizing: "border-box",
                display: "flex",
                flexDirection: "column",
                justifyContent: "center",
                overflow: "hidden",
                borderRadius: "6px",
                fontWeight: 700,
                userSelect: "text",
                left: `${item.boxPx.x}px`,
                top: `${item.boxPx.y}px`,
                width: `${item.boxPx.width}px`,
                height: `${item.boxPx.height}px`,
                background: hasSeparateFill ? "transparent" : "rgba(29, 25, 22, 0.92)",
                color: item.inkHex,
                fontFamily: item.fontFamily,
                fontSize: `${item.fontSizePx}px`,
                lineHeight: `${item.lineHeightPx}px`,
                textAlign: item.align,
                padding: "2px 4px",
                border: "none",
                pointerEvents: props.inspectMode ? "auto" : "none",
                cursor: props.inspectMode ? "pointer" : "default",
              };
              const joinedLines = item.lines.join("\n");

              if (props.inspectMode) {
                return (
                  <button
                    key={item.id}
                    type="button"
                    data-region-id={item.id}
                    data-mode={item.mode}
                    data-selected={String(isSelected)}
                    aria-label={`Inspect translated bubble: ${item.translatedText ?? ""}`}
                    className="manglify-overlay-bubble"
                    onClick={() => handleSelectRegionItem(pageOverlay.sourceId, item)}
                    style={bubbleStyle}
                  >
                    <span style={{ whiteSpace: "pre" }}>{joinedLines}</span>
                  </button>
                );
              }

              return (
                <div
                  key={item.id}
                  data-region-id={item.id}
                  data-mode={item.mode}
                  data-selected={String(isSelected)}
                  className="manglify-overlay-bubble"
                  style={bubbleStyle}
                >
                  <span style={{ whiteSpace: "pre" }}>{joinedLines}</span>
                </div>
              );
            });

            return (
              <div
                key={pageOverlay.sourceId}
                data-page-overlay={pageOverlay.sourceId}
                style={{
                  position: "fixed",
                  left: `${pageOverlay.elementRect.x}px`,
                  top: `${pageOverlay.elementRect.y}px`,
                  width: `${pageOverlay.elementRect.width}px`,
                  height: `${pageOverlay.elementRect.height}px`,
                  pointerEvents: "none",
                }}
              >
                {fillLayerNodes}
                {textLayerNodes}
              </div>
            );
          })}
      </div>

      {/* Full-screen Drag-to-Select Crosshair Scrim (click & drag any bubble to auto-translate) */}
      {props.scope === "region" && (
        <section
          data-testid="region-drag-overlay"
          aria-label="Drag over any region to translate"
          onPointerDown={(e) => {
            if (e.button !== 0 && e.pointerType === "mouse") return;
            e.preventDefault();
            e.currentTarget.setPointerCapture?.(e.pointerId);
            const initial = {
              startX: e.clientX,
              startY: e.clientY,
              currX: e.clientX,
              currY: e.clientY,
            };
            regionDragRef.current = initial;
            setRegionDragRect(initial);
          }}
          onPointerMove={(e) => {
            const active = regionDragRef.current;
            if (!active) return;
            const next = { ...active, currX: e.clientX, currY: e.clientY };
            regionDragRef.current = next;
            setRegionDragRect(next);
          }}
          onPointerUp={(e) => {
            const active = regionDragRef.current;
            if (!active) return;
            e.currentTarget.releasePointerCapture?.(e.pointerId);
            regionDragRef.current = null;
            setRegionDragRect(null);
            finishRegionDrag(active.startX, active.startY, e.clientX, e.clientY);
          }}
          onPointerCancel={() => {
            regionDragRef.current = null;
            setRegionDragRect(null);
          }}
          style={{
            position: "fixed",
            inset: 0,
            zIndex: 18,
            cursor: "crosshair",
            background: "rgba(33, 24, 16, 0.14)",
            pointerEvents: "auto",
            touchAction: "none",
          }}
        >
          <div
            style={{
              position: "fixed",
              top: "14px",
              left: "50%",
              transform: "translateX(-50%)",
              background: "rgba(29, 25, 22, 0.94)",
              color: "#e2e8f0",
              border: "1px solid var(--copper)",
              borderRadius: "999px",
              padding: "6px 14px",
              fontSize: "12px",
              fontWeight: 600,
              boxShadow: "0 8px 20px rgba(33, 24, 16, 0.55)",
              pointerEvents: "none",
              whiteSpace: "nowrap",
            }}
          >
            Drag a box over any bubble or area to translate · Esc to exit
          </div>
          {regionDragRect && (
            <div
              data-testid="region-drag-preview"
              style={{
                position: "fixed",
                left: `${Math.min(regionDragRect.startX, regionDragRect.currX)}px`,
                top: `${Math.min(regionDragRect.startY, regionDragRect.currY)}px`,
                width: `${Math.abs(regionDragRect.currX - regionDragRect.startX)}px`,
                height: `${Math.abs(regionDragRect.currY - regionDragRect.startY)}px`,
                border: "2px solid var(--copper)",
                background: "rgba(178, 85, 44, 0.2)",
                borderRadius: "4px",
                pointerEvents: "none",
              }}
            />
          )}
        </section>
      )}

      {/* Accessible Manual Region Selection Box */}
      {props.scope === "region" &&
        fineTune &&
        !regionDragRect &&
        selectionPixelRect &&
        firstPage && (
          <section
            data-testid="manual-selection-box"
            aria-label="Manual selection box"
            className="manglify-selection-box"
            onPointerDown={(e) => {
              if ((e.target as HTMLElement).dataset.resizeHandle === "true") return;
              const domRect = firstPage.element.getBoundingClientRect();
              e.currentTarget.setPointerCapture?.(e.pointerId);
              setDraggingSelection({
                mode: "move",
                startX: e.clientX,
                startY: e.clientY,
                origBox: selectionBox,
                pageWidth: Math.max(1, domRect.width || 800),
                pageHeight: Math.max(1, domRect.height || 1200),
              });
            }}
            onPointerMove={(e) => {
              if (!draggingSelection) return;
              const dxNorm = (e.clientX - draggingSelection.startX) / draggingSelection.pageWidth;
              const dyNorm = (e.clientY - draggingSelection.startY) / draggingSelection.pageHeight;
              const nextBox =
                draggingSelection.mode === "move"
                  ? {
                      ...draggingSelection.origBox,
                      x: draggingSelection.origBox.x + dxNorm,
                      y: draggingSelection.origBox.y + dyNorm,
                    }
                  : {
                      ...draggingSelection.origBox,
                      width: draggingSelection.origBox.width + dxNorm,
                      height: draggingSelection.origBox.height + dyNorm,
                    };
              props.onChangeProps({ manualSelection: clampNormBox(nextBox) });
            }}
            onPointerUp={(e) => {
              if (draggingSelection) {
                e.currentTarget.releasePointerCapture?.(e.pointerId);
                setDraggingSelection(null);
              }
            }}
            onPointerCancel={() => {
              setDraggingSelection(null);
            }}
            style={{
              position: "fixed",
              zIndex: 19,
              boxSizing: "border-box",
              border: "2px dashed var(--copper)",
              background: "rgba(178, 85, 44, 0.16)",
              left: `${selectionPixelRect.x}px`,
              top: `${selectionPixelRect.y}px`,
              width: `${selectionPixelRect.width}px`,
              height: `${selectionPixelRect.height}px`,
              pointerEvents: "auto",
              touchAction: "none",
              cursor: "move",
            }}
          >
            <button
              type="button"
              aria-label="Move or resize selection box with arrow keys and Shift plus arrow keys"
              onKeyDown={handleSelectionKeyDown}
              style={{
                background: "var(--action)",
                color: "#ffffff",
                fontSize: "11px",
                padding: "2px 6px",
                borderRadius: "4px",
                border: "none",
                cursor: "move",
              }}
            >
              Selected Region
            </button>
            <button
              type="button"
              data-resize-handle="true"
              data-testid="manual-selection-resize-handle"
              aria-label="Resize selection bottom-right corner"
              onKeyDown={handleSelectionKeyDown}
              onPointerDown={(e) => {
                e.stopPropagation();
                const domRect = firstPage.element.getBoundingClientRect();
                e.currentTarget.setPointerCapture?.(e.pointerId);
                setDraggingSelection({
                  mode: "resize",
                  startX: e.clientX,
                  startY: e.clientY,
                  origBox: selectionBox,
                  pageWidth: Math.max(1, domRect.width || 800),
                  pageHeight: Math.max(1, domRect.height || 1200),
                });
              }}
              onPointerMove={(e) => {
                if (draggingSelection?.mode !== "resize") return;
                e.stopPropagation();
                const dxNorm = (e.clientX - draggingSelection.startX) / draggingSelection.pageWidth;
                const dyNorm =
                  (e.clientY - draggingSelection.startY) / draggingSelection.pageHeight;
                props.onChangeProps({
                  manualSelection: clampNormBox({
                    ...draggingSelection.origBox,
                    width: draggingSelection.origBox.width + dxNorm,
                    height: draggingSelection.origBox.height + dyNorm,
                  }),
                });
              }}
              onPointerUp={(e) => {
                if (draggingSelection?.mode === "resize") {
                  e.stopPropagation();
                  e.currentTarget.releasePointerCapture?.(e.pointerId);
                  setDraggingSelection(null);
                }
              }}
              style={{
                position: "absolute",
                right: "-6px",
                bottom: "-6px",
                width: "16px",
                height: "16px",
                borderRadius: "999px",
                border: "2px solid #ffffff",
                background: "var(--action)",
                cursor: "nwse-resize",
                touchAction: "none",
                padding: 0,
              }}
            />
          </section>
        )}

      {/* Draggable Collapsible Floating Button */}
      <button
        ref={fabRef}
        type="button"
        data-testid="manglify-fab"
        aria-expanded={props.drawerOpen}
        aria-label={
          props.drawerOpen ? "Close Manglify quick controls" : "Open Manglify quick controls"
        }
        className="manglify-fab"
        onPointerDown={(e) => {
          e.currentTarget.setPointerCapture?.(e.pointerId);
          setDraggingFab({
            startX: e.clientX,
            startY: e.clientY,
            origX: clampedFab.x,
            origY: clampedFab.y,
            moved: false,
          });
        }}
        onPointerMove={(e) => {
          if (!draggingFab) return;
          const dx = e.clientX - draggingFab.startX;
          const dy = e.clientY - draggingFab.startY;
          if (Math.abs(dx) > 4 || Math.abs(dy) > 4) {
            setDraggingFab({ ...draggingFab, moved: true });
            setLiveFabPos(
              clampFabPosition(
                draggingFab.origX + dx,
                draggingFab.origY + dy,
                viewportW,
                viewportH,
              ),
            );
          }
        }}
        onPointerUp={(e) => {
          e.currentTarget.releasePointerCapture?.(e.pointerId);
          if (draggingFab?.moved && liveFabPos) {
            const snapped = clampFabPosition(liveFabPos.x, liveFabPos.y, viewportW, viewportH);
            props.onSaveFabPosition(snapped);
            setLiveFabPos(null);
            setDraggingFab(null);
            return;
          }
          setDraggingFab(null);
          const nextOpen = !props.drawerOpen;
          props.onChangeProps({ drawerOpen: nextOpen });
        }}
        onPointerCancel={() => {
          setLiveFabPos(null);
          setDraggingFab(null);
        }}
        style={{
          position: "fixed",
          zIndex: 20,
          touchAction: "none",
          left: `${clampedFab.x}px`,
          top: `${clampedFab.y}px`,
          width: `${FAB_SIZE_PX}px`,
          height: `${FAB_SIZE_PX}px`,
          borderRadius: "999px",
          background: "var(--button-face)",
          color: "#ffffff",
          border: "2px solid var(--copper)",
          fontWeight: 800,
          fontSize: "14px",
          boxShadow: "0 6px 18px rgba(33, 24, 16, 0.45)",
          cursor: "pointer",
          pointerEvents: "auto",
        }}
      >
        <svg
          width="26"
          height="26"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M5 18C-1 12 3 3 12 3S25 14 17 18Q14 20 10 19L5 22Z" />
          <path
            fill="currentColor"
            stroke="none"
            d="M6 8q3-1 5.5 1v6q-3-2-5.5-1zm12 0q-3-1-5.5 1v6q3-2 5.5-1z"
          />
        </svg>
      </button>

      {/* Collapsible Quick Drawer */}
      {props.drawerOpen && (
        <aside
          ref={drawerRef}
          data-testid="manglify-drawer"
          role="dialog"
          aria-label="Manglify quick translation drawer"
          className="manglify-drawer"
          style={{
            position: "fixed",
            zIndex: 25,
            left: `${Math.min(Math.max(16, clampedFab.x), Math.max(16, viewportW - 356))}px`,
            top: `${Math.min(Math.max(16, clampedFab.y + FAB_SIZE_PX + 8), Math.max(16, viewportH - 540))}px`,
            width: "min(340px, 100vw - 32px)",
            maxHeight: "min(524px, 100dvh - 32px)",
            overflowY: "auto",
            background: "var(--sheet)",
            color: "var(--ink)",
            border: "1px solid var(--line)",
            borderRadius: "16px",
            padding: "15px",
            boxShadow: "0 3px 8px #24170d22, 0 18px 48px #24170d40",
            display: "flex",
            flexDirection: "column",
            gap: "10px",
            pointerEvents: "auto",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
            <strong
              style={{
                font: "bold 23px var(--serif)",
                letterSpacing: "-.04em",
                color: "var(--ink)",
              }}
            >
              Manglify
            </strong>
            <div style={{ display: "flex", gap: "6px" }}>
              {props.onOpenOptions && (
                <button
                  type="button"
                  data-testid="drawer-open-options"
                  onClick={props.onOpenOptions}
                  style={btnSmallStyle}
                >
                  Settings
                </button>
              )}
              <button
                type="button"
                aria-label="Collapse quick drawer"
                onClick={() => props.onChangeProps({ drawerOpen: false })}
                style={btnSmallStyle}
              >
                Close
              </button>
            </div>
          </div>

          {/* Interrupted Jobs Explicit Retry Banner */}
          {props.interruptedJobs && props.interruptedJobs.length > 0 && (
            <div
              data-testid="interrupted-job-banner"
              role="alert"
              style={{
                background: "var(--wash)",
                border: "1px solid var(--copper)",
                borderRadius: "6px",
                padding: "8px",
                fontSize: "12px",
              }}
            >
              <div>Background stopped before finishing {props.interruptedJobs.length} job(s).</div>
              {(() => {
                const firstInterrupted = props.interruptedJobs?.[0];
                if (!firstInterrupted) return null;
                return (
                  <button
                    type="button"
                    data-testid="retry-interrupted-btn"
                    onClick={() => props.onRetryInterruptedJob(firstInterrupted.jobId)}
                    style={{ ...btnPrimaryStyle, marginTop: "6px" }}
                  >
                    Retry Interrupted Job
                  </button>
                );
              })()}
            </div>
          )}

          {/* Error Notice */}
          {props.errorNotice && (
            <div
              data-testid="overlay-error-banner"
              role="alert"
              style={{
                background: "var(--danger-wash)",
                color: "var(--danger)",
                border: "1px solid var(--danger)",
                borderRadius: "6px",
                padding: "8px",
                fontSize: "12px",
                lineHeight: "1.4",
              }}
            >
              <div>{props.errorNotice.message}</div>
              {(() => {
                const cdnOrigin = props.errorNotice?.blockedCdnOrigin;
                if (!cdnOrigin || !props.onRequestCdnPermission) return null;
                return (
                  <button
                    type="button"
                    data-testid="grant-cdn-btn"
                    onClick={() => props.onRequestCdnPermission?.(cdnOrigin)}
                    style={{ ...btnPrimaryStyle, marginTop: "8px", width: "100%" }}
                  >
                    Allow Images from {cdnOrigin}
                  </button>
                );
              })()}
              {(() => {
                const packLang = props.errorNotice?.chromePackLang;
                if (
                  props.errorNotice?.code !== "chrome_pack_download_required" ||
                  !packLang ||
                  !props.onDownloadChromePack
                ) {
                  return null;
                }
                const label =
                  packLang === "ko" ? "Korean" : packLang === "zh" ? "Chinese" : "Japanese";
                return (
                  <button
                    type="button"
                    data-testid="download-chrome-pack-btn"
                    onClick={() => props.onDownloadChromePack?.(packLang)}
                    style={{ ...btnPrimaryStyle, marginTop: "8px", width: "100%" }}
                  >
                    Download {label} Pack &amp; Retry
                  </button>
                );
              })()}
            </div>
          )}

          {/* Scope */}
          <fieldset
            style={{ display: "flex", gap: "4px", border: 0, padding: 0, margin: 0 }}
            aria-label="Translation scope"
          >
            {(["page", "region", "chapter"] as const).map((sc) => (
              <button
                key={sc}
                type="button"
                data-testid={`scope-${sc}`}
                aria-pressed={props.scope === sc}
                onClick={() => props.onChangeProps({ scope: sc })}
                style={{
                  ...btnSmallStyle,
                  flex: 1,
                  color: props.scope === sc ? "white" : "var(--ink)",
                  background: props.scope === sc ? "var(--button-face)" : "var(--stone)",
                }}
              >
                {sc === "page"
                  ? "This Page"
                  : sc === "region"
                    ? "Select Region"
                    : `All Panels (${props.estimatedChapterPages ?? props.pages.length})`}
              </button>
            ))}
          </fieldset>

          {props.scope === "region" && (
            <div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
              <div
                style={{
                  fontSize: "11px",
                  color: "var(--copper)",
                  background: "rgba(178, 85, 44, 0.16)",
                  border: "1px solid rgba(178, 85, 44, 0.45)",
                  borderRadius: "6px",
                  padding: "6px 8px",
                  lineHeight: "1.35",
                }}
              >
                Click and drag directly over any bubble on the page to translate it instantly. Press{" "}
                <strong>Esc</strong> to exit.
              </div>
              <details
                onToggle={(e) => setFineTune(e.currentTarget.open)}
                style={{ fontSize: "11px", color: "var(--muted)" }}
              >
                <summary style={{ cursor: "pointer", userSelect: "none" }}>
                  Fine-tune selection coordinates
                </summary>
                <div
                  style={{
                    display: "grid",
                    gridTemplateColumns: "repeat(4, 1fr)",
                    gap: "4px",
                    marginTop: "6px",
                  }}
                >
                  {(["x", "y", "width", "height"] as const).map((field) => (
                    <label key={field} style={{ fontSize: "11px", color: "var(--muted)" }}>
                      {field.toUpperCase()}
                      <input
                        type="number"
                        step="0.02"
                        min="0"
                        max="1"
                        value={selectionBox[field]}
                        onChange={(e) => {
                          const val = Number.parseFloat(e.target.value);
                          if (Number.isFinite(val)) {
                            props.onChangeProps({
                              manualSelection: clampNormBox({ ...selectionBox, [field]: val }),
                            });
                          }
                        }}
                        style={inputStyle}
                      />
                    </label>
                  ))}
                </div>
              </details>
            </div>
          )}

          {/* Language & Reading Direction */}
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "6px" }}>
            <label style={fieldLabelStyle}>
              Language
              <select
                data-testid="drawer-source-lang"
                value={props.sourceLang}
                onChange={(e) =>
                  props.onChangeProps({ sourceLang: e.target.value as SourceLanguage })
                }
                style={inputStyle}
              >
                <option value="auto">Auto</option>
                <option value="ja">Japanese</option>
                <option value="ko">Korean</option>
                <option value="zh">Chinese</option>
              </select>
            </label>
            <label style={fieldLabelStyle}>
              Direction
              <select
                data-testid="drawer-reading-dir"
                value={props.readingDirection}
                onChange={(e) =>
                  props.onChangeProps({ readingDirection: e.target.value as ReadingDirection })
                }
                style={inputStyle}
              >
                <option value="rtl">Right to left</option>
                <option value="ltr">Left to right</option>
                <option value="vertical-strip">Vertical Strip</option>
              </select>
            </label>
          </div>

          {/* Toggles: SFX, Compare Original, Inspect */}
          <div style={{ display: "flex", gap: "6px", flexWrap: "wrap" }}>
            <label style={fieldLabelStyle}>
              <span>Sound effects</span>
              <select
                data-testid="sfx-preference"
                value={effectiveSfxPreference}
                onChange={(e) => {
                  const nextPref = e.target.value as SfxPreference;
                  props.onChangeProps({
                    sfxPreference: nextPref,
                    showSfx: nextPref !== "preserve",
                  });
                }}
                style={inputStyle}
              >
                <option value="preserve">Keep artwork</option>
                <option value="caption">Caption</option>
                <option value="clean-and-replace">Clean &amp; Replace</option>
              </select>
            </label>
            <button
              type="button"
              data-testid="compare-toggle-btn"
              aria-pressed={props.compareOriginal}
              onClick={() => props.onChangeProps({ compareOriginal: !props.compareOriginal })}
              style={btnSmallStyle}
            >
              {props.compareOriginal ? "Show English" : "Compare"}
            </button>
            <button
              type="button"
              data-testid="hold-compare-btn"
              onPointerDown={() => setHoldCompare(true)}
              onPointerUp={() => setHoldCompare(false)}
              onPointerLeave={() => setHoldCompare(false)}
              onPointerCancel={() => setHoldCompare(false)}
              onBlur={() => setHoldCompare(false)}
              onKeyDown={(event) => {
                if (event.key === " " || event.key === "Enter") setHoldCompare(true);
              }}
              onKeyUp={() => setHoldCompare(false)}
              style={btnSmallStyle}
            >
              Hold for original
            </button>
            <button
              type="button"
              data-testid="inspect-toggle-btn"
              aria-pressed={props.inspectMode}
              onClick={() => props.onChangeProps({ inspectMode: !props.inspectMode })}
              style={{
                ...btnSmallStyle,
                color: props.inspectMode ? "white" : "var(--ink)",
                background: props.inspectMode ? "var(--button-face)" : "var(--stone)",
              }}
            >
              {props.inspectMode ? "Inspect: ON" : "Inspect"}
            </button>
            <button
              type="button"
              data-testid="auto-scroll-toggle-btn"
              aria-pressed={Boolean(props.autoScrollTranslate)}
              onClick={() =>
                props.onChangeProps({ autoScrollTranslate: !props.autoScrollTranslate })
              }
              style={{
                ...btnSmallStyle,
                color: props.autoScrollTranslate ? "white" : "var(--ink)",
                background: props.autoScrollTranslate ? "var(--button-face)" : "var(--stone)",
                borderColor: props.autoScrollTranslate ? "var(--copper)" : "var(--edge)",
              }}
            >
              {props.autoScrollTranslate ? "Auto Scroll: ON" : "Auto Scroll: OFF"}
            </button>
          </div>

          {/* Actions: Translate, Cancel, Visible Capture */}
          <div style={{ display: "flex", gap: "6px", flexWrap: "wrap" }}>
            <button
              type="button"
              data-testid="translate-btn"
              onClick={() => {
                if (props.scope === "region" && firstPage && props.onTranslateRegionSelection) {
                  props.onTranslateRegionSelection({
                    sourceId: firstPage.sourceId,
                    cropBounds: selectionBox,
                  });
                } else props.onTranslate();
              }}
              style={btnPrimaryStyle}
            >
              Translate
            </button>
            <button
              type="button"
              data-testid="cancel-btn"
              onClick={props.onCancel}
              style={{
                ...btnSmallStyle,
                background: "var(--danger-wash)",
                borderColor: "var(--danger)",
              }}
            >
              Cancel
            </button>
            {selectionPixelRect && (
              <button
                type="button"
                data-testid="visible-capture-btn"
                onClick={() => props.onRequestVisibleCapture(selectionPixelRect)}
                style={btnSmallStyle}
              >
                Preview Visible Crop
              </button>
            )}
          </div>

          {/* Progress Status */}
          {props.chapterProgress && props.chapterProgress.total > 0 && (
            <div
              data-testid="chapter-progress"
              role="status"
              aria-live="polite"
              style={{
                fontSize: "12px",
                fontWeight: 600,
                color:
                  props.chapterProgress.status === "completed"
                    ? "var(--ink)"
                    : props.chapterProgress.status === "paused"
                      ? "var(--copper)"
                      : props.chapterProgress.status === "cancelled"
                        ? "var(--danger)"
                        : "var(--copper)",
                background: "var(--paper)",
                padding: "6px 8px",
                borderRadius: "6px",
                border: "1px solid var(--stone)",
              }}
            >
              {props.chapterProgress.message ??
                (props.chapterProgress.status === "running"
                  ? `Translating chapter · ${props.chapterProgress.completed}/${props.chapterProgress.total} panels${
                      props.chapterProgress.pending > 0
                        ? ` · ${props.chapterProgress.pending} pending`
                        : ""
                    }${props.chapterProgress.failed > 0 ? ` · ${props.chapterProgress.failed} failed` : ""}`
                  : props.chapterProgress.status === "completed"
                    ? `${props.chapterProgress.emptyPanels?.length ? "Chapter scanned" : "Chapter ready"} · ${props.chapterProgress.completed}/${props.chapterProgress.total} panels${
                        props.chapterProgress.failed > 0
                          ? ` · ${props.chapterProgress.failed} failed`
                          : ""
                      }`
                    : props.chapterProgress.status === "cancelled"
                      ? `Cancelled · ${props.chapterProgress.completed}/${props.chapterProgress.total} panels`
                      : props.chapterProgress.status === "paused"
                        ? `Paused · ${props.chapterProgress.completed}/${props.chapterProgress.total} panels${
                            props.chapterProgress.failed > 0
                              ? ` · ${props.chapterProgress.failed} failed`
                              : ""
                          }`
                        : `Ready · ${props.chapterProgress.total} panels`)}
              {!!props.chapterProgress.emptyPanels?.length && (
                <div style={{ color: "var(--copper)" }}>
                  {props.chapterProgress.emptyPanels.length}{" "}
                  {props.chapterProgress.emptyPanels.length === 1 ? "panel" : "panels"} with no text
                  detected. Choose a panel, then drag over the text.
                  <div style={{ display: "flex", gap: "4px", flexWrap: "wrap", marginTop: "6px" }}>
                    {props.chapterProgress.emptyPanels.map(({ sourceId, number }) => (
                      <button
                        key={sourceId}
                        type="button"
                        style={btnSmallStyle}
                        onClick={() => {
                          const page = props.pages.find((item) => item.sourceId === sourceId);
                          if (!page) return;
                          page.element.scrollIntoView({ block: "start", behavior: "instant" });
                          props.onChangeProps({ scope: "region" });
                        }}
                      >
                        Panel {number}
                      </button>
                    ))}
                  </div>
                </div>
              )}
              {props.chapterProgress.failed > 0 && props.onRetryFailed && (
                <div style={{ marginTop: "6px" }}>
                  <button
                    type="button"
                    data-testid="retry-failed-btn"
                    onClick={props.onRetryFailed}
                    style={{ ...btnPrimaryStyle, width: "100%", padding: "4px 8px" }}
                  >
                    Retry Failed ({props.chapterProgress.failed})
                  </button>
                </div>
              )}
            </div>
          )}
          <div
            data-testid="overlay-progress"
            role="status"
            aria-live="polite"
            style={{
              fontSize: "12px",
              color: "var(--secondary)",
              background: "var(--paper)",
              padding: "6px 8px",
              borderRadius: "6px",
              border: "1px solid var(--stone)",
            }}
          >
            {props.progress
              ? `Stage: ${props.progress.stage} · ${props.progress.completedRegions}/${props.progress.totalRegions} done · ${props.progress.failedRegions} failed`
              : `Ready on ${props.origin} (${props.pages.length} reader image(s))`}
          </div>

          {/* User-initiated Visible Capture Local Crop Preview */}
          {props.visibleCapturePreview && (
            <div
              data-testid="visible-capture-preview"
              style={{
                background: "var(--paper)",
                border: "1px solid var(--copper)",
                borderRadius: "6px",
                padding: "8px",
                display: "flex",
                flexDirection: "column",
                gap: "6px",
              }}
            >
              <div style={{ fontSize: "12px", fontWeight: 700 }}>
                Local Crop Preview ({props.visibleCapturePreview.width}x
                {props.visibleCapturePreview.height})
              </div>
              <img
                alt="Cropped visible area preview"
                src={`data:image/png;base64,${props.visibleCapturePreview.previewBase64}`}
                style={{ maxWidth: "100%", maxHeight: "140px", objectFit: "contain" }}
              />
              <div style={{ display: "flex", gap: "6px" }}>
                <button
                  type="button"
                  data-testid="confirm-visible-capture-btn"
                  onClick={() => {
                    const capId = props.visibleCapturePreview?.captureId;
                    if (capId) props.onConfirmVisibleCapture(capId);
                  }}
                  style={btnPrimaryStyle}
                >
                  Send Cropped Region
                </button>
                {props.onCancelVisibleCapture && (
                  <button
                    type="button"
                    onClick={props.onCancelVisibleCapture}
                    style={btnSmallStyle}
                  >
                    Discard
                  </button>
                )}
              </div>
            </div>
          )}

          {/* Region Inspector & Edit Controls */}
          {props.inspectMode && selectedRegion && (
            <div
              data-testid="region-inspector"
              style={{
                background: "var(--paper)",
                border: "1px solid var(--line)",
                borderRadius: "6px",
                padding: "8px",
                display: "flex",
                flexDirection: "column",
                gap: "6px",
              }}
            >
              <div style={{ fontSize: "11px", color: "var(--muted)" }}>
                Confidence: <strong>{formatConfidence(selectedRegion.confidence)}</strong> ·
                Provider: <strong>{selectedRegion.providerId ?? "none"}</strong>
              </div>
              <label style={fieldLabelStyle}>
                Source OCR ({selectedRegion.sourceText})
                <textarea
                  data-testid="inspect-ocr-input"
                  rows={2}
                  value={ocrDraft}
                  onInput={(e) => setOcrDraft((e.target as HTMLTextAreaElement).value)}
                  onChange={(e) => setOcrDraft(e.target.value)}
                  style={inputStyle}
                />
              </label>
              <button
                type="button"
                data-testid="apply-ocr-btn"
                onClick={() =>
                  props.onApplyOcrEdit(selectedRegion.sourceId, selectedRegion.id, ocrDraft)
                }
                style={btnSmallStyle}
              >
                Save OCR &amp; Re-translate
              </button>

              <label style={fieldLabelStyle}>
                English Translation
                <textarea
                  data-testid="inspect-english-input"
                  rows={2}
                  value={englishDraft}
                  onInput={(e) => setEnglishDraft((e.target as HTMLTextAreaElement).value)}
                  onChange={(e) => setEnglishDraft(e.target.value)}
                  style={inputStyle}
                />
              </label>
              <div style={{ display: "flex", gap: "6px" }}>
                <button
                  type="button"
                  data-testid="apply-english-btn"
                  onClick={() =>
                    props.onApplyEnglishEdit(
                      selectedRegion.sourceId,
                      selectedRegion.id,
                      englishDraft,
                    )
                  }
                  style={btnPrimaryStyle}
                >
                  Apply English Edit
                </button>
                <button
                  type="button"
                  data-testid="retry-region-btn"
                  onClick={() => props.onRetryRegion(selectedRegion.sourceId, selectedRegion.id)}
                  style={btnSmallStyle}
                >
                  Retry Region
                </button>
              </div>
            </div>
          )}
        </aside>
      )}
    </div>
  );
};

const btnSmallStyle: React.CSSProperties = {
  border: "1px solid var(--line)",
  background: "var(--stone)",
  color: "var(--ink)",
  padding: "6px 9px",
  borderRadius: "8px",
  cursor: "pointer",
  fontSize: "12px",
  fontWeight: 600,
};

const btnPrimaryStyle: React.CSSProperties = {
  ...btnSmallStyle,
  color: "white",
  background: "var(--button-face)",
  borderColor: "var(--button-border)",
  boxShadow: "var(--button-shadow)",
};

const fieldLabelStyle: React.CSSProperties = {
  display: "flex",
  flexDirection: "column",
  gap: "3px",
  fontSize: "11px",
  color: "var(--muted)",
};

const inputStyle: React.CSSProperties = {
  width: "100%",
  background: "var(--stone)",
  color: "var(--ink)",
  border: "1px solid var(--line)",
  borderRadius: "5px",
  padding: "4px 6px",
  fontSize: "12px",
};

export interface MountedShadowOverlay {
  host: HTMLElement;
  shadow: ShadowRoot;
  mountNode: HTMLElement;
  renderElement: (props: OverlayControllerProps) => React.ReactElement;
  destroy: () => void;
}

export function mountOverlayShadowDom(options: {
  stylesheetUrl: string;
  targetParent?: HTMLElement | undefined;
}): MountedShadowOverlay {
  const existing = document.querySelector('[data-manglify-root="true"]');
  if (existing) {
    existing.remove();
  }

  const host = document.createElement("div");
  host.setAttribute("data-manglify-root", "true");
  host.style.cssText =
    "position:fixed;inset:0;z-index:2147483647;pointer-events:none;background:transparent;";

  const shadow = host.attachShadow({ mode: "open" });

  const link = document.createElement("link");
  link.rel = "stylesheet";
  link.href = options.stylesheetUrl;
  shadow.appendChild(link);

  const mountNode = document.createElement("div");
  mountNode.className = "manglify-shadow-mount";
  shadow.appendChild(mountNode);

  const parent = options.targetParent ?? document.body ?? document.documentElement;
  parent.appendChild(host);

  return {
    host,
    shadow,
    mountNode,
    renderElement: (props: OverlayControllerProps) => React.createElement(ManglifyOverlay, props),
    destroy: () => {
      host.remove();
    },
  };
}
