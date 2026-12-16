"use client";

import type { Box } from "@manglify/shared/contracts";
import {
  computeContainedContentRect,
  DEFAULT_SFX_PREFERENCE,
  type PageRenderPlan,
  type SfxPreference,
} from "@manglify/shared/layout";
import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  buildStudioPageRenderPlan,
  createWebTextMeasurer,
  type ExpiredPatchPolicy,
} from "@/lib/export";
import type { WebPageState } from "@/lib/reader-pipeline";

export interface PageStageProps {
  page: WebPageState;
  pageIndex: number;
  objectUrl: string | undefined;
  fontLoaded: boolean;
  showSfx: boolean;
  sfxPreference?: SfxPreference | undefined;
  compareOriginal: boolean;
  selectedRegionId: string | null;
  cropMode: boolean;
  cropBounds: Box | null;
  expiredPatchPolicy: ExpiredPatchPolicy;
  stripMode?: boolean;
  onSelectRegion: (regionId: string) => void;
  onChangeCropBounds?: (bounds: Box) => void;
  onPlanComputed?: (pageIndex: number, plan: PageRenderPlan) => void;
}

export function PageStage({
  page,
  pageIndex,
  objectUrl,
  fontLoaded,
  showSfx,
  sfxPreference,
  compareOriginal,
  selectedRegionId,
  cropMode,
  cropBounds,
  expiredPatchPolicy,
  stripMode = false,
  onSelectRegion,
  onChangeCropBounds,
  onPlanComputed,
}: PageStageProps) {
  const stageRef = useRef<HTMLDivElement | null>(null);
  const dragStartRef = useRef<{ x: number; y: number } | null>(null);
  const [stageSize, setStageSize] = useState<{ width: number; height: number }>(() => ({
    width: Math.min(860, page.entry.width),
    height: Math.round(Math.min(860, page.entry.width) * (page.entry.height / page.entry.width)),
  }));

  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;

    const updateSize = () => {
      const rect = el.getBoundingClientRect();
      if (rect.width > 10 && rect.height > 10) {
        setStageSize({ width: rect.width, height: rect.height });
      }
    };

    updateSize();
    if (typeof ResizeObserver !== "undefined") {
      const ro = new ResizeObserver(updateSize);
      ro.observe(el);
      return () => ro.disconnect();
    }
    return undefined;
  }, []);

  const resolvedSfxPreference: SfxPreference =
    sfxPreference ?? (showSfx ? "caption" : DEFAULT_SFX_PREFERENCE);

  const plan = useMemo(() => {
    const measurer = createWebTextMeasurer(fontLoaded);
    return buildStudioPageRenderPlan({
      sourceId: page.entry.sourceId,
      generation: page.generation,
      sourceSize: { width: page.entry.width, height: page.entry.height },
      containerSize: stageSize,
      regions: page.regions,
      measurer,
      sfxPreference: resolvedSfxPreference,
      options: { expiredPatchPolicy },
    });
  }, [
    expiredPatchPolicy,
    fontLoaded,
    page.entry.height,
    page.entry.sourceId,
    page.entry.width,
    page.generation,
    page.regions,
    resolvedSfxPreference,
    stageSize,
  ]);

  useEffect(() => {
    onPlanComputed?.(pageIndex, plan);
  }, [onPlanComputed, pageIndex, plan]);

  const contentRect = useMemo(
    () =>
      computeContainedContentRect(
        stageSize.width,
        stageSize.height,
        page.entry.width,
        page.entry.height,
      ),
    [page.entry.height, page.entry.width, stageSize.height, stageSize.width],
  );

  const aspectRatio = `${page.entry.width} / ${page.entry.height}`;

  const toNormPoint = (clientX: number, clientY: number) => {
    const el = stageRef.current;
    if (!el) return { x: 0, y: 0 };
    const rect = el.getBoundingClientRect();
    const cr = computeContainedContentRect(
      rect.width,
      rect.height,
      page.entry.width,
      page.entry.height,
    );
    const x = Math.max(0, Math.min(1, (clientX - rect.left - cr.x) / Math.max(1, cr.width)));
    const y = Math.max(0, Math.min(1, (clientY - rect.top - cr.y) / Math.max(1, cr.height)));
    return { x, y };
  };

  return (
    <div
      ref={stageRef}
      data-testid={`page-stage-${pageIndex}`}
      data-source-id={page.entry.sourceId}
      data-source-digest={page.entry.sourceDigest}
      className={`relative select-none overflow-hidden bg-slate-900 ${
        stripMode ? "w-full" : "mx-auto w-full max-w-[860px] rounded-lg border border-slate-800"
      }`}
      style={{
        aspectRatio,
        maxHeight: stripMode ? undefined : "80vh",
      }}
      onPointerDown={(ev) => {
        if (!cropMode || !onChangeCropBounds) return;
        if ((ev.target as HTMLElement).closest("[data-region-id]")) return;
        const pt = toNormPoint(ev.clientX, ev.clientY);
        dragStartRef.current = pt;
        ev.currentTarget.setPointerCapture(ev.pointerId);
      }}
      onPointerMove={(ev) => {
        if (!dragStartRef.current || !onChangeCropBounds) return;
        const curr = toNormPoint(ev.clientX, ev.clientY);
        const start = dragStartRef.current;
        const x = Math.min(start.x, curr.x);
        const y = Math.min(start.y, curr.y);
        const width = Math.max(0.02, Math.abs(curr.x - start.x));
        const height = Math.max(0.02, Math.abs(curr.y - start.y));
        onChangeCropBounds({
          x,
          y,
          width: Math.min(width, 1 - x),
          height: Math.min(height, 1 - y),
        });
      }}
      onPointerUp={() => {
        dragStartRef.current = null;
      }}
    >
      {objectUrl ? (
        // biome-ignore lint/performance/noImgElement: Local blob object URLs require exact contained img layout for overlay parity.
        <img
          src={objectUrl}
          alt={page.entry.displayPath}
          draggable={false}
          className="pointer-events-none block h-full w-full object-contain"
        />
      ) : (
        <div className="flex h-full w-full items-center justify-center text-xs text-slate-400">
          Page queued outside decode window ({page.entry.displayPath})
        </div>
      )}

      {/* Overlay Layer */}
      <div
        data-testid={`overlay-layer-${pageIndex}`}
        data-comparing={String(compareOriginal)}
        className={`absolute inset-0 transition-opacity duration-75 ${
          compareOriginal ? "pointer-events-none opacity-0" : "opacity-100"
        }`}
      >
        {plan.items.map((item) => {
          if (!item.renderOverlay) {
            return (
              <button
                key={item.id}
                type="button"
                data-region-id={item.id}
                data-status={item.status}
                data-mode="none"
                title={`Original preserved (${item.status})`}
                onClick={() => onSelectRegion(item.id)}
                className={`absolute rounded border-2 border-dashed ${
                  selectedRegionId === item.id
                    ? "border-amber-400 bg-amber-500/15"
                    : "border-rose-400/70 bg-rose-500/10"
                }`}
                style={{
                  left: `${item.textBoxPx.x}px`,
                  top: `${item.textBoxPx.y}px`,
                  width: `${item.textBoxPx.width}px`,
                  height: `${item.textBoxPx.height}px`,
                }}
              />
            );
          }

          const clipped = Boolean(item.clipRectPx);
          const left = item.clipRectPx ? item.clipRectPx.x : item.boxPx.x;
          const top = item.clipRectPx ? item.clipRectPx.y : item.boxPx.y;
          const width = item.clipRectPx ? item.clipRectPx.width : item.boxPx.width;
          const height = item.clipRectPx ? item.clipRectPx.height : item.boxPx.height;

          const totalTextH = item.lines.length * item.lineHeightPx;
          const unclippedStartY = Math.max(0, (item.textAreaPx.height - totalTextH) / 2);
          const textOffsetX = item.textAreaPx.x - left;
          const textOffsetY = item.textAreaPx.y + unclippedStartY - top;

          const srcBoxX = (item.boxPx.x - contentRect.x) / contentRect.scale;
          const srcBoxY = (item.boxPx.y - contentRect.y) / contentRect.scale;
          const srcBoxW = item.boxPx.width / contentRect.scale;
          const srcBoxH = item.boxPx.height / contentRect.scale;

          return (
            <React.Fragment key={item.id}>
              {item.transientPatch && (
                // biome-ignore lint/performance/noImgElement: Transient in-memory WebP inpaint data URL must render synchronously over page geometry.
                <img
                  data-testid="stage-region-patch"
                  alt=""
                  src={`data:image/webp;base64,${item.transientPatch.webpBase64}`}
                  className="pointer-events-none absolute"
                  style={{
                    left: `${item.transientPatch.boundsPx.x}px`,
                    top: `${item.transientPatch.boundsPx.y}px`,
                    width: `${item.transientPatch.boundsPx.width}px`,
                    height: `${item.transientPatch.boundsPx.height}px`,
                  }}
                />
              )}
              {item.mode === "bubble" && item.fillHex && !item.transientPatch && (
                <div
                  aria-hidden="true"
                  className="pointer-events-none absolute"
                  style={{
                    left: `${item.textBoxPx.x}px`,
                    top: `${item.textBoxPx.y}px`,
                    width: `${item.textBoxPx.width}px`,
                    height: `${item.textBoxPx.height}px`,
                    backgroundColor: item.fillHex,
                    borderRadius: "6px",
                  }}
                />
              )}
              <button
                type="button"
                data-region-id={item.id}
                data-mode={item.mode}
                data-status={item.status}
                data-clipped={String(clipped)}
                data-seam-logical-id={item.seamLogicalId ?? ""}
                data-metrics-source={item.metricsSource}
                data-src-box-x={srcBoxX.toFixed(3)}
                data-src-box-y={srcBoxY.toFixed(3)}
                data-src-box-w={srcBoxW.toFixed(3)}
                data-src-box-h={srcBoxH.toFixed(3)}
                onClick={() => onSelectRegion(item.id)}
                title={item.expandable && item.translatedText ? item.translatedText : undefined}
                className={`absolute appearance-none overflow-hidden border-0 p-0 text-left focus:outline-none ${
                  selectedRegionId === item.id ? "ring-1 ring-sky-400/75" : ""
                }`}
                style={{
                  left: `${left}px`,
                  top: `${top}px`,
                  width: `${width}px`,
                  height: `${height}px`,
                  backgroundColor: item.transientPatch
                    ? "transparent"
                    : item.mode === "bubble" && item.fillHex
                      ? item.fillHex
                      : "rgba(15, 23, 42, 0.88)",
                  borderRadius:
                    item.mode === "caption" ? `${Math.min(8, height / 4)}px` : undefined,
                  color: item.inkHex,
                  fontFamily: item.fontFamily,
                  fontWeight: 600,
                  fontSize: `${item.fontSizePx}px`,
                  lineHeight: `${item.lineHeightPx}px`,
                  textAlign: item.align,
                }}
              >
                <span
                  style={{
                    position: "absolute",
                    left: `${textOffsetX}px`,
                    top: `${textOffsetY}px`,
                    width: `${item.textAreaPx.width}px`,
                    display: "block",
                  }}
                >
                  {(() => {
                    const counts = new Map<string, number>();
                    return item.lines.map((line, lineIdx) => {
                      const seen = (counts.get(line) ?? 0) + 1;
                      counts.set(line, seen);
                      return (
                        <React.Fragment key={`${item.id}-${line}-${seen}`}>
                          {lineIdx > 0 ? "\n" : null}
                          <span className="block whitespace-pre">{line}</span>
                        </React.Fragment>
                      );
                    });
                  })()}
                </span>
              </button>
            </React.Fragment>
          );
        })}
      </div>

      {/* Crop Selection Box */}
      {cropMode && cropBounds && (
        <div
          data-testid={`crop-box-${pageIndex}`}
          className="pointer-events-none absolute border-2 border-sky-400 bg-sky-500/15"
          style={{
            left: `${contentRect.x + cropBounds.x * contentRect.width}px`,
            top: `${contentRect.y + cropBounds.y * contentRect.height}px`,
            width: `${cropBounds.width * contentRect.width}px`,
            height: `${cropBounds.height * contentRect.height}px`,
          }}
        />
      )}
    </div>
  );
}
