import { type Box, BoxSchema, type Line } from "../contracts/index.js";
import type { ProviderMode } from "./types.js";

export interface ParsedCandidateBox {
  id: string;
  box: Box;
}

export interface ParsedProviderBatch {
  verifiedLines: Line[];
  missingIds: string[];
  emptyLineIds: string[];
  unknownIds: string[];
  duplicateIds: string[];
  refused: boolean;
  truncated: boolean;
  invalidOutput: boolean;
  candidateBoxes: ParsedCandidateBox[];
  requiresGeometryReview: boolean;
  usage: {
    promptTokens?: number | undefined;
    completionTokens?: number | undefined;
    totalTokens?: number | undefined;
  };
}

const LEADING_THINK_BLOCK = /^\s*(?:<think>[\s\S]*?<\/think>\s*)+/i;
const ENCLOSING_FENCE = /^```(?:json)?\s*\r?\n?([\s\S]*?)\r?\n?```\s*$/i;
const REFUSAL_BOILERPLATE =
  /\b(?:i\s+(?:cannot|can't|am\s+unable\s+to)\s+(?:fulfill|assist|comply|translate)|violates\s+(?:our|the|my)?\s*(?:safety|content|usage)\s*policy)\b/i;

function extractJsonSubstring(text: string): string | null {
  const firstBrace = text.indexOf("{");
  const firstBracket = text.indexOf("[");
  const openChar =
    firstBrace === -1 ? "[" : firstBracket === -1 ? "{" : firstBracket < firstBrace ? "[" : "{";
  const closeChar = openChar === "{" ? "}" : "]";
  const start = openChar === "{" ? firstBrace : firstBracket;
  if (start === -1) {
    return null;
  }
  let inString = false;
  let escaped = false;
  let depth = 0;

  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
    } else if (ch === openChar) {
      depth += 1;
    } else if (ch === closeChar) {
      depth -= 1;
      if (depth === 0) {
        return text.slice(start, i + 1);
      }
    }
  }
  return null;
}

function salvageTruncatedLineObjects(text: string): unknown[] {
  const linesKeyMatch = /"lines"\s*:\s*\[/.exec(text);
  if (!linesKeyMatch) {
    return [];
  }
  const arrayStart = linesKeyMatch.index + linesKeyMatch[0].length;
  const salvaged: unknown[] = [];

  let i = arrayStart;
  while (i < text.length) {
    const ch = text[i];
    if (ch === "]") {
      break;
    }
    if (ch !== "{") {
      i += 1;
      continue;
    }

    const objStart = i;
    let inString = false;
    let escaped = false;
    let depth = 0;
    let closedAt = -1;

    for (let j = objStart; j < text.length; j += 1) {
      const c = text[j];
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (c === "\\") {
          escaped = true;
        } else if (c === '"') {
          inString = false;
        }
        continue;
      }
      if (c === '"') {
        inString = true;
      } else if (c === "{") {
        depth += 1;
      } else if (c === "}") {
        depth -= 1;
        if (depth === 0) {
          closedAt = j;
          break;
        }
      }
    }

    if (closedAt === -1) {
      break;
    }

    const slice = text.slice(objStart, closedAt + 1);
    try {
      salvaged.push(JSON.parse(slice));
    } catch {
      // Ignore malformed truncated fragment
    }
    i = closedAt + 1;
  }

  return salvaged;
}

function stripReasoningAndFences(rawContent: string): string {
  let cleaned = rawContent.trim();
  cleaned = cleaned.replace(LEADING_THINK_BLOCK, "").trim();
  const fenceMatch = ENCLOSING_FENCE.exec(cleaned);
  if (fenceMatch && fenceMatch[1] !== undefined) {
    cleaned = fenceMatch[1].trim();
  }
  return cleaned;
}

function extractUsage(rawPayload: unknown): ParsedProviderBatch["usage"] {
  if (!rawPayload || typeof rawPayload !== "object") {
    return {};
  }
  const usage = (rawPayload as { usage?: unknown }).usage;
  if (!usage || typeof usage !== "object") {
    return {};
  }
  const u = usage as Record<string, unknown>;
  return {
    ...(typeof u.prompt_tokens === "number" ? { promptTokens: u.prompt_tokens } : {}),
    ...(typeof u.completion_tokens === "number" ? { completionTokens: u.completion_tokens } : {}),
    ...(typeof u.total_tokens === "number" ? { totalTokens: u.total_tokens } : {}),
  };
}

export interface ParseProviderResponseOptions {
  mode?: ProviderMode | undefined;
  singleRegionMode?: boolean | undefined;
}

export function parseProviderChatResponse(
  rawPayload: unknown,
  requestedLines: readonly Line[],
  options: ParseProviderResponseOptions = {},
): ParsedProviderBatch {
  const usage = extractUsage(rawPayload);
  const requestedById = new Map<string, Line>();
  for (const line of requestedLines) {
    requestedById.set(line.id, line);
  }

  if (!rawPayload || typeof rawPayload !== "object") {
    return {
      verifiedLines: [],
      missingIds: requestedLines.map((l) => l.id),
      emptyLineIds: [],
      unknownIds: [],
      duplicateIds: [],
      refused: false,
      truncated: false,
      invalidOutput: true,
      candidateBoxes: [],
      requiresGeometryReview: false,
      usage,
    };
  }

  const choices = (rawPayload as { choices?: unknown }).choices;
  const firstChoice = Array.isArray(choices)
    ? (choices[0] as Record<string, unknown> | undefined)
    : undefined;
  const message =
    firstChoice && typeof firstChoice.message === "object" && firstChoice.message !== null
      ? (firstChoice.message as Record<string, unknown>)
      : undefined;
  const finishReason =
    firstChoice && typeof firstChoice.finish_reason === "string" ? firstChoice.finish_reason : null;

  const refusalField = message && typeof message.refusal === "string" ? message.refusal.trim() : "";
  if (refusalField.length > 0 || finishReason === "content_filter") {
    return {
      verifiedLines: [],
      missingIds: requestedLines.map((l) => l.id),
      emptyLineIds: [],
      unknownIds: [],
      duplicateIds: [],
      refused: true,
      truncated: false,
      invalidOutput: false,
      candidateBoxes: [],
      requiresGeometryReview: false,
      usage,
    };
  }

  const rawContent =
    message && typeof message.content === "string"
      ? message.content
      : message && Array.isArray(message.content)
        ? message.content
            .map((part) =>
              part &&
              typeof part === "object" &&
              (part as { type?: unknown }).type === "text" &&
              typeof (part as { text?: unknown }).text === "string"
                ? (part as { text: string }).text
                : "",
            )
            .join("")
        : "";
  const reasoningFallback =
    rawContent.trim().length === 0 && message && typeof message.reasoning_content === "string"
      ? message.reasoning_content
      : "";
  const cleaned = stripReasoningAndFences(
    rawContent.trim().length > 0 ? rawContent : reasoningFallback,
  );

  let parsedValue: unknown = null;
  let parsedObject: Record<string, unknown> | null = null;
  let truncated = finishReason === "length";
  let candidateItems: unknown[] | null = null;

  if (cleaned.length > 0) {
    try {
      parsedValue = JSON.parse(cleaned) as unknown;
    } catch {
      const embedded = extractJsonSubstring(cleaned);
      if (embedded !== null) {
        try {
          parsedValue = JSON.parse(embedded) as unknown;
        } catch {
          // Fall through to truncated salvage
        }
      }
    }
  }

  if (Array.isArray(parsedValue)) {
    candidateItems = parsedValue;
  } else if (parsedValue && typeof parsedValue === "object") {
    parsedObject = parsedValue as Record<string, unknown>;
    const altList =
      (Array.isArray(parsedObject.lines) ? parsedObject.lines : null) ??
      (Array.isArray(parsedObject.translations) ? parsedObject.translations : null) ??
      (Array.isArray(parsedObject.results) ? parsedObject.results : null) ??
      (Array.isArray(parsedObject.items) ? parsedObject.items : null);
    if (altList !== null) {
      candidateItems = altList;
    } else {
      // Support flat {"<id>": "<translated text>"} maps when keys match requested IDs
      const entries = Object.entries(parsedObject);
      const stringEntries = entries.filter(([, val]) => typeof val === "string");
      if (
        stringEntries.length > 0 &&
        stringEntries.some(
          ([k]) => requestedById.has(k) || requestedLines.some((l) => l.id.endsWith(`::${k}`)),
        )
      ) {
        candidateItems = stringEntries.map(([id, text]) => ({ id, text }));
      }
    }
  } else if (cleaned.includes('"lines"')) {
    const salvaged = salvageTruncatedLineObjects(cleaned);
    if (salvaged.length > 0 || truncated) {
      truncated = true;
      candidateItems = salvaged;
    }
  }

  if (candidateItems === null) {
    // Only treat as explicit refusal if there is no valid JSON and explicit refusal tag/boilerplate
    const explicitRefusal =
      /<refusal>[\s\S]*<\/refusal>/i.test(cleaned) || REFUSAL_BOILERPLATE.test(cleaned);
    return {
      verifiedLines: [],
      missingIds: requestedLines.map((l) => l.id),
      emptyLineIds: [],
      unknownIds: [],
      duplicateIds: [],
      refused: explicitRefusal,
      truncated,
      invalidOutput: !explicitRefusal && !truncated,
      candidateBoxes: [],
      requiresGeometryReview: options.mode === "vision",
      usage,
    };
  }

  // Build unambiguous "::suffix" lookup (e.g. "b1" -> "page-abc::b1") only when unique across batch
  const suffixCounts = new Map<string, number>();
  const suffixToFullId = new Map<string, string>();
  for (const reqLine of requestedLines) {
    const sep = reqLine.id.lastIndexOf("::");
    if (sep >= 0) {
      const suffix = reqLine.id.slice(sep + 2);
      if (suffix.length > 0 && !requestedById.has(suffix)) {
        suffixCounts.set(suffix, (suffixCounts.get(suffix) ?? 0) + 1);
        suffixToFullId.set(suffix, reqLine.id);
      }
    }
  }
  const uniqueSuffixMap = new Map<string, string>();
  for (const [suffix, fullId] of suffixToFullId.entries()) {
    if (suffixCounts.get(suffix) === 1) {
      uniqueSuffixMap.set(suffix, fullId);
    }
  }

  const verifiedMap = new Map<string, Line>();
  const unknownIds: string[] = [];
  const duplicateIds: string[] = [];
  const emptyLineIds: string[] = [];
  const seenValidIds = new Set<string>();

  for (const item of candidateItems) {
    if (!item || typeof item !== "object") {
      continue;
    }
    const record = item as Record<string, unknown>;
    const rawId = typeof record.id === "string" ? record.id.trim() : null;
    const text =
      typeof record.text === "string"
        ? record.text
        : typeof record.translation === "string"
          ? record.translation
          : typeof record.translated === "string"
            ? record.translated
            : typeof record.english === "string"
              ? record.english
              : null;

    if (!rawId || text === null) {
      continue;
    }

    const resolvedId = requestedById.has(rawId) ? rawId : (uniqueSuffixMap.get(rawId) ?? rawId);
    const originalLine = requestedById.get(resolvedId);
    if (!originalLine) {
      unknownIds.push(rawId);
      continue;
    }

    if (originalLine.text.trim().length > 0 && text.trim().length === 0) {
      emptyLineIds.push(resolvedId);
      continue;
    }

    if (seenValidIds.has(resolvedId)) {
      duplicateIds.push(resolvedId);
      continue;
    }

    seenValidIds.add(resolvedId);
    verifiedMap.set(resolvedId, { id: resolvedId, text });
  }

  const verifiedLines: Line[] = [];
  const missingIds: string[] = [];
  for (const reqLine of requestedLines) {
    const verified = verifiedMap.get(reqLine.id);
    if (verified) {
      verifiedLines.push(verified);
    } else {
      missingIds.push(reqLine.id);
    }
  }

  // Vision geometry validation
  const candidateBoxes: ParsedCandidateBox[] = [];
  let hadInvalidBox = false;
  if (options.mode === "vision" && parsedObject && Array.isArray(parsedObject.boxes)) {
    for (const rawEntry of parsedObject.boxes) {
      if (!rawEntry || typeof rawEntry !== "object") {
        hadInvalidBox = true;
        continue;
      }
      const entry = rawEntry as Record<string, unknown>;
      if (typeof entry.id !== "string" || !requestedById.has(entry.id)) {
        hadInvalidBox = true;
        continue;
      }
      const boxResult = BoxSchema.safeParse(entry.box);
      if (!boxResult.success) {
        hadInvalidBox = true;
        continue;
      }
      candidateBoxes.push({ id: entry.id, box: boxResult.data });
    }
  }

  const requiresGeometryReview =
    options.mode === "vision" &&
    (hadInvalidBox ||
      (candidateBoxes.length < requestedLines.length && !(options.singleRegionMode ?? false)));

  return {
    verifiedLines,
    missingIds,
    emptyLineIds,
    unknownIds,
    duplicateIds,
    refused: false,
    truncated,
    invalidOutput: false,
    candidateBoxes,
    requiresGeometryReview,
    usage,
  };
}
