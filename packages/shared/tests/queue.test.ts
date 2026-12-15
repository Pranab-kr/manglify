import { describe, expect, it, vi } from "vitest";
import { BoundedPageQueue } from "../src/index.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("Phase 6 BoundedPageQueue scheduling and cancellation", () => {
  it("jumps from page 1 to page 10 in a 20-page fixture, cancelling queued work, blocking late commits, and counting provider-accepted calls separately", async () => {
    const renderedPages: number[] = [];
    const contextMutations: number[] = [];
    const startedOcrPages: number[] = [];
    const ocrGates = new Map<number, ReturnType<typeof deferred<string>>>();
    const translationStarted: number[] = [];
    const page1TranslationGate = deferred<{ text: string; acceptedByProvider: boolean }>();

    const queue = new BoundedPageQueue<string, string>({
      maxOcrConcurrency: 1,
      enablePrefetch: false,
    });

    const createJob = (
      pageIndex: number,
      priority: "visible" | "prefetch" = "visible",
      visiblePageIndex?: number,
    ) =>
      queue.enqueue({
        chapterId: "ch-1",
        tabId: "tab-1",
        pageIndex,
        ...(visiblePageIndex !== undefined ? { visiblePageIndex } : {}),
        dedupeKey: `ch-1:tab-1:p${pageIndex}:hash-${pageIndex}`,
        priority,
        runOcr: async (signal) => {
          startedOcrPages.push(pageIndex);
          const gate = deferred<string>();
          ocrGates.set(pageIndex, gate);
          signal.addEventListener("abort", () =>
            gate.reject(new DOMException("Aborted", "AbortError")),
          );
          return gate.promise;
        },
        runTranslate: async ({ ocrResult, markProviderAccepted }) => {
          translationStarted.push(pageIndex);
          if (pageIndex === 1) {
            const res = await page1TranslationGate.promise;
            if (res.acceptedByProvider) {
              markProviderAccepted();
            }
            return `${ocrResult}:${res.text}`;
          }
          markProviderAccepted();
          return `${ocrResult}:translated-${pageIndex}`;
        },
        onCommit: (translated) => {
          renderedPages.push(pageIndex);
          contextMutations.push(pageIndex);
          return translated;
        },
      });

    // 20-page fixture (pages 1..20 excluding page 10 yet, viewed at page 1, then jump to page 10)
    const page1Job = createJob(1, "visible", 1);
    const page2Job = createJob(2, "visible", 1);
    const queuedEarlyJobs = Array.from({ length: 18 }, (_, i) => i + 3)
      .filter((p) => p !== 10)
      .map((p) => createJob(p, "visible", 1));

    await vi.waitFor(() => {
      expect(startedOcrPages).toEqual([1]);
    });

    // Finish OCR on page 1 so page 1 enters in-flight provider translation while page 2 grabs the OCR slot
    ocrGates.get(1)?.resolve("ocr-1");
    await vi.waitFor(() => {
      expect(translationStarted).toEqual([1]);
      expect(startedOcrPages).toEqual([1, 2]);
    });

    // Jump from page 1 to page 10 in the 20-page fixture
    queue.jumpToPage({
      chapterId: "ch-1",
      tabId: "tab-1",
      visiblePageIndex: 10,
    });

    const page10Job = createJob(10, "visible");
    await vi.waitFor(() => {
      expect(startedOcrPages).toContain(10);
    });
    ocrGates.get(10)?.resolve("ocr-10");
    const page10Result = await page10Job.promise;
    expect(page10Result.status).toBe("completed");

    // Provider accepted page 1's late reply after the jump, but aborted job must NEVER render or mutate context
    page1TranslationGate.resolve({ text: "late-reply", acceptedByProvider: true });
    const [page1Result, page2Result] = await Promise.all([page1Job.promise, page2Job.promise]);
    expect(page1Result.status).toBe("aborted");
    expect(page1Result.providerAccepted).toBe(true);
    expect(page2Result.status).toBe("aborted");
    expect(page2Result.providerAccepted).toBe(false);

    const skippedResults = await Promise.all(queuedEarlyJobs.map((j) => j.promise));
    expect(skippedResults.every((r) => r.status === "skipped")).toBe(true);

    // Queued pages 3..9 and 11..20 NEVER started OCR or translation
    expect(startedOcrPages).toEqual([1, 2, 10]);
    expect(translationStarted).toEqual([1, 10]);
    expect(renderedPages).toEqual([10]);
    expect(contextMutations).toEqual([10]);

    const metrics = queue.getMetrics();
    expect(metrics.skippedBeforeStart).toBe(17);
    expect(metrics.abortedInFlight).toBe(2);
    // Page 1 accepted late by provider + Page 10 accepted = 2 accepted calls, counted separately from skipped/aborted
    expect(metrics.providerAcceptedCalls).toBe(2);
    expect(metrics.committedToContext).toBe(1);
  });

  it("permits parallel OCR up to maxOcrConcurrency while serializing context-dependent translation in reading order", async () => {
    let activeOcr = 0;
    let peakOcr = 0;
    let activeTranslations = 0;
    let peakTranslations = 0;
    const translationOrder: number[] = [];

    const queue = new BoundedPageQueue<string, string>({
      maxOcrConcurrency: 2,
      enablePrefetch: false,
    });

    const jobs = [0, 1, 2].map((pageIndex) =>
      queue.enqueue({
        chapterId: "ch-1",
        tabId: "tab-1",
        pageIndex,
        dedupeKey: `ch-1:tab-1:p${pageIndex}`,
        priority: "visible",
        runOcr: async () => {
          activeOcr += 1;
          peakOcr = Math.max(peakOcr, activeOcr);
          await new Promise((r) => setTimeout(r, pageIndex === 0 ? 25 : 5));
          activeOcr -= 1;
          return `ocr-${pageIndex}`;
        },
        runTranslate: async ({ ocrResult, markProviderAccepted }) => {
          activeTranslations += 1;
          peakTranslations = Math.max(peakTranslations, activeTranslations);
          await new Promise((r) => setTimeout(r, 5));
          markProviderAccepted();
          translationOrder.push(pageIndex);
          activeTranslations -= 1;
          return `tr-${ocrResult}`;
        },
      }),
    );

    const results = await Promise.all(jobs.map((j) => j.promise));
    expect(results.every((r) => r.status === "completed")).toBe(true);
    expect(peakOcr).toBe(2);
    expect(peakTranslations).toBe(1);
    expect(translationOrder).toEqual([0, 1, 2]);
  });

  it("deduplicates identical in-flight work and enforces opt-in prefetch cap <= 2 neighbors", async () => {
    let ocrRuns = 0;
    let translateRuns = 0;

    // Default prefetch is disabled (0 neighbors)
    const defaultQueue = new BoundedPageQueue<string, string>({ maxOcrConcurrency: 2 });
    const rejectedPrefetch = defaultQueue.enqueue({
      chapterId: "ch-1",
      tabId: "tab-1",
      pageIndex: 2,
      visiblePageIndex: 1,
      dedupeKey: "k-disabled",
      priority: "prefetch",
      runOcr: async () => "x",
      runTranslate: async () => "y",
    });
    expect((await rejectedPrefetch.promise).status).toBe("skipped");

    // Opt-in prefetch even if caller asks for 5 neighbors is capped at 2
    const optInQueue = new BoundedPageQueue<string, string>({
      maxOcrConcurrency: 2,
      enablePrefetch: true,
      maxPrefetchNeighbors: 5,
    });

    const gate = deferred<string>();
    const first = optInQueue.enqueue({
      chapterId: "ch-1",
      tabId: "tab-1",
      pageIndex: 4,
      visiblePageIndex: 3,
      dedupeKey: "same-key",
      priority: "prefetch",
      runOcr: async () => {
        ocrRuns += 1;
        return gate.promise;
      },
      runTranslate: async ({ ocrResult, markProviderAccepted }) => {
        translateRuns += 1;
        markProviderAccepted();
        return `${ocrResult}-done`;
      },
    });
    const duplicate = optInQueue.enqueue({
      chapterId: "ch-1",
      tabId: "tab-1",
      pageIndex: 4,
      visiblePageIndex: 3,
      dedupeKey: "same-key",
      priority: "visible",
      runOcr: async () => {
        ocrRuns += 1;
        return "should-not-run";
      },
      runTranslate: async () => {
        translateRuns += 1;
        return "should-not-run";
      },
    });

    // Neighbor distance 3 exceeds hard ceiling of 2
    const farPrefetch = optInQueue.enqueue({
      chapterId: "ch-1",
      tabId: "tab-1",
      pageIndex: 6,
      visiblePageIndex: 3,
      dedupeKey: "too-far",
      priority: "prefetch",
      runOcr: async () => "far",
      runTranslate: async () => "far",
    });

    gate.resolve("ok");
    const [r1, r2, rFar] = await Promise.all([
      first.promise,
      duplicate.promise,
      farPrefetch.promise,
    ]);
    expect(r1.status).toBe("completed");
    expect(r2.status).toBe("completed");
    expect(rFar.status).toBe("skipped");
    expect(ocrRuns).toBe(1);
    expect(translateRuns).toBe(1);
    expect(optInQueue.getMetrics().deduplicated).toBe(1);
  });
});
