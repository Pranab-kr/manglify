"use client";

import type React from "react";
import { useState } from "react";
import { useWebWorkspace } from "@/lib/workspace-context";

export default function GlossariesPage() {
  const {
    glossaries,
    activeSeriesId,
    activeGlossary,
    setActiveSeriesId,
    createGlossary,
    updateGlossaryTone,
    upsertGlossaryTerm,
    deleteGlossaryTerm,
    proposeGlossaryTermsFromCurrentPages,
    reviewProposedTerm,
  } = useWebWorkspace();

  const [newSeriesId, setNewSeriesId] = useState("");
  const [newSeriesTitle, setNewSeriesTitle] = useState("");
  const [newSeriesTone, setNewSeriesTone] = useState("casual-manga");

  const [sourceTerm, setSourceTerm] = useState("");
  const [targetTerm, setTargetTerm] = useState("");
  const [aliasesDraft, setAliasesDraft] = useState("");
  const [registerDraft, setRegisterDraft] = useState("");
  const [notesDraft, setNotesDraft] = useState("");
  const [proposalTargets, setProposalTargets] = useState<Record<string, string>>({});
  const [statusMsg, setStatusMsg] = useState("");

  const handleAddTerm = async (ev: React.FormEvent) => {
    ev.preventDefault();
    if (!sourceTerm.trim() || !targetTerm.trim()) return;
    const aliases = aliasesDraft
      .split(",")
      .map((s) => s.trim())
      .filter((s) => s.length > 0);

    await upsertGlossaryTerm(activeGlossary.seriesId, {
      id: `term-${Date.now()}-${activeGlossary.terms.length + 1}`,
      source: sourceTerm.trim(),
      target: targetTerm.trim(),
      aliases,
      ...(registerDraft.trim() ? { register: registerDraft.trim() } : {}),
      ...(notesDraft.trim() ? { notes: notesDraft.trim() } : {}),
    });

    setStatusMsg(
      `Saved term "${sourceTerm.trim()} → ${targetTerm.trim()}". Re-translating pages will invalidate translation cache while keeping OCR cached.`,
    );
    setSourceTerm("");
    setTargetTerm("");
    setAliasesDraft("");
    setRegisterDraft("");
    setNotesDraft("");
  };

  return (
    <div className="mx-auto flex max-w-6xl flex-col gap-6 px-4 py-6">
      <section className="rounded-2xl border border-slate-800 bg-slate-900/80 p-5">
        <h1 className="text-xl font-bold text-white">Series Glossaries &amp; Register</h1>
        <p className="mt-1 text-xs text-slate-300">
          Manage recurring names, aliases, honorifics, and speaker register preferences per series.
          Updating a glossary automatically triggers a translation cache MISS while reusing cached
          OCR.
        </p>

        {statusMsg && (
          <div
            data-testid="glossary-status"
            className="mt-3 rounded border border-emerald-700/70 bg-emerald-950/40 px-3 py-2 text-xs text-emerald-200"
          >
            {statusMsg}
          </div>
        )}

        {/* Series Selection & Tone */}
        <div className="mt-4 grid grid-cols-1 gap-4 md:grid-cols-2">
          <div className="flex flex-col gap-2 rounded-xl border border-slate-800 bg-slate-950/60 p-4 text-xs">
            <label className="flex flex-col gap-1">
              <span className="font-semibold text-slate-300">Active Series Glossary</span>
              <select
                data-testid="glossary-series-select"
                value={activeSeriesId}
                onChange={(ev) => setActiveSeriesId(ev.target.value)}
                className="rounded border border-slate-700 bg-slate-900 px-2.5 py-1.5"
              >
                {glossaries.map((g) => (
                  <option key={g.seriesId} value={g.seriesId}>
                    {g.title} ({g.seriesId} · {g.terms.length} terms)
                  </option>
                ))}
              </select>
            </label>

            <label className="flex flex-col gap-1">
              <span className="font-semibold text-slate-300">
                Series Tone / Register Preference
              </span>
              <input
                data-testid="glossary-tone-input"
                type="text"
                value={activeGlossary.tone ?? ""}
                onChange={(ev) => void updateGlossaryTone(activeGlossary.seriesId, ev.target.value)}
                placeholder="e.g., natural-manga, formal-historical, keep -san/-senpai"
                className="rounded border border-slate-700 bg-slate-900 px-2.5 py-1.5"
              />
            </label>
          </div>

          {/* Create Series */}
          <div className="flex flex-col gap-2 rounded-xl border border-slate-800 bg-slate-950/60 p-4 text-xs">
            <div className="font-semibold text-slate-200">Create New Series Glossary</div>
            <div className="grid grid-cols-2 gap-2">
              <input
                data-testid="glossary-new-series-id"
                type="text"
                placeholder="Series ID (e.g. blue-blade)"
                value={newSeriesId}
                onChange={(ev) => setNewSeriesId(ev.target.value)}
                className="rounded border border-slate-700 bg-slate-900 px-2.5 py-1.5"
              />
              <input
                data-testid="glossary-new-series-title"
                type="text"
                placeholder="Display Title"
                value={newSeriesTitle}
                onChange={(ev) => setNewSeriesTitle(ev.target.value)}
                className="rounded border border-slate-700 bg-slate-900 px-2.5 py-1.5"
              />
            </div>
            <div className="flex gap-2">
              <input
                type="text"
                placeholder="Tone / register"
                value={newSeriesTone}
                onChange={(ev) => setNewSeriesTone(ev.target.value)}
                className="flex-1 rounded border border-slate-700 bg-slate-900 px-2.5 py-1.5"
              />
              <button
                type="button"
                data-testid="glossary-create-series"
                onClick={() => {
                  if (!newSeriesId.trim()) return;
                  void createGlossary(newSeriesId, newSeriesTitle, newSeriesTone);
                  setNewSeriesId("");
                  setNewSeriesTitle("");
                }}
                className="rounded bg-sky-600 px-3 py-1.5 font-semibold text-white hover:bg-sky-500"
              >
                Create Series
              </button>
            </div>
          </div>
        </div>
      </section>

      {/* Add Term Form */}
      <section className="rounded-2xl border border-slate-800 bg-slate-900/80 p-5">
        <h2 className="text-sm font-bold text-white">Add Glossary Term</h2>
        <form
          onSubmit={(ev) => void handleAddTerm(ev)}
          className="mt-3 grid grid-cols-1 gap-3 text-xs md:grid-cols-2"
        >
          <input
            data-testid="glossary-term-source"
            type="text"
            required
            placeholder="Source term (e.g. 先輩 or 黒鉄)"
            value={sourceTerm}
            onChange={(ev) => setSourceTerm(ev.target.value)}
            className="rounded border border-slate-700 bg-slate-950 px-3 py-2 font-mono"
          />
          <input
            data-testid="glossary-term-target"
            type="text"
            required
            placeholder="Approved English target (e.g. Senpai or Kurogane)"
            value={targetTerm}
            onChange={(ev) => setTargetTerm(ev.target.value)}
            className="rounded border border-slate-700 bg-slate-950 px-3 py-2"
          />
          <input
            data-testid="glossary-term-aliases"
            type="text"
            placeholder="Comma-separated aliases (e.g. センパイ, せんぱい)"
            value={aliasesDraft}
            onChange={(ev) => setAliasesDraft(ev.target.value)}
            className="rounded border border-slate-700 bg-slate-950 px-3 py-2"
          />
          <input
            data-testid="glossary-term-register"
            type="text"
            placeholder="Speaker register (e.g. polite, rough)"
            value={registerDraft}
            onChange={(ev) => setRegisterDraft(ev.target.value)}
            className="rounded border border-slate-700 bg-slate-950 px-3 py-2"
          />
          <input
            data-testid="glossary-term-notes"
            type="text"
            placeholder="Localization notes (optional)"
            value={notesDraft}
            onChange={(ev) => setNotesDraft(ev.target.value)}
            className="rounded border border-slate-700 bg-slate-950 px-3 py-2 md:col-span-2"
          />
          <div className="md:col-span-2">
            <button
              type="submit"
              data-testid="glossary-add-term"
              className="rounded-lg bg-emerald-600 px-4 py-2 font-semibold text-white hover:bg-emerald-500"
            >
              Add Term to {activeGlossary.seriesId}
            </button>
          </div>
        </form>

        {/* Active Terms Table */}
        <div className="mt-5 flex flex-col gap-2 text-xs">
          <div className="font-semibold text-slate-200">
            Active Terms ({activeGlossary.terms.length})
          </div>
          {activeGlossary.terms.length === 0 ? (
            <p className="text-slate-400">No terms saved for this series yet.</p>
          ) : (
            <div className="divide-y divide-slate-800 rounded-xl border border-slate-800 bg-slate-950">
              {activeGlossary.terms.map((term) => (
                <div
                  key={term.id}
                  data-testid={`glossary-term-row-${term.source}`}
                  className="flex flex-wrap items-center justify-between gap-2 px-3 py-2"
                >
                  <div>
                    <span className="font-mono font-semibold text-sky-300">{term.source}</span>
                    <span className="mx-2 text-slate-500">→</span>
                    <span className="font-semibold text-white">{term.target}</span>
                    {term.aliases.length > 0 && (
                      <span className="ml-2 text-slate-400">
                        (aliases: {term.aliases.join(", ")})
                      </span>
                    )}
                    {(term.register || term.notes) && (
                      <div className="mt-0.5 text-[11px] text-slate-400">
                        {[term.register ? `Register: ${term.register}` : "", term.notes ?? ""]
                          .filter(Boolean)
                          .join(" · ")}
                      </div>
                    )}
                  </div>
                  <button
                    type="button"
                    onClick={() => void deleteGlossaryTerm(activeGlossary.seriesId, term.id)}
                    className="rounded border border-rose-800 bg-rose-950 px-2 py-1 text-[11px] text-rose-200"
                  >
                    Remove
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      </section>

      {/* Review Proposed Names Before Adding */}
      <section className="rounded-2xl border border-slate-800 bg-slate-900/80 p-5 text-xs">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-sm font-bold text-white">Review Proposed Names &amp; Terms</h2>
            <p className="mt-0.5 text-slate-400">
              Inspect candidate names extracted from loaded pages and review each target before
              committing to the glossary.
            </p>
          </div>
          <button
            type="button"
            data-testid="glossary-propose-from-pages"
            onClick={() => {
              void proposeGlossaryTermsFromCurrentPages().then((count) => {
                setStatusMsg(`Queued ${count} new candidate term(s) for review.`);
              });
            }}
            className="rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 font-semibold text-slate-100 hover:bg-slate-700"
          >
            Propose Terms from Open Pages
          </button>
        </div>

        <div className="mt-3 flex flex-col gap-2">
          {activeGlossary.proposedTerms.length === 0 ? (
            <p className="text-slate-500">No pending term proposals.</p>
          ) : (
            activeGlossary.proposedTerms.map((prop) => (
              <div
                key={prop.id}
                data-testid={`proposed-term-${prop.id}`}
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-800 bg-slate-950 p-3"
              >
                <div className="flex flex-1 flex-wrap items-center gap-2">
                  <span className="font-mono font-semibold text-amber-300">{prop.source}</span>
                  <span className="text-slate-500">→</span>
                  <input
                    type="text"
                    aria-label={`Reviewed translation for ${prop.source}`}
                    value={proposalTargets[prop.id] ?? prop.target}
                    onChange={(ev) =>
                      setProposalTargets((prev) => ({ ...prev, [prop.id]: ev.target.value }))
                    }
                    className="min-w-[180px] rounded border border-slate-700 bg-slate-900 px-2 py-1"
                  />
                </div>
                <div className="flex gap-2">
                  <button
                    type="button"
                    onClick={() =>
                      void reviewProposedTerm(
                        activeGlossary.seriesId,
                        prop.id,
                        "approve",
                        proposalTargets[prop.id],
                      )
                    }
                    className="rounded bg-emerald-600 px-2.5 py-1 font-semibold text-white"
                  >
                    Approve
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      void reviewProposedTerm(activeGlossary.seriesId, prop.id, "reject")
                    }
                    className="rounded border border-slate-700 bg-slate-800 px-2.5 py-1 text-slate-300"
                  >
                    Reject
                  </button>
                </div>
              </div>
            ))
          )}
        </div>
      </section>
    </div>
  );
}
