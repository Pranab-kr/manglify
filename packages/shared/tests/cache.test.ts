import { IDBFactory } from "fake-indexeddb";
import { describe, expect, it } from "vitest";
import {
  buildEditKey,
  buildOcrKey,
  buildTranslationKey,
  type CacheStoreAdapter,
  canonicalizeJson,
  createEditRecord,
  createOcrRecord,
  createTranslationRecord,
  DEFAULT_CACHE_TTL_MS,
  IndexedDbCacheStore,
  MemoryCacheStore,
  type OcrCacheKeyInput,
  type TranslationCacheKeyInput,
} from "../src/cache/index.js";
import type { EditRecord, OcrPage, TranslatePageResponse } from "../src/contracts/index.js";

const VALID_WEBP_BASE64 = "UklGRh4AAABXRUJQVlA4TBEAAAAvA8AAAAfQ//73v/+BiOh/AAA=";
const SENTINEL_SECRET = "sk-sentinel-secret-9999";

function makeOcrPageWithPatchAndSecret(): OcrPage & { apiKey: string; rawPayload: unknown } {
  return {
    version: 1,
    width: 800,
    height: 1200,
    pipelineVersion: "1.0.0",
    detectedLanguage: "ja",
    bubbles: [
      {
        id: "b1",
        textBox: { x: 0.1, y: 0.1, width: 0.2, height: 0.2 },
        innerBox: { x: 0.08, y: 0.08, width: 0.24, height: 0.24 },
        kind: "speech",
        vertical: true,
        sourceText: "おはよう",
        confidence: 0.95,
        fillHex: "#FFFFFF",
      },
    ],
    patches: [
      {
        id: "b1",
        bounds: { x: 0.09, y: 0.09, width: 0.22, height: 0.22 },
        webpBase64: VALID_WEBP_BASE64,
      },
    ],
    timingMs: 123.4,
    apiKey: SENTINEL_SECRET,
    rawPayload: { secret: SENTINEL_SECRET },
  };
}

function makeTranslationResponseWithSecret(
  overrides: Partial<TranslatePageResponse> = {},
): TranslatePageResponse & { authorization: string; rawResponse: string } {
  return {
    lines: [{ id: "b1", text: "Good morning." }],
    failures: [{ id: "b2", code: "missing" }],
    providerId: "prov-local",
    model: "qwen2.5:7b",
    authorization: `Bearer ${SENTINEL_SECRET}`,
    rawResponse: `prompt + ${SENTINEL_SECRET}`,
    ...overrides,
  };
}

function makeBaseOcrKeyInput(overrides: Partial<OcrCacheKeyInput> = {}): OcrCacheKeyInput {
  return {
    profileId: "profile-a",
    imageDigest: "sha256-image-001",
    options: {
      sourceLang: "ja",
      readingDirection: "rtl",
      cleaning: "solid",
    },
    pipelineVersion: "1.0.0",
    ...overrides,
  };
}

function makeBaseTranslationKeyInput(
  overrides: Partial<TranslationCacheKeyInput> = {},
): TranslationCacheKeyInput {
  return {
    profileId: "profile-a",
    ocrKeyOrVisionDigest: "ocr:v1:abc123",
    lines: [{ id: "b1", text: "おはよう" }],
    sourceLang: "ja",
    targetLang: "en",
    readingDirection: "rtl",
    mode: "text",
    providerId: "prov-local",
    providerRevision: 1,
    model: "qwen2.5:7b",
    generationSettings: {
      temperature: 0.3,
      maxInputTokens: 4096,
      maxOutputTokens: 2048,
      jsonMode: "auto",
      optionalParameters: { seed: 42 },
    },
    promptVersion: "1.0.0",
    prompt: "Translate naturally.",
    glossary: {
      seriesId: "s1",
      terms: [{ source: "おはよう", target: "Morning" }],
      tone: "casual",
    },
    context: [{ pageIndex: 1, source: "前", translated: "Before" }],
    ...overrides,
  };
}

async function dumpIdbContents(idb: IDBFactory, dbName: string): Promise<string> {
  return await new Promise<string>((resolve, reject) => {
    const req = idb.open(dbName, 1);
    req.onerror = () => reject(req.error);
    req.onsuccess = () => {
      const db = req.result;
      const storeNames = Array.from(db.objectStoreNames);
      if (storeNames.length === 0) {
        db.close();
        resolve("");
        return;
      }
      const tx = db.transaction(storeNames, "readonly");
      const dumped: Record<string, unknown[]> = {};
      for (const name of storeNames) {
        const getAllReq = tx.objectStore(name).getAll();
        getAllReq.onsuccess = () => {
          dumped[name] = getAllReq.result as unknown[];
        };
      }
      tx.oncomplete = () => {
        db.close();
        resolve(JSON.stringify(dumped));
      };
      tx.onerror = () => {
        db.close();
        reject(tx.error);
      };
    };
  });
}

describe("canonical hashing and cache key sensitivity", () => {
  it("canonicalizes JSON deterministically with sorted keys, preserved array order, and omitted vs empty distinction", () => {
    expect(canonicalizeJson({ b: 2, a: 1 })).toBe(canonicalizeJson({ a: 1, b: 2 }));
    expect(canonicalizeJson({ arr: [1, 2] })).not.toBe(canonicalizeJson({ arr: [2, 1] }));
    expect(canonicalizeJson({})).not.toBe(canonicalizeJson({ tone: "" }));
    expect(canonicalizeJson({ tone: undefined })).not.toBe(canonicalizeJson({ tone: "" }));
    expect(canonicalizeJson({ tone: "" })).not.toBe(canonicalizeJson({ tone: null }));
    expect(canonicalizeJson({ terms: [] })).not.toBe(canonicalizeJson({}));
  });

  it("changes buildTranslationKey when any single semantic field changes while OCR key survives model/prompt changes", async () => {
    const ocrKeyBefore = await buildOcrKey(makeBaseOcrKeyInput());
    const ocrKeyAfter = await buildOcrKey(makeBaseOcrKeyInput());
    expect(ocrKeyBefore).toBe(ocrKeyAfter);

    const baseTrKey = await buildTranslationKey(makeBaseTranslationKeyInput());

    const variants: Array<[string, TranslationCacheKeyInput]> = [
      ["prompt", makeBaseTranslationKeyInput({ prompt: "Translate literally." })],
      ["empty-vs-omitted-prompt", makeBaseTranslationKeyInput({ prompt: "" })],
      ["omitted-prompt", makeBaseTranslationKeyInput({ prompt: undefined })],
      ["promptVersion", makeBaseTranslationKeyInput({ promptVersion: "2.0.0" })],
      ["model", makeBaseTranslationKeyInput({ model: "qwen2.5:14b" })],
      ["readingDirection", makeBaseTranslationKeyInput({ readingDirection: "ltr" })],
      ["sourceLang", makeBaseTranslationKeyInput({ sourceLang: "zh" })],
      ["providerId", makeBaseTranslationKeyInput({ providerId: "prov-other" })],
      ["providerRevision", makeBaseTranslationKeyInput({ providerRevision: 2 })],
      [
        "generationSettings",
        makeBaseTranslationKeyInput({
          generationSettings: {
            temperature: 0.7,
            maxInputTokens: 4096,
            maxOutputTokens: 2048,
            jsonMode: "auto",
            optionalParameters: { seed: 42 },
          },
        }),
      ],
      [
        "glossary",
        makeBaseTranslationKeyInput({
          glossary: {
            seriesId: "s1",
            terms: [{ source: "おはよう", target: "Hey" }],
            tone: "casual",
          },
        }),
      ],
      [
        "context",
        makeBaseTranslationKeyInput({
          context: [{ pageIndex: 1, source: "前", translated: "Previously" }],
        }),
      ],
      [
        "corrected-line",
        makeBaseTranslationKeyInput({
          lines: [{ id: "b1", text: "おはようございます" }],
        }),
      ],
      ["profileId", makeBaseTranslationKeyInput({ profileId: "profile-b" })],
    ];

    const seen = new Set<string>([baseTrKey]);
    for (const [label, input] of variants) {
      const k = await buildTranslationKey(input);
      expect(k, `Expected ${label} change to alter translation key`).not.toBe(baseTrKey);
      expect(seen.has(k), `Expected unique key for ${label}`).toBe(false);
      seen.add(k);
    }
  });

  it("strips TemporaryPatch webpBase64 and sentinel secrets during strict record construction", () => {
    const dirtyOcr = makeOcrPageWithPatchAndSecret();
    const ocrRecord = createOcrRecord(dirtyOcr);
    const ocrSerialized = JSON.stringify(ocrRecord);
    expect(ocrSerialized).not.toContain(VALID_WEBP_BASE64);
    expect(ocrSerialized).not.toContain(SENTINEL_SECRET);
    expect("patches" in ocrRecord).toBe(false);
    expect("apiKey" in ocrRecord).toBe(false);

    const dirtyTr = makeTranslationResponseWithSecret();
    const trRecord = createTranslationRecord(dirtyTr);
    const trSerialized = JSON.stringify(trRecord);
    expect(trSerialized).not.toContain(SENTINEL_SECRET);
    expect("failures" in trRecord).toBe(false);
    expect("authorization" in trRecord).toBe(false);
  });
});

describe.each([
  {
    name: "MemoryCacheStore",
    createStore: (options: {
      now: () => number;
      maxCacheBytes?: number;
      enabled?: boolean;
    }): { store: CacheStoreAdapter; dumpAll: () => Promise<string> } => {
      const store = new MemoryCacheStore(options);
      return {
        store,
        dumpAll: async () => store.serializeDebugSnapshot(),
      };
    },
  },
  {
    name: "IndexedDbCacheStore (fake-indexeddb)",
    createStore: (options: {
      now: () => number;
      maxCacheBytes?: number;
      enabled?: boolean;
    }): { store: CacheStoreAdapter; dumpAll: () => Promise<string> } => {
      const idb = new IDBFactory();
      const dbName = `manglify-test-${Math.random().toString(36).slice(2)}`;
      const store = new IndexedDbCacheStore({
        ...options,
        dbName,
        indexedDB: idb,
      });
      return {
        store,
        dumpAll: async () => await dumpIdbContents(idb, dbName),
      };
    },
  },
])("$name behavior and privacy boundaries", ({ createStore }) => {
  it("never persists TemporaryPatch webpBase64 or sentinel secrets and survives model change on OCR while invalidating translation", async () => {
    const clock = 1_700_000_000_000;
    const { store, dumpAll } = createStore({ now: () => clock });
    await store.init();

    const ocrKey = await buildOcrKey(makeBaseOcrKeyInput());
    await store.putOcr("profile-a", ocrKey, makeOcrPageWithPatchAndSecret());

    const trKeyModelA = await buildTranslationKey(
      makeBaseTranslationKeyInput({ ocrKeyOrVisionDigest: ocrKey, model: "model-a" }),
    );
    const trKeyModelB = await buildTranslationKey(
      makeBaseTranslationKeyInput({ ocrKeyOrVisionDigest: ocrKey, model: "model-b" }),
    );
    await store.putTranslation(
      "profile-a",
      trKeyModelA,
      makeTranslationResponseWithSecret({ model: "model-a" }),
    );

    // Inspect raw serialized storage contents
    const rawDump = await dumpAll();
    expect(rawDump).not.toContain(VALID_WEBP_BASE64);
    expect(rawDump).not.toContain("webpBase64");
    expect(rawDump).not.toContain(SENTINEL_SECRET);
    expect(rawDump).not.toContain("rawResponse");

    // OCR hit survives model/prompt change; translation hit does NOT
    expect(await store.getOcr("profile-a", ocrKey)).not.toBeNull();
    expect(await store.getTranslation("profile-a", trKeyModelA)).not.toBeNull();
    expect(await store.getTranslation("profile-a", trKeyModelB)).toBeNull();
  });

  it("isolates profiles, supports cache-off mode, separates fallback storage by destination, and clears stores independently", async () => {
    const clock = 1_700_000_000_000;
    const { store } = createStore({ now: () => clock });
    await store.init();

    const ocrKeyA = await buildOcrKey(makeBaseOcrKeyInput({ profileId: "profile-a" }));
    const ocrKeyB = await buildOcrKey(makeBaseOcrKeyInput({ profileId: "profile-b" }));
    await store.putOcr("profile-a", ocrKeyA, makeOcrPageWithPatchAndSecret());
    await store.putOcr("profile-b", ocrKeyB, makeOcrPageWithPatchAndSecret());

    // Profile isolation
    expect(await store.getOcr("profile-a", ocrKeyB)).toBeNull();
    expect(await store.getOcr("profile-b", ocrKeyA)).toBeNull();
    expect(await store.getOcr("profile-a", ocrKeyA)).not.toBeNull();
    expect(await store.getOcr("profile-b", ocrKeyB)).not.toBeNull();

    // Separate fallback storage by actual destination
    const primaryKey = await buildTranslationKey(
      makeBaseTranslationKeyInput({ providerId: "local", model: "qwen-7b" }),
    );
    const fallbackKey = await buildTranslationKey(
      makeBaseTranslationKeyInput({ providerId: "cloud", model: "gpt-4.1-mini" }),
    );
    await store.putTranslation(
      "profile-a",
      primaryKey,
      makeTranslationResponseWithSecret({
        providerId: "local",
        model: "qwen-7b",
        lines: [{ id: "b1", text: "Local translation" }],
      }),
    );
    await store.putTranslation(
      "profile-a",
      fallbackKey,
      makeTranslationResponseWithSecret({
        providerId: "cloud",
        model: "gpt-4.1-mini",
        lines: [{ id: "b2", text: "Fallback translation" }],
      }),
    );
    const pHit = await store.getTranslation("profile-a", primaryKey);
    const fHit = await store.getTranslation("profile-a", fallbackKey);
    expect(pHit?.value.providerId).toBe("local");
    expect(fHit?.value.providerId).toBe("cloud");

    // Edit store isolation & independent clearing
    const editKey = await buildEditKey({
      profileId: "profile-a",
      projectId: "proj-1",
      sourceDigest: "sha256-img",
      regionId: "b1",
      revision: 1,
    });
    const editRecord: EditRecord = createEditRecord({
      projectId: "proj-1",
      sourceDigest: "sha256-img",
      regionId: "b1",
      revision: 1,
      correctedTranslation: "Edited line",
    });
    await store.putEdit("profile-a", editKey, editRecord);

    // Clearing translation store does NOT delete OCR or edits or profile-b
    await store.clear("translation", "profile-a");
    expect(await store.getTranslation("profile-a", primaryKey)).toBeNull();
    expect(await store.getOcr("profile-a", ocrKeyA)).not.toBeNull();
    expect(await store.getEdit("profile-a", editKey)).not.toBeNull();
    expect(await store.getOcr("profile-b", ocrKeyB)).not.toBeNull();

    // Cache-off mode ignores writes and returns null on reads
    store.setEnabled(false);
    const offKey = await buildOcrKey(makeBaseOcrKeyInput({ imageDigest: "sha256-off" }));
    expect(await store.putOcr("profile-a", offKey, makeOcrPageWithPatchAndSecret())).toBeNull();
    expect(await store.getOcr("profile-a", ocrKeyA)).toBeNull();

    store.setEnabled(true);
    expect(await store.getOcr("profile-a", offKey)).toBeNull();
    expect(await store.getOcr("profile-a", ocrKeyA)).not.toBeNull();
  });

  it("enforces 30-day default expiry on both lookup and startup sweep using a fake clock", async () => {
    let clock = 1_700_000_000_000;
    const { store } = createStore({ now: () => clock });
    await store.init();

    const ocrKey = await buildOcrKey(makeBaseOcrKeyInput());
    const trKey = await buildTranslationKey(makeBaseTranslationKeyInput());
    await store.putOcr("profile-a", ocrKey, makeOcrPageWithPatchAndSecret());
    await store.putTranslation("profile-a", trKey, makeTranslationResponseWithSecret());

    // Just before 30 days -> still valid
    clock += DEFAULT_CACHE_TTL_MS - 1_000;
    expect(await store.getOcr("profile-a", ocrKey)).not.toBeNull();

    // Past 30 days -> expired on lookup
    clock += 2_000;
    expect(await store.getOcr("profile-a", ocrKey)).toBeNull();

    // Startup sweep removes remaining expired entries (trKey)
    const removed = await store.sweepExpired();
    expect(removed).toBe(1);
    const stats = await store.stats("profile-a");
    expect(stats.ocrCount).toBe(0);
    expect(stats.translationCount).toBe(0);
  });

  it("evicts least-recently-accessed entries first across combined OCR + translation byte budget", async () => {
    let clock = 1_700_000_000_000;
    // Measure exact size of k1 (OCR) + k3 (OCR) so budget holds any 2 entries (k1+k2 or k1+k3) but not all 3
    const probeStore = new MemoryCacheStore({ now: () => clock });
    const k1 = await buildOcrKey(makeBaseOcrKeyInput({ imageDigest: "img-1" }));
    const k2 = await buildTranslationKey(
      makeBaseTranslationKeyInput({ ocrKeyOrVisionDigest: "k2" }),
    );
    const k3 = await buildOcrKey(makeBaseOcrKeyInput({ imageDigest: "img-3" }));

    await probeStore.putOcr("profile-a", k1, makeOcrPageWithPatchAndSecret());
    await probeStore.putOcr("profile-a", k3, makeOcrPageWithPatchAndSecret());
    const { cacheBytes: twoOcrBytes } = await probeStore.stats("profile-a");
    const maxCacheBytes = twoOcrBytes + 20;

    const { store } = createStore({ now: () => clock, maxCacheBytes });
    await store.init();

    // Insert k1 at t=0, k2 at t=10
    await store.putOcr("profile-a", k1, makeOcrPageWithPatchAndSecret());
    clock += 10;
    await store.putTranslation("profile-a", k2, makeTranslationResponseWithSecret());

    // Touch k1 at t=20 so k2 becomes least-recently-accessed!
    clock += 10;
    expect(await store.getOcr("profile-a", k1)).not.toBeNull();

    // Insert k3 at t=30 -> exceeds two-entry budget, must evict k2 (LRU) while keeping k1 and k3!
    clock += 10;
    await store.putOcr("profile-a", k3, makeOcrPageWithPatchAndSecret());

    expect(await store.getTranslation("profile-a", k2)).toBeNull();
    expect(await store.getOcr("profile-a", k1)).not.toBeNull();
    expect(await store.getOcr("profile-a", k3)).not.toBeNull();

    const finalStats = await store.stats("profile-a");
    expect(finalStats.cacheBytes).toBeLessThanOrEqual(maxCacheBytes);
  });
});

describe("IndexedDbCacheStore startup expiry sweep on reopen", () => {
  it("sweeps expired records automatically when a fresh IndexedDbCacheStore initializes", async () => {
    const idb = new IDBFactory();
    const dbName = "manglify-startup-sweep";
    let clock = 1_700_000_000_000;

    const writer = new IndexedDbCacheStore({
      dbName,
      indexedDB: idb,
      now: () => clock,
    });
    await writer.init();
    const ocrKey = await buildOcrKey(makeBaseOcrKeyInput());
    await writer.putOcr("profile-a", ocrKey, makeOcrPageWithPatchAndSecret());
    writer.close();

    clock += DEFAULT_CACHE_TTL_MS + 5_000;

    const reopened = new IndexedDbCacheStore({
      dbName,
      indexedDB: idb,
      now: () => clock,
    });
    await reopened.init();
    const stats = await reopened.stats("profile-a");
    expect(stats.ocrCount).toBe(0);
    expect(stats.cacheBytes).toBe(0);
    expect(await reopened.getOcr("profile-a", ocrKey)).toBeNull();
    reopened.close();
  });

  it("preserves monotonic LRU sequence across IndexedDB reopen when timestamps tie", async () => {
    const idb = new IDBFactory();
    const dbName = "manglify-lru-reopen";
    const fixedNow = 1_700_000_000_000;

    const probeStore = new MemoryCacheStore({ now: () => fixedNow });
    const k1 = await buildOcrKey(makeBaseOcrKeyInput({ imageDigest: "reopen-1" }));
    const k2 = await buildOcrKey(makeBaseOcrKeyInput({ imageDigest: "reopen-2" }));
    const k3 = await buildOcrKey(makeBaseOcrKeyInput({ imageDigest: "reopen-3" }));
    await probeStore.putOcr("profile-a", k1, makeOcrPageWithPatchAndSecret());
    await probeStore.putOcr("profile-a", k2, makeOcrPageWithPatchAndSecret());
    const { cacheBytes: twoBytes } = await probeStore.stats("profile-a");
    const maxCacheBytes = twoBytes + 20;

    const firstSession = new IndexedDbCacheStore({
      dbName,
      indexedDB: idb,
      now: () => fixedNow,
      maxCacheBytes,
    });
    await firstSession.init();
    await firstSession.putOcr("profile-a", k1, makeOcrPageWithPatchAndSecret());
    await firstSession.putOcr("profile-a", k2, makeOcrPageWithPatchAndSecret());
    firstSession.close();

    // Reopen at the exact same clock timestamp, touch k1 so k2 is now LRU, then insert k3
    const secondSession = new IndexedDbCacheStore({
      dbName,
      indexedDB: idb,
      now: () => fixedNow,
      maxCacheBytes,
    });
    await secondSession.init();
    expect(await secondSession.getOcr("profile-a", k1)).not.toBeNull();
    await secondSession.putOcr("profile-a", k3, makeOcrPageWithPatchAndSecret());

    expect(await secondSession.getOcr("profile-a", k2)).toBeNull();
    expect(await secondSession.getOcr("profile-a", k1)).not.toBeNull();
    expect(await secondSession.getOcr("profile-a", k3)).not.toBeNull();
    secondSession.close();
  });
});
