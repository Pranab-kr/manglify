import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import path from "node:path";
import { deflateSync } from "node:zlib";
import { chromium, expect, test } from "@playwright/test";

const EXTENSION_PATH = process.env.MANGLIFY_EXTENSION_PATH
  ? path.resolve(process.env.MANGLIFY_EXTENSION_PATH)
  : path.resolve(import.meta.dirname, "../.output/chrome-mv3");
const PLAYWRIGHT_CHANNEL = process.env.MANGLIFY_PLAYWRIGHT_CHANNEL || "chromium";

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

test.describe("Manglify built Chrome MV3 extension E2E", () => {
  test("loads unpacked MV3 build, configures options/popup, translates JA/KO/ZH, crops, resizes, compares, edits, cancels, blocks denied CDN, and reopens from cache", async () => {
    let ocrCalls = 0;
    let missNextPanel = false;
    let llmCalls = 0;
    let cdnCalls = 0;
    let lastOcrWidth = 0;
    let lastOcrHeight = 0;
    let delayNextLlm = false;
    let releaseDelayedLlm: () => void = () => {};
    let notifyLlmStarted: () => void = () => {};

    const jaPng = makePng(800, 1200, [242, 242, 242]);
    const koPng = makePng(800, 1200, [230, 236, 244]);
    const zhPng = makePng(800, 1200, [244, 236, 230]);
    const lazy4Png = makePng(800, 1200, [234, 244, 234]);
    const lazy5Png = makePng(800, 1200, [244, 234, 244]);

    // 1. Denied cross-origin CDN server (on localhost while site runs on 127.0.0.1)
    const cdnServer = createServer((_req, res) => {
      cdnCalls += 1;
      res.writeHead(200, { "Content-Type": "image/png" });
      res.end(jaPng);
    });
    await new Promise<void>((resolve) => cdnServer.listen(0, "127.0.0.1", resolve));
    const cdnPort = (cdnServer.address() as { port: number }).port;

    // 2. Mock OCR Worker + OpenAI-compatible LLM server
    const apiServer = createServer(async (req, res) => {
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
            inpainting: false,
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
        if (body.length >= 24) {
          lastOcrWidth = body.readUInt32BE(16);
          lastOcrHeight = body.readUInt32BE(20);
        }
        const lang = url.searchParams.get("sourceLang");
        const detected = lang === "ko" ? "ko" : lang === "zh" ? "zh" : "ja";
        const text =
          detected === "ko" ? "한국어 대사" : detected === "zh" ? "中文台词" : "日本語のセリフ";

        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            version: 1,
            width: Math.max(1, lastOcrWidth),
            height: Math.max(1, lastOcrHeight),
            pipelineVersion: "2.0.0",
            detectedLanguage: detected,
            bubbles: missNextPanel
              ? []
              : [
                  {
                    id: "b1",
                    textBox: { x: 0.55, y: 0.12, width: 0.3, height: 0.18 },
                    innerBox: { x: 0.52, y: 0.1, width: 0.36, height: 0.22 },
                    kind: "speech",
                    vertical: detected === "ja",
                    sourceText: text,
                    confidence: 0.95,
                    fillHex: "#FFFFFF",
                  },
                ],
            patches: [],
            timingMs: 11,
          }),
        );
        missNextPanel = false;
        return;
      }

      if (req.method === "GET" && url.pathname === "/v1/models") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "qwen2.5:7b" }] }));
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
        };

        if (delayNextLlm) {
          delayNextLlm = false;
          notifyLlmStarted?.();
          await new Promise<void>((resolve) => {
            releaseDelayedLlm = resolve;
          });
        }

        const outLines = userPayload.lines.map((l) => {
          if (l.text.includes("こんにちは")) return { id: l.id, text: "Hello" };
          if (l.text.includes("한국어")) return { id: l.id, text: "Korean line translated" };
          if (l.text.includes("中文")) return { id: l.id, text: "Chinese line translated" };
          return { id: l.id, text: "Japanese line translated" };
        });

        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            id: "chat-e2e",
            model: "qwen2.5:7b",
            choices: [
              {
                index: 0,
                message: {
                  role: "assistant",
                  content: JSON.stringify({ lines: outLines }),
                },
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
    await new Promise<void>((resolve) => apiServer.listen(0, "127.0.0.1", resolve));
    const apiPort = (apiServer.address() as { port: number }).port;

    // 3. Synthetic Manga Reader Site Server
    const siteServer = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/ja.png") {
        res.writeHead(200, { "Content-Type": "image/png" });
        res.end(jaPng);
        return;
      }
      if (url.pathname === "/ko.png") {
        res.writeHead(200, { "Content-Type": "image/png" });
        res.end(koPng);
        return;
      }
      if (url.pathname === "/zh.png") {
        res.writeHead(200, { "Content-Type": "image/png" });
        res.end(zhPng);
        return;
      }
      if (url.pathname === "/lazy4.png") {
        res.writeHead(200, { "Content-Type": "image/png" });
        res.end(lazy4Png);
        return;
      }
      if (url.pathname === "/lazy5.png") {
        res.writeHead(200, { "Content-Type": "image/png" });
        res.end(lazy5Png);
        return;
      }

      if (url.pathname === "/strip") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(`<!doctype html>
          <html>
            <body style="margin:0;padding:0;background:#111;">
              <main style="display:flex;flex-direction:column;align-items:center;">
                <img id="panel-1" src="/ja.png" style="width:600px;height:1000px;display:block;" />
                <img id="panel-2" src="/ko.png" style="width:600px;height:1000px;display:block;" />
                <img id="panel-3" src="/zh.png" style="width:600px;height:1000px;display:block;" />
              </main>
            </body>
          </html>`);
        return;
      }

      const routeImg =
        url.pathname === "/ko"
          ? "/ko.png"
          : url.pathname === "/zh"
            ? "/zh.png"
            : url.pathname === "/cdn"
              ? `http://localhost:${cdnPort}/blocked.png`
              : "/ja.png";

      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html>
        <html>
          <body style="margin:0;padding:16px;background:#111;">
            <main>
              <img id="manga-page" src="${routeImg}" style="width:600px;height:900px;object-fit:contain;display:block;" />
            </main>
          </body>
        </html>`);
    });
    await new Promise<void>((resolve) => siteServer.listen(0, "127.0.0.1", resolve));
    const sitePort = (siteServer.address() as { port: number }).port;

    const context = await chromium.launchPersistentContext("", {
      channel: PLAYWRIGHT_CHANNEL,
      headless: true,
      args: [
        "--enable-unsafe-extension-debugging",
        `--disable-extensions-except=${EXTENSION_PATH}`,
        `--load-extension=${EXTENSION_PATH}`,
      ],
    });

    try {
      let [maybeSw] = context.serviceWorkers();
      if (!maybeSw) {
        maybeSw = await context.waitForEvent("serviceworker");
      }
      const sw = maybeSw;
      const extensionId = new URL(sw.url()).host;
      expect(extensionId).toBeTruthy();

      const browser = context.browser();
      if (!browser) throw new Error("Expected browser instance on persistent context");
      const browserCdp = await browser.newBrowserCDPSession();

      async function grantActiveTabAndGetTabId(
        page: import("@playwright/test").Page,
        targetUrlPrefix: string,
      ): Promise<number> {
        await page.bringToFront();
        const { targetInfos } = await browserCdp.send("Target.getTargets", {
          filter: [{ type: "tab" }],
        });
        const match = targetInfos.find((t) => t.url.startsWith(targetUrlPrefix));
        if (!match) {
          throw new Error(`No tab target found starting with ${targetUrlPrefix}`);
        }
        await browserCdp.send("Extensions.triggerAction", {
          id: extensionId,
          targetId: match.targetId,
        });
        const tabId = await sw.evaluate(async (prefix) => {
          const chromeApi = (
            globalThis as unknown as {
              chrome: {
                tabs: {
                  query: (
                    q: Record<string, never>,
                  ) => Promise<Array<{ id?: number; url?: string }>>;
                };
              };
            }
          ).chrome;
          const tabs = await chromeApi.tabs.query({});
          return tabs.find((t) => t.url?.startsWith(prefix))?.id;
        }, targetUrlPrefix);
        if (tabId === undefined) {
          throw new Error(`No chrome tab resolved for ${targetUrlPrefix}`);
        }
        return tabId;
      }

      // 1. Configure Options Page
      const optionsPage = await context.newPage();
      optionsPage.on("pageerror", (err) => console.error("[OPTIONS PAGEERROR]", err));
      await optionsPage.goto(`chrome-extension://${extensionId}/options.html`);
      await optionsPage.getByRole("button", { name: "Use dark theme" }).click({ timeout: 4000 });
      await optionsPage.getByTestId("options-worker-url").fill(`http://127.0.0.1:${apiPort}`);
      await optionsPage.getByTestId("options-worker-consent").check();
      await optionsPage.getByTestId("options-test-worker").click();
      await expect(optionsPage.getByTestId("options-worker-health-out")).toContainText("cpu-mock");

      await optionsPage.getByTestId("options-provider-url").fill(`http://127.0.0.1:${apiPort}/v1`);
      await optionsPage.getByTestId("options-save-provider").click();
      await optionsPage.getByTestId("options-provider-key").fill("sk-secret-must-not-export");
      await optionsPage.getByTestId("options-save-key").click();
      await optionsPage.getByTestId("options-provider-consent").check();
      await optionsPage.getByTestId("options-fetch-models").click();
      await expect(optionsPage.getByTestId("options-status")).toContainText("Fetched 1 model");

      await optionsPage.getByTestId("options-advanced-toggle").click();
      await optionsPage.getByTestId("options-preview-test").click();
      await expect(optionsPage.getByTestId("options-test-preview")).toContainText("qwen2.5:7b");
      await optionsPage.getByTestId("options-send-test").click();
      await expect(optionsPage.getByTestId("options-test-preview")).toContainText(
        "Text cap: verified",
      );

      await optionsPage.getByTestId("options-export-settings").click();
      const exportedVal = await optionsPage.locator("textarea[readonly]").inputValue();
      expect(exportedVal).not.toContain("sk-secret-must-not-export");
      expect(exportedVal).not.toContain("consents");

      // Reset call counters after probe
      const callsBeforePages = { ocr: ocrCalls, llm: llmCalls };

      // 2. Open synthetic JA manga page — verify NO unauthorized auto-injection before user click!
      const readerPage = await context.newPage();
      await readerPage.setViewportSize({ width: 1100, height: 1000 });
      await readerPage.goto(`http://127.0.0.1:${sitePort}/ja`);
      await expect(readerPage.locator('[data-manglify-root="true"]')).toHaveCount(0);

      // User clicks extension toolbar action on the JA tab -> grants activeTab -> open popup & click Translate Page
      const popupPage = await context.newPage();
      const targetTabId = await grantActiveTabAndGetTabId(
        readerPage,
        `http://127.0.0.1:${sitePort}/ja`,
      );

      await popupPage.goto(`chrome-extension://${extensionId}/popup.html?tabId=${targetTabId}`);
      await expect(popupPage.locator("html")).toHaveCSS("color-scheme", "dark");
      await expect(popupPage.getByTestId("popup-translate-page")).toHaveCSS(
        "background-image",
        /linear-gradient/,
      );
      await popupPage.getByRole("button", { name: "Use light theme" }).click();
      await expect(optionsPage.locator("html")).toHaveCSS("color-scheme", "light");
      await popupPage.getByTestId("popup-translate-page").click();
      await expect(popupPage.getByTestId("popup-activation-badge")).toContainText("Active");

      // Check Shadow DOM overlay on JA page + pointer-events passthrough outside inspect mode
      await readerPage.bringToFront();
      const bubbleLoc = readerPage.locator('[data-manglify-root="true"] [data-region-id$="::b1"]');
      await expect(bubbleLoc).toContainText(/Japanese line\s*translated/);
      await expect(bubbleLoc).toHaveCSS("pointer-events", "none");
      await expect(bubbleLoc).toHaveCSS("position", "absolute");
      const drawer = readerPage.getByTestId("manglify-drawer");
      await expect(drawer).toHaveCSS("background-color", "rgb(255, 253, 249)");
      await optionsPage.bringToFront();
      await optionsPage.getByRole("button", { name: "Use dark theme" }).click();
      await expect(optionsPage.locator("html")).toHaveCSS("color-scheme", "dark");
      await readerPage.bringToFront();
      await expect(drawer).toHaveCSS("background-color", "rgb(33, 31, 28)");
      await expect(drawer.getByTestId("translate-btn")).toHaveCSS(
        "background-image",
        /linear-gradient/,
      );
      await readerPage.emulateMedia({ reducedMotion: "reduce" });
      await expect(drawer).toHaveCSS("animation-name", "none");
      await readerPage.emulateMedia({ reducedMotion: "no-preference" });
      expect(ocrCalls).toBe(callsBeforePages.ocr + 1);
      expect(llmCalls).toBe(callsBeforePages.llm + 1);

      // Resize viewport -> bubble box updates and sits inside the bubble region (not stacked at 0,0)
      const boxBefore = await bubbleLoc.boundingBox();
      await readerPage.setViewportSize({ width: 760, height: 700 });
      await readerPage.waitForTimeout(150);
      const boxAfter = await bubbleLoc.boundingBox();
      expect(boxBefore).not.toBeNull();
      expect(boxAfter).not.toBeNull();
      expect((boxBefore?.x ?? 0) > 40).toBe(true);
      expect((boxBefore?.y ?? 0) > 60).toBe(true);

      // Compare toggle & Hold Original make ZERO network calls
      const beforeCompareTotal = ocrCalls + llmCalls;
      const compareBtn = readerPage.locator(
        '[data-manglify-root="true"] [data-testid="compare-toggle-btn"]',
      );
      await compareBtn.click();
      await expect(
        readerPage.locator('[data-manglify-root="true"] [data-testid="pages-overlay-layer"]'),
      ).toHaveAttribute("data-comparing", "true");
      await compareBtn.click();
      await expect(
        readerPage.locator('[data-manglify-root="true"] [data-testid="pages-overlay-layer"]'),
      ).toHaveAttribute("data-comparing", "false");
      expect(ocrCalls + llmCalls).toBe(beforeCompareTotal);

      // Inspect mode enables bubble pointer events & manual edit
      await readerPage
        .locator('[data-manglify-root="true"] [data-testid="inspect-toggle-btn"]')
        .click();
      await expect(bubbleLoc).toHaveCSS("pointer-events", "auto");
      await bubbleLoc.click();
      const enEdit = readerPage.locator(
        '[data-manglify-root="true"] [data-testid="inspect-english-input"]',
      );
      await enEdit.fill("Manual JA override");
      await readerPage
        .locator('[data-manglify-root="true"] [data-testid="apply-english-btn"]')
        .click();
      await expect(bubbleLoc).toContainText(/Manual JA\s*override/);

      // Reopen same JA page -> cache hit (0 new network calls!)
      await readerPage.reload();
      await grantActiveTabAndGetTabId(readerPage, `http://127.0.0.1:${sitePort}/ja`);
      await popupPage.goto(`chrome-extension://${extensionId}/popup.html?tabId=${targetTabId}`);
      await popupPage.getByTestId("popup-translate-page").click();
      await readerPage.bringToFront();
      await expect(bubbleLoc).toContainText(/Japanese line\s*translated/);
      expect(ocrCalls + llmCalls).toBe(beforeCompareTotal);

      // Test Manual Selection sends cropped dimensions (< 800x1200)
      await readerPage.locator('[data-manglify-root="true"] [data-testid="scope-region"]').click();
      await readerPage.locator('[data-manglify-root="true"] [data-testid="translate-btn"]').click();
      await expect(
        readerPage.locator('[data-manglify-root="true"] [data-testid="overlay-progress"]'),
      ).toContainText("Stage: completed");
      expect(lastOcrWidth).toBeLessThan(800);
      expect(lastOcrHeight).toBeLessThan(1200);

      // Test Korean (/ko) and Chinese (/zh) pages
      await readerPage.goto(`http://127.0.0.1:${sitePort}/ko`);
      await grantActiveTabAndGetTabId(readerPage, `http://127.0.0.1:${sitePort}/ko`);
      await popupPage.goto(`chrome-extension://${extensionId}/popup.html?tabId=${targetTabId}`);
      await popupPage.getByTestId("popup-translate-page").click();
      await readerPage.bringToFront();
      await readerPage
        .locator('[data-manglify-root="true"] [data-testid="drawer-source-lang"]')
        .selectOption("ko");
      await readerPage
        .locator('[data-manglify-root="true"] [data-testid="drawer-reading-dir"]')
        .selectOption("vertical-strip");
      await readerPage.locator('[data-manglify-root="true"] [data-testid="translate-btn"]').click();
      await expect(bubbleLoc).toContainText(/Korean line\s*translated/);

      await readerPage.goto(`http://127.0.0.1:${sitePort}/zh`);
      await grantActiveTabAndGetTabId(readerPage, `http://127.0.0.1:${sitePort}/zh`);
      await popupPage.goto(`chrome-extension://${extensionId}/popup.html?tabId=${targetTabId}`);
      await popupPage.getByTestId("popup-translate-page").click();
      await readerPage.bringToFront();
      await readerPage
        .locator('[data-manglify-root="true"] [data-testid="drawer-source-lang"]')
        .selectOption("zh");
      await readerPage.locator('[data-manglify-root="true"] [data-testid="translate-btn"]').click();
      await expect(bubbleLoc).toContainText(/Chinese line\s*translated/);

      // Test Cancellation aborts in-flight work cleanly
      const llmStarted = new Promise<void>((resolve) => {
        notifyLlmStarted = resolve;
      });
      delayNextLlm = true;
      await readerPage.locator('[data-manglify-root="true"] [data-testid="scope-region"]').click();
      await readerPage.locator('[data-manglify-root="true"] [data-testid="translate-btn"]').click();
      await llmStarted;
      await readerPage.locator('[data-manglify-root="true"] [data-testid="cancel-btn"]').click();
      await expect(
        readerPage.locator('[data-manglify-root="true"] [data-testid="overlay-progress"]'),
      ).toContainText("Stage: cancelled");
      releaseDelayedLlm();

      // Test Visible-First Chapter Queue (offscreen translation without scrolling, lazy insertion,
      // cancellation, and stale-session cleanup) across a multi-panel vertical strip
      await readerPage.setViewportSize({ width: 900, height: 800 });
      await readerPage.goto(`http://127.0.0.1:${sitePort}/strip`);
      await grantActiveTabAndGetTabId(readerPage, `http://127.0.0.1:${sitePort}/strip`);
      await popupPage.goto(`chrome-extension://${extensionId}/popup.html?tabId=${targetTabId}`);
      await popupPage.getByTestId("popup-translate-page").click();
      await readerPage.bringToFront();

      // Panel 1 (visible), Panel 2, AND far-offscreen Panel 3 (y=2000) ALL translate without scrolling!
      await expect(
        readerPage.locator('[data-manglify-root="true"] [data-region-id="img-1::b1"]'),
      ).toBeVisible();
      await expect(
        readerPage.locator('[data-manglify-root="true"] [data-region-id="img-2::b1"]'),
      ).toBeVisible();
      await expect(
        readerPage.locator('[data-manglify-root="true"] [data-region-id="img-3::b1"]'),
      ).toBeVisible();
      await expect(
        readerPage.locator('[data-manglify-root="true"] [data-testid="chapter-progress"]'),
      ).toContainText("3/3 panels");

      // Lazy-loaded 4th panel inserted dynamically joins the chapter queue ONCE and translates automatically
      const ocrBeforeLazy = ocrCalls;
      missNextPanel = true;
      await readerPage.evaluate(() => {
        const main = document.querySelector("main");
        const img = document.createElement("img");
        img.id = "panel-4";
        img.src = "/lazy4.png";
        img.style.cssText = "width:600px;height:1000px;display:block;";
        main?.appendChild(img);
      });
      const chapterStatus = readerPage.getByTestId("chapter-progress");
      await expect(chapterStatus).toContainText("1 panel with no text detected");
      expect(ocrCalls).toBe(ocrBeforeLazy + 1);
      await chapterStatus.getByRole("button", { name: "Panel 4" }).click({ timeout: 2000 });
      await expect(readerPage.locator("#panel-4")).toBeInViewport();
      const selectMissedArea = async () => {
        const panel = await readerPage.locator("#panel-4").boundingBox();
        if (!panel) throw new Error("Missing panel");
        await readerPage.mouse.move(panel.x + 40, panel.y + 100);
        await readerPage.mouse.down();
        await readerPage.mouse.move(panel.x + 240, panel.y + 350);
        await readerPage.mouse.up();
      };
      await selectMissedArea();
      await expect(readerPage.locator('[data-region-id="img-4::b1"]')).toBeVisible();
      await expect(chapterStatus).toContainText("4/4 panels");
      await expect(chapterStatus).not.toContainText("no text detected");
      expect(ocrCalls).toBe(ocrBeforeLazy + 2);
      expect(lastOcrWidth).toBeLessThan(800);
      expect(lastOcrHeight).toBeLessThan(1200);

      // Retrying the same crop must run OCR again and preserve the existing
      // overlay when recognition returns nothing.
      missNextPanel = true;
      await readerPage.getByTestId("scope-region").click();
      await selectMissedArea();
      await expect(readerPage.getByTestId("overlay-error-banner")).toContainText(
        "No text detected",
        { timeout: 3000 },
      );
      await expect(readerPage.locator('[data-region-id="img-4::b1"]')).toBeVisible();
      expect(ocrCalls).toBe(ocrBeforeLazy + 3);

      // Late panel + Cancel stops queued chapter work and discards late reply cleanly
      const cancelLlmStarted = new Promise<void>((resolve) => {
        notifyLlmStarted = resolve;
      });
      delayNextLlm = true;
      await readerPage.evaluate(() => {
        const main = document.querySelector("main");
        const img = document.createElement("img");
        img.id = "panel-5";
        img.src = "/lazy5.png";
        img.style.cssText = "width:600px;height:1000px;display:block;";
        main?.appendChild(img);
      });
      await cancelLlmStarted;
      await readerPage.locator('[data-manglify-root="true"] [data-testid="cancel-btn"]').click();
      await expect(
        readerPage.locator('[data-manglify-root="true"] [data-testid="overlay-progress"]'),
      ).toContainText("Stage: cancelled");
      releaseDelayedLlm();
      await readerPage.waitForTimeout(200);
      await expect(
        readerPage.locator('[data-manglify-root="true"] [data-region-id="img-5::b1"]'),
      ).toHaveCount(0);

      // Test Denied cross-origin CDN page leaves original visible and makes ZERO extension CDN requests
      await readerPage.goto(`http://127.0.0.1:${sitePort}/cdn`);
      const cdnCallsFromPageLoad = cdnCalls;
      await grantActiveTabAndGetTabId(readerPage, `http://127.0.0.1:${sitePort}/cdn`);
      await popupPage.goto(`chrome-extension://${extensionId}/popup.html?tabId=${targetTabId}`);
      await popupPage.getByTestId("popup-translate-page").click();
      await readerPage.bringToFront();
      await expect(
        readerPage.locator('[data-manglify-root="true"] [data-testid="overlay-error-banner"]'),
      ).toContainText(/CDN|permission|denied/i);
      await expect(readerPage.locator("#manga-page")).toBeVisible();
      expect(cdnCalls).toBe(cdnCallsFromPageLoad);
    } finally {
      await context.close();
      await new Promise<void>((resolve) => siteServer.close(() => resolve()));
      await new Promise<void>((resolve) => apiServer.close(() => resolve()));
      await new Promise<void>((resolve) => cdnServer.close(() => resolve()));
    }
  });
});
