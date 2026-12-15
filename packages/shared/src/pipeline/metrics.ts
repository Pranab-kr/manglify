export interface StageTimingSummary {
  decodeMs: number;
  ocrMs: number;
  translateMs: number;
  renderMs: number;
  totalMs: number;
}

export interface ChapterMetricsRecord {
  chapterId: string;
  updatedAt: string;
  pagesProcessed: number;
  timingsMs: StageTimingSummary;
  tokens: {
    input: number;
    output: number;
    total: number;
  };
  retries: number;
  providerAcceptedCalls: number;
  cancelledOrSkippedJobs: number;
  cache: {
    ocrHits: number;
    ocrMisses: number;
    translationHits: number;
    translationMisses: number;
  };
}

export interface PageMetricsSample {
  chapterId: string;
  decodeMs: number;
  ocrMs: number;
  translateMs: number;
  renderMs: number;
  inputTokens: number;
  outputTokens: number;
  retries: number;
  providerAcceptedCalls: number;
  cancelledOrSkippedJobs: number;
  ocrCacheHit: boolean;
  translationCacheHit: boolean;
  nowIso?: string | undefined;
}

export interface LocalReadingHistoryEntry {
  seriesId: string;
  chapterLabel: string;
  pageIndex: number;
  updatedAt: string;
}

export interface LocalReadingHistoryState {
  enabled: boolean;
  entries: LocalReadingHistoryEntry[];
}

const URL_WITH_SCHEME_REGEX = /[a-z][a-z0-9+.-]*:\/\/\S+/gi;
const QUERY_SECRET_REGEX = /\?[^\s#]+/g;
const SECRET_TOKEN_REGEX = /\b(?:sk-[A-Za-z0-9_-]{6,}|Bearer\s+\S+)\b/gi;

/**
 * Strips any accidental URLs, query parameters, auth tokens, or file paths from identifiers
 * before persisting telemetry or optional local reading history.
 */
export function sanitizeOpaqueLabel(raw: string, fallback = "chapter"): string {
  const cleaned = raw
    .replace(URL_WITH_SCHEME_REGEX, "")
    .replace(QUERY_SECRET_REGEX, "")
    .replace(SECRET_TOKEN_REGEX, "")
    .trim();
  if (cleaned.length > 0) {
    return cleaned.slice(0, 64);
  }
  const hashLike = Array.from(raw).reduce((acc, ch) => (acc * 31 + ch.charCodeAt(0)) >>> 0, 7);
  return `${fallback}-${hashLike.toString(36)}`;
}

function nonNeg(value: number): number {
  return Number.isFinite(value) && value > 0 ? value : 0;
}

export function recordPageSampleToChapterMetrics(
  existing: Readonly<Record<string, ChapterMetricsRecord>>,
  sample: PageMetricsSample,
): Record<string, ChapterMetricsRecord> {
  const chapterId = sanitizeOpaqueLabel(sample.chapterId, "chapter");
  const prev = existing[chapterId];
  const decodeMs = nonNeg(sample.decodeMs);
  const ocrMs = nonNeg(sample.ocrMs);
  const translateMs = nonNeg(sample.translateMs);
  const renderMs = nonNeg(sample.renderMs);
  const stepTotalMs = decodeMs + ocrMs + translateMs + renderMs;
  const inputTokens = nonNeg(sample.inputTokens);
  const outputTokens = nonNeg(sample.outputTokens);

  const nextRecord: ChapterMetricsRecord = {
    chapterId,
    updatedAt: sample.nowIso ?? new Date().toISOString(),
    pagesProcessed: (prev?.pagesProcessed ?? 0) + 1,
    timingsMs: {
      decodeMs: (prev?.timingsMs.decodeMs ?? 0) + decodeMs,
      ocrMs: (prev?.timingsMs.ocrMs ?? 0) + ocrMs,
      translateMs: (prev?.timingsMs.translateMs ?? 0) + translateMs,
      renderMs: (prev?.timingsMs.renderMs ?? 0) + renderMs,
      totalMs: (prev?.timingsMs.totalMs ?? 0) + stepTotalMs,
    },
    tokens: {
      input: (prev?.tokens.input ?? 0) + inputTokens,
      output: (prev?.tokens.output ?? 0) + outputTokens,
      total: (prev?.tokens.total ?? 0) + inputTokens + outputTokens,
    },
    retries: (prev?.retries ?? 0) + nonNeg(sample.retries),
    providerAcceptedCalls:
      (prev?.providerAcceptedCalls ?? 0) + nonNeg(sample.providerAcceptedCalls),
    cancelledOrSkippedJobs:
      (prev?.cancelledOrSkippedJobs ?? 0) + nonNeg(sample.cancelledOrSkippedJobs),
    cache: {
      ocrHits: (prev?.cache.ocrHits ?? 0) + (sample.ocrCacheHit ? 1 : 0),
      ocrMisses: (prev?.cache.ocrMisses ?? 0) + (sample.ocrCacheHit ? 0 : 1),
      translationHits: (prev?.cache.translationHits ?? 0) + (sample.translationCacheHit ? 1 : 0),
      translationMisses:
        (prev?.cache.translationMisses ?? 0) + (sample.translationCacheHit ? 0 : 1),
    },
  };

  return {
    ...existing,
    [chapterId]: nextRecord,
  };
}

export function resetChapterMetrics(
  existing: Readonly<Record<string, ChapterMetricsRecord>>,
  chapterId?: string,
): Record<string, ChapterMetricsRecord> {
  if (!chapterId) {
    return {};
  }
  const normalized = sanitizeOpaqueLabel(chapterId, "chapter");
  const next = { ...existing };
  delete next[normalized];
  delete next[chapterId];
  return next;
}

export function createDefaultLocalHistoryState(): LocalReadingHistoryState {
  return {
    enabled: false,
    entries: [],
  };
}

export function setLocalHistoryEnabled(
  state: LocalReadingHistoryState,
  enabled: boolean,
): LocalReadingHistoryState {
  return {
    enabled,
    entries: enabled ? [...state.entries] : [...state.entries],
  };
}

export function appendLocalHistoryEntry(
  state: LocalReadingHistoryState,
  entry: LocalReadingHistoryEntry,
  maxEntries = 100,
): LocalReadingHistoryState {
  if (!state.enabled) {
    return state;
  }
  const sanitizedEntry: LocalReadingHistoryEntry = {
    seriesId: sanitizeOpaqueLabel(entry.seriesId, "series"),
    chapterLabel: sanitizeOpaqueLabel(entry.chapterLabel, "chapter"),
    pageIndex: Math.max(0, Math.floor(entry.pageIndex)),
    updatedAt: entry.updatedAt,
  };
  const filtered = state.entries.filter(
    (e) =>
      !(e.seriesId === sanitizedEntry.seriesId && e.chapterLabel === sanitizedEntry.chapterLabel),
  );
  return {
    enabled: true,
    entries: [sanitizedEntry, ...filtered].slice(0, Math.max(1, maxEntries)),
  };
}

export function clearLocalHistory(state: LocalReadingHistoryState): LocalReadingHistoryState {
  return {
    enabled: state.enabled,
    entries: [],
  };
}
