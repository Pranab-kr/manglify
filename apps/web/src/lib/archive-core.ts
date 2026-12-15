import { Unzip, type UnzipFile, UnzipInflate } from "fflate";

export const MAX_ARCHIVE_ENTRIES = 500;
export const MAX_ARCHIVE_EXPANDED_BYTES = 256 * 1024 * 1024;
export const MAX_DECODED_IMAGE_PIXELS = 32_000_000;
export const MAX_ARCHIVE_INPUT_BYTES = 512 * 1024 * 1024;

export type SupportedRasterMime = "image/png" | "image/jpeg" | "image/webp" | "image/avif";
export type WorkerCompatibleMime = "image/png" | "image/jpeg" | "image/webp";

export type ArchiveErrorCode =
  | "unsupported_cbr"
  | "unsupported_format"
  | "unsafe_path"
  | "duplicate_entry"
  | "nested_archive"
  | "corrupt_or_active_payload"
  | "corrupt_archive"
  | "pixels_too_large"
  | "too_many_entries"
  | "expansion_limit_exceeded"
  | "aborted";

export class ArchiveError extends Error {
  readonly code: ArchiveErrorCode;
  readonly suggestion?: string | undefined;

  constructor(code: ArchiveErrorCode, message: string, suggestion?: string) {
    super(message);
    this.name = "ArchiveError";
    this.code = code;
    this.suggestion = suggestion;
  }
}

export interface InspectedImageMetadata {
  mimeType: SupportedRasterMime;
  width: number;
  height: number;
  byteLength: number;
}

export interface ArchiveLimits {
  maxEntries?: number | undefined;
  maxExpandedBytes?: number | undefined;
  maxPixels?: number | undefined;
  maxInputBytes?: number | undefined;
}

export interface UnpackedArchiveEntry {
  displayPath: string;
  fileName: string;
  mimeType: SupportedRasterMime;
  width: number;
  height: number;
  bytes: Uint8Array;
}

export interface UnpackWorkerResponse {
  ok: boolean;
  entries?: Array<{
    displayPath: string;
    fileName: string;
    mimeType: SupportedRasterMime;
    width: number;
    height: number;
    buffer: ArrayBuffer;
  }>;
  totalExpandedBytes?: number;
  error?: {
    code: ArchiveErrorCode;
    message: string;
    suggestion?: string | undefined;
  };
}

export const NESTED_ARCHIVE_PATTERN = /\.(zip|cbz|rar|cbr|7z|tar|gz|tgz|bz2|xz)$/i;
const ACTIVE_OR_DISALLOWED_PATTERN =
  /\.(html?|xhtml|svg|xml|js|mjs|cjs|ts|tsx|jsx|css|wasm|bat|cmd|sh|exe|dll|pdf)$/i;
const SUPPORTED_IMAGE_EXT_PATTERN = /\.(png|jpe?g|webp|avif)$/i;

const naturalCollator = new Intl.Collator("en", { numeric: true, sensitivity: "base" });

export function compareNaturalPaths(a: string, b: string): number {
  const partsA = a.replace(/\\/g, "/").split("/");
  const partsB = b.replace(/\\/g, "/").split("/");
  const len = Math.min(partsA.length, partsB.length);
  for (let i = 0; i < len; i += 1) {
    const segA = partsA[i] ?? "";
    const segB = partsB[i] ?? "";
    const cmp = naturalCollator.compare(segA, segB);
    if (cmp !== 0) {
      return cmp;
    }
    if (segA !== segB) {
      return segA < segB ? -1 : 1;
    }
  }
  return partsA.length - partsB.length;
}

export function sanitizeArchivePath(rawName: string): string {
  if (rawName.includes("\0")) {
    throw new ArchiveError("unsafe_path", `Archive entry "${rawName}" contains null bytes.`);
  }
  const slashNormalized = rawName.replace(/\\/g, "/");
  if (slashNormalized.startsWith("/") || /^[A-Za-z]:/.test(slashNormalized)) {
    throw new ArchiveError(
      "unsafe_path",
      `Archive entry "${rawName}" uses an absolute path, which is forbidden.`,
    );
  }
  const segments = slashNormalized.split("/");
  for (const seg of segments) {
    if (seg === "..") {
      throw new ArchiveError(
        "unsafe_path",
        `Archive entry "${rawName}" attempts path traversal (".."), which is forbidden.`,
      );
    }
  }
  return segments.filter((s) => s.length > 0 && s !== ".").join("/");
}

export function isOsMetadataPath(normalizedPath: string): boolean {
  if (normalizedPath.startsWith("__MACOSX/") || normalizedPath === "__MACOSX") {
    return true;
  }
  const base = normalizedPath.split("/").pop() ?? normalizedPath;
  return (
    base === ".DS_Store" || base === "Thumbs.db" || base === "desktop.ini" || base.startsWith("._")
  );
}

export function isRarSignature(bytes: Uint8Array): boolean {
  if (bytes.length < 6) {
    return false;
  }
  return (
    bytes[0] === 0x52 &&
    bytes[1] === 0x61 &&
    bytes[2] === 0x72 &&
    bytes[3] === 0x21 &&
    bytes[4] === 0x1a &&
    bytes[5] === 0x07
  );
}

function isZipSignature(bytes: Uint8Array): boolean {
  if (bytes.length < 4) {
    return false;
  }
  return (
    bytes[0] === 0x50 &&
    bytes[1] === 0x4b &&
    ((bytes[2] === 0x03 && bytes[3] === 0x04) ||
      (bytes[2] === 0x05 && bytes[3] === 0x06) ||
      (bytes[2] === 0x07 && bytes[3] === 0x08))
  );
}

function looksLikeActiveMarkup(bytes: Uint8Array): boolean {
  const sampleLen = Math.min(bytes.length, 512);
  let text = "";
  for (let i = 0; i < sampleLen; i += 1) {
    text += String.fromCharCode(bytes[i] ?? 0);
  }
  const trimmed = text.trimStart().toLowerCase();
  return (
    trimmed.startsWith("<svg") ||
    trimmed.startsWith("<!doctype") ||
    trimmed.startsWith("<html") ||
    trimmed.startsWith("<script") ||
    trimmed.startsWith("<?xml")
  );
}

function readUint16BE(bytes: Uint8Array, offset: number): number {
  return ((bytes[offset] ?? 0) << 8) | (bytes[offset + 1] ?? 0);
}

function readUint32BE(bytes: Uint8Array, offset: number): number {
  return (
    (((bytes[offset] ?? 0) << 24) |
      ((bytes[offset + 1] ?? 0) << 16) |
      ((bytes[offset + 2] ?? 0) << 8) |
      (bytes[offset + 3] ?? 0)) >>>
    0
  );
}

function readUint16LE(bytes: Uint8Array, offset: number): number {
  return (bytes[offset] ?? 0) | ((bytes[offset + 1] ?? 0) << 8);
}

function readUint24LE(bytes: Uint8Array, offset: number): number {
  return (bytes[offset] ?? 0) | ((bytes[offset + 1] ?? 0) << 8) | ((bytes[offset + 2] ?? 0) << 16);
}

function readFourCC(bytes: Uint8Array, offset: number): string {
  return String.fromCharCode(
    bytes[offset] ?? 0,
    bytes[offset + 1] ?? 0,
    bytes[offset + 2] ?? 0,
    bytes[offset + 3] ?? 0,
  );
}

function inspectPngDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.length < 24) return null;
  if (
    bytes[0] !== 0x89 ||
    bytes[1] !== 0x50 ||
    bytes[2] !== 0x4e ||
    bytes[3] !== 0x47 ||
    bytes[4] !== 0x0d ||
    bytes[5] !== 0x0a ||
    bytes[6] !== 0x1a ||
    bytes[7] !== 0x0a
  ) {
    return null;
  }
  if (readFourCC(bytes, 12) !== "IHDR") return null;
  const width = readUint32BE(bytes, 16);
  const height = readUint32BE(bytes, 20);
  return width > 0 && height > 0 ? { width, height } : null;
}

function inspectJpegDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  let offset = 2;
  while (offset + 3 < bytes.length) {
    if (bytes[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    while (offset < bytes.length && bytes[offset] === 0xff) {
      offset += 1;
    }
    if (offset >= bytes.length) break;
    const marker = bytes[offset] ?? 0;
    offset += 1;
    if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (offset + 1 >= bytes.length) break;
    const segLength = readUint16BE(bytes, offset);
    if (segLength < 2 || offset + segLength > bytes.length) break;
    const isSof =
      marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isSof && offset + 7 < bytes.length) {
      const height = readUint16BE(bytes, offset + 3);
      const width = readUint16BE(bytes, offset + 5);
      return width > 0 && height > 0 ? { width, height } : null;
    }
    offset += segLength;
  }
  return null;
}

function inspectWebpDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.length < 25 || readFourCC(bytes, 0) !== "RIFF" || readFourCC(bytes, 8) !== "WEBP") {
    return null;
  }
  const chunkType = readFourCC(bytes, 12);
  let width = 0;
  let height = 0;

  if (chunkType === "VP8 ") {
    if (bytes.length < 30 || bytes[23] !== 0x9d || bytes[24] !== 0x01 || bytes[25] !== 0x2a) {
      return null;
    }
    width = readUint16LE(bytes, 26) & 0x3fff;
    height = readUint16LE(bytes, 28) & 0x3fff;
  } else if (chunkType === "VP8L") {
    if (bytes.length < 25 || bytes[20] !== 0x2f) return null;
    const b0 = bytes[21] ?? 0;
    const b1 = bytes[22] ?? 0;
    const b2 = bytes[23] ?? 0;
    const b3 = bytes[24] ?? 0;
    width = (b0 | ((b1 & 0x3f) << 8)) + 1;
    height = (((b1 >> 6) | (b2 << 2) | ((b3 & 0x0f) << 10)) & 0x3fff) + 1;
  } else if (chunkType === "VP8X") {
    if (bytes.length < 30) return null;
    width = readUint24LE(bytes, 24) + 1;
    height = readUint24LE(bytes, 27) + 1;
  } else {
    return null;
  }

  return width > 0 && height > 0 ? { width, height } : null;
}

function findIsoBox(
  bytes: Uint8Array,
  start: number,
  end: number,
  targetType: string,
): { offset: number; size: number; headerSize: number } | null {
  let cursor = start;
  while (cursor + 8 <= end) {
    let size = readUint32BE(bytes, cursor);
    const boxType = readFourCC(bytes, cursor + 4);
    let headerSize = 8;
    if (size === 1) {
      if (cursor + 16 > end) return null;
      const hi = readUint32BE(bytes, cursor + 8);
      const lo = readUint32BE(bytes, cursor + 12);
      size = hi * 2 ** 32 + lo;
      headerSize = 16;
    } else if (size === 0) {
      size = end - cursor;
    }
    if (size < headerSize || cursor + size > end) return null;
    if (boxType === targetType) return { offset: cursor, size, headerSize };
    cursor += size;
  }
  return null;
}

function inspectAvifDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.length < 24 || readFourCC(bytes, 4) !== "ftyp") return null;
  const ftypSize = readUint32BE(bytes, 0);
  if (ftypSize < 16 || ftypSize > bytes.length) return null;
  const majorBrand = readFourCC(bytes, 8);
  let hasAvifBrand = majorBrand === "avif" || majorBrand === "avis";
  for (let off = 16; off + 4 <= ftypSize; off += 4) {
    const brand = readFourCC(bytes, off);
    if (brand === "avif" || brand === "avis") {
      hasAvifBrand = true;
      break;
    }
  }
  if (!hasAvifBrand) return null;

  const meta = findIsoBox(bytes, ftypSize, bytes.length, "meta");
  if (!meta) return null;
  const iprp = findIsoBox(
    bytes,
    meta.offset + meta.headerSize + 4,
    meta.offset + meta.size,
    "iprp",
  );
  if (!iprp) return null;
  const ipco = findIsoBox(bytes, iprp.offset + iprp.headerSize, iprp.offset + iprp.size, "ipco");
  if (!ipco) return null;

  let cursor = ipco.offset + ipco.headerSize;
  const ipcoEnd = ipco.offset + ipco.size;
  let maxW = 0;
  let maxH = 0;
  while (cursor + 8 <= ipcoEnd) {
    const ispe = findIsoBox(bytes, cursor, ipcoEnd, "ispe");
    if (!ispe) break;
    const payloadStart = ispe.offset + ispe.headerSize + 4;
    if (payloadStart + 8 <= ispe.offset + ispe.size) {
      const w = readUint32BE(bytes, payloadStart);
      const h = readUint32BE(bytes, payloadStart + 4);
      if (w > 0 && h > 0 && w * h > maxW * maxH) {
        maxW = w;
        maxH = h;
      }
    }
    cursor = ispe.offset + ispe.size;
  }

  return maxW > 0 && maxH > 0 ? { width: maxW, height: maxH } : null;
}

export function inspectImageBytes(
  bytes: Uint8Array,
  fileName: string,
  maxPixels = MAX_DECODED_IMAGE_PIXELS,
): InspectedImageMetadata {
  if (bytes.byteLength === 0) {
    throw new ArchiveError("corrupt_or_active_payload", `File "${fileName}" is empty.`);
  }
  if (ACTIVE_OR_DISALLOWED_PATTERN.test(fileName) || looksLikeActiveMarkup(bytes)) {
    throw new ArchiveError(
      "corrupt_or_active_payload",
      `Rejected non-raster or active payload "${fileName}". Only JPEG, PNG, WebP, and supported AVIF images are permitted.`,
    );
  }

  const png = inspectPngDimensions(bytes);
  if (png) {
    if (png.width * png.height > maxPixels) {
      throw new ArchiveError(
        "pixels_too_large",
        `Image "${fileName}" (${png.width}x${png.height}) exceeds the ${maxPixels.toLocaleString()} pixel ceiling before decode.`,
      );
    }
    return {
      mimeType: "image/png",
      width: png.width,
      height: png.height,
      byteLength: bytes.byteLength,
    };
  }

  const jpeg = inspectJpegDimensions(bytes);
  if (jpeg) {
    if (jpeg.width * jpeg.height > maxPixels) {
      throw new ArchiveError(
        "pixels_too_large",
        `Image "${fileName}" (${jpeg.width}x${jpeg.height}) exceeds the ${maxPixels.toLocaleString()} pixel ceiling before decode.`,
      );
    }
    return {
      mimeType: "image/jpeg",
      width: jpeg.width,
      height: jpeg.height,
      byteLength: bytes.byteLength,
    };
  }

  const webp = inspectWebpDimensions(bytes);
  if (webp) {
    if (webp.width * webp.height > maxPixels) {
      throw new ArchiveError(
        "pixels_too_large",
        `Image "${fileName}" (${webp.width}x${webp.height}) exceeds the ${maxPixels.toLocaleString()} pixel ceiling before decode.`,
      );
    }
    return {
      mimeType: "image/webp",
      width: webp.width,
      height: webp.height,
      byteLength: bytes.byteLength,
    };
  }

  const avif = inspectAvifDimensions(bytes);
  if (avif) {
    if (avif.width * avif.height > maxPixels) {
      throw new ArchiveError(
        "pixels_too_large",
        `Image "${fileName}" (${avif.width}x${avif.height}) exceeds the ${maxPixels.toLocaleString()} pixel ceiling before decode.`,
      );
    }
    return {
      mimeType: "image/avif",
      width: avif.width,
      height: avif.height,
      byteLength: bytes.byteLength,
    };
  }

  throw new ArchiveError(
    "corrupt_or_active_payload",
    `Image "${fileName}" has corrupt or unsupported raster headers.`,
  );
}

export function unpackZipArchiveBytesSync(
  archiveBytes: Uint8Array,
  archiveName: string,
  limits: ArchiveLimits = {},
): { entries: UnpackedArchiveEntry[]; totalExpandedBytes: number } {
  const maxEntries = limits.maxEntries ?? MAX_ARCHIVE_ENTRIES;
  const maxExpandedBytes = limits.maxExpandedBytes ?? MAX_ARCHIVE_EXPANDED_BYTES;
  const maxPixels = limits.maxPixels ?? MAX_DECODED_IMAGE_PIXELS;
  const maxInputBytes = limits.maxInputBytes ?? MAX_ARCHIVE_INPUT_BYTES;

  if (archiveBytes.byteLength > maxInputBytes) {
    throw new ArchiveError(
      "expansion_limit_exceeded",
      `Archive "${archiveName}" exceeds the ${Math.round(maxInputBytes / (1024 * 1024))} MiB input limit.`,
    );
  }

  if (isRarSignature(archiveBytes) || /\.cbr$/i.test(archiveName) || /\.rar$/i.test(archiveName)) {
    throw new ArchiveError(
      "unsupported_cbr",
      `CBR / RAR archive "${archiveName}" cannot be opened because Manglify does not bundle an un-audited RAR decoder.`,
      "Convert the .cbr archive to .cbz/.zip (for example via 7-Zip or comic converter) or extract JPEG/PNG/WebP images into a folder locally.",
    );
  }

  if (!isZipSignature(archiveBytes)) {
    throw new ArchiveError(
      "corrupt_archive",
      `Archive "${archiveName}" does not contain a valid ZIP/CBZ header.`,
    );
  }

  let abortedError: ArchiveError | null = null;
  let entryCount = 0;
  let runningExpandedBytes = 0;
  const seenPaths = new Set<string>();
  const unpacked: UnpackedArchiveEntry[] = [];

  const unzip = new Unzip();
  unzip.register(UnzipInflate);

  unzip.onfile = (file: UnzipFile) => {
    if (abortedError) {
      file.terminate();
      return;
    }

    const rawName = file.name;
    let normalizedPath: string;
    try {
      normalizedPath = sanitizeArchivePath(rawName);
    } catch (err) {
      abortedError =
        err instanceof ArchiveError
          ? err
          : new ArchiveError("unsafe_path", `Unsafe archive path "${rawName}".`);
      file.terminate();
      return;
    }

    if (rawName.endsWith("/") || normalizedPath.length === 0 || isOsMetadataPath(normalizedPath)) {
      return;
    }

    entryCount += 1;
    if (entryCount > maxEntries) {
      abortedError = new ArchiveError(
        "too_many_entries",
        `Archive "${archiveName}" exceeds the ${maxEntries} entry ceiling.`,
      );
      file.terminate();
      return;
    }

    const dedupeKey = normalizedPath.toLowerCase();
    if (seenPaths.has(dedupeKey)) {
      abortedError = new ArchiveError(
        "duplicate_entry",
        `Archive "${archiveName}" contains duplicate entry path "${normalizedPath}".`,
      );
      file.terminate();
      return;
    }
    seenPaths.add(dedupeKey);

    if (NESTED_ARCHIVE_PATTERN.test(normalizedPath)) {
      abortedError = new ArchiveError(
        "nested_archive",
        `Nested archive "${normalizedPath}" inside "${archiveName}" was rejected without recursive unpacking.`,
      );
      file.terminate();
      return;
    }

    if (ACTIVE_OR_DISALLOWED_PATTERN.test(normalizedPath)) {
      abortedError = new ArchiveError(
        "corrupt_or_active_payload",
        `Active or disallowed payload "${normalizedPath}" inside "${archiveName}" was rejected.`,
      );
      file.terminate();
      return;
    }

    if (!SUPPORTED_IMAGE_EXT_PATTERN.test(normalizedPath)) {
      abortedError = new ArchiveError(
        "unsupported_format",
        `Unsupported archive entry "${normalizedPath}" inside "${archiveName}". Only PNG, JPEG, WebP, and AVIF images are accepted.`,
      );
      file.terminate();
      return;
    }

    if (
      typeof file.originalSize === "number" &&
      Number.isFinite(file.originalSize) &&
      file.originalSize > 0 &&
      runningExpandedBytes + file.originalSize > maxExpandedBytes
    ) {
      abortedError = new ArchiveError(
        "expansion_limit_exceeded",
        `Archive "${archiveName}" exceeds the ${Math.round(maxExpandedBytes / (1024 * 1024))} MiB expanded byte ceiling.`,
      );
      file.terminate();
      return;
    }

    const chunks: Uint8Array[] = [];
    let fileExpandedBytes = 0;

    file.ondata = (err, chunk, final) => {
      if (abortedError) {
        file.terminate();
        return;
      }
      if (err) {
        abortedError = new ArchiveError(
          "corrupt_archive",
          `Failed to decompress "${normalizedPath}" in "${archiveName}": ${err.message}`,
        );
        file.terminate();
        return;
      }

      runningExpandedBytes += chunk.byteLength;
      fileExpandedBytes += chunk.byteLength;
      if (runningExpandedBytes > maxExpandedBytes) {
        abortedError = new ArchiveError(
          "expansion_limit_exceeded",
          `Archive "${archiveName}" exceeded ${Math.round(maxExpandedBytes / (1024 * 1024))} MiB during decompression.`,
        );
        file.terminate();
        return;
      }

      chunks.push(chunk);
      if (final) {
        const merged = new Uint8Array(fileExpandedBytes);
        let offset = 0;
        for (const piece of chunks) {
          merged.set(piece, offset);
          offset += piece.byteLength;
        }
        try {
          const meta = inspectImageBytes(merged, normalizedPath, maxPixels);
          const baseName = normalizedPath.split("/").pop() ?? normalizedPath;
          unpacked.push({
            displayPath: normalizedPath,
            fileName: baseName,
            mimeType: meta.mimeType,
            width: meta.width,
            height: meta.height,
            bytes: merged,
          });
        } catch (inspectErr) {
          abortedError =
            inspectErr instanceof ArchiveError
              ? inspectErr
              : new ArchiveError("corrupt_or_active_payload", `Invalid image "${normalizedPath}".`);
        }
      }
    };

    try {
      file.start();
    } catch (startErr) {
      abortedError = new ArchiveError(
        "corrupt_archive",
        `Unable to read entry "${normalizedPath}": ${startErr instanceof Error ? startErr.message : "corrupt stream"}.`,
      );
      file.terminate();
    }
  };

  const SLICE_SIZE = 256 * 1024;
  try {
    for (let offset = 0; offset < archiveBytes.byteLength; offset += SLICE_SIZE) {
      const end = Math.min(archiveBytes.byteLength, offset + SLICE_SIZE);
      const isFinal = end >= archiveBytes.byteLength;
      unzip.push(archiveBytes.subarray(offset, end), isFinal);
      if (abortedError) {
        throw abortedError;
      }
    }
  } catch (err) {
    if (err instanceof ArchiveError) throw err;
    if (abortedError) throw abortedError;
    throw new ArchiveError(
      "corrupt_archive",
      `Failed to unpack "${archiveName}": ${err instanceof Error ? err.message : "corrupt ZIP stream"}.`,
    );
  }

  if (abortedError) throw abortedError;

  if (unpacked.length === 0) {
    throw new ArchiveError(
      "corrupt_archive",
      `Archive "${archiveName}" contained zero supported image pages.`,
    );
  }

  unpacked.sort((a, b) => compareNaturalPaths(a.displayPath, b.displayPath));
  return { entries: unpacked, totalExpandedBytes: runningExpandedBytes };
}
