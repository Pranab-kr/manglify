"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import {
  MAX_ARCHIVE_ENTRIES,
  MAX_ARCHIVE_EXPANDED_BYTES,
  MAX_DECODED_IMAGE_PIXELS,
} from "@/lib/archive";
import { useWebWorkspace } from "@/lib/workspace-context";

export default function HomePage() {
  const router = useRouter();
  const { archiveName, sourceKind, pages, lastError, clearError, loadFiles, closeChapter } =
    useWebWorkspace();

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const folderInputRef = useRef<HTMLInputElement | null>(null);
  const [dragging, setDragging] = useState(false);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    const el = folderInputRef.current;
    if (el) {
      el.setAttribute("webkitdirectory", "");
      el.setAttribute("directory", "");
    }
  }, []);

  const handleFiles = async (files: FileList | File[]) => {
    if (!files || files.length === 0) return;
    setLoading(true);
    try {
      const ok = await loadFiles(files);
      if (ok) {
        // Keep focus responsive; user can inspect loaded summary or jump straight to Reader
      }
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="mx-auto flex max-w-6xl flex-col gap-6 px-4 py-8">
      <section className="rounded-2xl border border-slate-800 bg-slate-900/80 p-6 shadow-xl">
        <div className="flex flex-col gap-2">
          <h1 className="text-2xl font-bold tracking-tight text-white">
            Read &amp; Translate Local Manga Chapters
          </h1>
          <p className="max-w-3xl text-sm text-slate-300">
            All archives, folders, and images are unpacked and decoded strictly inside your browser.
            Zero archive or page files are ever uploaded to a Manglify server.
          </p>
        </div>

        {/* Dropzone */}
        <section
          aria-label="Local manga file dropzone"
          data-testid="home-dropzone"
          onDragOver={(ev) => {
            ev.preventDefault();
            setDragging(true);
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={(ev) => {
            ev.preventDefault();
            setDragging(false);
            if (ev.dataTransfer.files.length > 0) {
              void handleFiles(ev.dataTransfer.files);
            }
          }}
          className={`mt-5 flex flex-col items-center justify-center rounded-xl border-2 border-dashed p-8 text-center transition ${
            dragging
              ? "border-sky-400 bg-sky-950/40"
              : "border-slate-700 bg-slate-950/60 hover:border-slate-500"
          }`}
        >
          <p className="text-sm font-semibold text-slate-200">
            {loading
              ? "Unpacking and validating images locally..."
              : "Drop a CBZ/ZIP archive, chapter folder, or image files here"}
          </p>
          <p className="mt-1 text-xs text-slate-400">
            Natural page order · Max {MAX_ARCHIVE_ENTRIES} entries ·{" "}
            {Math.round(MAX_ARCHIVE_EXPANDED_BYTES / (1024 * 1024))} MiB expanded ·{" "}
            {Math.round(MAX_DECODED_IMAGE_PIXELS / 1_000_000)} MP per-image ceiling
          </p>

          <div className="mt-5 flex flex-wrap items-center justify-center gap-3">
            <label className="cursor-pointer rounded-lg bg-sky-600 px-4 py-2 text-xs font-semibold text-white hover:bg-sky-500">
              Choose Images / CBZ / ZIP
              <input
                ref={fileInputRef}
                data-testid="home-file-input"
                type="file"
                multiple
                accept="image/jpeg,image/png,image/webp,image/avif,.cbz,.zip,.cbr,.rar"
                className="sr-only"
                onChange={(ev) => {
                  if (ev.target.files && ev.target.files.length > 0) {
                    void handleFiles(ev.target.files);
                  }
                  ev.target.value = "";
                }}
              />
            </label>

            <label className="cursor-pointer rounded-lg border border-slate-700 bg-slate-800 px-4 py-2 text-xs font-semibold text-slate-200 hover:bg-slate-700">
              Choose Chapter Folder
              <input
                ref={folderInputRef}
                data-testid="home-folder-input"
                type="file"
                multiple
                className="sr-only"
                onChange={(ev) => {
                  if (ev.target.files && ev.target.files.length > 0) {
                    void handleFiles(ev.target.files);
                  }
                  ev.target.value = "";
                }}
              />
            </label>
          </div>
        </section>

        {/* Error / Unsupported format notice */}
        {lastError && (
          <div
            role="alert"
            data-testid="intake-error"
            className="mt-4 rounded-xl border border-rose-700/80 bg-rose-950/60 p-4 text-xs text-rose-100"
          >
            <div className="flex items-start justify-between gap-3">
              <div>
                <div className="font-bold">
                  {lastError.code ? `Unable to open (${lastError.code})` : "Unable to open file"}
                </div>
                <p className="mt-1">{lastError.message}</p>
                {lastError.suggestion && (
                  <p className="mt-1 text-rose-200/90">Suggestion: {lastError.suggestion}</p>
                )}
              </div>
              <button
                type="button"
                onClick={clearError}
                className="rounded border border-rose-700 px-2 py-1 text-[11px] hover:bg-rose-900"
              >
                Dismiss
              </button>
            </div>
          </div>
        )}

        {/* Active loaded summary */}
        {pages.length > 0 && (
          <div
            data-testid="loaded-chapter-summary"
            className="mt-5 flex flex-wrap items-center justify-between gap-4 rounded-xl border border-emerald-700/60 bg-emerald-950/30 p-4"
          >
            <div className="text-xs">
              <div className="font-bold text-emerald-200">
                Loaded {archiveName} ({pages.length} page{pages.length === 1 ? "" : "s"} ·{" "}
                {sourceKind})
              </div>
              <div className="mt-1 text-slate-300">
                First page: <span className="font-mono">{pages[0]?.entry.displayPath}</span> (
                {pages[0]?.entry.width}x{pages[0]?.entry.height})
              </div>
            </div>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                data-testid="home-open-reader"
                onClick={() => router.push("/reader")}
                className="rounded-lg bg-emerald-600 px-4 py-2 text-xs font-semibold text-white hover:bg-emerald-500"
              >
                Open in Reader →
              </button>
              <Link
                href="/studio"
                prefetch={true}
                data-testid="home-open-studio"
                className="rounded-lg border border-slate-700 bg-slate-800 px-4 py-2 text-xs font-semibold text-slate-100 hover:bg-slate-700"
              >
                Open in Studio
              </Link>
              <button
                type="button"
                onClick={closeChapter}
                className="rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-xs text-slate-300 hover:bg-slate-800"
              >
                Close Chapter
              </button>
            </div>
          </div>
        )}
      </section>

      {/* Supported Formats & Companion Extension */}
      <div className="grid grid-cols-1 gap-6 md:grid-cols-2">
        <section className="rounded-2xl border border-slate-800 bg-slate-900/70 p-5">
          <h2 className="text-sm font-bold text-white">
            Supported Local Formats &amp; Safety Bounds
          </h2>
          <ul className="mt-3 space-y-2 text-xs text-slate-300">
            <li>
              <strong className="text-slate-100">Images:</strong> JPEG, PNG, WebP, and
              browser-supported AVIF. Files are validated by magic bytes and image headers before
              decoding.
            </li>
            <li>
              <strong className="text-slate-100">Archives &amp; Folders:</strong> ZIP / CBZ archives
              (unpacked in a Web Worker with zip-slip, nested archive, duplicate entry, 500-entry,
              256 MiB, and 32 MP guards) and local folders via directory picker.
            </li>
            <li>
              <strong className="text-slate-100">CBR / RAR Notice:</strong> CBR archives are not
              unpacked directly because Manglify avoids un-audited RAR decoders. Convert `.cbr` to
              `.cbz` / `.zip` or extract its raster pages locally.
            </li>
            <li>
              <strong className="text-slate-100">Session Re-open:</strong> Reopening a local chapter
              after closing or reloading requires reselecting the file; saved Studio edits attach
              automatically via SHA-256 source digest.
            </li>
          </ul>
        </section>

        <section className="rounded-2xl border border-slate-800 bg-slate-900/70 p-5">
          <h2 className="text-sm font-bold text-white">Browser Extension &amp; Local AI Pairing</h2>
          <p className="mt-2 text-xs text-slate-300">
            Use the Manglify web reader for local archives and full Studio typesetting, or pair with
            the Manglify Chrome/Firefox MV3 extension when reading online manga pages or connecting
            from an HTTPS origin to a local or paired PC worker.
          </p>
          <div className="mt-4 flex flex-wrap gap-2">
            <Link
              href="/settings"
              prefetch={true}
              className="rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-semibold text-slate-200 hover:bg-slate-700"
            >
              Configure Worker &amp; AI Provider
            </Link>
            <Link
              href="/glossaries"
              prefetch={true}
              className="rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-semibold text-slate-200 hover:bg-slate-700"
            >
              Manage Series Glossaries
            </Link>
            <Link
              href="/privacy"
              prefetch={true}
              className="rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-semibold text-slate-200 hover:bg-slate-700"
            >
              Privacy &amp; Data Controls
            </Link>
          </div>
        </section>
      </div>
    </div>
  );
}
