import { buildPageRenderPlan, createFallbackTextMeasurer } from "@manglify/shared/layout";
import { describe, expect, it, vi } from "vitest";
import {
  captureElementPixels,
  computeBoundedCaptureDimensions,
  cropCapturedImageBytes,
  MAX_CAPTURE_BYTES,
  MAX_CAPTURE_PIXELS,
  mapVisibleCaptureBoxToSource,
  planBoundedTiles,
} from "../src/capture.js";
import { BackgroundOrchestrator } from "../src/jobs.js";
import { PermissionRegistry } from "../src/permissions.js";
import type { BrowserApiAdapter } from "../src/protocol.js";
import {
  computeChapterProgressSummary,
  computeElementContentRect,
  isReaderCandidate,
  ReaderScanner,
  resolveImageSourceUrl,
  selectNextAutoScrollTarget,
  selectNextChapterTargets,
  selectViewportReaderTargets,
} from "../src/scanner.js";

function makeTinyPngBytes(width = 2, height = 2): Uint8Array<ArrayBuffer> {
  // Valid 1x1 PNG bytes are sufficient for mock decode tests when createImageBitmap is stubbed,
  // or we pass a clean test stub for OffscreenCanvas / CanvasRenderingContext2D.
  const data = [
    137,
    80,
    78,
    71,
    13,
    10,
    26,
    10,
    0,
    0,
    0,
    13,
    73,
    72,
    68,
    82,
    0,
    0,
    (width >> 8) & 0xff,
    width & 0xff,
    0,
    0,
    (height >> 8) & 0xff,
    height & 0xff,
    8,
    2,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
  ];
  const buf = new ArrayBuffer(data.length);
  const view = new Uint8Array(buf);
  view.set(data);
  return view;
}

function createCaptureMockBrowserApi(
  overrides: Partial<BrowserApiAdapter> = {},
): BrowserApiAdapter {
  const grantedOrigins = new Set<string>(["http://127.0.0.1/*"]);
  const storageMap = new Map<string, unknown>();
  return {
    runtimeId: "manglify-ext-test",
    extensionOrigin: "chrome-extension://manglify-ext-test",
    getURL(p) {
      return `chrome-extension://manglify-ext-test/${p}`;
    },
    storage: {
      async get(keys) {
        if (typeof keys === "string") {
          return storageMap.has(keys) ? { [keys]: storageMap.get(keys) } : {};
        }
        const out: Record<string, unknown> = {};
        for (const k of keys) if (storageMap.has(k)) out[k] = storageMap.get(k);
        return out;
      },
      async set(items) {
        for (const [k, v] of Object.entries(items)) storageMap.set(k, v);
      },
      async remove(keys) {
        const list = Array.isArray(keys) ? keys : [keys];
        for (const k of list) storageMap.delete(k);
      },
    },
    permissions: {
      async contains({ origins }) {
        return origins.every((o) => grantedOrigins.has(o));
      },
      async request({ origins }) {
        for (const o of origins) grantedOrigins.add(o);
        return true;
      },
      async remove({ origins }) {
        for (const o of origins) grantedOrigins.delete(o);
        return true;
      },
    },
    tabs: {
      async get(tabId) {
        return { id: tabId, active: true, windowId: 1, url: "https://manga.example/read/1" };
      },
      async query() {
        return [{ id: 1, active: true, windowId: 1, url: "https://manga.example/read/1" }];
      },
      async captureVisibleTab() {
        return "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
      },
    },
    scripting: {
      async executeScript() {},
    },
    ...overrides,
  };
}

describe("Content discovery, filtering, bounded capture, and visible-area crop mapping", () => {
  it("filters non-reader icons/avatars/nav elements and detects lazy-loaded & accessible canvas candidates", () => {
    document.body.innerHTML = `
      <header>
        <img id="logo" src="https://manga.example/logo.png" width="220" height="90" />
      </header>
      <img id="avatar" class="user-avatar" src="https://manga.example/avatar.png" width="48" height="48" />
      <img id="icon" src="https://manga.example/icon.svg" width="24" height="24" />
      <main>
        <img id="page-1" data-src="https://manga.example/ch1/01.jpg" width="800" height="1200" />
        <canvas id="page-2" width="800" height="1200"></canvas>
      </main>
    `;

    const logo = document.getElementById("logo") as HTMLImageElement;
    const avatar = document.getElementById("avatar") as HTMLImageElement;
    const icon = document.getElementById("icon") as HTMLImageElement;
    const page1 = document.getElementById("page-1") as HTMLImageElement;
    const page2 = document.getElementById("page-2") as HTMLCanvasElement;

    Object.defineProperty(logo, "naturalWidth", { value: 220, configurable: true });
    Object.defineProperty(logo, "naturalHeight", { value: 90, configurable: true });
    Object.defineProperty(avatar, "naturalWidth", { value: 48, configurable: true });
    Object.defineProperty(avatar, "naturalHeight", { value: 48, configurable: true });
    Object.defineProperty(icon, "naturalWidth", { value: 24, configurable: true });
    Object.defineProperty(icon, "naturalHeight", { value: 24, configurable: true });
    Object.defineProperty(page1, "naturalWidth", { value: 800, configurable: true });
    Object.defineProperty(page1, "naturalHeight", { value: 1200, configurable: true });

    logo.getBoundingClientRect = () => new DOMRect(0, 0, 220, 90);
    avatar.getBoundingClientRect = () => new DOMRect(0, 0, 48, 48);
    icon.getBoundingClientRect = () => new DOMRect(0, 0, 24, 24);
    page1.getBoundingClientRect = () => new DOMRect(100, 120, 800, 1200);
    page2.getBoundingClientRect = () => new DOMRect(100, 1340, 800, 1200);

    expect(isReaderCandidate(logo)).toBe(false);
    expect(isReaderCandidate(avatar)).toBe(false);
    expect(isReaderCandidate(icon)).toBe(false);
    expect(isReaderCandidate(page1)).toBe(true);
    expect(isReaderCandidate(page2)).toBe(true);

    const scanner = new ReaderScanner(document, {
      onScan: () => {},
    });
    const found = scanner.scanNow();
    expect(found).toHaveLength(2);
    expect(found[0]?.url).toBe("https://manga.example/ch1/01.jpg");
    expect(found[1]?.sourceKind).toBe("canvas");
    scanner.destroy();
  });

  it("handles recycled DOM nodes changing src and notifies listeners cleanly", async () => {
    document.body.innerHTML = `<main><img id="recycled" src="https://manga.example/page-1.png" width="800" height="1200" /></main>`;
    const img = document.getElementById("recycled") as HTMLImageElement;
    Object.defineProperty(img, "naturalWidth", { value: 800, configurable: true });
    Object.defineProperty(img, "naturalHeight", { value: 1200, configurable: true });
    img.getBoundingClientRect = () => new DOMRect(0, 0, 800, 1200);

    const recycledEvents: string[] = [];
    const scannedBatches: Array<Array<{ id: string; url: string }>> = [];

    const scanner = new ReaderScanner(document, {
      onScan: (imgs) => scannedBatches.push(imgs.map((i) => ({ id: i.id, url: i.url }))),
      onNodeRecycled: (id) => recycledEvents.push(id),
    });
    scanner.observe();
    const initial = scanner.scanNow();
    expect(initial[0]?.url).toBe("https://manga.example/page-1.png");

    // Virtualized reader swaps src on same <img> node
    img.setAttribute("src", "https://manga.example/page-2.png");
    await new Promise((r) => setTimeout(r, 30));

    expect(recycledEvents.length).toBeGreaterThanOrEqual(1);
    const latest = scanner.scanNow();
    expect(latest[0]?.url).toBe("https://manga.example/page-2.png");
    expect(latest[0]?.id).not.toBe(initial[0]?.id);
    scanner.destroy();
  });

  it("computes contained content rect across letterboxing (object-fit: contain), zoom, and partial viewport visibility", () => {
    document.body.innerHTML = `<img id="letterboxed" src="https://manga.example/p.png" style="object-fit: contain;" />`;
    const img = document.getElementById("letterboxed") as HTMLImageElement;
    Object.defineProperty(img, "naturalWidth", { value: 800, configurable: true });
    Object.defineProperty(img, "naturalHeight", { value: 1200, configurable: true });

    // Container box is wider (1000x600) -> 800x1200 image scales by 0.5 to 400x600 centered at x=300
    img.getBoundingClientRect = () => new DOMRect(50, -150, 1000, 600);
    const contentRect = computeElementContentRect(img);
    expect(contentRect.scale).toBeCloseTo(0.5, 4);
    expect(contentRect.width).toBeCloseTo(400, 2);
    expect(contentRect.height).toBeCloseTo(600, 2);
    // Relative to element's own top-left box, x offset is 300px, y offset is 0px
    expect(contentRect.x).toBeCloseTo(300, 2);
    expect(contentRect.y).toBeCloseTo(0, 2);

    // Verify shared buildPageRenderPlan places an overlay accurately inside letterboxed content rect
    const plan = buildPageRenderPlan({
      sourceId: "page-1",
      generation: 1,
      sourceSize: { width: 800, height: 1200 },
      contentRect,
      measurer: createFallbackTextMeasurer(),
      regions: [
        {
          id: "r1",
          kind: "speech",
          vertical: true,
          textBox: { x: 0.25, y: 0.25, width: 0.5, height: 0.2 },
          innerBox: { x: 0.25, y: 0.25, width: 0.5, height: 0.2 },
          fillHex: "#FFFFFF",
          sourceText: "テスト",
          translatedText: "Test",
          status: "translated",
          orderIndex: 0,
        },
      ],
    });
    expect(plan.items[0]?.boxPx.x).toBeCloseTo(300 + 0.25 * 400, 1);
    expect(plan.items[0]?.boxPx.y).toBeCloseTo(0.25 * 600, 1);
  });

  it("handles same-origin readable canvas/image capture, cross-origin CDN fallback, and tainted canvas refusal", async () => {
    // 1. Readable untainted canvas
    const canvas = document.createElement("canvas");
    canvas.width = 400;
    canvas.height = 600;
    const blobBytes = makeTinyPngBytes(400, 600);
    canvas.toBlob = ((cb: BlobCallback) => {
      cb(new Blob([blobBytes], { type: "image/png" }));
    }) as typeof canvas.toBlob;

    const readableRes = await captureElementPixels(canvas);
    expect(readableRes.status).toBe("captured");
    if (readableRes.status === "captured") {
      expect(readableRes.width).toBe(400);
      expect(readableRes.height).toBe(600);
    }

    // 2. Tainted canvas throws SecurityError -> leaves original intact with actionable reason
    const tainted = document.createElement("canvas");
    tainted.width = 800;
    tainted.height = 1200;
    tainted.toBlob = (() => {
      throw new DOMException("The canvas has been tainted by cross-origin data.", "SecurityError");
    }) as typeof tainted.toBlob;

    const taintedRes = await captureElementPixels(tainted);
    expect(taintedRes.status).toBe("restricted_tainted");
    if (taintedRes.status === "restricted_tainted") {
      expect(taintedRes.message).toMatch(/tainted|cross-origin|visible/i);
    }

    // 3. Cross-origin <img> without CORS -> signals needs_background_cdn with exact CDN origin
    const cdnImg = document.createElement("img");
    cdnImg.src = "https://cdn.other.example/ch1/05.png";
    Object.defineProperty(cdnImg, "naturalWidth", { value: 800, configurable: true });
    Object.defineProperty(cdnImg, "naturalHeight", { value: 1200, configurable: true });
    const mockCanvas = {
      width: 0,
      height: 0,
      getContext: () => ({
        drawImage: () => {},
      }),
      toBlob: () => {
        throw new DOMException("Tainted canvases may not be exported.", "SecurityError");
      },
    } as unknown as HTMLCanvasElement;
    const origCreate = document.createElement.bind(document);
    const spyCreate = vi
      .spyOn(document, "createElement")
      .mockImplementation(((tag: string) =>
        tag === "canvas" ? mockCanvas : origCreate(tag)) as typeof document.createElement);

    const cdnRes = await captureElementPixels(cdnImg, { pageOrigin: "https://reader.example" });
    spyCreate.mockRestore();
    expect(cdnRes.status).toBe("needs_background_cdn");
    if (cdnRes.status === "needs_background_cdn") {
      expect(cdnRes.origin).toBe("https://cdn.other.example");
    }
  });

  it("enforces 32 MP / 16 MiB bounded scaling and 1400 px / 250 px overlap tiling", () => {
    const oversized = computeBoundedCaptureDimensions(10_000, 5_000);
    expect(oversized.downscaled).toBe(true);
    expect(oversized.targetWidth * oversized.targetHeight).toBeLessThanOrEqual(MAX_CAPTURE_PIXELS);
    expect(oversized.boundsInSource).toEqual({ x: 0, y: 0, width: 1, height: 1 });
    expect(MAX_CAPTURE_BYTES).toBe(16 * 1024 * 1024);

    const tiles = planBoundedTiles(800, 3200);
    expect(tiles.length).toBeGreaterThanOrEqual(3);
    expect(tiles[0]?.y).toBe(0);
    const last = tiles[tiles.length - 1];
    expect((last?.y ?? 0) + (last?.height ?? 0)).toBeCloseTo(1, 6);
  });

  it("visible-area capture previews and crops locally BEFORE sending, performs zero automatic prefetch, rechecks active tab/generation, and maps crop bounds back to page coordinates", async () => {
    const captureVisibleTabSpy = vi.fn(async () => "data:image/png;base64,FULLSCREEN");
    const browserApi = createCaptureMockBrowserApi({
      tabs: {
        async get(tabId) {
          return { id: tabId, active: true, windowId: 1, url: "https://manga.example/read/1" };
        },
        async query() {
          return [{ id: 1, active: true, windowId: 1, url: "https://manga.example/read/1" }];
        },
        captureVisibleTab: captureVisibleTabSpy,
      },
    });

    const registry = new PermissionRegistry({ browserApi });
    await registry.loadFromStorage();
    await registry.setWorkerConfig({
      baseUrl: "http://127.0.0.1:8000",
      route: "loopback",
      pipelineVersion: "2.0.0",
      options: { sourceLang: "ja", readingDirection: "rtl", cleaning: "solid" },
      consentGranted: true,
    });

    let cropSawViewportSize: { width: number; height: number } | null = null;
    const cropBytesReturned = makeTinyPngBytes(200, 300);
    const ocrNetworkFetch = vi.fn<typeof fetch>(async (url) => {
      if (String(url).includes("/api/v1/ocr")) {
        return new Response(
          JSON.stringify({
            version: 1,
            width: 200,
            height: 300,
            pipelineVersion: "2.0.0",
            detectedLanguage: "ja",
            bubbles: [
              {
                id: "cap-1",
                textBox: { x: 0.25, y: 0.2, width: 0.5, height: 0.4 },
                innerBox: { x: 0.25, y: 0.2, width: 0.5, height: 0.4 },
                kind: "speech",
                vertical: true,
                sourceText: "テスト",
                confidence: 0.9,
                fillHex: "#FFFFFF",
              },
            ],
            patches: [],
            timingMs: 12,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                role: "assistant",
                content: JSON.stringify({
                  lines: [{ id: "visible:cap-1::cap-1", text: "Visible region OK" }],
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    await registry.setProviderConfig({
      id: "ollama",
      revision: 1,
      baseUrl: "http://127.0.0.1:11434/v1",
      model: "qwen2.5:7b",
      route: "loopback",
      mode: "text",
      jsonMode: "auto",
      timeoutMs: 10_000,
      maxConcurrency: 1,
    });
    await browserApi.permissions.request({ origins: ["http://127.0.0.1/*"] });
    await registry.setProviderConsent("ollama", { allowVision: false, revoked: false });

    const orchestrator = new BackgroundOrchestrator({
      browserApi,
      registry,
      fetchImpl: ocrNetworkFetch,
      cropCaptureFn: async (_dataUrl, cropRectPx, viewportSize) => {
        cropSawViewportSize = viewportSize;
        expect(cropRectPx).toEqual({ x: 100, y: 150, width: 200, height: 300 });
        return { bytes: cropBytesReturned, mimeType: "image/png", width: 200, height: 300 };
      },
    });
    await orchestrator.init();

    const session = await orchestrator.activateTab(1, {
      origin: "https://manga.example",
      activatedBy: "action",
    });

    // Zero automatic screenshot prefetch on activation!
    expect(captureVisibleTabSpy).not.toHaveBeenCalled();

    // User initiates preview capture for selected box -> crops locally BEFORE sending!
    const preview = await orchestrator.handleRuntimeMessage(
      {
        type: "content:requestVisibleCapturePreview",
        generation: session.generation,
        selectionViewportRect: { x: 100, y: 150, width: 200, height: 300 },
        viewportSize: { width: 1000, height: 800 },
        devicePixelRatio: 1,
      },
      {
        id: browserApi.runtimeId,
        tab: { id: 1 },
        frameId: 0,
        url: "https://manga.example/read/1",
      },
    );

    expect(preview.ok).toBe(true);
    expect(captureVisibleTabSpy).toHaveBeenCalledTimes(1);
    expect(cropSawViewportSize).toEqual({ width: 1000, height: 800 });
    // Unrelated screen content was NOT sent to OCR yet!
    expect(ocrNetworkFetch).not.toHaveBeenCalled();

    // Verify stale generation confirmation is rejected without sending
    if (!preview.ok || preview.kind !== "visibleCapturePreview") {
      throw new Error("Expected visibleCapturePreview");
    }
    const staleConfirm = await orchestrator.handleRuntimeMessage(
      {
        type: "content:confirmVisibleCapture",
        generation: session.generation + 1,
        captureId: preview.captureId,
        sourceLang: "ja",
        readingDirection: "rtl",
      },
      {
        id: browserApi.runtimeId,
        tab: { id: 1 },
        frameId: 0,
        url: "https://manga.example/read/1",
      },
    );
    expect(staleConfirm.ok).toBe(false);
    expect(ocrNetworkFetch).not.toHaveBeenCalled();

    // Verify coordinate mapping from crop back to visible page / target element
    const mapped = mapVisibleCaptureBoxToSource(
      { x: 0.25, y: 0.2, width: 0.5, height: 0.4 },
      { x: 100, y: 150, width: 200, height: 300 },
      { x: 50, y: 50, width: 400, height: 600 },
    );
    // In viewport: x = 100 + 50 = 150 (100px into 400px target -> 0.25), width = 100/400 = 0.25
    expect(mapped.x).toBeCloseTo(0.25, 4);
    expect(mapped.y).toBeCloseTo((150 + 60 - 50) / 600, 4);
    expect(mapped.width).toBeCloseTo(0.25, 4);
    expect(mapped.height).toBeCloseTo(120 / 600, 4);

    // Edge selection at/past target right & bottom boundary clamps cleanly without violating BoxSchema
    const edgeMapped = mapVisibleCaptureBoxToSource(
      { x: 0.5, y: 0.5, width: 0.5, height: 0.5 },
      { x: 500, y: 700, width: 100, height: 100 },
      { x: 50, y: 50, width: 400, height: 600 },
    );
    expect(edgeMapped.x + edgeMapped.width).toBeLessThanOrEqual(1);
    expect(edgeMapped.y + edgeMapped.height).toBeLessThanOrEqual(1);

    // Ensure cropCapturedImageBytes helper throws cleanly when crop is invalid
    await expect(
      cropCapturedImageBytes(makeTinyPngBytes(10, 10), { x: 0, y: 0, width: 0, height: 10 }),
    ).rejects.toThrow();
  });

  it("filters linked horizontal banner ads and selects currently visible vertical-strip panels", () => {
    document.body.innerHTML = `
      <main>
        <a href="https://ads.example"><img id="ad-banner" src="https://ads.example/banner.jpg" width="728" height="200" /></a>
        <img id="p1" src="https://cdn.example/1.jpg" width="800" height="1400" />
        <img id="p2" src="https://cdn.example/2.jpg" width="800" height="1400" />
        <img id="p3" src="https://cdn.example/3.jpg" width="800" height="1400" />
      </main>
    `;
    const ad = document.getElementById("ad-banner") as HTMLImageElement;
    const p1 = document.getElementById("p1") as HTMLImageElement;
    const p2 = document.getElementById("p2") as HTMLImageElement;
    const p3 = document.getElementById("p3") as HTMLImageElement;
    ad.getBoundingClientRect = () => new DOMRect(0, 0, 728, 200);
    p1.getBoundingClientRect = () => new DOMRect(0, -1600, 800, 1400);
    p2.getBoundingClientRect = () => new DOMRect(0, -100, 800, 1400);
    p3.getBoundingClientRect = () => new DOMRect(0, 1300, 800, 1400);

    expect(isReaderCandidate(ad)).toBe(false);
    expect(isReaderCandidate(p1)).toBe(true);

    let scanned: import("../src/protocol.js").RegisteredImageDescriptor[] = [];
    const scanner = new ReaderScanner(document, {
      onScan: (imgs) => {
        scanned = imgs;
      },
    });
    scanner.scanNow();
    expect(scanned).toHaveLength(3);

    const targets = selectViewportReaderTargets(scanned, (id) => scanner.getElementById(id), 900);
    expect(targets).toHaveLength(1);
    expect(targets[0]?.url).toContain("/2.jpg");
    scanner.destroy();
  });

  it("prefers real data-src URL over lazy-load GIF placeholders and picks next visible/lookahead auto-scroll panel", () => {
    document.body.innerHTML = `
      <main>
        <img id="lazy-panel" src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" data-src="https://img01.manhwa.example/ch1/02.jpg" width="800" height="1400" />
        <img id="panel-a" src="https://img01.manhwa.example/ch1/01.jpg" width="800" height="1000" />
        <img id="panel-b" src="https://img01.manhwa.example/ch1/02.jpg" width="800" height="1000" />
        <img id="panel-c" src="https://img01.manhwa.example/ch1/03.jpg" width="800" height="1000" />
        <img id="panel-d" src="https://img01.manhwa.example/ch1/04.jpg" width="800" height="1000" />
      </main>
    `;
    const lazy = document.getElementById("lazy-panel") as HTMLImageElement;
    expect(resolveImageSourceUrl(lazy)).toBe("https://img01.manhwa.example/ch1/02.jpg");

    const pa = document.getElementById("panel-a") as HTMLImageElement;
    const pb = document.getElementById("panel-b") as HTMLImageElement;
    const pc = document.getElementById("panel-c") as HTMLImageElement;
    const pd = document.getElementById("panel-d") as HTMLImageElement;
    // Viewport height = 900. panel-a is visible (0..1000), panel-b is just below (1000..2000),
    // panel-c is further below (2000..3000), panel-d is way down (3000..4000).
    lazy.remove();
    pa.getBoundingClientRect = () => new DOMRect(0, 0, 800, 1000);
    pb.getBoundingClientRect = () => new DOMRect(0, 1000, 800, 1000);
    pc.getBoundingClientRect = () => new DOMRect(0, 2000, 800, 1000);
    pd.getBoundingClientRect = () => new DOMRect(0, 3000, 800, 1000);

    let scanned: import("../src/protocol.js").RegisteredImageDescriptor[] = [];
    const scanner = new ReaderScanner(document, {
      onScan: (imgs) => {
        scanned = imgs;
      },
    });
    scanner.scanNow();
    expect(scanned).toHaveLength(4);
    const [dA, dB, , dD] = scanned;

    // 1. Nothing translated yet -> picks visible panel-a first
    const first = selectNextAutoScrollTarget(
      scanned,
      (id) => scanner.getElementById(id),
      { translatedIds: new Set(), failedIds: new Set() },
      900,
    );
    expect(first?.id).toBe(dA?.id);

    // 2. panel-a translated -> picks 1-panel lookahead panel-b (within 1.25x viewport below)
    const lookahead = selectNextAutoScrollTarget(
      scanned,
      (id) => scanner.getElementById(id),
      { translatedIds: new Set([dA?.id ?? ""]), failedIds: new Set() },
      900,
    );
    expect(lookahead?.id).toBe(dB?.id);

    // 3. panel-a & panel-b translated -> stops before panel-c (beyond lookahead distance!)
    const paused = selectNextAutoScrollTarget(
      scanned,
      (id) => scanner.getElementById(id),
      { translatedIds: new Set([dA?.id ?? "", dB?.id ?? ""]), failedIds: new Set() },
      900,
    );
    expect(paused).toBeNull();

    // 4. User scrolls far down to panel-d -> jumps straight to visible panel-d!
    pa.getBoundingClientRect = () => new DOMRect(0, -3000, 800, 1000);
    pb.getBoundingClientRect = () => new DOMRect(0, -2000, 800, 1000);
    pc.getBoundingClientRect = () => new DOMRect(0, -1000, 800, 1000);
    pd.getBoundingClientRect = () => new DOMRect(0, 0, 800, 1000);
    const jumped = selectNextAutoScrollTarget(
      scanned,
      (id) => scanner.getElementById(id),
      { translatedIds: new Set([dA?.id ?? ""]), failedIds: new Set() },
      900,
    );
    expect(jumped?.id).toBe(dD?.id);
    scanner.destroy();
  });

  it("prefers real data-src over 1x1 PNG or unloaded placeholder src and never marks failed panels complete", () => {
    document.body.innerHTML = `
      <main>
        <img id="png-lazy" src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=" data-src="https://img01.manhwa.example/ch13/25.jpg" width="800" height="1400" />
        <img id="site-lazy" src="https://manhwa.example/assets/lazy-cover.jpg" data-src="https://img01.manhwa.example/ch13/26.jpg" width="800" height="1400" />
      </main>
    `;
    const pngLazy = document.getElementById("png-lazy") as HTMLImageElement;
    const siteLazy = document.getElementById("site-lazy") as HTMLImageElement;
    Object.defineProperty(siteLazy, "naturalWidth", { value: 0, configurable: true });
    Object.defineProperty(siteLazy, "naturalHeight", { value: 0, configurable: true });

    expect(resolveImageSourceUrl(pngLazy)).toBe("https://img01.manhwa.example/ch13/25.jpg");
    expect(resolveImageSourceUrl(siteLazy)).toBe("https://img01.manhwa.example/ch13/26.jpg");

    const descriptors = [
      { id: "img-1" },
      { id: "img-2" },
      { id: "img-3" },
    ] as unknown as import("../src/protocol.js").RegisteredImageDescriptor[];

    // Even if a failed panel appears in both maps, failed takes precedence and status is paused (not completed)
    const summary = computeChapterProgressSummary({
      descriptors,
      completedIds: new Set(["img-1", "img-2"]),
      failedIds: new Set(["img-2", "img-3"]),
      inFlightIds: new Set(),
      autoScrollTranslate: true,
      scope: "chapter",
      chapterCancelled: false,
    });
    expect(summary).toEqual({
      total: 3,
      completed: 1,
      pending: 0,
      failed: 2,
      status: "paused",
    });

    // When unloaded lazy panels have height=0 before scroll, selectNextChapterTargets skips them until decoded
    const zeroEl = document.createElement("img");
    zeroEl.getBoundingClientRect = () => new DOMRect(0, 2000, 800, 0);
    const pendingZero = selectNextChapterTargets(
      [
        {
          id: "img-lazy",
          url: "https://img01.manhwa.example/ch13/27.jpg",
          origin: "https://img01.manhwa.example",
          sameOrigin: false,
          width: 800,
          height: 0,
          naturalWidth: 0,
          naturalHeight: 0,
          rect: { x: 0, y: 2000, width: 800, height: 0 },
          sourceKind: "img",
        },
      ],
      () => zeroEl,
      { translatedIds: new Set(), failedIds: new Set() },
      900,
      3,
    );
    expect(pendingZero).toHaveLength(0);

    // Chapter ordering: visible -> nearBelow (lookahead) -> above (scrolled-past middle) -> farBelow
    const mkDesc = (
      id: string,
      y: number,
    ): import("../src/protocol.js").RegisteredImageDescriptor => ({
      id,
      url: `https://img01.manhwa.example/ch13/${id}.jpg`,
      origin: "https://img01.manhwa.example",
      sameOrigin: false,
      width: 800,
      height: 1000,
      naturalWidth: 800,
      naturalHeight: 1000,
      rect: { x: 0, y, width: 800, height: 1000 },
      sourceKind: "img",
    });
    const orderDescs = [
      mkDesc("mid-above", -1200),
      mkDesc("on-screen", 100),
      mkDesc("next-below", 1200),
      mkDesc("far-below", 5000),
    ];
    const orderPicked = selectNextChapterTargets(
      orderDescs,
      () => undefined,
      { translatedIds: new Set(), failedIds: new Set() },
      900,
      4,
    );
    expect(orderPicked.map((d) => d.id)).toEqual([
      "on-screen",
      "next-below",
      "mid-above",
      "far-below",
    ]);
  });

  it("never captures a decoded lazy placeholder data-URL or spinner when expectedUrl points to real panel", async () => {
    const lazyCrossImg = document.createElement("img");
    lazyCrossImg.src = "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==";
    lazyCrossImg.setAttribute("data-src", "https://cdn.manhwa.example/ch10/42.jpg");
    Object.defineProperty(lazyCrossImg, "naturalWidth", { value: 1, configurable: true });
    Object.defineProperty(lazyCrossImg, "naturalHeight", { value: 1, configurable: true });

    const crossRes = await captureElementPixels(lazyCrossImg, {
      pageOrigin: "https://reader.example",
      expectedUrl: "https://cdn.manhwa.example/ch10/42.jpg",
    });
    expect(crossRes.status).toBe("needs_background_cdn");
    if (crossRes.status === "needs_background_cdn") {
      expect(crossRes.origin).toBe("https://cdn.manhwa.example");
    }

    const lazySameImg = document.createElement("img");
    lazySameImg.src = "https://reader.example/assets/loading-spinner.gif";
    lazySameImg.setAttribute("data-src", "https://reader.example/ch10/42.jpg");
    Object.defineProperty(lazySameImg, "naturalWidth", { value: 200, configurable: true });
    Object.defineProperty(lazySameImg, "naturalHeight", { value: 200, configurable: true });

    const sameRes = await captureElementPixels(lazySameImg, {
      pageOrigin: "https://reader.example",
      expectedUrl: "https://reader.example/ch10/42.jpg",
    });
    expect(sameRes.status).toBe("unsupported");
  });
});
