import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { deflateSync } from "node:zlib";
import { expect, test } from "@playwright/test";
import { zipSync } from "fflate";

const VALID_WEBP_BASE64 = "UklGRh4AAABXRUJQVlA4TBEAAAAvA8AAAAfQ//73v/+BiOh/AAA=";

function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c ^= buf[i] ?? 0;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Buffer {
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, "ascii");
  const crcInput = Buffer.concat([typeBuf, Buffer.from(data)]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, typeBuf, Buffer.from(data), crcBuf]);
}

function makePng(width: number, height: number, rgb: [number, number, number]): Buffer {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const stride = 1 + width * 3;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * stride;
    raw[rowStart] = 0;
    for (let x = 0; x < width; x += 1) {
      const px = rowStart + 1 + x * 3;
      raw[px] = rgb[0];
      raw[px + 1] = rgb[1];
      raw[px + 2] = rgb[2];
    }
  }
  return Buffer.concat([
    sig,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

async function drawStudioSelection(page: import("@playwright/test").Page) {
  await page.getByTestId("studio-select-text").click({ timeout: 3000 });
  const stage = await page.getByTestId("page-stage-0").boundingBox();
  if (!stage) throw Error("Missing page");
  await page.mouse.move(stage.x + 240, stage.y + 190);
  await page.mouse.down();
  await page.mouse.move(stage.x + 40, stage.y + 60, { steps: 5 });
  await page.mouse.up();
  return page.getByTestId("crop-box-0");
}

test("Studio draws, moves, resizes and translates only the selected area", async ({ page }) => {
  const mocks = await startMockServers();
  try {
    await configureMockEndpoints(page, mocks.port);
    await page.getByTestId("nav-open").click();
    await page.getByTestId("home-file-input").setInputFiles({
      name: "selection.png",
      mimeType: "image/png",
      buffer: makePng(860, 1290, [242, 240, 230]),
    });
    await page.getByTestId("home-open-studio").click();
    const box = await drawStudioSelection(page);
    await expect(box).toHaveCSS("width", "200px");
    const first = await box.boundingBox();
    if (!first) throw Error("Missing selection");
    await box.hover();
    await page.mouse.down();
    await page.mouse.move(first.x + 130, first.y + 85);
    await page.mouse.up();
    const moved = await box.boundingBox();
    expect(moved?.x).toBeCloseTo(first.x + 30, 0);
    expect(moved?.y).toBeCloseTo(first.y + 20, 0);
    await page.getByLabel("Resize bottom right").hover();
    await page.mouse.down();
    await page.mouse.move(first.x + 270, first.y + 180);
    await page.mouse.up();
    await expect(box).toHaveCSS("width", "240px");
    const request = page.waitForRequest(
      (req) => req.method() === "POST" && req.url().includes("/api/v1/ocr"),
    );
    await page.getByRole("button", { name: "Translate selection" }).click();
    const bytes = (await request).postDataBuffer();
    expect(bytes?.readUInt32BE(16)).toBe(240);
    expect(bytes?.readUInt32BE(20)).toBe(160);
    await expect(page.getByTestId("studio-new-english")).toHaveValue(/First bubble line/);
    await expect(page.locator("[data-region-id]")).toHaveCount(0);
    await page.getByTestId("studio-add-region").click();
    const region = page.locator('[data-region-id*="::manual-"]');
    await expect(region).toContainText("First bubble line");
    await expect(page.locator('[data-testid^="studio-bound-"]')).toHaveCount(0);
    await page.getByRole("button", { name: "Adjust area" }).click();
    await box.focus();
    await page.keyboard.press("ArrowRight");
    await page.getByRole("button", { name: "Apply area" }).click();
    const changed = await region.boundingBox();
    await page.getByTestId("studio-undo").click();
    await expect.poll(async () => (await region.boundingBox())?.x).toBeLessThan(changed?.x ?? 0);
    await page.getByTestId("studio-select-text").click();
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("studio-select-text")).toHaveAttribute("aria-pressed", "false");
    await expect(region).toHaveCount(1);
  } finally {
    await mocks.close();
  }
});

test("touch selection stays anchored while scrolling a long strip", async ({ page, context }) => {
  await page.setViewportSize({ width: 390, height: 780 });
  await page.goto("/");
  await page.getByTestId("home-file-input").setInputFiles({
    name: "touch.png",
    mimeType: "image/png",
    buffer: makePng(600, 4200, [230, 226, 220]),
  });
  await page.getByTestId("home-open-studio").click();
  await page.getByTestId("studio-select-text").click();
  await expect(page.getByTestId("studio-export-page")).toBeHidden();
  const stage = page.getByTestId("page-stage-0");
  await page.mouse.move(160, 340);
  await page.mouse.wheel(0, 620);
  await expect.poll(() => stage.evaluate((el) => el.getBoundingClientRect().top)).toBeLessThan(0);
  const cdp = await context.newCDPSession(page);
  await cdp.send("Input.dispatchTouchEvent", {
    type: "touchStart",
    touchPoints: [{ x: 70, y: 220 }],
  });
  await cdp.send("Input.dispatchTouchEvent", {
    type: "touchMove",
    touchPoints: [{ x: 250, y: 335 }],
  });
  await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await cdp.detach();
  const box = page.getByTestId("crop-box-0");
  await expect(box).toBeInViewport({ ratio: 1 });
  const rect = await box.boundingBox();
  expect(rect?.width).toBeCloseTo(180, 0);
  expect(rect?.height).toBeCloseTo(115, 0);
  await expect(page.getByTestId("studio-add-region")).toBeInViewport({ ratio: 1, timeout: 1500 });
  await page.getByTestId("studio-new-english").fill("On the page");
  await page.getByTestId("studio-add-region").click();
  await expect(page.locator("[data-region-id]")).toContainText("On the page");
  await expect(page.locator("header")).toBeInViewport({ ratio: 1 });
  expect(await page.evaluate(() => window.scrollY)).toBe(0);
});

test("copper buttons have depth and respect reduced motion", async ({ page }) => {
  await page.goto("/");
  const primary = page.locator("label").filter({ has: page.getByTestId("home-file-input") });
  await expect(primary).toHaveCSS("background-image", /linear-gradient/, { timeout: 2000 });
  await expect(primary).toHaveCSS("box-shadow", /inset/);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await primary.hover();
  await expect(primary).toHaveCSS("transition-duration", "0s");
  await expect(primary).toHaveCSS("transform", "none");
  await expect(page.locator(".cover")).toHaveCSS("animation-name", "none");
});

test("scrolling tall artwork keeps Reader and Studio controls in reach", async ({ page }) => {
  await page.goto("/");
  await page.getByTestId("home-file-input").setInputFiles({
    name: "strip.png",
    mimeType: "image/png",
    buffer: makePng(600, 4200, [250, 247, 242]),
  });
  await page.getByTestId("home-open-reader").click();
  await page.getByTestId("view-mode-single").click();
  for (const control of ["translate-page-btn", "view-mode-vertical-strip", "studio-compare"]) {
    if (control === "view-mode-vertical-strip") {
      await page.getByTestId(control).click();
      await page.setViewportSize({ width: 390, height: 780 });
    }
    if (control === "studio-compare") await page.getByTestId("nav-studio").click();
    const stage = page.getByTestId("page-stage-0");
    await expect(stage).toBeInViewport();
    const before = await stage.evaluate((el) => el.getBoundingClientRect().top);
    await page.mouse.move(180, 480);
    await page.mouse.wheel(0, 540);
    await expect
      .poll(() => stage.evaluate((el) => el.getBoundingClientRect().top))
      .toBeLessThan(before - 100);
    expect(await page.evaluate(() => window.scrollY)).toBe(0);
    await expect(page.getByTestId(control)).toBeInViewport();
    await expect(page.locator("header")).toBeInViewport();
  }
});

test("Stop stays visible while scrolling during translation", async ({ page }) => {
  const mocks = await startMockServers();
  try {
    await configureMockEndpoints(page, mocks.port);
    await page.getByTestId("nav-open").click();
    await page.getByTestId("home-file-input").setInputFiles({
      name: "long-page.png",
      mimeType: "image/png",
      buffer: makePng(800, 4000, [242, 242, 242]),
    });
    await page.getByTestId("home-open-reader").click();
    await page.setViewportSize({ width: 390, height: 780 });
    await page.getByTestId("view-mode-single").click();
    mocks.setDelayNextLlm(true);
    await page.getByTestId("translate-page-btn").click();
    await mocks.waitForDelayedLlmStart();
    const stage = page.getByTestId("page-stage-0");
    await page.mouse.move(185, 500);
    await page.mouse.wheel(0, 1200);
    await expect.poll(() => stage.evaluate((el) => el.getBoundingClientRect().top)).toBeLessThan(0);
    for (const id of ["cancel-translation-btn", "compare-toggle", "reader-next-page"]) {
      await expect(page.getByTestId(id)).toBeInViewport({ ratio: 1 });
    }
    await page.getByTestId("cancel-translation-btn").click();
    mocks.releaseDelayedLlm();
    await expect(page.getByTestId("cancel-translation-btn")).toBeHidden();
    expect(await page.evaluate(() => window.scrollY)).toBe(0);
  } finally {
    mocks.releaseDelayedLlm();
    await mocks.close();
  }
});

test("the chosen color scheme survives navigation and reload", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Use dark theme" }).click({ timeout: 3000 });
  await page.getByTestId("nav-settings").click();
  await page.reload();
  await expect(page.locator("html")).toHaveCSS("color-scheme", "dark");
  await page.getByRole("button", { name: "Use light theme" }).click();
  await expect(page.locator("html")).toHaveCSS("color-scheme", "light");
});

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

function writeCors(res: ServerResponse): void {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
}

interface MockServerHandle {
  port: number;
  getOcrCalls: () => number;
  getLlmCalls: () => number;
  getLastGlossaryTerms: () => Array<{ source: string; target: string }>;
  setDelayNextLlm: (delay: boolean) => void;
  waitForDelayedLlmStart: () => Promise<void>;
  releaseDelayedLlm: () => void;
  close: () => Promise<void>;
}

async function startMockServers(): Promise<MockServerHandle> {
  let ocrCalls = 0;
  let llmCalls = 0;
  let lastGlossaryTerms: Array<{ source: string; target: string }> = [];
  let delayNextLlm = false;
  let releaseDelayedLlmFn: () => void = () => {};
  let notifyDelayedLlmStart: () => void = () => {};
  let delayedStartPromise = new Promise<void>((resolve) => {
    notifyDelayedLlmStart = resolve;
  });

  const server = createServer(async (req, res) => {
    writeCors(res);
    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    const url = new URL(req.url ?? "/", "http://127.0.0.1");

    if (req.method === "GET" && url.pathname === "/health") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          version: 1,
          device: "cpu-mock",
          languages: ["ja", "ko", "zh"],
          pipelineVersion: "2.0.0",
          inpainting: true,
          limits: {
            maxBytes: 16 * 1024 * 1024,
            maxPixels: 32_000_000,
            maxConcurrent: 1,
            maxQueue: 2,
          },
        }),
      );
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/v1/ocr") {
      ocrCalls += 1;
      const body = await readBody(req);
      let imgW = 800;
      let imgH = 1200;
      if (body.length >= 24 && body[0] === 0x89 && body[1] === 0x50) {
        imgW = body.readUInt32BE(16);
        imgH = body.readUInt32BE(20);
      }
      const cleaning = url.searchParams.get("cleaning");
      const isSeamStrip = imgH <= 1000 && imgW === 800 && imgH === 960;

      if (isSeamStrip) {
        // Composite 480+480 seam strip with a balloon crossing y=480 (strip y=0.35..0.65)
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            version: 1,
            width: imgW,
            height: imgH,
            pipelineVersion: "2.0.0",
            detectedLanguage: "ko",
            bubbles: [
              {
                id: "seam-b1",
                textBox: { x: 0.25, y: 0.36, width: 0.5, height: 0.28 },
                innerBox: { x: 0.22, y: 0.34, width: 0.56, height: 0.32 },
                kind: "speech",
                vertical: false,
                sourceText: "오늘 밤에 출발한다!",
                confidence: 0.96,
                fillHex: "#FFFFFF",
              },
            ],
            patches: [],
            timingMs: 12,
          }),
        );
        return;
      }

      const bubbles = [
        {
          id: "b1",
          textBox: { x: 0.55, y: 0.12, width: 0.3, height: 0.18 },
          innerBox: { x: 0.52, y: 0.1, width: 0.36, height: 0.22 },
          kind: "speech",
          vertical: true,
          sourceText: "黒鉄の誤認セリフ",
          confidence: 0.95,
          fillHex: "#FFFFFF",
        },
        {
          id: "b2",
          textBox: { x: 0.12, y: 0.45, width: 0.3, height: 0.16 },
          innerBox: { x: 0.1, y: 0.43, width: 0.34, height: 0.2 },
          kind: "sfx",
          vertical: false,
          sourceText: "ドゴォッ",
          confidence: null,
          fillHex: "#FFFFFF",
        },
      ];

      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          version: 1,
          width: imgW,
          height: imgH,
          pipelineVersion: "2.0.0",
          detectedLanguage: "ja",
          bubbles,
          patches:
            cleaning === "inpaint"
              ? [
                  {
                    id: "b1",
                    bounds: { x: 0.51, y: 0.09, width: 0.38, height: 0.24 },
                    webpBase64: VALID_WEBP_BASE64,
                  },
                ]
              : [],
          timingMs: 14,
        }),
      );
      return;
    }

    if (req.method === "GET" && url.pathname === "/v1/models") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "qwen2.5:7b" }, { id: "qwen2.5:14b" }] }));
      return;
    }

    if (req.method === "POST" && url.pathname === "/v1/chat/completions") {
      llmCalls += 1;
      const raw = (await readBody(req)).toString("utf8");
      const parsed = JSON.parse(raw) as {
        messages: Array<{ role: string; content: string }>;
      };
      const userPayload = JSON.parse(parsed.messages[1]?.content ?? "{}") as {
        lines: Array<{ id: string; text: string }>;
        glossary?: { terms?: Array<{ source: string; target: string }> };
      };
      lastGlossaryTerms = userPayload.glossary?.terms ?? [];

      if (delayNextLlm) {
        delayNextLlm = false;
        notifyDelayedLlmStart();
        await new Promise<void>((resolve) => {
          releaseDelayedLlmFn = resolve;
        });
      }

      const kuroganeTerm = lastGlossaryTerms.find((t) => t.source === "黒鉄")?.target;
      const outLines = userPayload.lines.map((l) => {
        if (l.text.includes("こんにちは")) return { id: l.id, text: "Hello" };
        if (l.text.includes("오늘 밤")) return { id: l.id, text: "We leave tonight!" };
        if (l.text.includes("正しい")) return { id: l.id, text: "Corrected Source Line" };
        if (l.text.includes("ドゴォッ")) return { id: l.id, text: "KRAAK!" };
        if (kuroganeTerm) return { id: l.id, text: `${kuroganeTerm} battle line` };
        return { id: l.id, text: "First bubble line" };
      });

      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          id: "chat-web-e2e",
          model: "qwen2.5:7b",
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: JSON.stringify({ lines: outLines }) },
              finish_reason: "stop",
            },
          ],
        }),
      );
      return;
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;

  return {
    port,
    getOcrCalls: () => ocrCalls,
    getLlmCalls: () => llmCalls,
    getLastGlossaryTerms: () => lastGlossaryTerms,
    setDelayNextLlm: (delay: boolean) => {
      delayNextLlm = delay;
      if (delay) {
        delayedStartPromise = new Promise<void>((resolve) => {
          notifyDelayedLlmStart = resolve;
        });
      }
    },
    waitForDelayedLlmStart: () => delayedStartPromise,
    releaseDelayedLlm: () => releaseDelayedLlmFn(),
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function configureMockEndpoints(page: import("@playwright/test").Page, port: number) {
  await page.goto("/settings");
  await page.getByTestId("settings-worker-url").fill(`http://127.0.0.1:${port}`);
  await page.getByTestId("settings-test-worker").click();
  await expect(page.getByTestId("settings-worker-health")).toContainText("cpu-mock");
  await expect(page.getByTestId("settings-worker-consent")).toBeChecked();

  await page.getByTestId("settings-provider-url").fill(`http://localhost:${port}/v1`);
  await page.getByTestId("settings-provider-key").fill("sk-e2e-secret-do-not-export");
  await page.getByTestId("settings-fetch-models").click();
  await expect(page.getByTestId("settings-key-status")).toContainText("Saved");
  await expect(page.getByTestId("settings-discovered-models")).toBeVisible();
  await expect(page.getByTestId("settings-provider-consent")).toBeChecked();

  await page.getByTestId("settings-advanced-toggle").click();
  await page.getByTestId("settings-preview-probe").click();
  await expect(page.getByTestId("settings-probe-preview")).toContainText("/v1/chat/completions");

  await page.getByTestId("settings-send-probe").click();
  await expect(page.getByTestId("settings-status")).toContainText(/Connected/i);
}

test.describe("Manglify Phase 5 Web Reader and Studio E2E", () => {
  test("1. reads images and CBZ with zero server upload, enforces CBR notice, switches layouts/SFX/compare, and reads offline", async ({
    page,
    context,
  }) => {
    const mocks = await startMockServers();
    const serverUploads: string[] = [];
    const externalFontRequests: string[] = [];

    page.on("request", (req) => {
      const url = req.url();
      if (url.startsWith("http://127.0.0.1:3100") && req.method() !== "GET") {
        serverUploads.push(`${req.method()} ${url}`);
      }
      if (url.includes("fonts.googleapis.com") || url.includes("fonts.gstatic.com")) {
        externalFontRequests.push(url);
      }
    });

    try {
      await configureMockEndpoints(page, mocks.port);

      await page.getByTestId("nav-open").click();
      await page.getByTestId("home-file-input").setInputFiles({
        name: "blocked.cbr",
        mimeType: "application/x-cbr",
        buffer: Buffer.from([0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0x01, 0x00]),
      });
      await expect(page.getByTestId("intake-error")).toContainText(/CBZ|RAR/i);

      const page1Png = makePng(800, 1200, [242, 242, 242]);
      const page2Png = makePng(800, 1200, [230, 238, 244]);
      const cbzBuffer = Buffer.from(zipSync({ "page10.png": page2Png, "page2.png": page1Png }));

      await page.getByTestId("home-file-input").setInputFiles({
        name: "chapter-one.cbz",
        mimeType: "application/zip",
        buffer: cbzBuffer,
      });
      await expect(page.getByTestId("loaded-chapter-summary")).toContainText("page2.png");
      await page.getByTestId("home-open-reader").click();
      await expect(page).toHaveURL(/\/reader$/);
      // Manual region selection is removed from Reader in favor of automatic bubble detection
      await expect(page.getByTestId("scope-region-btn")).toHaveCount(0);

      await page.getByTestId("translate-page-btn").click();
      await expect(page.getByTestId("reader-progress-stage")).toHaveAttribute(
        "data-stage",
        "completed",
      );

      const b1 = page.locator('[data-region-id$="::b1"]');
      const b2 = page.locator('[data-region-id$="::b2"]');
      await expect(b1).toContainText("First bubble line");
      // Default SFX preference ("preserve") leaves original SFX artwork untouched
      await expect(b2).toHaveAttribute("data-mode", "none");

      await page.getByTestId("reader-options-toggle").click();
      await page.getByTestId("sfx-preference").selectOption("caption");
      await expect(b2).toHaveAttribute("data-mode", "caption");
      await expect(b2).toContainText("KRAAK!");

      // Zero-network compare toggle and hold-to-compare
      const ocrBeforeCompare = mocks.getOcrCalls();
      const llmBeforeCompare = mocks.getLlmCalls();
      await page.getByTestId("compare-toggle").click();
      await expect(page.getByTestId("overlay-layer-0")).toHaveAttribute("data-comparing", "true");
      await page.getByTestId("compare-toggle").click();
      await expect(page.getByTestId("overlay-layer-0")).toHaveAttribute("data-comparing", "false");

      await page.getByTestId("hold-compare").dispatchEvent("pointerdown");
      await expect(page.getByTestId("overlay-layer-0")).toHaveAttribute("data-comparing", "true");
      await page.getByTestId("hold-compare").dispatchEvent("pointerup");
      await expect(page.getByTestId("overlay-layer-0")).toHaveAttribute("data-comparing", "false");

      await page.getByTestId("sfx-preference").selectOption("preserve");
      await expect(b2).toHaveAttribute("data-mode", "none");
      await page.getByTestId("sfx-preference").selectOption("clean-and-replace");
      await expect(b2).toHaveAttribute("data-mode", "bubble");
      await expect(b2).toContainText("KRAAK!");
      expect(mocks.getOcrCalls()).toBe(ocrBeforeCompare);
      expect(mocks.getLlmCalls()).toBe(llmBeforeCompare);

      await page.getByTestId("view-mode-rtl-spread").click();
      await expect(page.getByTestId("reader-rtl-spread")).toBeVisible();
      await page.getByTestId("view-mode-single").click();
      await page.keyboard.press("ArrowLeft");
      await expect(page.getByTestId("reader-page-indicator")).toContainText("Page 2 / 2");
      await page.keyboard.press("ArrowRight");
      await expect(page.getByTestId("reader-page-indicator")).toContainText("Page 1 / 2");

      // Offline reading verification
      await context.setOffline(true);
      await page.getByTestId("reader-file-input").setInputFiles({
        name: "offline-chapter.cbz",
        mimeType: "application/zip",
        buffer: cbzBuffer,
      });
      await expect(page.getByTestId("header-chapter-badge")).toContainText("offline-chapter.cbz");
      await expect(page.getByTestId("reader-page-indicator")).toContainText("Page 1 / 2");
      await page.getByTestId("reader-next-page").click();
      await expect(page.getByTestId("reader-page-indicator")).toContainText("Page 2 / 2");
      await page.getByTestId("compare-toggle").click();
      await expect(page.getByTestId("overlay-layer-1")).toHaveAttribute("data-comparing", "true");
      await context.setOffline(false);

      expect(serverUploads).toEqual([]);
      expect(externalFontRequests).toEqual([]);
    } finally {
      await context.setOffline(false);
      await mocks.close();
    }
  });

  test("2. verifies glossary invalidation (OCR HIT + TR miss), vertical-strip split seam balloon, redacted transfer review, and privacy clearing", async ({
    page,
  }) => {
    const mocks = await startMockServers();
    try {
      await configureMockEndpoints(page, mocks.port);

      const page1Png = makePng(800, 1200, [242, 242, 242]);
      const page2Png = makePng(800, 1200, [230, 238, 244]);
      const cbzBuffer = Buffer.from(zipSync({ "01.png": page1Png, "02.png": page2Png }));

      await page.getByTestId("nav-reader").click();
      await page.getByTestId("reader-file-input").setInputFiles({
        name: "seam-chapter.cbz",
        mimeType: "application/zip",
        buffer: cbzBuffer,
      });
      await page.getByTestId("translate-page-btn").click();
      await expect(page.locator('[data-region-id$="::b1"]')).toContainText("First bubble line");

      // Glossary change -> OCR HIT + Translation MISS
      await page.getByTestId("nav-glossaries").click();
      await page.getByTestId("glossary-term-source").fill("黒鉄");
      await page.getByTestId("glossary-term-target").fill("Kurogane");
      await page.getByTestId("glossary-add-term").click();
      await expect(page.getByTestId("glossary-term-row-黒鉄")).toBeVisible();

      await page.getByTestId("nav-reader").click();
      const ocrBeforeGlossary = mocks.getOcrCalls();
      const llmBeforeGlossary = mocks.getLlmCalls();
      await page.getByTestId("translate-page-btn").click();
      await expect(page.getByTestId("reader-cache-badge")).toContainText("OCR HIT");
      await expect(page.getByTestId("reader-cache-badge")).toContainText("TR miss");
      await expect(page.locator('[data-region-id$="::b1"]')).toContainText("Kurogane battle line");
      expect(mocks.getOcrCalls()).toBe(ocrBeforeGlossary);
      expect(mocks.getLlmCalls()).toBe(llmBeforeGlossary + 1);
      expect(mocks.getLastGlossaryTerms()).toContainEqual(
        expect.objectContaining({ source: "黒鉄", target: "Kurogane" }),
      );

      // Vertical-strip split seam balloon across two pages
      await page.getByTestId("view-mode-vertical-strip").click();
      await expect(page.getByTestId("reader-vertical-strip")).toBeVisible();
      await page.getByTestId("translate-chapter-btn").click();
      await expect(page.getByTestId("reader-progress-stage")).toHaveAttribute(
        "data-stage",
        "completed",
      );
      const clippedOverlays = page.locator('[data-clipped="true"]');
      await expect(clippedOverlays).toHaveCount(2);
      await expect(clippedOverlays.nth(0)).toContainText("We leave tonight!");
      await expect(clippedOverlays.nth(1)).toContainText("We leave tonight!");

      // Redacted transfer export/import review & Privacy clear controls
      await page.getByTestId("nav-settings").click();
      await page.getByTestId("settings-advanced-toggle").click();
      await page.getByTestId("settings-export-transfer").click();
      const exported = await page.getByTestId("settings-export-output").inputValue();
      expect(exported).toContain("Kurogane");
      expect(exported).not.toContain("sk-e2e-secret-do-not-export");
      expect(exported).not.toContain("consentGranted");

      await page.getByTestId("settings-import-input").fill(exported);
      await page.getByTestId("settings-review-transfer").click();
      await expect(page.getByTestId("settings-import-review-panel")).toContainText(
        "Consents reset",
      );
      await page.getByTestId("settings-confirm-import").click();
      await expect(page.getByTestId("settings-worker-consent")).not.toBeChecked();

      await page.getByTestId("nav-privacy").click();
      await page.getByTestId("privacy-clear-all").click();
      await expect(page.getByTestId("privacy-status")).toContainText("Cleared all local");
    } finally {
      await mocks.close();
    }
  });

  test("3. verifies Studio edits, undo/redo, delayed-reply precedence, expired patch fallback, 1px alignment, PNG/WebP/CBZ export & cancel, and reselect persistence", async ({
    page,
  }) => {
    const mocks = await startMockServers();
    try {
      await configureMockEndpoints(page, mocks.port);

      const studioSinglePng = makePng(800, 1200, [245, 240, 236]);
      await page.getByTestId("nav-open").click();
      await page.getByTestId("home-file-input").setInputFiles({
        name: "studio-page.png",
        mimeType: "image/png",
        buffer: studioSinglePng,
      });
      await page.getByTestId("home-open-reader").click();
      await page.getByTestId("reader-options-toggle").click();
      await page.getByTestId("reader-cleaning").selectOption("inpaint");
      await page.getByTestId("translate-page-btn").click();
      await expect(page.locator('[data-region-id$="::b1"]')).toContainText("First bubble line");

      await page.getByTestId("nav-studio").click();
      await page.locator('[data-region-id$="::b1"]').click();

      // Corrected source OCR line -> OCR cache HIT + translation miss
      const ocrBeforeSourceEdit = mocks.getOcrCalls();
      const llmBeforeSourceEdit = mocks.getLlmCalls();
      await page.getByTestId("studio-source-input").fill("正しいテキスト");
      await page.getByTestId("studio-apply-source").click();
      await expect(page.locator('[data-region-id$="::b1"]')).toContainText("Corrected Source Line");
      expect(mocks.getOcrCalls()).toBe(ocrBeforeSourceEdit);
      expect(mocks.getLlmCalls()).toBe(llmBeforeSourceEdit + 1);

      // Edited English line + Undo / Redo
      await page.getByTestId("studio-english-input").fill("Studio Edited Line");
      await page.getByTestId("studio-apply-english").click();
      await expect(page.locator('[data-region-id$="::b1"]')).toContainText("Studio Edited Line");

      await page.getByTestId("studio-undo").click();
      await expect(page.locator('[data-region-id$="::b1"]')).toContainText("Corrected Source Line");
      await page.getByTestId("studio-redo").click();
      await expect(page.locator('[data-region-id$="::b1"]')).toContainText("Studio Edited Line");

      // Add new region + remove SFX region + undo removal
      await drawStudioSelection(page);
      await page.getByTestId("studio-new-source").fill("追加セリフ");
      await page.getByTestId("studio-new-english").fill("Added Region Text");
      await page.getByTestId("studio-add-region").click();
      await expect(page.locator('[data-region-id*="::manual-"]')).toContainText(
        "Added Region Text",
      );

      await page.locator('[data-region-id$="::b2"]').click();
      await page.getByTestId("studio-remove-region").click();
      await expect(page.locator('[data-region-id$="::b2"]')).toHaveCount(0);
      await page.getByTestId("studio-undo").click();
      await expect(page.locator('[data-region-id$="::b2"]')).toHaveCount(1);

      // Expired patch fallback preview & regeneration with consent
      await page.locator('[data-region-id$="::b1"]').click();
      await page.getByTestId("studio-simulate-expired-patch").click();
      await expect(page.getByTestId("studio-expired-patch-banner")).toBeVisible();
      await expect(page.locator('[data-region-id$="::b1"]')).toHaveAttribute(
        "data-mode",
        "caption",
      );
      await page.getByTestId("studio-regenerate-patches").click();
      await expect(page.locator('[data-region-id$="::b1"]')).toHaveAttribute("data-mode", "bubble");

      // 1px coordinate parity + PNG / WebP / CBZ downloads
      const downloadPngPromise = page.waitForEvent("download");
      await page.getByTestId("studio-export-page").click();
      const pngDownload = await downloadPngPromise;
      expect(pngDownload.suggestedFilename()).toBe("studio-page-translated.png");

      const exportPlanRaw = await page.getByTestId("studio-export-plan-json").textContent();
      const exportItems = JSON.parse(exportPlanRaw ?? "[]") as Array<{
        id: string;
        boxPx: { x: number; y: number; width: number; height: number };
      }>;
      const b1OverlayEl = page.locator('[data-region-id$="::b1"]');
      const ovX = Number(await b1OverlayEl.getAttribute("data-src-box-x"));
      const ovY = Number(await b1OverlayEl.getAttribute("data-src-box-y"));
      const ovW = Number(await b1OverlayEl.getAttribute("data-src-box-w"));
      const ovH = Number(await b1OverlayEl.getAttribute("data-src-box-h"));
      const b1ExportItem = exportItems.find((it) => it.id.endsWith("::b1"));
      expect(b1ExportItem).toBeDefined();
      if (b1ExportItem) {
        expect(Math.abs(ovX - b1ExportItem.boxPx.x)).toBeLessThanOrEqual(1);
        expect(Math.abs(ovY - b1ExportItem.boxPx.y)).toBeLessThanOrEqual(1);
        expect(Math.abs(ovW - b1ExportItem.boxPx.width)).toBeLessThanOrEqual(1);
        expect(Math.abs(ovH - b1ExportItem.boxPx.height)).toBeLessThanOrEqual(1);
      }

      await page.getByTestId("studio-export-format").selectOption("webp");
      const downloadWebpPromise = page.waitForEvent("download");
      await page.getByTestId("studio-export-page").click();
      const webpDownload = await downloadWebpPromise;
      expect(webpDownload.suggestedFilename()).toBe("studio-page-translated.webp");

      const downloadCbzPromise = page.waitForEvent("download");
      await page.getByTestId("studio-export-cbz").click();
      const cbzDownload = await downloadCbzPromise;
      expect(cbzDownload.suggestedFilename()).toMatch(/\.cbz$/);

      // Manual English edit survives delayed background translation reply
      await page.getByTestId("nav-reader").click();
      await page.locator('[data-region-id$="::b1"]').click();
      mocks.setDelayNextLlm(true);
      await page.getByTestId("reader-retry-region").click();
      await mocks.waitForDelayedLlmStart();

      await page.getByTestId("nav-studio").click();
      await page.locator('[data-region-id$="::b1"]').click();
      await page.getByTestId("studio-english-input").fill("Manual Edit Wins Over Late Reply");
      await page.getByTestId("studio-apply-english").click();
      await expect(page.locator('[data-region-id$="::b1"]')).toContainText(
        "Manual Edit Wins Over Late Reply",
      );

      mocks.releaseDelayedLlm();
      await page.waitForTimeout(150);
      await expect(page.locator('[data-region-id$="::b1"]')).toContainText(
        "Manual Edit Wins Over Late Reply",
      );

      // Saved edits remain attached after reloading and reselecting the exact same file
      await page.reload();
      await page.getByTestId("nav-open").click();
      await page.getByTestId("home-file-input").setInputFiles({
        name: "studio-page.png",
        mimeType: "image/png",
        buffer: studioSinglePng,
      });
      await page.getByTestId("home-open-studio").click();
      await expect(page.locator('[data-region-id$="::b1"]')).toContainText(
        "Manual Edit Wins Over Late Reply",
      );
      await expect(page.locator('[data-region-id*="::manual-"]')).toContainText(
        "Added Region Text",
      );

      // Multi-page CBZ export cancellation
      const manyPages: Record<string, Uint8Array> = {};
      for (let i = 1; i <= 45; i += 1) {
        manyPages[`p${String(i).padStart(2, "0")}.png`] = studioSinglePng;
      }
      await page.getByTestId("nav-reader").click();
      await page.getByTestId("reader-file-input").setInputFiles({
        name: "cancel-chapter.cbz",
        mimeType: "application/zip",
        buffer: Buffer.from(zipSync(manyPages)),
      });
      await expect(page.getByTestId("reader-page-indicator")).toContainText("Page 1 / 45");
      await page.getByTestId("reader-goto-studio").click();
      await expect(page.getByTestId("studio-export-cbz")).toContainText("Export CBZ (45p)");
      await page.getByTestId("studio-export-cbz").click();
      await page.getByTestId("studio-export-cancel").click();
      await expect(page.getByTestId("studio-export-status")).toContainText(/cancelled/i);
    } finally {
      await mocks.close();
    }
  });
});
