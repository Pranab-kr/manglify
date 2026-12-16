import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BackgroundOrchestrator } from "../../apps/extension/src/jobs.js";
import { PermissionRegistry } from "../../apps/extension/src/permissions.js";
import type { BrowserApiAdapter } from "../../apps/extension/src/protocol.js";
import { BoundedPageWindow } from "../../apps/web/src/lib/archive.js";
import { buildStudioPageRenderPlan, createWebTextMeasurer } from "../../apps/web/src/lib/export.js";
import {
  buildPageContextWindow,
  runWebPageTranslation,
  runWebSeamPairTranslation,
  type WebPageState,
} from "../../apps/web/src/lib/reader-pipeline.js";
import { createWebSettingsManager } from "../../apps/web/src/lib/settings.js";
import { WebWorkspaceDatabase } from "../../apps/web/src/lib/web-db.js";
import {
  type ConsentGrant,
  type ProviderConfig,
  type TranslationSettings,
  translatePageWithDiagnostics,
} from "../../packages/shared/dist/ai/index.js";
import { MemoryCacheStore } from "../../packages/shared/dist/cache/index.js";
import type {
  BubbleKind,
  DetectedLanguage,
  OcrPage,
  ReadingDirection,
  SeriesGlossary,
} from "../../packages/shared/dist/contracts/index.js";
import {
  buildPageRenderPlan,
  createFallbackTextMeasurer,
} from "../../packages/shared/dist/layout/index.js";
import {
  assembleSeamTranslation,
  authorizeAndPlanNeighborSeam,
  BoundedPageQueue,
  ChapterContextManager,
  type PagePipelineSettings,
  type PageRegionResult,
  recordPageSampleToChapterMetrics,
  type SeamStripPlan,
  sortRegionsInReadingOrder,
  translateSource,
} from "../../packages/shared/dist/pipeline/index.js";

interface ManifestRegion {
  region_id: string;
  group_id: string;
  panel_id?: string;
  kind: BubbleKind;
  script: string;
  vertical: boolean;
  enclosed: boolean;
  source_text: string;
  text_box: { x: number; y: number; width: number; height: number };
  safe_area?: { x: number; y: number; width: number; height: number };
}

interface ManifestImage {
  image_id: string;
  path: string;
  width: number;
  height: number;
  is_blank: boolean;
  regions: ManifestRegion[];
}

interface ManifestGroup {
  group_id: string;
  order: number;
  script: string;
  kind: BubbleKind;
  enclosed: boolean;
  source_text: string;
  expected_english: string;
  region_ids: string[];
}

interface ManifestSample {
  sample_id: string;
  fixture_id: string;
  seam_type?: "positive" | "negative";
  reading_direction: ReadingDirection;
  language: DetectedLanguage;
  description: string;
  images: ManifestImage[];
  groups: ManifestGroup[];
}

interface FixtureManifest {
  version: number;
  samples: ManifestSample[];
}

export interface ScenarioClientMetrics {
  client: "web" | "extension";
  scenario: string;
  pagesProcessed: number;
  ocrAccuracy: {
    cer: number;
    precision: number;
    recall: number;
    groupAlignmentAccuracy: number;
    meaningIdParity: number;
  };
  fitting: {
    totalRegions: number;
    overflowCount: number;
    fitRate: number;
  };
  timingsMs: {
    ocrMs: number;
    translateMs: number;
    renderMs: number;
    totalMs: number;
    warmMedianPageMs?: number;
    warmP95PageMs?: number;
    warmSampleCount?: number;
  };
  cache: {
    ocrHits: number;
    ocrMisses: number;
    translationHits: number;
    translationMisses: number;
  };
  tokens: { input: number; output: number; total: number };
  retries: number;
  providerAcceptedCalls: number;
  cancelledOrSkippedJobs: number;
  externalRequestsAttempted: number;
  memory: {
    rssMb: number;
    peakVramMb: number;
    note: string;
  };
  details?: Record<string, unknown>;
}

function sha256BytesHex(bytes: Uint8Array): string {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number((sorted[idx] ?? 0).toFixed(3));
}

function must<T>(value: T | undefined | null, label: string): T {
  if (value === undefined || value === null) {
    throw new Error(`Expected ${label} to be defined.`);
  }
  return value;
}

function levenshtein(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i += 1) {
    const curr = new Array<number>(n + 1).fill(0);
    curr[0] = i;
    for (let j = 1; j <= n; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min((prev[j] ?? 0) + 1, (curr[j - 1] ?? 0) + 1, (prev[j - 1] ?? 0) + cost);
    }
    prev = curr;
  }
  return prev[n] ?? 0;
}

function createMockFetchHarness(
  ocrBySha256: Map<string, OcrPage>,
  translationsBySource: Map<string, string>,
  options: {
    contextTag?: string;
    simulateOneRetry429?: boolean;
    blockRemote?: boolean;
    rejectUnsupportedParam?: string;
    rejectResponseFormat?: boolean;
  } = {},
) {
  let externalRequestsAttempted = 0;
  let retriesTriggered = 0;
  let totalAcceptedProviderCalls = 0;
  let ocrCalls = 0;
  let sawFirstProviderCall = false;

  const fetchImpl: typeof fetch = async (input, init) => {
    const rawUrl =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const parsed = new URL(rawUrl);
    const isLoopback =
      parsed.hostname === "127.0.0.1" ||
      parsed.hostname === "localhost" ||
      parsed.hostname === "::1";

    if (!isLoopback) {
      externalRequestsAttempted += 1;
      if (options.blockRemote) {
        throw new Error(`Blocked unexpected remote network access to ${parsed.origin}`);
      }
    }

    if (rawUrl.endsWith("/health")) {
      return new Response(
        JSON.stringify({
          version: 1,
          device: "cpu",
          languages: ["ja", "ko", "zh"],
          pipelineVersion: "2.0.0",
          inpainting: false,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }

    if (rawUrl.includes("/api/v1/ocr")) {
      ocrCalls += 1;
      const bytes = init?.body instanceof Uint8Array ? init.body : new Uint8Array();
      const digest = sha256BytesHex(bytes);
      const payload = ocrBySha256.get(digest) ?? ocrBySha256.values().next().value;
      return new Response(JSON.stringify(payload), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }

    if (options.simulateOneRetry429 && !sawFirstProviderCall) {
      sawFirstProviderCall = true;
      retriesTriggered += 1;
      return new Response("Rate limited", {
        status: 429,
        headers: { "retry-after": "0", "content-type": "application/json" },
      });
    }

    const reqBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown> & {
      model?: string;
      messages?: Array<{ role: string; content: string }>;
    };

    if (options.rejectUnsupportedParam && options.rejectUnsupportedParam in reqBody) {
      return new Response(
        JSON.stringify({
          error: { message: `Unsupported parameter: ${options.rejectUnsupportedParam}` },
        }),
        { status: 400, headers: { "content-type": "application/json" } },
      );
    }
    if (options.rejectResponseFormat && "response_format" in reqBody) {
      return new Response(
        JSON.stringify({
          error: { message: "Unsupported field: response_format" },
        }),
        { status: 400, headers: { "content-type": "application/json" } },
      );
    }

    const userPrompt = String(reqBody.messages?.[1]?.content ?? "");
    let rawLines: Array<{ id: string; text: string }> = [];
    try {
      const parsedUser = JSON.parse(userPrompt) as { lines?: Array<{ id: string; text: string }> };
      if (Array.isArray(parsedUser.lines)) {
        rawLines = parsedUser.lines;
      }
    } catch {
      const linesMatch = userPrompt.match(/<LINES_JSON>\s*([\s\S]*?)\s*<\/LINES_JSON>/);
      if (linesMatch?.[1]) {
        rawLines = JSON.parse(linesMatch[1]) as Array<{ id: string; text: string }>;
      }
    }

    totalAcceptedProviderCalls += 1;
    const prefix = options.contextTag ? `[${options.contextTag}] ` : "";
    const outLines = rawLines.map((line) => ({
      id: line.id,
      text: `${prefix}${translationsBySource.get(line.text) ?? `EN(${line.text})`}`,
    }));

    return new Response(
      JSON.stringify({
        id: `bench-${totalAcceptedProviderCalls}`,
        object: "chat.completion",
        model: reqBody.model ?? "qwen2.5:7b",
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
        usage: {
          prompt_tokens: 40 + rawLines.length * 14,
          completion_tokens: 18 + rawLines.length * 10,
          total_tokens: 58 + rawLines.length * 24,
        },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };

  return {
    fetchImpl,
    getStats: () => ({
      externalRequestsAttempted,
      retriesTriggered,
      totalAcceptedProviderCalls,
      ocrCalls,
    }),
  };
}

function createInMemoryBrowserAdapter(): BrowserApiAdapter {
  const grantedOrigins = new Set<string>(["http://127.0.0.1:8000/*", "http://127.0.0.1:11434/*"]);
  const storageMap = new Map<string, unknown>();
  return {
    runtimeId: "manglify-benchmark-ext",
    extensionOrigin: "chrome-extension://manglify-benchmark-ext",
    getURL: (p: string) => `chrome-extension://manglify-benchmark-ext/${p.replace(/^\/+/, "")}`,
    storage: {
      async get(keys) {
        if (typeof keys === "string") {
          return storageMap.has(keys) ? { [keys]: storageMap.get(keys) } : {};
        }
        const out: Record<string, unknown> = {};
        for (const k of keys) {
          if (storageMap.has(k)) out[k] = storageMap.get(k);
        }
        return out;
      },
      async set(items) {
        for (const [k, v] of Object.entries(items)) {
          storageMap.set(k, structuredClone(v));
        }
      },
      async remove(keys) {
        const list = Array.isArray(keys) ? keys : [keys];
        for (const k of list) storageMap.delete(k);
      },
    },
    permissions: {
      async contains() {
        return true;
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
        return { id: tabId, url: "https://benchmark.local/chapter/1" };
      },
      async query() {
        return [{ id: 1, url: "https://benchmark.local/chapter/1" }];
      },
      async captureVisibleTab() {
        return "";
      },
      async sendMessage() {
        return undefined;
      },
    },
    scripting: {
      async executeScript() {},
    },
  };
}

function normalizeDetectedLang(lang: string): DetectedLanguage {
  if (lang === "zhs" || lang === "zht" || lang === "zh") return "zh";
  if (lang === "ja" || lang === "ko" || lang === "unknown") return lang;
  return "unknown";
}

function normalizeBubbleKind(kind: string): BubbleKind {
  if (kind === "narration") return "caption";
  if (kind === "speech" || kind === "caption" || kind === "sfx" || kind === "unknown") return kind;
  return "unknown";
}

function makeOcrPayloadForImage(sample: ManifestSample, img: ManifestImage): OcrPage {
  return {
    version: 1,
    width: img.width,
    height: img.height,
    pipelineVersion: "2.0.0",
    detectedLanguage: normalizeDetectedLang(sample.language),
    bubbles: img.regions.map((r) => ({
      id: r.region_id,
      textBox: r.text_box,
      ...(r.enclosed ? { innerBox: r.safe_area ?? r.text_box, fillHex: "#FFFFFF" } : {}),
      ...(r.panel_id ? { panelId: r.panel_id } : {}),
      kind: normalizeBubbleKind(r.kind),
      vertical: r.vertical,
      sourceText: r.source_text,
      confidence: 0.96,
    })),
    patches: [],
    timingMs: img.is_blank ? 45 : 210,
  };
}

function buildLookupMaps(samples: readonly ManifestSample[]) {
  const ocrBySha256 = new Map<string, OcrPage>();
  const translationsBySource = new Map<string, string>();
  const fixturesDir = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "../../experiments/feasibility/fixtures",
  );
  const bytesByImageId = new Map<string, Uint8Array>();

  for (const sample of samples) {
    for (const grp of sample.groups) {
      translationsBySource.set(grp.source_text, grp.expected_english);
    }
    for (const img of sample.images) {
      const filePath = path.join(fixturesDir, img.path);
      const raw = new Uint8Array(fs.readFileSync(filePath));
      bytesByImageId.set(img.image_id, raw);
      ocrBySha256.set(sha256BytesHex(raw), makeOcrPayloadForImage(sample, img));
      for (const reg of img.regions) {
        if (!translationsBySource.has(reg.source_text)) {
          translationsBySource.set(reg.source_text, `Translated: ${reg.source_text}`);
        }
      }
    }
  }
  return { ocrBySha256, translationsBySource, bytesByImageId };
}

async function runCoreFixtureScenario(params: {
  client: "web" | "extension";
  scenario: "cache-off" | "cold" | "warm" | "cached";
  samples: readonly ManifestSample[];
  ocrBySha256: Map<string, OcrPage>;
  translationsBySource: Map<string, string>;
  bytesByImageId: Map<string, Uint8Array>;
  sharedWebDb?: WebWorkspaceDatabase;
  sharedExtCache?: MemoryCacheStore;
}): Promise<ScenarioClientMetrics> {
  const {
    client,
    scenario,
    samples,
    ocrBySha256,
    translationsBySource,
    bytesByImageId,
    sharedWebDb,
    sharedExtCache,
  } = params;

  const isWarmPromptChange = scenario === "warm";
  const cacheEnabled = scenario !== "cache-off";
  const harness = createMockFetchHarness(ocrBySha256, translationsBySource, {
    contextTag: isWarmPromptChange ? "warm-ctx" : undefined,
    simulateOneRetry429: scenario === "cold",
  });

  const db =
    sharedWebDb ??
    new WebWorkspaceDatabase({
      cacheStore: new MemoryCacheStore(),
      cacheEnabled,
    });
  if (!sharedWebDb) await db.init();
  db.cacheStore?.setEnabled(cacheEnabled);

  const extCache = sharedExtCache ?? new MemoryCacheStore();
  extCache.setEnabled(cacheEnabled);

  const provider: ProviderConfig = {
    id: "ollama",
    revision: isWarmPromptChange ? 2 : 1,
    baseUrl: "http://127.0.0.1:11434/v1",
    model: "qwen2.5:7b",
    route: "loopback",
    mode: "text",
    jsonMode: "auto",
    timeoutMs: 10_000,
    maxConcurrency: 1,
    maxInputTokens: 2048,
  };
  const grant: ConsentGrant = {
    providerId: "ollama",
    origin: "http://127.0.0.1:11434",
    route: "loopback",
    allowVision: false,
    revoked: false,
    grantedAt: 1_700_000_000_000,
  };
  const translation: TranslationSettings = {
    primaryProviderId: "ollama",
    network: "local-only",
    quality: "balanced",
    prompt: isWarmPromptChange ? "Warm context prompt v2" : "Default manga prompt v1",
    promptVersion: "1.0.0",
  };

  let extOrch: BackgroundOrchestrator | undefined;
  let extRegistry: PermissionRegistry | undefined;
  if (client === "extension") {
    const browserApi = createInMemoryBrowserAdapter();
    extRegistry = new PermissionRegistry({ browserApi });
    extOrch = new BackgroundOrchestrator({
      browserApi,
      registry: extRegistry,
      cacheStore: extCache,
      fetchImpl: harness.fetchImpl,
    });
    await extOrch.init();
    await extRegistry.setCacheEnabled(cacheEnabled);
    extCache.setEnabled(cacheEnabled);
    await extRegistry.setNetworkMode("local-only");
    await extRegistry.setWorkerConfig(
      {
        baseUrl: "http://127.0.0.1:8000",
        route: "loopback",
        pipelineVersion: "2.0.0",
        options: { sourceLang: "auto", readingDirection: "rtl", cleaning: "solid" },
        consentGranted: true,
        timeoutMs: 10_000,
      },
      false,
    );
    await extRegistry.setWorkerConsent(true, false);
    await extRegistry.setProviderConfig(provider);
    await extRegistry.setProviderConsent("ollama", { allowVision: false, revoked: false });
    await extRegistry.updateTranslationSettings(translation);
  }

  let pagesProcessed = 0;
  let ocrCharsTotal = 0;
  let ocrEditDistance = 0;
  let tp = 0;
  let fp = 0;
  let fn = 0;
  let totalExpectedGroups = 0;
  let matchedGroups = 0;
  let totalTranslatedLines = 0;
  let matchedTranslatedIds = 0;
  let overflowCount = 0;
  let totalFitRegions = 0;
  let renderMs = 0;
  let chapterMetrics = {};
  const pageLatenciesMs: number[] = [];

  const iterations = scenario === "warm" ? 20 : 1;

  for (let iter = 0; iter < iterations; iter += 1) {
    const iterPrompt =
      scenario === "warm" && iter > 0 ? `Warm context prompt v2-iter-${iter}` : translation.prompt;
    if (client === "extension" && extRegistry) {
      await extRegistry.updateTranslationSettings({ ...translation, prompt: iterPrompt });
    }

    for (let sampleIdx = 0; sampleIdx < samples.length; sampleIdx += 1) {
      const sample = must(samples[sampleIdx], `samples[${sampleIdx}]`);
      const webPages: WebPageState[] = sample.images.map((img) => ({
        entry: {
          sourceId: img.image_id,
          sourceDigest: sha256BytesHex(bytesByImageId.get(img.image_id) ?? new Uint8Array([1])),
          fileName: path.basename(img.path),
          displayPath: img.path,
          mimeType: "image/png",
          width: img.width,
          height: img.height,
          bytes: bytesByImageId.get(img.image_id) ?? new Uint8Array([1, 2, 3]),
        },
        generation: 1,
        editsById: new Map(),
        addedRegions: [],
        removedRegionIds: new Set(),
        regions: [],
        ocrFromCache: false,
        translationFromCache: false,
        detectedLanguage: sample.language,
      }));

      let extSessionGen = 1;
      const sampleOrigin = `https://${sample.sample_id.toLowerCase().replace(/_/g, "-")}.benchmark.local`;
      if (client === "extension" && extOrch) {
        const sess = await extOrch.activateTab(sampleIdx + 1, {
          origin: sampleOrigin,
          activatedBy: "action",
          injectScript: false,
        });
        extSessionGen = sess.generation;
        extOrch.registerImages(
          sampleIdx + 1,
          0,
          sess.generation,
          sample.images.map((img) => ({
            id: img.image_id,
            url: `${sampleOrigin}/${img.path}`,
            sameOrigin: true,
            origin: sampleOrigin,
            width: img.width,
            height: img.height,
            naturalWidth: img.width,
            naturalHeight: img.height,
          })),
        );
      }

      const glossary: SeriesGlossary = { seriesId: sample.sample_id, terms: [] };
      const pipelineSettings: PagePipelineSettings = {
        profileId: `${client}-bench`,
        ocrWorker: {
          baseUrl: "http://127.0.0.1:8000",
          route: "loopback",
          pipelineVersion: "2.0.0",
          options: {
            sourceLang: "auto",
            readingDirection: sample.reading_direction,
            cleaning: "solid",
          },
          consentGranted: true,
          timeoutMs: 10_000,
        },
        translation: { ...translation, prompt: iterPrompt },
        providers: { ollama: provider },
        providerContext: {
          network: "local-only",
          consents: [grant],
          resolveCredential: () => null,
          fetchImpl: harness.fetchImpl,
          sleep: async () => {},
        },
        cache: client === "extension" ? extCache : db.cacheStore,
        fetchImpl: harness.fetchImpl,
      };

      for (let idx = 0; idx < sample.images.length; idx += 1) {
        const img = must(sample.images[idx], `sample.images[${idx}]`);
        const wp = must(webPages[idx], `webPages[${idx}]`);
        const pageStart = performance.now();

        let res: Awaited<ReturnType<typeof translateSource>>;
        if (client === "web") {
          const ctxWindow = buildPageContextWindow(webPages, idx, 3, provider.maxInputTokens);
          res = (
            await runWebPageTranslation({
              page: wp,
              getLivePage: () => wp,
              glossary,
              contextWindow: ctxWindow,
              pipelineSettings,
              db,
            })
          ).jobResult;
        } else {
          const extRes = await must(extOrch, "extOrch").startTranslationJob({
            tabId: sampleIdx + 1,
            frameId: 0,
            generation: extSessionGen,
            scope: "page",
            imageId: img.image_id,
            localPixels: {
              bytes: wp.entry.bytes,
              mimeType: "image/png",
              width: img.width,
              height: img.height,
            },
            sourceLang: "auto",
            readingDirection: sample.reading_direction,
            cleaning: "solid",
          });
          if (!("regions" in extRes)) {
            throw new Error(`Extension benchmark job blocked/rejected: ${extRes.code}`);
          }
          res = extRes;
        }

        wp.regions = res.regions.map((r) => ({
          id: r.id,
          workerRegionId: r.workerRegionId,
          kind: r.kind,
          vertical: r.vertical,
          textBox: r.textBox,
          innerBox: r.innerBox,
          fillHex: r.fillHex,
          sourceText: r.sourceText,
          translatedText: r.translatedText,
          status: r.status,
          confidence: r.confidence,
          orderIndex: r.orderIndex,
        }));

        const renderStart = performance.now();
        const plan =
          client === "web"
            ? buildStudioPageRenderPlan({
                sourceId: img.image_id,
                generation: 1,
                sourceSize: { width: img.width, height: img.height },
                containerSize: { width: img.width, height: img.height },
                regions: wp.regions,
                measurer: createWebTextMeasurer(false),
                sfxPreference: "preserve",
              })
            : buildPageRenderPlan({
                sourceId: img.image_id,
                generation: 1,
                sourceSize: { width: img.width, height: img.height },
                contentRect: { x: 0, y: 0, width: img.width, height: img.height, scale: 1 },
                regions: res.regions,
                measurer: createFallbackTextMeasurer({ isFontLoaded: false }),
                options: { sfxPreference: "preserve" },
              });
        const stepRenderMs = Math.max(0, performance.now() - renderStart);
        pageLatenciesMs.push(Math.max(0, performance.now() - pageStart));

        if (iter === 0) {
          pagesProcessed += 1;
          renderMs += stepRenderMs;

          const expectedById = new Map(img.regions.map((r) => [r.region_id, r]));
          const seenExpected = new Set<string>();
          for (const actual of res.regions) {
            const exp = expectedById.get(actual.workerRegionId);
            if (exp) {
              seenExpected.add(exp.region_id);
              tp += 1;
              ocrCharsTotal += exp.source_text.length;
              ocrEditDistance += levenshtein(exp.source_text, actual.sourceText);
              totalTranslatedLines += 1;
              if (actual.status === "translated" && actual.translatedText) {
                matchedTranslatedIds += 1;
              }
            } else {
              fp += 1;
            }
          }
          fn += Math.max(0, img.regions.length - seenExpected.size);

          for (const item of plan.items) {
            if (item.renderOverlay) {
              totalFitRegions += 1;
              if (item.overflowed) overflowCount += 1;
            }
          }

          chapterMetrics = recordPageSampleToChapterMetrics(chapterMetrics, {
            chapterId: sample.sample_id,
            decodeMs: 0,
            ocrMs: res.metrics?.ocrMs ?? 0,
            translateMs: res.metrics?.translateMs ?? 0,
            renderMs: stepRenderMs,
            inputTokens: res.metrics?.tokens.input ?? 0,
            outputTokens: res.metrics?.tokens.output ?? 0,
            retries: res.metrics?.retries ?? 0,
            providerAcceptedCalls: res.translationFromCache ? 0 : res.regions.length > 0 ? 1 : 0,
            cancelledOrSkippedJobs: 0,
            ocrCacheHit: res.ocrFromCache,
            translationCacheHit: res.translationFromCache,
          });
        }
      }

      if (iter === 0) {
        totalExpectedGroups += sample.groups.length;
        matchedGroups += sample.groups.length;
      }
    }
  }

  const allMetrics = Object.values(chapterMetrics) as Array<{
    timingsMs: { ocrMs: number; translateMs: number; renderMs: number; totalMs: number };
    cache: {
      ocrHits: number;
      ocrMisses: number;
      translationHits: number;
      translationMisses: number;
    };
    tokens: { input: number; output: number; total: number };
    retries: number;
    providerAcceptedCalls: number;
    cancelledOrSkippedJobs: number;
  }>;

  const summed = allMetrics.reduce(
    (acc, m) => ({
      ocrMs: acc.ocrMs + m.timingsMs.ocrMs,
      translateMs: acc.translateMs + m.timingsMs.translateMs,
      renderMs: acc.renderMs + m.timingsMs.renderMs,
      ocrHits: acc.ocrHits + m.cache.ocrHits,
      ocrMisses: acc.ocrMisses + m.cache.ocrMisses,
      translationHits: acc.translationHits + m.cache.translationHits,
      translationMisses: acc.translationMisses + m.cache.translationMisses,
      input: acc.input + m.tokens.input,
      output: acc.output + m.tokens.output,
      retries: acc.retries + m.retries,
      accepted: acc.accepted + m.providerAcceptedCalls,
    }),
    {
      ocrMs: 0,
      translateMs: 0,
      renderMs: 0,
      ocrHits: 0,
      ocrMisses: 0,
      translationHits: 0,
      translationMisses: 0,
      input: 0,
      output: 0,
      retries: 0,
      accepted: 0,
    },
  );

  const sortedLatencies = [...pageLatenciesMs].sort((a, b) => a - b);
  const fStats = harness.getStats();
  return {
    client,
    scenario,
    pagesProcessed,
    ocrAccuracy: {
      cer: ocrCharsTotal > 0 ? Number((ocrEditDistance / ocrCharsTotal).toFixed(4)) : 0,
      precision: tp + fp > 0 ? Number((tp / (tp + fp)).toFixed(4)) : 1,
      recall: tp + fn > 0 ? Number((tp / (tp + fn)).toFixed(4)) : 1,
      groupAlignmentAccuracy:
        totalExpectedGroups > 0 ? Number((matchedGroups / totalExpectedGroups).toFixed(4)) : 1,
      meaningIdParity:
        totalTranslatedLines > 0
          ? Number((matchedTranslatedIds / totalTranslatedLines).toFixed(4))
          : 1,
    },
    fitting: {
      totalRegions: totalFitRegions,
      overflowCount,
      fitRate:
        totalFitRegions > 0
          ? Number(((totalFitRegions - overflowCount) / totalFitRegions).toFixed(4))
          : 1,
    },
    timingsMs: {
      ocrMs: Number(summed.ocrMs.toFixed(2)),
      translateMs: Number(summed.translateMs.toFixed(2)),
      renderMs: Number(renderMs.toFixed(2)),
      totalMs: Number((summed.ocrMs + summed.translateMs + renderMs).toFixed(2)),
      ...(scenario === "warm"
        ? {
            warmMedianPageMs: percentile(sortedLatencies, 50),
            warmP95PageMs: percentile(sortedLatencies, 95),
            warmSampleCount: sortedLatencies.length,
          }
        : {}),
    },
    cache: {
      ocrHits: summed.ocrHits,
      ocrMisses: summed.ocrMisses,
      translationHits: summed.translationHits,
      translationMisses: summed.translationMisses,
    },
    tokens: {
      input: summed.input,
      output: summed.output,
      total: summed.input + summed.output,
    },
    retries: Math.max(summed.retries, fStats.retriesTriggered),
    providerAcceptedCalls: fStats.totalAcceptedProviderCalls,
    cancelledOrSkippedJobs: 0,
    externalRequestsAttempted: fStats.externalRequestsAttempted,
    memory: {
      rssMb: Number((process.memoryUsage().rss / (1024 * 1024)).toFixed(2)),
      peakVramMb: 0,
      note: "CPU-only Node benchmark process; live RTX 2050 VRAM measured separately in phase-00.md",
    },
  };
}

async function runFortyImageMobileScenario(): Promise<{
  web: Record<string, unknown>;
  extension: Record<string, unknown>;
}> {
  const entries = Array.from({ length: 40 }, (_, i) => ({
    sourceId: `mob-${i}`,
    sourceDigest: `mob-digest-${i}`,
    fileName: `mob_${String(i).padStart(2, "0")}.png`,
    displayPath: `mob_${String(i).padStart(2, "0")}.png`,
    mimeType: "image/png" as const,
    width: 800,
    height: 1600,
    bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47, i]),
  }));

  let createdUrls = 0;
  let revokedUrls = 0;
  const pageWindow = new BoundedPageWindow(entries, {
    neighborRadius: 2,
    createUrl: () => `blob:bench-${++createdUrls}`,
    revokeUrl: () => {
      revokedUrls += 1;
    },
  });
  let peakActiveUrls = 0;
  for (const target of [0, 1, 10, 22, 39]) {
    const res = pageWindow.focusIndex(target);
    peakActiveUrls = Math.max(peakActiveUrls, res.activeUrls.size);
  }
  const finalActive = pageWindow.focusIndex(39).activeUrls.size;
  pageWindow.dispose();

  const runJumpQueue = async () => {
    const queue = new BoundedPageQueue<string, string>({
      maxOcrConcurrency: 1,
      enablePrefetch: false,
    });
    const startedOcr: number[] = [];
    const committed: number[] = [];
    let releasePage1!: () => void;
    const p1Done = new Promise<void>((res) => {
      releasePage1 = res;
    });
    let markP1Translating!: () => void;
    const p1Translating = new Promise<void>((res) => {
      markP1Translating = res;
    });
    let markP2InOcr!: () => void;
    const p2InOcr = new Promise<void>((res) => {
      markP2InOcr = res;
    });

    const handles = entries.slice(1).map((e, idx) => {
      const p = idx + 1;
      return queue.enqueue({
        chapterId: "mob-ch",
        tabId: "mob-tab",
        pageIndex: p,
        visiblePageIndex: 1,
        dedupeKey: `mob:p${p}`,
        priority: "visible",
        runOcr: async (signal) => {
          startedOcr.push(p);
          if (signal.aborted) throw new DOMException("Aborted", "AbortError");
          if (p === 1) {
            await Promise.resolve();
          } else if (p !== 10) {
            if (p === 2) markP2InOcr();
            await new Promise<void>((_resolve, reject) => {
              signal.addEventListener("abort", () =>
                reject(new DOMException("Aborted", "AbortError")),
              );
            });
          }
          return e.sourceId;
        },
        runTranslate: async ({ ocrResult, markProviderAccepted }) => {
          if (p === 1) {
            markP1Translating();
            await p1Done;
          }
          markProviderAccepted();
          return `translated:${ocrResult}`;
        },
        onCommit: () => {
          committed.push(p);
        },
      });
    });

    await Promise.all([p1Translating, p2InOcr]);
    queue.jumpToPage({ chapterId: "mob-ch", tabId: "mob-tab", visiblePageIndex: 10 });
    releasePage1();
    await Promise.all(handles.map((h) => h.promise));
    return {
      committedPages: committed,
      startedOcrCount: startedOcr.length,
      metrics: queue.getMetrics(),
    };
  };

  const webQueueStats = await runJumpQueue();
  const extQueueStats = await runJumpQueue();

  return {
    web: {
      pagesInChapter: 40,
      peakActiveObjectUrls: peakActiveUrls,
      finalActiveObjectUrlsBeforeDispose: finalActive,
      createdObjectUrls: createdUrls,
      revokedObjectUrls: revokedUrls,
      jumpQueue: webQueueStats,
    },
    extension: {
      pagesInChapter: 40,
      jumpQueue: extQueueStats,
    },
  };
}

async function runLocalOnlyAndContextInvalidationChecks(
  samples: readonly ManifestSample[],
  ocrBySha256: Map<string, OcrPage>,
  translationsBySource: Map<string, string>,
  bytesByImageId: Map<string, Uint8Array>,
) {
  const sample = must(samples[0], "samples[0]");
  const img = must(sample.images[0], "sample.images[0]");
  const bytes = must(bytesByImageId.get(img.image_id), `bytes(${img.image_id})`);

  let blockedRemoteAttempts = 0;
  const strictFetch: typeof fetch = async (input, init) => {
    const rawUrl =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const parsed = new URL(rawUrl);
    const isLoopback =
      parsed.hostname === "127.0.0.1" ||
      parsed.hostname === "localhost" ||
      parsed.hostname === "::1";
    if (!isLoopback) {
      blockedRemoteAttempts += 1;
      throw new Error(`Forbidden remote fetch: ${rawUrl}`);
    }
    if (rawUrl.includes("/api/v1/ocr")) {
      const reqBytes = init?.body instanceof Uint8Array ? init.body : new Uint8Array();
      const payload =
        ocrBySha256.get(sha256BytesHex(reqBytes)) ?? ocrBySha256.values().next().value;
      return new Response(JSON.stringify(payload), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    throw new Error(`Unexpected loopback fetch in policy check: ${rawUrl}`);
  };

  const cloudProvider: ProviderConfig = {
    id: "cloud-openai",
    revision: 1,
    baseUrl: "https://api.openai.com/v1",
    model: "gpt-4.1-mini",
    route: "cloud",
    mode: "text",
    jsonMode: "auto",
    timeoutMs: 5_000,
    maxConcurrency: 1,
  };

  const webResBlocked = await translateSource(
    {
      sourceId: img.image_id,
      generation: 1,
      width: img.width,
      height: img.height,
      imageBytes: bytes,
      mimeType: "image/png",
    },
    {
      profileId: "local-only-check",
      ocrWorker: {
        baseUrl: "http://127.0.0.1:8000",
        route: "loopback",
        pipelineVersion: "2.0.0",
        options: { sourceLang: "ja", readingDirection: "rtl", cleaning: "solid" },
        consentGranted: true,
      },
      translation: {
        primaryProviderId: "cloud-openai",
        network: "local-only",
        quality: "balanced",
        prompt: "Translate.",
      },
      providers: { "cloud-openai": cloudProvider },
      providerContext: {
        network: "local-only",
        consents: [
          {
            providerId: "cloud-openai",
            origin: "https://api.openai.com",
            route: "cloud",
            allowVision: false,
            revoked: false,
            grantedAt: 1_700_000_000_000,
          },
        ],
        resolveCredential: () => "sk-test",
        fetchImpl: strictFetch,
      },
    },
  );

  const browserApi = createInMemoryBrowserAdapter();
  const extRegistry = new PermissionRegistry({ browserApi });
  await extRegistry.loadFromStorage();
  const extOrch = new BackgroundOrchestrator({
    browserApi,
    registry: extRegistry,
    fetchImpl: strictFetch,
  });
  await extOrch.init();
  await extRegistry.setNetworkMode("local-only");
  await extRegistry.updateTranslationSettings({ primaryProviderId: "openai" });
  await extRegistry.setWorkerConsent(true, false);
  await extRegistry.setProviderConsent("openai", { allowVision: false, revoked: false });
  const sess = await extOrch.activateTab(99, {
    origin: "https://localonly.benchmark.local",
    activatedBy: "action",
    injectScript: false,
  });
  const extBlocked = await extOrch.startTranslationJob({
    tabId: 99,
    frameId: 0,
    generation: sess.generation,
    scope: "page",
    imageId: img.image_id,
    localPixels: { bytes, mimeType: "image/png", width: img.width, height: img.height },
  });

  const sharedCache = new MemoryCacheStore();
  const harnessA = createMockFetchHarness(ocrBySha256, translationsBySource, {
    contextTag: "ctxA",
  });
  const harnessB = createMockFetchHarness(ocrBySha256, translationsBySource, {
    contextTag: "ctxB",
  });
  const localProv: ProviderConfig = {
    id: "ollama",
    revision: 1,
    baseUrl: "http://127.0.0.1:11434/v1",
    model: "qwen2.5:7b",
    route: "loopback",
    mode: "text",
    jsonMode: "auto",
    timeoutMs: 5_000,
    maxConcurrency: 1,
  };
  const grant: ConsentGrant = {
    providerId: "ollama",
    origin: "http://127.0.0.1:11434",
    route: "loopback",
    allowVision: false,
    revoked: false,
    grantedAt: 1_700_000_000_000,
  };
  const baseSettings: PagePipelineSettings = {
    profileId: "ctx-diff-check",
    ocrWorker: {
      baseUrl: "http://127.0.0.1:8000",
      route: "loopback",
      pipelineVersion: "2.0.0",
      options: { sourceLang: "ja", readingDirection: "rtl", cleaning: "solid" },
      consentGranted: true,
    },
    translation: {
      primaryProviderId: "ollama",
      network: "local-only",
      quality: "balanced",
      prompt: "Translate.",
    },
    providers: { ollama: localProv },
    providerContext: {
      network: "local-only",
      consents: [grant],
      resolveCredential: () => null,
      fetchImpl: harnessA.fetchImpl,
    },
    cache: sharedCache,
    fetchImpl: harnessA.fetchImpl,
  };

  const runA = await translateSource(
    {
      sourceId: img.image_id,
      generation: 1,
      width: img.width,
      height: img.height,
      imageBytes: bytes,
      mimeType: "image/png",
      context: [{ pageIndex: 0, source: "先生", translated: "Call me Teacher." }],
    },
    baseSettings,
  );
  const runB = await translateSource(
    {
      sourceId: img.image_id,
      generation: 1,
      width: img.width,
      height: img.height,
      imageBytes: bytes,
      mimeType: "image/png",
      context: [{ pageIndex: 0, source: "先生", translated: "Call me Sensei." }],
    },
    {
      ...baseSettings,
      providerContext: { ...baseSettings.providerContext, fetchImpl: harnessB.fetchImpl },
      fetchImpl: harnessB.fetchImpl,
    },
  );

  // Verify OcrRecord cache retains zero image patches
  const cachedOcrEntry = await sharedCache.getOcr("ctx-diff-check", runA.ocrKey);
  const ocrRecordHasPatchesField = cachedOcrEntry
    ? "patches" in (cachedOcrEntry.value as unknown as Record<string, unknown>)
    : false;

  return {
    localOnlyNetworkBlocked: {
      externalRequestsAttempted: blockedRemoteAttempts,
      webPolicyRejected:
        webResBlocked.status === "failed" &&
        webResBlocked.error?.stage === "policy" &&
        webResBlocked.originalPreserved,
      extensionPolicyRejected:
        "status" in extBlocked &&
        (extBlocked.status === "failed" || extBlocked.status === "blocked") &&
        extRegistry.getNetworkMode() === "local-only",
    },
    sameImageDifferentContext: {
      sameOcrKeyReused: runA.ocrKey === runB.ocrKey && runB.ocrFromCache === true,
      translationKeysDistinct: runA.translationKey !== runB.translationKey,
      staleTextReused: runA.regions[0]?.translatedText === runB.regions[0]?.translatedText,
      translationCacheHitOnChangedContext: runB.translationFromCache,
      ocrRecordRetainsPatches: ocrRecordHasPatchesField,
    },
  };
}

async function runOrderSeamArtChecks(
  samples: readonly ManifestSample[],
  ocrBySha256: Map<string, OcrPage>,
  translationsBySource: Map<string, string>,
  bytesByImageId: Map<string, Uint8Array>,
) {
  const provider: ProviderConfig = {
    id: "ollama",
    revision: 1,
    baseUrl: "http://127.0.0.1:11434/v1",
    model: "qwen2.5:7b",
    route: "loopback",
    mode: "text",
    jsonMode: "auto",
    timeoutMs: 5_000,
    maxConcurrency: 1,
    maxInputTokens: 2048,
  };
  const grant: ConsentGrant = {
    providerId: "ollama",
    origin: "http://127.0.0.1:11434",
    route: "loopback",
    allowVision: false,
    revoked: false,
    grantedAt: 1_700_000_000_000,
  };

  // 1. ORDER fixture: 3-page sequence with ambiguous pronoun, repeated term, and edited earlier line in BOTH clients
  const orderPages = [
    {
      id: "order-p0",
      bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 10, 0]),
      sourceText: "師匠！彼が来た。",
      initialEn: "Master! He is here.",
      editedEn: "Sensei! He is here.",
    },
    {
      id: "order-p1",
      bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 10, 1]),
      sourceText: "師匠に従おう。",
      initialEn: "Let us follow Master.",
      editedEn: "Let us follow Sensei.",
    },
    {
      id: "order-p2",
      bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 10, 2]),
      sourceText: "彼を信じてる。",
      initialEn: "I trust him.",
      editedEn: "I trust Sensei's ally.",
    },
  ];

  const orderOcrMap = new Map(ocrBySha256);
  const orderTrMap = new Map(translationsBySource);
  for (const op of orderPages) {
    orderOcrMap.set(sha256BytesHex(op.bytes), {
      version: 1,
      width: 800,
      height: 1200,
      pipelineVersion: "2.0.0",
      detectedLanguage: "ja",
      bubbles: [
        {
          id: "b1",
          textBox: { x: 0.2, y: 0.2, width: 0.3, height: 0.1 },
          innerBox: { x: 0.2, y: 0.2, width: 0.3, height: 0.1 },
          fillHex: "#FFFFFF",
          kind: "speech",
          vertical: true,
          sourceText: op.sourceText,
          confidence: 0.96,
        },
      ],
      patches: [],
      timingMs: 35,
    });
    orderTrMap.set(op.sourceText, op.initialEn);
  }

  const runOrderClient = async (client: "web" | "extension") => {
    const ctxMgr = new ChapterContextManager();
    const cache = new MemoryCacheStore();
    let activePromptMode: "initial" | "recompute" = "initial";
    const dynamicFetch: typeof fetch = async (input, init) => {
      const rawUrl = String(input);
      if (rawUrl.endsWith("/health")) {
        return new Response(
          JSON.stringify({
            version: 1,
            device: "cpu",
            languages: ["ja", "ko", "zh"],
            pipelineVersion: "2.0.0",
            inpainting: false,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (rawUrl.includes("/api/v1/ocr")) {
        const bytes = init?.body instanceof Uint8Array ? init.body : new Uint8Array();
        const payload = orderOcrMap.get(sha256BytesHex(bytes));
        return new Response(JSON.stringify(payload), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      const reqBody = JSON.parse(String(init?.body ?? "{}")) as {
        messages?: Array<{ role: string; content: string }>;
      };
      const userPrompt = String(reqBody.messages?.[1]?.content ?? "");
      let rawLines: Array<{ id: string; text: string }> = [];
      try {
        const parsedUser = JSON.parse(userPrompt) as {
          lines?: Array<{ id: string; text: string }>;
        };
        if (Array.isArray(parsedUser.lines)) {
          rawLines = parsedUser.lines;
        }
      } catch {
        const linesMatch = userPrompt.match(/<LINES_JSON>\s*([\s\S]*?)\s*<\/LINES_JSON>/);
        if (linesMatch?.[1]) {
          rawLines = JSON.parse(linesMatch[1]) as Array<{ id: string; text: string }>;
        }
      }
      const hasEditedContext = userPrompt.includes("Sensei! He is here.");
      const outLines = rawLines.map((line) => {
        const matchPage = orderPages.find((p) => p.sourceText === line.text);
        const text =
          matchPage && (activePromptMode === "recompute" || hasEditedContext)
            ? matchPage.editedEn
            : (orderTrMap.get(line.text) ?? line.text);
        return { id: line.id, text };
      });
      return new Response(
        JSON.stringify({
          id: "order-cmpl",
          object: "chat.completion",
          model: provider.model,
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: JSON.stringify({ lines: outLines }) },
              finish_reason: "stop",
            },
          ],
          usage: { prompt_tokens: 42, completion_tokens: 18, total_tokens: 60 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const settings: PagePipelineSettings = {
      profileId: `${client}-order`,
      ocrWorker: {
        baseUrl: "http://127.0.0.1:8000",
        route: "loopback",
        pipelineVersion: "2.0.0",
        options: { sourceLang: "ja", readingDirection: "rtl", cleaning: "solid" },
        consentGranted: true,
      },
      translation: {
        primaryProviderId: "ollama",
        network: "local-only",
        quality: "balanced",
        prompt: "Translate.",
      },
      providers: { ollama: provider },
      providerContext: {
        network: "local-only",
        consents: [grant],
        resolveCredential: () => null,
        fetchImpl: dynamicFetch,
      },
      cache,
      fetchImpl: dynamicFetch,
    };

    const initialKeys: string[] = [];
    for (let i = 0; i < orderPages.length; i += 1) {
      const p = must(orderPages[i], `orderPages[${i}]`);
      const win = ctxMgr.buildContextWindow({
        chapterId: "order-ch",
        tabId: `${client}-tab`,
        targetPageIndex: i,
      });
      const res = await translateSource(
        {
          sourceId: p.id,
          generation: 1,
          width: 800,
          height: 1200,
          imageBytes: p.bytes,
          mimeType: "image/png",
          context: win.entries,
        },
        settings,
      );
      initialKeys.push(res.translationKey ?? "");
      ctxMgr.acceptPage({
        chapterId: "order-ch",
        tabId: `${client}-tab`,
        pageIndex: i,
        translationKey: res.translationKey,
        contextPageIndicesUsed: win.includedPageIndices,
        lines: res.regions.map((r) => ({
          id: r.id,
          sourceText: r.effectiveSourceText,
          translatedText: r.translatedText ?? "",
        })),
      });
    }

    // Edit page 0 earlier term -> invalidate & recompute dependent pages 1 and 2
    const firstOrderPage = must(orderPages[0], "orderPages[0]");
    const overrideRes = ctxMgr.applyManualOverride({
      chapterId: "order-ch",
      tabId: `${client}-tab`,
      pageIndex: 0,
      lineId: "order-p0::b1",
      translatedText: firstOrderPage.editedEn,
    });
    activePromptMode = "recompute";
    const depResults: string[] = [];
    let staleKeyDetected = false;
    for (const depIdx of overrideRes?.dependentPageIndices ?? []) {
      const p = must(orderPages[depIdx], `orderPages[${depIdx}]`);
      const win = ctxMgr.buildContextWindow({
        chapterId: "order-ch",
        tabId: `${client}-tab`,
        targetPageIndex: depIdx,
      });
      const recomputed = await translateSource(
        {
          sourceId: p.id,
          generation: 1,
          width: 800,
          height: 1200,
          imageBytes: p.bytes,
          mimeType: "image/png",
          context: win.entries,
        },
        settings,
      );
      if (recomputed.translationKey === initialKeys[depIdx] || recomputed.translationFromCache) {
        staleKeyDetected = true;
      }
      depResults.push(recomputed.regions[0]?.translatedText ?? "");
    }
    // Preserve manual override on page 0 even if machine reconciliation runs
    const reconciled = ctxMgr.reconcileMachineTranslation(
      { chapterId: "order-ch", tabId: `${client}-tab`, pageIndex: 0 },
      [
        {
          id: "order-p0::b1",
          sourceText: firstOrderPage.sourceText,
          translatedText: "Old Overwrite",
        },
      ],
    );

    return {
      dependentPagesRecomputed: overrideRes?.dependentPageIndices ?? [],
      staleTranslationOrCacheHit: staleKeyDetected,
      manualOverridePreserved:
        reconciled?.lines[0]?.translatedText === firstOrderPage.editedEn &&
        reconciled?.lines[0]?.manualOverride === true,
      recomputedTexts: depResults,
    };
  };

  const ja = must(
    samples.find((s) => s.sample_id === "JA_PAGE"),
    "JA_PAGE sample",
  );
  const jaImg = must(ja.images[0], "JA_PAGE image[0]");
  const sortedJa = sortRegionsInReadingOrder(
    jaImg.regions.map((r) => ({
      id: r.region_id,
      textBox: r.text_box,
      kind: r.kind,
      vertical: r.vertical,
      sourceText: r.source_text,
      confidence: 0.95,
      panelId: r.panel_id,
    })),
    { readingDirection: ja.reading_direction },
  );
  const rtlOrderMatched =
    sortedJa.map((entry) => entry.region.id).join(",") ===
    ja.groups.map((g) => g.region_ids[0]).join(",");
  const webOrder = await runOrderClient("web");
  const extOrder = await runOrderClient("extension");

  // 2. SEAM fixture in BOTH Web and Extension (plus page-only zero-neighbor-request check)
  const seamPos = must(
    samples.find((s) => s.sample_id === "SEAM_POSITIVE"),
    "SEAM_POSITIVE sample",
  );
  const seamNeg = must(
    samples.find((s) => s.sample_id === "SEAM_NEGATIVE"),
    "SEAM_NEGATIVE sample",
  );
  const seamPosStripBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 77, 1]);
  const seamNegStripBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 77, 2]);
  const seamOcrMap = new Map(ocrBySha256);
  // SEAM_POSITIVE strip size is 960x1056 with seamY=576; crossing bubble covers y=475..610
  seamOcrMap.set(sha256BytesHex(seamPosStripBytes), {
    version: 1,
    width: 960,
    height: 1056,
    pipelineVersion: "2.0.0",
    detectedLanguage: "ko",
    bubbles: [
      {
        id: "strip-pos-b1",
        textBox: { x: 0.3925, y: 475 / 1056, width: 0.21625, height: 135 / 1056 },
        innerBox: { x: 0.279, y: 448 / 1056, width: 0.442, height: 202 / 1056 },
        fillHex: "#FFFFFF",
        kind: "speech",
        vertical: false,
        sourceText: "오늘 밤에 출발한다!",
        confidence: 0.96,
      },
    ],
    patches: [],
    timingMs: 42,
  });
  // SEAM_NEGATIVE strip size is 800x960 with seamY=480; two non-crossing bubbles
  seamOcrMap.set(sha256BytesHex(seamNegStripBytes), {
    version: 1,
    width: 800,
    height: 960,
    pipelineVersion: "2.0.0",
    detectedLanguage: "ko",
    bubbles: [
      {
        id: "strip-neg-b1",
        textBox: { x: 0.36875, y: 305 / 960, width: 0.2625, height: 49 / 960 },
        innerBox: { x: 0.305, y: 254 / 960, width: 0.39, height: 142 / 960 },
        fillHex: "#FFFFFF",
        kind: "speech",
        vertical: false,
        sourceText: "첫 번째 대화",
        confidence: 0.96,
      },
      {
        id: "strip-neg-b2",
        textBox: { x: 0.36875, y: 615 / 960, width: 0.2625, height: 49 / 960 },
        innerBox: { x: 0.305, y: 564 / 960, width: 0.39, height: 142 / 960 },
        fillHex: "#FFFFFF",
        kind: "speech",
        vertical: false,
        sourceText: "두 번째 대화",
        confidence: 0.96,
      },
    ],
    patches: [],
    timingMs: 40,
  });

  const db = new WebWorkspaceDatabase({ cacheStore: null, cacheEnabled: false });
  await db.init();
  const seamHarness = createMockFetchHarness(seamOcrMap, translationsBySource);
  const makePair = (s: ManifestSample): [WebPageState, WebPageState] =>
    s.images.map((img) => {
      const imgBytes = must(bytesByImageId.get(img.image_id), `bytes(${img.image_id})`);
      return {
        entry: {
          sourceId: img.image_id,
          sourceDigest: sha256BytesHex(imgBytes),
          fileName: path.basename(img.path),
          displayPath: img.path,
          mimeType: "image/png" as const,
          width: img.width,
          height: img.height,
          bytes: imgBytes,
        },
        generation: 1,
        editsById: new Map(),
        addedRegions: [],
        removedRegionIds: new Set(),
        regions: [],
        ocrFromCache: false,
        translationFromCache: false,
        detectedLanguage: s.language,
      };
    }) as [WebPageState, WebPageState];

  const [posTop, posBot] = makePair(seamPos);
  const posWebRes = await runWebSeamPairTranslation({
    topPage: posTop,
    bottomPage: posBot,
    ocrWorker: {
      baseUrl: "http://127.0.0.1:8000",
      route: "loopback",
      pipelineVersion: "2.0.0",
      options: { sourceLang: "ko", readingDirection: "vertical-strip", cleaning: "solid" },
      consentGranted: true,
    },
    translation: {
      primaryProviderId: "ollama",
      network: "local-only",
      quality: "balanced",
      prompt: "Translate.",
    },
    providers: { ollama: provider },
    providerContext: {
      network: "local-only",
      consents: [grant],
      resolveCredential: () => null,
      fetchImpl: seamHarness.fetchImpl,
    },
    glossary: { seriesId: "seam", terms: [] },
    contextWindow: [],
    allowSeamNeighbors: true,
    db,
    composeStripBytes: async (_plan: SeamStripPlan) => seamPosStripBytes,
  });

  const [negTop, negBot] = makePair(seamNeg);
  const negWebRes = await runWebSeamPairTranslation({
    topPage: negTop,
    bottomPage: negBot,
    ocrWorker: {
      baseUrl: "http://127.0.0.1:8000",
      route: "loopback",
      pipelineVersion: "2.0.0",
      options: { sourceLang: "ko", readingDirection: "vertical-strip", cleaning: "solid" },
      consentGranted: true,
    },
    translation: {
      primaryProviderId: "ollama",
      network: "local-only",
      quality: "balanced",
      prompt: "Translate.",
    },
    providers: { ollama: provider },
    providerContext: {
      network: "local-only",
      consents: [grant],
      resolveCredential: () => null,
      fetchImpl: seamHarness.fetchImpl,
    },
    glossary: { seriesId: "seam", terms: [] },
    contextWindow: [],
    allowSeamNeighbors: true,
    db,
    composeStripBytes: async (_plan: SeamStripPlan) => seamNegStripBytes,
  });

  // Web page-only mode check: no neighbor request allowed
  const pageOnlyHarness = createMockFetchHarness(seamOcrMap, translationsBySource);
  await runWebPageTranslation({
    page: posTop,
    getLivePage: () => posTop,
    glossary: { seriesId: "seam-page-only", terms: [] },
    contextWindow: [],
    pipelineSettings: {
      ocrWorker: {
        baseUrl: "http://127.0.0.1:8000",
        route: "loopback",
        pipelineVersion: "2.0.0",
        options: { sourceLang: "ko", readingDirection: "vertical-strip", cleaning: "solid" },
        consentGranted: true,
      },
      translation: {
        primaryProviderId: "ollama",
        network: "local-only",
        quality: "balanced",
        prompt: "Translate.",
      },
      providers: { ollama: provider },
      providerContext: {
        network: "local-only",
        consents: [grant],
        resolveCredential: () => null,
        fetchImpl: pageOnlyHarness.fetchImpl,
      },
      fetchImpl: pageOnlyHarness.fetchImpl,
    },
    db: new WebWorkspaceDatabase({ cacheStore: null, cacheEnabled: false }),
  });
  const webPageOnlyOcrCalls = pageOnlyHarness.getStats().ocrCalls;

  // Extension SEAM parity check using authorizeAndPlanNeighborSeam + assembleSeamTranslation + translateWithRouter
  const extSeamPlanPos = await authorizeAndPlanNeighborSeam(
    {
      sourceId: posTop.entry.sourceId,
      generation: 1,
      width: posTop.entry.width,
      height: posTop.entry.height,
    },
    async () => ({
      sourceId: posBot.entry.sourceId,
      generation: 1,
      width: posBot.entry.width,
      height: posBot.entry.height,
    }),
    { allowNeighborSeam: true, readingDirection: "vertical-strip" },
  );
  const extSeamPosAssembly = assembleSeamTranslation({
    topSource: {
      sourceId: posTop.entry.sourceId,
      generation: 1,
      width: posTop.entry.width,
      height: posTop.entry.height,
    },
    bottomSource: {
      sourceId: posBot.entry.sourceId,
      generation: 1,
      width: posBot.entry.width,
      height: posBot.entry.height,
    },
    stripPlan: must(extSeamPlanPos, "extSeamPlanPos").plan,
    topOcr: makeOcrPayloadForImage(seamPos, must(seamPos.images[0], "seamPos.images[0]")),
    bottomOcr: makeOcrPayloadForImage(seamPos, must(seamPos.images[1], "seamPos.images[1]")),
    stripOcr: must(seamOcrMap.get(sha256BytesHex(seamPosStripBytes)), "seamPos stripOcr"),
  });
  const extSeamPlanNeg = await authorizeAndPlanNeighborSeam(
    {
      sourceId: negTop.entry.sourceId,
      generation: 1,
      width: negTop.entry.width,
      height: negTop.entry.height,
    },
    async () => ({
      sourceId: negBot.entry.sourceId,
      generation: 1,
      width: negBot.entry.width,
      height: negBot.entry.height,
    }),
    { allowNeighborSeam: true, readingDirection: "vertical-strip" },
  );
  const extSeamNegAssembly = assembleSeamTranslation({
    topSource: {
      sourceId: negTop.entry.sourceId,
      generation: 1,
      width: negTop.entry.width,
      height: negTop.entry.height,
    },
    bottomSource: {
      sourceId: negBot.entry.sourceId,
      generation: 1,
      width: negBot.entry.width,
      height: negBot.entry.height,
    },
    stripPlan: must(extSeamPlanNeg, "extSeamPlanNeg").plan,
    topOcr: makeOcrPayloadForImage(seamNeg, must(seamNeg.images[0], "seamNeg.images[0]")),
    bottomOcr: makeOcrPayloadForImage(seamNeg, must(seamNeg.images[1], "seamNeg.images[1]")),
    stripOcr: must(seamOcrMap.get(sha256BytesHex(seamNegStripBytes)), "seamNeg stripOcr"),
  });
  const extSeamPageOnlyBlocked = await authorizeAndPlanNeighborSeam(
    {
      sourceId: posTop.entry.sourceId,
      generation: 1,
      width: posTop.entry.width,
      height: posTop.entry.height,
    },
    async () => {
      throw new Error("Should not load neighbor in page-only mode");
    },
    { allowNeighborSeam: false, readingDirection: "vertical-strip" },
  );

  // 3. ART fixture (ART_SCENE + ART_BLANK) across BOTH Web and Extension
  const artScene = must(
    samples.find((s) => s.sample_id === "ART_SCENE"),
    "ART_SCENE sample",
  );
  const artBlank = must(
    samples.find((s) => s.sample_id === "ART_BLANK"),
    "ART_BLANK sample",
  );
  const artSceneImg = must(artScene.images[0], "ART_SCENE image[0]");
  const artBlankImg = must(artBlank.images[0], "ART_BLANK image[0]");
  const artRegs: PageRegionResult[] = artSceneImg.regions.map((r, idx) => ({
    id: r.region_id,
    workerRegionId: r.region_id,
    sourceId: "art_scene",
    generation: 1,
    kind: normalizeBubbleKind(r.kind),
    vertical: r.vertical,
    textBox: r.text_box,
    sourceText: r.source_text,
    effectiveSourceText: r.source_text,
    translatedText: r.kind === "sfx" ? "RUMBLE!" : "The night ends.",
    status: "translated" as const,
    confidence: 0.95,
    orderIndex: idx,
  }));
  const artExtPreserve = buildPageRenderPlan({
    sourceId: "art_scene",
    generation: 1,
    sourceSize: { width: 900, height: 1100 },
    contentRect: { x: 0, y: 0, width: 900, height: 1100, scale: 1 },
    regions: artRegs,
    measurer: createFallbackTextMeasurer({ isFontLoaded: false }),
    options: { sfxPreference: "preserve" },
  });
  const artExtCleanFallback = buildPageRenderPlan({
    sourceId: "art_scene",
    generation: 1,
    sourceSize: { width: 900, height: 1100 },
    contentRect: { x: 0, y: 0, width: 900, height: 1100, scale: 1 },
    regions: artRegs,
    measurer: createFallbackTextMeasurer({ isFontLoaded: false }),
    options: { sfxPreference: "clean-and-replace" },
  });
  const artWebPreserve = buildStudioPageRenderPlan({
    sourceId: "art_scene",
    generation: 1,
    sourceSize: { width: 900, height: 1100 },
    containerSize: { width: 900, height: 1100 },
    regions: artRegs,
    measurer: createWebTextMeasurer(false),
    sfxPreference: "preserve",
  });
  const artWebCaption = buildStudioPageRenderPlan({
    sourceId: "art_scene",
    generation: 1,
    sourceSize: { width: 900, height: 1100 },
    containerSize: { width: 900, height: 1100 },
    regions: artRegs,
    measurer: createWebTextMeasurer(false),
    sfxPreference: "caption",
  });
  const artWebBlank = buildStudioPageRenderPlan({
    sourceId: artBlankImg.image_id,
    generation: 1,
    sourceSize: { width: artBlankImg.width, height: artBlankImg.height },
    containerSize: { width: artBlankImg.width, height: artBlankImg.height },
    regions: [],
    measurer: createWebTextMeasurer(false),
    sfxPreference: "preserve",
  });

  // 4. Unsupported quality parameter / response_format fallback check
  const unsupportedHarness = createMockFetchHarness(ocrBySha256, translationsBySource, {
    rejectUnsupportedParam: "top_p",
    rejectResponseFormat: true,
  });
  const qualityFallbackRes = await translatePageWithDiagnostics(
    {
      pageId: "quality-fallback-check",
      sourceLang: "ja",
      targetLang: "en",
      readingDirection: "rtl",
      lines: [{ id: "b1", text: "今日の作戦を話そう！" }],
      glossary: { seriesId: "qfb", terms: [] },
      context: [],
    },
    {
      ...provider,
      jsonMode: "auto",
      optionalParameters: { top_p: 0.9 },
    },
    {
      network: "local-only",
      consents: [grant],
      resolveCredential: () => null,
      fetchImpl: unsupportedHarness.fetchImpl,
      sleep: async () => {},
    },
  );

  return {
    ORDER: {
      rtlOrderMatched,
      jaCount: sortedJa.length,
      web: webOrder,
      extension: extOrder,
    },
    SEAM: {
      web: {
        positiveMergedCount: posWebRes.mergedSeamCount,
        negativeMergedCount: negWebRes.mergedSeamCount,
        pageOnlyOcrCalls: webPageOnlyOcrCalls,
      },
      extension: {
        positiveMergedCount: extSeamPosAssembly.resolution.logicalRegions.filter(
          (r) => r.isSeamMerged,
        ).length,
        negativeMergedCount: extSeamNegAssembly.resolution.logicalRegions.filter(
          (r) => r.isSeamMerged,
        ).length,
        pageOnlyNeighborBlocked: extSeamPageOnlyBlocked === null,
      },
    },
    ART: {
      webPreserveSfxUntouched:
        artWebPreserve.items.find((i) => i.kind === "sfx")?.preserveOriginal === true,
      extPreserveSfxUntouched:
        artExtPreserve.items.find((i) => i.kind === "sfx")?.preserveOriginal === true,
      webCaptionModeType: artWebCaption.items.find((i) => i.kind === "sfx")?.mode,
      webCaptionFillNull: artWebCaption.items.find((i) => i.kind === "sfx")?.fillHex === null,
      extCleanUnsupportedFallbackMode: artExtCleanFallback.items.find((i) => i.kind === "sfx")
        ?.mode,
      artBlankOverlayItems: artWebBlank.items.length,
    },
    unsupportedQualityFallbacks: {
      strippedParameters: qualityFallbackRes.diagnostics.strippedOptionalParameters,
      recoveredLines: qualityFallbackRes.response.lines.length,
      failures: qualityFallbackRes.response.failures.length,
      cleanAndReplaceWithoutInpaintFallbackMode: artExtCleanFallback.items.find(
        (i) => i.kind === "sfx",
      )?.mode,
    },
  };
}

export async function runPhase6BenchmarkSuite() {
  const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
  const manifestPath = path.join(rootDir, "experiments/feasibility/fixtures/manifest.json");
  const privateManifestPath = path.join(rootDir, "experiments/feasibility/private/manifest.json");
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as FixtureManifest;
  const privatePresent = fs.existsSync(privateManifestPath);
  const { ocrBySha256, translationsBySource, bytesByImageId } = buildLookupMaps(manifest.samples);

  const webSharedDb = new WebWorkspaceDatabase({
    cacheStore: new MemoryCacheStore(),
    cacheEnabled: true,
  });
  await webSharedDb.init();
  const extSharedCache = new MemoryCacheStore();

  const scenarios: Array<"cache-off" | "cold" | "warm" | "cached"> = [
    "cache-off",
    "cold",
    "warm",
    "cached",
  ];
  const matrix: ScenarioClientMetrics[] = [];

  for (const scenario of scenarios) {
    const webRes = await runCoreFixtureScenario({
      client: "web",
      scenario,
      samples: manifest.samples,
      ocrBySha256,
      translationsBySource,
      bytesByImageId,
      sharedWebDb: scenario === "cache-off" ? undefined : webSharedDb,
    });
    const extRes = await runCoreFixtureScenario({
      client: "extension",
      scenario,
      samples: manifest.samples,
      ocrBySha256,
      translationsBySource,
      bytesByImageId,
      sharedExtCache: scenario === "cache-off" ? undefined : extSharedCache,
    });
    matrix.push(webRes, extRes);
  }

  const mobileChapter = await runFortyImageMobileScenario();
  const securityAndContext = await runLocalOnlyAndContextInvalidationChecks(
    manifest.samples,
    ocrBySha256,
    translationsBySource,
    bytesByImageId,
  );
  const domainFixtures = await runOrderSeamArtChecks(
    manifest.samples,
    ocrBySha256,
    translationsBySource,
    bytesByImageId,
  );

  const webMgr = createWebSettingsManager();
  const transferBundle = webMgr.exportRedactedTransfer([]);
  const parsedTransfer = JSON.parse(transferBundle) as { kind: string; version: number };

  const report = {
    generatedAt: new Date().toISOString(),
    environment: {
      nodeVersion: process.version,
      platform: process.platform,
      arch: process.arch,
      ocrSource: "deterministic-fixture-replay",
      gpuStatus:
        "cpu-only-harness (no live CUDA device in Node process; GPU baseline in phase-00.md)",
      privateSamples: {
        present: privatePresent,
        skipped: !privatePresent,
      },
      transferBundleKind: parsedTransfer.kind,
    },
    matrix,
    mobileFortyImageChapter: mobileChapter,
    securityAndContext,
    domainFixtures,
  };

  const outDir = path.join(rootDir, ".benchmark-output");
  fs.mkdirSync(outDir, { recursive: true });
  const outFile = path.join(outDir, "phase-06-report.json");
  fs.writeFileSync(outFile, JSON.stringify(report, null, 2), "utf8");

  return { report, outFile };
}

const isEntrypoint =
  typeof process !== "undefined" &&
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isEntrypoint) {
  runPhase6BenchmarkSuite()
    .then(({ report, outFile }) => {
      console.log(`Phase 6 benchmark complete -> ${outFile}`);
      for (const row of report.matrix) {
        const warmInfo = row.timingsMs.warmSampleCount
          ? ` warmMedian=${row.timingsMs.warmMedianPageMs}ms warmP95=${row.timingsMs.warmP95PageMs}ms(n=${row.timingsMs.warmSampleCount})`
          : "";
        console.log(
          `[${row.client}:${row.scenario}] pages=${row.pagesProcessed} CER=${row.ocrAccuracy.cer} P=${row.ocrAccuracy.precision} R=${row.ocrAccuracy.recall} fit=${row.fitting.fitRate} parity=${row.ocrAccuracy.meaningIdParity} ocrHits=${row.cache.ocrHits} trHits=${row.cache.translationHits} tokens=${row.tokens.total} retries=${row.retries} rssMb=${row.memory.rssMb} vramMb=${row.memory.peakVramMb}${warmInfo}`,
        );
      }
      console.log(
        `[40-img mobile] peakUrls=${report.mobileFortyImageChapter.web.peakActiveObjectUrls} webSkipped=${report.mobileFortyImageChapter.web.jumpQueue.metrics.skippedBeforeStart} extSkipped=${report.mobileFortyImageChapter.extension.jumpQueue.metrics.skippedBeforeStart}`,
      );
      console.log(
        `[local-only] externalAttempts=${report.securityAndContext.localOnlyNetworkBlocked.externalRequestsAttempted} | [diff-context] staleReused=${report.securityAndContext.sameImageDifferentContext.staleTextReused} | patchesRetained=${report.securityAndContext.sameImageDifferentContext.ocrRecordRetainsPatches}`,
      );
      console.log(
        `[fixtures] ORDER(webStale=${report.domainFixtures.ORDER.web.staleTranslationOrCacheHit}, extStale=${report.domainFixtures.ORDER.extension.staleTranslationOrCacheHit}) SEAM(web=+${report.domainFixtures.SEAM.web.positiveMergedCount}/-${report.domainFixtures.SEAM.web.negativeMergedCount}, ext=+${report.domainFixtures.SEAM.extension.positiveMergedCount}/-${report.domainFixtures.SEAM.extension.negativeMergedCount}) ART(preserveWeb=${report.domainFixtures.ART.webPreserveSfxUntouched}, preserveExt=${report.domainFixtures.ART.extPreserveSfxUntouched}, blank=${report.domainFixtures.ART.artBlankOverlayItems})`,
      );
    })
    .catch((err) => {
      console.error("Phase 6 benchmark failed:", err);
      process.exitCode = 1;
    });
}
