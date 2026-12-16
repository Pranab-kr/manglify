import type { PixelBox } from "@manglify/shared/contracts";
import { type ContentRectResult, computeContainedContentRect } from "@manglify/shared/layout";
import type { RegisteredImageDescriptor } from "./protocol.js";

export interface CandidateFilterOptions {
  minWidth?: number | undefined;
  minHeight?: number | undefined;
  minArea?: number | undefined;
}

const DEFAULT_MIN_WIDTH = 180;
const DEFAULT_MIN_HEIGHT = 80;
const DEFAULT_MIN_AREA = 28_000;
const NON_READER_ANCESTOR_SELECTOR =
  "header, nav, footer, button, [role='navigation'], [role='banner']";
const NON_READER_TOKEN_RE =
  /(?:^|[\s_-])(avatar|icon|emoji|badge|favicon|logo|spinner|thumb)(?:$|[\s_-])/i;
const BANNER_AD_TOKEN_RE =
  /(?:^|[\s_./-])(banner|advert|ads|sponsor|promo|affiliate|popup)(?:$|[\s_./-])/i;
const PLACEHOLDER_URL_RE =
  /(?:^data:image\/(?:svg\+xml|gif)[;,]|^data:image\/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB|\/(?:loading|load|lazy|spinner|placeholder|blank|spacer|transparent|pixel|1x1)(?:[._-][a-z0-9]*)?\.(?:gif|png|jpg|jpeg|webp|svg)(?:[?#]|$))/i;

function isPlaceholderImageUrl(url: string): boolean {
  return PLACEHOLDER_URL_RE.test(url.trim().toLowerCase());
}

function getElementDimensions(el: Element): {
  renderedWidth: number;
  renderedHeight: number;
  naturalWidth: number;
  naturalHeight: number;
  rect: PixelBox;
} {
  const domRect = el.getBoundingClientRect();
  const renderedWidth = domRect.width || Number((el as HTMLElement).getAttribute("width")) || 0;
  const renderedHeight = domRect.height || Number((el as HTMLElement).getAttribute("height")) || 0;

  let naturalWidth = renderedWidth;
  let naturalHeight = renderedHeight;
  if (el instanceof HTMLImageElement) {
    naturalWidth = el.naturalWidth || renderedWidth;
    naturalHeight = el.naturalHeight || renderedHeight;
  } else if (el instanceof HTMLCanvasElement) {
    naturalWidth = el.width || renderedWidth;
    naturalHeight = el.height || renderedHeight;
  }

  return {
    renderedWidth,
    renderedHeight,
    naturalWidth,
    naturalHeight,
    rect: {
      x: domRect.left,
      y: domRect.top,
      width: renderedWidth,
      height: renderedHeight,
    },
  };
}

export function resolveImageSourceUrl(el: HTMLImageElement | HTMLCanvasElement): string | null {
  if (el instanceof HTMLCanvasElement) {
    return `${globalThis.location?.origin ?? "http://localhost"}/#canvas`;
  }

  const lazyAttrs = [
    el.getAttribute("data-src"),
    el.getAttribute("data-lazy-src"),
    el.getAttribute("data-original"),
    el.getAttribute("data-url"),
  ];
  const srcAttrs = [el.currentSrc, el.getAttribute("src")];
  const srcRaw = (el.currentSrc || el.getAttribute("src") || "").trim();
  const preferLazyFirst =
    !srcRaw ||
    srcRaw.startsWith("data:image/") ||
    isPlaceholderImageUrl(srcRaw) ||
    el.naturalWidth === 0;
  const candidates = preferLazyFirst ? [...lazyAttrs, ...srcAttrs] : [...srcAttrs, ...lazyAttrs];

  let fallbackDataUrl: string | null = null;
  let fallbackPlaceholder: string | null = null;
  const base = globalThis.location?.href || "http://localhost/";

  for (const candidate of candidates) {
    const trimmed = candidate?.trim();
    if (!trimmed) {
      continue;
    }
    try {
      const resolved = new URL(trimmed, base).toString();
      if (isPlaceholderImageUrl(resolved)) {
        fallbackPlaceholder ??= resolved;
        continue;
      }
      if (resolved.startsWith("http://") || resolved.startsWith("https://")) {
        return resolved;
      }
      if (resolved.startsWith("data:image/")) {
        fallbackDataUrl ??= resolved;
      }
    } catch {}
  }
  return fallbackDataUrl ?? fallbackPlaceholder;
}

export function isReaderCandidate(el: Element, options: CandidateFilterOptions = {}): boolean {
  if (!(el instanceof HTMLImageElement) && !(el instanceof HTMLCanvasElement)) {
    return false;
  }
  if (el.getAttribute("aria-hidden") === "true") {
    return false;
  }
  if (el.closest(NON_READER_ANCESTOR_SELECTOR)) {
    return false;
  }

  const style = globalThis.getComputedStyle ? globalThis.getComputedStyle(el) : null;
  if (style) {
    if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") {
      return false;
    }
  }

  const url = resolveImageSourceUrl(el);
  if (el instanceof HTMLImageElement) {
    if (!url) {
      return false;
    }
    const lowerUrl = url.toLowerCase();
    if (
      lowerUrl.endsWith(".svg") ||
      lowerUrl.startsWith("data:image/svg+xml") ||
      isPlaceholderImageUrl(lowerUrl)
    ) {
      return false;
    }
  }

  const minWidth = options.minWidth ?? DEFAULT_MIN_WIDTH;
  const minHeight = options.minHeight ?? DEFAULT_MIN_HEIGHT;
  const minArea = options.minArea ?? DEFAULT_MIN_AREA;
  const dims = getElementDimensions(el);

  const width = Math.max(dims.renderedWidth, dims.naturalWidth);
  const height = Math.max(dims.renderedHeight, dims.naturalHeight);
  if (width < minWidth || height < minHeight) {
    return false;
  }
  if (width * height < minArea) {
    return false;
  }

  const hintText = `${el.className ?? ""} ${el.getAttribute("alt") ?? ""} ${el.id ?? ""}`;
  if (NON_READER_TOKEN_RE.test(hintText) && Math.max(width, height) < 320) {
    return false;
  }

  // Skip wide thin promotional/banner ads (e.g. 728x200 site ads above a chapter)
  const isWideThinBanner = width > height * 2.1 && height < 320;
  if (isWideThinBanner) {
    const insideLink = Boolean(el.closest("a[href]"));
    if (insideLink || BANNER_AD_TOKEN_RE.test(`${hintText} ${url ?? ""}`)) {
      return false;
    }
  }

  return true;
}

/**
 * Select the reader image(s) currently visible in the viewport for "This Page" translation.
 * On single-page readers this picks the active page; on vertical manhwa strips it translates
 * the visible panel images on screen instead of always re-translating image #0 at the top.
 */
export function selectViewportReaderTargets(
  descriptors: readonly RegisteredImageDescriptor[],
  getElement: (id: string) => HTMLElement | undefined,
  viewportHeight = typeof window !== "undefined" ? window.innerHeight || 0 : 0,
): RegisteredImageDescriptor[] {
  if (descriptors.length <= 1 || viewportHeight <= 0) {
    return descriptors.slice(0, 1);
  }

  const visible: RegisteredImageDescriptor[] = [];
  let nearest: { desc: RegisteredImageDescriptor; dist: number } | null = null;
  const viewMid = viewportHeight / 2;

  for (const desc of descriptors) {
    const el = getElement(desc.id);
    const rect = el ? el.getBoundingClientRect() : null;
    const top = rect ? rect.top : desc.rect.y;
    const height = rect && rect.height > 0 ? rect.height : desc.rect.height;
    const bottom = top + height;

    if (height > 0 && bottom > 24 && top < viewportHeight - 24) {
      visible.push(desc);
    }

    const center = top + height / 2;
    const dist = Math.abs(center - viewMid);
    if (!nearest || dist < nearest.dist) {
      nearest = { desc, dist };
    }
  }

  if (visible.length > 0) {
    // Cap per-click visible target list cleanly at 4 stacked strip images
    return visible.slice(0, 4);
  }
  return nearest ? [nearest.desc] : descriptors.slice(0, 1);
}

export interface AutoScrollTargetState {
  translatedIds: ReadonlySet<string>;
  failedIds: ReadonlySet<string>;
  inFlightId?: string | null | undefined;
  inFlightIds?: ReadonlySet<string> | undefined;
}

function isHandledPanelId(id: string, state: AutoScrollTargetState): boolean {
  return (
    state.translatedIds.has(id) ||
    state.failedIds.has(id) ||
    state.inFlightId === id ||
    Boolean(state.inFlightIds?.has(id))
  );
}

export function isDescriptorVisible(
  desc: RegisteredImageDescriptor,
  el: HTMLElement | undefined,
  viewportHeight = typeof window !== "undefined" ? window.innerHeight || 0 : 0,
): boolean {
  const vh = viewportHeight > 0 ? viewportHeight : 900;
  const rect = el ? el.getBoundingClientRect() : null;
  const top = rect ? rect.top : desc.rect.y;
  const height = rect && rect.height > 0 ? rect.height : desc.rect.height;
  return height > 0 && top + height > 24 && top < vh - 24;
}

/**
 * Pick up to `maxCount` untranslated panels across the entire chapter, prioritizing:
 * 1. Currently visible panels (top-to-bottom reading order)
 * 2. Immediate lookahead panels right below the viewport (within 2.5x viewport height)
 * 3. Missed/scrolled-past panels above the viewport (closest to viewport first)
 * 4. Remaining far-offscreen panels below the viewport (top-to-bottom)
 */
export function selectNextChapterTargets(
  descriptors: readonly RegisteredImageDescriptor[],
  getElement: (id: string) => HTMLElement | undefined,
  state: AutoScrollTargetState,
  viewportHeight = typeof window !== "undefined" ? window.innerHeight || 0 : 0,
  maxCount = 1,
): RegisteredImageDescriptor[] {
  if (descriptors.length === 0 || maxCount <= 0) {
    return [];
  }

  const vh = viewportHeight > 0 ? viewportHeight : 900;
  const nearBelowLimit = vh * 4.5;
  const visible: Array<{ desc: RegisteredImageDescriptor; top: number }> = [];
  const nearBelow: Array<{ desc: RegisteredImageDescriptor; top: number }> = [];
  const above: Array<{ desc: RegisteredImageDescriptor; dist: number }> = [];
  const farBelow: Array<{ desc: RegisteredImageDescriptor; top: number }> = [];

  for (const desc of descriptors) {
    if (isHandledPanelId(desc.id, state)) {
      continue;
    }
    const el = getElement(desc.id);
    const rect = el ? el.getBoundingClientRect() : null;
    const top = rect ? rect.top : desc.rect.y;
    const height = rect && rect.height > 0 ? rect.height : desc.rect.height;
    const bottom = top + height;
    if (height <= 0) {
      continue;
    }

    if (bottom > 24 && top < vh - 24) {
      visible.push({ desc, top });
    } else if (top >= vh - 24 && top < nearBelowLimit) {
      nearBelow.push({ desc, top });
    } else if (bottom <= 24) {
      above.push({ desc, dist: Math.abs(bottom) });
    } else {
      farBelow.push({ desc, top });
    }
  }

  visible.sort((a, b) => a.top - b.top);
  nearBelow.sort((a, b) => a.top - b.top);
  above.sort((a, b) => a.dist - b.dist);
  farBelow.sort((a, b) => a.top - b.top);

  const ordered: RegisteredImageDescriptor[] = [
    ...visible.map((v) => v.desc),
    ...nearBelow.map((v) => v.desc),
    ...above.map((v) => v.desc),
    ...farBelow.map((v) => v.desc),
  ];
  return ordered.slice(0, maxCount);
}

/**
 * Pick the next single untranslated panel for auto-translate-on-scroll:
 * 1. Currently visible untranslated panel (top-to-bottom reading order).
 * 2. The single immediate next panel below the viewport (within 1x viewport height below the fold)
 *    so the next panel is ready before the reader finishes scrolling to it, without running ahead
 *    into the rest of the chapter.
 */
export function selectNextAutoScrollTarget(
  descriptors: readonly RegisteredImageDescriptor[],
  getElement: (id: string) => HTMLElement | undefined,
  state: AutoScrollTargetState,
  viewportHeight = typeof window !== "undefined" ? window.innerHeight || 0 : 0,
): RegisteredImageDescriptor | null {
  if (descriptors.length === 0) {
    return null;
  }

  const vh = viewportHeight > 0 ? viewportHeight : 900;
  const lookaheadBottom = vh * 2;

  const visibleCandidates: Array<{ desc: RegisteredImageDescriptor; top: number }> = [];
  const belowFold: Array<{ desc: RegisteredImageDescriptor; top: number }> = [];

  for (const desc of descriptors) {
    const el = getElement(desc.id);
    const rect = el ? el.getBoundingClientRect() : null;
    const top = rect ? rect.top : desc.rect.y;
    const height = rect && rect.height > 0 ? rect.height : desc.rect.height;
    const bottom = top + height;
    if (height <= 0) {
      continue;
    }

    if (bottom > 24 && top < vh - 24) {
      if (!isHandledPanelId(desc.id, state)) {
        visibleCandidates.push({ desc, top });
      }
    } else if (top >= vh - 24 && top < lookaheadBottom) {
      belowFold.push({ desc, top });
    }
  }

  if (visibleCandidates.length > 0) {
    visibleCandidates.sort((a, b) => a.top - b.top);
    return visibleCandidates[0]?.desc ?? null;
  }

  if (belowFold.length > 0) {
    belowFold.sort((a, b) => a.top - b.top);
    const immediateNext = belowFold[0]?.desc;
    if (immediateNext && !isHandledPanelId(immediateNext.id, state)) {
      return immediateNext;
    }
  }

  return null;
}

export function computeElementContentRect(el: HTMLElement): ContentRectResult {
  const domRect = el.getBoundingClientRect();
  const style = globalThis.getComputedStyle ? globalThis.getComputedStyle(el) : null;
  const padLeft = style ? Number.parseFloat(style.paddingLeft) || 0 : 0;
  const padRight = style ? Number.parseFloat(style.paddingRight) || 0 : 0;
  const padTop = style ? Number.parseFloat(style.paddingTop) || 0 : 0;
  const padBottom = style ? Number.parseFloat(style.paddingBottom) || 0 : 0;
  const borderLeft = style ? Number.parseFloat(style.borderLeftWidth) || 0 : 0;
  const borderRight = style ? Number.parseFloat(style.borderRightWidth) || 0 : 0;
  const borderTop = style ? Number.parseFloat(style.borderTopWidth) || 0 : 0;
  const borderBottom = style ? Number.parseFloat(style.borderBottomWidth) || 0 : 0;

  const boxWidth = Math.max(
    1,
    (domRect.width || el.clientWidth || 1) - padLeft - padRight - borderLeft - borderRight,
  );
  const boxHeight = Math.max(
    1,
    (domRect.height || el.clientHeight || 1) - padTop - padBottom - borderTop - borderBottom,
  );
  const offsetX = borderLeft + padLeft;
  const offsetY = borderTop + padTop;

  let naturalW = boxWidth;
  let naturalH = boxHeight;
  if (el instanceof HTMLImageElement) {
    naturalW = el.naturalWidth || boxWidth;
    naturalH = el.naturalHeight || boxHeight;
  } else if (el instanceof HTMLCanvasElement) {
    naturalW = el.width || boxWidth;
    naturalH = el.height || boxHeight;
  }

  const objectFit = style?.objectFit || "fill";
  if (objectFit === "contain" || objectFit === "scale-down") {
    const contained = computeContainedContentRect(boxWidth, boxHeight, naturalW, naturalH);
    if (objectFit === "scale-down" && naturalW <= boxWidth && naturalH <= boxHeight) {
      return {
        x: offsetX + (boxWidth - naturalW) / 2,
        y: offsetY + (boxHeight - naturalH) / 2,
        width: naturalW,
        height: naturalH,
        scale: 1,
      };
    }
    return {
      x: offsetX + contained.x,
      y: offsetY + contained.y,
      width: contained.width,
      height: contained.height,
      scale: contained.scale,
    };
  }

  if (objectFit === "cover") {
    const scale = Math.max(boxWidth / Math.max(1, naturalW), boxHeight / Math.max(1, naturalH));
    const width = naturalW * scale;
    const height = naturalH * scale;
    return {
      x: offsetX + (boxWidth - width) / 2,
      y: offsetY + (boxHeight - height) / 2,
      width,
      height,
      scale,
    };
  }

  return {
    x: offsetX,
    y: offsetY,
    width: boxWidth,
    height: boxHeight,
    scale: boxWidth / Math.max(1, naturalW),
  };
}

export interface ChapterProgressComputeInput {
  descriptors: readonly RegisteredImageDescriptor[];
  completedIds: ReadonlySet<string>;
  failedIds: ReadonlySet<string>;
  inFlightIds: ReadonlySet<string>;
  autoScrollTranslate: boolean;
  scope: "page" | "region" | "chapter";
  chapterCancelled: boolean;
  chapterPausedMessage?: string | undefined;
}

export interface ChapterProgressComputed {
  total: number;
  completed: number;
  pending: number;
  failed: number;
  status: "idle" | "running" | "completed" | "paused" | "cancelled";
  message?: string | undefined;
}

/**
 * Compute chapter-wide panel progress without ever counting a failed panel as completed.
 */
export function computeChapterProgressSummary(
  input: ChapterProgressComputeInput,
): ChapterProgressComputed | null {
  const total = input.descriptors.length;
  if (total === 0) {
    return null;
  }
  let completed = 0;
  let failed = 0;
  let activePending = 0;
  for (const desc of input.descriptors) {
    if (input.failedIds.has(desc.id)) {
      failed += 1;
    } else if (input.completedIds.has(desc.id)) {
      completed += 1;
    } else if (input.inFlightIds.has(desc.id)) {
      activePending += 1;
    }
  }
  const remaining = Math.max(0, total - completed - failed);
  if (input.chapterCancelled) {
    return { total, completed, pending: 0, failed, status: "cancelled" };
  }
  if (input.chapterPausedMessage) {
    return {
      total,
      completed,
      pending: remaining,
      failed,
      status: "paused",
      message: input.chapterPausedMessage,
    };
  }
  if (
    activePending > 0 ||
    (input.autoScrollTranslate && input.scope === "chapter" && remaining > 0)
  ) {
    return { total, completed, pending: remaining, failed, status: "running" };
  }
  if (failed > 0 && remaining === 0) {
    return { total, completed, pending: 0, failed, status: "paused" };
  }
  if (completed > 0 && remaining === 0) {
    return { total, completed, pending: 0, failed: 0, status: "completed" };
  }
  return { total, completed, pending: 0, failed, status: "idle" };
}

export interface ReaderScannerOptions extends CandidateFilterOptions {
  onScan: (images: RegisteredImageDescriptor[], elementsById: Map<string, HTMLElement>) => void;
  onNodeRecycled?: ((previousId: string, newId: string, el: HTMLElement) => void) | undefined;
  onSpaNavigation?: ((newHref: string) => void) | undefined;
}

function normalizeRouteKey(rawHref: string): string {
  if (!rawHref) return "";
  try {
    const parsed = new URL(rawHref);
    const hashRoute = parsed.hash.startsWith("#/") ? parsed.hash : "";
    return `${parsed.origin}${parsed.pathname}${parsed.search}${hashRoute}`;
  } catch {
    return rawHref;
  }
}

export class ReaderScanner {
  private readonly root: Document | HTMLElement;
  private readonly options: ReaderScannerOptions;
  private readonly idByElement = new WeakMap<HTMLElement, { id: string; url: string }>();
  private readonly elementsById = new Map<string, HTMLElement>();
  private nextId = 1;
  private lastRouteKey = normalizeRouteKey(globalThis.location?.href ?? "");
  private mutationObserver: MutationObserver | null = null;
  private intersectionObserver: IntersectionObserver | null = null;
  private destroyed = false;

  constructor(root: Document | HTMLElement, options: ReaderScannerOptions) {
    this.root = root;
    this.options = options;
  }

  private readonly onRouteChange = (): void => {
    const nextHref = globalThis.location?.href ?? "";
    const nextKey = normalizeRouteKey(nextHref);
    if (nextKey && nextKey !== this.lastRouteKey) {
      this.lastRouteKey = nextKey;
      this.elementsById.clear();
      this.options.onSpaNavigation?.(nextHref);
    }
    this.scanNow();
  };

  private assignElementId(el: HTMLElement, resolvedUrl: string): string {
    const existing = this.idByElement.get(el);
    if (existing) {
      if (existing.url === resolvedUrl) {
        return existing.id;
      }
      // Recycled DOM node swapped src -> issue fresh ID and notify listeners
      const nextId = `img-${this.nextId++}`;
      this.elementsById.delete(existing.id);
      this.idByElement.set(el, { id: nextId, url: resolvedUrl });
      this.elementsById.set(nextId, el);
      this.options.onNodeRecycled?.(existing.id, nextId, el);
      return nextId;
    }

    const id = `img-${this.nextId++}`;
    this.idByElement.set(el, { id, url: resolvedUrl });
    this.elementsById.set(id, el);
    return id;
  }

  scanNow(): RegisteredImageDescriptor[] {
    if (this.destroyed) {
      return [];
    }

    const currentHref = globalThis.location?.href ?? "";
    const currentRouteKey = normalizeRouteKey(currentHref);
    if (currentRouteKey && currentRouteKey !== this.lastRouteKey) {
      this.lastRouteKey = currentRouteKey;
      this.elementsById.clear();
      this.options.onSpaNavigation?.(currentHref);
    }

    const pageOrigin = (() => {
      try {
        return new URL(currentHref || "http://localhost/").origin;
      } catch {
        return "http://localhost";
      }
    })();

    const nodes = this.root.querySelectorAll("img, canvas");
    const descriptors: RegisteredImageDescriptor[] = [];
    const activeIds = new Set<string>();

    for (const node of nodes) {
      if (node instanceof HTMLImageElement) {
        this.intersectionObserver?.observe(node);
      }
      if (!isReaderCandidate(node, this.options)) {
        continue;
      }
      const el = node as HTMLImageElement | HTMLCanvasElement;
      const url = resolveImageSourceUrl(el);
      if (!url) {
        continue;
      }

      let origin = pageOrigin;
      try {
        origin = new URL(url).origin;
      } catch {
        origin = pageOrigin;
      }

      const id = this.assignElementId(el, url);
      activeIds.add(id);
      const dims = getElementDimensions(el);

      descriptors.push({
        id,
        url,
        origin,
        sameOrigin: el instanceof HTMLCanvasElement || origin === pageOrigin,
        width: Math.round(dims.renderedWidth),
        height: Math.round(dims.renderedHeight),
        naturalWidth: Math.round(dims.naturalWidth),
        naturalHeight: Math.round(dims.naturalHeight),
        rect: dims.rect,
        sourceKind: el instanceof HTMLCanvasElement ? "canvas" : "img",
      });

      this.intersectionObserver?.observe(el);
    }

    for (const existingId of [...this.elementsById.keys()]) {
      if (!activeIds.has(existingId)) {
        this.elementsById.delete(existingId);
      }
    }

    this.options.onScan(descriptors, new Map(this.elementsById));
    return descriptors;
  }

  getElementById(id: string): HTMLElement | undefined {
    return this.elementsById.get(id);
  }

  observe(): void {
    if (this.destroyed) {
      return;
    }

    if (typeof IntersectionObserver !== "undefined" && !this.intersectionObserver) {
      this.intersectionObserver = new IntersectionObserver(() => {
        this.scanNow();
      });
    }

    if (typeof MutationObserver !== "undefined" && !this.mutationObserver) {
      const targetNode = this.root instanceof Document ? this.root.documentElement : this.root;
      if (targetNode) {
        this.mutationObserver = new MutationObserver((mutations) => {
          let relevant = false;
          for (const mutation of mutations) {
            if (mutation.type === "childList") {
              relevant = true;
              break;
            }
            if (
              mutation.type === "attributes" &&
              (mutation.target instanceof HTMLImageElement ||
                mutation.target instanceof HTMLCanvasElement)
            ) {
              relevant = true;
              break;
            }
          }
          if (relevant) {
            this.scanNow();
          }
        });
        this.mutationObserver.observe(targetNode, {
          childList: true,
          subtree: true,
          attributes: true,
          attributeFilter: ["src", "srcset", "data-src", "data-lazy-src", "data-original"],
        });
      }
    }

    if (typeof globalThis.addEventListener === "function") {
      globalThis.addEventListener("popstate", this.onRouteChange);
      globalThis.addEventListener("hashchange", this.onRouteChange);
    }
  }

  destroy(): void {
    this.destroyed = true;
    this.mutationObserver?.disconnect();
    this.mutationObserver = null;
    this.intersectionObserver?.disconnect();
    this.intersectionObserver = null;
    this.elementsById.clear();
    if (typeof globalThis.removeEventListener === "function") {
      globalThis.removeEventListener("popstate", this.onRouteChange);
      globalThis.removeEventListener("hashchange", this.onRouteChange);
    }
  }
}
