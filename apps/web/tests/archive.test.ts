import { zipSync } from "fflate";
import { describe, expect, it } from "vitest";
import {
  ArchiveError,
  BoundedPageWindow,
  compareNaturalPaths,
  inspectImageBytes,
  MAX_ARCHIVE_ENTRIES,
  MAX_ARCHIVE_EXPANDED_BYTES,
  MAX_DECODED_IMAGE_PIXELS,
  readLocalArchiveOrFiles,
} from "@/lib/archive";

function makeMinimalPng(width = 8, height = 8): Uint8Array {
  // Valid minimal PNG IHDR + IDAT + IEND (dimensions encoded cleanly in IHDR)
  // Using real compressed 1x1 PNG when width/height=1, or valid header with valid CRC for header checks
  const sig = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = new Uint8Array(13);
  const view = new DataView(ihdr.buffer);
  view.setUint32(0, width, false);
  view.setUint32(4, height, false);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB

  const makeChunk = (type: string, data: Uint8Array): Uint8Array => {
    const out = new Uint8Array(12 + data.length);
    const dv = new DataView(out.buffer);
    dv.setUint32(0, data.length, false);
    for (let i = 0; i < 4; i += 1) {
      out[4 + i] = type.charCodeAt(i);
    }
    out.set(data, 8);
    // CRC32
    let c = 0xffffffff;
    for (let i = 4; i < 8 + data.length; i += 1) {
      c ^= out[i] ?? 0;
      for (let k = 0; k < 8; k += 1) {
        c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      }
    }
    dv.setUint32(8 + data.length, (c ^ 0xffffffff) >>> 0, false);
    return out;
  };

  // Minimal zlib-stored 1-byte IDAT payload is accepted by header inspector; for real browser decode tests use Playwright
  const idat = makeChunk(
    "IDAT",
    new Uint8Array([0x78, 0x9c, 0x63, 0x00, 0x00, 0x00, 0x01, 0x00, 0x01]),
  );
  const iend = makeChunk("IEND", new Uint8Array(0));
  const ihdrChunk = makeChunk("IHDR", ihdr);

  const full = new Uint8Array(sig.length + ihdrChunk.length + idat.length + iend.length);
  let off = 0;
  for (const part of [sig, ihdrChunk, idat, iend]) {
    full.set(part, off);
    off += part.length;
  }
  return full;
}

function buildRawStoreZipWithDuplicateEntries(name: string, payload: Uint8Array): Uint8Array {
  const nameBytes = new TextEncoder().encode(name);
  const crc = (() => {
    let c = 0xffffffff;
    for (let i = 0; i < payload.length; i += 1) {
      c ^= payload[i] ?? 0;
      for (let k = 0; k < 8; k += 1) {
        c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      }
    }
    return (c ^ 0xffffffff) >>> 0;
  })();

  const makeLocal = (): Uint8Array => {
    const buf = new Uint8Array(30 + nameBytes.length + payload.length);
    const dv = new DataView(buf.buffer);
    dv.setUint32(0, 0x04034b50, true);
    dv.setUint16(4, 20, true);
    dv.setUint32(14, crc, true);
    dv.setUint32(18, payload.length, true);
    dv.setUint32(22, payload.length, true);
    dv.setUint16(26, nameBytes.length, true);
    buf.set(nameBytes, 30);
    buf.set(payload, 30 + nameBytes.length);
    return buf;
  };

  const l1 = makeLocal();
  const l2 = makeLocal();
  const cdOffset = l1.length + l2.length;

  const makeCd = (localOffset: number): Uint8Array => {
    const buf = new Uint8Array(46 + nameBytes.length);
    const dv = new DataView(buf.buffer);
    dv.setUint32(0, 0x02014b50, true);
    dv.setUint16(4, 20, true);
    dv.setUint16(6, 20, true);
    dv.setUint32(16, crc, true);
    dv.setUint32(20, payload.length, true);
    dv.setUint32(24, payload.length, true);
    dv.setUint16(28, nameBytes.length, true);
    dv.setUint32(42, localOffset, true);
    buf.set(nameBytes, 46);
    return buf;
  };

  const cd1 = makeCd(0);
  const cd2 = makeCd(l1.length);
  const cdSize = cd1.length + cd2.length;

  const eocd = new Uint8Array(22);
  const eocdDv = new DataView(eocd.buffer);
  eocdDv.setUint32(0, 0x06054b50, true);
  eocdDv.setUint16(8, 2, true);
  eocdDv.setUint16(10, 2, true);
  eocdDv.setUint32(12, cdSize, true);
  eocdDv.setUint32(16, cdOffset, true);

  const total = new Uint8Array(l1.length + l2.length + cd1.length + cd2.length + eocd.length);
  let pos = 0;
  for (const part of [l1, l2, cd1, cd2, eocd]) {
    total.set(part, pos);
    pos += part.length;
  }
  return total;
}

function makeFile(name: string, bytes: Uint8Array, type = "application/octet-stream"): File {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return new File([copy], name, { type });
}

describe("safe local file and archive intake", () => {
  it("orders pages and chapter folders naturally (page2 before page10)", async () => {
    const names = ["ch10/page1.png", "ch2/page10.png", "ch2/page2.png", "ch1/page1.png"];
    expect([...names].sort(compareNaturalPaths)).toEqual([
      "ch1/page1.png",
      "ch2/page2.png",
      "ch2/page10.png",
      "ch10/page1.png",
    ]);

    const png = makeMinimalPng(800, 1200);
    const cbzBytes = zipSync({
      "chapter2/page10.png": png,
      "chapter2/page2.png": png,
      "chapter1/page2.png": png,
      "chapter1/page1.png": png,
      "__MACOSX/._page1.png": new Uint8Array([1, 2, 3]),
    });

    const result = await readLocalArchiveOrFiles([
      makeFile("chapter.cbz", cbzBytes, "application/zip"),
    ]);
    expect(result.entries.map((e) => e.displayPath)).toEqual([
      "chapter1/page1.png",
      "chapter1/page2.png",
      "chapter2/page2.png",
      "chapter2/page10.png",
    ]);
  });

  it("rejects duplicate entry paths inside ZIP/CBZ archives", async () => {
    const png = makeMinimalPng(100, 100);
    const dupZip = buildRawStoreZipWithDuplicateEntries("page1.png", png);

    await expect(
      readLocalArchiveOrFiles([makeFile("dup.cbz", dupZip, "application/zip")]),
    ).rejects.toMatchObject({
      name: "ArchiveError",
      code: "duplicate_entry",
    });
  });

  it("rejects zip-slip traversal, nested archives, and active HTML/SVG/JS payloads", async () => {
    const png = makeMinimalPng(100, 100);

    const zipSlip = zipSync({ "../../etc/passwd.png": png });
    await expect(readLocalArchiveOrFiles([makeFile("slip.cbz", zipSlip)])).rejects.toMatchObject({
      code: "unsafe_path",
    });

    const nestedArchive = zipSync({
      "01.png": png,
      "inner.cbz": zipSync({ "02.png": png }),
    });
    await expect(
      readLocalArchiveOrFiles([makeFile("nested.cbz", nestedArchive)]),
    ).rejects.toMatchObject({
      code: "nested_archive",
    });

    const activeSvgMasquerading = zipSync({
      "01.png": new TextEncoder().encode('<svg onload="alert(1)"><script>evil()</script></svg>'),
    });
    await expect(
      readLocalArchiveOrFiles([makeFile("svg-trap.cbz", activeSvgMasquerading)]),
    ).rejects.toMatchObject({
      code: "corrupt_or_active_payload",
    });

    const htmlFile = makeFile(
      "reader.html",
      new TextEncoder().encode("<html><script>alert(1)</script></html>"),
      "text/html",
    );
    await expect(readLocalArchiveOrFiles([htmlFile])).rejects.toBeInstanceOf(ArchiveError);
  });

  it("rejects corrupt images and enforces 32 MP pixel ceiling before allocating a raster", async () => {
    const bogusBytes = new Uint8Array([0x00, 0x11, 0x22, 0x33, 0x44, 0x55]);
    expect(() => inspectImageBytes(bogusBytes, "bad.png")).toThrow(ArchiveError);

    const hugeHeaderPng = makeMinimalPng(10_000, 10_000); // 100 MP > 32 MP
    expect(10_000 * 10_000).toBeGreaterThan(MAX_DECODED_IMAGE_PIXELS);
    expect(() => inspectImageBytes(hugeHeaderPng, "huge.png")).toThrowError(/pixel/i);

    const archiveWithHugePng = zipSync({ "huge.png": hugeHeaderPng });
    await expect(
      readLocalArchiveOrFiles([makeFile("huge.cbz", archiveWithHugePng)]),
    ).rejects.toMatchObject({
      code: "pixels_too_large",
    });
  });

  it("enforces 500 entry count and 256 MiB total expanded bytes ceilings", async () => {
    const smallPng = makeMinimalPng(10, 10);
    const tooMany: Record<string, Uint8Array> = {};
    for (let i = 0; i < MAX_ARCHIVE_ENTRIES + 1; i += 1) {
      tooMany[`p${String(i).padStart(4, "0")}.png`] = smallPng;
    }
    const overEntryZip = zipSync(tooMany, { level: 0 });
    await expect(
      readLocalArchiveOrFiles([makeFile("many.cbz", overEntryZip)]),
    ).rejects.toMatchObject({
      code: "too_many_entries",
    });

    // 17 * 16 MiB = 272 MiB > 256 MiB expanded limit while compressed zip stays tiny
    const chunk16M = new Uint8Array(16 * 1024 * 1024);
    chunk16M.set(makeMinimalPng(64, 64), 0);
    const bombEntries: Record<string, Uint8Array> = {};
    for (let i = 0; i < 17; i += 1) {
      bombEntries[`bomb_${String(i).padStart(2, "0")}.png`] = chunk16M;
    }
    expect(17 * chunk16M.byteLength).toBeGreaterThan(MAX_ARCHIVE_EXPANDED_BYTES);
    const bombZip = zipSync(bombEntries, { level: 1 });

    await expect(readLocalArchiveOrFiles([makeFile("bomb.cbz", bombZip)])).rejects.toMatchObject({
      code: "expansion_limit_exceeded",
    });
  }, 30_000);

  it("reports CBR archives with a clear unsupported-format notice and conversion guidance", async () => {
    const rarMagic = new Uint8Array([0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0x01, 0x00]);
    await expect(
      readLocalArchiveOrFiles([makeFile("chapter.cbr", rarMagic, "application/x-cbr")]),
    ).rejects.toMatchObject({
      code: "unsupported_cbr",
    });
  });

  it("decodes only visible pages + bounded neighbors and revokes object URLs outside the window", async () => {
    const png = makeMinimalPng(100, 100);
    const files = Array.from({ length: 8 }, (_, idx) =>
      makeFile(`p${idx + 1}.png`, png, "image/png"),
    );
    const loaded = await readLocalArchiveOrFiles(files);

    let seq = 0;
    const revokedUrls: string[] = [];
    const windowMgr = new BoundedPageWindow(loaded.entries, {
      neighborRadius: 1,
      createUrl: () => {
        seq += 1;
        return `blob:mock/${seq}`;
      },
      revokeUrl: (url) => {
        revokedUrls.push(url);
      },
    });

    const first = windowMgr.focusIndex(0);
    expect([...first.activeUrls.keys()].sort((a, b) => a - b)).toEqual([0, 1]);
    expect(revokedUrls).toEqual([]);

    const moved = windowMgr.focusIndex(5);
    expect([...moved.activeUrls.keys()].sort((a, b) => a - b)).toEqual([4, 5, 6]);
    expect(revokedUrls).toEqual(["blob:mock/1", "blob:mock/2"]);

    windowMgr.dispose();
    expect(revokedUrls).toHaveLength(5);
  });
});
