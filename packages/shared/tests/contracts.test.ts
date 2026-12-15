import { describe, expect, it } from "vitest";
import {
  BoxSchema,
  denormalizeBox,
  MAX_PATCH_BYTES,
  mapCropToSource,
  mapStripBoxToSourceSegment,
  normalizeBox,
  type OcrPage,
  OcrPageSchema,
  parseOcrOptions,
  parseOcrPage,
  parseTranslatePageRequest,
  parseTranslatePageResponse,
  parseWorkerError,
  parseWorkerHealth,
  type SeamSegment,
  sourceToStripPoint,
  stripToSourcePoint,
  type TranslatePageRequest,
  type TranslatePageResponse,
  validateTranslationCoverage,
} from "../src/contracts/index.js";

// Valid 4x4 WebP image (38 bytes, VP8 keyframe)
const VALID_WEBP_BASE64 = "UklGRh4AAABXRUJQVlA4TBEAAAAvA8AAAAfQ//73v/+BiOh/AAA=";

function makeValidOcrPage(overrides: Partial<OcrPage> = {}): OcrPage {
  return {
    version: 1,
    width: 800,
    height: 1200,
    pipelineVersion: "phase1-test-1",
    detectedLanguage: "ja",
    bubbles: [
      {
        id: "b1",
        textBox: { x: 0.1, y: 0.1, width: 0.2, height: 0.2 },
        innerBox: { x: 0.08, y: 0.08, width: 0.24, height: 0.24 },
        groupId: "g1",
        panelId: "p1",
        kind: "speech",
        vertical: true,
        sourceText: "今日の作戦を話そう！",
        confidence: 0.94,
        fillHex: "#FFFFFF",
      },
    ],
    patches: [
      {
        id: "b1",
        bounds: { x: 0.09, y: 0.09, width: 0.22, height: 0.22 },
        webpBase64: VALID_WEBP_BASE64,
      },
    ],
    timingMs: 142.5,
    ...overrides,
  };
}

function makeVp8xWebpBase64(width: number, height: number): string {
  const bytes = new Uint8Array(30);
  // "RIFF"
  bytes.set([0x52, 0x49, 0x46, 0x46], 0);
  // Chunk size = 22
  bytes[4] = 22;
  // "WEBP"
  bytes.set([0x57, 0x45, 0x42, 0x50], 8);
  // "VP8X"
  bytes.set([0x56, 0x50, 0x38, 0x58], 12);
  // VP8X chunk payload length = 10
  bytes[16] = 10;
  // Width - 1 (24-bit LE) at bytes 24..26
  const wMinus1 = width - 1;
  bytes[24] = wMinus1 & 0xff;
  bytes[25] = (wMinus1 >> 8) & 0xff;
  bytes[26] = (wMinus1 >> 16) & 0xff;
  // Height - 1 (24-bit LE) at bytes 27..29
  const hMinus1 = height - 1;
  bytes[27] = hMinus1 & 0xff;
  bytes[28] = (hMinus1 >> 8) & 0xff;
  bytes[29] = (hMinus1 >> 16) & 0xff;
  return Buffer.from(bytes).toString("base64");
}

describe("contracts v1 validation", () => {
  it("accepts valid empty, JA, KO, ZHS, and ZHT OCR pages", () => {
    const emptyPage = makeValidOcrPage({
      detectedLanguage: "unknown",
      bubbles: [],
      patches: [],
      timingMs: 12,
    });
    expect(parseOcrPage(emptyPage)).toEqual(emptyPage);

    for (const [lang, text] of [
      ["ja", "今日の作戦を話そう！"],
      ["ko", "오늘 밤에 출발한다!"],
      ["zh", "开门！这本龙书我找了很久。"],
      ["zh", "開門！這本龍書我找了很久。"],
    ] as const) {
      const page = makeValidOcrPage({
        detectedLanguage: lang,
        bubbles: [
          {
            id: "b1",
            textBox: { x: 0.2, y: 0.15, width: 0.3, height: 0.25 },
            kind: "speech",
            vertical: lang === "ja",
            sourceText: text,
            confidence: null,
          },
        ],
        patches: [],
      });
      expect(parseOcrPage(page).detectedLanguage).toBe(lang);
    }
  });

  it("rejects unsupported major versions", () => {
    expect(() => parseOcrPage({ ...makeValidOcrPage(), version: 2 })).toThrow();
    expect(() => parseOcrPage({ ...makeValidOcrPage(), version: 0 })).toThrow();
    expect(() =>
      parseWorkerHealth({
        version: 2,
        device: "cpu",
        languages: ["ja"],
        pipelineVersion: "1.0.0",
        inpainting: false,
        limits: { maxBytes: 16_777_216, maxPixels: 32_000_000, maxConcurrent: 1, maxQueue: 2 },
      }),
    ).toThrow();
    expect(() =>
      parseWorkerError({
        version: 0,
        code: "queue_full",
        retryable: true,
      }),
    ).toThrow();
  });

  it("rejects unknown wire properties on strict contract schemas", () => {
    expect(() => parseOcrPage({ ...makeValidOcrPage(), unexpected: true })).toThrow();
    expect(() =>
      parseOcrOptions({
        sourceLang: "ja",
        readingDirection: "rtl",
        cleaning: "none",
        extraFlag: 1,
      }),
    ).toThrow();
    expect(() =>
      parseWorkerError({
        version: 1,
        code: "invalid_options",
        retryable: false,
        rawImageBase64: "leak",
      }),
    ).toThrow();
    expect(() =>
      parseTranslatePageRequest({
        pageId: "p1",
        sourceLang: "ja",
        targetLang: "en",
        readingDirection: "rtl",
        lines: [{ id: "b1", text: "hi" }],
        glossary: { seriesId: "s1", terms: [] },
        context: [],
        apiKey: "sk-should-fail",
      }),
    ).toThrow();
  });

  it("rejects invalid boxes (NaN, Infinity, negative origins, non-positive dims, edge > 1)", () => {
    const invalidBoxes = [
      { x: Number.NaN, y: 0.1, width: 0.2, height: 0.2 },
      { x: 0.1, y: Number.POSITIVE_INFINITY, width: 0.2, height: 0.2 },
      { x: -0.01, y: 0.1, width: 0.2, height: 0.2 },
      { x: 0.1, y: -0.1, width: 0.2, height: 0.2 },
      { x: 0.1, y: 0.1, width: 0, height: 0.2 },
      { x: 0.1, y: 0.1, width: 0.2, height: -0.2 },
      { x: 0.8, y: 0.1, width: 0.25, height: 0.2 },
      { x: 0.1, y: 0.9, width: 0.2, height: 0.15 },
    ];
    for (const box of invalidBoxes) {
      expect(() => BoxSchema.parse(box)).toThrow();
      expect(() =>
        parseOcrPage(
          makeValidOcrPage({
            bubbles: [
              {
                id: "b1",
                textBox: box,
                kind: "speech",
                vertical: false,
                sourceText: "hello",
                confidence: 0.9,
              },
            ],
            patches: [],
          }),
        ),
      ).toThrow();
    }
  });

  it("rejects duplicate bubble IDs, duplicate patch IDs, duplicate request/response line IDs, and cross-list ID collisions", () => {
    expect(() =>
      parseOcrPage(
        makeValidOcrPage({
          bubbles: [
            {
              id: "dup",
              textBox: { x: 0.1, y: 0.1, width: 0.2, height: 0.2 },
              kind: "speech",
              vertical: true,
              sourceText: "A",
              confidence: 0.8,
            },
            {
              id: "dup",
              textBox: { x: 0.4, y: 0.4, width: 0.2, height: 0.2 },
              kind: "speech",
              vertical: true,
              sourceText: "B",
              confidence: 0.8,
            },
          ],
          patches: [],
        }),
      ),
    ).toThrow(/duplicate/i);

    expect(() =>
      parseOcrPage(
        makeValidOcrPage({
          patches: [
            {
              id: "b1",
              bounds: { x: 0.1, y: 0.1, width: 0.2, height: 0.2 },
              webpBase64: VALID_WEBP_BASE64,
            },
            {
              id: "b1",
              bounds: { x: 0.1, y: 0.1, width: 0.2, height: 0.2 },
              webpBase64: VALID_WEBP_BASE64,
            },
          ],
        }),
      ),
    ).toThrow(/duplicate/i);

    expect(() =>
      parseTranslatePageRequest({
        pageId: "p1",
        sourceLang: "ja",
        targetLang: "en",
        readingDirection: "rtl",
        lines: [
          { id: "b1", text: "one" },
          { id: "b1", text: "two" },
        ],
        glossary: { seriesId: "s1", terms: [] },
        context: [],
      }),
    ).toThrow(/duplicate/i);

    expect(() =>
      parseTranslatePageResponse({
        lines: [
          { id: "b1", text: "one" },
          { id: "b1", text: "two" },
        ],
        failures: [],
        providerId: "p",
        model: "m",
      }),
    ).toThrow(/duplicate/i);

    expect(() =>
      parseTranslatePageResponse({
        lines: [{ id: "b1", text: "one" }],
        failures: [{ id: "b1", code: "missing" }],
        providerId: "p",
        model: "m",
      }),
    ).toThrow(/duplicate|both/i);
  });

  it("rejects orphan patches, invalid patch bounds, non-WebP/corrupt base64, and oversized patch payloads/dimensions", () => {
    // Orphan patch ID
    expect(() =>
      parseOcrPage(
        makeValidOcrPage({
          patches: [
            {
              id: "orphan-id",
              bounds: { x: 0.1, y: 0.1, width: 0.2, height: 0.2 },
              webpBase64: VALID_WEBP_BASE64,
            },
          ],
        }),
      ),
    ).toThrow(/orphan|bubble/i);

    // Invalid patch bounds
    expect(() =>
      OcrPageSchema.parse(
        makeValidOcrPage({
          patches: [
            {
              id: "b1",
              bounds: { x: 0.9, y: 0.1, width: 0.2, height: 0.2 },
              webpBase64: VALID_WEBP_BASE64,
            },
          ],
        }),
      ),
    ).toThrow();

    // Data URL prefix instead of raw base64
    expect(() =>
      parseOcrPage(
        makeValidOcrPage({
          patches: [
            {
              id: "b1",
              bounds: { x: 0.1, y: 0.1, width: 0.2, height: 0.2 },
              webpBase64: `data:image/webp;base64,${VALID_WEBP_BASE64}`,
            },
          ],
        }),
      ),
    ).toThrow();

    // Valid base64 but not a WebP RIFF container
    expect(() =>
      parseOcrPage(
        makeValidOcrPage({
          patches: [
            {
              id: "b1",
              bounds: { x: 0.1, y: 0.1, width: 0.2, height: 0.2 },
              webpBase64: Buffer.from("not-a-webp-image-header-at-all").toString("base64"),
            },
          ],
        }),
      ),
    ).toThrow();

    // Pixel-bomb WebP VP8X header (> 32 MP)
    expect(() =>
      parseOcrPage(
        makeValidOcrPage({
          patches: [
            {
              id: "b1",
              bounds: { x: 0.1, y: 0.1, width: 0.2, height: 0.2 },
              webpBase64: makeVp8xWebpBase64(8000, 8000),
            },
          ],
        }),
      ),
    ).toThrow();

    // Oversized base64 string exceeding MAX_PATCH_BYTES
    const hugeRaw = Buffer.alloc(MAX_PATCH_BYTES + 64, 0x41);
    hugeRaw.set([0x52, 0x49, 0x46, 0x46], 0);
    hugeRaw.set([0x57, 0x45, 0x42, 0x50], 8);
    expect(() =>
      parseOcrPage(
        makeValidOcrPage({
          patches: [
            {
              id: "b1",
              bounds: { x: 0.1, y: 0.1, width: 0.2, height: 0.2 },
              webpBase64: hugeRaw.toString("base64"),
            },
          ],
        }),
      ),
    ).toThrow();
  });

  it("rejects invalid confidence scores and non-6-digit hex colors", () => {
    for (const confidence of [-0.01, 1.01, Number.NaN]) {
      expect(() =>
        parseOcrPage(
          makeValidOcrPage({
            bubbles: [
              {
                id: "b1",
                textBox: { x: 0.1, y: 0.1, width: 0.2, height: 0.2 },
                kind: "speech",
                vertical: true,
                sourceText: "test",
                confidence,
              },
            ],
            patches: [],
          }),
        ),
      ).toThrow();
    }

    for (const fillHex of ["#FFF", "#12345678", "FFFFFF", "white", "#GGGGGG"]) {
      expect(() =>
        parseOcrPage(
          makeValidOcrPage({
            bubbles: [
              {
                id: "b1",
                textBox: { x: 0.1, y: 0.1, width: 0.2, height: 0.2 },
                kind: "speech",
                vertical: true,
                sourceText: "test",
                confidence: 0.9,
                fillHex,
              },
            ],
            patches: [],
          }),
        ),
      ).toThrow();
    }
  });

  it("enforces complete 1-to-1 coverage across translation lines and failures", () => {
    const request: TranslatePageRequest = {
      pageId: "page-1",
      sourceLang: "ja",
      targetLang: "en",
      readingDirection: "rtl",
      lines: [
        { id: "b1", text: "おはよう" },
        { id: "b2", text: "行くぞ" },
      ],
      glossary: { seriesId: "series-1", terms: [] },
      context: [],
    };

    const validResponse: TranslatePageResponse = {
      lines: [{ id: "b1", text: "Good morning." }],
      failures: [{ id: "b2", code: "missing" }],
      providerId: "local-ollama",
      model: "qwen2.5",
    };
    expect(validateTranslationCoverage(request, validResponse)).toEqual(validResponse);

    // Missing b2
    expect(() =>
      validateTranslationCoverage(request, {
        lines: [{ id: "b1", text: "Good morning." }],
        failures: [],
        providerId: "local-ollama",
        model: "qwen2.5",
      }),
    ).toThrow(/missing/i);

    // Extra / unknown ID
    expect(() =>
      validateTranslationCoverage(request, {
        lines: [
          { id: "b1", text: "Good morning." },
          { id: "b2", text: "Let's go." },
          { id: "b3", text: "Foreign line" },
        ],
        failures: [],
        providerId: "local-ollama",
        model: "qwen2.5",
      }),
    ).toThrow(/unknown|unexpected|extra/i);
  });
});

describe("coordinate and seam strip transforms", () => {
  it("normalizes, denormalizes, and maps crop boxes into source space", () => {
    const norm = normalizeBox({ x: 100, y: 300, width: 200, height: 600 }, 1000, 1200);
    expect(norm).toEqual({ x: 0.1, y: 0.25, width: 0.2, height: 0.5 });

    const px = denormalizeBox(norm, 1000, 1200);
    expect(px.x).toBeCloseTo(100, 6);
    expect(px.y).toBeCloseTo(300, 6);
    expect(px.width).toBeCloseTo(200, 6);
    expect(px.height).toBeCloseTo(600, 6);

    const mapped = mapCropToSource(
      { x: 0.25, y: 0.5, width: 0.5, height: 0.25 },
      { x: 0.2, y: 0.4, width: 0.4, height: 0.5 },
    );
    expect(mapped.x).toBeCloseTo(0.3, 6);
    expect(mapped.y).toBeCloseTo(0.65, 6);
    expect(mapped.width).toBeCloseTo(0.2, 6);
    expect(mapped.height).toBeCloseTo(0.125, 6);
  });

  it("inverts seam strip coordinates accurately across unequal widths, unequal heights, and fractional scales", () => {
    // Page A: 800x1200 bottom band [y: 900..1200] (300px tall, full width 800) scaled by 0.75 -> 600x225 at strip (150, 0)
    // Page B: 1200x1600 top band [y: 0..400] (400px tall, full width 1200) scaled by 0.5 -> 600x200 at strip (150, 225)
    // Total strip canvas: 900x425 (note horizontal offset 150px!)
    const stripSize = { width: 900, height: 425 };
    const segA: SeamSegment = {
      sourceId: "page-a",
      sourceWidth: 800,
      sourceHeight: 1200,
      cropLeft: 0,
      cropTop: 900,
      cropWidth: 800,
      cropHeight: 300,
      offsetX: 150,
      offsetY: 0,
      scaleX: 0.75,
      scaleY: 0.75,
    };
    const segB: SeamSegment = {
      sourceId: "page-b",
      sourceWidth: 1200,
      sourceHeight: 1600,
      cropLeft: 0,
      cropTop: 0,
      cropWidth: 1200,
      cropHeight: 400,
      offsetX: 150,
      offsetY: 225,
      scaleX: 0.5,
      scaleY: 0.5,
    };

    // Scalar round-trip for stripY = offset + (sourceY - cropTop) * scale
    const stripPt = sourceToStripPoint(240, 1080, segA);
    expect(stripPt.x).toBeCloseTo(150 + 240 * 0.75, 6);
    expect(stripPt.y).toBeCloseTo(0 + (1080 - 900) * 0.75, 6);
    const invPt = stripToSourcePoint(stripPt.x, stripPt.y, segA);
    expect(invPt.x).toBeCloseTo(240, 6);
    expect(invPt.y).toBeCloseTo(1080, 6);

    // A balloon crossing the seam at strip x=[300..600], y=[150..300]
    const seamStripBox = normalizeBox(
      { x: 300, y: 150, width: 300, height: 150 },
      stripSize.width,
      stripSize.height,
    );
    const clippedA = mapStripBoxToSourceSegment(seamStripBox, stripSize, segA);
    const clippedB = mapStripBoxToSourceSegment(seamStripBox, stripSize, segB);

    expect(clippedA).not.toBeNull();
    expect(clippedB).not.toBeNull();

    // On Page A (800x1200): strip x [300..600] -> (x-150)/0.75 = [200..600] -> norm x=0.25, width=0.5
    // strip y [150..225] -> 900 + [150..225]/0.75 = [1100..1200] -> norm y=1100/1200, height=100/1200
    expect(clippedA?.x).toBeCloseTo(0.25, 6);
    expect(clippedA?.width).toBeCloseTo(0.5, 6);
    expect(clippedA?.y).toBeCloseTo(1100 / 1200, 6);
    expect(clippedA?.height).toBeCloseTo(100 / 1200, 6);

    // On Page B (1200x1600): strip x [300..600] -> (x-150)/0.5 = [300..900] -> norm x=0.25, width=0.5
    // strip y [225..300] -> 0 + ([225..300]-225)/0.5 = [0..150] -> norm y=0, height=150/1600
    expect(clippedB?.x).toBeCloseTo(0.25, 6);
    expect(clippedB?.width).toBeCloseTo(0.5, 6);
    expect(clippedB?.y).toBeCloseTo(0, 6);
    expect(clippedB?.height).toBeCloseTo(150 / 1600, 6);

    // A balloon wholly inside Page A (strip y=[30..120]) must return null for Page B
    const pageAOnlyStripBox = normalizeBox(
      { x: 210, y: 30, width: 150, height: 90 },
      stripSize.width,
      stripSize.height,
    );
    expect(mapStripBoxToSourceSegment(pageAOnlyStripBox, stripSize, segB)).toBeNull();
  });
});
