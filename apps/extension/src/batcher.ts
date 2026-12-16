import {
  type ProviderClientContext,
  type ProviderConfig,
  ProviderPolicyError,
  type RouterTranslationResult,
  type TranslationSettings,
  translateWithRouter,
} from "@manglify/shared/ai";
import type { Line, TranslatePageRequest, TranslatePageResponse } from "@manglify/shared/contracts";

export interface CrossPanelBatchDispatchOptions {
  sessionKey: string;
  coalesceMs: number;
  maxPanelsPerBatch?: number | undefined;
  maxLinesPerBatch?: number | undefined;
}

interface PendingBatchEntry {
  index: number;
  request: TranslatePageRequest;
  translation: TranslationSettings;
  providers: ReadonlyMap<string, ProviderConfig> | Readonly<Record<string, ProviderConfig>>;
  context: ProviderClientContext;
  signal?: AbortSignal | undefined;
  resolve: (result: RouterTranslationResult) => void;
  reject: (err: unknown) => void;
  onAbort?: (() => void) | undefined;
}

interface PendingBatchBucket {
  batchKey: string;
  sessionKey: string;
  maxPanels: number;
  maxLines: number;
  maxChars: number;
  entries: PendingBatchEntry[];
  totalLines: number;
  totalChars: number;
  timer: ReturnType<typeof setTimeout> | null;
}

const DEFAULT_MAX_PANELS = 6;
const DEFAULT_MAX_LINES = 32;
const DEFAULT_MAX_CHARS = 3600;

function lookupProvider(
  providers: ReadonlyMap<string, ProviderConfig> | Readonly<Record<string, ProviderConfig>>,
  id: string,
): ProviderConfig | undefined {
  if (providers instanceof Map) {
    return providers.get(id);
  }
  return (providers as Readonly<Record<string, ProviderConfig>>)[id];
}

function estimateLinesChars(lines: readonly Line[]): number {
  let chars = 0;
  for (const line of lines) {
    chars += line.text.length + 12;
  }
  return chars;
}

function buildCompatibilityKey(
  sessionKey: string,
  request: TranslatePageRequest,
  translation: TranslationSettings,
  primaryProvider: ProviderConfig,
): string {
  const glossaryTerms = [...request.glossary.terms]
    .sort((a, b) => a.source.localeCompare(b.source))
    .map((t) => `${t.source}=>${t.target}`)
    .join("|");
  return JSON.stringify([
    sessionKey,
    translation.primaryProviderId,
    translation.fallbackProviderId ?? "",
    translation.network,
    translation.quality,
    translation.promptVersion ?? "",
    translation.prompt,
    primaryProvider.revision,
    primaryProvider.baseUrl,
    primaryProvider.model,
    primaryProvider.mode,
    primaryProvider.jsonMode,
    request.sourceLang,
    request.targetLang,
    request.readingDirection,
    request.glossary.seriesId,
    glossaryTerms,
  ]);
}

function namespaceLineId(entryIndex: number, originalId: string): string {
  return `p${entryIndex}__${originalId}`;
}

function splitRouterResultForEntry(
  merged: RouterTranslationResult,
  entry: PendingBatchEntry,
): RouterTranslationResult {
  const prefix = `p${entry.index}__`;
  const entryIds = new Set(entry.request.lines.map((l) => l.id));

  const provenanceById: RouterTranslationResult["provenanceById"] = {};
  for (const line of entry.request.lines) {
    const nsId = namespaceLineId(entry.index, line.id);
    const prov = merged.provenanceById[nsId];
    if (prov) {
      provenanceById[line.id] = { ...prov, id: line.id };
    } else {
      provenanceById[line.id] = {
        id: line.id,
        providerId: entry.translation.primaryProviderId,
        model: lookupProvider(entry.providers, entry.translation.primaryProviderId)?.model ?? "",
        status: "failed",
        failureCode: "missing",
      };
    }
  }

  const responses: TranslatePageResponse[] = [];
  for (const resp of merged.responses) {
    const lines = resp.lines
      .filter((l) => l.id.startsWith(prefix))
      .map((l) => ({ id: l.id.slice(prefix.length), text: l.text }))
      .filter((l) => entryIds.has(l.id));
    const failures = resp.failures
      .filter((f) => f.id.startsWith(prefix))
      .map((f) => ({ id: f.id.slice(prefix.length), code: f.code }))
      .filter((f) => entryIds.has(f.id));
    if (lines.length > 0 || failures.length > 0) {
      responses.push({
        providerId: resp.providerId,
        model: resp.model,
        lines,
        failures,
      });
    }
  }

  return {
    responses,
    provenanceById,
    diagnosticsByProvider: merged.diagnosticsByProvider,
    switchedToFallback: merged.switchedToFallback,
    ...(merged.fallbackBlockedReason !== undefined
      ? { fallbackBlockedReason: merged.fallbackBlockedReason }
      : {}),
  };
}

export class CrossPanelTranslationBatcher {
  private readonly buckets = new Map<string, PendingBatchBucket>();
  private readonly inFlightControllersBySession = new Map<string, Set<AbortController>>();

  dispatch(
    request: TranslatePageRequest,
    translation: TranslationSettings,
    providers: ReadonlyMap<string, ProviderConfig> | Readonly<Record<string, ProviderConfig>>,
    context: ProviderClientContext,
    options: CrossPanelBatchDispatchOptions,
    signal?: AbortSignal,
  ): Promise<RouterTranslationResult> {
    if (signal?.aborted) {
      return Promise.reject(new ProviderPolicyError("aborted", "Translation request aborted."));
    }

    const primaryProvider = lookupProvider(providers, translation.primaryProviderId);
    if (!primaryProvider || primaryProvider.mode === "vision" || request.lines.length === 0) {
      return translateWithRouter(request, translation, providers, context, signal);
    }

    if (options.coalesceMs <= 0) {
      return translateWithRouter(request, translation, providers, context, signal);
    }

    const batchKey = buildCompatibilityKey(
      options.sessionKey,
      request,
      translation,
      primaryProvider,
    );
    const maxPanels = options.maxPanelsPerBatch ?? DEFAULT_MAX_PANELS;
    const maxLines = options.maxLinesPerBatch ?? DEFAULT_MAX_LINES;
    const maxChars = Math.max(
      400,
      Math.min(DEFAULT_MAX_CHARS, Math.floor((primaryProvider.maxInputTokens ?? 2000) * 1.5)),
    );
    const entryLines = request.lines.length;
    const entryChars = estimateLinesChars(request.lines);

    const existing = this.buckets.get(batchKey);
    if (
      existing &&
      existing.entries.length > 0 &&
      (existing.entries.length >= existing.maxPanels ||
        existing.totalLines + entryLines > existing.maxLines ||
        existing.totalChars + entryChars > existing.maxChars)
    ) {
      this.flushBucket(batchKey);
    }

    return new Promise<RouterTranslationResult>((resolve, reject) => {
      let bucket = this.buckets.get(batchKey);
      if (!bucket) {
        bucket = {
          batchKey,
          sessionKey: options.sessionKey,
          maxPanels,
          maxLines,
          maxChars,
          entries: [],
          totalLines: 0,
          totalChars: 0,
          timer: null,
        };
        this.buckets.set(batchKey, bucket);
      }

      const entry: PendingBatchEntry = {
        index: bucket.entries.length,
        request,
        translation,
        providers,
        context,
        signal,
        resolve,
        reject,
      };

      if (signal) {
        const onAbort = (): void => {
          const liveBucket = this.buckets.get(batchKey);
          if (!liveBucket) return;
          const pos = liveBucket.entries.indexOf(entry);
          if (pos === -1) return;
          liveBucket.entries.splice(pos, 1);
          liveBucket.totalLines -= entryLines;
          liveBucket.totalChars -= entryChars;
          if (liveBucket.entries.length === 0) {
            if (liveBucket.timer !== null) {
              clearTimeout(liveBucket.timer);
            }
            this.buckets.delete(batchKey);
          }
          reject(new ProviderPolicyError("aborted", "Translation request aborted."));
        };
        entry.onAbort = onAbort;
        signal.addEventListener("abort", onAbort, { once: true });
      }

      bucket.entries.push(entry);
      bucket.totalLines += entryLines;
      bucket.totalChars += entryChars;

      const reachedBudget =
        bucket.entries.length >= bucket.maxPanels ||
        bucket.totalLines >= bucket.maxLines ||
        bucket.totalChars >= bucket.maxChars;

      if (reachedBudget) {
        this.flushBucket(batchKey);
      } else if (bucket.timer === null) {
        bucket.timer = setTimeout(() => {
          this.flushBucket(batchKey);
        }, options.coalesceMs);
      }
    });
  }

  private flushBucket(batchKey: string): void {
    const bucket = this.buckets.get(batchKey);
    if (!bucket) return;
    if (bucket.timer !== null) {
      clearTimeout(bucket.timer);
      bucket.timer = null;
    }
    this.buckets.delete(batchKey);

    const entries = bucket.entries.filter((e) => !e.signal?.aborted);
    for (const entry of bucket.entries) {
      if (entry.signal && entry.onAbort) {
        entry.signal.removeEventListener("abort", entry.onAbort);
      }
      if (entry.signal?.aborted) {
        entry.reject(new ProviderPolicyError("aborted", "Translation request aborted."));
      }
    }
    if (entries.length === 0) {
      return;
    }

    // Re-index entries cleanly for compact deterministic wire IDs (p0__, p1__, ...)
    entries.forEach((e, idx) => {
      e.index = idx;
    });

    const first = entries[0];
    if (!first) return;

    const batchController = new AbortController();
    let sessionControllers = this.inFlightControllersBySession.get(bucket.sessionKey);
    if (!sessionControllers) {
      sessionControllers = new Set();
      this.inFlightControllersBySession.set(bucket.sessionKey, sessionControllers);
    }
    sessionControllers.add(batchController);

    // Abort the shared batch ONLY if every entry in it has aborted
    const checkAllAborted = (): void => {
      if (entries.every((e) => e.signal?.aborted)) {
        batchController.abort();
      }
    };
    const abortCleanups: Array<() => void> = [];
    for (const entry of entries) {
      if (entry.signal) {
        const listener = (): void => {
          checkAllAborted();
        };
        entry.signal.addEventListener("abort", listener, { once: true });
        abortCleanups.push(() => entry.signal?.removeEventListener("abort", listener));
      }
    }

    const executePromise =
      entries.length === 1
        ? translateWithRouter(
            first.request,
            first.translation,
            first.providers,
            { ...first.context, signal: batchController.signal },
            batchController.signal,
          ).then((singleRes) => {
            if (first.signal?.aborted) {
              first.reject(new ProviderPolicyError("aborted", "Translation request aborted."));
            } else {
              first.resolve(singleRes);
            }
          })
        : (() => {
            const combinedLines: Line[] = [];
            const contextByPage = new Map<number, TranslatePageRequest["context"][number]>();
            for (const entry of entries) {
              for (const ctxEntry of entry.request.context) {
                contextByPage.set(ctxEntry.pageIndex, ctxEntry);
              }
              for (const line of entry.request.lines) {
                combinedLines.push({
                  id: namespaceLineId(entry.index, line.id),
                  text: line.text,
                });
              }
            }
            const mergedContext = [...contextByPage.values()]
              .sort((a, b) => a.pageIndex - b.pageIndex)
              .slice(-3);
            const combinedRequest: TranslatePageRequest = {
              pageId: `batch-${entries.map((e) => e.request.pageId).join("+")}`,
              sourceLang: first.request.sourceLang,
              targetLang: first.request.targetLang,
              readingDirection: first.request.readingDirection,
              lines: combinedLines,
              glossary: first.request.glossary,
              context: mergedContext,
            };
            return translateWithRouter(
              combinedRequest,
              first.translation,
              first.providers,
              { ...first.context, signal: batchController.signal },
              batchController.signal,
            ).then((mergedRes) => {
              for (const entry of entries) {
                if (entry.signal?.aborted) {
                  entry.reject(new ProviderPolicyError("aborted", "Translation request aborted."));
                } else {
                  entry.resolve(splitRouterResultForEntry(mergedRes, entry));
                }
              }
            });
          })();

    void executePromise
      .catch((err) => {
        for (const entry of entries) {
          entry.reject(err);
        }
      })
      .finally(() => {
        for (const cleanup of abortCleanups) cleanup();
        const set = this.inFlightControllersBySession.get(bucket.sessionKey);
        set?.delete(batchController);
        if (set && set.size === 0) {
          this.inFlightControllersBySession.delete(bucket.sessionKey);
        }
      });
  }

  cancelSession(sessionKey: string): void {
    for (const [key, bucket] of [...this.buckets.entries()]) {
      if (bucket.sessionKey !== sessionKey) continue;
      if (bucket.timer !== null) {
        clearTimeout(bucket.timer);
      }
      this.buckets.delete(key);
      for (const entry of bucket.entries) {
        if (entry.signal && entry.onAbort) {
          entry.signal.removeEventListener("abort", entry.onAbort);
        }
        entry.reject(new ProviderPolicyError("aborted", "Session cancelled."));
      }
    }

    const controllers = this.inFlightControllersBySession.get(sessionKey);
    if (controllers) {
      for (const ctrl of controllers) {
        ctrl.abort();
      }
      this.inFlightControllersBySession.delete(sessionKey);
    }
  }
}
