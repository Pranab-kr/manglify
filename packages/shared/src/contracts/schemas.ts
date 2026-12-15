import { z } from "zod";

export const CONTRACT_VERSION = 1 as const;
export const MAX_PATCH_BYTES = 4 * 1024 * 1024;
export const MAX_PATCH_BASE64_LENGTH = Math.ceil(MAX_PATCH_BYTES / 3) * 4;
export const MAX_PATCH_PIXELS = 32_000_000;

const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;
const HEX_COLOR_PATTERN = /^#[0-9A-Fa-f]{6}$/;

export class ContractValidationError extends Error {
  readonly issues: readonly string[];

  constructor(message: string, issues: readonly string[] = []) {
    super(message);
    this.name = "ContractValidationError";
    this.issues = issues;
  }
}

export interface WebpDimensions {
  readonly width: number;
  readonly height: number;
  readonly byteLength: number;
}

function decodeBase64Bytes(base64: string): Uint8Array | null {
  if (
    base64.length === 0 ||
    base64.length > MAX_PATCH_BASE64_LENGTH ||
    base64.length % 4 !== 0 ||
    !BASE64_PATTERN.test(base64)
  ) {
    return null;
  }

  try {
    const binary = globalThis.atob(base64);
    if (binary.length === 0 || binary.length > MAX_PATCH_BYTES) {
      return null;
    }
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  } catch {
    return null;
  }
}

function readFourCC(bytes: Uint8Array, offset: number): string {
  return String.fromCharCode(
    bytes[offset] ?? 0,
    bytes[offset + 1] ?? 0,
    bytes[offset + 2] ?? 0,
    bytes[offset + 3] ?? 0,
  );
}

function readUint16LE(bytes: Uint8Array, offset: number): number {
  return (bytes[offset] ?? 0) | ((bytes[offset + 1] ?? 0) << 8);
}

function readUint24LE(bytes: Uint8Array, offset: number): number {
  return (bytes[offset] ?? 0) | ((bytes[offset + 1] ?? 0) << 8) | ((bytes[offset + 2] ?? 0) << 16);
}

export function inspectWebpBase64(webpBase64: string): WebpDimensions | null {
  const bytes = decodeBase64Bytes(webpBase64);
  if (!bytes || bytes.length < 25) {
    return null;
  }
  if (readFourCC(bytes, 0) !== "RIFF" || readFourCC(bytes, 8) !== "WEBP") {
    return null;
  }

  const chunkType = readFourCC(bytes, 12);
  let width = 0;
  let height = 0;

  if (chunkType === "VP8 ") {
    if (bytes.length < 30 || bytes[23] !== 0x9d || bytes[24] !== 0x01 || bytes[25] !== 0x2a) {
      return null;
    }
    width = readUint16LE(bytes, 26) & 0x3fff;
    height = readUint16LE(bytes, 28) & 0x3fff;
  } else if (chunkType === "VP8L") {
    if (bytes.length < 25 || bytes[20] !== 0x2f) {
      return null;
    }
    const b0 = bytes[21] ?? 0;
    const b1 = bytes[22] ?? 0;
    const b2 = bytes[23] ?? 0;
    const b3 = bytes[24] ?? 0;
    width = (b0 | ((b1 & 0x3f) << 8)) + 1;
    height = (((b1 >> 6) | (b2 << 2) | ((b3 & 0x0f) << 10)) & 0x3fff) + 1;
  } else if (chunkType === "VP8X") {
    if (bytes.length < 30) {
      return null;
    }
    width = readUint24LE(bytes, 24) + 1;
    height = readUint24LE(bytes, 27) + 1;
  } else {
    return null;
  }

  if (width <= 0 || height <= 0 || width * height > MAX_PATCH_PIXELS) {
    return null;
  }

  return { width, height, byteLength: bytes.length };
}

export const SourceLanguageSchema = z.enum(["auto", "ja", "ko", "zh"]);
export type SourceLanguage = z.infer<typeof SourceLanguageSchema>;

export const TargetLanguageSchema = z.enum(["en"]);
export type TargetLanguage = z.infer<typeof TargetLanguageSchema>;

export const ReadingDirectionSchema = z.enum(["rtl", "ltr", "vertical-strip"]);
export type ReadingDirection = z.infer<typeof ReadingDirectionSchema>;

export const CleaningSchema = z.enum(["none", "solid", "inpaint"]);
export type Cleaning = z.infer<typeof CleaningSchema>;

export const OcrOptionsSchema = z.strictObject({
  sourceLang: SourceLanguageSchema,
  readingDirection: ReadingDirectionSchema,
  cleaning: CleaningSchema,
});
export type OcrOptions = z.infer<typeof OcrOptionsSchema>;

export const BoxSchema = z
  .strictObject({
    x: z.number().finite().min(0).max(1),
    y: z.number().finite().min(0).max(1),
    width: z.number().finite().gt(0).max(1),
    height: z.number().finite().gt(0).max(1),
  })
  .superRefine((box, ctx) => {
    if (box.x + box.width > 1) {
      ctx.addIssue({
        code: "custom",
        path: ["width"],
        message: "Box right edge (x + width) must be at most 1.",
      });
    }
    if (box.y + box.height > 1) {
      ctx.addIssue({
        code: "custom",
        path: ["height"],
        message: "Box bottom edge (y + height) must be at most 1.",
      });
    }
  });
export type Box = z.infer<typeof BoxSchema>;

export const BubbleKindSchema = z.enum(["speech", "caption", "sfx", "unknown"]);
export type BubbleKind = z.infer<typeof BubbleKindSchema>;

export const HexColorSchema = z
  .string()
  .regex(HEX_COLOR_PATTERN, "Color must be a 6-digit hex value (#RRGGBB).");

export const OcrBubbleSchema = z.strictObject({
  id: z.string().min(1),
  textBox: BoxSchema,
  innerBox: BoxSchema.optional(),
  groupId: z.string().min(1).optional(),
  panelId: z.string().min(1).optional(),
  kind: BubbleKindSchema,
  vertical: z.boolean(),
  sourceText: z.string(),
  confidence: z.number().finite().min(0).max(1).nullable(),
  fillHex: HexColorSchema.optional(),
});
export type OcrBubble = z.infer<typeof OcrBubbleSchema>;

export const TemporaryPatchSchema = z
  .strictObject({
    id: z.string().min(1),
    bounds: BoxSchema,
    webpBase64: z.string().min(1).max(MAX_PATCH_BASE64_LENGTH),
  })
  .superRefine((patch, ctx) => {
    const info = inspectWebpBase64(patch.webpBase64);
    if (!info) {
      ctx.addIssue({
        code: "custom",
        path: ["webpBase64"],
        message:
          "TemporaryPatch.webpBase64 must be valid bounded raw base64 WebP data within pixel limits.",
      });
    }
  });
export type TemporaryPatch = z.infer<typeof TemporaryPatchSchema>;

export const DetectedLanguageSchema = z.enum(["ja", "ko", "zh", "unknown"]);
export type DetectedLanguage = z.infer<typeof DetectedLanguageSchema>;

export const OcrPageSchema = z
  .strictObject({
    version: z.literal(CONTRACT_VERSION),
    width: z.number().int().positive(),
    height: z.number().int().positive(),
    pipelineVersion: z.string().min(1),
    detectedLanguage: DetectedLanguageSchema,
    bubbles: z.array(OcrBubbleSchema),
    patches: z.array(TemporaryPatchSchema),
    timingMs: z.number().finite().min(0),
  })
  .superRefine((page, ctx) => {
    const bubbleIds = new Set<string>();
    for (let i = 0; i < page.bubbles.length; i += 1) {
      const bubble = page.bubbles[i];
      if (!bubble) continue;
      if (bubbleIds.has(bubble.id)) {
        ctx.addIssue({
          code: "custom",
          path: ["bubbles", i, "id"],
          message: `Duplicate bubble ID "${bubble.id}".`,
        });
      }
      bubbleIds.add(bubble.id);
    }

    const patchIds = new Set<string>();
    for (let i = 0; i < page.patches.length; i += 1) {
      const patch = page.patches[i];
      if (!patch) continue;
      if (patchIds.has(patch.id)) {
        ctx.addIssue({
          code: "custom",
          path: ["patches", i, "id"],
          message: `Duplicate patch ID "${patch.id}".`,
        });
      }
      patchIds.add(patch.id);
      if (!bubbleIds.has(patch.id)) {
        ctx.addIssue({
          code: "custom",
          path: ["patches", i, "id"],
          message: `Orphan patch ID "${patch.id}" does not reference an existing bubble.`,
        });
      }
    }
  });
export type OcrPage = z.infer<typeof OcrPageSchema>;

export const WorkerLimitsSchema = z.strictObject({
  maxBytes: z.number().int().positive(),
  maxPixels: z.number().int().positive(),
  maxConcurrent: z.number().int().positive(),
  maxQueue: z.number().int().nonnegative(),
});
export type WorkerLimits = z.infer<typeof WorkerLimitsSchema>;

export const WorkerHealthResponseSchema = z.strictObject({
  version: z.literal(CONTRACT_VERSION),
  device: z.string().min(1),
  languages: z.array(z.enum(["ja", "ko", "zh"])).min(1),
  pipelineVersion: z.string().min(1),
  inpainting: z.boolean(),
  limits: WorkerLimitsSchema,
});
export type WorkerHealthResponse = z.infer<typeof WorkerHealthResponseSchema>;

export const WorkerErrorCodeSchema = z.enum([
  "invalid_options",
  "unauthorized",
  "forbidden",
  "payload_too_large",
  "unsupported_media_type",
  "undecodable_image",
  "queue_full",
  "model_unavailable",
  "internal_error",
]);
export type WorkerErrorCode = z.infer<typeof WorkerErrorCodeSchema>;

export const WorkerErrorResponseSchema = z.strictObject({
  version: z.literal(CONTRACT_VERSION),
  code: WorkerErrorCodeSchema,
  retryable: z.boolean(),
});
export type WorkerErrorResponse = z.infer<typeof WorkerErrorResponseSchema>;

export const LineSchema = z.strictObject({
  id: z.string().min(1),
  text: z.string(),
});
export type Line = z.infer<typeof LineSchema>;

export const SeriesGlossaryTermSchema = z.strictObject({
  source: z.string().min(1),
  target: z.string().min(1),
  notes: z.string().optional(),
});
export type SeriesGlossaryTerm = z.infer<typeof SeriesGlossaryTermSchema>;

export const SeriesGlossarySchema = z.strictObject({
  seriesId: z.string().min(1),
  terms: z.array(SeriesGlossaryTermSchema),
  tone: z.string().optional(),
});
export type SeriesGlossary = z.infer<typeof SeriesGlossarySchema>;

export const PageContextEntrySchema = z.strictObject({
  pageIndex: z.number().int().nonnegative(),
  source: z.string(),
  translated: z.string(),
});
export type PageContextEntry = z.infer<typeof PageContextEntrySchema>;

export const PageContextWindowSchema = z.array(PageContextEntrySchema);
export type PageContextWindow = z.infer<typeof PageContextWindowSchema>;

export const TranslatePageRequestSchema = z
  .strictObject({
    pageId: z.string().min(1),
    sourceLang: SourceLanguageSchema,
    targetLang: TargetLanguageSchema,
    readingDirection: ReadingDirectionSchema,
    lines: z.array(LineSchema),
    glossary: SeriesGlossarySchema,
    context: PageContextWindowSchema,
  })
  .superRefine((req, ctx) => {
    const seen = new Set<string>();
    for (let i = 0; i < req.lines.length; i += 1) {
      const line = req.lines[i];
      if (!line) continue;
      if (seen.has(line.id)) {
        ctx.addIssue({
          code: "custom",
          path: ["lines", i, "id"],
          message: `Duplicate request line ID "${line.id}".`,
        });
      }
      seen.add(line.id);
    }
  });
export type TranslatePageRequest = z.infer<typeof TranslatePageRequestSchema>;

export const TranslationFailureCodeSchema = z.enum([
  "missing",
  "invalid",
  "refused",
  "unavailable",
]);
export type TranslationFailureCode = z.infer<typeof TranslationFailureCodeSchema>;

export const TranslationFailureSchema = z.strictObject({
  id: z.string().min(1),
  code: TranslationFailureCodeSchema,
});
export type TranslationFailure = z.infer<typeof TranslationFailureSchema>;

export const TranslatePageResponseSchema = z
  .strictObject({
    lines: z.array(LineSchema),
    failures: z.array(TranslationFailureSchema),
    providerId: z.string().min(1),
    model: z.string().min(1),
  })
  .superRefine((res, ctx) => {
    const lineIds = new Set<string>();
    for (let i = 0; i < res.lines.length; i += 1) {
      const line = res.lines[i];
      if (!line) continue;
      if (lineIds.has(line.id)) {
        ctx.addIssue({
          code: "custom",
          path: ["lines", i, "id"],
          message: `Duplicate response line ID "${line.id}".`,
        });
      }
      lineIds.add(line.id);
    }

    const failureIds = new Set<string>();
    for (let i = 0; i < res.failures.length; i += 1) {
      const failure = res.failures[i];
      if (!failure) continue;
      if (failureIds.has(failure.id)) {
        ctx.addIssue({
          code: "custom",
          path: ["failures", i, "id"],
          message: `Duplicate response failure ID "${failure.id}".`,
        });
      }
      if (lineIds.has(failure.id)) {
        ctx.addIssue({
          code: "custom",
          path: ["failures", i, "id"],
          message: `ID "${failure.id}" cannot appear in both lines and failures.`,
        });
      }
      failureIds.add(failure.id);
    }
  });
export type TranslatePageResponse = z.infer<typeof TranslatePageResponseSchema>;

export const OcrRecordSchema = z
  .strictObject({
    width: z.number().int().positive(),
    height: z.number().int().positive(),
    pipelineVersion: z.string().min(1),
    detectedLanguage: DetectedLanguageSchema,
    bubbles: z.array(OcrBubbleSchema),
  })
  .superRefine((record, ctx) => {
    const seen = new Set<string>();
    for (let i = 0; i < record.bubbles.length; i += 1) {
      const bubble = record.bubbles[i];
      if (!bubble) continue;
      if (seen.has(bubble.id)) {
        ctx.addIssue({
          code: "custom",
          path: ["bubbles", i, "id"],
          message: `Duplicate bubble ID "${bubble.id}" in OCR record.`,
        });
      }
      seen.add(bubble.id);
    }
  });
export type OcrRecord = z.infer<typeof OcrRecordSchema>;

export const TranslationRecordSchema = z
  .strictObject({
    lines: z.array(LineSchema),
    providerId: z.string().min(1),
    model: z.string().min(1),
  })
  .superRefine((record, ctx) => {
    const seen = new Set<string>();
    for (let i = 0; i < record.lines.length; i += 1) {
      const line = record.lines[i];
      if (!line) continue;
      if (seen.has(line.id)) {
        ctx.addIssue({
          code: "custom",
          path: ["lines", i, "id"],
          message: `Duplicate line ID "${line.id}" in translation record.`,
        });
      }
      seen.add(line.id);
    }
  });
export type TranslationRecord = z.infer<typeof TranslationRecordSchema>;

export const EditTypographySchema = z.strictObject({
  fontFamily: z.string().min(1).optional(),
  fontSizePx: z.number().finite().positive().optional(),
  colorHex: HexColorSchema.optional(),
  fillHex: HexColorSchema.optional(),
  align: z.enum(["left", "center", "right"]).optional(),
  lineHeight: z.number().finite().positive().optional(),
});
export type EditTypography = z.infer<typeof EditTypographySchema>;

export const EditRecordSchema = z.strictObject({
  projectId: z.string().min(1),
  sourceDigest: z.string().min(1),
  regionId: z.string().min(1),
  revision: z.number().int().nonnegative(),
  correctedSourceText: z.string().optional(),
  correctedTranslation: z.string().optional(),
  textBox: BoxSchema.optional(),
  innerBox: BoxSchema.optional(),
  typography: EditTypographySchema.optional(),
});
export type EditRecord = z.infer<typeof EditRecordSchema>;

export type CacheEntryValue = OcrRecord | TranslationRecord | EditRecord;

export interface CacheEntry<
  T extends OcrRecord | TranslationRecord | EditRecord = OcrRecord | TranslationRecord,
> {
  key: string;
  createdAt: number;
  accessedAt: number;
  expiresAt: number;
  value: T;
}

export function createCacheEntrySchema<TSchema extends z.ZodTypeAny>(valueSchema: TSchema) {
  return z.strictObject({
    key: z.string().min(1),
    createdAt: z.number().finite().nonnegative(),
    accessedAt: z.number().finite().nonnegative(),
    expiresAt: z.number().finite().nonnegative(),
    value: valueSchema,
  });
}

export const OcrCacheEntrySchema = createCacheEntrySchema(OcrRecordSchema);
export const TranslationCacheEntrySchema = createCacheEntrySchema(TranslationRecordSchema);
export const EditCacheEntrySchema = createCacheEntrySchema(EditRecordSchema);

function parseWithSchema<T>(schema: z.ZodType<T>, input: unknown, label: string): T {
  const result = schema.safeParse(input);
  if (!result.success) {
    const issues = result.error.issues.map((issue) => {
      const path = issue.path.length > 0 ? issue.path.join(".") : "<root>";
      return `${path}: ${issue.message}`;
    });
    throw new ContractValidationError(`Invalid ${label}: ${issues.join("; ")}`, issues);
  }
  return result.data;
}

export function parseOcrOptions(input: unknown): OcrOptions {
  return parseWithSchema(OcrOptionsSchema, input, "OcrOptions");
}

export function parseOcrPage(input: unknown): OcrPage {
  return parseWithSchema(OcrPageSchema, input, "OcrPage");
}

export function parseWorkerHealth(input: unknown): WorkerHealthResponse {
  return parseWithSchema(WorkerHealthResponseSchema, input, "WorkerHealthResponse");
}

export function parseWorkerError(input: unknown): WorkerErrorResponse {
  return parseWithSchema(WorkerErrorResponseSchema, input, "WorkerErrorResponse");
}

export function parseTranslatePageRequest(input: unknown): TranslatePageRequest {
  return parseWithSchema(TranslatePageRequestSchema, input, "TranslatePageRequest");
}

export function parseTranslatePageResponse(input: unknown): TranslatePageResponse {
  return parseWithSchema(TranslatePageResponseSchema, input, "TranslatePageResponse");
}

export function validateTranslationCoverage(
  request: TranslatePageRequest,
  response: TranslatePageResponse,
): TranslatePageResponse {
  const parsedRequest = parseTranslatePageRequest(request);
  const parsedResponse = parseTranslatePageResponse(response);

  const requestedIds = new Set(parsedRequest.lines.map((line) => line.id));
  const coveredIds = new Set<string>();
  const extraIds: string[] = [];

  for (const line of parsedResponse.lines) {
    if (!requestedIds.has(line.id)) {
      extraIds.push(line.id);
    }
    coveredIds.add(line.id);
  }

  for (const failure of parsedResponse.failures) {
    if (!requestedIds.has(failure.id)) {
      extraIds.push(failure.id);
    }
    coveredIds.add(failure.id);
  }

  const missingIds = parsedRequest.lines.map((line) => line.id).filter((id) => !coveredIds.has(id));

  const issues: string[] = [];
  if (missingIds.length > 0) {
    issues.push(`Missing output IDs: ${missingIds.join(", ")}`);
  }
  if (extraIds.length > 0) {
    issues.push(`Unexpected extra output IDs: ${extraIds.join(", ")}`);
  }
  if (issues.length > 0) {
    throw new ContractValidationError(
      `Translation coverage mismatch: ${issues.join("; ")}`,
      issues,
    );
  }

  return parsedResponse;
}
