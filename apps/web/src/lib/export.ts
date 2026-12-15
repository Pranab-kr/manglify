import type { Cleaning, EditTypography } from "@manglify/shared/contracts";
import {
  buildPageRenderPlan,
  computeContainedContentRect,
  createCanvasTextMeasurer,
  createFallbackTextMeasurer,
  DEFAULT_SFX_PREFERENCE,
  type PageRenderPlan,
  type RenderPlanRegionInput,
  renderPlanToCanvas,
  type SfxPreference,
  type TextMeasurer,
} from "@manglify/shared/layout";
import { Zip, ZipPassThrough } from "fflate";
import type { LocalPageEntry } from "./archive";

export const DEFAULT_PATCH_TTL_MS = 10 * 60 * 1000;

export type ExportImageFormat = "png" | "webp";
export type ExpiredPatchPolicy = "caption-fallback" | "regenerate-before-export";

export interface StudioExportRegionInput extends RenderPlanRegionInput {
  patchFetchedAt?: number | undefined;
  patchExpired?: boolean | undefined;
  hadTransientPatch?: boolean | undefined;
  cleaningMode?: Cleaning | undefined;
  isAdded?: boolean | undefined;
  typography?: EditTypography | undefined;
}

export interface StudioRenderPlanOptions {
  fontFamily?: string | undefined;
  minFontSizePx?: number | undefined;
  maxFontSizePx?: number | undefined;
  captionFontSizePx?: number | undefined;
  allowSolidFill?: boolean | undefined;
  sfxPreference?: SfxPreference | undefined;
  expiredPatchPolicy?: ExpiredPatchPolicy | undefined;
  now?: number | undefined;
  patchTtlMs?: number | undefined;
}

export interface PageExportFailure {
  pageIndex: number;
  fileName: string;
  error: string;
}

export interface ExportChapterProgress {
  completedPages: number;
  totalPages: number;
  currentFileName: string;
}

export interface ExportChapterResult {
  blob: Blob;
  exportedCount: number;
  totalPages: number;
  failedPages: PageExportFailure[];
  byteLength: number;
}

let sharedMeasureCanvas: HTMLCanvasElement | null = null;

export function createWebTextMeasurer(fontLoaded: boolean): TextMeasurer {
  if (!fontLoaded || typeof document === "undefined") {
    return createFallbackTextMeasurer({ isFontLoaded: false });
  }
  if (!sharedMeasureCanvas) {
    sharedMeasureCanvas = document.createElement("canvas");
  }
  const ctx = sharedMeasureCanvas.getContext("2d");
  if (!ctx) {
    return createFallbackTextMeasurer({ isFontLoaded: false });
  }
  return createCanvasTextMeasurer(ctx, { isFontLoaded: true });
}

export async function waitForBundledFontsReady(): Promise<boolean> {
  if (typeof document === "undefined" || !("fonts" in document)) {
    return false;
  }
  try {
    await document.fonts.ready;
    return document.fonts.check('600 16px "Comic Neue"') || document.fonts.size > 0;
  } catch {
    return false;
  }
}

export function isRegionPatchExpired(
  region: Pick<
    StudioExportRegionInput,
    "transientPatch" | "patchFetchedAt" | "patchExpired" | "hadTransientPatch"
  >,
  now = Date.now(),
  ttlMs = DEFAULT_PATCH_TTL_MS,
): boolean {
  if (region.patchExpired) {
    return true;
  }
  if (region.hadTransientPatch && !region.transientPatch) {
    return true;
  }
  if (region.transientPatch && region.patchFetchedAt !== undefined) {
    return now - region.patchFetchedAt > ttlMs;
  }
  return false;
}

export function buildStudioPageRenderPlan(params: {
  sourceId: string;
  generation: number;
  sourceSize: { width: number; height: number };
  containerSize: { width: number; height: number };
  regions: readonly StudioExportRegionInput[];
  measurer: TextMeasurer;
  showSfx?: boolean | undefined;
  sfxPreference?: SfxPreference | undefined;
  options?: StudioRenderPlanOptions | undefined;
}): PageRenderPlan {
  const {
    sourceId,
    generation,
    sourceSize,
    containerSize,
    regions,
    measurer,
    showSfx,
    sfxPreference,
    options = {},
  } = params;

  const now = options.now ?? Date.now();
  const ttlMs = options.patchTtlMs ?? DEFAULT_PATCH_TTL_MS;
  const resolvedSfxPreference: SfxPreference =
    options.sfxPreference ??
    sfxPreference ??
    (showSfx === true ? "caption" : DEFAULT_SFX_PREFERENCE);

  const contentRect = computeContainedContentRect(
    containerSize.width,
    containerSize.height,
    sourceSize.width,
    sourceSize.height,
  );

  const effectiveRegions: RenderPlanRegionInput[] = regions.map((region) => {
    const expired = isRegionPatchExpired(region, now, ttlMs);
    if (expired) {
      // Always fall back to non-destructive caption while a patch is expired until regenerated
      return {
        ...region,
        innerBox: undefined,
        fillHex: undefined,
        transientPatch: undefined,
      };
    }
    return region;
  });

  return buildPageRenderPlan({
    sourceId,
    generation,
    sourceSize,
    contentRect,
    regions: effectiveRegions,
    measurer,
    options: {
      fontFamily: options.fontFamily,
      minFontSizePx: options.minFontSizePx,
      maxFontSizePx: options.maxFontSizePx,
      captionFontSizePx: options.captionFontSizePx,
      allowSolidFill: options.allowSolidFill,
      sfxPreference: resolvedSfxPreference,
    },
  });
}

async function decodeDrawableImage(
  bytes: Uint8Array,
  mimeType: string,
): Promise<{
  image: HTMLImageElement;
  cleanup: () => void;
}> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const url = URL.createObjectURL(new Blob([copy], { type: mimeType }));
  try {
    const image = await new Promise<HTMLImageElement>((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error("Failed to decode image for Canvas rendering."));
      img.src = url;
    });
    return {
      image,
      cleanup: () => {
        image.src = "";
        URL.revokeObjectURL(url);
      },
    };
  } catch (err) {
    URL.revokeObjectURL(url);
    throw err;
  }
}

async function decodeTransientPatchImage(webpBase64: string): Promise<{
  image: HTMLImageElement;
  cleanup: () => void;
}> {
  const binary = globalThis.atob(webpBase64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return await decodeDrawableImage(bytes, "image/webp");
}

export async function exportPageToBlob(params: {
  entry: LocalPageEntry;
  regions: readonly StudioExportRegionInput[];
  format: ExportImageFormat;
  showSfx?: boolean | undefined;
  sfxPreference?: SfxPreference | undefined;
  expiredPatchPolicy?: ExpiredPatchPolicy | undefined;
  quality?: number | undefined;
  signal?: AbortSignal | undefined;
}): Promise<{ blob: Blob; bytes: Uint8Array; plan: PageRenderPlan }> {
  const {
    entry,
    regions,
    format,
    showSfx,
    sfxPreference,
    expiredPatchPolicy = "caption-fallback",
    quality = 0.92,
    signal,
  } = params;

  if (signal?.aborted) {
    throw new DOMException("Export cancelled.", "AbortError");
  }

  const fontsReady = await waitForBundledFontsReady();
  if (signal?.aborted) {
    throw new DOMException("Export cancelled.", "AbortError");
  }

  const measurer = createWebTextMeasurer(fontsReady);
  const plan = buildStudioPageRenderPlan({
    sourceId: entry.sourceId,
    generation: 1,
    sourceSize: { width: entry.width, height: entry.height },
    containerSize: { width: entry.width, height: entry.height },
    regions,
    measurer,
    showSfx,
    sfxPreference,
    options: { expiredPatchPolicy },
  });

  const { image, cleanup } = await decodeDrawableImage(entry.bytes, entry.mimeType);
  const canvas = document.createElement("canvas");
  canvas.width = entry.width;
  canvas.height = entry.height;

  const patchCleanups: Array<() => void> = [];
  try {
    if (signal?.aborted) {
      throw new DOMException("Export cancelled.", "AbortError");
    }
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      throw new Error(`Unable to acquire 2D canvas context for "${entry.fileName}".`);
    }
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(image, 0, 0, canvas.width, canvas.height);

    const patchImages = new Map<string, CanvasImageSource>();
    for (const item of plan.items) {
      if (item.renderOverlay && item.transientPatch) {
        const decoded = await decodeTransientPatchImage(item.transientPatch.webpBase64);
        patchCleanups.push(decoded.cleanup);
        patchImages.set(item.id, decoded.image);
      }
    }

    renderPlanToCanvas(ctx, plan, patchImages);

    const mime = format === "webp" ? "image/webp" : "image/png";
    const blob = await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(
        (res) => {
          if (res) {
            resolve(res);
          } else {
            reject(new Error(`Canvas failed to encode "${entry.fileName}" as ${mime}.`));
          }
        },
        mime,
        format === "webp" ? quality : 1,
      );
    });

    if (signal?.aborted) {
      throw new DOMException("Export cancelled.", "AbortError");
    }

    const bytes = new Uint8Array(await blob.arrayBuffer());
    return { blob, bytes, plan };
  } finally {
    for (const disposePatch of patchCleanups) {
      disposePatch();
    }
    cleanup();
    // Release canvas backing store immediately to bound memory during multi-page export
    canvas.width = 0;
    canvas.height = 0;
  }
}

function replaceExt(displayPath: string, format: ExportImageFormat): string {
  const cleaned = displayPath.replace(/^\/+/, "");
  const dotIdx = cleaned.lastIndexOf(".");
  const stem = dotIdx > 0 ? cleaned.slice(0, dotIdx) : cleaned;
  return `${stem}.${format}`;
}

export async function exportChapterToCbz(params: {
  pages: readonly {
    entry: LocalPageEntry;
    regions: readonly StudioExportRegionInput[];
  }[];
  format: ExportImageFormat;
  showSfx?: boolean | undefined;
  sfxPreference?: SfxPreference | undefined;
  expiredPatchPolicy?: ExpiredPatchPolicy | undefined;
  quality?: number | undefined;
  signal?: AbortSignal | undefined;
  onProgress?: ((progress: ExportChapterProgress) => void) | undefined;
}): Promise<ExportChapterResult> {
  const {
    pages,
    format,
    showSfx,
    sfxPreference,
    expiredPatchPolicy = "caption-fallback",
    quality = 0.92,
    signal,
    onProgress,
  } = params;

  if (signal?.aborted) {
    throw new DOMException("CBZ export cancelled.", "AbortError");
  }

  const zipChunks: Uint8Array[] = [];
  let zipError: Error | null = null;
  let zipEnded = false;

  const zip = new Zip((err, data, final) => {
    if (err) {
      zipError = err;
      return;
    }
    if (data.byteLength > 0) {
      zipChunks.push(data);
    }
    if (final) {
      zipEnded = true;
    }
  });

  const failedPages: PageExportFailure[] = [];
  let exportedCount = 0;
  const usedNames = new Set<string>();

  try {
    for (let i = 0; i < pages.length; i += 1) {
      if (signal?.aborted) {
        throw new DOMException("CBZ export cancelled.", "AbortError");
      }
      const page = pages[i];
      if (!page) continue;

      onProgress?.({
        completedPages: i,
        totalPages: pages.length,
        currentFileName: page.entry.fileName,
      });
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      if (signal?.aborted) {
        throw new DOMException("CBZ export cancelled.", "AbortError");
      }

      try {
        const rendered = await exportPageToBlob({
          entry: page.entry,
          regions: page.regions,
          format,
          showSfx,
          sfxPreference,
          expiredPatchPolicy,
          quality,
          signal,
        });

        let outName = replaceExt(page.entry.displayPath, format);
        if (usedNames.has(outName)) {
          outName = `${String(i + 1).padStart(4, "0")}_${outName}`;
        }
        usedNames.add(outName);

        const streamEntry = new ZipPassThrough(outName);
        zip.add(streamEntry);
        streamEntry.push(rendered.bytes, true);
        exportedCount += 1;
      } catch (err) {
        if (signal?.aborted || (err instanceof DOMException && err.name === "AbortError")) {
          throw err;
        }
        failedPages.push({
          pageIndex: i,
          fileName: page.entry.fileName,
          error: err instanceof Error ? err.message : "Failed to render page.",
        });
      }
    }

    if (signal?.aborted) {
      throw new DOMException("CBZ export cancelled.", "AbortError");
    }

    zip.end();
    if (zipError) {
      throw zipError;
    }
    if (!zipEnded) {
      throw new Error("CBZ archive stream did not finalize cleanly.");
    }

    const blobParts = zipChunks.map((c) => {
      const copy = new Uint8Array(c.byteLength);
      copy.set(c);
      return copy;
    });
    const blob = new Blob(blobParts, { type: "application/vnd.comicbook+zip" });
    onProgress?.({
      completedPages: pages.length,
      totalPages: pages.length,
      currentFileName: "",
    });

    return {
      blob,
      exportedCount,
      totalPages: pages.length,
      failedPages,
      byteLength: blob.size,
    };
  } catch (err) {
    // Immediately release buffered archive chunks on cancel or failure
    zipChunks.length = 0;
    throw err;
  }
}
