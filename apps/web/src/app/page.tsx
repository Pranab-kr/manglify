"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { Icon } from "@/components/Icon";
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
    <div className="home">
      <div className="opening">
        <div className="intake">
          <h1>
            Read manga
            <br />
            in <em>English.</em>
          </h1>
          <p className="introduction">
            Open a page or a whole chapter. Translate Japanese, Korean and Chinese dialogue right
            inside the bubbles.
          </p>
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
            className="dropzone"
            data-dragging={dragging}
          >
            <div className="flex flex-wrap items-center gap-2.5">
              <label className="primary">
                <Icon name="upload" size={18} /> Choose files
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

              <label className="secondary">
                <Icon name="folder" size={18} /> Open folder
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
            <p role="status">
              {loading ? "Opening files…" : "Or drop PNG, JPG, WebP, AVIF, CBZ or ZIP files here"}
            </p>
          </section>

          {/* Error notice */}
          {lastError && (
            <div
              role="alert"
              data-testid="intake-error"
              className="mt-4 rounded-xl border border-danger/35 bg-alert p-4 text-sm text-danger"
            >
              <div className="flex items-start justify-between gap-3">
                <div>
                  <div className="font-bold">Could not open file</div>
                  <p className="mt-1">{lastError.message}</p>
                  {lastError.suggestion && (
                    <p className="mt-1 text-danger">{lastError.suggestion}</p>
                  )}
                </div>
                <button
                  type="button"
                  onClick={clearError}
                  className="rounded border border-danger px-2 py-1 text-[11px] hover:bg-sheet"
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
              className="mt-4 grid gap-3 rounded-xl border border-line bg-sheet p-4 wrap-anywhere"
            >
              <div className="text-xs">
                <div className="font-bold text-copper">
                  Ready: {archiveName} ({pages.length} {pages.length === 1 ? "page" : "pages"})
                </div>
                <div className="mt-1 text-secondary">
                  First page: <span className="font-medium">{pages[0]?.entry.displayPath}</span>
                </div>
              </div>
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  data-testid="home-open-reader"
                  onClick={() => router.push("/reader")}
                  className="primary"
                >
                  Open in Reader →
                </button>
                <Link
                  href="/studio"
                  prefetch={true}
                  data-testid="home-open-studio"
                  className="secondary"
                >
                  Edit in Studio
                </Link>
                <button type="button" onClick={closeChapter} className="secondary">
                  Close
                </button>
              </div>
            </div>
          )}
          {!pages.length && (
            <p className="setup">
              <Icon name="shield" />
              Read locally.{" "}
              <Link className="setup-link" href="/settings">
                Set up translation <Icon name="arrow" />
              </Link>
            </p>
          )}
        </div>
        <div
          className="cover"
          role="img"
          aria-label="A manga reader waiting for a train by the sea at sunset"
        />
      </div>
      <div className="guide">
        <Link href="/reader">
          <Icon name="book" size={23} />
          <div>
            <strong>Reader</strong>
            <p>Read single pages, spreads or a continuous strip.</p>
          </div>
        </Link>
        <Link href="/studio">
          <Icon name="edit" size={23} />
          <div>
            <strong>Studio</strong>
            <p>Polish a line, adjust the lettering and export your chapter.</p>
          </div>
        </Link>
        <Link href="/glossaries">
          <Icon name="bookmark" size={23} />
          <div>
            <strong>Glossaries</strong>
            <p>Keep names and terms consistent across a series.</p>
          </div>
        </Link>
      </div>
    </div>
  );
}
