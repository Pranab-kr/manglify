import { deflateSync } from "node:zlib";
import { expect, type Page, test } from "@playwright/test";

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

function makeSyntheticPng(width: number, height: number, rgb: [number, number, number]): Buffer {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = 1 + width * 3;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * stride;
    raw[rowStart] = 0; // filter none
    for (let x = 0; x < width; x += 1) {
      const px = rowStart + 1 + x * 3;
      raw[px] = rgb[0];
      raw[px + 1] = rgb[1];
      raw[px + 2] = rgb[2];
    }
  }

  const compressed = deflateSync(raw);
  return Buffer.concat([
    sig,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", compressed),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function makeTwoBubbleOcrPayload(b1Text: string, b2Text: string) {
  return {
    version: 1,
    width: 800,
    height: 1200,
    pipelineVersion: "2.0.0",
    detectedLanguage: "ja",
    bubbles: [
      {
        id: "b1",
        textBox: { x: 0.6, y: 0.12, width: 0.28, height: 0.16 },
        innerBox: { x: 0.58, y: 0.1, width: 0.32, height: 0.2 },
        kind: "speech",
        vertical: true,
        sourceText: b1Text,
        confidence: 0.96,
        fillHex: "#FFFFFF",
      },
      {
        id: "b2",
        textBox: { x: 0.12, y: 0.55, width: 0.28, height: 0.16 },
        innerBox: { x: 0.1, y: 0.53, width: 0.32, height: 0.2 },
        kind: "speech",
        vertical: false,
        sourceText: b2Text,
        confidence: 0.94,
        fillHex: "#FFFFFF",
      },
    ],
    patches: [],
    timingMs: 32,
  };
}

async function grantBothConsents(page: Page): Promise<void> {
  await page.locator("#consent-ocr").check();
  await page.locator("#consent-translation").check();
}

test.describe("Manglify Phase 3 local browser demo harness", () => {
  test("end-to-end translate, viewport resize recompute, canvas export, undo/redo, retry, cached OCR edit, and compare zero-network", async ({
    page,
  }) => {
    let ocrRequests = 0;
    let translationRequests = 0;
    const translationPayloads: Array<Array<{ id: string; text: string }>> = [];
    let retryAttempt = 0;

    await page.route("**/api/v1/ocr*", async (route) => {
      ocrRequests += 1;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(makeTwoBubbleOcrPayload("誤認テキスト", "隣のセリフ")),
      });
    });

    await page.route("**/v1/chat/completions", async (route) => {
      translationRequests += 1;
      const post = route.request().postDataJSON() as {
        messages: Array<{ role: string; content: string }>;
      };
      const envelope = JSON.parse(post.messages[1]?.content ?? "{}") as {
        lines: Array<{ id: string; text: string }>;
      };
      translationPayloads.push(envelope.lines);

      const outLines = envelope.lines.map((line) => {
        if (line.text === "正しいテキスト") {
          return { id: line.id, text: "Corrected OCR English" };
        }
        if (line.id.endsWith("::b1")) {
          retryAttempt += 1;
          return {
            id: line.id,
            text: retryAttempt === 1 ? "First line" : "Retried first line",
          };
        }
        return { id: line.id, text: "Second line" };
      });

      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          id: "chat-test",
          object: "chat.completion",
          model: "qwen2.5:7b",
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: JSON.stringify({ lines: outLines }) },
              finish_reason: "stop",
            },
          ],
        }),
      });
    });

    await page.setViewportSize({ width: 1400, height: 900 });
    await page.goto("/");

    const pngBuffer = makeSyntheticPng(800, 1200, [245, 245, 245]);
    await page.locator("#file-picker").setInputFiles({
      name: "demo-page.png",
      mimeType: "image/png",
      buffer: pngBuffer,
    });

    await grantBothConsents(page);
    await page.locator("#btn-translate").click();

    await expect(page.locator("#status-stage")).toHaveAttribute("data-stage", "completed");
    expect(ocrRequests).toBe(1);
    expect(translationRequests).toBe(1);

    const b1Overlay = page.locator('.overlay-item[data-region-id$="::b1"]');
    const b2Overlay = page.locator('.overlay-item[data-region-id$="::b2"]');
    await expect(b1Overlay).toContainText("First line");
    await expect(b2Overlay).toContainText("Second line");

    // Verify overlay placement updates cleanly on viewport resize
    const boxBeforeResize = await b1Overlay.boundingBox();
    expect(boxBeforeResize).not.toBeNull();
    await page.setViewportSize({ width: 920, height: 680 });
    await page.waitForTimeout(150);
    const boxAfterResize = await b1Overlay.boundingBox();
    expect(boxAfterResize).not.toBeNull();
    expect(boxAfterResize?.x).not.toBe(boxBeforeResize?.x);

    // Canvas export produces non-empty PNG preview
    await page.locator("#btn-export-canvas").click();
    await expect(page.locator("#canvas-preview-card")).toBeVisible();
    await expect(page.locator("#download-canvas-link")).toHaveAttribute(
      "href",
      /^data:image\/png;base64,/,
    );

    // Manual English edit + Undo / Redo
    await b1Overlay.click();
    await page.locator("#edit-english-text").fill("Custom Manual Line");
    await page.locator("#btn-apply-english").click();
    await expect(b1Overlay).toContainText("Custom Manual Line");

    await page.locator("#btn-undo").click();
    await expect(b1Overlay).toContainText("First line");

    await page.locator("#btn-redo").click();
    await expect(b1Overlay).toContainText("Custom Manual Line");

    // Single-line retry preserves neighboring translated line b2
    await page.locator("#btn-retry-region").click();
    await expect(b1Overlay).toContainText("Retried first line");
    await expect(b2Overlay).toContainText("Second line");
    expect(ocrRequests).toBe(1);
    expect(translationRequests).toBe(2);
    expect(translationPayloads[1]).toHaveLength(1);

    // Correcting OCR text reuses cached OCR (zero second /api/v1/ocr request!)
    await page.locator("#edit-ocr-text").fill("正しいテキスト");
    await page.locator("#btn-apply-ocr").click();
    await expect(b1Overlay).toContainText("Corrected OCR English");
    await expect(b2Overlay).toContainText("Second line");
    expect(ocrRequests).toBe(1);
    expect(translationRequests).toBe(3);

    // Compare toggle and Hold-to-compare make ZERO network calls
    const requestsBeforeCompare = ocrRequests + translationRequests;
    await page.getByTestId("compare-toggle").click();
    await expect(page.locator(".overlay-layer")).toHaveClass(/hidden-original/);
    await expect(page.getByTestId("compare-toggle")).toHaveText("View: Original");

    await page.getByTestId("compare-toggle").click();
    await expect(page.locator(".overlay-layer")).not.toHaveClass(/hidden-original/);

    await page.getByTestId("hold-compare").dispatchEvent("pointerdown");
    await expect(page.locator(".overlay-layer")).toHaveClass(/hidden-original/);
    await page.getByTestId("hold-compare").dispatchEvent("pointerup");
    await expect(page.locator(".overlay-layer")).not.toHaveClass(/hidden-original/);

    expect(ocrRequests + translationRequests).toBe(requestsBeforeCompare);
  });

  test("discards late/stale response after source replacement and preserves manual English edit over late reply", async ({
    page,
  }) => {
    let releaseSlowOcr!: () => void;
    const slowOcrStarted = new Promise<void>((resolve) => {
      releaseSlowOcr = resolve;
    });
    let releaseSlowOcrFulfill!: () => void;
    const holdSlowOcr = new Promise<void>((resolve) => {
      releaseSlowOcrFulfill = resolve;
    });

    let ocrCallNum = 0;
    let holdTranslation = false;
    let releaseSlowTranslation!: () => void;
    const slowTranslationStarted = new Promise<void>((resolve) => {
      releaseSlowTranslation = resolve;
    });
    let releaseSlowTranslationFulfill!: () => void;
    const holdSlowTranslation = new Promise<void>((resolve) => {
      releaseSlowTranslationFulfill = resolve;
    });

    await page.route("**/api/v1/ocr*", async (route) => {
      ocrCallNum += 1;
      const callIdx = ocrCallNum;
      if (callIdx === 1) {
        releaseSlowOcr();
        await holdSlowOcr;
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify(makeTwoBubbleOcrPayload("古いページ", "古い二行目")),
        });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(makeTwoBubbleOcrPayload("新しいページ", "新しい二行目")),
      });
    });

    await page.route("**/v1/chat/completions", async (route) => {
      const post = route.request().postDataJSON() as {
        messages: Array<{ role: string; content: string }>;
      };
      const envelope = JSON.parse(post.messages[1]?.content ?? "{}") as {
        lines: Array<{ id: string; text: string }>;
      };

      if (holdTranslation) {
        releaseSlowTranslation();
        await holdSlowTranslation;
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            id: "chat-late",
            object: "chat.completion",
            model: "qwen2.5:7b",
            choices: [
              {
                index: 0,
                message: {
                  role: "assistant",
                  content: JSON.stringify({
                    lines: envelope.lines.map((l) => ({
                      id: l.id,
                      text: "STALE_BACKGROUND_OVERWRITE",
                    })),
                  }),
                },
                finish_reason: "stop",
              },
            ],
          }),
        });
        return;
      }

      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          id: "chat-fresh",
          object: "chat.completion",
          model: "qwen2.5:7b",
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                content: JSON.stringify({
                  lines: envelope.lines.map((l) => ({ id: l.id, text: `Fresh:${l.text}` })),
                }),
              },
              finish_reason: "stop",
            },
          ],
        }),
      });
    });

    await page.goto("/");
    await grantBothConsents(page);

    // Load source 1 and start slow OCR
    await page.locator("#file-picker").setInputFiles({
      name: "page-1.png",
      mimeType: "image/png",
      buffer: makeSyntheticPng(800, 1200, [240, 240, 240]),
    });
    await page.locator("#btn-translate").click();
    await slowOcrStarted;

    // Replace source with page 2 while page 1 OCR is in flight
    await page.locator("#file-picker").setInputFiles({
      name: "page-2.png",
      mimeType: "image/png",
      buffer: makeSyntheticPng(800, 1200, [220, 220, 220]),
    });
    await page.locator("#btn-translate").click();

    const b1Overlay = page.locator('.overlay-item[data-region-id$="::b1"]');
    await expect(b1Overlay).toContainText("Fresh:新しいページ");

    // Release stale page-1 OCR reply -> must NOT overwrite page 2
    releaseSlowOcrFulfill();
    await page.waitForTimeout(100);
    await expect(b1Overlay).toContainText("Fresh:新しいページ");

    // Now test manual English edit winning over a late in-flight translation reply
    await b1Overlay.click();
    holdTranslation = true;
    await page.locator("#btn-retry-region").click();
    await slowTranslationStarted;

    await page.locator("#edit-english-text").fill("Manual Edit Wins");
    await page.locator("#btn-apply-english").click();
    await expect(b1Overlay).toContainText("Manual Edit Wins");

    releaseSlowTranslationFulfill();
    await page.waitForTimeout(100);
    await expect(b1Overlay).toContainText("Manual Edit Wins");
  });

  test("disabling consent leaves original image visible and makes ZERO outbound OCR or translation requests", async ({
    page,
  }) => {
    let outboundCalls = 0;
    await page.route("**/api/v1/ocr*", async (route) => {
      outboundCalls += 1;
      await route.abort();
    });
    await page.route("**/v1/chat/completions", async (route) => {
      outboundCalls += 1;
      await route.abort();
    });

    await page.goto("/");
    await page.locator("#file-picker").setInputFiles({
      name: "consent-page.png",
      mimeType: "image/png",
      buffer: makeSyntheticPng(800, 1200, [235, 235, 235]),
    });

    // Both consent checkboxes remain unchecked
    await page.locator("#btn-translate").click();
    await expect(page.locator("#status-stage")).toHaveAttribute("data-stage", "failed");
    await expect(page.locator(".overlay-item")).toHaveCount(0);
    await expect(page.locator(".page-image")).toBeVisible();
    expect(outboundCalls).toBe(0);
  });

  test("region selection sends cropped image only and cancel button aborts cleanly", async ({
    page,
  }) => {
    let sentCropWidth = 0;
    let sentCropHeight = 0;
    let releaseAbortableTranslation!: () => void;
    const translationStarted = new Promise<void>((resolve) => {
      releaseAbortableTranslation = resolve;
    });
    let holdTranslationForever = false;

    await page.route("**/api/v1/ocr*", async (route) => {
      const buf = route.request().postDataBuffer();
      if (buf && buf.length >= 24) {
        sentCropWidth = buf.readUInt32BE(16);
        sentCropHeight = buf.readUInt32BE(20);
      }
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          version: 1,
          width: 400,
          height: 480,
          pipelineVersion: "2.0.0",
          detectedLanguage: "ja",
          bubbles: [
            {
              id: "b1",
              textBox: { x: 0.25, y: 0.25, width: 0.5, height: 0.5 },
              innerBox: { x: 0.2, y: 0.2, width: 0.6, height: 0.6 },
              kind: "speech",
              vertical: false,
              sourceText: "クロップ",
              confidence: 0.92,
              fillHex: "#FFFFFF",
            },
          ],
          patches: [],
          timingMs: 20,
        }),
      });
    });

    await page.route("**/v1/chat/completions", async (route) => {
      if (holdTranslationForever) {
        releaseAbortableTranslation();
        return; // stays pending until client aborts
      }
      const post = route.request().postDataJSON() as {
        messages: Array<{ role: string; content: string }>;
      };
      const envelope = JSON.parse(post.messages[1]?.content ?? "{}") as {
        lines: Array<{ id: string; text: string }>;
      };
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          id: "chat-crop",
          object: "chat.completion",
          model: "qwen2.5:7b",
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                content: JSON.stringify({
                  lines: envelope.lines.map((l) => ({ id: l.id, text: "Cropped box text" })),
                }),
              },
              finish_reason: "stop",
            },
          ],
        }),
      });
    });

    await page.goto("/");
    const fullPng = makeSyntheticPng(800, 1200, [240, 240, 240]);
    await page.locator("#file-picker").setInputFiles({
      name: "crop-source.png",
      mimeType: "image/png",
      buffer: fullPng,
    });
    await grantBothConsents(page);

    // Enable Select region mode (defaults to x: 0.1, y: 0.1, w: 0.5, h: 0.4)
    await page.locator("#scope-region").click();
    await expect(page.locator("#crop-controls-panel")).toBeVisible();
    await page.locator("#btn-translate").click();

    await expect(page.locator("#status-stage")).toHaveAttribute("data-stage", "completed");
    expect(sentCropWidth).toBe(400);
    expect(sentCropHeight).toBe(480);
    await expect(page.locator('.overlay-item[data-region-id$="::b1"]')).toContainText(
      "Cropped box text",
    );

    // Now test Cancel button aborting an in-flight translation
    holdTranslationForever = true;
    await page.locator("#scope-full").click();
    await page.locator("#btn-translate").click();
    await translationStarted;
    await page.locator("#btn-cancel").click();
    await expect(page.locator("#status-stage")).toHaveAttribute("data-stage", "cancelled");
  });
});
