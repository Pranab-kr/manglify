# API and storage contracts

Phase 1 implements these shapes in `packages/shared/src/contracts/`. Export JSON Schema and shared valid and invalid fixtures under `contracts/v1/`. Phase 2 checks Pydantic against those fixtures. Reject unsupported major versions, unknown wire properties, invalid ranges and duplicate IDs.

## Worker HTTP v1

| Operation | Request | Response |
| --- | --- | --- |
| `GET /health` | No content | `{version:1, device, languages, pipelineVersion, inpainting, limits}` with configured byte, pixel and concurrency limits |
| `POST /api/v1/ocr` | One JPEG, PNG or WebP binary body with matching Content-Type. Query fields `sourceLang`, `readingDirection` and `cleaning` are required. | `OcrPage` referencing the decoded, upright request image |
| Cancel | Client aborts the request | Drop queued work, check disconnect between tiles and release request buffers |

Use a raw byte stream, enforce limits while reading and check decoded dimensions before allocating a full raster. Return `{version:1, code, retryable}` without source data. Use 400 for invalid options, 401/403 for denied access, 413 for size limits, 415 for unsupported formats, 422 for undecodable data, 429 for a full queue and 503 for unavailable models. An empty page returns 200 with empty arrays.

```ts
type SourceLanguage = "auto" | "ja" | "ko" | "zh";
type TargetLanguage = "en";
type ReadingDirection = "rtl" | "ltr" | "vertical-strip";
type Cleaning = "none" | "solid" | "inpaint";
type OcrOptions = {
  sourceLang: SourceLanguage;
  readingDirection: ReadingDirection;
  cleaning: Cleaning;
};
type Box = { x: number; y: number; width: number; height: number };
type OcrBubble = {
  id: string;
  textBox: Box;
  innerBox?: Box;
  groupId?: string;
  panelId?: string;
  kind: "speech" | "caption" | "sfx" | "unknown";
  vertical: boolean;
  sourceText: string;
  confidence: number | null;
  fillHex?: string;
};
type TemporaryPatch = { id: string; bounds: Box; webpBase64: string };
type OcrPage = {
  version: 1;
  width: number;
  height: number;
  pipelineVersion: string;
  detectedLanguage: "ja" | "ko" | "zh" | "unknown";
  bubbles: OcrBubble[];
  patches: TemporaryPatch[];
  timingMs: number;
};
type Line = { id: string; text: string };
type SeriesGlossary = {
  seriesId: string;
  terms: { source: string; target: string; notes?: string }[];
  tone?: string;
};
type PageContextWindow = { pageIndex: number; source: string; translated: string }[];
type TranslatePageRequest = {
  pageId: string;
  sourceLang: SourceLanguage;
  targetLang: TargetLanguage;
  readingDirection: ReadingDirection;
  lines: Line[];
  glossary: SeriesGlossary;
  context: PageContextWindow;
};
type TranslatePageResponse = {
  lines: Line[];
  failures: { id: string; code: "missing" | "invalid" | "refused" | "unavailable" }[];
  providerId: string;
  model: string;
};
type OcrRecord = Pick<OcrPage, "width" | "height" | "pipelineVersion" | "detectedLanguage" | "bubbles">;
type TranslationRecord = Pick<TranslatePageResponse, "lines" | "providerId" | "model">;
type CacheEntry<T extends OcrRecord | TranslationRecord> = {
  key: string;
  createdAt: number;
  accessedAt: number;
  expiresAt: number;
  value: T;
};
```

Boxes use finite fractions of the upright image from the top left. Require positive dimensions, nonnegative origins and right/bottom edges at most 1. A patch has its own bounds, a valid region ID and bounded decoded dimensions. Confidence is 0–1 or null. Allow only six-digit hex colors. Text regions, safe interiors and patch bounds are separate. [Seam mapping](OCR_PIPELINE.md) happens before layout.

The translation call is a **client function** `translatePage(request, provider, signal): Promise<TranslatePageResponse>`, where `provider` is [ProviderConfig](AI_PROVIDERS.md). Only send ordered lines, language instructions, relevant terms and context to the model. The client adds provenance and errors. Each requested ID occurs once across successes and failures. Never associate by array position.

One response represents one destination. Keep a separate response for any retry on another provider. A page with mixed results tracks the producing response for each ID. The same page can therefore show two provider names without mislabeling a cached line.

## Separate local stores

Use SHA-256 over versioned, canonical JSON with sorted object keys and preserved array order. Distinguish omitted values from empty values. Store keys and values per local profile. Never include API keys, authorization headers or signed URLs. A TypeScript `Pick` describes allowed fields but cannot remove extra properties at runtime. Construct and parse the record before writing.

| Store | Inputs to hash | Allowlisted value |
| --- | --- | --- |
| OCR | Digest of the exact submitted bytes, crop and seam mapping, requested language, direction, pipeline version and detection options | Dimensions, detected language, version and sanitized `OcrBubble[]` |
| Translation | OCR key or vision input digest, ordered corrected lines and IDs, effective language pair, direction, mode, opaque provider identity and revision, actual model, generation settings, prompt version and digest, glossary digest, context digest | Validated lines, model and provider identity |
| Edits | Local project ID, stable source digest, region ID and revision | Corrected text, normalized boxes and typography overrides |

Construct fresh records field by field, validate them strictly, then attach creation, access and expiry timestamps. Never persist a whole response, patch, file, mask, prompt, data URL or raw provider payload. Invalidate translation on a corrected line or relevant context change. Reuse unaffected OCR. Separate fallback results by actual destination. Only reuse a page translation when complete, or retain successful individual lines under the exact request digest and retry missing IDs. See [retention](PRIVACY.md).
