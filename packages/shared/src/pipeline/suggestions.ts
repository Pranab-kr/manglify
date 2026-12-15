import type { SeriesGlossary, SeriesGlossaryTerm } from "../contracts/index.js";

export type NameSuggestionOrigin = "local-heuristic" | "model-assisted";
export type NameSuggestionStatus = "pending" | "accepted" | "rejected";

export interface SuggestionSourceLine {
  sourceText: string;
  translatedText?: string | undefined;
}

export interface ReviewedNameSuggestion {
  id: string;
  source: string;
  suggestedTarget: string;
  occurrences: number;
  origin: NameSuggestionOrigin;
  status: NameSuggestionStatus;
  reason: string;
}

export interface ExtractLocalSuggestionsOptions {
  minOccurrences?: number | undefined;
  maxSuggestions?: number | undefined;
  existingRejectedSources?: ReadonlySet<string> | undefined;
}

export interface ModelAssistedSuggestionRequest {
  lines: readonly SuggestionSourceLine[];
  existingGlossary: SeriesGlossary;
  explicitModelConsent: boolean;
  isLocalOnlySession: boolean;
  isRemoteModel?: boolean | undefined;
  invokeModel: (signal?: AbortSignal) => Promise<
    readonly {
      source: string;
      suggestedTarget: string;
      reason?: string | undefined;
    }[]
  >;
  signal?: AbortSignal | undefined;
}

export interface ModelAssistedSuggestionResult {
  ok: boolean;
  reason?: string | undefined;
  suggestions: ReviewedNameSuggestion[];
}

const JP_HONORIFIC_REGEX =
  /([A-Za-z\u3040-\u309F\u30A0-\u30FF\u4E00-\u9FFF]{1,12})(さん|くん|ちゃん|様|殿|先輩|先生)/g;
const KATAKANA_NAME_REGEX = /[\u30A0-\u30FFー]{2,12}/g;
const LATIN_PROPER_NAME_REGEX = /\b([A-Z][a-z]{2,16}(?:[-'\s][A-Z][a-z]{2,16})?)\b/g;

function findTranslatedHint(
  stem: string,
  lines: readonly SuggestionSourceLine[],
): string | undefined {
  for (const line of lines) {
    if (!line.sourceText.includes(stem)) continue;
    const translated = line.translatedText?.trim();
    if (!translated) continue;
    const matches = [...translated.matchAll(LATIN_PROPER_NAME_REGEX)].map((m) => m[1]);
    if (matches.length > 0 && matches[0]) {
      return matches[0];
    }
    if (translated.length <= 28) {
      return translated;
    }
  }
  return undefined;
}

function buildKnownSet(glossary: SeriesGlossary, rejected?: ReadonlySet<string>): Set<string> {
  const known = new Set<string>();
  for (const term of glossary.terms) {
    known.add(term.source.trim());
  }
  if (rejected) {
    for (const item of rejected) {
      known.add(item.trim());
    }
  }
  return known;
}

/**
 * Extracts recurring candidate proper nouns / recurring character names locally
 * from OCR and translated lines without making any unapproved model call.
 */
export function extractLocalNameSuggestions(
  lines: readonly SuggestionSourceLine[],
  existingGlossary: SeriesGlossary,
  options: ExtractLocalSuggestionsOptions = {},
): ReviewedNameSuggestion[] {
  const minOccurrences = Math.max(1, options.minOccurrences ?? 1);
  const maxSuggestions = Math.max(1, options.maxSuggestions ?? 30);
  const known = buildKnownSet(existingGlossary, options.existingRejectedSources);

  const candidateCounts = new Map<
    string,
    { count: number; reason: string; hint?: string | undefined }
  >();

  const recordCandidate = (raw: string, weight: number, reason: string) => {
    const stem = raw.trim();
    if (stem.length < 2 || stem.length > 24 || known.has(stem)) {
      return;
    }
    const prev = candidateCounts.get(stem);
    if (prev) {
      prev.count += weight;
    } else {
      candidateCounts.set(stem, {
        count: weight,
        reason,
        hint: findTranslatedHint(stem, lines),
      });
    }
  };

  for (const line of lines) {
    const src = line.sourceText.trim();
    if (!src) continue;

    for (const match of src.matchAll(JP_HONORIFIC_REGEX)) {
      const stem = match[1]?.trim();
      if (stem && !known.has(stem)) {
        recordCandidate(stem, 2, `Honorific name candidate (${match[0]})`);
      }
    }

    for (const match of src.matchAll(KATAKANA_NAME_REGEX)) {
      const token = match[0]?.trim();
      if (token && !known.has(token)) {
        recordCandidate(token, 1, "Recurring katakana name/term candidate");
      }
    }
  }

  const results: ReviewedNameSuggestion[] = [];
  const sorted = [...candidateCounts.entries()]
    .filter(([, meta]) => meta.count >= minOccurrences)
    .sort((a, b) => b[1].count - a[1].count || a[0].localeCompare(b[0]))
    .slice(0, maxSuggestions);

  for (const [source, meta] of sorted) {
    results.push({
      id: `sug-local-${source}`,
      source,
      suggestedTarget: meta.hint ?? source,
      occurrences: meta.count,
      origin: "local-heuristic",
      status: "pending",
      reason: meta.reason,
    });
  }

  return results;
}

/**
 * Optional model-assisted name suggestion helper that strictly refuses execution
 * unless explicit user consent is granted and local-only policy permits the model.
 * Returned items ALWAYS start in `"pending"` status requiring manual user review.
 */
export async function requestModelAssistedNameSuggestions(
  req: ModelAssistedSuggestionRequest,
): Promise<ModelAssistedSuggestionResult> {
  if (!req.explicitModelConsent) {
    return {
      ok: false,
      reason: "Model-assisted name suggestion requires explicit user consent.",
      suggestions: [],
    };
  }
  if (req.isLocalOnlySession && req.isRemoteModel) {
    return {
      ok: false,
      reason: "Remote model-assisted name suggestions are blocked during local-only sessions.",
      suggestions: [],
    };
  }

  const known = buildKnownSet(req.existingGlossary);
  const raw = await req.invokeModel(req.signal);
  const suggestions: ReviewedNameSuggestion[] = [];
  const seen = new Set<string>();

  for (const entry of raw) {
    const source = entry.source.trim();
    const target = entry.suggestedTarget.trim();
    if (!source || !target || known.has(source) || seen.has(source)) {
      continue;
    }
    seen.add(source);
    suggestions.push({
      id: `sug-model-${source}`,
      source,
      suggestedTarget: target,
      occurrences: 1,
      origin: "model-assisted",
      status: "pending",
      reason: entry.reason?.trim() || "Model-assisted term suggestion",
    });
  }

  return {
    ok: true,
    suggestions,
  };
}

export function reviewNameSuggestion(
  suggestions: readonly ReviewedNameSuggestion[],
  suggestionId: string,
  decision: "accept" | "reject",
  editedTarget?: string,
): {
  updatedSuggestions: ReviewedNameSuggestion[];
  acceptedSuggestion?: ReviewedNameSuggestion | undefined;
} {
  let acceptedSuggestion: ReviewedNameSuggestion | undefined;
  const updatedSuggestions = suggestions.map((item) => {
    if (item.id !== suggestionId) {
      return item;
    }
    const next: ReviewedNameSuggestion = {
      ...item,
      status: decision === "accept" ? "accepted" : "rejected",
      ...(editedTarget !== undefined && editedTarget.trim().length > 0
        ? { suggestedTarget: editedTarget.trim() }
        : {}),
    };
    if (decision === "accept") {
      acceptedSuggestion = next;
    }
    return next;
  });

  return {
    updatedSuggestions,
    ...(acceptedSuggestion ? { acceptedSuggestion } : {}),
  };
}

export function applyAcceptedSuggestionToGlossary(
  glossary: SeriesGlossary,
  suggestion: ReviewedNameSuggestion,
): SeriesGlossary {
  if (suggestion.status !== "accepted") {
    throw new Error(
      `Suggestion "${suggestion.source}" must be reviewed and accepted before adding to glossary.`,
    );
  }
  const normalizedSource = suggestion.source.trim();
  const normalizedTarget = suggestion.suggestedTarget.trim();
  if (!normalizedSource || !normalizedTarget) {
    throw new Error("Accepted glossary term requires non-empty source and target text.");
  }

  const nextTerm: SeriesGlossaryTerm = {
    source: normalizedSource,
    target: normalizedTarget,
    ...(suggestion.reason ? { notes: suggestion.reason } : {}),
  };

  const withoutDuplicate = glossary.terms.filter((term) => term.source.trim() !== normalizedSource);
  return {
    ...glossary,
    terms: [...withoutDuplicate, nextTerm],
  };
}
