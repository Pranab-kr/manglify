export const MAX_PREFETCH_NEIGHBORS = 2;

export type PageJobPriority = "visible" | "prefetch";
export type PageJobStatus = "completed" | "skipped" | "aborted" | "failed";

export interface PageSchedulerOptions {
  maxOcrConcurrency?: number | undefined;
  enablePrefetch?: boolean | undefined;
  maxPrefetchNeighbors?: number | undefined;
}

export interface TranslateStageInput<TOcr> {
  ocrResult: TOcr;
  signal: AbortSignal;
  markProviderAccepted: () => void;
}

export interface EnqueuePageJobInput<TOcr, TResult> {
  chapterId: string;
  tabId: string;
  sourceId?: string | undefined;
  pageIndex: number;
  visiblePageIndex?: number | undefined;
  dedupeKey: string;
  priority?: PageJobPriority | undefined;
  contextDependent?: boolean | undefined;
  runOcr: (signal: AbortSignal) => Promise<TOcr>;
  runTranslate: (input: TranslateStageInput<TOcr>) => Promise<TResult>;
  onCommit?: ((result: TResult) => TResult | undefined) | ((result: TResult) => void) | undefined;
}

export interface PageJobOutcome<TResult> {
  jobId: string;
  pageIndex: number;
  status: PageJobStatus;
  deduplicated: boolean;
  providerAccepted: boolean;
  result?: TResult | undefined;
  error?: unknown;
}

export interface PageJobHandle<TResult> {
  jobId: string;
  promise: Promise<PageJobOutcome<TResult>>;
  cancel: (reason?: string) => void;
}

export interface JumpToPageInput {
  chapterId: string;
  tabId: string;
  sourceId?: string | undefined;
  visiblePageIndex: number;
  keepPrefetchWindow?: boolean | undefined;
}

export interface QueueSchedulerMetrics {
  enqueued: number;
  deduplicated: number;
  startedOcr: number;
  completedOcr: number;
  startedTranslation: number;
  providerAcceptedCalls: number;
  completedTranslation: number;
  committedToContext: number;
  skippedBeforeStart: number;
  abortedInFlight: number;
  failed: number;
}

interface InternalJob<TOcr, TResult> {
  jobId: string;
  epoch: number;
  chapterId: string;
  tabId: string;
  sourceId?: string | undefined;
  pageIndex: number;
  dedupeKey: string;
  priority: PageJobPriority;
  contextDependent: boolean;
  seq: number;
  stage: "queued" | "ocr" | "translate-pending" | "translate" | "done";
  ocrResult?: TOcr | undefined;
  abortController: AbortController;
  providerAccepted: boolean;
  runOcr: (signal: AbortSignal) => Promise<TOcr>;
  runTranslate: (input: TranslateStageInput<TOcr>) => Promise<TResult>;
  onCommit?: ((result: TResult) => TResult | undefined) | ((result: TResult) => void) | undefined;
  resolve: (outcome: PageJobOutcome<TResult>) => void;
  promise: Promise<PageJobOutcome<TResult>>;
}

function isAbortError(error: unknown): boolean {
  return error instanceof DOMException
    ? error.name === "AbortError"
    : typeof error === "object" &&
        error !== null &&
        "name" in error &&
        (error as { name?: unknown }).name === "AbortError";
}

function scopeKey(chapterId: string, tabId: string): string {
  return `${chapterId}\u0000${tabId}`;
}

/**
 * Visible-page priority scheduler with bounded parallel OCR, reading-order serialized
 * context-dependent translation, opt-in <= 2 neighbor prefetch, in-flight deduplication,
 * jump/switch cancellation, and separate tracking of provider-accepted calls vs skipped/aborted jobs.
 */
export class BoundedPageQueue<TOcr = unknown, TResult = unknown> {
  private readonly maxOcrConcurrency: number;
  private enablePrefetch: boolean;
  private maxPrefetchNeighbors: number;

  private epoch = 0;
  private seqCounter = 0;
  private jobCounter = 0;
  private activeOcrCount = 0;
  private currentVisiblePageIndex: number | undefined;

  private readonly queuedJobs: InternalJob<TOcr, TResult>[] = [];
  private readonly inFlightJobs = new Map<string, InternalJob<TOcr, TResult>>();
  private readonly activeByDedupeKey = new Map<string, InternalJob<TOcr, TResult>>();
  private readonly pendingTranslations = new Map<string, InternalJob<TOcr, TResult>[]>();
  private readonly activeTranslationJob = new Map<string, InternalJob<TOcr, TResult>>();

  private metrics: QueueSchedulerMetrics = {
    enqueued: 0,
    deduplicated: 0,
    startedOcr: 0,
    completedOcr: 0,
    startedTranslation: 0,
    providerAcceptedCalls: 0,
    completedTranslation: 0,
    committedToContext: 0,
    skippedBeforeStart: 0,
    abortedInFlight: 0,
    failed: 0,
  };

  constructor(options: PageSchedulerOptions = {}) {
    this.maxOcrConcurrency = Math.max(1, Math.floor(options.maxOcrConcurrency ?? 2));
    this.enablePrefetch = Boolean(options.enablePrefetch);
    this.maxPrefetchNeighbors = this.enablePrefetch
      ? Math.max(0, Math.min(MAX_PREFETCH_NEIGHBORS, Math.floor(options.maxPrefetchNeighbors ?? 1)))
      : 0;
  }

  getMetrics(): QueueSchedulerMetrics {
    return { ...this.metrics };
  }

  setPrefetchPolicy(enablePrefetch: boolean, maxPrefetchNeighbors = 1): void {
    this.enablePrefetch = enablePrefetch;
    this.maxPrefetchNeighbors = enablePrefetch
      ? Math.max(0, Math.min(MAX_PREFETCH_NEIGHBORS, Math.floor(maxPrefetchNeighbors)))
      : 0;
  }

  enqueue(input: EnqueuePageJobInput<TOcr, TResult>): PageJobHandle<TResult> {
    const priority: PageJobPriority = input.priority ?? "visible";
    const visiblePageIndex =
      input.visiblePageIndex ??
      (priority === "visible" ? input.pageIndex : this.currentVisiblePageIndex);

    if (input.visiblePageIndex !== undefined) {
      this.currentVisiblePageIndex = input.visiblePageIndex;
    } else if (priority === "visible") {
      this.currentVisiblePageIndex = input.pageIndex;
    }

    if (priority === "prefetch") {
      const distance =
        visiblePageIndex !== undefined
          ? Math.abs(input.pageIndex - visiblePageIndex)
          : Number.POSITIVE_INFINITY;
      if (
        !this.enablePrefetch ||
        this.maxPrefetchNeighbors <= 0 ||
        distance === 0 ||
        distance > this.maxPrefetchNeighbors
      ) {
        this.metrics.skippedBeforeStart += 1;
        const jobId = `job-skip-${++this.jobCounter}`;
        return {
          jobId,
          promise: Promise.resolve({
            jobId,
            pageIndex: input.pageIndex,
            status: "skipped",
            deduplicated: false,
            providerAccepted: false,
          }),
          cancel: () => {},
        };
      }
    }

    const existing = this.activeByDedupeKey.get(input.dedupeKey);
    if (existing && existing.epoch === this.epoch && existing.stage !== "done") {
      this.metrics.deduplicated += 1;
      if (priority === "visible" && existing.priority === "prefetch") {
        existing.priority = "visible";
      }
      return {
        jobId: existing.jobId,
        promise: existing.promise.then((outcome) => ({
          ...outcome,
          deduplicated: true,
        })),
        cancel: (reason?: string) => this.cancelJob(existing.jobId, reason),
      };
    }

    const jobId = `job-${++this.jobCounter}`;
    let resolveFn!: (outcome: PageJobOutcome<TResult>) => void;
    const promise = new Promise<PageJobOutcome<TResult>>((res) => {
      resolveFn = res;
    });

    const job: InternalJob<TOcr, TResult> = {
      jobId,
      epoch: this.epoch,
      chapterId: input.chapterId,
      tabId: input.tabId,
      ...(input.sourceId !== undefined ? { sourceId: input.sourceId } : {}),
      pageIndex: input.pageIndex,
      dedupeKey: input.dedupeKey,
      priority,
      contextDependent: input.contextDependent ?? true,
      seq: ++this.seqCounter,
      stage: "queued",
      abortController: new AbortController(),
      providerAccepted: false,
      runOcr: input.runOcr,
      runTranslate: input.runTranslate,
      onCommit: input.onCommit,
      resolve: resolveFn,
      promise,
    };

    this.metrics.enqueued += 1;
    this.queuedJobs.push(job);
    this.activeByDedupeKey.set(job.dedupeKey, job);
    this.pumpQueue();

    return {
      jobId,
      promise,
      cancel: (reason?: string) => this.cancelJob(jobId, reason),
    };
  }

  jumpToPage(input: JumpToPageInput): void {
    this.epoch += 1;
    this.currentVisiblePageIndex = input.visiblePageIndex;

    const keepWindow =
      input.keepPrefetchWindow && this.enablePrefetch ? this.maxPrefetchNeighbors : 0;

    const remaining: InternalJob<TOcr, TResult>[] = [];
    for (const job of this.queuedJobs) {
      const sameScope =
        job.chapterId === input.chapterId &&
        job.tabId === input.tabId &&
        (input.sourceId === undefined ||
          job.sourceId === undefined ||
          job.sourceId === input.sourceId);
      const keepPage =
        sameScope &&
        (job.pageIndex === input.visiblePageIndex ||
          (keepWindow > 0 && Math.abs(job.pageIndex - input.visiblePageIndex) <= keepWindow));
      if (keepPage) {
        job.epoch = this.epoch;
        remaining.push(job);
      } else {
        this.finalizeSkipped(job);
      }
    }
    this.queuedJobs.length = 0;
    this.queuedJobs.push(...remaining);

    for (const job of this.inFlightJobs.values()) {
      const sameScope =
        job.chapterId === input.chapterId &&
        job.tabId === input.tabId &&
        (input.sourceId === undefined ||
          job.sourceId === undefined ||
          job.sourceId === input.sourceId);
      const keepPage = sameScope && job.pageIndex === input.visiblePageIndex;
      if (!keepPage) {
        job.abortController.abort(new DOMException("Superseded by navigation jump", "AbortError"));
        this.releaseSupersededTranslationLock(job);
        this.evictPendingTranslationIfAbortable(job);
      } else {
        job.epoch = this.epoch;
      }
    }

    this.pumpQueue();
    this.pumpAllTranslations();
  }

  switchChapter(): void {
    this.currentVisiblePageIndex = undefined;
    this.cancelAll("Chapter or source switched");
  }

  changeSource(): void {
    this.currentVisiblePageIndex = undefined;
    this.cancelAll("Source changed");
  }

  cancelAll(reason = "Cancelled"): void {
    this.epoch += 1;
    const queuedCopy = [...this.queuedJobs];
    this.queuedJobs.length = 0;
    for (const job of queuedCopy) {
      this.finalizeSkipped(job);
    }
    for (const job of this.inFlightJobs.values()) {
      job.abortController.abort(new DOMException(reason, "AbortError"));
      this.releaseSupersededTranslationLock(job);
      this.evictPendingTranslationIfAbortable(job);
    }
  }

  cancelJob(jobId: string, reason = "Cancelled"): void {
    const queuedIdx = this.queuedJobs.findIndex((j) => j.jobId === jobId);
    if (queuedIdx >= 0) {
      const [job] = this.queuedJobs.splice(queuedIdx, 1);
      if (job) {
        this.finalizeSkipped(job);
        this.pumpTranslations(scopeKey(job.chapterId, job.tabId));
      }
      return;
    }
    const running = this.inFlightJobs.get(jobId);
    if (running) {
      running.abortController.abort(new DOMException(reason, "AbortError"));
      this.releaseSupersededTranslationLock(running);
      this.evictPendingTranslationIfAbortable(running);
      this.pumpTranslations(scopeKey(running.chapterId, running.tabId));
    }
  }

  private releaseSupersededTranslationLock(job: InternalJob<TOcr, TResult>): void {
    const key = scopeKey(job.chapterId, job.tabId);
    if (this.activeTranslationJob.get(key)?.jobId === job.jobId) {
      this.activeTranslationJob.delete(key);
    }
  }

  private evictPendingTranslationIfAbortable(job: InternalJob<TOcr, TResult>): void {
    if (job.stage !== "translate-pending") {
      return;
    }
    const key = scopeKey(job.chapterId, job.tabId);
    const list = this.pendingTranslations.get(key);
    if (!list) {
      return;
    }
    const idx = list.findIndex((j) => j.jobId === job.jobId);
    if (idx >= 0) {
      list.splice(idx, 1);
      if (list.length === 0) {
        this.pendingTranslations.delete(key);
      }
      this.finishJob(job, "aborted");
    }
  }

  private finalizeSkipped(job: InternalJob<TOcr, TResult>): void {
    job.stage = "done";
    if (this.activeByDedupeKey.get(job.dedupeKey)?.jobId === job.jobId) {
      this.activeByDedupeKey.delete(job.dedupeKey);
    }
    this.metrics.skippedBeforeStart += 1;
    job.resolve({
      jobId: job.jobId,
      pageIndex: job.pageIndex,
      status: "skipped",
      deduplicated: false,
      providerAccepted: false,
    });
  }

  private pickNextQueuedIndex(): number {
    let bestIdx = -1;
    for (let i = 0; i < this.queuedJobs.length; i += 1) {
      const candidate = this.queuedJobs[i];
      if (!candidate) continue;
      if (bestIdx === -1) {
        bestIdx = i;
        continue;
      }
      const best = this.queuedJobs[bestIdx];
      if (!best) {
        bestIdx = i;
        continue;
      }
      if (candidate.priority !== best.priority) {
        if (candidate.priority === "visible") {
          bestIdx = i;
        }
        continue;
      }
      if (this.currentVisiblePageIndex !== undefined) {
        const candDist = Math.abs(candidate.pageIndex - this.currentVisiblePageIndex);
        const bestDist = Math.abs(best.pageIndex - this.currentVisiblePageIndex);
        if (candDist !== bestDist) {
          if (candDist < bestDist) {
            bestIdx = i;
          }
          continue;
        }
      }
      if (candidate.pageIndex !== best.pageIndex) {
        if (candidate.pageIndex < best.pageIndex) {
          bestIdx = i;
        }
        continue;
      }
      if (candidate.seq < best.seq) {
        bestIdx = i;
      }
    }
    return bestIdx;
  }

  private pumpQueue(): void {
    while (this.activeOcrCount < this.maxOcrConcurrency && this.queuedJobs.length > 0) {
      const nextIdx = this.pickNextQueuedIndex();
      if (nextIdx < 0) {
        break;
      }
      const [job] = this.queuedJobs.splice(nextIdx, 1);
      if (!job) {
        break;
      }
      if (job.abortController.signal.aborted || job.epoch !== this.epoch) {
        this.finalizeSkipped(job);
        continue;
      }
      void this.executeOcrStage(job);
    }
  }

  private isJobSuperseded(job: InternalJob<TOcr, TResult>): boolean {
    return job.abortController.signal.aborted || job.epoch !== this.epoch;
  }

  private hasEarlierOcrOrQueuedDependency(
    chapterId: string,
    tabId: string,
    targetPageIndex: number,
  ): boolean {
    for (const queued of this.queuedJobs) {
      if (
        queued.chapterId === chapterId &&
        queued.tabId === tabId &&
        queued.epoch === this.epoch &&
        queued.contextDependent &&
        queued.pageIndex < targetPageIndex
      ) {
        return true;
      }
    }
    for (const running of this.inFlightJobs.values()) {
      if (
        running.chapterId === chapterId &&
        running.tabId === tabId &&
        running.epoch === this.epoch &&
        running.contextDependent &&
        running.stage === "ocr" &&
        running.pageIndex < targetPageIndex
      ) {
        return true;
      }
    }
    return false;
  }

  private async executeOcrStage(job: InternalJob<TOcr, TResult>): Promise<void> {
    this.inFlightJobs.set(job.jobId, job);
    job.stage = "ocr";
    this.activeOcrCount += 1;
    this.metrics.startedOcr += 1;

    try {
      const ocrResult = await job.runOcr(job.abortController.signal);
      this.metrics.completedOcr += 1;
      job.ocrResult = ocrResult;
    } catch (error) {
      this.activeOcrCount -= 1;
      this.finishJob(
        job,
        isAbortError(error) || this.isJobSuperseded(job) ? "aborted" : "failed",
        undefined,
        error,
      );
      this.pumpQueue();
      this.pumpTranslations(scopeKey(job.chapterId, job.tabId));
      return;
    }

    this.activeOcrCount -= 1;
    this.pumpQueue();

    if (this.isJobSuperseded(job)) {
      this.finishJob(job, "aborted");
      this.pumpTranslations(scopeKey(job.chapterId, job.tabId));
      return;
    }

    if (!job.contextDependent) {
      void this.runTranslationStage(job);
      return;
    }

    job.stage = "translate-pending";
    const key = scopeKey(job.chapterId, job.tabId);
    const list = this.pendingTranslations.get(key) ?? [];
    list.push(job);
    list.sort((a, b) => a.pageIndex - b.pageIndex || a.seq - b.seq);
    this.pendingTranslations.set(key, list);
    this.pumpTranslations(key);
  }

  private pumpAllTranslations(): void {
    for (const key of [...this.pendingTranslations.keys()]) {
      this.pumpTranslations(key);
    }
  }

  private pumpTranslations(key: string): void {
    const activeJob = this.activeTranslationJob.get(key);
    if (activeJob && !this.isJobSuperseded(activeJob) && activeJob.stage !== "done") {
      return;
    }
    const list = this.pendingTranslations.get(key);
    if (!list || list.length === 0) {
      this.pendingTranslations.delete(key);
      return;
    }

    // Drop any superseded jobs at head before dispatching.
    while (list.length > 0) {
      const head = list[0];
      if (!head) {
        list.shift();
        continue;
      }
      if (this.isJobSuperseded(head)) {
        list.shift();
        this.finishJob(head, "aborted");
        continue;
      }
      if (this.hasEarlierOcrOrQueuedDependency(head.chapterId, head.tabId, head.pageIndex)) {
        return;
      }
      list.shift();
      if (list.length === 0) {
        this.pendingTranslations.delete(key);
      }
      this.activeTranslationJob.set(key, head);
      void this.runTranslationStage(head).finally(() => {
        if (this.activeTranslationJob.get(key)?.jobId === head.jobId) {
          this.activeTranslationJob.delete(key);
        }
        this.pumpTranslations(key);
      });
      return;
    }

    this.pendingTranslations.delete(key);
  }

  private async runTranslationStage(job: InternalJob<TOcr, TResult>): Promise<void> {
    if (this.isJobSuperseded(job)) {
      this.finishJob(job, "aborted");
      return;
    }
    job.stage = "translate";
    this.metrics.startedTranslation += 1;
    try {
      const result = await job.runTranslate({
        ocrResult: job.ocrResult as TOcr,
        signal: job.abortController.signal,
        markProviderAccepted: () => {
          if (!job.providerAccepted) {
            job.providerAccepted = true;
            this.metrics.providerAcceptedCalls += 1;
          }
        },
      });
      this.metrics.completedTranslation += 1;

      if (this.isJobSuperseded(job)) {
        this.finishJob(job, "aborted");
        return;
      }

      const committed = job.onCommit ? (job.onCommit(result) ?? result) : result;
      this.metrics.committedToContext += 1;
      this.finishJob(job, "completed", committed);
    } catch (error) {
      this.finishJob(
        job,
        isAbortError(error) || this.isJobSuperseded(job) ? "aborted" : "failed",
        undefined,
        error,
      );
    }
  }

  private finishJob(
    job: InternalJob<TOcr, TResult>,
    status: Exclude<PageJobStatus, "skipped">,
    result?: TResult,
    error?: unknown,
  ): void {
    job.stage = "done";
    this.inFlightJobs.delete(job.jobId);
    if (this.activeByDedupeKey.get(job.dedupeKey)?.jobId === job.jobId) {
      this.activeByDedupeKey.delete(job.dedupeKey);
    }
    if (status === "aborted") {
      this.metrics.abortedInFlight += 1;
    } else if (status === "failed") {
      this.metrics.failed += 1;
    }
    job.resolve({
      jobId: job.jobId,
      pageIndex: job.pageIndex,
      status,
      deduplicated: false,
      providerAccepted: job.providerAccepted,
      ...(result !== undefined ? { result } : {}),
      ...(error !== undefined ? { error } : {}),
    });
  }
}
