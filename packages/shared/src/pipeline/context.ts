import { estimateTokens } from "../ai/prompts.js";
import type { PageContextEntry, PageContextWindow } from "../contracts/index.js";

export const DEFAULT_CONTEXT_MAX_PAGES = 3;
export const DEFAULT_CONTEXT_MAX_TOKENS = 600;

export interface ContextScope {
  chapterId: string;
  tabId: string;
  sourceId?: string | undefined;
}

export interface AcceptedContextLine {
  id: string;
  sourceText: string;
  translatedText: string;
  manualOverride?: boolean | undefined;
}

export interface AcceptedContextPage {
  chapterId: string;
  tabId: string;
  sourceId?: string | undefined;
  pageIndex: number;
  acceptedAtMs: number;
  revision: number;
  translationKey?: string | undefined;
  contextPageIndicesUsed: number[];
  lines: AcceptedContextLine[];
}

export interface AcceptPageInput {
  chapterId: string;
  tabId: string;
  sourceId?: string | undefined;
  pageIndex: number;
  lines: readonly AcceptedContextLine[];
  translationKey?: string | undefined;
  contextPageIndicesUsed?: readonly number[] | undefined;
  acceptedAtMs?: number | undefined;
}

export interface BuildContextWindowOptions {
  chapterId: string;
  tabId: string;
  targetPageIndex: number;
  maxPages?: number | undefined;
  baseTokenCap?: number | undefined;
  modelMaxInputTokens?: number | undefined;
  reservedOverheadTokens?: number | undefined;
}

export interface ContextWindowResult {
  chapterId: string;
  tabId: string;
  targetPageIndex: number;
  includedPageIndices: number[];
  entries: PageContextWindow;
  previousTranslations: string[];
  estimatedTokens: number;
  tokenBudget: number;
  truncated: boolean;
}

export interface ManualOverrideInput {
  chapterId: string;
  tabId: string;
  pageIndex: number;
  lineId: string;
  translatedText: string;
  sourceText?: string | undefined;
}

export interface RecomputeKeyInput {
  chapterId: string;
  tabId: string;
  targetPageIndex: number;
  buildKey: (contextEntries: PageContextWindow) => string | Promise<string>;
}

export interface RecomputeKeyResult {
  pageIndex: number;
  previousKey: string | undefined;
  key: string;
  keyChanged: boolean;
  includedPageIndices: number[];
}

function scopeKey(chapterId: string, tabId: string): string {
  return `${chapterId}\u0000${tabId}`;
}

function fitTextToTokenBudget(text: string, maxTokens: number): string {
  if (maxTokens <= 0 || text.length === 0) {
    return "";
  }
  if (estimateTokens(text) <= maxTokens) {
    return text;
  }
  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (estimateTokens(text.slice(0, mid)) <= maxTokens) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  return low > 0 ? text.slice(0, low).trimEnd() : "";
}

function entryTokens(entry: PageContextEntry): number {
  return estimateTokens(entry.source) + estimateTokens(entry.translated);
}

function buildPageEntryWithinBudget(
  page: AcceptedContextPage,
  remainingBudget: number,
  allowSingleLineTrim: boolean,
): { entry: PageContextEntry | null; truncated: boolean } {
  const fullSource = page.lines.map((line) => line.sourceText).join("\n");
  const fullTranslated = page.lines.map((line) => line.translatedText).join("\n");
  const fullCandidate: PageContextEntry = {
    pageIndex: page.pageIndex,
    source: fullSource,
    translated: fullTranslated,
  };
  if (entryTokens(fullCandidate) <= remainingBudget) {
    return { entry: fullCandidate, truncated: false };
  }

  // Try fitting suffix of lines first, then trim individual line text if a single block exceeds budget.
  const keptLines: AcceptedContextLine[] = [];
  let runningTokens = 0;
  for (let i = page.lines.length - 1; i >= 0; i -= 1) {
    const line = page.lines[i];
    if (!line) continue;
    const sepTokens = keptLines.length > 0 ? 1 : 0;
    const candidateTokens =
      estimateTokens(line.sourceText) + estimateTokens(line.translatedText) + sepTokens;
    if (runningTokens + candidateTokens <= remainingBudget) {
      keptLines.unshift(line);
      runningTokens += candidateTokens;
    } else if (keptLines.length === 0 && allowSingleLineTrim) {
      // Reserve majority of budget for translated continuity, remainder for source hint.
      const translatedBudget = Math.max(1, Math.floor(remainingBudget * 0.75));
      const trimmedTranslated = fitTextToTokenBudget(line.translatedText, translatedBudget);
      const sourceBudget = Math.max(0, remainingBudget - estimateTokens(trimmedTranslated));
      const trimmedSource = fitTextToTokenBudget(line.sourceText, sourceBudget);
      if (trimmedTranslated.length > 0) {
        return {
          entry: {
            pageIndex: page.pageIndex,
            source: trimmedSource,
            translated: trimmedTranslated,
          },
          truncated: true,
        };
      }
    } else {
      break;
    }
  }

  if (keptLines.length === 0) {
    return { entry: null, truncated: true };
  }
  return {
    entry: {
      pageIndex: page.pageIndex,
      source: keptLines.map((l) => l.sourceText).join("\n"),
      translated: keptLines.map((l) => l.translatedText).join("\n"),
    },
    truncated: true,
  };
}

/**
 * Deterministic manager tracking accepted preceding translation context per `(chapterId, tabId)`.
 * Keeps at most 3 prior accepted pages capped at 600 estimated tokens (or lower model budget),
 * never synthesizes missing pages after jumps, resets on chapter/file/tab changes, and preserves manual overrides.
 */
export class ChapterContextManager {
  private readonly scopes = new Map<string, Map<number, AcceptedContextPage>>();
  private readonly activeScopeByTab = new Map<string, ContextScope>();
  private revisionCounter = 0;

  setActiveScope(nextScope: ContextScope): { reset: boolean } {
    const prev = this.activeScopeByTab.get(nextScope.tabId);
    let reset = false;
    if (
      prev &&
      (prev.chapterId !== nextScope.chapterId ||
        (nextScope.sourceId !== undefined &&
          prev.sourceId !== undefined &&
          prev.sourceId !== nextScope.sourceId))
    ) {
      this.resetChapter(prev.chapterId, prev.tabId);
      reset = true;
    }
    if (
      prev &&
      prev.chapterId === nextScope.chapterId &&
      nextScope.sourceId !== undefined &&
      prev.sourceId !== nextScope.sourceId
    ) {
      this.resetChapter(nextScope.chapterId, nextScope.tabId);
      reset = true;
    }
    this.activeScopeByTab.set(nextScope.tabId, { ...nextScope });
    return { reset };
  }

  resetChapter(chapterId: string, tabId: string): void {
    this.scopes.delete(scopeKey(chapterId, tabId));
  }

  resetTab(tabId: string): void {
    this.activeScopeByTab.delete(tabId);
    const suffix = `\u0000${tabId}`;
    for (const key of [...this.scopes.keys()]) {
      if (key.endsWith(suffix)) {
        this.scopes.delete(key);
      }
    }
  }

  resetAll(): void {
    this.scopes.clear();
    this.activeScopeByTab.clear();
  }

  acceptPage(input: AcceptPageInput): AcceptedContextPage {
    const k = scopeKey(input.chapterId, input.tabId);
    let chapterPages = this.scopes.get(k);
    if (!chapterPages) {
      chapterPages = new Map<number, AcceptedContextPage>();
      this.scopes.set(k, chapterPages);
    }

    const existing = chapterPages.get(input.pageIndex);
    const sourceReplaced =
      existing?.sourceId !== undefined &&
      input.sourceId !== undefined &&
      existing.sourceId !== input.sourceId;
    if (sourceReplaced) {
      chapterPages.clear();
    }

    // Preserve explicit manual overrides if re-accepting machine lines for the same source page.
    const existingOverrides = new Map<string, AcceptedContextLine>();
    if (existing && !sourceReplaced) {
      for (const line of existing.lines) {
        if (line.manualOverride) {
          existingOverrides.set(line.id, line);
        }
      }
    }

    const mergedLines: AcceptedContextLine[] = input.lines.map((line) => {
      const override = existingOverrides.get(line.id);
      if (override && !line.manualOverride) {
        return { ...override };
      }
      return {
        id: line.id,
        sourceText: line.sourceText,
        translatedText: line.translatedText,
        ...(line.manualOverride ? { manualOverride: true } : {}),
      };
    });

    const precedingUsed =
      input.contextPageIndicesUsed !== undefined
        ? [...input.contextPageIndicesUsed]
        : this.buildContextWindow({
            chapterId: input.chapterId,
            tabId: input.tabId,
            targetPageIndex: input.pageIndex,
          }).includedPageIndices;

    this.revisionCounter += 1;
    const record: AcceptedContextPage = {
      chapterId: input.chapterId,
      tabId: input.tabId,
      ...(input.sourceId !== undefined ? { sourceId: input.sourceId } : {}),
      pageIndex: input.pageIndex,
      acceptedAtMs: input.acceptedAtMs ?? Date.now(),
      revision: this.revisionCounter,
      ...(input.translationKey !== undefined ? { translationKey: input.translationKey } : {}),
      contextPageIndicesUsed: precedingUsed,
      lines: mergedLines,
    };
    chapterPages.set(input.pageIndex, record);
    return record;
  }

  getPage(chapterId: string, tabId: string, pageIndex: number): AcceptedContextPage | undefined {
    return this.scopes.get(scopeKey(chapterId, tabId))?.get(pageIndex);
  }

  buildContextWindow(options: BuildContextWindowOptions): ContextWindowResult {
    const requestedMaxPages = options.maxPages ?? DEFAULT_CONTEXT_MAX_PAGES;
    const maxPages = Math.max(0, Math.min(DEFAULT_CONTEXT_MAX_PAGES, requestedMaxPages));
    const baseTokenCap = Math.max(0, options.baseTokenCap ?? DEFAULT_CONTEXT_MAX_TOKENS);
    const availableModelBudget =
      options.modelMaxInputTokens !== undefined
        ? Math.max(0, options.modelMaxInputTokens - (options.reservedOverheadTokens ?? 0))
        : Number.POSITIVE_INFINITY;
    const tokenBudget = Math.max(0, Math.min(baseTokenCap, availableModelBudget));

    const chapterPages = this.scopes.get(scopeKey(options.chapterId, options.tabId));
    if (!chapterPages || maxPages === 0 || tokenBudget === 0) {
      return {
        chapterId: options.chapterId,
        tabId: options.tabId,
        targetPageIndex: options.targetPageIndex,
        includedPageIndices: [],
        entries: [],
        previousTranslations: [],
        estimatedTokens: 0,
        tokenBudget,
        truncated: false,
      };
    }

    const preceding = [...chapterPages.values()]
      .filter((page) => page.pageIndex < options.targetPageIndex)
      .sort((a, b) => a.pageIndex - b.pageIndex);

    const candidatePages = preceding.slice(-maxPages);
    const selectedEntriesNewestFirst: PageContextEntry[] = [];
    let usedTokens = 0;
    let truncated = preceding.length > candidatePages.length;

    // Prioritize most recent preceding accepted pages first within token budget.
    for (let i = candidatePages.length - 1; i >= 0; i -= 1) {
      const candidate = candidatePages[i];
      if (!candidate) continue;
      const remaining = tokenBudget - usedTokens;
      if (remaining <= 0) {
        truncated = true;
        break;
      }
      const fitted = buildPageEntryWithinBudget(
        candidate,
        remaining,
        selectedEntriesNewestFirst.length === 0,
      );
      if (fitted.truncated) {
        truncated = true;
      }
      if (fitted.entry) {
        selectedEntriesNewestFirst.push(fitted.entry);
        usedTokens += entryTokens(fitted.entry);
      } else {
        truncated = true;
      }
    }

    const entries = selectedEntriesNewestFirst.reverse();
    return {
      chapterId: options.chapterId,
      tabId: options.tabId,
      targetPageIndex: options.targetPageIndex,
      includedPageIndices: entries.map((e) => e.pageIndex),
      entries,
      previousTranslations: entries.map((e) => e.translated),
      estimatedTokens: usedTokens,
      tokenBudget,
      truncated,
    };
  }

  applyManualOverride(
    input: ManualOverrideInput,
  ): { page: AcceptedContextPage; dependentPageIndices: number[] } | undefined {
    const chapterPages = this.scopes.get(scopeKey(input.chapterId, input.tabId));
    const existing = chapterPages?.get(input.pageIndex);
    if (!existing) {
      return undefined;
    }

    let found = false;
    const nextLines = existing.lines.map((line) => {
      if (line.id !== input.lineId) {
        return line;
      }
      found = true;
      return {
        id: line.id,
        sourceText: input.sourceText ?? line.sourceText,
        translatedText: input.translatedText,
        manualOverride: true,
      };
    });
    if (!found) {
      nextLines.push({
        id: input.lineId,
        sourceText: input.sourceText ?? "",
        translatedText: input.translatedText,
        manualOverride: true,
      });
    }

    this.revisionCounter += 1;
    const updated: AcceptedContextPage = {
      ...existing,
      revision: this.revisionCounter,
      lines: nextLines,
    };
    chapterPages?.set(input.pageIndex, updated);

    const dependents = this.getDependentPages(input.chapterId, input.tabId, input.pageIndex);
    return {
      page: updated,
      dependentPageIndices: dependents.map((p) => p.pageIndex),
    };
  }

  getDependentPages(
    chapterId: string,
    tabId: string,
    changedPageIndex: number,
  ): AcceptedContextPage[] {
    const chapterPages = this.scopes.get(scopeKey(chapterId, tabId));
    if (!chapterPages) {
      return [];
    }
    const candidates = [...chapterPages.values()]
      .filter((page) => page.pageIndex > changedPageIndex)
      .sort((a, b) => a.pageIndex - b.pageIndex);

    return candidates.filter((page) => {
      const currentWindow = this.buildContextWindow({
        chapterId,
        tabId,
        targetPageIndex: page.pageIndex,
      });
      if (currentWindow.includedPageIndices.includes(changedPageIndex)) {
        return true;
      }
      return currentWindow.includedPageIndices.join(",") !== page.contextPageIndicesUsed.join(",");
    });
  }

  async recomputeDependentTranslationKey(input: RecomputeKeyInput): Promise<RecomputeKeyResult> {
    const windowResult = this.buildContextWindow({
      chapterId: input.chapterId,
      tabId: input.tabId,
      targetPageIndex: input.targetPageIndex,
    });
    const page = this.getPage(input.chapterId, input.tabId, input.targetPageIndex);
    const previousKey = page?.translationKey;
    const key = await input.buildKey(windowResult.entries);
    if (page) {
      page.translationKey = key;
      page.contextPageIndicesUsed = [...windowResult.includedPageIndices];
    }
    return {
      pageIndex: input.targetPageIndex,
      previousKey,
      key,
      keyChanged: previousKey !== key,
      includedPageIndices: windowResult.includedPageIndices,
    };
  }

  reconcileMachineTranslation(
    scope: { chapterId: string; tabId: string; pageIndex: number },
    freshMachineLines: readonly AcceptedContextLine[],
  ): AcceptedContextPage | undefined {
    const chapterPages = this.scopes.get(scopeKey(scope.chapterId, scope.tabId));
    const existing = chapterPages?.get(scope.pageIndex);
    if (!existing) {
      return undefined;
    }

    const overrideMap = new Map<string, AcceptedContextLine>();
    for (const line of existing.lines) {
      if (line.manualOverride) {
        overrideMap.set(line.id, line);
      }
    }

    const merged = freshMachineLines.map((line) => {
      const preserved = overrideMap.get(line.id);
      if (preserved) {
        return { ...preserved };
      }
      return {
        id: line.id,
        sourceText: line.sourceText,
        translatedText: line.translatedText,
      };
    });

    this.revisionCounter += 1;
    const nextPage: AcceptedContextPage = {
      ...existing,
      revision: this.revisionCounter,
      lines: merged,
    };
    chapterPages?.set(scope.pageIndex, nextPage);
    return nextPage;
  }
}
