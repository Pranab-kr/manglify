import type { SeriesGlossary, SeriesGlossaryTerm } from "@manglify/shared/contracts";
import type { PageRegionResult } from "@manglify/shared/pipeline";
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
  const knownSources = new Set<string>();
  for (const term of glossary.terms) {
    knownSources.add(term.source);
    for (const alias of term.aliases) {
      knownSources.add(alias);
    }
  }
  for (const prop of glossary.proposedTerms) {
    knownSources.add(prop.source);
  }

  const proposals: ProposedGlossaryTerm[] = [];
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
