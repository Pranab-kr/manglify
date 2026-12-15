import { sha256Hex } from "@manglify/shared/cache";
import {
  ArchiveError,
  type ArchiveLimits,
  compareNaturalPaths,
  inspectImageBytes,
  isOsMetadataPath,
  isRarSignature,
  MAX_ARCHIVE_ENTRIES,
  MAX_ARCHIVE_EXPANDED_BYTES,
  MAX_DECODED_IMAGE_PIXELS,
  NESTED_ARCHIVE_PATTERN,
  type SupportedRasterMime,
  sanitizeArchivePath,
  type UnpackedArchiveEntry,
  type UnpackWorkerResponse,
  unpackZipArchiveBytesSync,
  type WorkerCompatibleMime,
} from "./archive-core";

export {
  ArchiveError,
  type ArchiveErrorCode,
  type ArchiveLimits,
  compareNaturalPaths,
  type InspectedImageMetadata,
  inspectImageBytes,
  MAX_ARCHIVE_ENTRIES,
  MAX_ARCHIVE_EXPANDED_BYTES,
  MAX_ARCHIVE_INPUT_BYTES,
  MAX_DECODED_IMAGE_PIXELS,
  type SupportedRasterMime,
  type UnpackedArchiveEntry,
  type UnpackWorkerResponse,
  unpackZipArchiveBytesSync,
  type WorkerCompatibleMime,
} from "./archive-core";

export interface LocalPageEntry {
  sourceId: string;
  sourceDigest: string;
  fileName: string;
  displayPath: string;
  mimeType: SupportedRasterMime;
  width: number;
  height: number;
  bytes: Uint8Array;
}

export interface ArchiveIntakeResult {
  sourceKind: "images" | "folder" | "archive";
  archiveName: string;
  entries: LocalPageEntry[];
  warnings: string[];
  totalExpandedBytes: number;
}

async function unpackArchiveViaWorkerOrSync(
  archiveBytes: Uint8Array,
  archiveName: string,
  limits: ArchiveLimits,
  signal?: AbortSignal,
): Promise<{ entries: UnpackedArchiveEntry[]; totalExpandedBytes: number }> {
  if (signal?.aborted) {
    throw new ArchiveError("aborted", "Archive unpacking aborted.");
  }

  const canUseWorker =
    typeof Worker !== "undefined" &&
    typeof globalThis.window !== "undefined" &&
    typeof Blob !== "undefined";

  if (!canUseWorker) {
    return unpackZipArchiveBytesSync(archiveBytes, archiveName, limits);
  }

  return await new Promise<{ entries: UnpackedArchiveEntry[]; totalExpandedBytes: number }>(
    (resolve, reject) => {
      let settled = false;
      let worker: Worker;
      try {
        worker = new Worker(new URL("../workers/unpack.ts", import.meta.url), { type: "module" });
      } catch {
        try {
          resolve(unpackZipArchiveBytesSync(archiveBytes, archiveName, limits));
        } catch (syncErr) {
          reject(syncErr);
        }
        return;
      }

      const cleanup = () => {
        signal?.removeEventListener("abort", onAbort);
        worker.terminate();
      };

      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new ArchiveError("aborted", "Archive unpacking cancelled."));
      };

      signal?.addEventListener("abort", onAbort, { once: true });

      worker.onmessage = (event: MessageEvent<UnpackWorkerResponse>) => {
        if (settled) return;
        settled = true;
        cleanup();
        const data = event.data;
        if (!data.ok || !data.entries) {
          const err = data.error;
          reject(
            new ArchiveError(
              err?.code ?? "corrupt_archive",
              err?.message ?? "Archive unpacking failed.",
              err?.suggestion,
            ),
          );
          return;
        }
        resolve({
          entries: data.entries.map((entry) => ({
            displayPath: entry.displayPath,
            fileName: entry.fileName,
            mimeType: entry.mimeType,
            width: entry.width,
            height: entry.height,
            bytes: new Uint8Array(entry.buffer),
          })),
          totalExpandedBytes: data.totalExpandedBytes ?? 0,
        });
      };

      worker.onerror = () => {
        if (settled) return;
        settled = true;
        cleanup();
        try {
          resolve(unpackZipArchiveBytesSync(archiveBytes, archiveName, limits));
        } catch (syncErr) {
          reject(syncErr);
        }
      };

      const copy = new Uint8Array(archiveBytes.byteLength);
      copy.set(archiveBytes);
      worker.postMessage(
        {
          buffer: copy.buffer,
          archiveName,
          limits,
        },
        [copy.buffer],
      );
    },
  );
}

export async function readLocalArchiveOrFiles(
  fileList: readonly File[] | FileList,
  options: {
    limits?: ArchiveLimits | undefined;
    signal?: AbortSignal | undefined;
    generation?: number | undefined;
    useWorker?: boolean | undefined;
  } = {},
): Promise<ArchiveIntakeResult> {
  const files = Array.from(fileList);
  if (files.length === 0) {
    throw new ArchiveError(
      "unsupported_format",
      "Select at least one image, folder, or CBZ/ZIP file.",
    );
  }

  const limits = options.limits ?? {};
  const maxEntries = limits.maxEntries ?? MAX_ARCHIVE_ENTRIES;
  const maxExpandedBytes = limits.maxExpandedBytes ?? MAX_ARCHIVE_EXPANDED_BYTES;
  const maxPixels = limits.maxPixels ?? MAX_DECODED_IMAGE_PIXELS;

  if (files.length === 1) {
    const single = files[0];
    if (!single) {
      throw new ArchiveError("unsupported_format", "No file provided.");
    }
    const lowerName = single.name.toLowerCase();
    const isCbr =
      lowerName.endsWith(".cbr") ||
      lowerName.endsWith(".rar") ||
      single.type === "application/x-cbr" ||
      single.type === "application/vnd.rar";

    if (isCbr) {
      throw new ArchiveError(
        "unsupported_cbr",
        `CBR / RAR archive "${single.name}" cannot be opened because Manglify does not bundle an un-audited RAR decoder.`,
        "Convert the .cbr archive to .cbz/.zip or extract JPEG, PNG, WebP, or AVIF images locally.",
      );
    }

    const isZip =
      lowerName.endsWith(".cbz") ||
      lowerName.endsWith(".zip") ||
      single.type === "application/zip" ||
      single.type === "application/x-cbz" ||
      single.type === "application/x-zip-compressed";

    if (isZip) {
      const buffer = await single.arrayBuffer();
      const archiveBytes = new Uint8Array(buffer);
      const unpacked =
        options.useWorker === false
          ? unpackZipArchiveBytesSync(archiveBytes, single.name, limits)
          : await unpackArchiveViaWorkerOrSync(archiveBytes, single.name, limits, options.signal);

      const entries: LocalPageEntry[] = [];
      const digestCounts = new Map<string, number>();
      for (let i = 0; i < unpacked.entries.length; i += 1) {
        const item = unpacked.entries[i];
        if (!item) continue;
        const sourceDigest = await sha256Hex(item.bytes);
        const count = (digestCounts.get(sourceDigest) ?? 0) + 1;
        digestCounts.set(sourceDigest, count);
        const suffix = count > 1 ? `-${count}` : "";
        entries.push({
          sourceId: `page-${sourceDigest.slice(0, 16)}${suffix}`,
          sourceDigest,
          fileName: item.fileName,
          displayPath: item.displayPath,
          mimeType: item.mimeType,
          width: item.width,
          height: item.height,
          bytes: item.bytes,
        });
      }

      return {
        sourceKind: "archive",
        archiveName: single.name,
        entries,
        warnings: [],
        totalExpandedBytes: unpacked.totalExpandedBytes,
      };
    }
  }

  const candidateFiles = files.filter((f) => {
    const rel = (f as File & { webkitRelativePath?: string }).webkitRelativePath || f.name;
    return !isOsMetadataPath(rel.replace(/\\/g, "/"));
  });

  if (candidateFiles.length > maxEntries) {
    throw new ArchiveError(
      "too_many_entries",
      `Selected file list (${candidateFiles.length} items) exceeds the ${maxEntries} entry ceiling.`,
    );
  }

  let runningBytes = 0;
  const warnings: string[] = [];
  const rawEntries: Array<{
    displayPath: string;
    fileName: string;
    mimeType: SupportedRasterMime;
    width: number;
    height: number;
    bytes: Uint8Array;
  }> = [];

  for (const file of candidateFiles) {
    if (options.signal?.aborted) {
      throw new ArchiveError("aborted", "File loading cancelled.");
    }
    const relPath =
      ((file as File & { webkitRelativePath?: string }).webkitRelativePath || "").trim() ||
      file.name;
    const normalizedPath = sanitizeArchivePath(relPath);

    if (/\.cbr$|\.rar$/i.test(file.name)) {
      throw new ArchiveError(
        "unsupported_cbr",
        `CBR / RAR archive "${file.name}" is unsupported without an audited decoder.`,
        "Convert to CBZ/ZIP or extract its images locally.",
      );
    }
    if (NESTED_ARCHIVE_PATTERN.test(file.name)) {
      throw new ArchiveError(
        "nested_archive",
        `Open one CBZ/ZIP archive at a time (nested/mixed archive "${file.name}" rejected).`,
      );
    }

    const bytes = new Uint8Array(await file.arrayBuffer());
    if (isRarSignature(bytes)) {
      throw new ArchiveError(
        "unsupported_cbr",
        `File "${file.name}" has a RAR/CBR signature and cannot be opened without an audited RAR decoder.`,
        "Convert to CBZ/ZIP or extract its images locally.",
      );
    }

    runningBytes += bytes.byteLength;
    if (runningBytes > maxExpandedBytes) {
      throw new ArchiveError(
        "expansion_limit_exceeded",
        `Selected files exceed the ${Math.round(maxExpandedBytes / (1024 * 1024))} MiB memory ceiling.`,
      );
    }

    const meta = inspectImageBytes(bytes, normalizedPath, maxPixels);
    rawEntries.push({
      displayPath: normalizedPath,
      fileName: file.name,
      mimeType: meta.mimeType,
      width: meta.width,
      height: meta.height,
      bytes,
    });
  }

  rawEntries.sort((a, b) => compareNaturalPaths(a.displayPath, b.displayPath));

  const entries: LocalPageEntry[] = [];
  const digestCounts = new Map<string, number>();
  for (let i = 0; i < rawEntries.length; i += 1) {
    const item = rawEntries[i];
    if (!item) continue;
    const sourceDigest = await sha256Hex(item.bytes);
    const count = (digestCounts.get(sourceDigest) ?? 0) + 1;
    digestCounts.set(sourceDigest, count);
    const suffix = count > 1 ? `-${count}` : "";
    entries.push({
      sourceId: `page-${sourceDigest.slice(0, 16)}${suffix}`,
      sourceDigest,
      fileName: item.fileName,
      displayPath: item.displayPath,
      mimeType: item.mimeType,
      width: item.width,
      height: item.height,
      bytes: item.bytes,
    });
  }

  const hasFolder = candidateFiles.some((f) => {
    const rel = (f as File & { webkitRelativePath?: string }).webkitRelativePath;
    return typeof rel === "string" && (rel.includes("/") || rel.includes("\\"));
  });

  return {
    sourceKind: hasFolder ? "folder" : "images",
    archiveName: hasFolder
      ? "Local Folder"
      : entries.length === 1
        ? (entries[0]?.fileName ?? "Image")
        : `${entries.length} Local Pages`,
    entries,
    warnings,
    totalExpandedBytes: runningBytes,
  };
}

export interface BoundedPageWindowOptions {
  neighborRadius?: number | undefined;
  createUrl?: ((bytes: Uint8Array, mimeType: SupportedRasterMime) => string) | undefined;
  revokeUrl?: ((url: string) => void) | undefined;
}

export class BoundedPageWindow {
  private readonly entries: readonly LocalPageEntry[];
  private readonly neighborRadius: number;
  private readonly createUrl: (bytes: Uint8Array, mimeType: SupportedRasterMime) => string;
  private readonly revokeUrl: (url: string) => void;
  private readonly activeUrls = new Map<number, string>();

  constructor(entries: readonly LocalPageEntry[], options: BoundedPageWindowOptions = {}) {
    this.entries = entries;
    this.neighborRadius = Math.max(0, options.neighborRadius ?? 1);
    this.createUrl =
      options.createUrl ??
      ((bytes, mimeType) => {
        const copy = new Uint8Array(bytes.byteLength);
        copy.set(bytes);
        return URL.createObjectURL(new Blob([copy], { type: mimeType }));
      });
    this.revokeUrl = options.revokeUrl ?? ((url) => URL.revokeObjectURL(url));
  }

  focusIndex(
    centerIndex: number,
    extraIndices: readonly number[] = [],
  ): {
    activeUrls: ReadonlyMap<number, string>;
    revokedCount: number;
  } {
    const keep = new Set<number>();
    if (this.entries.length > 0) {
      const clamped = Math.max(0, Math.min(this.entries.length - 1, centerIndex));
      const minIdx = Math.max(0, clamped - this.neighborRadius);
      const maxIdx = Math.min(this.entries.length - 1, clamped + this.neighborRadius);
      for (let i = minIdx; i <= maxIdx; i += 1) {
        keep.add(i);
      }
      for (const extra of extraIndices) {
        if (extra >= 0 && extra < this.entries.length) {
          keep.add(extra);
        }
      }
    }

    let revokedCount = 0;
    for (const [idx, url] of this.activeUrls.entries()) {
      if (!keep.has(idx)) {
        this.revokeUrl(url);
        this.activeUrls.delete(idx);
        revokedCount += 1;
      }
    }

    for (const idx of keep) {
      if (!this.activeUrls.has(idx)) {
        const entry = this.entries[idx];
        if (entry) {
          this.activeUrls.set(idx, this.createUrl(entry.bytes, entry.mimeType));
        }
      }
    }

    return { activeUrls: new Map(this.activeUrls), revokedCount };
  }

  getUrl(index: number): string | undefined {
    return this.activeUrls.get(index);
  }

  dispose(): void {
    for (const url of this.activeUrls.values()) {
      this.revokeUrl(url);
    }
    this.activeUrls.clear();
  }
}

export async function convertEntryBytesForWorker(
  entry: LocalPageEntry,
): Promise<{ bytes: Uint8Array; mimeType: WorkerCompatibleMime }> {
  if (entry.mimeType !== "image/avif") {
    return { bytes: entry.bytes, mimeType: entry.mimeType };
  }
  if (typeof document === "undefined") {
    throw new ArchiveError(
      "unsupported_format",
      `AVIF image "${entry.fileName}" requires a browser canvas context to transcode for OCR worker submission.`,
    );
  }
  const copy = new Uint8Array(entry.bytes.byteLength);
  copy.set(entry.bytes);
  const url = URL.createObjectURL(new Blob([copy], { type: "image/avif" }));
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () =>
        reject(
          new ArchiveError(
            "unsupported_format",
            `This browser does not support decoding AVIF image "${entry.fileName}".`,
          ),
        );
      el.src = url;
    });
    const canvas = document.createElement("canvas");
    canvas.width = img.naturalWidth;
    canvas.height = img.naturalHeight;
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      throw new ArchiveError(
        "corrupt_or_active_payload",
        "Unable to acquire canvas context for AVIF.",
      );
    }
    ctx.drawImage(img, 0, 0);
    const pngBlob = await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(
        (b) => (b ? resolve(b) : reject(new Error("Failed to encode AVIF page as PNG."))),
        "image/png",
        1,
      );
    });
    canvas.width = 0;
    canvas.height = 0;
    return { bytes: new Uint8Array(await pngBlob.arrayBuffer()), mimeType: "image/png" };
  } finally {
    URL.revokeObjectURL(url);
  }
}
