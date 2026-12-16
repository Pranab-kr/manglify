import { readTheme, themeChanged } from "../../src/theme.js";
import "../../src/overlay.css";
import type { Box, Cleaning, ReadingDirection, SourceLanguage } from "@manglify/shared/contracts";
import { DEFAULT_SFX_PREFERENCE, type SfxPreference } from "@manglify/shared/layout";
import type { PageJobProgress, PageRegionResult } from "@manglify/shared/pipeline";
import { createRoot, type Root } from "react-dom/client";
import { browser } from "wxt/browser";
import { defineContentScript } from "wxt/utils/define-content-script";
import { sendExtensionMessage } from "../../src/browser-adapter.js";
import {
  bytesToBase64,
  captureElementPixels,
  mapVisibleCaptureBoxToSource,
} from "../../src/capture.js";
import {
  type ChapterProgressSummary,
  mountOverlayShadowDom,
  type OverlayControllerProps,
  type OverlayErrorNotice,
  type OverlayPageEntry,
  type VisibleCapturePreviewData,
} from "../../src/overlay.js";
import type {
  ActiveTabSession,
  ChromeTranslateDocumentRequest,
  ChromeTranslateDocumentResponse,
  ExtensionResponse,
  RegisteredImageDescriptor,
  SanitizedJobMetadata,
  TranslationScope,
} from "../../src/protocol.js";
import {
  computeChapterProgressSummary,
  computeElementContentRect,
  isDescriptorVisible,
  ReaderScanner,
  selectNextAutoScrollTarget,
  selectNextChapterTargets,
  selectViewportReaderTargets,
} from "../../src/scanner.js";
import {
  type ChromeSupportedSourceLang,
  inferChromeSourceLanguage,
  runChromeTranslatorSample,
  translateLinesWithChromeBuiltin,
} from "../../src/translator.js";

interface ContentRuntimeGlobal {
  __manglifyContentActive?: {
    destroy: () => void;
    applyActivation: (payload: {
      session: ActiveTabSession;
      scope?: TranslationScope | undefined;
      openInspect?: boolean | undefined;
      autoTranslate?: boolean | undefined;
    }) => void;
  };
}

export default defineContentScript({
  registration: "runtime",
  matches: [],
  cssInjectionMode: "manual",
  async main() {
    const winGlobal = window as unknown as ContentRuntimeGlobal;
    if (winGlobal.__manglifyContentActive) {
      return;
    }

    const origin = window.location.origin;
    const bootstrapRes = await sendExtensionMessage({
      type: "content:bootstrap",
      origin,
    });
    if (!bootstrapRes.ok || bootstrapRes.kind !== "tabState") {
      return;
    }

    let currentSession: ActiveTabSession = bootstrapRes.session;
    let currentDocumentUrl = `${window.location.origin}${window.location.pathname}${window.location.search}`;
    const initialIntent = currentSession.pendingIntent;
    let lastAutoTranslatedGen = initialIntent?.autoTranslate ? currentSession.generation : -1;
    let sourceLang: SourceLanguage = bootstrapRes.sitePreference.sourceLang;
    let readingDirection: ReadingDirection = bootstrapRes.sitePreference.readingDirection;
    let cleaning: Cleaning = bootstrapRes.sitePreference.cleaning;
    let sfxPreference: SfxPreference =
      bootstrapRes.sitePreference.sfxPreference ??
      (bootstrapRes.sitePreference.showSfx ? "caption" : DEFAULT_SFX_PREFERENCE);
    let showSfx = sfxPreference !== "preserve";
    let fabPosition = bootstrapRes.sitePreference.fabPosition;
    let scope: TranslationScope = initialIntent?.scope ?? "page";
    let lastNonRegionScope: "page" | "chapter" = scope === "region" ? "chapter" : scope;
    let compareOriginal = false;
    let inspectMode = initialIntent?.openInspect ?? false;
    let drawerOpen = true;
    let autoScrollTranslate = Boolean(initialIntent?.autoTranslate && scope !== "region");
    let manualSelection: Box = { x: 0.12, y: 0.12, width: 0.5, height: 0.35 };
    let progress: PageJobProgress | null = null;
    let errorNotice: OverlayErrorNotice | null = null;
    let visibleCapturePreview: VisibleCapturePreviewData | null = null;
    let interruptedJobs: SanitizedJobMetadata[] = bootstrapRes.interruptedJobs;
    let latestDescriptors: RegisteredImageDescriptor[] = [];
    const resultsBySourceId = new Map<
      string,
      { generation: number; completed: boolean; regions: PageRegionResult[] }
    >();
    const failedSourceIds = new Set<string>();
    const retryCountsBySourceId = new Map<string, number>();
    const retryTimersBySourceId = new Map<string, ReturnType<typeof setTimeout>>();
    const waitingDecodeSourceIds = new Set<string>();
    const decodeTimersBySourceId = new Map<string, ReturnType<typeof setTimeout>>();
    const editRevisions = new Map<string, number>();
    const inFlightSourceIds = new Set<string>();
    const MAX_CONCURRENT_CHAPTER_PANELS = 6;
    const MAX_VISIBLE_FAST_LANE_EXTRA = 3;
    const MAX_TRANSIENT_PANEL_RETRIES = 2;
    let sessionDetectedLang: "ja" | "ko" | "zh" | null = null;
    let runToken = 0;
    let chapterCancelled = false;
    let chapterPausedMessage: string | undefined;
    let contextInvalidated = false;
    let lastRegisterPromise: Promise<unknown> = Promise.resolve();
    let scrollDebounceTimer: ReturnType<typeof setTimeout> | null = null;
    let chapterWatchdogTimer: ReturnType<typeof setTimeout> | null = null;
    let destroyed = false;

    // Call runtime.getURL with the exact web_accessible_resources path so Chrome MV3
    // returns the dynamic URL when use_dynamic_url: true is enabled.
    const getRuntimeUrl = browser.runtime.getURL as (path: string) => string;
    const stylesheetUrl = getRuntimeUrl("content-scripts/content.css");
    const mounted = mountOverlayShadowDom({ stylesheetUrl });
    // Only request appearance. Other local storage changes can contain credentials.
    const refreshTheme = () => {
      void readTheme().then((theme) => {
        mounted.mountNode.dataset.theme = theme;
      });
    };
    refreshTheme();
    const reactRoot: Root = createRoot(mounted.mountNode);

    let scanner!: ReaderScanner;

    function clearPendingRetryTimers(): void {
      for (const timer of retryTimersBySourceId.values()) {
        clearTimeout(timer);
      }
      retryTimersBySourceId.clear();
      for (const timer of decodeTimersBySourceId.values()) {
        clearTimeout(timer);
      }
      decodeTimersBySourceId.clear();
      waitingDecodeSourceIds.clear();
      if (chapterWatchdogTimer !== null) {
        clearTimeout(chapterWatchdogTimer);
        chapterWatchdogTimer = null;
      }
    }

    function scheduleDecodeWakeup(targetId: string, el: HTMLElement | undefined): void {
      if (destroyed || contextInvalidated) return;
      waitingDecodeSourceIds.add(targetId);
      const wake = (): void => {
        const existing = decodeTimersBySourceId.get(targetId);
        if (existing) {
          clearTimeout(existing);
          decodeTimersBySourceId.delete(targetId);
        }
        if (!waitingDecodeSourceIds.delete(targetId)) return;
        if (destroyed || contextInvalidated || !autoScrollTranslate || scope === "region") return;
        scanner.scanNow();
        pumpChapterQueue();
      };
      if (el instanceof HTMLImageElement) {
        el.addEventListener("load", wake, { once: true });
      }
      if (!decodeTimersBySourceId.has(targetId)) {
        const timer = setTimeout(wake, 600);
        decodeTimersBySourceId.set(targetId, timer);
      }
    }

    function armChapterWatchdog(): void {
      if (chapterWatchdogTimer !== null) {
        clearTimeout(chapterWatchdogTimer);
        chapterWatchdogTimer = null;
      }
      if (destroyed || contextInvalidated || !autoScrollTranslate || scope !== "chapter") {
        return;
      }
      const translatedIds = getTranslatedIdsForCurrentGen();
      const hasRemaining = latestDescriptors.some(
        (d) => !translatedIds.has(d.id) && !failedSourceIds.has(d.id),
      );
      if (!hasRemaining || inFlightSourceIds.size > 0) {
        return;
      }
      chapterWatchdogTimer = setTimeout(() => {
        chapterWatchdogTimer = null;
        if (destroyed || contextInvalidated || !autoScrollTranslate || scope !== "chapter") {
          return;
        }
        scanner.scanNow();
        pumpChapterQueue();
      }, 900);
    }

    function buildPages(): OverlayPageEntry[] {
      const entries: OverlayPageEntry[] = [];
      for (const desc of latestDescriptors) {
        const el = scanner.getElementById(desc.id);
        if (!el) continue;
        const stored = resultsBySourceId.get(desc.id);
        const liveW =
          el instanceof HTMLImageElement && el.naturalWidth > 0
            ? el.naturalWidth
            : desc.naturalWidth || desc.width;
        const liveH =
          el instanceof HTMLImageElement && el.naturalHeight > 0
            ? el.naturalHeight
            : desc.naturalHeight || desc.height;
        entries.push({
          sourceId: desc.id,
          generation: currentSession.generation,
          element: el,
          sourceSize: {
            width: Math.max(1, liveW),
            height: Math.max(1, liveH),
          },
          regions: stored && stored.generation === currentSession.generation ? stored.regions : [],
        });
      }
      return entries;
    }

    const BLOCKING_AUTO_SCROLL_CODES = new Set([
      "context_invalidated",
      "cdn_permission_denied",
      "worker_blocked",
      "provider_blocked",
      "unauthorized",
      "auth",
      "rate_limit",
      "model_not_found",
      "invalid_request",
      "chrome_translator_unsupported",
      "chrome_translator_unavailable",
      "chrome_pack_download_required",
      "chrome_download_failed",
      "policy_denied",
      "consent_required",
      "tab_not_activated",
      "stale_generation",
      "stale_session",
    ]);

    function handleContextInvalidated(message?: string): void {
      if (contextInvalidated) return;
      contextInvalidated = true;
      autoScrollTranslate = false;
      runToken += 1;
      inFlightSourceIds.clear();
      clearPendingRetryTimers();
      if (scrollDebounceTimer !== null) {
        clearTimeout(scrollDebounceTimer);
        scrollDebounceTimer = null;
      }
      scanner?.destroy();
      errorNotice = {
        code: "context_invalidated",
        message: message ?? "Manglify was updated or reloaded. Refresh this tab to continue.",
      };
      chapterPausedMessage = errorNotice.message;
      render();
    }

    function getTranslatedIdsForCurrentGen(): Set<string> {
      const ids = new Set<string>();
      for (const [id, entry] of resultsBySourceId.entries()) {
        if (entry.generation === currentSession.generation && entry.completed) {
          ids.add(id);
        }
      }
      return ids;
    }

    let inFlightResyncPromise: Promise<boolean> | null = null;

    async function resyncSessionForCurrentPage(): Promise<boolean> {
      if (destroyed || contextInvalidated) return false;
      if (inFlightResyncPromise) {
        return await inFlightResyncPromise;
      }
      inFlightResyncPromise = (async () => {
        const res = await sendExtensionMessage({
          type: "content:bootstrap",
          origin: window.location.origin,
        });
        if (!res.ok) {
          if (res.code === "context_invalidated") {
            handleContextInvalidated(res.message);
          }
          return false;
        }
        if (res.kind !== "tabState") return false;
        const nextDocUrl = `${window.location.origin}${window.location.pathname}${window.location.search}`;
        const sameDocument = nextDocUrl === currentDocumentUrl;
        currentDocumentUrl = nextDocUrl;
        currentSession = res.session;
        if (sameDocument) {
          // Keep already-translated panels visible on the same page after a session resync
          for (const [id, entry] of resultsBySourceId.entries()) {
            resultsBySourceId.set(id, {
              ...entry,
              generation: currentSession.generation,
            });
          }
        } else {
          resultsBySourceId.clear();
          sessionDetectedLang = null;
        }
        scanner.scanNow();
        await lastRegisterPromise;
        render();
        return true;
      })();
      try {
        return await inFlightResyncPromise;
      } finally {
        inFlightResyncPromise = null;
      }
    }

    function computeChapterProgress(): ChapterProgressSummary | null {
      const summary = computeChapterProgressSummary({
        descriptors: latestDescriptors,
        completedIds: getTranslatedIdsForCurrentGen(),
        failedIds: failedSourceIds,
        inFlightIds: inFlightSourceIds,
        autoScrollTranslate,
        scope,
        chapterCancelled,
        chapterPausedMessage,
      });
      if (!summary) return null;
      const emptyPanels = latestDescriptors.flatMap(({ id }, index) => {
        const result = resultsBySourceId.get(id);
        return result?.generation === currentSession.generation &&
          result.completed &&
          !failedSourceIds.has(id) &&
          result.regions.length === 0
          ? [{ sourceId: id, number: index + 1 }]
          : [];
      });
      return { ...summary, emptyPanels };
    }

    async function translateTarget(
      target: RegisteredImageDescriptor,
      options: {
        manual: boolean;
        token: number;
        priority?: "visible" | "background" | undefined;
        cropBoundsOverride?: Box | undefined;
      },
    ): Promise<"completed" | "failed" | "blocked" | "cancelled" | "skipped"> {
      if (destroyed || contextInvalidated || options.token !== runToken) return "cancelled";
      if (inFlightSourceIds.has(target.id)) return "skipped";
      const el = scanner.getElementById(target.id);
      if (!el) return "skipped";

      // If a lazy-loaded same-origin image hasn't decoded yet during background scanning, wait for load
      if (
        !options.manual &&
        el instanceof HTMLImageElement &&
        el.naturalWidth === 0 &&
        target.sameOrigin
      ) {
        return "skipped";
      }

      const requestScope = scope;
      const effectiveCropBounds =
        options.cropBoundsOverride ?? (requestScope === "region" ? manualSelection : undefined);
      const targetW = Math.max(1, target.naturalWidth || target.width);
      const targetH = Math.max(1, target.naturalHeight || target.height);
      const effectiveReadingDirection: ReadingDirection =
        readingDirection === "rtl" && (targetH / targetW >= 1.75 || latestDescriptors.length >= 4)
          ? "vertical-strip"
          : readingDirection;

      inFlightSourceIds.add(target.id);
      progress = {
        sourceId: target.id,
        generation: currentSession.generation,
        stage: "recognizing",
        totalRegions: 0,
        completedRegions: 0,
        failedRegions: 0,
      };
      render();

      try {
        // Ensure latest scanned descriptors are registered in the background before starting OCR
        await lastRegisterPromise;
        if (destroyed || contextInvalidated || options.token !== runToken) {
          return "cancelled";
        }

        const captureRes = await captureElementPixels(el, {
          pageOrigin: origin,
          expectedUrl: target.url,
          cropBounds: effectiveCropBounds,
        });
        if (destroyed || contextInvalidated || options.token !== runToken) {
          return "cancelled";
        }

        // For cross-origin lazy images that haven't decoded in the DOM yet, let the background
        // CDN fetcher download the registered URL directly instead of failing on naturalWidth=0.
        const useBackgroundCdnFallback =
          captureRes.status === "unsupported" &&
          !target.sameOrigin &&
          (target.url.startsWith("http://") || target.url.startsWith("https://"));

        if (
          !useBackgroundCdnFallback &&
          (captureRes.status === "restricted_tainted" || captureRes.status === "unsupported")
        ) {
          if (
            !options.manual &&
            el instanceof HTMLImageElement &&
            captureRes.status === "unsupported"
          ) {
            return "skipped";
          }
          errorNotice = { code: captureRes.status, message: captureRes.message };
          progress = {
            sourceId: target.id,
            generation: currentSession.generation,
            stage: "failed",
            totalRegions: 0,
            completedRegions: 0,
            failedRegions: 0,
            message: captureRes.message,
          };
          failedSourceIds.add(target.id);
          render();
          return "failed";
        }

        const effectiveSourceLang: SourceLanguage =
          sourceLang === "auto" && sessionDetectedLang !== null ? sessionDetectedLang : sourceLang;
        const effectivePriority: "visible" | "background" =
          options.priority ??
          (options.manual || isDescriptorVisible(target, el) ? "visible" : "background");

        const buildStartTranslationMessage = () => ({
          type: "content:startTranslation" as const,
          generation: currentSession.generation,
          scope: effectiveCropBounds ? ("region" as const) : requestScope,
          imageId: target.id,
          ...(captureRes.status === "captured"
            ? {
                localPixels: {
                  base64: bytesToBase64(captureRes.bytes),
                  mimeType: captureRes.mimeType,
                  width: captureRes.sourceWidth,
                  height: captureRes.sourceHeight,
                },
                cropBoundsInSource: effectiveCropBounds ? captureRes.boundsInSource : undefined,
              }
            : {
                cropBoundsInSource: effectiveCropBounds,
              }),
          sourceLang: effectiveSourceLang,
          readingDirection: effectiveReadingDirection,
          cleaning,
          priority: effectivePriority,
        });

        let res = await sendExtensionMessage(buildStartTranslationMessage());
        if (
          !res.ok &&
          (res.code === "stale_generation" || res.code === "stale_session") &&
          !destroyed &&
          !contextInvalidated &&
          options.token === runToken
        ) {
          const resynced = await resyncSessionForCurrentPage();
          if (resynced && !destroyed && !contextInvalidated && options.token === runToken) {
            res = await sendExtensionMessage(buildStartTranslationMessage());
          }
        }

        if (!res.ok && res.code === "context_invalidated") {
          handleContextInvalidated(res.message);
          return "blocked";
        }

        if (destroyed || contextInvalidated || options.token !== runToken) {
          return "cancelled";
        }

        const cdnHint =
          captureRes.status === "needs_background_cdn"
            ? captureRes.origin
            : !target.sameOrigin
              ? target.origin
              : undefined;
        handleJobResponse(res, target.id, cdnHint, effectiveCropBounds);

        if (effectiveCropBounds) {
          // A failed manual request must not invalidate an earlier chapter result.
          if (
            !res.ok ||
            res.kind !== "jobResult" ||
            res.result.status !== "completed" ||
            res.result.error ||
            !res.result.regions.length ||
            res.result.regions.some((r) => r.status === "failed")
          )
            return "failed";
        }
        if (!res.ok) {
          if (BLOCKING_AUTO_SCROLL_CODES.has(res.code)) {
            autoScrollTranslate = false;
            chapterPausedMessage = res.message;
            failedSourceIds.add(target.id);
            render();
            return "blocked";
          }
          failedSourceIds.add(target.id);
          return "failed";
        }
        if (res.kind === "jobResult") {
          if (res.result.status === "cancelled" || res.result.stale) {
            return "cancelled";
          }
          if (res.result.error && BLOCKING_AUTO_SCROLL_CODES.has(res.result.error.code)) {
            autoScrollTranslate = false;
            chapterPausedMessage = res.result.error.message;
            failedSourceIds.add(target.id);
            render();
            return "blocked";
          }
          const hasFailedRegion = res.result.regions.some((r) => r.status === "failed");
          if (res.result.status === "failed" || res.result.error || hasFailedRegion) {
            failedSourceIds.add(target.id);
            return "failed";
          }
        }
        failedSourceIds.delete(target.id);
        retryCountsBySourceId.delete(target.id);
        return "completed";
      } finally {
        if (options.token === runToken) {
          inFlightSourceIds.delete(target.id);
        }
        if (!destroyed && !contextInvalidated) {
          render();
        }
      }
    }

    function pumpChapterQueue(): void {
      if (destroyed || contextInvalidated || !autoScrollTranslate || scope === "region") {
        return;
      }
      const baseLimit = scope === "chapter" ? MAX_CONCURRENT_CHAPTER_PANELS : 1;
      const availableSlots = baseLimit - inFlightSourceIds.size;
      const translatedIds = getTranslatedIdsForCurrentGen();
      const busyIds =
        waitingDecodeSourceIds.size > 0
          ? new Set([...inFlightSourceIds, ...waitingDecodeSourceIds])
          : inFlightSourceIds;

      let targets: RegisteredImageDescriptor[] = [];
      if (scope === "chapter") {
        if (availableSlots > 0) {
          targets = selectNextChapterTargets(
            latestDescriptors,
            (id) => scanner.getElementById(id),
            {
              translatedIds,
              failedIds: failedSourceIds,
              inFlightIds: busyIds,
            },
            undefined,
            availableSlots,
          );
        } else if (inFlightSourceIds.size < baseLimit + MAX_VISIBLE_FAST_LANE_EXTRA) {
          // Fast-lane: if user scrolled onto untranslated visible panels while background
          // panels are in flight, start translating the visible panel immediately.
          const fastLaneSlots = baseLimit + MAX_VISIBLE_FAST_LANE_EXTRA - inFlightSourceIds.size;
          targets = selectNextChapterTargets(
            latestDescriptors,
            (id) => scanner.getElementById(id),
            {
              translatedIds,
              failedIds: failedSourceIds,
              inFlightIds: busyIds,
            },
            undefined,
            fastLaneSlots,
          ).filter((desc) => isDescriptorVisible(desc, scanner.getElementById(desc.id)));
        }
      } else if (availableSlots > 0) {
        const one = selectNextAutoScrollTarget(
          latestDescriptors,
          (id) => scanner.getElementById(id),
          {
            translatedIds,
            failedIds: failedSourceIds,
            inFlightIds: busyIds,
          },
        );
        if (one) {
          targets = [one];
        }
      }

      if (targets.length === 0) {
        armChapterWatchdog();
        render();
        return;
      }

      const token = runToken;
      for (const target of targets) {
        const visibleNow = isDescriptorVisible(target, scanner.getElementById(target.id));
        void translateTarget(target, {
          manual: false,
          token,
          priority: visibleNow ? "visible" : "background",
        }).then((outcome) => {
          if (
            destroyed ||
            contextInvalidated ||
            token !== runToken ||
            outcome === "blocked" ||
            outcome === "cancelled"
          ) {
            return;
          }
          if (outcome === "skipped") {
            // Lazy image still decoding: hold briefly, keep pumping ready panels, and wake on load
            scheduleDecodeWakeup(target.id, scanner.getElementById(target.id));
            pumpChapterQueue();
            return;
          }
          if (outcome === "failed") {
            const attempts = (retryCountsBySourceId.get(target.id) ?? 0) + 1;
            if (attempts <= MAX_TRANSIENT_PANEL_RETRIES && !retryTimersBySourceId.has(target.id)) {
              retryCountsBySourceId.set(target.id, attempts);
              const timer = setTimeout(() => {
                retryTimersBySourceId.delete(target.id);
                if (destroyed || contextInvalidated || token !== runToken || !autoScrollTranslate) {
                  return;
                }
                failedSourceIds.delete(target.id);
                pumpChapterQueue();
              }, attempts * 1500);
              retryTimersBySourceId.set(target.id, timer);
            }
          }
          pumpChapterQueue();
        });
      }
    }

    function scheduleAutoScrollPump(delayMs = 150, rescanDom = false): void {
      if (destroyed || contextInvalidated || !autoScrollTranslate || scope === "region") {
        return;
      }
      if (scrollDebounceTimer !== null) {
        clearTimeout(scrollDebounceTimer);
      }
      scrollDebounceTimer = setTimeout(() => {
        scrollDebounceTimer = null;
        if (rescanDom) {
          scanner.scanNow();
        }
        pumpChapterQueue();
      }, delayMs);
    }

    async function runTranslate(): Promise<void> {
      if (destroyed || contextInvalidated) return;
      const hadStaleSession =
        errorNotice?.code === "stale_generation" ||
        errorNotice?.code === "stale_session" ||
        errorNotice?.code === "tab_not_activated";
      errorNotice = null;
      chapterCancelled = false;
      chapterPausedMessage = undefined;
      if (hadStaleSession) {
        await resyncSessionForCurrentPage();
        if (destroyed || contextInvalidated) return;
      }
      const token = ++runToken;
      inFlightSourceIds.clear();

      if (scope === "chapter" || scope === "page") {
        autoScrollTranslate = true;
      } else {
        autoScrollTranslate = false;
      }

      const visibleTargets =
        scope === "region"
          ? selectViewportReaderTargets(latestDescriptors, (id) =>
              scanner.getElementById(id),
            ).slice(0, 1)
          : selectViewportReaderTargets(latestDescriptors, (id) => scanner.getElementById(id));

      if (visibleTargets.length === 0) {
        errorNotice = {
          code: "no_reader_images",
          message:
            "No manga images were found on this page yet. Scroll to a comic image and click Translate again.",
        };
        render();
        return;
      }

      // Manual Translate clears prior failures so user can retry cleanly
      failedSourceIds.clear();
      retryCountsBySourceId.clear();
      clearPendingRetryTimers();
      sessionDetectedLang = null;

      if (scope === "chapter") {
        // Re-translate visible panels if the user explicitly clicked Translate again after all panels finished
        const translatedIds = getTranslatedIdsForCurrentGen();
        const allAlreadyDone = latestDescriptors.every((d) => translatedIds.has(d.id));
        if (allAlreadyDone) {
          for (const t of visibleTargets) {
            resultsBySourceId.delete(t.id);
          }
        }
        // Start visible panels first, filling remaining bounded slots with upcoming chapter panels
        pumpChapterQueue();
        return;
      }

      for (const target of visibleTargets) {
        if (destroyed || contextInvalidated || token !== runToken) break;
        const outcome = await translateTarget(target, { manual: true, token });
        if (outcome === "blocked" || outcome === "cancelled") {
          return;
        }
      }

      if (autoScrollTranslate && scope === "page" && token === runToken) {
        pumpChapterQueue();
      }
    }

    function handleJobResponse(
      res: ExtensionResponse,
      sourceId: string,
      cdnOriginHint?: string,
      mergeCropBounds?: Box,
    ): void {
      if (!res.ok) {
        errorNotice = {
          code: res.code,
          message: res.message,
          blockedCdnOrigin: res.code === "cdn_permission_denied" ? cdnOriginHint : undefined,
        };
        progress = {
          sourceId,
          generation: currentSession.generation,
          stage: "failed",
          totalRegions: 0,
          completedRegions: 0,
          failedRegions: 0,
          message: res.message,
        };
        render();
        return;
      }

      if (res.kind !== "jobResult") return;
      const job = res.result;
      if (job.stale || job.generation !== currentSession.generation) {
        return;
      }

      if (
        mergeCropBounds &&
        (job.status !== "completed" ||
          job.error ||
          !job.regions.length ||
          job.regions.some((r) => r.status === "failed"))
      ) {
        progress = job.progress;
        if (job.status !== "cancelled") {
          errorNotice = job.error ?? {
            code: "region_unreadable",
            message: job.regions.length
              ? "Region translation failed. Select the area again."
              : "No text detected in this selection. Try a wider box around the text.",
          };
        }
        render();
        return;
      }

      // Preserve any manual English edits applied locally while job was in flight
      const existing = resultsBySourceId.get(job.sourceId)?.regions ?? [];
      const existingById = new Map(existing.map((r) => [r.id, r]));
      const incomingRegions = job.regions.map((region) => {
        const localRev = mergeCropBounds ? undefined : editRevisions.get(region.id);
        const existingRegion = existingById.get(region.id);
        if (
          localRev !== undefined &&
          (region.manualEditRevision === undefined || localRev > region.manualEditRevision) &&
          existingRegion?.translatedText !== undefined
        ) {
          return {
            ...region,
            translatedText: existingRegion.translatedText,
            manualEditRevision: localRev,
            status: "translated" as const,
          };
        }
        return region;
      });

      // For dragged single-region translations, merge new bubble(s) into the panel's existing
      // overlays (only replacing regions inside the dragged box) instead of erasing other bubbles.
      const mergedRegions = (() => {
        if (!mergeCropBounds || existing.length === 0) {
          return incomingRegions;
        }
        const cx0 = mergeCropBounds.x;
        const cy0 = mergeCropBounds.y;
        const cx1 = mergeCropBounds.x + mergeCropBounds.width;
        const cy1 = mergeCropBounds.y + mergeCropBounds.height;
        const kept = existing.filter((prev) => {
          const pcx = prev.textBox.x + prev.textBox.width / 2;
          const pcy = prev.textBox.y + prev.textBox.height / 2;
          return !(pcx >= cx0 && pcx <= cx1 && pcy >= cy0 && pcy <= cy1);
        });
        const usedIds = new Set(kept.map((r) => r.id));
        const normalizedIncoming = incomingRegions.map((reg, idx) =>
          usedIds.has(reg.id) ? { ...reg, id: `${reg.id}::crop-${Date.now()}-${idx}` } : reg,
        );
        return [...kept, ...normalizedIncoming];
      })();

      const isCleanCompleted =
        job.status === "completed" &&
        !job.error &&
        !mergedRegions.some((r) => r.status === "failed");
      if (
        isCleanCompleted &&
        sourceLang === "auto" &&
        mergedRegions.length > 0 &&
        (job.detectedLanguage === "ja" ||
          job.detectedLanguage === "ko" ||
          job.detectedLanguage === "zh")
      ) {
        sessionDetectedLang = job.detectedLanguage;
      }
      resultsBySourceId.set(job.sourceId, {
        generation: job.generation,
        completed: isCleanCompleted,
        regions: mergedRegions,
      });
      progress = job.progress;
      if (job.error) {
        const packLang: ChromeSupportedSourceLang | undefined =
          job.error.code === "chrome_pack_download_required"
            ? inferChromeSourceLanguage(
                job.detectedLanguage !== "unknown" ? job.detectedLanguage : sourceLang,
              )
            : undefined;
        errorNotice = {
          code: job.error.code,
          message: job.error.message,
          ...(packLang ? { chromePackLang: packLang } : {}),
        };
      } else {
        errorNotice = null;
      }
      render();
    }

    function render(): void {
      const overlayProps: OverlayControllerProps = {
        origin,
        sourceLang,
        readingDirection,
        cleaning,
        scope,
        showSfx,
        sfxPreference,
        compareOriginal,
        inspectMode,
        drawerOpen,
        autoScrollTranslate,
        fabPosition,
        progress,
        chapterProgress: computeChapterProgress(),
        pages: buildPages(),
        manualSelection,
        interruptedJobs,
        visibleCapturePreview,
        errorNotice,
        estimatedChapterPages: latestDescriptors.length,
        onTranslate: () => {
          void runTranslate();
        },
        onCancel: () => {
          runToken += 1;
          autoScrollTranslate = false;
          chapterCancelled = true;
          chapterPausedMessage = undefined;
          inFlightSourceIds.clear();
          clearPendingRetryTimers();
          if (scrollDebounceTimer !== null) {
            clearTimeout(scrollDebounceTimer);
            scrollDebounceTimer = null;
          }
          progress = {
            sourceId: latestDescriptors[0]?.id ?? "page",
            generation: currentSession.generation,
            stage: "cancelled",
            totalRegions: progress?.totalRegions ?? 0,
            completedRegions: progress?.completedRegions ?? 0,
            failedRegions: progress?.failedRegions ?? 0,
          };
          render();
          void sendExtensionMessage({
            type: "content:cancelJob",
            generation: currentSession.generation,
          }).then((res) => {
            if (!res.ok && res.code === "context_invalidated") {
              handleContextInvalidated(res.message);
            }
          });
        },
        onRetryFailed: () => {
          if (destroyed || contextInvalidated) return;
          const hadStaleSession =
            errorNotice?.code === "stale_generation" ||
            errorNotice?.code === "stale_session" ||
            errorNotice?.code === "tab_not_activated";
          errorNotice = null;
          chapterCancelled = false;
          chapterPausedMessage = undefined;
          failedSourceIds.clear();
          retryCountsBySourceId.clear();
          clearPendingRetryTimers();
          if (scope !== "region") {
            autoScrollTranslate = true;
          }
          if (hadStaleSession) {
            void resyncSessionForCurrentPage().then(() => {
              if (destroyed || contextInvalidated) return;
              scanner.scanNow();
              render();
              pumpChapterQueue();
            });
            render();
            return;
          }
          scanner.scanNow();
          render();
          pumpChapterQueue();
        },
        onRetryRegion: (sourceId, regionId) => {
          void sendExtensionMessage({
            type: "content:retryRegion",
            generation: currentSession.generation,
            sourceId,
            regionId,
            bypassTranslationCache: true,
          }).then((res) => handleJobResponse(res, sourceId));
        },
        onApplyEnglishEdit: (sourceId, regionId, text) => {
          const nextRev = (editRevisions.get(regionId) ?? 0) + 1;
          editRevisions.set(regionId, nextRev);
          const currentEntry = resultsBySourceId.get(sourceId);
          if (currentEntry) {
            currentEntry.regions = currentEntry.regions.map((r) =>
              r.id === regionId
                ? {
                    ...r,
                    translatedText: text,
                    manualEditRevision: nextRev,
                    status: "translated",
                  }
                : r,
            );
            render();
          }
          void sendExtensionMessage({
            type: "content:applyEdit",
            generation: currentSession.generation,
            sourceId,
            regionId,
            edit: {
              regionId,
              revision: nextRev,
              correctedTranslation: text,
            },
            sourceDigest: sourceId,
          });
        },
        onApplyOcrEdit: (sourceId, regionId, text) => {
          const nextRev = (editRevisions.get(regionId) ?? 0) + 1;
          editRevisions.set(regionId, nextRev);
          void sendExtensionMessage({
            type: "content:retryRegion",
            generation: currentSession.generation,
            sourceId,
            regionId,
            correctedSourceText: text,
            bypassTranslationCache: false,
          }).then((res) => handleJobResponse(res, sourceId));
        },
        onChangeProps: (patch) => {
          if (patch.sourceLang !== undefined) {
            sourceLang = patch.sourceLang;
            sessionDetectedLang = null;
          }
          if (patch.readingDirection !== undefined) readingDirection = patch.readingDirection;
          if (patch.cleaning !== undefined) cleaning = patch.cleaning;
          if (patch.scope !== undefined) {
            if (patch.scope !== "region") {
              lastNonRegionScope = patch.scope;
            }
            scope = patch.scope;
          }
          if (patch.sfxPreference !== undefined) {
            sfxPreference = patch.sfxPreference;
            showSfx = sfxPreference !== "preserve";
          } else if (patch.showSfx !== undefined) {
            showSfx = patch.showSfx;
            sfxPreference = showSfx ? "caption" : "preserve";
          }
          if (patch.compareOriginal !== undefined) compareOriginal = patch.compareOriginal;
          if (patch.inspectMode !== undefined) inspectMode = patch.inspectMode;
          if (patch.drawerOpen !== undefined) drawerOpen = patch.drawerOpen;
          if (patch.autoScrollTranslate !== undefined) {
            autoScrollTranslate = patch.autoScrollTranslate;
            if (autoScrollTranslate && scope !== "region") {
              chapterCancelled = false;
              chapterPausedMessage = undefined;
              failedSourceIds.clear();
              scheduleAutoScrollPump(60);
            }
          }
          if (patch.manualSelection !== undefined) manualSelection = patch.manualSelection;
          render();
          void sendExtensionMessage({
            type: "content:saveSitePref",
            generation: currentSession.generation,
            origin,
            patch: { sourceLang, readingDirection, cleaning, showSfx, sfxPreference },
          });
        },
        onSaveFabPosition: (pos) => {
          fabPosition = pos;
          render();
          void sendExtensionMessage({
            type: "content:saveSitePref",
            generation: currentSession.generation,
            origin,
            patch: { fabPosition: pos },
          });
        },
        onRequestVisibleCapture: (rect) => {
          void sendExtensionMessage({
            type: "content:requestVisibleCapturePreview",
            generation: currentSession.generation,
            selectionViewportRect: rect,
            viewportSize: { width: window.innerWidth, height: window.innerHeight },
            devicePixelRatio: window.devicePixelRatio || 1,
          }).then((res) => {
            if (!res.ok) {
              errorNotice = { code: res.code, message: res.message };
              render();
              return;
            }
            if (res.kind === "visibleCapturePreview") {
              visibleCapturePreview = {
                captureId: res.captureId,
                previewBase64: res.previewBase64,
                width: res.width,
                height: res.height,
                selectionViewportRect: res.selectionViewportRect,
              };
              render();
            }
          });
        },
        onConfirmVisibleCapture: (captureId) => {
          const previewSnapshot = visibleCapturePreview;
          visibleCapturePreview = null;
          render();
          void sendExtensionMessage({
            type: "content:confirmVisibleCapture",
            generation: currentSession.generation,
            captureId,
            sourceLang,
            readingDirection,
          }).then((res) => {
            if (res.ok && res.kind === "jobResult" && latestDescriptors.length > 0) {
              const previewRect = previewSnapshot?.selectionViewportRect;
              let bestDesc = latestDescriptors[0];
              let bestTargetRect: { x: number; y: number; width: number; height: number } | null =
                null;
              let bestOverlap = -1;

              for (const desc of latestDescriptors) {
                const el = scanner.getElementById(desc.id);
                if (!el) continue;
                const domRect = el.getBoundingClientRect();
                const contentRect = computeElementContentRect(el);
                const viewportContentRect = {
                  x: domRect.left + contentRect.x,
                  y: domRect.top + contentRect.y,
                  width: contentRect.width,
                  height: contentRect.height,
                };
                if (!previewRect) {
                  bestDesc = desc;
                  bestTargetRect = viewportContentRect;
                  break;
                }
                const ix0 = Math.max(previewRect.x, viewportContentRect.x);
                const iy0 = Math.max(previewRect.y, viewportContentRect.y);
                const ix1 = Math.min(
                  previewRect.x + previewRect.width,
                  viewportContentRect.x + viewportContentRect.width,
                );
                const iy1 = Math.min(
                  previewRect.y + previewRect.height,
                  viewportContentRect.y + viewportContentRect.height,
                );
                const overlap = Math.max(0, ix1 - ix0) * Math.max(0, iy1 - iy0);
                if (overlap > bestOverlap) {
                  bestOverlap = overlap;
                  bestDesc = desc;
                  bestTargetRect = viewportContentRect;
                }
              }

              if (bestDesc) {
                const mappedRegions = res.result.regions.map((r) => ({
                  ...r,
                  sourceId: bestDesc.id,
                  ...(previewRect && bestTargetRect
                    ? {
                        textBox: mapVisibleCaptureBoxToSource(
                          r.textBox,
                          previewRect,
                          bestTargetRect,
                        ),
                        ...(r.innerBox
                          ? {
                              innerBox: mapVisibleCaptureBoxToSource(
                                r.innerBox,
                                previewRect,
                                bestTargetRect,
                              ),
                            }
                          : {}),
                      }
                    : {}),
                }));
                resultsBySourceId.set(bestDesc.id, {
                  generation: res.result.generation,
                  completed:
                    res.result.status === "completed" &&
                    !res.result.error &&
                    !mappedRegions.some((r) => r.status === "failed"),
                  regions: mappedRegions,
                });
                progress = res.result.progress;
                render();
                return;
              }
            }
            handleJobResponse(res, latestDescriptors[0]?.id ?? "visible");
          });
        },
        onCancelVisibleCapture: () => {
          visibleCapturePreview = null;
          render();
        },
        onRetryInterruptedJob: () => {
          interruptedJobs = [];
          render();
          void runTranslate();
        },
        onOpenOptions: () => {
          void sendExtensionMessage({
            type: "content:openOptions",
            generation: currentSession.generation,
          });
        },
        onTranslateRegionSelection: (payload) => {
          if (destroyed || contextInvalidated) return;
          manualSelection = payload.cropBounds;
          scope = lastNonRegionScope;
          errorNotice = null;
          const desc = latestDescriptors.find((d) => d.id === payload.sourceId);
          if (!desc) {
            render();
            return;
          }
          if (inFlightSourceIds.has(desc.id)) {
            errorNotice = {
              code: "panel_busy",
              message: "This panel is still translating. Select the region again when it finishes.",
            };
            render();
            return;
          }
          const token = runToken;
          render();
          void translateTarget(desc, {
            manual: true,
            token,
            priority: "visible",
            cropBoundsOverride: payload.cropBounds,
          });
        },
        onRequestCdnPermission: (cdnOrigin) => {
          void sendExtensionMessage({
            type: "content:openOptions",
            generation: currentSession.generation,
            cdnOrigin,
          });
        },
        onDownloadChromePack: (lang) => {
          errorNotice = null;
          chapterPausedMessage = `Downloading Chrome ${lang.toUpperCase()} language pack…`;
          render();
          void runChromeTranslatorSample(lang, {
            onDownloadProgress: (pct) => {
              chapterPausedMessage = `Downloading Chrome ${lang.toUpperCase()} language pack (${pct}%)…`;
              render();
            },
          }).then((sampleRes) => {
            if (!sampleRes.ok) {
              chapterPausedMessage = sampleRes.message;
              errorNotice = {
                code: sampleRes.code,
                message: sampleRes.message,
                ...(sampleRes.code === "chrome_pack_download_required"
                  ? { chromePackLang: lang }
                  : {}),
              };
              render();
              return;
            }
            chapterPausedMessage = undefined;
            errorNotice = null;
            void runTranslate();
          });
        },
      };

      reactRoot.render(mounted.renderElement(overlayProps));
    }

    scanner = new ReaderScanner(document, {
      onScan: (images) => {
        if (destroyed || contextInvalidated) return;
        latestDescriptors = images;
        const regPromise = sendExtensionMessage({
          type: "content:registerImages",
          generation: currentSession.generation,
          origin,
          images,
        }).then((res) => {
          if (!res.ok && res.code === "context_invalidated") {
            handleContextInvalidated(res.message);
            return;
          }
          if (!res.ok && (res.code === "stale_generation" || res.code === "stale_session")) {
            void resyncSessionForCurrentPage();
            return;
          }
          if (autoScrollTranslate && scope !== "region") {
            scheduleAutoScrollPump(100);
          }
        });
        lastRegisterPromise = regPromise;
        render();
      },
      onNodeRecycled: (previousId) => {
        resultsBySourceId.delete(previousId);
        failedSourceIds.delete(previousId);
        retryCountsBySourceId.delete(previousId);
        const pendingTimer = retryTimersBySourceId.get(previousId);
        if (pendingTimer) {
          clearTimeout(pendingTimer);
          retryTimersBySourceId.delete(previousId);
        }
        inFlightSourceIds.delete(previousId);
        render();
        if (autoScrollTranslate && scope !== "region") {
          scheduleAutoScrollPump(100);
        }
      },
      onSpaNavigation: () => {
        currentDocumentUrl = `${window.location.origin}${window.location.pathname}${window.location.search}`;
        runToken += 1;
        sessionDetectedLang = null;
        resultsBySourceId.clear();
        failedSourceIds.clear();
        retryCountsBySourceId.clear();
        clearPendingRetryTimers();
        inFlightSourceIds.clear();
        chapterCancelled = false;
        chapterPausedMessage = undefined;
        progress = null;
        visibleCapturePreview = null;
        void sendExtensionMessage({
          type: "content:bumpGeneration",
          generation: currentSession.generation,
          reason: "spa",
          origin: window.location.origin,
        })
          .then((bumpRes) => {
            if (!bumpRes.ok && bumpRes.code === "context_invalidated") {
              handleContextInvalidated(bumpRes.message);
              return null;
            }
            return sendExtensionMessage({
              type: "content:bootstrap",
              origin: window.location.origin,
            });
          })
          .then((res) => {
            if (!res) return;
            if (!res.ok && res.code === "context_invalidated") {
              handleContextInvalidated(res.message);
              return;
            }
            if (res.ok && res.kind === "tabState") {
              currentSession = res.session;
            }
            scanner.scanNow();
            render();
            if (autoScrollTranslate && scope !== "region") {
              scheduleAutoScrollPump(150);
            }
          });
      },
    });

    const onViewportScrollOrResize = (): void => {
      if (autoScrollTranslate && scope !== "region") {
        scheduleAutoScrollPump(50, true);
      }
    };
    const onDocumentImageLoad = (ev: Event): void => {
      if (destroyed || contextInvalidated) return;
      if (ev.target instanceof HTMLImageElement) {
        const loadedImg = ev.target;
        scanner.scanNow();
        // If a panel had previously completed with 0 regions (e.g. from a lazy placeholder
        // before the real image decoded), clear the empty result now that real pixels loaded.
        if (loadedImg.naturalWidth >= 120 && loadedImg.naturalHeight >= 120) {
          for (const desc of latestDescriptors) {
            if (scanner.getElementById(desc.id) === loadedImg) {
              const prev = resultsBySourceId.get(desc.id);
              if (prev && prev.regions.length === 0) {
                resultsBySourceId.delete(desc.id);
                failedSourceIds.delete(desc.id);
              }
              break;
            }
          }
        }
        if (autoScrollTranslate && scope !== "region") {
          scheduleAutoScrollPump(40);
        }
      }
    };
    window.addEventListener("scroll", onViewportScrollOrResize, { passive: true, capture: true });
    window.addEventListener("resize", onViewportScrollOrResize, { passive: true });
    document.addEventListener("load", onDocumentImageLoad, true);

    scanner.observe();
    scanner.scanNow();
    if (initialIntent?.autoTranslate) {
      void runTranslate();
    }

    const messageListener = (
      rawMsg: unknown,
    ): Promise<ChromeTranslateDocumentResponse> | undefined => {
      if (!rawMsg || typeof rawMsg !== "object") return;
      if ("type" in rawMsg && rawMsg.type === themeChanged) {
        refreshTheme();
        return;
      }
      const msg = rawMsg as
        | {
            type?: "bg:sessionActivated";
            session?: ActiveTabSession;
            scope?: TranslationScope;
            openInspect?: boolean;
            autoTranslate?: boolean;
          }
        | ChromeTranslateDocumentRequest;
      if (msg.type === "bg:sessionActivated" && msg.session) {
        winGlobal.__manglifyContentActive?.applyActivation({
          session: msg.session,
          scope: msg.scope,
          openInspect: msg.openInspect,
          autoTranslate: msg.autoTranslate,
        });
        return;
      }
      if (msg.type === "bg:chromeTranslateLines") {
        if (msg.generation !== currentSession.generation) {
          return Promise.resolve({
            ok: false,
            code: "stale_generation",
            message: "Page session changed before on-device translation started.",
          });
        }
        return translateLinesWithChromeBuiltin({
          sourceLang: msg.sourceLang,
          lines: msg.lines,
        });
      }
    };
    browser.runtime.onMessage.addListener(messageListener);

    const onPageHide = (): void => {
      destroyAll();
    };
    window.addEventListener("pagehide", onPageHide);

    function destroyAll(): void {
      destroyed = true;
      runToken += 1;
      autoScrollTranslate = false;
      inFlightSourceIds.clear();
      clearPendingRetryTimers();
      if (scrollDebounceTimer !== null) {
        clearTimeout(scrollDebounceTimer);
        scrollDebounceTimer = null;
      }
      window.removeEventListener("scroll", onViewportScrollOrResize, true);
      window.removeEventListener("resize", onViewportScrollOrResize);
      document.removeEventListener("load", onDocumentImageLoad, true);
      window.removeEventListener("pagehide", onPageHide);
      if (!contextInvalidated) {
        try {
          browser.runtime.onMessage.removeListener(messageListener);
        } catch {
          // Ignore invalidated extension context during page teardown
        }
      }
      scanner.destroy();
      reactRoot.unmount();
      mounted.destroy();
      delete winGlobal.__manglifyContentActive;
    }

    winGlobal.__manglifyContentActive = {
      destroy: destroyAll,
      applyActivation: (payload) => {
        if (destroyed || contextInvalidated) return;
        const generationChanged = payload.session.generation !== currentSession.generation;
        const sameGenAlreadyRan =
          payload.session.generation === lastAutoTranslatedGen && payload.autoTranslate;
        const nextDocUrl = `${window.location.origin}${window.location.pathname}${window.location.search}`;
        const sameDocument = nextDocUrl === currentDocumentUrl;
        currentDocumentUrl = nextDocUrl;
        currentSession = payload.session;
        if (generationChanged) {
          runToken += 1;
          inFlightSourceIds.clear();
          failedSourceIds.clear();
          chapterCancelled = false;
          chapterPausedMessage = undefined;
          errorNotice = null;
          if (sameDocument) {
            for (const [id, entry] of resultsBySourceId.entries()) {
              resultsBySourceId.set(id, {
                ...entry,
                generation: currentSession.generation,
              });
            }
          } else {
            sessionDetectedLang = null;
            resultsBySourceId.clear();
          }
        }
        if (payload.scope) {
          scope = payload.scope;
          if (scope !== "region") lastNonRegionScope = scope;
        }
        if (payload.openInspect !== undefined) inspectMode = payload.openInspect;
        drawerOpen = true;
        scanner.scanNow();
        render();
        if (payload.autoTranslate && !sameGenAlreadyRan) {
          lastAutoTranslatedGen = payload.session.generation;
          void runTranslate();
        }
      },
    };
  },
});
