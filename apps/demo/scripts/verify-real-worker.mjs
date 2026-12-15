import { spawn, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const demoRoot = path.resolve(__dirname, "..");
const repoRoot = path.resolve(demoRoot, "../..");
const workerDir = path.join(repoRoot, "services", "ai-worker");
const fixturesRoot = path.join(repoRoot, "experiments", "feasibility", "fixtures");
const manifestPath = path.join(fixturesRoot, "manifest.json");

const WORKER_HOST = "127.0.0.1";
const WORKER_PORT = 8000;
const DEMO_HOST = "127.0.0.1";
const DEMO_PORT = 5173;
const DEMO_ORIGIN = `http://${DEMO_HOST}:${DEMO_PORT}`;

const TRANSLATION_MAP = new Map([
  ["今日の作戦を話そう！", "Let us discuss today's strategy!"],
  ["今日の作戦を話そう!", "Let us discuss today's strategy!"],
  ["時間が無いぞ急げ！", "We have no time, hurry up before they close the gate!"],
  ["時間が無いぞ急げ!", "We have no time, hurry up before they close the gate!"],
  ["잠깐만 기다려!", "Wait just a moment!"],
  ["지금 바로 가야 해.", "We have to go right now."],
  [
    "여기서 멈출 수 없어 끝까지 버텨야 해!",
    "We cannot stop here, we have to hold out until the end!",
  ],
  ["문이 열렸어!", "The door is open!"],
  ["开门！快把这本龙书拿过来。", "Open the door! Hurry and bring that dragon book here."],
  ["我听见东边有声音在学习！", "I hear sounds of studying over in the east!"],
  ["開門！快把這本龍書拿過來。", "Open the door! Hurry and bring that dragon book here."],
  ["我聽見東邊有聲音在學習！", "I hear sounds of studying over in the east!"],
  ["오늘 밤에 출발한다!", "We head out tonight!"],
  ["오늘밤에 출발한다!", "We head out tonight!"],
  ["첫 번째 대화", "First line of dialogue"],
  ["두 번째 대화", "Second line of dialogue"],
  ["夜が明ける", "Dawn begins to break."],
  ["ドゴォッ", "RUMBLE!"],
]);

function normalizeSourceKey(text) {
  return text.normalize("NFC").replace(/\s+/g, " ").trim();
}

function translateMockText(sourceText) {
  const key = normalizeSourceKey(sourceText);
  const direct = TRANSLATION_MAP.get(key);
  if (direct) return direct;
  // Fuzzy match ignoring spaces/punctuation width
  const compact = key.replace(/\s+/g, "").replace(/!/g, "！");
  for (const [k, v] of TRANSLATION_MAP.entries()) {
    if (k.replace(/\s+/g, "").replace(/!/g, "！") === compact) {
      return v;
    }
  }
  return `Edited EN: ${key}`;
}

function killProcessTree(child) {
  if (!child || child.pid === undefined) return;
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
      stdio: "ignore",
    });
  } else {
    try {
      child.kill("SIGTERM");
    } catch {
      // Ignore already exited
    }
  }
}

async function waitForHttpOk(url, timeoutMs = 45_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(url);
      if (res.ok) {
        return await res.text();
      }
    } catch {
      // Retry until ready
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

function startLoopbackMockLlm() {
  const calls = [];
  const server = http.createServer((req, res) => {
    res.setHeader("Access-Control-Allow-Origin", DEMO_ORIGIN);
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type");

    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    if (req.method === "POST" && req.url?.endsWith("/chat/completions")) {
      const chunks = [];
      req.on("data", (chunk) => chunks.push(chunk));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        const userMessage = body.messages?.[1]?.content ?? "{}";
        const envelope = JSON.parse(userMessage);
        const reqLines = Array.isArray(envelope.lines) ? envelope.lines : [];
        calls.push({
          pageId: envelope.pageId,
          lineCount: reqLines.length,
          lines: reqLines,
        });

        const outLines = reqLines.map((item) => ({
          id: item.id,
          text: translateMockText(String(item.text ?? "")),
        }));

        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            id: `chatcmpl-mock-${calls.length}`,
            object: "chat.completion",
            model: body.model ?? "loopback-mock-llm",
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
            usage: { prompt_tokens: 50, completion_tokens: 25, total_tokens: 75 },
          }),
        );
      });
      return;
    }

    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Not found" }));
  });

  return new Promise((resolve, reject) => {
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        reject(new Error("Failed to bind mock LLM port"));
        return;
      }
      resolve({
        port: addr.port,
        calls,
        close: () =>
          new Promise((resClose) => {
            server.close(() => resClose());
          }),
      });
    });
  });
}

function assert(cond, msg) {
  if (!cond) {
    throw new Error(`Assertion failed: ${msg}`);
  }
}

async function run() {
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  const sampleById = new Map(manifest.samples.map((s) => [s.sample_id, s]));

  const workerPython =
    process.platform === "win32"
      ? path.join(workerDir, ".venv", "Scripts", "python.exe")
      : path.join(workerDir, ".venv", "bin", "python");

  const workerProc = spawn(
    workerPython,
    ["-m", "uvicorn", "app.main:app", "--host", WORKER_HOST, "--port", String(WORKER_PORT)],
    {
      cwd: workerDir,
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        MANGLIFY_WORKER_ALLOWED_ORIGINS: JSON.stringify([DEMO_ORIGIN, "http://127.0.0.1:4173"]),
      },
    },
  );

  const viteBin = path.join(demoRoot, "node_modules", "vite", "bin", "vite.js");
  const demoProc = spawn(
    process.execPath,
    [viteBin, "--host", DEMO_HOST, "--port", String(DEMO_PORT), "--strictPort"],
    {
      cwd: demoRoot,
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  demoProc.stderr?.on("data", (chunk) => {
    process.stderr.write(`[demo] ${chunk.toString()}`);
  });

  const mockLlm = await startLoopbackMockLlm();
  const mockLlmBaseUrl = `http://127.0.0.1:${mockLlm.port}/v1`;
  let browser;

  try {
    const healthJson = JSON.parse(
      await waitForHttpOk(`http://${WORKER_HOST}:${WORKER_PORT}/health`, 45_000),
    );
    assert(healthJson.version === 1, "Worker health version must be 1");
    await waitForHttpOk(DEMO_ORIGIN, 30_000);

    browser = await chromium.launch();
    const context = await browser.newContext({ viewport: { width: 1400, height: 920 } });
    const page = await context.newPage();
    page.on("pageerror", (err) => {
      console.error("[browser pageerror]", err);
    });

    let workerOcrResponses = 0;
    page.on("response", (res) => {
      if (
        res.url().startsWith(`http://${WORKER_HOST}:${WORKER_PORT}/api/v1/ocr`) &&
        res.status() === 200
      ) {
        workerOcrResponses += 1;
      }
    });

    await page.goto(DEMO_ORIGIN);
    await page.locator("#worker-url").fill(`http://${WORKER_HOST}:${WORKER_PORT}`);
    await page.locator("#provider-url").fill(mockLlmBaseUrl);
    await page.locator("#provider-model").fill("loopback-mock-llm");

    // Verify Test Worker button hits real /health
    await page.locator("#btn-test-worker").click();
    await page.waitForFunction(() =>
      document.getElementById("worker-health-badge")?.textContent?.startsWith("OK ("),
    );

    const resultsReport = [];

    async function loadAndTranslateFixture(sampleId, sourceLangOverride) {
      const sample = sampleById.get(sampleId);
      assert(sample, `Missing sample ${sampleId}`);
      const files = sample.images.map((img) => path.join(fixturesRoot, img.path));
      await page.locator("#file-picker").setInputFiles(files);
      await page.locator("#source-lang").selectOption(sourceLangOverride ?? "auto");
      await page.locator("#reading-dir").selectOption(sample.reading_direction);
      await page.locator("#cleaning-mode").selectOption("solid");
      await page.locator("#consent-ocr").check();
      await page.locator("#consent-translation").check();
      await page.locator("#consent-seam").check();

      const workerBefore = workerOcrResponses;
      const llmBefore = mockLlm.calls.length;
      const t0 = performance.now();
      await page.locator("#btn-translate").click();
      await page.waitForFunction(() => {
        const st = document.getElementById("status-stage")?.getAttribute("data-stage");
        return st === "completed" || st === "failed";
      });
      const elapsedMs = Math.round(performance.now() - t0);
      const stage = await page.locator("#status-stage").getAttribute("data-stage");
      assert(
        stage === "completed",
        `${sampleId} failed: ${await page.locator("#status-message").textContent()}`,
      );

      const overlays = await page.locator(".overlay-item").evaluateAll((els) =>
        els.map((el) => {
          const rect = el.getBoundingClientRect();
          return {
            id: el.getAttribute("data-region-id"),
            mode: el.getAttribute("data-mode"),
            orderIndex: Number(el.getAttribute("data-order-index")),
            clipped: el.getAttribute("data-clipped") === "true",
            seamLogicalId: el.getAttribute("data-seam-logical-id"),
            text: el.textContent?.replace(/\s+/g, " ").trim() ?? "",
            bg: getComputedStyle(el).backgroundColor,
            rect: {
              x: Math.round(rect.x),
              y: Math.round(rect.y),
              w: Math.round(rect.width),
              h: Math.round(rect.height),
            },
          };
        }),
      );

      const newLlmCalls = mockLlm.calls.slice(llmBefore);
      const newOcrHits = workerOcrResponses - workerBefore;
      return { sample, overlays, newLlmCalls, newOcrHits, elapsedMs };
    }

    // 1. JA_PAGE + OCR edit cache reuse + single-region retry + consent off
    const jaRes = await loadAndTranslateFixture("JA_PAGE", "auto");
    assert(jaRes.overlays.length === 2, `JA expected 2 overlays, got ${jaRes.overlays.length}`);
    assert(
      jaRes.overlays.every((o) => o.mode === "bubble"),
      "JA overlays must be bubble mode",
    );
    assert(
      jaRes.overlays[0].rect.x > jaRes.overlays[1].rect.x,
      "JA RTL order must place right bubble first",
    );
    resultsReport.push({
      sampleId: "JA_PAGE",
      overlays: jaRes.overlays.length,
      ocrHits: jaRes.newOcrHits,
      llmCalls: jaRes.newLlmCalls.length,
      elapsedMs: jaRes.elapsedMs,
      notes: "RTL bubble order verified",
    });

    // OCR correction reuses cached OCR (0 new /api/v1/ocr requests!)
    const ocrHitsBeforeEdit = workerOcrResponses;
    const llmCallsBeforeEdit = mockLlm.calls.length;
    await page.locator('.overlay-item[data-order-index="0"]').click();
    await page.locator("#edit-ocr-text").fill("今日のテスト！");
    await page.locator("#btn-apply-ocr").click();
    await page.waitForFunction(() =>
      document
        .querySelector('.overlay-item[data-order-index="0"]')
        ?.textContent?.includes("Edited EN"),
    );
    assert(
      workerOcrResponses === ocrHitsBeforeEdit,
      "OCR correction must reuse cached OCR (0 new worker hits)",
    );
    assert(
      mockLlm.calls.length === llmCallsBeforeEdit + 1,
      "OCR correction must trigger 1 translation call",
    );

    // Retry second region preserves first region
    const firstTextBeforeRetry = await page
      .locator('.overlay-item[data-order-index="0"]')
      .textContent();
    await page.locator('.overlay-item[data-order-index="1"]').click();
    await page.locator("#btn-retry-region").click();
    await page.waitForFunction(
      () => document.getElementById("status-stage")?.getAttribute("data-stage") === "completed",
    );
    const firstTextAfterRetry = await page
      .locator('.overlay-item[data-order-index="0"]')
      .textContent();
    assert(
      firstTextAfterRetry === firstTextBeforeRetry,
      "Retrying one region must preserve neighbors",
    );

    // 2. KO_STRIP
    const koRes = await loadAndTranslateFixture("KO_STRIP", "auto");
    assert(
      koRes.overlays.length === 4,
      `KO_STRIP expected 4 overlays, got ${koRes.overlays.length}`,
    );
    for (let i = 1; i < koRes.overlays.length; i += 1) {
      assert(
        koRes.overlays[i].rect.y >= koRes.overlays[i - 1].rect.y,
        "KO_STRIP must be top-to-bottom",
      );
    }
    resultsReport.push({
      sampleId: "KO_STRIP",
      overlays: koRes.overlays.length,
      ocrHits: koRes.newOcrHits,
      llmCalls: koRes.newLlmCalls.length,
      elapsedMs: koRes.elapsedMs,
      notes: "4 bubbles across 1400px tile seam",
    });

    // 3. ZHS_PAGE
    const zhsRes = await loadAndTranslateFixture("ZHS_PAGE", "auto");
    assert(zhsRes.overlays.length === 2, `ZHS expected 2 overlays, got ${zhsRes.overlays.length}`);
    resultsReport.push({
      sampleId: "ZHS_PAGE",
      overlays: zhsRes.overlays.length,
      ocrHits: zhsRes.newOcrHits,
      llmCalls: zhsRes.newLlmCalls.length,
      elapsedMs: zhsRes.elapsedMs,
      notes: "2 LTR bubbles",
    });

    // 4. ZHT_PAGE
    const zhtRes = await loadAndTranslateFixture("ZHT_PAGE", "auto");
    assert(zhtRes.overlays.length === 2, `ZHT expected 2 overlays, got ${zhtRes.overlays.length}`);
    resultsReport.push({
      sampleId: "ZHT_PAGE",
      overlays: zhtRes.overlays.length,
      ocrHits: zhtRes.newOcrHits,
      llmCalls: zhtRes.newLlmCalls.length,
      elapsedMs: zhtRes.elapsedMs,
      notes: "2 LTR bubbles",
    });

    // 5. SEAM_POSITIVE
    const seamPosRes = await loadAndTranslateFixture("SEAM_POSITIVE", "ko");
    assert(
      seamPosRes.newLlmCalls.length === 1 && seamPosRes.newLlmCalls[0].lineCount === 1,
      `SEAM_POSITIVE must translate 1 logical line, got ${JSON.stringify(seamPosRes.newLlmCalls)}`,
    );
    assert(
      seamPosRes.overlays.length === 2,
      `SEAM_POSITIVE expected 2 clipped fragments, got ${seamPosRes.overlays.length}`,
    );
    assert(
      seamPosRes.overlays.every((o) => o.clipped),
      "SEAM_POSITIVE fragments must be clipped",
    );
    assert(
      seamPosRes.overlays[0].seamLogicalId === seamPosRes.overlays[1].seamLogicalId,
      "SEAM_POSITIVE fragments must share logicalId",
    );
    resultsReport.push({
      sampleId: "SEAM_POSITIVE",
      overlays: seamPosRes.overlays.length,
      ocrHits: seamPosRes.newOcrHits,
      llmCalls: seamPosRes.newLlmCalls.length,
      elapsedMs: seamPosRes.elapsedMs,
      notes: "1 logical translation -> 2 clipped fragments",
    });

    // 6. SEAM_NEGATIVE
    const seamNegRes = await loadAndTranslateFixture("SEAM_NEGATIVE", "ko");
    assert(
      seamNegRes.newLlmCalls.length === 1 && seamNegRes.newLlmCalls[0].lineCount === 2,
      `SEAM_NEGATIVE must translate 2 distinct lines, got ${JSON.stringify(seamNegRes.newLlmCalls)}`,
    );
    assert(
      seamNegRes.overlays.length === 2,
      `SEAM_NEGATIVE expected 2 overlays, got ${seamNegRes.overlays.length}`,
    );
    assert(
      seamNegRes.overlays.every((o) => !o.clipped),
      "SEAM_NEGATIVE bubbles must not merge across seam",
    );
    resultsReport.push({
      sampleId: "SEAM_NEGATIVE",
      overlays: seamNegRes.overlays.length,
      ocrHits: seamNegRes.newOcrHits,
      llmCalls: seamNegRes.newLlmCalls.length,
      elapsedMs: seamNegRes.elapsedMs,
      notes: "2 distinct translations, 0 merged seams",
    });

    // 7. ART_SCENE
    const artRes = await loadAndTranslateFixture("ART_SCENE", "auto");
    assert(
      artRes.overlays.length === 2,
      `ART_SCENE expected 2 overlays, got ${artRes.overlays.length}`,
    );
    assert(
      artRes.overlays.every((o) => o.mode === "caption"),
      "ART_SCENE unboxed text must use caption mode (zero solid fill over art)",
    );
    resultsReport.push({
      sampleId: "ART_SCENE",
      overlays: artRes.overlays.length,
      ocrHits: artRes.newOcrHits,
      llmCalls: artRes.newLlmCalls.length,
      elapsedMs: artRes.elapsedMs,
      notes: "2 non-destructive captions, zero opaque bubble fill",
    });

    // 8. ART_BLANK
    const blankRes = await loadAndTranslateFixture("ART_BLANK", "auto");
    assert(
      blankRes.overlays.length === 0,
      `ART_BLANK expected 0 overlays, got ${blankRes.overlays.length}`,
    );
    assert(blankRes.newLlmCalls.length === 0, "ART_BLANK must trigger 0 LLM requests");
    resultsReport.push({
      sampleId: "ART_BLANK",
      overlays: 0,
      ocrHits: blankRes.newOcrHits,
      llmCalls: 0,
      elapsedMs: blankRes.elapsedMs,
      notes: "Blank page untouched",
    });

    // 9. Consent disabled leaves originals visible with 0 network calls
    const jaImg = path.join(fixturesRoot, sampleById.get("JA_PAGE").images[0].path);
    await page.locator("#file-picker").setInputFiles(jaImg);
    await page.locator("#consent-ocr").uncheck();
    await page.locator("#consent-translation").uncheck();
    const hitsBeforeConsentOff = workerOcrResponses + mockLlm.calls.length;
    await page.locator("#btn-translate").click();
    await page.waitForFunction(
      () => document.getElementById("status-stage")?.getAttribute("data-stage") === "failed",
    );
    assert(
      workerOcrResponses + mockLlm.calls.length === hitsBeforeConsentOff,
      "Disabled consent must make 0 outbound calls",
    );
    assert(
      (await page.locator(".overlay-item").count()) === 0,
      "Disabled consent must render 0 overlays",
    );

    console.log(
      JSON.stringify(
        {
          workerHealth: healthJson,
          mockLlmEndpoint: mockLlmBaseUrl,
          totalWorkerOcrCalls: workerOcrResponses,
          totalMockLlmCalls: mockLlm.calls.length,
          fixtures: resultsReport,
        },
        null,
        2,
      ),
    );
  } finally {
    await browser?.close().catch(() => undefined);
    await mockLlm.close().catch(() => undefined);
    killProcessTree(demoProc);
    killProcessTree(workerProc);
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
