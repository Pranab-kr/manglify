import {
  buildEditKey,
  type CacheStoreAdapter,
  type CacheStoreStats,
  createEditRecord,
  IndexedDbCacheStore,
} from "@manglify/shared/cache";
import type {
  Box,
  BubbleKind,
  EditRecord,
  EditTypography,
  ReadingDirection,
  SeriesGlossary,
} from "@manglify/shared/contracts";
import type { ChapterMetricsRecord, RegionEditState } from "@manglify/shared/pipeline";
import type { WebSettingsState } from "./settings";

export const WEB_CACHE_DB_NAME = "manglify-web-store";
export const WEB_WORKSPACE_DB_NAME = "manglify-web-workspace";
export const WEB_PROFILE_ID = "web-default";
export const WEB_PROJECT_ID = "web-local";

export interface WebAddedRegion {
  id: string;
  workerRegionId: string;
  kind: BubbleKind;
  vertical: boolean;
  textBox: Box;
  innerBox?: Box | undefined;
  fillHex?: string | undefined;
  sourceText: string;
  translatedText?: string | undefined;
  typography?: EditTypography | undefined;
  orderIndex: number;
}

export interface WebCachedKeyHint {
  ocrKey: string;
  translationKey?: string | undefined;
}

export interface WebSourceEditsManifest {
  sourceDigest: string;
  updatedAt: number;
  edits: RegionEditState[];
  addedRegions: WebAddedRegion[];
  removedRegionIds: string[];
  explicitOrder?: string[] | undefined;
  directionOverride?: ReadingDirection | undefined;
  lastKeys?: WebCachedKeyHint | undefined;
}

export interface WebHistoryEntry {
  id: string;
  title: string;
  sourceKind: "images" | "folder" | "archive";
  pageCount: number;
  openedAt: number;
}

export interface WebPersistedCredentials {
  version: 1;
  providerKeys: Record<string, { origin: string; apiKey: string }>;
  workerTokens: Record<string, string>;
}

export interface WebGlossaryTerm {
  id: string;
  source: string;
  target: string;
  aliases: string[];
  notes?: string | undefined;
  register?: string | undefined;
}

export interface ProposedGlossaryTerm {
  id: string;
  source: string;
  target: string;
  notes?: string | undefined;
  sourcePageId?: string | undefined;
  status: "pending" | "approved" | "rejected";
}

export interface WebGlossary {
  seriesId: string;
  title: string;
  tone?: string | undefined;
  terms: WebGlossaryTerm[];
  proposedTerms: ProposedGlossaryTerm[];
  updatedAt: number;
}

type WorkspaceStoreName = "settings" | "glossaries" | "source_edits" | "history" | "credentials";

function idbReq<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("IndexedDB request failed."));
  });
}

function idbDone(tx: IDBTransaction): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error("IndexedDB transaction failed."));
    tx.onabort = () => reject(tx.error ?? new Error("IndexedDB transaction aborted."));
  });
}

export class WebWorkspaceDatabase {
  private readonly idbFactory: IDBFactory | null;
  private db: IDBDatabase | null = null;
  private readonly memoryFallback = new Map<string, Map<string, unknown>>();
  readonly cacheStore: CacheStoreAdapter | null;

  constructor(
    options: {
      indexedDB?: IDBFactory | undefined;
      cacheEnabled?: boolean;
      cacheStore?: CacheStoreAdapter | null | undefined;
    } = {},
  ) {
    const factory =
      options.indexedDB ?? (typeof globalThis !== "undefined" ? globalThis.indexedDB : undefined);
    this.idbFactory = factory ?? null;
    if (options.cacheStore !== undefined) {
      this.cacheStore = options.cacheStore;
      this.cacheStore?.setEnabled(options.cacheEnabled ?? true);
    } else {
      this.cacheStore = factory
        ? new IndexedDbCacheStore({
            dbName: WEB_CACHE_DB_NAME,
            indexedDB: factory,
            enabled: options.cacheEnabled ?? true,
          })
        : null;
    }
  }

  private async getDb(): Promise<IDBDatabase | null> {
    if (!this.idbFactory) {
      return null;
    }
    if (this.db) {
      return this.db;
    }
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = this.idbFactory?.open(WEB_WORKSPACE_DB_NAME, 1);
      if (!req) {
        reject(new Error("IndexedDB unavailable."));
        return;
      }
      req.onupgradeneeded = () => {
        const database = req.result;
        const stores: Array<{ name: WorkspaceStoreName; keyPath: string }> = [
          { name: "settings", keyPath: "key" },
          { name: "glossaries", keyPath: "seriesId" },
          { name: "source_edits", keyPath: "sourceDigest" },
          { name: "history", keyPath: "id" },
          { name: "credentials", keyPath: "key" },
        ];
        for (const spec of stores) {
          if (!database.objectStoreNames.contains(spec.name)) {
            database.createObjectStore(spec.name, { keyPath: spec.keyPath });
          }
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error ?? new Error("Failed to open web workspace DB."));
    });
    this.db = db;
    return db;
  }

  async init(): Promise<void> {
    await this.cacheStore?.init();
    await this.getDb();
  }

  private getMemStore(store: WorkspaceStoreName): Map<string, unknown> {
    let m = this.memoryFallback.get(store);
    if (!m) {
      m = new Map();
      this.memoryFallback.set(store, m);
    }
    return m;
  }

  private async putRecord(store: WorkspaceStoreName, key: string, value: unknown): Promise<void> {
    const db = await this.getDb();
    if (!db) {
      this.getMemStore(store).set(key, structuredClone(value));
      return;
    }
    const tx = db.transaction(store, "readwrite");
    tx.objectStore(store).put(value);
    await idbDone(tx);
  }

  private async getRecord<T>(store: WorkspaceStoreName, key: string): Promise<T | null> {
    const db = await this.getDb();
    if (!db) {
      const val = this.getMemStore(store).get(key);
      return val !== undefined ? (structuredClone(val) as T) : null;
    }
    const tx = db.transaction(store, "readonly");
    const res = (await idbReq(tx.objectStore(store).get(key))) as T | undefined;
    await idbDone(tx);
    return res ?? null;
  }

  private async getAllRecords<T>(store: WorkspaceStoreName): Promise<T[]> {
    const db = await this.getDb();
    if (!db) {
      return [...this.getMemStore(store).values()].map((v) => structuredClone(v) as T);
    }
    const tx = db.transaction(store, "readonly");
    const list = (await idbReq(tx.objectStore(store).getAll())) as T[];
    await idbDone(tx);
    return list;
  }

  private async clearStore(store: WorkspaceStoreName): Promise<void> {
    this.getMemStore(store).clear();
    const db = await this.getDb();
    if (!db) {
      return;
    }
    const tx = db.transaction(store, "readwrite");
    tx.objectStore(store).clear();
    await idbDone(tx);
  }

  async saveSettingsState(state: WebSettingsState): Promise<void> {
    await this.putRecord("settings", "active", { key: "active", value: structuredClone(state) });
    this.cacheStore?.setEnabled(state.cacheEnabled);
  }

  async loadSettingsState(): Promise<WebSettingsState | null> {
    const rec = await this.getRecord<{ key: string; value: WebSettingsState }>(
      "settings",
      "active",
    );
    return rec ? rec.value : null;
  }

  async saveRememberedCredentials(payload: WebPersistedCredentials): Promise<void> {
    await this.putRecord("credentials", "active", {
      key: "active",
      value: structuredClone(payload),
    });
  }

  async loadRememberedCredentials(): Promise<WebPersistedCredentials | null> {
    const rec = await this.getRecord<{ key: string; value: WebPersistedCredentials }>(
      "credentials",
      "active",
    );
    return rec ? rec.value : null;
  }

  async clearCredentialsStore(): Promise<void> {
    await this.clearStore("credentials");
  }

  async saveGlossary(glossary: WebGlossary): Promise<void> {
    await this.putRecord("glossaries", glossary.seriesId, structuredClone(glossary));
  }

  async listGlossaries(): Promise<WebGlossary[]> {
    const list = await this.getAllRecords<WebGlossary>("glossaries");
    return list.sort((a, b) => a.seriesId.localeCompare(b.seriesId));
  }

  async deleteGlossary(seriesId: string): Promise<void> {
    this.getMemStore("glossaries").delete(seriesId);
    const db = await this.getDb();
    if (!db) return;
    const tx = db.transaction("glossaries", "readwrite");
    tx.objectStore("glossaries").delete(seriesId);
    await idbDone(tx);
  }

  async saveSourceEditsManifest(manifest: WebSourceEditsManifest): Promise<void> {
    await this.putRecord("source_edits", manifest.sourceDigest, structuredClone(manifest));

    if (this.cacheStore) {
      for (const edit of manifest.edits) {
        const record: EditRecord = createEditRecord({
          projectId: WEB_PROJECT_ID,
          sourceDigest: manifest.sourceDigest,
          regionId: edit.regionId,
          revision: edit.revision,
          ...(edit.correctedSourceText !== undefined
            ? { correctedSourceText: edit.correctedSourceText }
            : {}),
          ...(edit.correctedTranslation !== undefined
            ? { correctedTranslation: edit.correctedTranslation }
            : {}),
          ...(edit.textBox !== undefined ? { textBox: edit.textBox } : {}),
          ...(edit.innerBox !== undefined ? { innerBox: edit.innerBox } : {}),
          ...(edit.typography !== undefined ? { typography: edit.typography } : {}),
        });
        const key = await buildEditKey({
          profileId: WEB_PROFILE_ID,
          projectId: WEB_PROJECT_ID,
          sourceDigest: manifest.sourceDigest,
          regionId: edit.regionId,
          revision: edit.revision,
        });
        await this.cacheStore.putEdit(WEB_PROFILE_ID, key, record);
      }
    }
  }

  async loadSourceEditsManifest(sourceDigest: string): Promise<WebSourceEditsManifest | null> {
    return await this.getRecord<WebSourceEditsManifest>("source_edits", sourceDigest);
  }

  async appendHistoryEntry(entry: WebHistoryEntry): Promise<void> {
    await this.putRecord("history", entry.id, structuredClone(entry));
  }

  async listHistory(): Promise<WebHistoryEntry[]> {
    const list = await this.getAllRecords<WebHistoryEntry>("history");
    return list.sort((a, b) => b.openedAt - a.openedAt);
  }

  async getCacheStats(): Promise<CacheStoreStats> {
    if (!this.cacheStore) {
      return { ocrCount: 0, translationCount: 0, editCount: 0, cacheBytes: 0 };
    }
    return await this.cacheStore.stats(WEB_PROFILE_ID);
  }

  async clearCacheOnly(): Promise<void> {
    if (this.cacheStore) {
      await this.cacheStore.clear("ocr", WEB_PROFILE_ID);
      await this.cacheStore.clear("translation", WEB_PROFILE_ID);
    }
  }

  async clearHistoryOnly(): Promise<void> {
    await this.clearStore("history");
  }

  async clearEditsOnly(): Promise<void> {
    await this.clearStore("source_edits");
    if (this.cacheStore) {
      await this.cacheStore.clear("edits", WEB_PROFILE_ID);
    }
  }

  async clearGlossariesOnly(): Promise<void> {
    await this.clearStore("glossaries");
  }

  async saveChapterMetrics(metrics: Readonly<Record<string, ChapterMetricsRecord>>): Promise<void> {
    await this.putRecord("settings", "chapterMetrics", {
      key: "chapterMetrics",
      value: structuredClone(metrics),
    });
  }

  async loadChapterMetrics(): Promise<Record<string, ChapterMetricsRecord>> {
    const rec = await this.getRecord<{
      key: string;
      value: Record<string, ChapterMetricsRecord>;
    }>("settings", "chapterMetrics");
    return rec?.value ? structuredClone(rec.value) : {};
  }

  async clearMetricsOnly(): Promise<void> {
    this.getMemStore("settings").delete("chapterMetrics");
    const db = await this.getDb();
    if (!db) {
      return;
    }
    const tx = db.transaction("settings", "readwrite");
    tx.objectStore("settings").delete("chapterMetrics");
    await idbDone(tx);
  }

  async clearAllLocalData(): Promise<void> {
    await this.clearCacheOnly();
    await this.clearHistoryOnly();
    await this.clearEditsOnly();
    await this.clearGlossariesOnly();
    await this.clearMetricsOnly();
    await this.clearCredentialsStore();
    await this.clearStore("settings");
  }
}

export function serializeGlossariesForTransfer(
  glossaries: readonly WebGlossary[],
): SeriesGlossary[] {
  return glossaries.map((g) => ({
    seriesId: g.seriesId,
    ...(g.tone !== undefined && g.tone.trim().length > 0 ? { tone: g.tone.trim() } : {}),
    terms: g.terms.flatMap((t) => {
      const notes = [
        t.register?.trim() ? `register: ${t.register.trim()}` : "",
        t.notes?.trim() ?? "",
      ]
        .filter((s) => s.length > 0)
        .join("; ");
      const primary = {
        source: t.source.trim(),
        target: t.target.trim(),
        ...(notes ? { notes } : {}),
      };
      const aliasEntries = t.aliases
        .map((a) => a.trim())
        .filter((a) => a.length > 0 && a !== primary.source)
        .map((alias) => ({
          source: alias,
          target: primary.target,
          notes: notes ? `alias of ${primary.source}; ${notes}` : `alias of ${primary.source}`,
        }));
      return primary.source && primary.target ? [primary, ...aliasEntries] : [];
    }),
  }));
}
