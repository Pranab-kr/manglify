import {
  type CacheEntry,
  type CacheEntryValue,
  type EditRecord,
  EditRecordSchema,
  type OcrPage,
  type OcrRecord,
  OcrRecordSchema,
  type TranslatePageResponse,
  type TranslationRecord,
  TranslationRecordSchema,
} from "../contracts/index.js";
import {
  createCacheEntry,
  createEditRecord,
  createOcrRecord,
  createTranslationRecord,
  DEFAULT_CACHE_TTL_MS,
  DEFAULT_MAX_CACHE_BYTES,
} from "./records.js";

export type StoreKind = "ocr" | "translation" | "edits";

export interface CacheStoreOptions {
  enabled?: boolean | undefined;
  defaultTtlMs?: number | undefined;
  maxCacheBytes?: number | undefined;
  now?: (() => number) | undefined;
}

export interface IndexedDbCacheStoreOptions extends CacheStoreOptions {
  dbName?: string | undefined;
  indexedDB?: IDBFactory | undefined;
}

export interface CacheStoreStats {
  ocrCount: number;
  translationCount: number;
  editCount: number;
  cacheBytes: number;
}

export interface CacheStoreAdapter {
  init(): Promise<void>;
  isEnabled(): boolean;
  setEnabled(enabled: boolean): void;
  putOcr(
    profileId: string,
    key: string,
    input: OcrPage | OcrRecord,
    options?: { ttlMs?: number },
  ): Promise<CacheEntry<OcrRecord> | null>;
  getOcr(profileId: string, key: string): Promise<CacheEntry<OcrRecord> | null>;
  putTranslation(
    profileId: string,
    key: string,
    input: TranslatePageResponse | TranslationRecord,
    options?: { ttlMs?: number },
  ): Promise<CacheEntry<TranslationRecord> | null>;
  getTranslation(profileId: string, key: string): Promise<CacheEntry<TranslationRecord> | null>;
  putEdit(profileId: string, key: string, input: EditRecord): Promise<CacheEntry<EditRecord>>;
  getEdit(profileId: string, key: string): Promise<CacheEntry<EditRecord> | null>;
  delete(store: StoreKind, profileId: string, key: string): Promise<boolean>;
  clear(store: StoreKind, profileId?: string): Promise<void>;
  clearAll(profileId?: string): Promise<void>;
  sweepExpired(): Promise<number>;
  stats(profileId?: string): Promise<CacheStoreStats>;
}

interface StoredEnvelope<T extends CacheEntryValue> {
  storageKey: string;
  profileId: string;
  key: string;
  byteLength: number;
  expiresAt: number;
  seq: number;
  entry: CacheEntry<T>;
}

const textEncoder = new TextEncoder();

function makeStorageKey(profileId: string, key: string): string {
  if (!profileId || !key) {
    throw new Error("Both profileId and cache key must be non-empty strings.");
  }
  return `${profileId}\0${key}`;
}

function measureEntryBytes(entry: CacheEntry<CacheEntryValue>): number {
  return textEncoder.encode(JSON.stringify(entry)).byteLength;
}

function cloneEntry<T extends CacheEntryValue>(entry: CacheEntry<T>): CacheEntry<T> {
  return structuredClone(entry);
}

export class MemoryCacheStore implements CacheStoreAdapter {
  private enabled: boolean;
  private readonly defaultTtlMs: number;
  private readonly maxCacheBytes: number;
  private readonly now: () => number;
  private seqCounter = 0;

  private readonly ocr = new Map<string, StoredEnvelope<OcrRecord>>();
  private readonly translation = new Map<string, StoredEnvelope<TranslationRecord>>();
  private readonly edits = new Map<string, StoredEnvelope<EditRecord>>();

  constructor(options: CacheStoreOptions = {}) {
    this.enabled = options.enabled ?? true;
    this.defaultTtlMs = options.defaultTtlMs ?? DEFAULT_CACHE_TTL_MS;
    this.maxCacheBytes = options.maxCacheBytes ?? DEFAULT_MAX_CACHE_BYTES;
    this.now = options.now ?? Date.now;
  }

  async init(): Promise<void> {
    await this.sweepExpired();
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
  }

  async sweepExpired(): Promise<number> {
    const current = this.now();
    let removed = 0;
    for (const [k, env] of this.ocr.entries()) {
      if (env.expiresAt <= current) {
        this.ocr.delete(k);
        removed += 1;
      }
    }
    for (const [k, env] of this.translation.entries()) {
      if (env.expiresAt <= current) {
        this.translation.delete(k);
        removed += 1;
      }
    }
    return removed;
  }

  private evictIfNeeded(
    storeName: "ocr" | "translation",
    incomingBytes: number,
    replacingStorageKey: string,
  ): boolean {
    if (incomingBytes > this.maxCacheBytes) {
      return false;
    }

    const candidates: Array<{
      store: "ocr" | "translation";
      storageKey: string;
      byteLength: number;
      accessedAt: number;
      createdAt: number;
      seq: number;
    }> = [];

    let totalBytes = 0;
    for (const env of this.ocr.values()) {
      if (storeName === "ocr" && env.storageKey === replacingStorageKey) {
        continue;
      }
      totalBytes += env.byteLength;
      candidates.push({
        store: "ocr",
        storageKey: env.storageKey,
        byteLength: env.byteLength,
        accessedAt: env.entry.accessedAt,
        createdAt: env.entry.createdAt,
        seq: env.seq,
      });
    }
    for (const env of this.translation.values()) {
      if (storeName === "translation" && env.storageKey === replacingStorageKey) {
        continue;
      }
      totalBytes += env.byteLength;
      candidates.push({
        store: "translation",
        storageKey: env.storageKey,
        byteLength: env.byteLength,
        accessedAt: env.entry.accessedAt,
        createdAt: env.entry.createdAt,
        seq: env.seq,
      });
    }

    if (totalBytes + incomingBytes <= this.maxCacheBytes) {
      return true;
    }

    candidates.sort(
      (a, b) => a.accessedAt - b.accessedAt || a.createdAt - b.createdAt || a.seq - b.seq,
    );

    for (const victim of candidates) {
      if (totalBytes + incomingBytes <= this.maxCacheBytes) {
        break;
      }
      if (victim.store === "ocr") {
        this.ocr.delete(victim.storageKey);
      } else {
        this.translation.delete(victim.storageKey);
      }
      totalBytes -= victim.byteLength;
    }

    return totalBytes + incomingBytes <= this.maxCacheBytes;
  }

  async putOcr(
    profileId: string,
    key: string,
    input: OcrPage | OcrRecord,
    options?: { ttlMs?: number },
  ): Promise<CacheEntry<OcrRecord> | null> {
    const sanitized = createOcrRecord(input);
    if (!this.enabled) {
      return null;
    }

    await this.sweepExpired();
    const storageKey = makeStorageKey(profileId, key);
    const entry = createCacheEntry(key, sanitized, OcrRecordSchema, {
      now: this.now(),
      ttlMs: options?.ttlMs ?? this.defaultTtlMs,
    });
    const byteLength = measureEntryBytes(entry);

    if (!this.evictIfNeeded("ocr", byteLength, storageKey)) {
      return null;
    }

    this.seqCounter += 1;
    this.ocr.set(storageKey, {
      storageKey,
      profileId,
      key,
      byteLength,
      expiresAt: entry.expiresAt,
      seq: this.seqCounter,
      entry,
    });
    return cloneEntry(entry);
  }

  async getOcr(profileId: string, key: string): Promise<CacheEntry<OcrRecord> | null> {
    if (!this.enabled) {
      return null;
    }
    const storageKey = makeStorageKey(profileId, key);
    const env = this.ocr.get(storageKey);
    if (!env) {
      return null;
    }
    const current = this.now();
    if (env.expiresAt <= current) {
      this.ocr.delete(storageKey);
      return null;
    }
    this.seqCounter += 1;
    env.seq = this.seqCounter;
    env.entry.accessedAt = current;
    return cloneEntry(env.entry);
  }

  async putTranslation(
    profileId: string,
    key: string,
    input: TranslatePageResponse | TranslationRecord,
    options?: { ttlMs?: number },
  ): Promise<CacheEntry<TranslationRecord> | null> {
    const sanitized = createTranslationRecord(input);
    if (!this.enabled) {
      return null;
    }

    await this.sweepExpired();
    const storageKey = makeStorageKey(profileId, key);
    const entry = createCacheEntry(key, sanitized, TranslationRecordSchema, {
      now: this.now(),
      ttlMs: options?.ttlMs ?? this.defaultTtlMs,
    });
    const byteLength = measureEntryBytes(entry);

    if (!this.evictIfNeeded("translation", byteLength, storageKey)) {
      return null;
    }

    this.seqCounter += 1;
    this.translation.set(storageKey, {
      storageKey,
      profileId,
      key,
      byteLength,
      expiresAt: entry.expiresAt,
      seq: this.seqCounter,
      entry,
    });
    return cloneEntry(entry);
  }

  async getTranslation(
    profileId: string,
    key: string,
  ): Promise<CacheEntry<TranslationRecord> | null> {
    if (!this.enabled) {
      return null;
    }
    const storageKey = makeStorageKey(profileId, key);
    const env = this.translation.get(storageKey);
    if (!env) {
      return null;
    }
    const current = this.now();
    if (env.expiresAt <= current) {
      this.translation.delete(storageKey);
      return null;
    }
    this.seqCounter += 1;
    env.seq = this.seqCounter;
    env.entry.accessedAt = current;
    return cloneEntry(env.entry);
  }

  async putEdit(
    profileId: string,
    key: string,
    input: EditRecord,
  ): Promise<CacheEntry<EditRecord>> {
    const sanitized = createEditRecord(input);
    const storageKey = makeStorageKey(profileId, key);
    const current = this.now();
    const entry = createCacheEntry(key, sanitized, EditRecordSchema, {
      now: current,
      ttlMs: Number.MAX_SAFE_INTEGER - current,
    });
    this.seqCounter += 1;
    this.edits.set(storageKey, {
      storageKey,
      profileId,
      key,
      byteLength: measureEntryBytes(entry),
      expiresAt: entry.expiresAt,
      seq: this.seqCounter,
      entry,
    });
    return cloneEntry(entry);
  }

  async getEdit(profileId: string, key: string): Promise<CacheEntry<EditRecord> | null> {
    const storageKey = makeStorageKey(profileId, key);
    const env = this.edits.get(storageKey);
    if (!env) {
      return null;
    }
    env.entry.accessedAt = this.now();
    return cloneEntry(env.entry);
  }

  async delete(store: StoreKind, profileId: string, key: string): Promise<boolean> {
    const storageKey = makeStorageKey(profileId, key);
    if (store === "ocr") {
      return this.ocr.delete(storageKey);
    }
    if (store === "translation") {
      return this.translation.delete(storageKey);
    }
    return this.edits.delete(storageKey);
  }

  private clearMap(map: Map<string, StoredEnvelope<CacheEntryValue>>, profileId?: string): void {
    if (profileId === undefined) {
      map.clear();
      return;
    }
    for (const [k, env] of map.entries()) {
      if (env.profileId === profileId) {
        map.delete(k);
      }
    }
  }

  async clear(store: StoreKind, profileId?: string): Promise<void> {
    if (store === "ocr") {
      this.clearMap(this.ocr as Map<string, StoredEnvelope<CacheEntryValue>>, profileId);
    } else if (store === "translation") {
      this.clearMap(this.translation as Map<string, StoredEnvelope<CacheEntryValue>>, profileId);
    } else {
      this.clearMap(this.edits as Map<string, StoredEnvelope<CacheEntryValue>>, profileId);
    }
  }

  async clearAll(profileId?: string): Promise<void> {
    await this.clear("ocr", profileId);
    await this.clear("translation", profileId);
    await this.clear("edits", profileId);
  }

  async stats(profileId?: string): Promise<CacheStoreStats> {
    let ocrCount = 0;
    let translationCount = 0;
    let editCount = 0;
    let cacheBytes = 0;

    for (const env of this.ocr.values()) {
      if (profileId === undefined || env.profileId === profileId) {
        ocrCount += 1;
        cacheBytes += env.byteLength;
      }
    }
    for (const env of this.translation.values()) {
      if (profileId === undefined || env.profileId === profileId) {
        translationCount += 1;
        cacheBytes += env.byteLength;
      }
    }
    for (const env of this.edits.values()) {
      if (profileId === undefined || env.profileId === profileId) {
        editCount += 1;
      }
    }
    return { ocrCount, translationCount, editCount, cacheBytes };
  }

  serializeDebugSnapshot(): string {
    return JSON.stringify({
      ocr: [...this.ocr.values()],
      translation: [...this.translation.values()],
      edits: [...this.edits.values()],
    });
  }
}

function idbRequestToPromise<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("IndexedDB request failed."));
  });
}

function idbTxComplete(tx: IDBTransaction): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error("IndexedDB transaction failed."));
    tx.onabort = () => reject(tx.error ?? new Error("IndexedDB transaction aborted."));
  });
}

export class IndexedDbCacheStore implements CacheStoreAdapter {
  private enabled: boolean;
  private readonly defaultTtlMs: number;
  private readonly maxCacheBytes: number;
  private readonly now: () => number;
  private readonly dbName: string;
  private readonly idbFactory: IDBFactory;

  private db: IDBDatabase | null = null;
  private initialized = false;
  private seqCounter = 0;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(options: IndexedDbCacheStoreOptions = {}) {
    this.enabled = options.enabled ?? true;
    this.defaultTtlMs = options.defaultTtlMs ?? DEFAULT_CACHE_TTL_MS;
    this.maxCacheBytes = options.maxCacheBytes ?? DEFAULT_MAX_CACHE_BYTES;
    this.now = options.now ?? Date.now;
    this.dbName = options.dbName ?? "manglify-local-store";
    const factory = options.indexedDB ?? globalThis.indexedDB;
    if (!factory) {
      throw new Error("IndexedDB factory is not available in this environment.");
    }
    this.idbFactory = factory;
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.queue.then(fn, fn);
    this.queue = next.catch(() => undefined);
    return next;
  }

  private async ensureDb(): Promise<IDBDatabase> {
    if (this.db) {
      return this.db;
    }
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = this.idbFactory.open(this.dbName, 1);
      request.onupgradeneeded = () => {
        const database = request.result;
        for (const storeName of ["ocr", "translation", "edits"] as const) {
          if (!database.objectStoreNames.contains(storeName)) {
            const store = database.createObjectStore(storeName, { keyPath: "storageKey" });
            store.createIndex("byProfile", "profileId", { unique: false });
            store.createIndex("byExpiresAt", "expiresAt", { unique: false });
          }
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () =>
        reject(request.error ?? new Error(`Failed to open IndexedDB "${this.dbName}".`));
    });
    this.db = db;
    return db;
  }

  private async ensureInitialized(): Promise<IDBDatabase> {
    const db = await this.ensureDb();
    if (!this.initialized) {
      this.initialized = true;
      await this.sweepExpiredInternal(db);
    }
    return db;
  }

  async init(): Promise<void> {
    await this.enqueue(async () => {
      const db = await this.ensureDb();
      this.initialized = true;
      await this.sweepExpiredInternal(db);
    });
  }

  close(): void {
    if (this.db) {
      this.db.close();
      this.db = null;
      this.initialized = false;
    }
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
  }

  private async sweepExpiredInternal(db: IDBDatabase): Promise<number> {
    const current = this.now();
    const tx = db.transaction(["ocr", "translation"], "readwrite");
    let removed = 0;

    for (const storeName of ["ocr", "translation"] as const) {
      const objectStore = tx.objectStore(storeName);
      const envelopes = (await idbRequestToPromise(objectStore.getAll())) as Array<
        StoredEnvelope<CacheEntryValue>
      >;
      for (const env of envelopes) {
        if (env.expiresAt <= current) {
          objectStore.delete(env.storageKey);
          removed += 1;
        } else if (env.seq > this.seqCounter) {
          this.seqCounter = env.seq;
        }
      }
    }

    await idbTxComplete(tx);
    return removed;
  }

  async sweepExpired(): Promise<number> {
    return await this.enqueue(async () => {
      const db = await this.ensureDb();
      this.initialized = true;
      return await this.sweepExpiredInternal(db);
    });
  }

  private async putCacheInternal<T extends OcrRecord | TranslationRecord>(
    storeName: "ocr" | "translation",
    profileId: string,
    key: string,
    entry: CacheEntry<T>,
  ): Promise<CacheEntry<T> | null> {
    const db = await this.ensureInitialized();
    await this.sweepExpiredInternal(db);

    const storageKey = makeStorageKey(profileId, key);
    const byteLength = measureEntryBytes(entry);
    if (byteLength > this.maxCacheBytes) {
      return null;
    }

    const tx = db.transaction(["ocr", "translation"], "readwrite");
    const ocrStore = tx.objectStore("ocr");
    const trStore = tx.objectStore("translation");

    const [ocrEnvs, trEnvs] = await Promise.all([
      idbRequestToPromise(ocrStore.getAll()) as Promise<Array<StoredEnvelope<OcrRecord>>>,
      idbRequestToPromise(trStore.getAll()) as Promise<Array<StoredEnvelope<TranslationRecord>>>,
    ]);

    const candidates: Array<{
      store: "ocr" | "translation";
      storageKey: string;
      byteLength: number;
      accessedAt: number;
      createdAt: number;
      seq: number;
    }> = [];

    let totalBytes = 0;
    for (const env of ocrEnvs) {
      if (storeName === "ocr" && env.storageKey === storageKey) {
        continue;
      }
      totalBytes += env.byteLength;
      candidates.push({
        store: "ocr",
        storageKey: env.storageKey,
        byteLength: env.byteLength,
        accessedAt: env.entry.accessedAt,
        createdAt: env.entry.createdAt,
        seq: env.seq,
      });
    }
    for (const env of trEnvs) {
      if (storeName === "translation" && env.storageKey === storageKey) {
        continue;
      }
      totalBytes += env.byteLength;
      candidates.push({
        store: "translation",
        storageKey: env.storageKey,
        byteLength: env.byteLength,
        accessedAt: env.entry.accessedAt,
        createdAt: env.entry.createdAt,
        seq: env.seq,
      });
    }

    if (totalBytes + byteLength > this.maxCacheBytes) {
      candidates.sort(
        (a, b) => a.accessedAt - b.accessedAt || a.createdAt - b.createdAt || a.seq - b.seq,
      );
      for (const victim of candidates) {
        if (totalBytes + byteLength <= this.maxCacheBytes) {
          break;
        }
        tx.objectStore(victim.store).delete(victim.storageKey);
        totalBytes -= victim.byteLength;
      }
    }

    if (totalBytes + byteLength > this.maxCacheBytes) {
      await idbTxComplete(tx);
      return null;
    }

    this.seqCounter += 1;
    const envelope: StoredEnvelope<T> = {
      storageKey,
      profileId,
      key,
      byteLength,
      expiresAt: entry.expiresAt,
      seq: this.seqCounter,
      entry,
    };
    tx.objectStore(storeName).put(envelope);
    await idbTxComplete(tx);
    return cloneEntry(entry);
  }

  private async getCacheInternal<T extends OcrRecord | TranslationRecord>(
    storeName: "ocr" | "translation",
    profileId: string,
    key: string,
  ): Promise<CacheEntry<T> | null> {
    if (!this.enabled) {
      return null;
    }
    const db = await this.ensureInitialized();
    const storageKey = makeStorageKey(profileId, key);
    const tx = db.transaction(storeName, "readwrite");
    const objectStore = tx.objectStore(storeName);
    const env = (await idbRequestToPromise(objectStore.get(storageKey))) as
      | StoredEnvelope<T>
      | undefined;

    if (!env) {
      await idbTxComplete(tx);
      return null;
    }

    const current = this.now();
    if (env.expiresAt <= current) {
      objectStore.delete(storageKey);
      await idbTxComplete(tx);
      return null;
    }

    this.seqCounter += 1;
    env.seq = this.seqCounter;
    env.entry.accessedAt = current;
    objectStore.put(env);
    await idbTxComplete(tx);
    return cloneEntry(env.entry);
  }

  async putOcr(
    profileId: string,
    key: string,
    input: OcrPage | OcrRecord,
    options?: { ttlMs?: number },
  ): Promise<CacheEntry<OcrRecord> | null> {
    const sanitized = createOcrRecord(input);
    if (!this.enabled) {
      return null;
    }
    return await this.enqueue(() => {
      const entry = createCacheEntry(key, sanitized, OcrRecordSchema, {
        now: this.now(),
        ttlMs: options?.ttlMs ?? this.defaultTtlMs,
      });
      return this.putCacheInternal("ocr", profileId, key, entry);
    });
  }

  async getOcr(profileId: string, key: string): Promise<CacheEntry<OcrRecord> | null> {
    return await this.enqueue(() => this.getCacheInternal<OcrRecord>("ocr", profileId, key));
  }

  async putTranslation(
    profileId: string,
    key: string,
    input: TranslatePageResponse | TranslationRecord,
    options?: { ttlMs?: number },
  ): Promise<CacheEntry<TranslationRecord> | null> {
    const sanitized = createTranslationRecord(input);
    if (!this.enabled) {
      return null;
    }
    return await this.enqueue(() => {
      const entry = createCacheEntry(key, sanitized, TranslationRecordSchema, {
        now: this.now(),
        ttlMs: options?.ttlMs ?? this.defaultTtlMs,
      });
      return this.putCacheInternal("translation", profileId, key, entry);
    });
  }

  async getTranslation(
    profileId: string,
    key: string,
  ): Promise<CacheEntry<TranslationRecord> | null> {
    return await this.enqueue(() =>
      this.getCacheInternal<TranslationRecord>("translation", profileId, key),
    );
  }

  async putEdit(
    profileId: string,
    key: string,
    input: EditRecord,
  ): Promise<CacheEntry<EditRecord>> {
    const sanitized = createEditRecord(input);
    return await this.enqueue(async () => {
      const db = await this.ensureInitialized();
      const storageKey = makeStorageKey(profileId, key);
      const current = this.now();
      const entry = createCacheEntry(key, sanitized, EditRecordSchema, {
        now: current,
        ttlMs: Number.MAX_SAFE_INTEGER - current,
      });
      this.seqCounter += 1;
      const envelope: StoredEnvelope<EditRecord> = {
        storageKey,
        profileId,
        key,
        byteLength: measureEntryBytes(entry),
        expiresAt: entry.expiresAt,
        seq: this.seqCounter,
        entry,
      };
      const tx = db.transaction("edits", "readwrite");
      tx.objectStore("edits").put(envelope);
      await idbTxComplete(tx);
      return cloneEntry(entry);
    });
  }

  async getEdit(profileId: string, key: string): Promise<CacheEntry<EditRecord> | null> {
    return await this.enqueue(async () => {
      const db = await this.ensureInitialized();
      const storageKey = makeStorageKey(profileId, key);
      const tx = db.transaction("edits", "readwrite");
      const store = tx.objectStore("edits");
      const env = (await idbRequestToPromise(store.get(storageKey))) as
        | StoredEnvelope<EditRecord>
        | undefined;
      if (!env) {
        await idbTxComplete(tx);
        return null;
      }
      env.entry.accessedAt = this.now();
      store.put(env);
      await idbTxComplete(tx);
      return cloneEntry(env.entry);
    });
  }

  async delete(store: StoreKind, profileId: string, key: string): Promise<boolean> {
    return await this.enqueue(async () => {
      const db = await this.ensureInitialized();
      const storageKey = makeStorageKey(profileId, key);
      const tx = db.transaction(store, "readwrite");
      const objectStore = tx.objectStore(store);
      const existing = await idbRequestToPromise(objectStore.get(storageKey));
      if (existing !== undefined) {
        objectStore.delete(storageKey);
      }
      await idbTxComplete(tx);
      return existing !== undefined;
    });
  }

  async clear(store: StoreKind, profileId?: string): Promise<void> {
    await this.enqueue(async () => {
      const db = await this.ensureInitialized();
      const tx = db.transaction(store, "readwrite");
      const objectStore = tx.objectStore(store);
      if (profileId === undefined) {
        objectStore.clear();
      } else {
        const index = objectStore.index("byProfile");
        const keys = await idbRequestToPromise(index.getAllKeys(profileId));
        for (const primaryKey of keys) {
          objectStore.delete(primaryKey);
        }
      }
      await idbTxComplete(tx);
    });
  }

  async clearAll(profileId?: string): Promise<void> {
    await this.clear("ocr", profileId);
    await this.clear("translation", profileId);
    await this.clear("edits", profileId);
  }

  async stats(profileId?: string): Promise<CacheStoreStats> {
    return await this.enqueue(async () => {
      const db = await this.ensureInitialized();
      const tx = db.transaction(["ocr", "translation", "edits"], "readonly");
      const [ocrEnvs, trEnvs, editEnvs] = await Promise.all([
        idbRequestToPromise(tx.objectStore("ocr").getAll()) as Promise<
          Array<StoredEnvelope<OcrRecord>>
        >,
        idbRequestToPromise(tx.objectStore("translation").getAll()) as Promise<
          Array<StoredEnvelope<TranslationRecord>>
        >,
        idbRequestToPromise(tx.objectStore("edits").getAll()) as Promise<
          Array<StoredEnvelope<EditRecord>>
        >,
      ]);
      await idbTxComplete(tx);

      let ocrCount = 0;
      let translationCount = 0;
      let editCount = 0;
      let cacheBytes = 0;

      for (const env of ocrEnvs) {
        if (profileId === undefined || env.profileId === profileId) {
          ocrCount += 1;
          cacheBytes += env.byteLength;
        }
      }
      for (const env of trEnvs) {
        if (profileId === undefined || env.profileId === profileId) {
          translationCount += 1;
          cacheBytes += env.byteLength;
        }
      }
      for (const env of editEnvs) {
        if (profileId === undefined || env.profileId === profileId) {
          editCount += 1;
        }
      }
      return { ocrCount, translationCount, editCount, cacheBytes };
    });
  }
}
