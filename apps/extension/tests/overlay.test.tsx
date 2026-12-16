import { act } from "react";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

import type { PageRegionResult } from "@manglify/shared/pipeline";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  mountOverlayShadowDom,
  type OverlayControllerProps,
  PAGE_TURN_MARGIN_PX,
} from "../src/overlay.js";

function makeRegions(): PageRegionResult[] {
  return [
    {
      id: "img-1::b1",
      workerRegionId: "b1",
      sourceId: "img-1",
      generation: 1,
      orderIndex: 0,
      kind: "speech",
      vertical: true,
      textBox: { x: 0.6, y: 0.1, width: 0.25, height: 0.2 },
      innerBox: { x: 0.58, y: 0.08, width: 0.3, height: 0.24 },
      fillHex: "#FFFFFF",
      sourceText: "最初の一行",
      effectiveSourceText: "最初の一行",
      confidence: 0.94,
      translatedText: "First bubble",
      status: "translated",
      providerId: "ollama",
      model: "qwen2.5:7b",
    },
    {
      id: "img-1::b2",
      workerRegionId: "b2",
      sourceId: "img-1",
      generation: 1,
      orderIndex: 1,
      kind: "sfx",
      vertical: false,
      textBox: { x: 0.1, y: 0.5, width: 0.3, height: 0.15 },
      sourceText: "ドン！",
      effectiveSourceText: "ドン！",
      confidence: null,
      translatedText: "BOOM!",
      status: "translated",
      providerId: "ollama",
      model: "qwen2.5:7b",
    },
  ];
}

describe("Shadow DOM overlay, pointer passthrough, compare, edit precedence, and accessibility", () => {
  let hostEl: HTMLElement | null = null;
  let root: Root | null = null;

  beforeEach(() => {
    document.body.innerHTML = `<main><img id="target-img" src="https://manga.example/p1.png" width="800" height="1200" /></main>`;
    const img = document.getElementById("target-img") as HTMLImageElement;
    Object.defineProperty(img, "naturalWidth", { value: 800, configurable: true });
    Object.defineProperty(img, "naturalHeight", { value: 1200, configurable: true });
    img.getBoundingClientRect = () => new DOMRect(40, 20, 800, 1200);
  });

  afterEach(() => {
    if (root) {
      act(() => {
        root?.unmount();
      });
    }
    hostEl?.remove();
    hostEl = null;
    root = null;
  });

  it("mounts inside isolated Shadow DOM with pointer-events passthrough outside inspect mode and keeps FAB clear of page-turn zones", async () => {
    const img = document.getElementById("target-img") as HTMLImageElement;
    const onTranslate = vi.fn();
    const props: OverlayControllerProps = {
      origin: "https://manga.example",
      sourceLang: "auto",
      readingDirection: "rtl",
      scope: "page",
      showSfx: true,
      compareOriginal: false,
      inspectMode: false,
      drawerOpen: false,
      fabPosition: { x: 10, y: 200 },
      progress: {
        sourceId: "img-1",
        generation: 1,
        stage: "completed",
        totalRegions: 2,
        completedRegions: 2,
        failedRegions: 0,
      },
      pages: [
        {
          sourceId: "img-1",
          generation: 1,
          element: img,
          sourceSize: { width: 800, height: 1200 },
          regions: makeRegions(),
        },
      ],
      onTranslate,
      onCancel: vi.fn(),
      onRetryRegion: vi.fn(),
      onApplyEnglishEdit: vi.fn(),
      onApplyOcrEdit: vi.fn(),
      onChangeProps: vi.fn(),
      onSaveFabPosition: vi.fn(),
      onRequestVisibleCapture: vi.fn(),
      onConfirmVisibleCapture: vi.fn(),
      onRetryInterruptedJob: vi.fn(),
    };

    const mounted = mountOverlayShadowDom({
      stylesheetUrl: "chrome-extension://test/content-scripts/content.css",
    });
    hostEl = mounted.host;
    root = createRoot(mounted.mountNode);

    await act(async () => {
      root?.render(mounted.renderElement(props));
    });

    const shadow = hostEl.shadowRoot;
    expect(shadow).not.toBeNull();
    const link = shadow?.querySelector('link[rel="stylesheet"]') as HTMLLinkElement | null;
    expect(link?.getAttribute("href")).toBe("chrome-extension://test/content-scripts/content.css");

    // Outside inspect mode, overlay layer and bubble items allow scroll/pinch passthrough
    const overlayRoot = shadow?.querySelector(
      '[data-testid="manglify-overlay-root"]',
    ) as HTMLElement;
    expect(overlayRoot.style.pointerEvents).toBe("none");
    const bubble = shadow?.querySelector('[data-region-id="img-1::b1"]') as HTMLElement;
    expect(bubble.style.pointerEvents).toBe("none");
    expect(bubble.textContent).toContain("First bubble");

    // FAB clamps outside page-turn edge zones (>= PAGE_TURN_MARGIN_PX)
    const fab = shadow?.querySelector('[data-testid="manglify-fab"]') as HTMLElement;
    expect(Number.parseFloat(fab.style.left)).toBeGreaterThanOrEqual(PAGE_TURN_MARGIN_PX);
  });

  it("compare toggle and hold-to-compare hide overlays with ZERO network calls; SFX toggle hides sfx items", async () => {
    const img = document.getElementById("target-img") as HTMLImageElement;
    const networkSpy = vi.fn();
    globalThis.fetch = networkSpy as unknown as typeof fetch;

    const mounted = mountOverlayShadowDom({
      stylesheetUrl: "chrome-extension://test/content-scripts/content.css",
    });
    hostEl = mounted.host;
    root = createRoot(mounted.mountNode);

    let currentProps: OverlayControllerProps = {
      origin: "https://manga.example",
      sourceLang: "ja",
      readingDirection: "rtl",
      scope: "page",
      showSfx: true,
      compareOriginal: false,
      inspectMode: false,
      drawerOpen: true,
      fabPosition: { x: 100, y: 200 },
      progress: {
        sourceId: "img-1",
        generation: 1,
        stage: "completed",
        totalRegions: 2,
        completedRegions: 2,
        failedRegions: 0,
      },
      pages: [
        {
          sourceId: "img-1",
          generation: 1,
          element: img,
          sourceSize: { width: 800, height: 1200 },
          regions: makeRegions(),
        },
      ],
      onTranslate: networkSpy,
      onCancel: vi.fn(),
      onRetryRegion: networkSpy,
      onApplyEnglishEdit: vi.fn(),
      onApplyOcrEdit: networkSpy,
      onChangeProps: (patch) => {
        currentProps = { ...currentProps, ...patch };
      },
      onSaveFabPosition: vi.fn(),
      onRequestVisibleCapture: vi.fn(),
      onConfirmVisibleCapture: vi.fn(),
      onRetryInterruptedJob: vi.fn(),
    };

    await act(async () => {
      root?.render(mounted.renderElement(currentProps));
    });

    const shadow = hostEl.shadowRoot;
    if (!shadow) throw new Error("Expected shadowRoot");
    expect(shadow.querySelectorAll("[data-region-id]").length).toBe(2);

    // Hold-to-compare hides overlays without network requests
    const holdBtn = shadow.querySelector('[data-testid="hold-compare-btn"]') as HTMLButtonElement;
    await act(async () => {
      holdBtn.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    });
    expect(
      (shadow.querySelector('[data-testid="pages-overlay-layer"]') as HTMLElement).getAttribute(
        "data-comparing",
      ),
    ).toBe("true");
    await act(async () => {
      holdBtn.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));
    });
    expect(
      (shadow.querySelector('[data-testid="pages-overlay-layer"]') as HTMLElement).getAttribute(
        "data-comparing",
      ),
    ).toBe("false");
    expect(networkSpy).not.toHaveBeenCalled();

    // SFX toggle hides SFX bubble without touching network
    await act(async () => {
      root?.render(mounted.renderElement({ ...currentProps, showSfx: false }));
    });
    expect(shadow.querySelectorAll("[data-region-id]").length).toBe(1);
    expect(networkSpy).not.toHaveBeenCalled();
  });

  it("inspect mode shows source text, confidence (or unavailable when null), provider, single-region retry, and manual edit precedence", async () => {
    const img = document.getElementById("target-img") as HTMLImageElement;
    const onApplyEnglishEdit = vi.fn();
    const onRetryRegion = vi.fn();

    const mounted = mountOverlayShadowDom({
      stylesheetUrl: "chrome-extension://test/content-scripts/content.css",
    });
    hostEl = mounted.host;
    root = createRoot(mounted.mountNode);

    const regions = makeRegions();
    await act(async () => {
      root?.render(
        mounted.renderElement({
          origin: "https://manga.example",
          sourceLang: "ja",
          readingDirection: "rtl",
          scope: "page",
          showSfx: true,
          compareOriginal: false,
          inspectMode: true,
          drawerOpen: true,
          fabPosition: { x: 100, y: 200 },
          progress: {
            sourceId: "img-1",
            generation: 1,
            stage: "completed",
            totalRegions: 2,
            completedRegions: 2,
            failedRegions: 0,
          },
          pages: [
            {
              sourceId: "img-1",
              generation: 1,
              element: img,
              sourceSize: { width: 800, height: 1200 },
              regions,
            },
          ],
          onTranslate: vi.fn(),
          onCancel: vi.fn(),
          onRetryRegion,
          onApplyEnglishEdit,
          onApplyOcrEdit: vi.fn(),
          onChangeProps: vi.fn(),
          onSaveFabPosition: vi.fn(),
          onRequestVisibleCapture: vi.fn(),
          onConfirmVisibleCapture: vi.fn(),
          onRetryInterruptedJob: vi.fn(),
        }),
      );
    });

    const shadow = hostEl.shadowRoot;
    if (!shadow) throw new Error("Expected shadowRoot");
    const b2 = shadow.querySelector('[data-region-id="img-1::b2"]') as HTMLElement;
    expect(b2.style.pointerEvents).toBe("auto");

    await act(async () => {
      b2.click();
    });

    // Confidence null must render "Unavailable", never fabricated
    const inspector = shadow.querySelector('[data-testid="region-inspector"]') as HTMLElement;
    expect(inspector.textContent).toContain("ドン！");
    expect(inspector.textContent).toContain("Unavailable");
    expect(inspector.textContent).toContain("ollama");

    // Apply manual English edit
    const enInput = shadow.querySelector(
      '[data-testid="inspect-english-input"]',
    ) as HTMLTextAreaElement;
    await act(async () => {
      enInput.value = "Manual SFX Boom";
      enInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const saveEnBtn = shadow.querySelector(
      '[data-testid="apply-english-btn"]',
    ) as HTMLButtonElement;
    await act(async () => {
      saveEnBtn.click();
    });
    expect(onApplyEnglishEdit).toHaveBeenCalledWith("img-1", "img-1::b2", "Manual SFX Boom");

    // Retry single region
    const retryBtn = shadow.querySelector('[data-testid="retry-region-btn"]') as HTMLButtonElement;
    await act(async () => {
      retryBtn.click();
    });
    expect(onRetryRegion).toHaveBeenCalledWith("img-1", "img-1::b2");
  });

  it("labels whole-chapter scope clearly as All Panels (N) and renders Retry Failed when panels fail", async () => {
    const img = document.getElementById("target-img") as HTMLImageElement;
    const mounted = mountOverlayShadowDom({
      stylesheetUrl: "chrome-extension://test/content-scripts/content.css",
    });
    hostEl = mounted.host;
    root = createRoot(mounted.mountNode);
    const onRetryFailed = vi.fn();

    await act(async () => {
      root?.render(
        mounted.renderElement({
          origin: "https://reader.example",
          sourceLang: "ko",
          readingDirection: "vertical-strip",
          scope: "chapter",
          showSfx: false,
          compareOriginal: false,
          inspectMode: false,
          drawerOpen: true,
          fabPosition: { x: 100, y: 120 },
          estimatedChapterPages: 69,
          progress: null,
          chapterProgress: {
            total: 69,
            completed: 23,
            pending: 0,
            failed: 46,
            status: "paused",
          },
          pages: [
            {
              sourceId: "img-1",
              generation: 1,
              element: img,
              sourceSize: { width: 800, height: 1200 },
              regions: [],
            },
          ],
          onTranslate: vi.fn(),
          onCancel: vi.fn(),
          onRetryFailed,
          onRetryRegion: vi.fn(),
          onApplyEnglishEdit: vi.fn(),
          onApplyOcrEdit: vi.fn(),
          onChangeProps: vi.fn(),
          onSaveFabPosition: vi.fn(),
          onRequestVisibleCapture: vi.fn(),
          onConfirmVisibleCapture: vi.fn(),
          onRetryInterruptedJob: vi.fn(),
        }),
      );
    });

    const shadow = mounted.host.shadowRoot;
    if (!shadow) throw new Error("Expected shadowRoot");
    const chapterScopeBtn = shadow.querySelector('[data-testid="scope-chapter"]') as HTMLElement;
    expect(chapterScopeBtn.textContent).toBe("All Panels (69)");
    expect(chapterScopeBtn.textContent).not.toContain("Chapter (69)");

    const statusBox = shadow.querySelector('[data-testid="chapter-progress"]') as HTMLElement;
    expect(statusBox.textContent).toContain("23/69 panels");
    expect(statusBox.textContent).toContain("46 failed");

    const retryFailedBtn = shadow.querySelector(
      '[data-testid="retry-failed-btn"]',
    ) as HTMLButtonElement;
    expect(retryFailedBtn).not.toBeNull();
    await act(async () => {
      retryFailedBtn.click();
    });
    expect(onRetryFailed).toHaveBeenCalledTimes(1);
  });

  it("renders all bubble fills behind all bubble text layers so close bubbles never mask neighbor text", async () => {
    const img = document.getElementById("target-img") as HTMLImageElement;
    const mounted = mountOverlayShadowDom({
      stylesheetUrl: "chrome-extension://test/content-scripts/content.css",
    });
    hostEl = mounted.host;
    root = createRoot(mounted.mountNode);

    const closeRegions: PageRegionResult[] = [
      {
        id: "img-1::b1",
        workerRegionId: "b1",
        sourceId: "img-1",
        generation: 1,
        orderIndex: 0,
        kind: "speech",
        vertical: false,
        textBox: { x: 0.1, y: 0.2, width: 0.28, height: 0.12 },
        innerBox: { x: 0.08, y: 0.18, width: 0.34, height: 0.16 },
        fillHex: "#FFFFFF",
        sourceText: "最初",
        effectiveSourceText: "最初",
        confidence: 0.95,
        translatedText: "First bubble text",
        status: "translated",
        providerId: "ollama",
        model: "qwen2.5:7b",
      },
      {
        id: "img-1::b2",
        workerRegionId: "b2",
        sourceId: "img-1",
        generation: 1,
        orderIndex: 1,
        kind: "speech",
        vertical: false,
        textBox: { x: 0.36, y: 0.2, width: 0.28, height: 0.12 },
        innerBox: { x: 0.32, y: 0.18, width: 0.36, height: 0.16 },
        fillHex: "#FFFFFF",
        sourceText: "次",
        effectiveSourceText: "次",
        confidence: 0.95,
        translatedText: "Second bubble text",
        status: "translated",
        providerId: "ollama",
        model: "qwen2.5:7b",
      },
    ];

    await act(async () => {
      root?.render(
        mounted.renderElement({
          origin: "https://reader.example",
          sourceLang: "ko",
          readingDirection: "vertical-strip",
          scope: "chapter",
          showSfx: false,
          compareOriginal: false,
          inspectMode: false,
          drawerOpen: false,
          fabPosition: { x: 100, y: 120 },
          progress: null,
          pages: [
            {
              sourceId: "img-1",
              generation: 1,
              element: img,
              sourceSize: { width: 800, height: 1200 },
              regions: closeRegions,
            },
          ],
          onTranslate: vi.fn(),
          onCancel: vi.fn(),
          onRetryRegion: vi.fn(),
          onApplyEnglishEdit: vi.fn(),
          onApplyOcrEdit: vi.fn(),
          onChangeProps: vi.fn(),
          onSaveFabPosition: vi.fn(),
          onRequestVisibleCapture: vi.fn(),
          onConfirmVisibleCapture: vi.fn(),
          onRetryInterruptedJob: vi.fn(),
        }),
      );
    });

    const shadow = mounted.host.shadowRoot;
    if (!shadow) throw new Error("Expected shadowRoot");
    const pageLayer = shadow.querySelector('[data-page-overlay="img-1"]') as HTMLElement;
    const b1Text = pageLayer.querySelector('[data-region-id="img-1::b1"]') as HTMLElement;
    const b2Text = pageLayer.querySelector('[data-region-id="img-1::b2"]') as HTMLElement;
    expect(b1Text.style.background).toBe("transparent");
    expect(b2Text.style.background).toBe("transparent");
    expect(Number(b1Text.style.zIndex)).toBeGreaterThan(1);
    const fillPatches = pageLayer.querySelectorAll('[data-bubble-fill="true"]');
    expect(fillPatches.length).toBeGreaterThanOrEqual(2);
  });

  it("clamps bubble textCover fill near boxPx so an oversized textBox never paints over artwork", async () => {
    const img = document.createElement("img");
    img.src = "https://reader.example/page-clamp.png";
    img.getBoundingClientRect = () => new DOMRect(0, 0, 800, 1200);
    Object.defineProperty(img, "naturalWidth", { value: 800, configurable: true });
    Object.defineProperty(img, "naturalHeight", { value: 1200, configurable: true });
    document.body.appendChild(img);

    const mounted = mountOverlayShadowDom({
      stylesheetUrl: "chrome-extension://test/content-scripts/content.css",
    });
    hostEl = mounted.host;
    root = createRoot(mounted.mountNode);

    const regions: PageRegionResult[] = [
      {
        id: "img-clamp::b1",
        workerRegionId: "b1",
        sourceId: "img-clamp",
        generation: 1,
        kind: "speech",
        orderIndex: 0,
        // Intentionally oversized textBox extending 300px below innerBox (reproducing stray merge)
        textBox: { x: 0.15, y: 0.2, width: 0.5, height: 0.45 },
        innerBox: { x: 0.2, y: 0.2, width: 0.4, height: 0.12 },
        fillHex: "#FFFFFF",
        vertical: false,
        sourceText: "찢어질 것 같아",
        effectiveSourceText: "찢어질 것 같아",
        confidence: 0.95,
        translatedText: "It feels like it's about to tear",
        status: "translated",
        providerId: "ollama",
        model: "qwen2.5:7b",
      },
    ];

    await act(async () => {
      root?.render(
        mounted.renderElement({
          origin: "https://reader.example",
          sourceLang: "ko",
          readingDirection: "vertical-strip",
          scope: "chapter",
          showSfx: false,
          compareOriginal: false,
          inspectMode: false,
          drawerOpen: false,
          fabPosition: { x: 100, y: 120 },
          progress: null,
          pages: [
            {
              sourceId: "img-clamp",
              generation: 1,
              element: img,
              sourceSize: { width: 800, height: 1200 },
              regions,
            },
          ],
          onTranslate: vi.fn(),
          onCancel: vi.fn(),
          onRetryRegion: vi.fn(),
          onApplyEnglishEdit: vi.fn(),
          onApplyOcrEdit: vi.fn(),
          onChangeProps: vi.fn(),
          onSaveFabPosition: vi.fn(),
          onRequestVisibleCapture: vi.fn(),
          onConfirmVisibleCapture: vi.fn(),
          onRetryInterruptedJob: vi.fn(),
        }),
      );
    });

    const shadow = mounted.host.shadowRoot;
    if (!shadow) throw new Error("Expected shadowRoot");
    const pageLayer = shadow.querySelector('[data-page-overlay="img-clamp"]') as HTMLElement;
    const textCover = pageLayer.querySelector(
      '[data-bubble-fill-for="img-clamp::b1"]',
    ) as HTMLElement;
    const boxFill = pageLayer.querySelector(
      '[data-bubble-fill-box-for="img-clamp::b1"]',
    ) as HTMLElement;
    const boxBottom =
      Number.parseFloat(boxFill.style.top) + Number.parseFloat(boxFill.style.height);
    const coverBottom =
      Number.parseFloat(textCover.style.top) + Number.parseFloat(textCover.style.height);
    // textCover must never shoot 300px below boxFill onto artwork
    expect(coverBottom).toBeLessThanOrEqual(boxBottom + 10);
  });

  it("lets the user click-and-drag directly on the visible panel in Select Region mode to auto-translate", async () => {
    const imgTop = document.createElement("img");
    imgTop.src = "https://reader.example/p1.png";
    imgTop.getBoundingClientRect = () => new DOMRect(0, -1600, 800, 1200);
    Object.defineProperty(imgTop, "naturalWidth", { value: 800, configurable: true });
    Object.defineProperty(imgTop, "naturalHeight", { value: 1200, configurable: true });
    document.body.appendChild(imgTop);

    const imgVisible = document.createElement("img");
    imgVisible.src = "https://reader.example/p2.png";
    imgVisible.getBoundingClientRect = () => new DOMRect(100, 50, 800, 1000);
    Object.defineProperty(imgVisible, "naturalWidth", { value: 800, configurable: true });
    Object.defineProperty(imgVisible, "naturalHeight", { value: 1000, configurable: true });
    document.body.appendChild(imgVisible);

    const mounted = mountOverlayShadowDom({
      stylesheetUrl: "chrome-extension://test/content-scripts/content.css",
    });
    hostEl = mounted.host;
    root = createRoot(mounted.mountNode);

    const onTranslateRegionSelection = vi.fn();
    await act(async () => {
      root?.render(
        mounted.renderElement({
          origin: "https://reader.example",
          sourceLang: "ko",
          readingDirection: "vertical-strip",
          scope: "region",
          showSfx: false,
          compareOriginal: false,
          inspectMode: false,
          drawerOpen: true,
          fabPosition: { x: 20, y: 20 },
          progress: null,
          pages: [
            {
              sourceId: "img-top",
              generation: 1,
              element: imgTop,
              sourceSize: { width: 800, height: 1200 },
              regions: [],
            },
            {
              sourceId: "img-visible",
              generation: 1,
              element: imgVisible,
              sourceSize: { width: 800, height: 1000 },
              regions: [],
            },
          ],
          onTranslate: vi.fn(),
          onCancel: vi.fn(),
          onRetryRegion: vi.fn(),
          onApplyEnglishEdit: vi.fn(),
          onApplyOcrEdit: vi.fn(),
          onChangeProps: vi.fn(),
          onSaveFabPosition: vi.fn(),
          onRequestVisibleCapture: vi.fn(),
          onConfirmVisibleCapture: vi.fn(),
          onRetryInterruptedJob: vi.fn(),
          onTranslateRegionSelection,
        }),
      );
    });

    const shadow = mounted.host.shadowRoot;
    if (!shadow) throw new Error("Expected shadowRoot");
    const dragOverlay = shadow.querySelector('[data-testid="region-drag-overlay"]') as HTMLElement;
    expect(dragOverlay).not.toBeNull();

    // Drag a box from (260, 250) to (660, 550) over imgVisible (at x=100, y=50, 800x1000)
    await act(async () => {
      dragOverlay.dispatchEvent(
        new PointerEvent("pointerdown", {
          bubbles: true,
          clientX: 260,
          clientY: 250,
          pointerId: 1,
        }),
      );
      dragOverlay.dispatchEvent(
        new PointerEvent("pointermove", {
          bubbles: true,
          clientX: 660,
          clientY: 550,
          pointerId: 1,
        }),
      );
      dragOverlay.dispatchEvent(
        new PointerEvent("pointerup", { bubbles: true, clientX: 660, clientY: 550, pointerId: 1 }),
      );
    });

    expect(onTranslateRegionSelection).toHaveBeenCalledTimes(1);
    expect(onTranslateRegionSelection).toHaveBeenCalledWith({
      sourceId: "img-visible",
      cropBounds: {
        x: 0.2,
        y: 0.2,
        width: 0.5,
        height: 0.3,
      },
    });
  });
});
