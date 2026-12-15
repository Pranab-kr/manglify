import { describe, expect, it } from "vitest";
import {
  appendLocalHistoryEntry,
  applyAcceptedSuggestionToGlossary,
  clearLocalHistory,
  createDefaultLocalHistoryState,
  extractLocalNameSuggestions,
  recordPageSampleToChapterMetrics,
  requestModelAssistedNameSuggestions,
  resetChapterMetrics,
  reviewNameSuggestion,
  setLocalHistoryEnabled,
} from "../src/index.js";

describe("Phase 6 reviewed name suggestions, local reading history, and per-chapter metrics", () => {
  it("extracts recurring name/term candidates locally without model calls and enforces user review before glossary insertion", async () => {
    const existingGlossary = {
      seriesId: "series-1",
      terms: [{ source: "勇者", target: "Hero" }],
    };

    const suggestions = extractLocalNameSuggestions(
      [
        { sourceText: "カズキさん、来て！", translatedText: "Kazuki-san, come here!" },
        { sourceText: "カズキさんが笑った", translatedText: "Kazuki-san laughed" },
        { sourceText: "勇者は剣を抜いた", translatedText: "The Hero drew the sword" },
        { sourceText: "アキラ先輩", translatedText: "Akira-senpai" },
      ],
      existingGlossary,
    );

    expect(suggestions.every((s) => s.origin === "local-heuristic" && s.status === "pending")).toBe(
      true,
    );
    const sources = suggestions.map((s) => s.source);
    expect(sources).not.toContain("勇者");
    expect(sources.some((s) => s.includes("カズキ") || s.includes("アキラ"))).toBe(true);

    // User cannot insert unreviewed pending suggestion into glossary
    const firstPending = suggestions[0];
    expect(firstPending).toBeDefined();
    if (!firstPending) return;
    expect(() => applyAcceptedSuggestionToGlossary(existingGlossary, firstPending)).toThrow(
      /review|accept/i,
    );

    // Accept after review -> promotes into SeriesGlossary cleanly
    const reviewed = reviewNameSuggestion(suggestions, firstPending.id, "accept", "Kazuki");
    expect(reviewed.acceptedSuggestion?.status).toBe("accepted");
    if (!reviewed.acceptedSuggestion) return;

    const nextGlossary = applyAcceptedSuggestionToGlossary(
      existingGlossary,
      reviewed.acceptedSuggestion,
    );
    expect(nextGlossary.terms).toContainEqual({
      source: firstPending.source,
      target: "Kazuki",
      notes: firstPending.reason,
    });

    // Optional model-assisted suggestion MUST NOT call model without explicit consent or in local-only mode
    let modelCalls = 0;
    const unconsented = await requestModelAssistedNameSuggestions({
      lines: [{ sourceText: "カズキさん", translatedText: "Kazuki" }],
      existingGlossary,
      explicitModelConsent: false,
      isLocalOnlySession: false,
      invokeModel: async () => {
        modelCalls += 1;
        return [];
      },
    });
    expect(unconsented.ok).toBe(false);
    expect(modelCalls).toBe(0);

    const localBlocked = await requestModelAssistedNameSuggestions({
      lines: [{ sourceText: "カズキさん", translatedText: "Kazuki" }],
      existingGlossary,
      explicitModelConsent: true,
      isLocalOnlySession: true,
      isRemoteModel: true,
      invokeModel: async () => {
        modelCalls += 1;
        return [];
      },
    });
    expect(localBlocked.ok).toBe(false);
    expect(modelCalls).toBe(0);

    const consented = await requestModelAssistedNameSuggestions({
      lines: [{ sourceText: "レオナ様", translatedText: "Lady Leona" }],
      existingGlossary,
      explicitModelConsent: true,
      isLocalOnlySession: false,
      isRemoteModel: true,
      invokeModel: async () => {
        modelCalls += 1;
        return [{ source: "レオナ", suggestedTarget: "Leona", reason: "Recurring noble name" }];
      },
    });
    expect(consented.ok).toBe(true);
    expect(modelCalls).toBe(1);
    expect(consented.suggestions[0]?.status).toBe("pending");
    expect(consented.suggestions[0]?.origin).toBe("model-assisted");
  });

  it("keeps optional local reading history off by default, sanitized, and independently clearable", () => {
    const initial = createDefaultLocalHistoryState();
    expect(initial.enabled).toBe(false);
    expect(initial.entries).toEqual([]);

    // Recording while disabled is a no-op
    const ignored = appendLocalHistoryEntry(initial, {
      seriesId: "s-1",
      chapterLabel: "Chapter 12",
      pageIndex: 4,
      updatedAt: "2026-12-15T10:00:00.000Z",
    });
    expect(ignored.entries).toEqual([]);

    // Enable -> records sanitized entries (strips any accidental URL/query secrets)
    const enabled = setLocalHistoryEnabled(ignored, true);
    const recorded = appendLocalHistoryEntry(enabled, {
      seriesId: "s-1",
      chapterLabel: "https://private.example.com/reader/ch12?token=sk-secret",
      pageIndex: 4,
      updatedAt: "2026-12-15T10:01:00.000Z",
    });
    expect(recorded.entries).toHaveLength(1);
    const serialized = JSON.stringify(recorded);
    expect(serialized).not.toContain("private.example.com");
    expect(serialized).not.toContain("sk-secret");

    const cleared = clearLocalHistory(recorded);
    expect(cleared.enabled).toBe(true);
    expect(cleared.entries).toEqual([]);
  });

  it("aggregates sanitized per-chapter timing, tokens, retries, and cache hits with independent reset controls", () => {
    let metrics = recordPageSampleToChapterMetrics(
      {},
      {
        chapterId: "https://example.org/manga/ch1?apiKey=secret123",
        decodeMs: 12,
        ocrMs: 85,
        translateMs: 140,
        renderMs: 9,
        inputTokens: 120,
        outputTokens: 60,
        retries: 1,
        providerAcceptedCalls: 1,
        cancelledOrSkippedJobs: 2,
        ocrCacheHit: false,
        translationCacheHit: false,
        nowIso: "2026-12-15T10:05:00.000Z",
      },
    );

    metrics = recordPageSampleToChapterMetrics(metrics, {
      chapterId: "ch-2",
      decodeMs: 4,
      ocrMs: 0,
      translateMs: 0,
      renderMs: 6,
      inputTokens: 0,
      outputTokens: 0,
      retries: 0,
      providerAcceptedCalls: 0,
      cancelledOrSkippedJobs: 0,
      ocrCacheHit: true,
      translationCacheHit: true,
      nowIso: "2026-12-15T10:06:00.000Z",
    });

    const serialized = JSON.stringify(metrics);
    expect(serialized).not.toContain("https://");
    expect(serialized).not.toContain("example.org");
    expect(serialized).not.toContain("secret123");

    const entries = Object.values(metrics);
    expect(entries).toHaveLength(2);
    const ch2 = metrics["ch-2"];
    expect(ch2?.cache).toEqual({
      ocrHits: 1,
      ocrMisses: 0,
      translationHits: 1,
      translationMisses: 0,
    });

    const afterDeleteCh2 = resetChapterMetrics(metrics, "ch-2");
    expect(Object.keys(afterDeleteCh2)).toHaveLength(1);
    expect(afterDeleteCh2["ch-2"]).toBeUndefined();

    const clearedAll = resetChapterMetrics(afterDeleteCh2);
    expect(clearedAll).toEqual({});
  });
});
