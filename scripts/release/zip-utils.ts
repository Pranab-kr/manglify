import fs from "node:fs";
import path from "node:path";
import { gzipSync, inflateRawSync } from "node:zlib";

export interface ZipEntryData {
  name: string;
  compressedMethod: number;
  uncompressedSize: number;
  data: Uint8Array;
}

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_DIR_SIGNATURE = 0x02014b50;
const LOCAL_FILE_SIGNATURE = 0x04034b50;

function readUint16LE(buf: Uint8Array, offset: number): number {
  return ((buf[offset] ?? 0) | ((buf[offset + 1] ?? 0) << 8)) >>> 0;
}

function readUint32LE(buf: Uint8Array, offset: number): number {
  return (
    ((buf[offset] ?? 0) |
      ((buf[offset + 1] ?? 0) << 8) |
      ((buf[offset + 2] ?? 0) << 16) |
      ((buf[offset + 3] ?? 0) << 24)) >>>
    0
  );
}

/** Parse and inflate all regular file entries from a standard ZIP archive buffer. */
export function readZipEntries(zipBytes: Uint8Array): Map<string, ZipEntryData> {
  if (zipBytes.length < 22) {
    throw new Error("Invalid ZIP archive: file smaller than 22 bytes.");
  }

  let eocdOffset = -1;
  const searchFloor = Math.max(0, zipBytes.length - 65_558);
  for (let i = zipBytes.length - 22; i >= searchFloor; i -= 1) {
    if (readUint32LE(zipBytes, i) === EOCD_SIGNATURE) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new Error("Invalid ZIP archive: End of Central Directory signature not found.");
  }

  const totalEntries = readUint16LE(zipBytes, eocdOffset + 10);
  const centralDirOffset = readUint32LE(zipBytes, eocdOffset + 16);
  const decoder = new TextDecoder("utf-8");
  const entries = new Map<string, ZipEntryData>();

  let cursor = centralDirOffset;
  for (let idx = 0; idx < totalEntries; idx += 1) {
    if (cursor + 46 > zipBytes.length || readUint32LE(zipBytes, cursor) !== CENTRAL_DIR_SIGNATURE) {
      throw new Error(`Invalid ZIP central directory entry at offset ${cursor}.`);
    }
    const method = readUint16LE(zipBytes, cursor + 10);
    const compressedSize = readUint32LE(zipBytes, cursor + 20);
    const uncompressedSize = readUint32LE(zipBytes, cursor + 24);
    const nameLen = readUint16LE(zipBytes, cursor + 28);
    const extraLen = readUint16LE(zipBytes, cursor + 30);
    const commentLen = readUint16LE(zipBytes, cursor + 32);
    const localHeaderOffset = readUint32LE(zipBytes, cursor + 42);

    const rawName = decoder.decode(zipBytes.subarray(cursor + 46, cursor + 46 + nameLen));
    const name = rawName.replaceAll("\\", "/").replace(/^\/+/, "");
    cursor += 46 + nameLen + extraLen + commentLen;

    if (name.endsWith("/") || name === "") {
      continue;
    }
    if (
      localHeaderOffset + 30 > zipBytes.length ||
      readUint32LE(zipBytes, localHeaderOffset) !== LOCAL_FILE_SIGNATURE
    ) {
      throw new Error(`Invalid local file header for "${name}" at offset ${localHeaderOffset}.`);
    }

    const localNameLen = readUint16LE(zipBytes, localHeaderOffset + 26);
    const localExtraLen = readUint16LE(zipBytes, localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > zipBytes.length) {
      throw new Error(`Truncated ZIP entry data for "${name}".`);
    }

    const compressedSlice = zipBytes.subarray(dataStart, dataEnd);
    let data: Uint8Array;
    if (method === 0) {
      data = new Uint8Array(compressedSlice);
    } else if (method === 8) {
      data = new Uint8Array(inflateRawSync(compressedSlice));
    } else {
      throw new Error(`Unsupported ZIP compression method ${method} for "${name}".`);
    }

    entries.set(name, {
      name,
      compressedMethod: method,
      uncompressedSize,
      data,
    });
  }

  return entries;
}

/** Extract a ZIP archive safely into destDir with zip-slip traversal protection. */
export function extractZipToDirectory(zipPath: string, destDir: string): string[] {
  const resolvedDest = path.resolve(destDir);
  fs.mkdirSync(resolvedDest, { recursive: true });
  const zipBytes = new Uint8Array(fs.readFileSync(zipPath));
  const entries = readZipEntries(zipBytes);
  const extracted: string[] = [];

  for (const [entryName, entry] of entries.entries()) {
    if (entryName.includes("..") || path.isAbsolute(entryName)) {
      throw new Error(`Unsafe ZIP entry path rejected: "${entryName}".`);
    }
    const targetPath = path.resolve(resolvedDest, entryName);
    const rel = path.relative(resolvedDest, targetPath);
    if (rel.startsWith("..") || path.isAbsolute(rel)) {
      throw new Error(`ZIP entry escapes destination directory: "${entryName}".`);
    }
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    fs.writeFileSync(targetPath, entry.data);
    extracted.push(entryName);
  }

  return extracted;
}

function writeOctalField(buf: Uint8Array, offset: number, length: number, value: number): void {
  const octal = value.toString(8).padStart(length - 1, "0");
  const encoded = Buffer.from(`${octal}\0`, "ascii");
  encoded.copy(Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength), offset, 0, length);
}

function splitTarPath(entryPath: string): { name: string; prefix: string } {
  const normalized = entryPath.replaceAll("\\", "/").replace(/^\/+/, "");
  const nameBytes = Buffer.byteLength(normalized, "utf8");
  if (nameBytes <= 100) {
    return { name: normalized, prefix: "" };
  }
  const parts = normalized.split("/");
  for (let i = parts.length - 1; i > 0; i -= 1) {
    const prefix = parts.slice(0, i).join("/");
    const name = parts.slice(i).join("/");
    if (Buffer.byteLength(prefix, "utf8") <= 155 && Buffer.byteLength(name, "utf8") <= 100) {
      return { name, prefix };
    }
  }
  throw new Error(`Path exceeds POSIX USTAR 255-byte tar limit: "${normalized}".`);
}

function createUstarHeader(entryPath: string, size: number, mode: number): Uint8Array {
  const header = Buffer.alloc(512, 0);
  const { name, prefix } = splitTarPath(entryPath);

  Buffer.from(name, "utf8").copy(header, 0, 0, 100);
  writeOctalField(header, 100, 8, mode);
  writeOctalField(header, 108, 8, 0);
  writeOctalField(header, 116, 8, 0);
  writeOctalField(header, 124, 12, size);
  writeOctalField(header, 136, 12, 0); // Deterministic epoch mtime
  header.fill(0x20, 148, 156); // Checksum placeholder
  header[156] = 0x30; // '0' regular file
  Buffer.from("ustar\0", "ascii").copy(header, 257);
  Buffer.from("00", "ascii").copy(header, 263);
  if (prefix) {
    Buffer.from(prefix, "utf8").copy(header, 345, 0, 155);
  }

  let checksum = 0;
  for (let i = 0; i < 512; i += 1) {
    checksum += header[i] ?? 0;
  }
  const chkStr = `${checksum.toString(8).padStart(6, "0")}\0 `;
  Buffer.from(chkStr, "ascii").copy(header, 148, 0, 8);
  return header;
}

/** Build a deterministic gzipped POSIX USTAR source archive from relative file paths. */
export function createDeterministicTarGz(
  rootDir: string,
  relativePaths: readonly string[],
): Uint8Array {
  const sorted = [...relativePaths].map((p) => p.replaceAll("\\", "/")).sort();
  const chunks: Uint8Array[] = [];

  for (const relPath of sorted) {
    const absPath = path.resolve(rootDir, relPath);
    const stat = fs.statSync(absPath);
    if (!stat.isFile()) {
      continue;
    }
    const content = fs.readFileSync(absPath);
    const mode = relPath.endsWith(".sh") ? 0o755 : 0o644;
    chunks.push(createUstarHeader(relPath, content.byteLength, mode));
    if (content.byteLength > 0) {
      chunks.push(content);
      const remainder = content.byteLength % 512;
      if (remainder !== 0) {
        chunks.push(Buffer.alloc(512 - remainder, 0));
      }
    }
  }

  // Two zero blocks end a tar stream
  chunks.push(Buffer.alloc(1024, 0));
  const tarBuffer = Buffer.concat(chunks);
  return new Uint8Array(gzipSync(tarBuffer, { level: 9 }));
}

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    c ^= bytes[i] ?? 0;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

/** Build a valid uncompressed (STORE) ZIP buffer from map of entry paths to bytes. */
export function createStoredZipBytes(files: Record<string, Uint8Array>): Uint8Array {
  const encoder = new TextEncoder();
  const localParts: Uint8Array[] = [];
  const centralParts: Uint8Array[] = [];
  let offset = 0;

  const entries = Object.entries(files).sort(([a], [b]) => a.localeCompare(b));
  for (const [rawName, data] of entries) {
    const name = rawName.replaceAll("\\", "/").replace(/^\/+/, "");
    const nameBytes = encoder.encode(name);
    const sum = crc32(data);

    const local = Buffer.alloc(30 + nameBytes.length);
    local.writeUInt32LE(LOCAL_FILE_SIGNATURE, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(sum, 14);
    local.writeUInt32LE(data.byteLength, 18);
    local.writeUInt32LE(data.byteLength, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    local.writeUInt16LE(0, 28);
    Buffer.from(nameBytes).copy(local, 30);

    localParts.push(local, data);

    const central = Buffer.alloc(46 + nameBytes.length);
    central.writeUInt32LE(CENTRAL_DIR_SIGNATURE, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(sum, 16);
    central.writeUInt32LE(data.byteLength, 20);
    central.writeUInt32LE(data.byteLength, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    Buffer.from(nameBytes).copy(central, 46);
    centralParts.push(central);

    offset += local.byteLength + data.byteLength;
  }

  const centralDirBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(EOCD_SIGNATURE, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDirBuf.byteLength, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return new Uint8Array(Buffer.concat([...localParts, centralDirBuf, eocd]));
}
