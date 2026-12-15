import { describe, expect, it } from "vitest";
import { buildTranslationKey } from "../src/cache/keys.js";
import { ChapterContextManager, estimateTokens } from "../src/index.js";

describe("Phase 6 deterministic ChapterContextManager", () => {
  const baseKeyInput = {
    profileId: "prof-1",
    ocrKeyOrVisionDigest: "ocr-digest-page-3",
    lines: [{ id: "b1", text: "行くぞ" }],
    sourceLang: "ja" as const,
    targetLang: "en" as const,
    readingDirection: "rtl" as const,
    mode: "text" as const,
    providerId: "openai",
    providerRevision: 1,
    model: "gpt-4.1-mini",
    generationSettings: { temperature: 0.2 },
    promptVersion: "v1",
    prompt: "Translate naturally.",
    glossary: {
      seriesId: "series-1",
      terms: [{ source: "勇者", target: "Hero" }],
    },
  };

  it("includes only preceding accepted pages in the same chapter and tab without inventing missing pages", () => {
    const manager = new ChapterContextManager();

    // Complete page 1 and page 3 before page 2 (standalone jump scenario)
    manager.acceptPage({
      chapterId: "ch-1",
      tabId: "tab-a",
      sourceId: "file-a",
      pageIndex: 1,
      lines: [{ id: "p1-b1", sourceText: "おはよう", translatedText: "Good morning." }],
    });
    manager.acceptPage({
      chapterId: "ch-1",
      tabId: "tab-a",
      sourceId: "file-a",
      pageIndex: 3,
      lines: [{ id: "p3-b1", sourceText: "出発だ", translatedText: "Time to head out." }],
    });
    // Accepted page in a different tab and another in a different chapter must be excluded
    manager.acceptPage({
      chapterId: "ch-1",
      tabId: "tab-b",
      sourceId: "file-b",
      pageIndex: 2,
      lines: [{ id: "tb-b1", sourceText: "別タブ", translatedText: "Other tab line." }],
    });
    manager.acceptPage({
      chapterId: "ch-2",
      tabId: "tab-a",
      sourceId: "file-c",
      pageIndex: 0,
      lines: [{ id: "c2-b1", sourceText: "次章", translatedText: "Other chapter line." }],
    });

    // Page 2 has NOT been accepted yet: page 3 sees ONLY page 1 (never page 2 placeholder or page 3 itself)
    const beforePage2 = manager.buildContextWindow({
      chapterId: "ch-1",
      tabId: "tab-a",
      targetPageIndex: 3,
    });
    expect(beforePage2.includedPageIndices).toEqual([1]);
    expect(beforePage2.previousTranslations).toEqual(["Good morning."]);
    expect(beforePage2.entries).toEqual([
      { pageIndex: 1, source: "おはよう", translated: "Good morning." },
    ]);

    // Standalone jump to page 10 sees only accepted pages 1 and 3 in ch-1/tab-a (no invented pages 2..9)
    const jumpPage10 = manager.buildContextWindow({
      chapterId: "ch-1",
      tabId: "tab-a",
      targetPageIndex: 10,
    });
    expect(jumpPage10.includedPageIndices).toEqual([1, 3]);
    expect(jumpPage10.previousTranslations).toEqual(["Good morning.", "Time to head out."]);
  });

  it("caps sliding window at 3 prior pages and trims 600-token cap down to model maxInputTokens", () => {
    const manager = new ChapterContextManager();

    for (let pageIndex = 1; pageIndex <= 5; pageIndex++) {
      manager.acceptPage({
        chapterId: "ch-1",
        tabId: "tab-a",
        pageIndex,
        lines: [
          {
            id: `p${pageIndex}-b1`,
            sourceText: `台詞${pageIndex}`,
            translatedText: `Page ${pageIndex} dialogue ${"word ".repeat(35).trim()}`,
          },
        ],
      });
    }

    // With generous model budget, at most 3 prior pages (pages 3, 4, 5 for page 6) and <= 600 estimated tokens
    const window600 = manager.buildContextWindow({
      chapterId: "ch-1",
      tabId: "tab-a",
      targetPageIndex: 6,
      modelMaxInputTokens: 4096,
    });
    expect(window600.includedPageIndices).toEqual([3, 4, 5]);
    expect(window600.tokenBudget).toBe(600);
    expect(window600.estimatedTokens).toBeLessThanOrEqual(600);

    // Extremely long lines should still fit <= 600 tokens when model budget >= 600
    manager.acceptPage({
      chapterId: "ch-1",
      tabId: "tab-a",
      pageIndex: 7,
      lines: [
        {
          id: "p7-huge",
          sourceText: "長文".repeat(200),
          translatedText: "x ".repeat(1500),
        },
      ],
    });
    const cappedAt600 = manager.buildContextWindow({
      chapterId: "ch-1",
      tabId: "tab-a",
      targetPageIndex: 8,
      modelMaxInputTokens: 8192,
    });
    expect(cappedAt600.tokenBudget).toBe(600);
    expect(cappedAt600.estimatedTokens).toBeLessThanOrEqual(600);
    expect(estimateTokens(cappedAt600.previousTranslations.join("\n"))).toBeLessThanOrEqual(600);

    // Smaller model budget trims effective cap below 600 (taking overhead into account when specified)
    const trimmedToModel = manager.buildContextWindow({
      chapterId: "ch-1",
      tabId: "tab-a",
      targetPageIndex: 6,
      modelMaxInputTokens: 420,
      reservedOverheadTokens: 320,
    });
    expect(trimmedToModel.tokenBudget).toBe(100);
    expect(trimmedToModel.estimatedTokens).toBeLessThanOrEqual(100);
    expect(trimmedToModel.truncated).toBe(true);
  });

  it("recomputes dependent translation keys after earlier edits and preserves explicit manual overrides", async () => {
    const manager = new ChapterContextManager();

    manager.acceptPage({
      chapterId: "ch-1",
      tabId: "tab-a",
      pageIndex: 1,
      lines: [{ id: "p1-b1", sourceText: "師匠！", translatedText: "Master!" }],
    });

    const beforeEditCtx = manager.buildContextWindow({
      chapterId: "ch-1",
      tabId: "tab-a",
      targetPageIndex: 3,
    });
    const initialKeyPage3 = await buildTranslationKey({
      ...baseKeyInput,
      context: beforeEditCtx.entries,
    });

    manager.acceptPage({
      chapterId: "ch-1",
      tabId: "tab-a",
      pageIndex: 3,
      translationKey: initialKeyPage3,
      lines: [
        { id: "p3-b1", sourceText: "行くぞ", translatedText: "Let's go, Master." },
        {
          id: "p3-b2",
          sourceText: "守る",
          translatedText: "Custom pinned line",
          manualOverride: true,
        },
      ],
    });

    // Complete page 2 out-of-order -> page 3 becomes dependent
    manager.acceptPage({
      chapterId: "ch-1",
      tabId: "tab-a",
      pageIndex: 2,
      lines: [{ id: "p2-b1", sourceText: "先生と呼べ", translatedText: "Call me Sensei." }],
    });
    const dependentsAfterP2 = manager.getDependentPages("ch-1", "tab-a", 2);
    expect(dependentsAfterP2.map((p) => p.pageIndex)).toEqual([3]);

    // Also edit page 1 with a manual override on its translated term
    const edited = manager.applyManualOverride({
      chapterId: "ch-1",
      tabId: "tab-a",
      pageIndex: 1,
      lineId: "p1-b1",
      translatedText: "Sensei!",
    });
    expect(edited?.page.lines[0]?.manualOverride).toBe(true);
    expect(edited?.page.lines[0]?.translatedText).toBe("Sensei!");
    expect(edited?.dependentPageIndices).toEqual([2, 3]);

    const recomputedKeyPage3 = await manager.recomputeDependentTranslationKey({
      chapterId: "ch-1",
      tabId: "tab-a",
      targetPageIndex: 3,
      buildKey: (contextEntries) =>
        buildTranslationKey({
          ...baseKeyInput,
          context: contextEntries,
        }),
    });
    expect(recomputedKeyPage3.key).not.toBe(initialKeyPage3);
    expect(recomputedKeyPage3.keyChanged).toBe(true);

    // Reconciling freshly recomputed machine lines MUST preserve manualOverride lines verbatim
    const reconciledPage1 = manager.reconcileMachineTranslation(
      { chapterId: "ch-1", tabId: "tab-a", pageIndex: 1 },
      [{ id: "p1-b1", sourceText: "師匠！", translatedText: "Teacher!" }],
    );
    expect(reconciledPage1?.lines[0]).toMatchObject({
      id: "p1-b1",
      translatedText: "Sensei!",
      manualOverride: true,
    });

    const reconciledPage3 = manager.reconcileMachineTranslation(
      { chapterId: "ch-1", tabId: "tab-a", pageIndex: 3 },
      [
        { id: "p3-b1", sourceText: "行くぞ", translatedText: "Let's move, Sensei." },
        { id: "p3-b2", sourceText: "守る", translatedText: "Machine overwrite attempt" },
      ],
    );
    expect(reconciledPage3?.lines.find((l) => l.id === "p3-b1")?.translatedText).toBe(
      "Let's move, Sensei.",
    );
    expect(reconciledPage3?.lines.find((l) => l.id === "p3-b2")).toMatchObject({
      translatedText: "Custom pinned line",
      manualOverride: true,
    });
  });

  it("resets context on chapter, file/source, or tab change", () => {
    const manager = new ChapterContextManager();

    manager.setActiveScope({ chapterId: "ch-1", tabId: "tab-a", sourceId: "volume-1.cbz" });
    manager.acceptPage({
      chapterId: "ch-1",
      tabId: "tab-a",
      sourceId: "volume-1.cbz",
      pageIndex: 0,
      lines: [{ id: "b1", sourceText: "一", translatedText: "One." }],
    });

    // Changing source/file on same chapter & tab resets stale context for that scope
    manager.setActiveScope({ chapterId: "ch-1", tabId: "tab-a", sourceId: "volume-2.cbz" });
    expect(
      manager.buildContextWindow({ chapterId: "ch-1", tabId: "tab-a", targetPageIndex: 1 })
        .includedPageIndices,
    ).toEqual([]);

    // Repopulate ch-1/tab-a, then switch chapter & tab
    manager.acceptPage({
      chapterId: "ch-1",
      tabId: "tab-a",
      sourceId: "volume-2.cbz",
      pageIndex: 0,
      lines: [{ id: "b1", sourceText: "二", translatedText: "Two." }],
    });
    manager.setActiveScope({ chapterId: "ch-2", tabId: "tab-a", sourceId: "volume-2.cbz" });
    expect(
      manager.buildContextWindow({ chapterId: "ch-2", tabId: "tab-a", targetPageIndex: 1 })
        .includedPageIndices,
    ).toEqual([]);
    // Switching chapter on tab-a cleared ch-1's transient window on tab-a
    expect(
      manager.buildContextWindow({ chapterId: "ch-1", tabId: "tab-a", targetPageIndex: 1 })
        .includedPageIndices,
    ).toEqual([]);

    // Repopulate tab-a, switch tab to tab-b with resetOnTabChange -> cleared
    manager.acceptPage({
      chapterId: "ch-2",
      tabId: "tab-a",
      sourceId: "volume-2.cbz",
      pageIndex: 0,
      lines: [{ id: "b1", sourceText: "三", translatedText: "Three." }],
    });
    manager.resetTab("tab-a");
    expect(
      manager.buildContextWindow({ chapterId: "ch-2", tabId: "tab-a", targetPageIndex: 1 })
        .includedPageIndices,
    ).toEqual([]);

    // Replacing a page with a different sourceId directly in acceptPage resets chapter context
    // and must NOT bleed manual overrides from the previous file into the new file.
    manager.acceptPage({
      chapterId: "ch-3",
      tabId: "tab-a",
      sourceId: "old-file.png",
      pageIndex: 0,
      lines: [
        {
          id: "b1",
          sourceText: "古い台詞",
          translatedText: "Old manual override",
          manualOverride: true,
        },
      ],
    });
    const replaced = manager.acceptPage({
      chapterId: "ch-3",
      tabId: "tab-a",
      sourceId: "new-file.png",
      pageIndex: 0,
      lines: [{ id: "b1", sourceText: "新しい台詞", translatedText: "Fresh new file line." }],
    });
    expect(replaced.lines[0]).toEqual({
      id: "b1",
      sourceText: "新しい台詞",
      translatedText: "Fresh new file line.",
    });
  });
});
