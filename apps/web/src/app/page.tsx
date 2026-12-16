"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { useWebWorkspace } from "@/lib/workspace-context";

export default function HomePage() {
  const router = useRouter();
  const { archiveName, pages, lastError, clearError, loadFiles, closeChapter } = useWebWorkspace();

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
      await loadFiles(files);
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="mx-auto flex max-w-4xl flex-col gap-6 px-4 py-8">
      <section className="rounded-2xl border border-slate-800 bg-slate-900/80 p-6 shadow-xl">
        <div className="flex flex-col gap-1.5">
          <h1 className="text-2xl font-bold tracking-tight text-white">
            Translate Manga &amp; Webtoons
          </h1>
          <p className="text-sm text-slate-300">
            Drop images, a chapter folder, or a CBZ/ZIP file. Speech bubbles are detected and
            translated automatically — your files stay on your device.
          </p>
        </div>

        {/* Dropzone */}
        <section
          aria-label="Manga file dropzone"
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
          className={`mt-5 flex flex-col items-center justify-center rounded-xl border-2 border-dashed p-10 text-center transition ${
            dragging
              ? "border-sky-400 bg-sky-950/40"
              : "border-slate-700 bg-slate-950/60 hover:border-slate-500"
          }`}
        >
          <p className="text-sm font-semibold text-slate-200">
            {loading
              ? "Opening your files..."
              : "Drop images, a chapter folder, or a CBZ / ZIP file here"}
          </p>
          <p className="mt-1 text-xs text-slate-400">
            Supports PNG, JPG, WebP, AVIF, and CBZ / ZIP (RAR and CBR are not supported)
          </p>

          <div className="mt-5 flex flex-wrap items-center justify-center gap-3">
            <label className="cursor-pointer rounded-lg bg-sky-600 px-4 py-2 text-xs font-semibold text-white hover:bg-sky-500">
              Choose Images or CBZ / ZIP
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
              Choose Folder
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

        {/* Error notice */}
        {lastError && (
          <div
            role="alert"
            data-testid="intake-error"
            className="mt-4 rounded-xl border border-rose-700/80 bg-rose-950/60 p-4 text-xs text-rose-100"
          >
            <div className="flex items-start justify-between gap-3">
              <div>
                <div className="font-bold">Could not open file</div>
                <p className="mt-1">{lastError.message}</p>
                {lastError.suggestion && (
                  <p className="mt-1 text-rose-200/90">{lastError.suggestion}</p>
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

        {/* Loaded chapter summary */}
        {pages.length > 0 && (
          <div
            data-testid="loaded-chapter-summary"
            className="mt-5 flex flex-wrap items-center justify-between gap-4 rounded-xl border border-emerald-700/60 bg-emerald-950/30 p-4"
          >
            <div className="text-xs">
              <div className="font-bold text-emerald-200">
                Ready: {archiveName} ({pages.length} {pages.length === 1 ? "page" : "pages"})
              </div>
              <div className="mt-1 text-slate-300">
                First page: <span className="font-mono">{pages[0]?.entry.displayPath}</span>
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
                Edit in Studio
              </Link>
              <button
                type="button"
                onClick={closeChapter}
                className="rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-xs text-slate-300 hover:bg-slate-800"
              >
                Close
              </button>
            </div>
          </div>
        )}
      </section>

      {/* Simple 3-step quick guide */}
      <section className="grid grid-cols-1 gap-4 md:grid-cols-3">
        <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-4">
          <div className="text-xs font-bold text-sky-300">1. Setup Once</div>
          <p className="mt-1 text-xs text-slate-300">
            Add your AI API key and check your local text scanner in{" "}
            <Link href="/settings" prefetch={true} className="text-sky-400 underline">
              Settings
            </Link>
            .
          </p>
        </div>
        <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-4">
          <div className="text-xs font-bold text-sky-300">2. Auto-Detect &amp; Translate</div>
          <p className="mt-1 text-xs text-slate-300">
            Open any manga or webtoon page and click <strong>Translate</strong>. Speech bubbles are
            detected and replaced automatically.
          </p>
        </div>
        <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-4">
          <div className="text-xs font-bold text-sky-300">3. Fine-Tune &amp; Export</div>
          <p className="mt-1 text-xs text-slate-300">
            Need to tweak a line or export a translated chapter? Use{" "}
            <Link href="/studio" prefetch={true} className="text-sky-400 underline">
              Studio
            </Link>{" "}
            anytime.
          </p>
        </div>
      </section>
    </div>
  );
}
