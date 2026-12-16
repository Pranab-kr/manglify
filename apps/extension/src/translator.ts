import type { Line, SourceLanguage } from "@manglify/shared/contracts";

export type ChromeTranslatorAvailability =
  "available" | "downloadable" | "downloading" | "unavailable";

export interface ChromeTranslatorDownloadMonitor {
  addEventListener(type: "downloadprogress", listener: (event: { loaded: number }) => void): void;
}

export interface ChromeTranslatorInstance {
  translate(input: string, options?: { signal?: AbortSignal | undefined }): Promise<string>;
  destroy?: (() => void) | undefined;
}

export interface ChromeTranslatorStatic {
  availability(options: {
    sourceLanguage: string;
    targetLanguage: string;
  }): Promise<ChromeTranslatorAvailability>;
  create(options: {
    sourceLanguage: string;
    targetLanguage: string;
    signal?: AbortSignal | undefined;
    monitor?: ((monitor: ChromeTranslatorDownloadMonitor) => void) | undefined;
  }): Promise<ChromeTranslatorInstance>;
}

export type ChromeSupportedSourceLang = "ja" | "ko" | "zh";

export interface ChromeTranslatorAvailabilityResult {
  supported: boolean;
  status: "unsupported" | ChromeTranslatorAvailability;
  sourceLanguage: ChromeSupportedSourceLang;
  targetLanguage: string;
  message: string;
}

export type ChromeSampleResult =
  | {
      ok: true;
      sourceLanguage: ChromeSupportedSourceLang;
      sampleSource: string;
      sampleTranslated: string;
      status: "available";
    }
  | {
      ok: false;
      code:
        | "chrome_translator_unsupported"
        | "chrome_translator_unavailable"
        | "chrome_pack_download_required"
        | "chrome_download_failed"
        | "chrome_translate_failed";
      sourceLanguage: ChromeSupportedSourceLang;
      message: string;
      needsUserActivation?: boolean | undefined;
    };

export type ChromeLinesTranslationResult =
  | {
      ok: true;
      sourceLanguage: ChromeSupportedSourceLang;
      lines: Array<{ id: string; text: string }>;
    }
  | {
      ok: false;
      code:
        | "chrome_translator_unsupported"
        | "chrome_translator_unavailable"
        | "chrome_pack_download_required"
        | "chrome_download_failed"
        | "chrome_translate_failed";
      sourceLanguage?: ChromeSupportedSourceLang | undefined;
      message: string;
    };

const LANGUAGE_LABELS: Record<ChromeSupportedSourceLang, string> = {
  ja: "Japanese",
  ko: "Korean",
  zh: "Chinese",
};

const SAMPLE_LINES: Record<ChromeSupportedSourceLang, string> = {
  ja: "おはようございます！今日もよろしくお願いします。",
  ko: "안녕하세요! 오늘 일정은 아직 안 끝났거든요.",
  zh: "你好！我们现在就出发吧。",
};

const cachedInstances = new Map<string, ChromeTranslatorInstance>();

export function clearChromeTranslatorCache(): void {
  for (const inst of cachedInstances.values()) {
    try {
      inst.destroy?.();
    } catch {
      // Ignore cleanup errors
    }
  }
  cachedInstances.clear();
}

export function getChromeTranslatorApi(
  override?: ChromeTranslatorStatic | null,
): ChromeTranslatorStatic | null {
  if (override !== undefined) {
    return override;
  }
  const maybeApi = (globalThis as { Translator?: unknown }).Translator;
  if (
    maybeApi &&
    typeof maybeApi === "object" &&
    typeof (maybeApi as ChromeTranslatorStatic).availability === "function" &&
    typeof (maybeApi as ChromeTranslatorStatic).create === "function"
  ) {
    return maybeApi as ChromeTranslatorStatic;
  }
  return null;
}

export function isChromeTranslatorSupported(override?: ChromeTranslatorStatic | null): boolean {
  return getChromeTranslatorApi(override) !== null;
}

export function inferChromeSourceLanguage(
  sourceLang: SourceLanguage | "unknown" | undefined,
  sampleText = "",
): ChromeSupportedSourceLang {
  if (sourceLang === "ja" || sourceLang === "ko" || sourceLang === "zh") {
    return sourceLang;
  }
  if (/[\uac00-\ud7af\u1100-\u11ff\u3130-\u318f]/.test(sampleText)) {
    return "ko";
  }
  if (/[\u3040-\u309f\u30a0-\u30ff]/.test(sampleText)) {
    return "ja";
  }
  if (/[\u4e00-\u9fff]/.test(sampleText)) {
    return "zh";
  }
  return "ja";
}

function isNotAllowedError(err: unknown): boolean {
  if (err instanceof DOMException && err.name === "NotAllowedError") {
    return true;
  }
  const name = err instanceof Error ? err.name : "";
  const msg = err instanceof Error ? err.message : String(err ?? "");
  return name === "NotAllowedError" || /user activation|user gesture|notallowederror/i.test(msg);
}

function isNotSupportedError(err: unknown): boolean {
  if (err instanceof DOMException && err.name === "NotSupportedError") {
    return true;
  }
  const name = err instanceof Error ? err.name : "";
  return name === "NotSupportedError";
}

export async function checkChromeTranslatorAvailability(
  sourceLang: SourceLanguage | "unknown",
  targetLanguage = "en",
  translatorApi?: ChromeTranslatorStatic | null,
): Promise<ChromeTranslatorAvailabilityResult> {
  const resolvedSource = inferChromeSourceLanguage(sourceLang);
  const label = LANGUAGE_LABELS[resolvedSource];
  const api = getChromeTranslatorApi(translatorApi);
  if (!api) {
    return {
      supported: false,
      status: "unsupported",
      sourceLanguage: resolvedSource,
      targetLanguage,
      message:
        "Chrome's built-in Translator is not available in this browser (requires Chrome 138+ desktop). Use AI Provider instead.",
    };
  }
  try {
    const status = await api.availability({
      sourceLanguage: resolvedSource,
      targetLanguage,
    });
    if (status === "available") {
      return {
        supported: true,
        status,
        sourceLanguage: resolvedSource,
        targetLanguage,
        message: `${label} → English pack is installed and ready on this device.`,
      };
    }
    if (status === "downloadable") {
      return {
        supported: true,
        status,
        sourceLanguage: resolvedSource,
        targetLanguage,
        message: `${label} → English pack is ready for a one-time free download (click button below).`,
      };
    }
    if (status === "downloading") {
      return {
        supported: true,
        status,
        sourceLanguage: resolvedSource,
        targetLanguage,
        message: `${label} → English pack is currently downloading in Chrome…`,
      };
    }
    return {
      supported: true,
      status: "unavailable",
      sourceLanguage: resolvedSource,
      targetLanguage,
      message: `${label} → English is not available in Chrome's built-in Translator on this device. Switch to AI Provider.`,
    };
  } catch {
    return {
      supported: true,
      status: "unavailable",
      sourceLanguage: resolvedSource,
      targetLanguage,
      message: `Could not check Chrome Translator availability for ${label}. Switch to AI Provider.`,
    };
  }
}

async function acquireChromeTranslator(
  sourceLanguage: ChromeSupportedSourceLang,
  targetLanguage: string,
  options?: {
    translatorApi?: ChromeTranslatorStatic | null | undefined;
    onDownloadProgress?: ((percent: number) => void) | undefined;
    signal?: AbortSignal | undefined;
  },
): Promise<
  | { ok: true; instance: ChromeTranslatorInstance }
  | {
      ok: false;
      code:
        | "chrome_translator_unsupported"
        | "chrome_translator_unavailable"
        | "chrome_pack_download_required"
        | "chrome_download_failed";
      message: string;
      needsUserActivation?: boolean | undefined;
    }
> {
  const api = getChromeTranslatorApi(options?.translatorApi);
  const label = LANGUAGE_LABELS[sourceLanguage];
  if (!api) {
    return {
      ok: false,
      code: "chrome_translator_unsupported",
      message:
        "Chrome's built-in Translator is not available in this browser (requires Chrome 138+ desktop). Switch to AI Provider in Settings.",
    };
  }

  const cacheKey = `${sourceLanguage}->${targetLanguage}`;
  const cached = cachedInstances.get(cacheKey);
  if (cached && options?.translatorApi === undefined) {
    return { ok: true, instance: cached };
  }

  let availability: ChromeTranslatorAvailability;
  try {
    availability = await api.availability({ sourceLanguage, targetLanguage });
  } catch {
    return {
      ok: false,
      code: "chrome_translator_unavailable",
      message: `Chrome Translator is unavailable for ${label} → English on this device.`,
    };
  }

  if (availability === "unavailable") {
    return {
      ok: false,
      code: "chrome_translator_unavailable",
      message: `Chrome's built-in Translator does not support ${label} → English on this device. Switch to AI Provider in Settings.`,
    };
  }

  try {
    const instance = await api.create({
      sourceLanguage,
      targetLanguage,
      ...(options?.signal ? { signal: options.signal } : {}),
      monitor: (monitor) => {
        monitor.addEventListener("downloadprogress", (ev) => {
          const raw = typeof ev.loaded === "number" && Number.isFinite(ev.loaded) ? ev.loaded : 0;
          const pct = Math.max(0, Math.min(100, Math.round(raw * 100)));
          options?.onDownloadProgress?.(pct);
        });
      },
    });
    if (options?.translatorApi === undefined) {
      cachedInstances.set(cacheKey, instance);
    }
    return { ok: true, instance };
  } catch (err) {
    if (isNotAllowedError(err)) {
      return {
        ok: false,
        code: "chrome_pack_download_required",
        message: `Chrome needs a direct click to download the free ${label} language pack. Click "Download ${label} Pack" below or in Settings.`,
        needsUserActivation: true,
      };
    }
    if (isNotSupportedError(err)) {
      return {
        ok: false,
        code: "chrome_translator_unavailable",
        message: `Chrome's built-in Translator could not initialize ${label} → English on this device. Switch to AI Provider in Settings.`,
      };
    }
    return {
      ok: false,
      code: "chrome_download_failed",
      message: `Failed to download Chrome's ${label} language pack. Check your connection and disk space, then try again.`,
    };
  }
}

export async function runChromeTranslatorSample(
  sourceLang: ChromeSupportedSourceLang,
  options?: {
    translatorApi?: ChromeTranslatorStatic | null | undefined;
    onDownloadProgress?: ((percent: number) => void) | undefined;
    signal?: AbortSignal | undefined;
  },
): Promise<ChromeSampleResult> {
  const sampleSource = SAMPLE_LINES[sourceLang];
  const acquired = await acquireChromeTranslator(sourceLang, "en", options);
  if (!acquired.ok) {
    return {
      ok: false,
      code: acquired.code,
      sourceLanguage: sourceLang,
      message: acquired.message,
      ...(acquired.needsUserActivation ? { needsUserActivation: true } : {}),
    };
  }

  try {
    const translated = (
      await acquired.instance.translate(
        sampleSource,
        options?.signal ? { signal: options.signal } : undefined,
      )
    ).trim();
    if (!translated) {
      return {
        ok: false,
        code: "chrome_translate_failed",
        sourceLanguage: sourceLang,
        message: "Chrome Translator returned an empty sample translation.",
      };
    }
    return {
      ok: true,
      sourceLanguage: sourceLang,
      sampleSource,
      sampleTranslated: translated,
      status: "available",
    };
  } catch (err) {
    return {
      ok: false,
      code: "chrome_translate_failed",
      sourceLanguage: sourceLang,
      message:
        err instanceof Error && err.message
          ? `Chrome Translator sample failed: ${err.message}`
          : "Chrome Translator sample failed.",
    };
  }
}

export async function translateLinesWithChromeBuiltin(
  request: {
    sourceLang: SourceLanguage | "unknown";
    targetLang?: string | undefined;
    lines: readonly Line[];
  },
  options?: {
    translatorApi?: ChromeTranslatorStatic | null | undefined;
    onDownloadProgress?: ((percent: number) => void) | undefined;
    signal?: AbortSignal | undefined;
  },
): Promise<ChromeLinesTranslationResult> {
  const targetLanguage = request.targetLang ?? "en";
  const combinedSample = request.lines.map((l) => l.text).join(" ");
  const sourceLanguage = inferChromeSourceLanguage(request.sourceLang, combinedSample);

  const acquired = await acquireChromeTranslator(sourceLanguage, targetLanguage, options);
  if (!acquired.ok) {
    return {
      ok: false,
      code: acquired.code,
      sourceLanguage,
      message: acquired.message,
    };
  }

  const translatedLines: Array<{ id: string; text: string }> = [];
  try {
    for (const line of request.lines) {
      if (options?.signal?.aborted) {
        return {
          ok: false,
          code: "chrome_translate_failed",
          sourceLanguage,
          message: "Translation aborted.",
        };
      }
      const out = (
        await acquired.instance.translate(
          line.text,
          options?.signal ? { signal: options.signal } : undefined,
        )
      ).trim();
      if (out.length > 0) {
        translatedLines.push({ id: line.id, text: out });
      }
    }
    return {
      ok: true,
      sourceLanguage,
      lines: translatedLines,
    };
  } catch (err) {
    return {
      ok: false,
      code: "chrome_translate_failed",
      sourceLanguage,
      message:
        err instanceof Error && err.message
          ? `Chrome built-in translation failed: ${err.message}`
          : "Chrome built-in translation failed.",
    };
  }
}
