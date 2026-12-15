import "./styles.css";
import {
  type ConsentGrant,
  createOriginBoundCredentialStore,
  createProviderConfigFromPreset,
  type NetworkMode,
  PROVIDER_PRESETS,
  type ProviderCapabilities,
  type ProviderClientContext,
  type ProviderConfig,
  type ProviderRoute,
  resolveProviderUrls,
  type TranslationSettings,
  testConnection,
  translateWithDirectVision,
} from "@manglify/shared/ai";
import { MemoryCacheStore } from "@manglify/shared/cache";
import type { Box, Cleaning, ReadingDirection, SourceLanguage } from "@manglify/shared/contracts";
import {
  buildPageRenderPlan,
  computeContainedContentRect,
  type PageRenderPlan,
  type RenderPlanRegionInput,
} from "@manglify/shared/layout";
import {
  checkWorkerHealth,
  type PageJobProgress,
  type PageJobResult,
  type PagePipelineSettings,
  type PageRegionResult,
  type PageSourceInput,
  type RegionEditState,
  retryRegion,
  translateSource,
} from "@manglify/shared/pipeline";
import {
  createDemoTextMeasurer,
  cropNormalizedImageBytes,
  decodeImageFile,
  exportPagePlanToCanvas,
} from "./canvas-helper.js";
import { translateVerticalSeamPair } from "./seam-helper.js";
import {
  type CropSelectionState,
  cloneEditsMap,
  cloneOrderMap,
  cloneRegions,
  type DemoPageState,
  UndoRedoHistory,
} from "./state.js";

function requireEl<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) {
    throw new Error(`Missing required DOM element #${id}`);
  }
  return el as T;
}

const filePicker = requireEl<HTMLInputElement>("file-picker");
const scopeFullBtn = requireEl<HTMLButtonElement>("scope-full");
const scopeRegionBtn = requireEl<HTMLButtonElement>("scope-region");
const clearCropBtn = requireEl<HTMLButtonElement>("btn-clear-crop");
const translateBtn = requireEl<HTMLButtonElement>("btn-translate");
const cancelBtn = requireEl<HTMLButtonElement>("btn-cancel");
const compareToggleBtn = requireEl<HTMLButtonElement>("btn-compare-toggle");
const holdCompareBtn = requireEl<HTMLButtonElement>("btn-hold-compare");
const exportCanvasBtn = requireEl<HTMLButtonElement>("btn-export-canvas");

const statusStageEl = requireEl<HTMLSpanElement>("status-stage");
const statusCountsEl = requireEl<HTMLSpanElement>("status-counts");
const statusCacheEl = requireEl<HTMLSpanElement>("status-cache");
const statusMetricsEl = requireEl<HTMLSpanElement>("status-metrics");
const statusMessageEl = requireEl<HTMLSpanElement>("status-message");

const sourceLangSelect = requireEl<HTMLSelectElement>("source-lang");
const readingDirSelect = requireEl<HTMLSelectElement>("reading-dir");
const cleaningSelect = requireEl<HTMLSelectElement>("cleaning-mode");
const networkModeSelect = requireEl<HTMLSelectElement>("network-mode");
const workerUrlInput = requireEl<HTMLInputElement>("worker-url");
const testWorkerBtn = requireEl<HTMLButtonElement>("btn-test-worker");
const workerHealthBadge = requireEl<HTMLSpanElement>("worker-health-badge");

const providerPresetSelect = requireEl<HTMLSelectElement>("provider-preset");
const providerUrlInput = requireEl<HTMLInputElement>("provider-url");
const providerModelInput = requireEl<HTMLInputElement>("provider-model");
const providerKeyInput = requireEl<HTMLInputElement>("provider-key");
const testProviderBtn = requireEl<HTMLButtonElement>("btn-test-provider");
const providerHealthBadge = requireEl<HTMLSpanElement>("provider-health-badge");

const consentOcrCheckbox = requireEl<HTMLInputElement>("consent-ocr");
const consentTranslationCheckbox = requireEl<HTMLInputElement>("consent-translation");
const consentSeamCheckbox = requireEl<HTMLInputElement>("consent-seam");
const consentVisionCheckbox = requireEl<HTMLInputElement>("consent-vision");
const consentOcrOriginEl = requireEl<HTMLElement>("consent-ocr-origin");
const consentTrOriginEl = requireEl<HTMLElement>("consent-tr-origin");

const cropControlsPanel = requireEl<HTMLElement>("crop-controls-panel");
const cropXInput = requireEl<HTMLInputElement>("crop-x");
const cropYInput = requireEl<HTMLInputElement>("crop-y");
const cropWInput = requireEl<HTMLInputElement>("crop-w");
const cropHInput = requireEl<HTMLInputElement>("crop-h");

const emptyStateEl = requireEl<HTMLElement>("empty-state");
const pagesContainer = requireEl<HTMLElement>("pages-container");

const undoBtn = requireEl<HTMLButtonElement>("btn-undo");
const redoBtn = requireEl<HTMLButtonElement>("btn-redo");
const regionListEl = requireEl<HTMLElement>("region-list");
const inspectorDetailEl = requireEl<HTMLElement>("inspector-detail");
const insIdEl = requireEl<HTMLElement>("ins-id");
const insModeEl = requireEl<HTMLElement>("ins-mode");
const insConfEl = requireEl<HTMLElement>("ins-conf");
const insProviderEl = requireEl<HTMLElement>("ins-provider");
const editOcrTextarea = requireEl<HTMLTextAreaElement>("edit-ocr-text");
const applyOcrBtn = requireEl<HTMLButtonElement>("btn-apply-ocr");
const editEnglishTextarea = requireEl<HTMLTextAreaElement>("edit-english-text");
const applyEnglishBtn = requireEl<HTMLButtonElement>("btn-apply-english");
const retryRegionBtn = requireEl<HTMLButtonElement>("btn-retry-region");
const orderEarlierBtn = requireEl<HTMLButtonElement>("btn-order-earlier");
const orderLaterBtn = requireEl<HTMLButtonElement>("btn-order-later");

const canvasPreviewCard = requireEl<HTMLElement>("canvas-preview-card");
const exportCanvasEl = requireEl<HTMLCanvasElement>("export-canvas");
const downloadCanvasLink = requireEl<HTMLAnchorElement>("download-canvas-link");

const cacheStore = new MemoryCacheStore();
const credentialStore = createOriginBoundCredentialStore();
const history = new UndoRedoHistory();

let pages: DemoPageState[] = [];
let activeResizeObservers: ResizeObserver[] = [];
let globalGeneration = 0;
let selectedRegionId: string | null = null;
let selectedPageIndex = 0;
let activeJobController: AbortController | null = null;
let editsByRegionId = new Map<string, RegionEditState>();
const editRevisions = new Map<string, number>();
let explicitOrderByPage = new Map<string, string[]>();
let persistentCompareOriginal = false;
let holdCompareOriginal = false;
let comicFontLoaded = false;
let cachedVisionCaps: ProviderCapabilities | null = null;

const cropState: CropSelectionState = {
  enabled: false,
  pageIndex: 0,
  bounds: null,
};

function inferRouteFromUrl(rawUrl: string, network: NetworkMode): ProviderRoute {
  try {
    const parsed = new URL(rawUrl.trim());
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    const loopback =
      host === "localhost" || host === "::1" || host === "127.0.0.1" || host.startsWith("127.");
    if (loopback) return "loopback";
    return network === "paired" ? "paired" : "cloud";
  } catch {
    return "cloud";
  }
}

function updateOriginBadges(): void {
  try {
    consentOcrOriginEl.textContent = new URL(workerUrlInput.value.trim()).origin;
  } catch {
    consentOcrOriginEl.textContent = "invalid URL";
  }
  try {
    consentTrOriginEl.textContent = resolveProviderUrls(providerUrlInput.value.trim()).origin;
  } catch {
    consentTrOriginEl.textContent = "invalid URL";
  }
}

function syncCredentialStore(): void {
  try {
    const urls = resolveProviderUrls(providerUrlInput.value.trim());
    const presetId = providerPresetSelect.value || "custom";
    credentialStore.set(presetId, urls.origin, providerKeyInput.value);
  } catch {
    // Ignore invalid URL while typing
  }
}

function buildActiveProviderConfig(mode: "text" | "vision" = "text"): {
  provider: ProviderConfig;
  translation: TranslationSettings;
  context: ProviderClientContext;
} {
  const network = networkModeSelect.value as NetworkMode;
  const presetId = providerPresetSelect.value || "custom";
  const baseUrl = providerUrlInput.value.trim();
  const model = providerModelInput.value.trim() || "local-model";
  const route = inferRouteFromUrl(baseUrl, network);

  const presetKnown = PROVIDER_PRESETS.some((p) => p.id === presetId);
  const provider: ProviderConfig = presetKnown
    ? createProviderConfigFromPreset(presetId, {
        id: presetId,
        revision: 1,
        baseUrl,
        model,
        route,
        mode,
        jsonMode: "auto",
      })
    : {
        id: "custom",
        revision: 1,
        baseUrl,
        model,
        route,
        mode,
        jsonMode: "auto",
        timeoutMs: 30_000,
        maxConcurrency: 1,
      };

  syncCredentialStore();
  let resolvedOrigin = "";
  try {
    resolvedOrigin = resolveProviderUrls(provider.baseUrl).origin;
  } catch {
    resolvedOrigin = provider.baseUrl;
  }

  const consents: ConsentGrant[] = [];
  if (consentTranslationCheckbox.checked || consentVisionCheckbox.checked) {
    consents.push({
      providerId: provider.id,
      origin: resolvedOrigin,
      route: provider.route,
      allowVision: consentVisionCheckbox.checked,
      revoked: false,
      grantedAt: Date.now(),
    });
  }

  const translation: TranslationSettings = {
    primaryProviderId: provider.id,
    network,
    quality: "balanced",
    prompt: "Translate dialogue into natural comic English.",
  };

  const context: ProviderClientContext = {
    network,
    consents,
    resolveCredential: ({ providerId, origin }) => credentialStore.get(providerId, origin),
  };

  return { provider, translation, context };
}

function buildWorkerConfig() {
  const network = networkModeSelect.value as NetworkMode;
  const baseUrl = workerUrlInput.value.trim();
  return {
    baseUrl,
    route: inferRouteFromUrl(baseUrl, network),
    pipelineVersion: "2.0.0",
    options: {
      sourceLang: sourceLangSelect.value as SourceLanguage,
      readingDirection: readingDirSelect.value as ReadingDirection,
      cleaning: cleaningSelect.value as Cleaning,
    },
    consentGranted: consentOcrCheckbox.checked,
  };
}

function setStatus(
  stage: PageJobProgress["stage"] | "idle" | "stale",
  message: string,
  counts?: { total: number; completed: number },
  cacheText?: string,
): void {
  statusStageEl.dataset.stage = stage;
  statusStageEl.textContent = stage;
  statusMessageEl.textContent = message;
  if (counts) {
    statusCountsEl.textContent = `${counts.completed} / ${counts.total} regions`;
  }
  if (cacheText !== undefined) {
    statusCacheEl.textContent = cacheText;
  }
  statusMetricsEl.textContent = `metrics: ${comicFontLoaded ? "canvas" : "fallback"}`;
}

function isCompareOriginalActive(): boolean {
  return persistentCompareOriginal || holdCompareOriginal;
}

function syncCompareUi(): void {
  const showingOriginal = isCompareOriginalActive();
  compareToggleBtn.setAttribute("aria-pressed", String(persistentCompareOriginal));
  compareToggleBtn.textContent = persistentCompareOriginal ? "View: Original" : "View: English";
  for (const page of pages) {
    if (page.overlayEl) {
      page.overlayEl.classList.toggle("hidden-original", showingOriginal);
    }
  }
}

function captureHistorySnapshot() {
  const regionsByPage = new Map<string, RenderPlanRegionInput[]>();
  for (const page of pages) {
    regionsByPage.set(page.asset.sourceId, cloneRegions(page.regions));
  }
  return {
    edits: cloneEditsMap(editsByRegionId),
    explicitOrderByPage: cloneOrderMap(explicitOrderByPage),
    regionsByPage,
  };
}

function applyHistorySnapshot(snap: ReturnType<typeof captureHistorySnapshot>): void {
  editsByRegionId = cloneEditsMap(snap.edits);
  explicitOrderByPage = cloneOrderMap(snap.explicitOrderByPage);
  for (const [regId, edit] of editsByRegionId.entries()) {
    editRevisions.set(regId, edit.revision);
  }
  for (const page of pages) {
    const saved = snap.regionsByPage.get(page.asset.sourceId);
    if (saved) {
      page.regions = cloneRegions(saved);
    }
  }
  recomputeAllRenderPlans();
  renderRegionListAndInspector();
  updateUndoRedoButtons();
}

function updateUndoRedoButtons(): void {
  undoBtn.disabled = !history.canUndo();
  redoBtn.disabled = !history.canRedo();
}

function recomputePageRenderPlan(page: DemoPageState): void {
  const stage = page.stageEl;
  if (!stage) return;
  const rect = stage.getBoundingClientRect();
  const stageW = Math.max(100, rect.width || 800);
  const stageH = Math.max(100, rect.height || 760);
  const contentRect = computeContainedContentRect(
    stageW,
    stageH,
    page.asset.width,
    page.asset.height,
  );
  const measurer = createDemoTextMeasurer(comicFontLoaded);
  const plan: PageRenderPlan = buildPageRenderPlan({
    sourceId: page.asset.sourceId,
    generation: page.asset.generation,
    sourceSize: { width: page.asset.width, height: page.asset.height },
    contentRect,
    regions: page.regions,
    measurer,
  });
  page.renderPlan = plan;
  renderPageOverlays(page, plan);
  renderCropBox(page);
}

function recomputeAllRenderPlans(): void {
  for (const page of pages) {
    recomputePageRenderPlan(page);
  }
  statusMetricsEl.textContent = `metrics: ${comicFontLoaded ? "canvas" : "fallback"}`;
}

function renderPageOverlays(page: DemoPageState, plan: PageRenderPlan): void {
  const layer = page.overlayEl;
  if (!layer) return;
  layer.innerHTML = "";
  layer.classList.toggle("hidden-original", isCompareOriginalActive());

  for (const item of plan.items) {
    if (!item.renderOverlay) {
      const failedBtn = document.createElement("button");
      failedBtn.type = "button";
      failedBtn.className = "overlay-failed-outline";
      failedBtn.dataset.regionId = item.id;
      failedBtn.dataset.status = item.status;
      failedBtn.title = `Preserved original (${item.status})`;
      failedBtn.style.left = `${item.textBoxPx.x}px`;
      failedBtn.style.top = `${item.textBoxPx.y}px`;
      failedBtn.style.width = `${item.textBoxPx.width}px`;
      failedBtn.style.height = `${item.textBoxPx.height}px`;
      failedBtn.addEventListener("click", () => selectRegion(item.id));
      layer.appendChild(failedBtn);
      continue;
    }

    const boxEl = document.createElement("div");
    boxEl.className = "overlay-item";
    if (selectedRegionId === item.id) {
      boxEl.classList.add("selected");
    }
    boxEl.setAttribute("role", "button");
    boxEl.setAttribute("tabindex", "0");
    boxEl.dataset.regionId = item.id;
    boxEl.dataset.mode = item.mode;
    boxEl.dataset.orderIndex = String(item.orderIndex);
    boxEl.dataset.metricsSource = item.metricsSource;
    if (item.seamLogicalId) {
      boxEl.dataset.seamLogicalId = item.seamLogicalId;
    }

    let left = item.boxPx.x;
    let top = item.boxPx.y;
    let width = item.boxPx.width;
    let height = item.boxPx.height;

    if (item.clipRectPx) {
      // Clip rendered element cleanly to the per-page clipRectPx while keeping continuous text aligned
      left = item.clipRectPx.x;
      top = item.clipRectPx.y;
      width = item.clipRectPx.width;
      height = item.clipRectPx.height;
      boxEl.dataset.clipped = "true";
      boxEl.style.justifyContent = "flex-start";
    }

    boxEl.style.left = `${left}px`;
    boxEl.style.top = `${top}px`;
    boxEl.style.width = `${width}px`;
    boxEl.style.height = `${height}px`;
    boxEl.style.fontFamily = item.fontFamily;
    boxEl.style.fontSize = `${Math.max(8, item.fontSizePx)}px`;
    boxEl.style.lineHeight = `${Math.max(10, item.lineHeightPx)}px`;
    boxEl.style.textAlign = item.align;
    boxEl.style.color = item.inkHex;
    if (item.mode === "bubble" && item.fillHex) {
      boxEl.style.backgroundColor = item.fillHex;
    }

    const textWrap = document.createElement("div");
    if (item.clipRectPx) {
      const totalTextH = item.lines.length * item.lineHeightPx;
      const startYInBox =
        Math.max(0, (item.textAreaPx.height - totalTextH) / 2) + (item.textAreaPx.y - item.boxPx.y);
      textWrap.style.transform = `translateY(${startYInBox - (item.clipRectPx.y - item.boxPx.y)}px)`;
    }
    for (let i = 0; i < item.lines.length; i += 1) {
      const line = item.lines[i];
      if (line === undefined) continue;
      if (i > 0) {
        textWrap.appendChild(document.createTextNode("\n"));
      }
      const lineDiv = document.createElement("div");
      lineDiv.className = "overlay-line";
      lineDiv.textContent = line;
      textWrap.appendChild(lineDiv);
    }
    boxEl.appendChild(textWrap);

    if (item.expandable && item.translatedText) {
      boxEl.title = item.translatedText;
    }

    boxEl.addEventListener("click", () => selectRegion(item.id));
    boxEl.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        selectRegion(item.id);
      }
    });
    layer.appendChild(boxEl);
  }
}

function renderCropBox(page: DemoPageState): void {
  const el = page.cropBoxEl;
  if (!el || !page.stageEl) return;
  const pageIdx = pages.indexOf(page);
  if (!cropState.enabled || !cropState.bounds || cropState.pageIndex !== pageIdx) {
    el.hidden = true;
    return;
  }
  const rect = page.stageEl.getBoundingClientRect();
  const contentRect = computeContainedContentRect(
    rect.width || 800,
    rect.height || 760,
    page.asset.width,
    page.asset.height,
  );
  el.hidden = false;
  el.style.left = `${contentRect.x + cropState.bounds.x * contentRect.width}px`;
  el.style.top = `${contentRect.y + cropState.bounds.y * contentRect.height}px`;
  el.style.width = `${cropState.bounds.width * contentRect.width}px`;
  el.style.height = `${cropState.bounds.height * contentRect.height}px`;
}

function syncCropInputsFromState(): void {
  const b = cropState.bounds;
  clearCropBtn.hidden = !cropState.enabled || b === null;
  if (!b) return;
  cropXInput.value = b.x.toFixed(2);
  cropYInput.value = b.y.toFixed(2);
  cropWInput.value = b.width.toFixed(2);
  cropHInput.value = b.height.toFixed(2);
}

function findRegionContext(regionId: string): {
  page: DemoPageState;
  region: RenderPlanRegionInput;
  planItem: PageRenderPlan["items"][number] | undefined;
} | null {
  for (const page of pages) {
    const region = page.regions.find((r) => r.id === regionId);
    if (region) {
      const planItem = page.renderPlan?.items.find((it) => it.id === regionId);
      return { page, region, planItem };
    }
  }
  return null;
}

function selectRegion(regionId: string | null): void {
  selectedRegionId = regionId;
  recomputeAllRenderPlans();
  renderRegionListAndInspector();
}

function renderRegionListAndInspector(): void {
  regionListEl.innerHTML = "";
  const allRegions: Array<{ pageIdx: number; reg: RenderPlanRegionInput }> = [];
  pages.forEach((p, idx) => {
    for (const reg of p.regions) {
      allRegions.push({ pageIdx: idx, reg });
    }
  });

  if (selectedRegionId && !allRegions.some((item) => item.reg.id === selectedRegionId)) {
    selectedRegionId = allRegions[0]?.reg.id ?? null;
  } else if (!selectedRegionId && allRegions.length > 0) {
    selectedRegionId = allRegions[0]?.reg.id ?? null;
  }

  for (const { reg } of allRegions) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "region-btn";
    if (reg.id === selectedRegionId) {
      btn.classList.add("active");
    }
    btn.dataset.regionId = reg.id;

    const title = document.createElement("span");
    title.className = "region-btn-title";
    title.textContent = `#${reg.orderIndex + 1} ${reg.id} (${reg.status})`;

    const sub = document.createElement("span");
    sub.className = "region-btn-sub";
    sub.textContent = reg.translatedText ?? reg.sourceText;

    btn.appendChild(title);
    btn.appendChild(sub);
    btn.addEventListener("click", () => selectRegion(reg.id));
    regionListEl.appendChild(btn);
  }

  const ctx = selectedRegionId ? findRegionContext(selectedRegionId) : null;
  if (!ctx) {
    inspectorDetailEl.hidden = true;
    return;
  }

  inspectorDetailEl.hidden = false;
  const { region, planItem } = ctx;
  const edit = editsByRegionId.get(region.id);

  insIdEl.textContent = region.id;
  insModeEl.textContent = planItem
    ? `${planItem.mode}${planItem.overflowed ? " (overflow)" : ""}`
    : region.kind;
  insConfEl.textContent =
    region.confidence !== null && region.confidence !== undefined
      ? `${Math.round(region.confidence * 100)}%`
      : "N/A";
  insProviderEl.textContent =
    region.providerId && region.model ? `${region.providerId} / ${region.model}` : "none";

  editOcrTextarea.value = edit?.correctedSourceText ?? region.sourceText;
  editEnglishTextarea.value = edit?.correctedTranslation ?? region.translatedText ?? "";
}

function createPagesDom(): void {
  for (const ro of activeResizeObservers) {
    ro.disconnect();
  }
  activeResizeObservers = [];
  pagesContainer.innerHTML = "";
  emptyStateEl.hidden = pages.length > 0;
  translateBtn.disabled = pages.length === 0;
  exportCanvasBtn.disabled = pages.length === 0;

  pages.forEach((page, pageIdx) => {
    const stage = document.createElement("div");
    stage.className = "page-stage";
    stage.dataset.pageIndex = String(pageIdx);
    stage.dataset.sourceId = page.asset.sourceId;

    const img = document.createElement("img");
    img.className = "page-image";
    img.src = page.asset.objectUrl;
    img.alt = page.asset.fileName;

    const overlay = document.createElement("div");
    overlay.className = "overlay-layer";
    overlay.dataset.pageIndex = String(pageIdx);

    const cropEl = document.createElement("div");
    cropEl.className = "crop-selection-box";
    cropEl.hidden = true;

    stage.appendChild(img);
    stage.appendChild(overlay);
    stage.appendChild(cropEl);

    // Drag-to-select crop box when Select region mode is active
    let dragging = false;
    let startX = 0;
    let startY = 0;

    stage.addEventListener("pointerdown", (ev) => {
      if (!cropState.enabled) return;
      if ((ev.target as HTMLElement).closest(".overlay-item")) return;
      const rect = stage.getBoundingClientRect();
      const content = computeContainedContentRect(
        rect.width,
        rect.height,
        page.asset.width,
        page.asset.height,
      );
      startX = Math.max(0, Math.min(1, (ev.clientX - rect.left - content.x) / content.width));
      startY = Math.max(0, Math.min(1, (ev.clientY - rect.top - content.y) / content.height));
      dragging = true;
      cropState.pageIndex = pageIdx;
      stage.setPointerCapture(ev.pointerId);
    });

    stage.addEventListener("pointermove", (ev) => {
      if (!dragging) return;
      const rect = stage.getBoundingClientRect();
      const content = computeContainedContentRect(
        rect.width,
        rect.height,
        page.asset.width,
        page.asset.height,
      );
      const currX = Math.max(0, Math.min(1, (ev.clientX - rect.left - content.x) / content.width));
      const currY = Math.max(0, Math.min(1, (ev.clientY - rect.top - content.y) / content.height));
      const x = Math.min(startX, currX);
      const y = Math.min(startY, currY);
      const width = Math.max(0.02, Math.abs(currX - startX));
      const height = Math.max(0.02, Math.abs(currY - startY));
      cropState.bounds = {
        x,
        y,
        width: Math.min(width, 1 - x),
        height: Math.min(height, 1 - y),
      };
      renderCropBox(page);
      syncCropInputsFromState();
    });

    stage.addEventListener("pointerup", () => {
      dragging = false;
    });

    const ro = new ResizeObserver(() => {
      recomputePageRenderPlan(page);
    });
    ro.observe(stage);
    activeResizeObservers.push(ro);

    page.stageEl = stage;
    page.overlayEl = overlay;
    page.imgEl = img;
    page.cropBoxEl = cropEl;

    pagesContainer.appendChild(stage);
  });
}

function pageResultToRenderInputs(result: PageJobResult): RenderPlanRegionInput[] {
  return result.regions.map((r) => ({
    id: r.id,
    workerRegionId: r.workerRegionId,
    kind: r.kind,
    vertical: r.vertical,
    textBox: r.textBox,
    ...(r.innerBox !== undefined ? { innerBox: r.innerBox } : {}),
    ...(r.fillHex !== undefined ? { fillHex: r.fillHex } : {}),
    sourceText: r.effectiveSourceText,
    ...(r.translatedText !== undefined ? { translatedText: r.translatedText } : {}),
    status: r.status === "cancelled" ? "cancelled" : r.status,
    confidence: r.confidence,
    ...(r.providerId !== undefined ? { providerId: r.providerId } : {}),
    ...(r.model !== undefined ? { model: r.model } : {}),
    orderIndex: r.orderIndex,
    ...(r.typography !== undefined ? { typography: r.typography } : {}),
    ...(r.transientPatch !== undefined ? { transientPatch: r.transientPatch } : {}),
  }));
}

function renderInputsToJobResult(page: DemoPageState): PageJobResult {
  const regions: PageRegionResult[] = page.regions.map((r) => ({
    id: r.id,
    workerRegionId: r.workerRegionId ?? r.id,
    sourceId: page.asset.sourceId,
    generation: page.asset.generation,
    orderIndex: r.orderIndex,
    kind: r.kind,
    vertical: r.vertical,
    textBox: r.textBox,
    ...(r.innerBox !== undefined ? { innerBox: r.innerBox } : {}),
    ...(r.fillHex !== undefined ? { fillHex: r.fillHex } : {}),
    sourceText: r.sourceText,
    effectiveSourceText: editsByRegionId.get(r.id)?.correctedSourceText ?? r.sourceText,
    confidence: r.confidence ?? null,
    ...(r.translatedText !== undefined ? { translatedText: r.translatedText } : {}),
    status: r.status,
    ...(r.providerId !== undefined ? { providerId: r.providerId } : {}),
    ...(r.model !== undefined ? { model: r.model } : {}),
  }));

  return {
    status: "completed",
    stale: false,
    sourceId: page.asset.sourceId,
    generation: page.asset.generation,
    ocrKey: page.ocrKey ?? "",
    detectedLanguage: "unknown",
    ocrFromCache: false,
    translationFromCache: false,
    regions,
    originalPreserved: regions.every((r) => r.status !== "translated"),
    progress: {
      sourceId: page.asset.sourceId,
      generation: page.asset.generation,
      stage: "completed",
      totalRegions: regions.length,
      completedRegions: regions.filter((r) => r.status === "translated").length,
      failedRegions: regions.filter((r) => r.status === "failed").length,
    },
  };
}

async function buildPageSourceInput(
  page: DemoPageState,
  pageIdx: number,
): Promise<PageSourceInput> {
  const pageEdits = new Map<string, RegionEditState>();
  for (const [regId, edit] of editsByRegionId.entries()) {
    if (regId.startsWith(`${page.asset.sourceId}::`)) {
      pageEdits.set(regId, edit);
    }
  }

  let selectedCrop: PageSourceInput["selectedCrop"];
  if (cropState.enabled && cropState.bounds && cropState.pageIndex === pageIdx) {
    const croppedBytes = await cropNormalizedImageBytes(
      page.asset.imageElement,
      page.asset.width,
      page.asset.height,
      cropState.bounds,
    );
    selectedCrop = {
      boundsInSource: cropState.bounds,
      bytes: croppedBytes,
      mimeType: "image/png",
    };
  }

  return {
    sourceId: page.asset.sourceId,
    generation: page.asset.generation,
    width: page.asset.width,
    height: page.asset.height,
    imageBytes: page.asset.imageBytes,
    mimeType: page.asset.mimeType,
    edits: pageEdits,
    explicitOrder: explicitOrderByPage.get(page.asset.sourceId),
    ...(selectedCrop ? { selectedCrop } : {}),
    getCurrentState: () => {
      const current = pages[pageIdx]?.asset;
      const manualTranslations = new Map<string, string>();
      for (const [regId, edit] of editsByRegionId.entries()) {
        if (edit.correctedTranslation !== undefined) {
          manualTranslations.set(regId, edit.correctedTranslation);
        }
      }
      return {
        sourceId: current?.sourceId ?? "",
        generation: current?.generation ?? -1,
        editRevisions,
        manualTranslations,
      };
    },
  };
}

function buildPipelineSettings(
  overrides: Partial<PagePipelineSettings> = {},
): PagePipelineSettings {
  const { provider, translation, context } = buildActiveProviderConfig("text");
  return {
    profileId: "demo-default",
    ocrWorker: buildWorkerConfig(),
    translation,
    providers: { [provider.id]: provider },
    providerContext: context,
    cache: cacheStore,
    onProgress: (prog) => {
      setStatus(prog.stage, prog.message ?? `Stage: ${prog.stage}`, {
        total: prog.totalRegions,
        completed: prog.completedRegions,
      });
    },
    ...overrides,
  };
}

async function runDirectVisionFlow(signal: AbortSignal): Promise<void> {
  const pageIdx = selectedPageIndex;
  const page = pages[pageIdx];
  if (!page) return;
  const snapSourceId = page.asset.sourceId;
  const snapGeneration = page.asset.generation;
  const { provider, context } = buildActiveProviderConfig("vision");

  let targetBytes = page.asset.imageBytes;
  let targetMime = page.asset.mimeType;
  let cropBounds: Box | undefined;
  let singleRegionMode = false;

  if (cropState.enabled && cropState.bounds && cropState.pageIndex === pageIdx) {
    targetBytes = await cropNormalizedImageBytes(
      page.asset.imageElement,
      page.asset.width,
      page.asset.height,
      cropState.bounds,
    );
    targetMime = "image/png";
    cropBounds = cropState.bounds;
    singleRegionMode = true;
  }

  let binary = "";
  for (let i = 0; i < targetBytes.length; i += 1) {
    binary += String.fromCharCode(targetBytes[i] ?? 0);
  }
  const base64 = btoa(binary);

  const probe =
    cachedVisionCaps &&
    cachedVisionCaps.origin === resolveProviderUrls(provider.baseUrl).origin &&
    cachedVisionCaps.model === provider.model
      ? cachedVisionCaps
      : (await testConnection(provider, context, { probeVision: true })).capabilities;
  cachedVisionCaps = probe;

  setStatus("translating", "[Experimental] Direct vision request in progress...");
  const visRes = await translateWithDirectVision(
    {
      pageId: snapSourceId,
      sourceLang: sourceLangSelect.value as SourceLanguage,
      targetLang: "en",
      readingDirection: readingDirSelect.value as ReadingDirection,
      lines: [{ id: "vision-1", text: "" }],
      glossary: { seriesId: "demo", terms: [] },
      context: [],
    },
    provider,
    context,
    cropBounds
      ? { mimeType: targetMime, base64 }
      : { mimeType: targetMime, base64, width: page.asset.width, height: page.asset.height },
    {
      capabilities: probe,
      cropBoundsInSource: cropBounds,
      singleRegionMode,
    },
    signal,
  );

  if (
    signal.aborted ||
    pages[pageIdx]?.asset.sourceId !== snapSourceId ||
    pages[pageIdx]?.asset.generation !== snapGeneration
  ) {
    setStatus("stale", "Discarded stale direct vision response.");
    return;
  }

  page.regions = visRes.regions.map((vr, idx) => ({
    id: `${snapSourceId}::${vr.id}`,
    workerRegionId: vr.id,
    kind: "caption",
    vertical: false,
    textBox: vr.box ?? cropBounds ?? { x: 0.1, y: 0.8, width: 0.8, height: 0.15 },
    sourceText: "(direct vision)",
    translatedText: vr.text,
    status: "translated",
    providerId: provider.id,
    model: provider.model,
    orderIndex: idx,
  }));
  recomputeAllRenderPlans();
  renderRegionListAndInspector();
  setStatus(
    "completed",
    `[Experimental Direct Vision] ${visRes.requiresGeometryReview ? "Geometry needs manual review." : "Transcript/caption ready."}`,
    { total: page.regions.length, completed: page.regions.length },
  );
}

async function runTranslation(): Promise<void> {
  if (pages.length === 0) return;
  activeJobController?.abort();
  const controller = new AbortController();
  activeJobController = controller;
  cancelBtn.disabled = false;

  try {
    if (consentVisionCheckbox.checked) {
      await runDirectVisionFlow(controller.signal);
      return;
    }

    const dir = readingDirSelect.value as ReadingDirection;
    if (pages.length >= 2 && dir === "vertical-strip" && consentSeamCheckbox.checked) {
      const topPage = pages[0];
      const botPage = pages[1];
      if (!topPage || !botPage) return;

      const topSnapId = topPage.asset.sourceId;
      const topSnapGen = topPage.asset.generation;
      const botSnapId = botPage.asset.sourceId;
      const botSnapGen = botPage.asset.generation;

      setStatus("recognizing", "Running OCR and composing cross-file seam strip...");
      const { provider, translation, context } = buildActiveProviderConfig("text");
      const seamOut = await translateVerticalSeamPair({
        topAsset: topPage.asset,
        bottomAsset: botPage.asset,
        ocrWorker: buildWorkerConfig(),
        translation,
        providers: { [provider.id]: provider },
        providerContext: context,
        signal: controller.signal,
      });

      if (
        controller.signal.aborted ||
        pages[0]?.asset.sourceId !== topSnapId ||
        pages[0]?.asset.generation !== topSnapGen ||
        pages[1]?.asset.sourceId !== botSnapId ||
        pages[1]?.asset.generation !== botSnapGen
      ) {
        setStatus("stale", "Discarded stale seam response after source replacement.");
        return;
      }

      topPage.regions = seamOut.topRegions;
      botPage.regions = seamOut.bottomRegions;
      recomputeAllRenderPlans();
      renderRegionListAndInspector();
      const total = topPage.regions.length + botPage.regions.length;
      const done =
        topPage.regions.filter((r) => r.status === "translated").length +
        botPage.regions.filter((r) => r.status === "translated").length;
      setStatus(
        "completed",
        `SEAM pair complete (${seamOut.mergedSeamCount} merged seam, ${seamOut.logicalLineCount} logical lines).`,
        { total, completed: done },
        "cache: seam-strip",
      );
      return;
    }

    let ocrCachedAny = false;
    let totalCount = 0;
    let doneCount = 0;

    for (let i = 0; i < pages.length; i += 1) {
      const page = pages[i];
      if (!page) continue;
      const source = await buildPageSourceInput(page, i);
      const snapId = source.sourceId;
      const snapGen = source.generation;

      const result = await translateSource(source, buildPipelineSettings(), controller.signal);
      if (
        result.stale ||
        pages[i]?.asset.sourceId !== snapId ||
        pages[i]?.asset.generation !== snapGen
      ) {
        setStatus("stale", "Discarded stale response after source replacement.");
        return;
      }

      if (result.status === "cancelled") {
        setStatus("cancelled", "Translation cancelled cleanly; original pixels preserved.", {
          total: result.regions.length,
          completed: 0,
        });
        return;
      }

      if (result.status === "failed" && result.originalPreserved) {
        if (result.regions.length > 0) {
          page.regions = pageResultToRenderInputs(result);
        }
        recomputeAllRenderPlans();
        renderRegionListAndInspector();
        setStatus("failed", result.error?.message ?? "Translation failed; originals preserved.", {
          total: page.regions.length,
          completed: 0,
        });
        return;
      }

      page.ocrKey = result.ocrKey;
      page.jobResult = result;
      page.regions = pageResultToRenderInputs(result);
      if (result.ocrFromCache) ocrCachedAny = true;
      totalCount += page.regions.length;
      doneCount += page.regions.filter((r) => r.status === "translated").length;
    }

    recomputeAllRenderPlans();
    renderRegionListAndInspector();
    setStatus(
      "completed",
      `Translated ${doneCount} of ${totalCount} region(s).`,
      { total: totalCount, completed: doneCount },
      `cache: OCR ${ocrCachedAny ? "HIT" : "miss"}`,
    );
  } catch (err) {
    if (controller.signal.aborted) {
      setStatus("cancelled", "Operation cancelled cleanly.");
      return;
    }
    setStatus("failed", err instanceof Error ? err.message : "Translation failed.");
  } finally {
    if (activeJobController === controller) {
      activeJobController = null;
      cancelBtn.disabled = true;
    }
  }
}

async function handleRetryOrOcrReTranslate(
  regionId: string,
  options: { applyOcrEdit?: string | undefined; bypassTranslationCache?: boolean },
): Promise<void> {
  const ctx = findRegionContext(regionId);
  if (!ctx) return;
  const pageIdx = pages.indexOf(ctx.page);
  if (pageIdx < 0) return;

  history.push(captureHistorySnapshot());
  updateUndoRedoButtons();

  const prevRev = editRevisions.get(regionId) ?? 0;
  const nextRev = prevRev + 1;
  editRevisions.set(regionId, nextRev);
  const existingEdit = editsByRegionId.get(regionId);

  if (options.applyOcrEdit !== undefined) {
    editsByRegionId.set(regionId, {
      regionId,
      revision: nextRev,
      correctedSourceText: options.applyOcrEdit,
      ...(existingEdit?.textBox ? { textBox: existingEdit.textBox } : {}),
      ...(existingEdit?.innerBox ? { innerBox: existingEdit.innerBox } : {}),
      ...(existingEdit?.readingOrderOverride !== undefined
        ? { readingOrderOverride: existingEdit.readingOrderOverride }
        : {}),
    });
  } else if (existingEdit?.correctedTranslation !== undefined) {
    // Explicit single-region retry clears any stale manual English override for that region
    editsByRegionId.set(regionId, {
      regionId,
      revision: nextRev,
      ...(existingEdit.correctedSourceText !== undefined
        ? { correctedSourceText: existingEdit.correctedSourceText }
        : {}),
      ...(existingEdit.textBox ? { textBox: existingEdit.textBox } : {}),
      ...(existingEdit.innerBox ? { innerBox: existingEdit.innerBox } : {}),
      ...(existingEdit.readingOrderOverride !== undefined
        ? { readingOrderOverride: existingEdit.readingOrderOverride }
        : {}),
    });
  }

  activeJobController?.abort();
  const controller = new AbortController();
  activeJobController = controller;
  cancelBtn.disabled = false;

  try {
    const source = await buildPageSourceInput(ctx.page, pageIdx);
    const prevJobResult = renderInputsToJobResult(ctx.page);
    const settings = buildPipelineSettings({
      bypassTranslationCache: options.bypassTranslationCache ?? true,
    });

    const retried = await retryRegion(
      source,
      settings,
      regionId,
      prevJobResult,
      controller.signal,
      { bypassTranslationCache: options.bypassTranslationCache ?? true },
    );

    if (retried.stale || pages[pageIdx]?.asset.generation !== source.generation) {
      setStatus("stale", "Discarded stale retry response.");
      return;
    }

    if (retried.status === "cancelled") {
      setStatus("cancelled", "Retry cancelled cleanly.");
      return;
    }

    if (retried.status === "failed" && retried.error?.stage === "policy") {
      setStatus("failed", retried.error.message);
      return;
    }

    ctx.page.jobResult = retried;
    ctx.page.regions = pageResultToRenderInputs(retried);
    recomputeAllRenderPlans();
    renderRegionListAndInspector();
    setStatus(
      retried.status === "completed" ? "completed" : "failed",
      retried.status === "completed"
        ? `Updated ${regionId} (${retried.ocrFromCache ? "OCR cache HIT" : "fresh OCR"}).`
        : (retried.error?.message ?? "Retry failed; original preserved."),
      {
        total: ctx.page.regions.length,
        completed: ctx.page.regions.filter((r) => r.status === "translated").length,
      },
      `cache: OCR ${retried.ocrFromCache ? "HIT" : "miss"}`,
    );
  } finally {
    if (activeJobController === controller) {
      activeJobController = null;
      cancelBtn.disabled = true;
    }
  }
}

filePicker.addEventListener("change", async () => {
  const files = filePicker.files;
  if (!files || files.length === 0) return;

  activeJobController?.abort();
  for (const old of pages) {
    URL.revokeObjectURL(old.asset.objectUrl);
  }

  globalGeneration += 1;
  const decoded: DemoPageState[] = [];
  for (let i = 0; i < files.length; i += 1) {
    const file = files[i];
    if (!file) continue;
    const sourceId = `src-${globalGeneration}-p${i + 1}-${file.name}`;
    const asset = await decodeImageFile(file, sourceId, globalGeneration);
    decoded.push({ asset, regions: [] });
  }

  pages = decoded;
  selectedPageIndex = 0;
  selectedRegionId = null;
  cropState.bounds = null;
  editsByRegionId.clear();
  editRevisions.clear();
  explicitOrderByPage.clear();
  history.clear();
  updateUndoRedoButtons();
  canvasPreviewCard.hidden = true;

  createPagesDom();
  recomputeAllRenderPlans();
  renderRegionListAndInspector();
  setStatus(
    "idle",
    `Loaded ${pages.length} image(s). Review origins & consent, then click Translate.`,
    { total: 0, completed: 0 },
    "cache: ready",
  );
});

scopeFullBtn.addEventListener("click", () => {
  cropState.enabled = false;
  scopeFullBtn.classList.add("active");
  scopeFullBtn.setAttribute("aria-pressed", "true");
  scopeRegionBtn.classList.remove("active");
  scopeRegionBtn.setAttribute("aria-pressed", "false");
  cropControlsPanel.hidden = true;
  clearCropBtn.hidden = true;
  for (const p of pages) renderCropBox(p);
});

scopeRegionBtn.addEventListener("click", () => {
  cropState.enabled = true;
  if (!cropState.bounds) {
    cropState.bounds = { x: 0.1, y: 0.1, width: 0.5, height: 0.4 };
  }
  scopeRegionBtn.classList.add("active");
  scopeRegionBtn.setAttribute("aria-pressed", "true");
  scopeFullBtn.classList.remove("active");
  scopeFullBtn.setAttribute("aria-pressed", "false");
  cropControlsPanel.hidden = false;
  syncCropInputsFromState();
  for (const p of pages) renderCropBox(p);
});

clearCropBtn.addEventListener("click", () => {
  cropState.bounds = null;
  clearCropBtn.hidden = true;
  for (const p of pages) renderCropBox(p);
});

for (const input of [cropXInput, cropYInput, cropWInput, cropHInput]) {
  input.addEventListener("change", () => {
    const x = Math.max(0, Math.min(0.95, Number(cropXInput.value) || 0));
    const y = Math.max(0, Math.min(0.95, Number(cropYInput.value) || 0));
    const w = Math.max(0.05, Math.min(1 - x, Number(cropWInput.value) || 0.2));
    const h = Math.max(0.05, Math.min(1 - y, Number(cropHInput.value) || 0.2));
    cropState.bounds = { x, y, width: w, height: h };
    syncCropInputsFromState();
    for (const p of pages) renderCropBox(p);
  });
}

translateBtn.addEventListener("click", () => {
  void runTranslation();
});

cancelBtn.addEventListener("click", () => {
  activeJobController?.abort();
});

compareToggleBtn.addEventListener("click", () => {
  persistentCompareOriginal = !persistentCompareOriginal;
  syncCompareUi();
});

holdCompareBtn.addEventListener("pointerdown", () => {
  holdCompareOriginal = true;
  syncCompareUi();
});
holdCompareBtn.addEventListener("pointerup", () => {
  holdCompareOriginal = false;
  syncCompareUi();
});
holdCompareBtn.addEventListener("pointerleave", () => {
  holdCompareOriginal = false;
  syncCompareUi();
});
holdCompareBtn.addEventListener("keydown", (ev) => {
  if (ev.key === " " || ev.key === "Enter") {
    holdCompareOriginal = true;
    syncCompareUi();
  }
});
holdCompareBtn.addEventListener("keyup", () => {
  holdCompareOriginal = false;
  syncCompareUi();
});

applyEnglishBtn.addEventListener("click", () => {
  if (!selectedRegionId) return;
  const ctx = findRegionContext(selectedRegionId);
  if (!ctx) return;

  history.push(captureHistorySnapshot());
  updateUndoRedoButtons();

  const nextRev = (editRevisions.get(selectedRegionId) ?? 0) + 1;
  editRevisions.set(selectedRegionId, nextRev);
  const prevEdit = editsByRegionId.get(selectedRegionId);
  const newEnglish = editEnglishTextarea.value;

  editsByRegionId.set(selectedRegionId, {
    regionId: selectedRegionId,
    revision: nextRev,
    ...(prevEdit?.correctedSourceText !== undefined
      ? { correctedSourceText: prevEdit.correctedSourceText }
      : {}),
    correctedTranslation: newEnglish,
  });

  ctx.region.translatedText = newEnglish;
  ctx.region.status = newEnglish.trim().length > 0 ? "translated" : "untranslated";
  recomputeAllRenderPlans();
  renderRegionListAndInspector();
});

applyOcrBtn.addEventListener("click", () => {
  if (!selectedRegionId) return;
  void handleRetryOrOcrReTranslate(selectedRegionId, {
    applyOcrEdit: editOcrTextarea.value,
    bypassTranslationCache: false,
  });
});

retryRegionBtn.addEventListener("click", () => {
  if (!selectedRegionId) return;
  void handleRetryOrOcrReTranslate(selectedRegionId, {
    bypassTranslationCache: true,
  });
});

undoBtn.addEventListener("click", () => {
  const restored = history.undo(captureHistorySnapshot());
  if (restored) {
    applyHistorySnapshot(restored);
  }
});

redoBtn.addEventListener("click", () => {
  const restored = history.redo(captureHistorySnapshot());
  if (restored) {
    applyHistorySnapshot(restored);
  }
});

function shiftSelectedOrder(delta: -1 | 1): void {
  if (!selectedRegionId) return;
  const ctx = findRegionContext(selectedRegionId);
  if (!ctx) return;
  const idx = ctx.page.regions.findIndex((r) => r.id === selectedRegionId);
  const targetIdx = idx + delta;
  if (idx < 0 || targetIdx < 0 || targetIdx >= ctx.page.regions.length) return;

  history.push(captureHistorySnapshot());
  updateUndoRedoButtons();

  const reordered = [...ctx.page.regions];
  const [moved] = reordered.splice(idx, 1);
  if (!moved) return;
  reordered.splice(targetIdx, 0, moved);
  ctx.page.regions = reordered.map((r, i) => ({ ...r, orderIndex: i }));
  explicitOrderByPage.set(
    ctx.page.asset.sourceId,
    ctx.page.regions.map((r) => r.id),
  );
  recomputeAllRenderPlans();
  renderRegionListAndInspector();
}

orderEarlierBtn.addEventListener("click", () => shiftSelectedOrder(-1));
orderLaterBtn.addEventListener("click", () => shiftSelectedOrder(1));

exportCanvasBtn.addEventListener("click", () => {
  const page = pages[selectedPageIndex];
  if (!page) return;
  const measurer = createDemoTextMeasurer(comicFontLoaded);
  const fullContentRect = computeContainedContentRect(
    page.asset.width,
    page.asset.height,
    page.asset.width,
    page.asset.height,
  );
  const exportPlan = buildPageRenderPlan({
    sourceId: page.asset.sourceId,
    generation: page.asset.generation,
    sourceSize: { width: page.asset.width, height: page.asset.height },
    contentRect: fullContentRect,
    regions: page.regions,
    measurer,
  });
  exportPagePlanToCanvas(exportCanvasEl, page.asset.imageElement, exportPlan);
  canvasPreviewCard.hidden = false;
  downloadCanvasLink.href = exportCanvasEl.toDataURL("image/png");
});

providerPresetSelect.addEventListener("change", () => {
  const preset = PROVIDER_PRESETS.find((p) => p.id === providerPresetSelect.value);
  if (preset) {
    providerUrlInput.value = preset.baseUrl;
    providerModelInput.value = preset.defaultModel;
  }
  updateOriginBadges();
  syncCredentialStore();
});

workerUrlInput.addEventListener("input", updateOriginBadges);
providerUrlInput.addEventListener("input", () => {
  updateOriginBadges();
  syncCredentialStore();
});
providerKeyInput.addEventListener("input", syncCredentialStore);

testWorkerBtn.addEventListener("click", async () => {
  try {
    const health = await checkWorkerHealth(
      buildWorkerConfig(),
      networkModeSelect.value as NetworkMode,
    );
    workerHealthBadge.textContent = `OK (${health.device}, v${health.pipelineVersion})`;
  } catch (err) {
    workerHealthBadge.textContent = err instanceof Error ? err.message : "Error";
  }
});

testProviderBtn.addEventListener("click", async () => {
  try {
    const mode = consentVisionCheckbox.checked ? "vision" : "text";
    const { provider, context } = buildActiveProviderConfig(mode);
    const res = await testConnection(provider, context, {
      probeVision: consentVisionCheckbox.checked,
    });
    if (res.capabilities.imageInput === "verified") {
      cachedVisionCaps = res.capabilities;
    }
    providerHealthBadge.textContent = res.ok
      ? `OK (${res.model})`
      : `Failed (${res.errorCategory ?? "error"})`;
  } catch (err) {
    providerHealthBadge.textContent = err instanceof Error ? err.message : "Error";
  }
});

updateOriginBadges();

if (typeof document !== "undefined" && document.fonts) {
  void document.fonts.ready.then(() => {
    comicFontLoaded = document.fonts.check('700 16px "Comic Neue"') || document.fonts.size > 0;
    if (pages.length > 0) {
      recomputeAllRenderPlans();
    } else {
      statusMetricsEl.textContent = `metrics: ${comicFontLoaded ? "canvas" : "fallback"}`;
    }
  });
}
