import type { SeriesGlossary, SeriesGlossaryTerm } from "@manglify/shared/contracts";
import {
  extractLocalNameSuggestions,
  type PageRegionResult,
  requestModelAssistedNameSuggestions,
} from "@manglify/shared/pipeline";
import type { ProposedGlossaryTerm, WebGlossary, WebGlossaryTerm } from "./web-db";

export function createDefaultWebGlossary(
  seriesId = "default",
  title = "Default Series",
): WebGlossary {
  return {
    seriesId,
    title,
    tone: "natural-manga",
    terms: [],
    proposedTerms: [],
    updatedAt: Date.now(),
  };
}

export function toSharedSeriesGlossary(glossary: WebGlossary | null | undefined): SeriesGlossary {
  if (!glossary) {
    return { seriesId: "default", terms: [] };
  }
  const terms: SeriesGlossaryTerm[] = [];
  for (const term of glossary.terms) {
    const source = term.source.trim();
    const target = term.target.trim();
    if (!source || !target) continue;
    const notesParts: string[] = [];
    if (term.register?.trim()) {
      notesParts.push(`register: ${term.register.trim()}`);
    }
    if (term.notes?.trim()) {
      notesParts.push(term.notes.trim());
    }
    const mergedNotes = notesParts.join("; ");

    terms.push({
      source,
      target,
      ...(mergedNotes ? { notes: mergedNotes } : {}),
    });

    for (const rawAlias of term.aliases) {
      const alias = rawAlias.trim();
      if (!alias || alias === source) continue;
      terms.push({
        source: alias,
        target,
        notes: mergedNotes ? `alias of ${source}; ${mergedNotes}` : `alias of ${source}`,
      });
    }
  }

  return {
    seriesId: glossary.seriesId,
    terms,
    ...(glossary.tone?.trim() ? { tone: glossary.tone.trim() } : {}),
  };
}

export function mergeImportedGlossaries(
  existing: readonly WebGlossary[],
  imported: readonly SeriesGlossary[],
  now = Date.now(),
): WebGlossary[] {
  const byId = new Map<string, WebGlossary>(existing.map((g) => [g.seriesId, structuredClone(g)]));

  for (const incoming of imported) {
    const prev = byId.get(incoming.seriesId);
    const terms: WebGlossaryTerm[] = incoming.terms.map((t, idx) => ({
      id: `imp-${incoming.seriesId}-${idx + 1}-${t.source}`,
      source: t.source,
      target: t.target,
      aliases: [],
      ...(t.notes !== undefined ? { notes: t.notes } : {}),
    }));

    byId.set(incoming.seriesId, {
      seriesId: incoming.seriesId,
      title: prev?.title ?? incoming.seriesId,
      ...(incoming.tone !== undefined
        ? { tone: incoming.tone }
        : prev?.tone !== undefined
          ? { tone: prev.tone }
          : {}),
      terms,
      proposedTerms: prev?.proposedTerms ?? [],
      updatedAt: now,
    });
  }

  return [...byId.values()].sort((a, b) => a.seriesId.localeCompare(b.seriesId));
}

export function proposeTermsFromRegions(
  regions: readonly PageRegionResult[],
  glossary: WebGlossary,
): ProposedGlossaryTerm[] {
  const sharedGlossary = toSharedSeriesGlossary(glossary);
  const rejectedSources = new Set<string>(glossary.proposedTerms.map((prop) => prop.source));
  const localSuggestions = extractLocalNameSuggestions(
    regions.map((r) => ({
      sourceText: r.effectiveSourceText,
      translatedText: r.translatedText,
    })),
    sharedGlossary,
    {
      existingRejectedSources: rejectedSources,
    },
  );

  const knownSources = new Set<string>(rejectedSources);
  for (const term of sharedGlossary.terms) {
    knownSources.add(term.source);
  }

  const proposals: ProposedGlossaryTerm[] = localSuggestions.map((sug) => {
    knownSources.add(sug.source);
    return {
      id: sug.id,
      source: sug.source,
      target: sug.suggestedTarget,
      sourcePageId: regions[0]?.sourceId ?? "",
      notes: sug.reason,
      status: "pending",
    };
  });

  // Also preserve short standalone dialogue/SFX candidate coverage from existing flow.
  for (const reg of regions) {
    const candidate = reg.effectiveSourceText.trim();
    if (candidate.length === 0 || candidate.length > 24 || knownSources.has(candidate)) {
      continue;
    }
    knownSources.add(candidate);
    proposals.push({
      id: `prop-${reg.id}`,
      source: candidate,
      target: reg.translatedText?.trim() || candidate,
      sourcePageId: reg.sourceId,
      notes: reg.kind === "sfx" ? "SFX candidate" : "Proposed from page dialogue",
      status: "pending",
    });
  }
  return proposals;
}

export async function proposeModelAssistedTerms(params: {
  regions: readonly PageRegionResult[];
  glossary: WebGlossary;
  explicitModelConsent: boolean;
  isLocalOnlySession: boolean;
  isRemoteModel?: boolean;
  invokeModel: (signal?: AbortSignal) => Promise<
    readonly {
      source: string;
      suggestedTarget: string;
      reason?: string | undefined;
    }[]
  >;
  signal?: AbortSignal;
}): Promise<{ ok: boolean; reason?: string | undefined; proposals: ProposedGlossaryTerm[] }> {
  const sharedGlossary = toSharedSeriesGlossary(params.glossary);
  const res = await requestModelAssistedNameSuggestions({
    lines: params.regions.map((r) => ({
      sourceText: r.effectiveSourceText,
      translatedText: r.translatedText,
    })),
    existingGlossary: sharedGlossary,
    explicitModelConsent: params.explicitModelConsent,
    isLocalOnlySession: params.isLocalOnlySession,
    isRemoteModel: params.isRemoteModel,
    invokeModel: params.invokeModel,
    signal: params.signal,
  });
  return {
    ok: res.ok,
    reason: res.reason,
    proposals: res.suggestions.map((sug) => ({
      id: sug.id,
      source: sug.source,
      target: sug.suggestedTarget,
      sourcePageId: params.regions[0]?.sourceId ?? "",
      notes: sug.reason,
      status: "pending",
    })),
  };
}
