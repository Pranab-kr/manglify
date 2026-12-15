import type { z } from "zod";
import {
  type Box,
  type CacheEntry,
  type CacheEntryValue,
  createCacheEntrySchema,
  type EditRecord,
  EditRecordSchema,
  type OcrBubble,
  type OcrPage,
  type OcrRecord,
  OcrRecordSchema,
  type TranslatePageResponse,
  type TranslationRecord,
  TranslationRecordSchema,
} from "../contracts/index.js";

export const DEFAULT_CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const DEFAULT_MAX_CACHE_BYTES = 50 * 1024 * 1024;

function sanitizeBox(box: Box): Box {
  return {
    x: box.x,
    y: box.y,
    width: box.width,
    height: box.height,
  };
}

function sanitizeBubble(bubble: OcrBubble): OcrBubble {
  return {
    id: bubble.id,
    textBox: sanitizeBox(bubble.textBox),
    ...(bubble.innerBox !== undefined ? { innerBox: sanitizeBox(bubble.innerBox) } : {}),
    ...(bubble.groupId !== undefined ? { groupId: bubble.groupId } : {}),
    ...(bubble.panelId !== undefined ? { panelId: bubble.panelId } : {}),
    kind: bubble.kind,
    vertical: bubble.vertical,
    sourceText: bubble.sourceText,
    confidence: bubble.confidence,
    ...(bubble.fillHex !== undefined ? { fillHex: bubble.fillHex } : {}),
  };
}

export function createOcrRecord(input: OcrPage | OcrRecord): OcrRecord {
  const fresh: OcrRecord = {
    width: input.width,
    height: input.height,
    pipelineVersion: input.pipelineVersion,
    detectedLanguage: input.detectedLanguage,
    bubbles: input.bubbles.map(sanitizeBubble),
  };
  return OcrRecordSchema.parse(fresh);
}

export function createTranslationRecord(
  input: TranslatePageResponse | TranslationRecord,
): TranslationRecord {
  const fresh: TranslationRecord = {
    lines: input.lines.map((line) => ({ id: line.id, text: line.text })),
    providerId: input.providerId,
    model: input.model,
  };
  return TranslationRecordSchema.parse(fresh);
}

export function createEditRecord(input: EditRecord): EditRecord {
  const fresh: EditRecord = {
    projectId: input.projectId,
    sourceDigest: input.sourceDigest,
    regionId: input.regionId,
    revision: input.revision,
    ...(input.correctedSourceText !== undefined
      ? { correctedSourceText: input.correctedSourceText }
      : {}),
    ...(input.correctedTranslation !== undefined
      ? { correctedTranslation: input.correctedTranslation }
      : {}),
    ...(input.textBox !== undefined ? { textBox: sanitizeBox(input.textBox) } : {}),
    ...(input.innerBox !== undefined ? { innerBox: sanitizeBox(input.innerBox) } : {}),
    ...(input.typography !== undefined
      ? {
          typography: {
            ...(input.typography.fontFamily !== undefined
              ? { fontFamily: input.typography.fontFamily }
              : {}),
            ...(input.typography.fontSizePx !== undefined
              ? { fontSizePx: input.typography.fontSizePx }
              : {}),
            ...(input.typography.colorHex !== undefined
              ? { colorHex: input.typography.colorHex }
              : {}),
            ...(input.typography.fillHex !== undefined
              ? { fillHex: input.typography.fillHex }
              : {}),
            ...(input.typography.align !== undefined ? { align: input.typography.align } : {}),
            ...(input.typography.lineHeight !== undefined
              ? { lineHeight: input.typography.lineHeight }
              : {}),
          },
        }
      : {}),
  };
  return EditRecordSchema.parse(fresh);
}

export function createCacheEntry<T extends CacheEntryValue>(
  key: string,
  value: T,
  valueSchema: z.ZodType<T>,
  options: { now?: number | undefined; ttlMs?: number | undefined } = {},
): CacheEntry<T> {
  const now = options.now ?? Date.now();
  const ttlMs = options.ttlMs ?? DEFAULT_CACHE_TTL_MS;
  const entry: CacheEntry<T> = {
    key,
    createdAt: now,
    accessedAt: now,
    expiresAt: now + ttlMs,
    value,
  };
  const schema = createCacheEntrySchema(valueSchema);
  return schema.parse(entry) as CacheEntry<T>;
}
