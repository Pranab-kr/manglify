import type {
  Box,
  Line,
  OcrOptions,
  PageContextWindow,
  ReadingDirection,
  SeamSegment,
  SeriesGlossary,
  SourceLanguage,
  TargetLanguage,
} from "../contracts/index.js";

export interface OcrCacheCropInput {
  bounds?: Box | undefined;
  sourceWidth?: number | undefined;
  sourceHeight?: number | undefined;
  seamSegments?: readonly SeamSegment[] | undefined;
}

export interface OcrCacheKeyInput {
  profileId: string;
  imageDigest: string;
  options: OcrOptions;
  pipelineVersion: string;
  crop?: OcrCacheCropInput | undefined;
  detectionOptions?: Record<string, string | number | boolean> | undefined;
}

export interface TranslationGenerationSettings {
  temperature?: number | undefined;
  maxInputTokens?: number | undefined;
  maxOutputTokens?: number | undefined;
  jsonMode?: "off" | "auto" | "required" | undefined;
  optionalParameters?: Record<string, string | number | boolean> | undefined;
}

export interface TranslationCacheKeyInput {
  profileId: string;
  ocrKeyOrVisionDigest: string;
  lines: readonly Line[];
  sourceLang: SourceLanguage;
  targetLang: TargetLanguage;
  readingDirection: ReadingDirection;
  mode: "text" | "vision";
  providerId: string;
  providerRevision: number;
  model: string;
  generationSettings: TranslationGenerationSettings;
  promptVersion: string;
  prompt?: string | undefined;
  promptDigest?: string | undefined;
  glossary?: SeriesGlossary | undefined;
  glossaryDigest?: string | undefined;
  context?: PageContextWindow | undefined;
  contextDigest?: string | undefined;
}

export interface EditCacheKeyInput {
  profileId: string;
  projectId: string;
  sourceDigest: string;
  regionId: string;
  revision: number;
}

export function canonicalizeJson(value: unknown): string {
  if (value === null) {
    return "null";
  }
  if (typeof value === "boolean" || typeof value === "string") {
    return JSON.stringify(value);
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new Error("Cannot canonicalize non-finite number.");
    }
    return JSON.stringify(Object.is(value, -0) ? 0 : value);
  }
  if (Array.isArray(value)) {
    const items = value.map((item) => {
      if (item === undefined) {
        throw new Error("Canonical JSON arrays cannot contain undefined.");
      }
      return canonicalizeJson(item);
    });
    return `[${items.join(",")}]`;
  }
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    const parts: string[] = [];
    for (const key of keys) {
      const prop = record[key];
      if (prop === undefined) {
        continue;
      }
      parts.push(`${JSON.stringify(key)}:${canonicalizeJson(prop)}`);
    }
    return `{${parts.join(",")}}`;
  }
  throw new Error(`Unsupported canonical JSON value type: ${typeof value}`);
}

export async function sha256Hex(input: string | Uint8Array): Promise<string> {
  if (!globalThis.crypto?.subtle) {
    throw new Error("WebCrypto subtle.digest is required for Manglify cache hashing.");
  }
  const sourceBytes = typeof input === "string" ? new TextEncoder().encode(input) : input;
  const bufferCopy = new Uint8Array(sourceBytes.byteLength);
  bufferCopy.set(sourceBytes);

  const digestBuffer = await globalThis.crypto.subtle.digest("SHA-256", bufferCopy);
  const digestBytes = new Uint8Array(digestBuffer);
  let hex = "";
  for (let i = 0; i < digestBytes.length; i += 1) {
    hex += (digestBytes[i] ?? 0).toString(16).padStart(2, "0");
  }
  return hex;
}

export async function buildOcrKey(input: OcrCacheKeyInput): Promise<string> {
  const payload = {
    schemaVersion: 1,
    kind: "ocr",
    profileId: input.profileId,
    imageDigest: input.imageDigest,
    options: {
      sourceLang: input.options.sourceLang,
      readingDirection: input.options.readingDirection,
      cleaning: input.options.cleaning,
    },
    pipelineVersion: input.pipelineVersion,
    ...(input.crop !== undefined
      ? {
          crop: {
            ...(input.crop.bounds !== undefined
              ? {
                  bounds: {
                    x: input.crop.bounds.x,
                    y: input.crop.bounds.y,
                    width: input.crop.bounds.width,
                    height: input.crop.bounds.height,
                  },
                }
              : {}),
            ...(input.crop.sourceWidth !== undefined
              ? { sourceWidth: input.crop.sourceWidth }
              : {}),
            ...(input.crop.sourceHeight !== undefined
              ? { sourceHeight: input.crop.sourceHeight }
              : {}),
            ...(input.crop.seamSegments !== undefined
              ? {
                  seamSegments: input.crop.seamSegments.map((seg) => ({
                    sourceId: seg.sourceId,
                    sourceWidth: seg.sourceWidth,
                    sourceHeight: seg.sourceHeight,
                    cropLeft: seg.cropLeft,
                    cropTop: seg.cropTop,
                    cropWidth: seg.cropWidth,
                    cropHeight: seg.cropHeight,
                    offsetX: seg.offsetX,
                    offsetY: seg.offsetY,
                    ...(seg.scaleX !== undefined ? { scaleX: seg.scaleX } : {}),
                    ...(seg.scaleY !== undefined ? { scaleY: seg.scaleY } : {}),
                    ...(seg.scale !== undefined ? { scale: seg.scale } : {}),
                  })),
                }
              : {}),
          },
        }
      : {}),
    ...(input.detectionOptions !== undefined
      ? { detectionOptions: { ...input.detectionOptions } }
      : {}),
  };

  const hash = await sha256Hex(canonicalizeJson(payload));
  return `ocr:v1:${hash}`;
}

export async function buildTranslationKey(input: TranslationCacheKeyInput): Promise<string> {
  const promptDigest =
    input.prompt !== undefined
      ? await sha256Hex(canonicalizeJson(input.prompt))
      : input.promptDigest;

  const glossaryDigest =
    input.glossary !== undefined
      ? await sha256Hex(
          canonicalizeJson({
            seriesId: input.glossary.seriesId,
            terms: input.glossary.terms.map((term) => ({
              source: term.source,
              target: term.target,
              ...(term.notes !== undefined ? { notes: term.notes } : {}),
            })),
            ...(input.glossary.tone !== undefined ? { tone: input.glossary.tone } : {}),
          }),
        )
      : input.glossaryDigest;

  const contextDigest =
    input.context !== undefined
      ? await sha256Hex(
          canonicalizeJson(
            input.context.map((entry) => ({
              pageIndex: entry.pageIndex,
              source: entry.source,
              translated: entry.translated,
            })),
          ),
        )
      : input.contextDigest;

  const payload = {
    schemaVersion: 1,
    kind: "translation",
    profileId: input.profileId,
    ocrKeyOrVisionDigest: input.ocrKeyOrVisionDigest,
    lines: input.lines.map((line) => ({ id: line.id, text: line.text })),
    sourceLang: input.sourceLang,
    targetLang: input.targetLang,
    readingDirection: input.readingDirection,
    mode: input.mode,
    providerId: input.providerId,
    providerRevision: input.providerRevision,
    model: input.model,
    generationSettings: {
      ...(input.generationSettings.temperature !== undefined
        ? { temperature: input.generationSettings.temperature }
        : {}),
      ...(input.generationSettings.maxInputTokens !== undefined
        ? { maxInputTokens: input.generationSettings.maxInputTokens }
        : {}),
      ...(input.generationSettings.maxOutputTokens !== undefined
        ? { maxOutputTokens: input.generationSettings.maxOutputTokens }
        : {}),
      ...(input.generationSettings.jsonMode !== undefined
        ? { jsonMode: input.generationSettings.jsonMode }
        : {}),
      ...(input.generationSettings.optionalParameters !== undefined
        ? { optionalParameters: { ...input.generationSettings.optionalParameters } }
        : {}),
    },
    promptVersion: input.promptVersion,
    ...(promptDigest !== undefined ? { promptDigest } : {}),
    ...(glossaryDigest !== undefined ? { glossaryDigest } : {}),
    ...(contextDigest !== undefined ? { contextDigest } : {}),
  };

  const hash = await sha256Hex(canonicalizeJson(payload));
  return `tr:v1:${hash}`;
}

export async function buildEditKey(input: EditCacheKeyInput): Promise<string> {
  const payload = {
    schemaVersion: 1,
    kind: "edit",
    profileId: input.profileId,
    projectId: input.projectId,
    sourceDigest: input.sourceDigest,
    regionId: input.regionId,
    revision: input.revision,
  };
  const hash = await sha256Hex(canonicalizeJson(payload));
  return `edit:v1:${hash}`;
}
