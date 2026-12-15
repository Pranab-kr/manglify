import {
  ArchiveError,
  type ArchiveLimits,
  type UnpackWorkerResponse,
  unpackZipArchiveBytesSync,
} from "../lib/archive-core";

interface UnpackWorkerRequest {
  buffer: ArrayBuffer;
  archiveName: string;
  limits?: ArchiveLimits | undefined;
}

self.onmessage = (event: MessageEvent<UnpackWorkerRequest>) => {
  const { buffer, archiveName, limits } = event.data;
  try {
    const archiveBytes = new Uint8Array(buffer);
    const result = unpackZipArchiveBytesSync(archiveBytes, archiveName, limits ?? {});
    const transferList: ArrayBuffer[] = [];
    const responseEntries = result.entries.map((entry) => {
      const copy = new Uint8Array(entry.bytes.byteLength);
      copy.set(entry.bytes);
      transferList.push(copy.buffer);
      return {
        displayPath: entry.displayPath,
        fileName: entry.fileName,
        mimeType: entry.mimeType,
        width: entry.width,
        height: entry.height,
        buffer: copy.buffer,
      };
    });

    const response: UnpackWorkerResponse = {
      ok: true,
      entries: responseEntries,
      totalExpandedBytes: result.totalExpandedBytes,
    };
    self.postMessage(response, { transfer: transferList });
  } catch (err) {
    const response: UnpackWorkerResponse = {
      ok: false,
      error:
        err instanceof ArchiveError
          ? {
              code: err.code,
              message: err.message,
              suggestion: err.suggestion,
            }
          : {
              code: "corrupt_archive",
              message: err instanceof Error ? err.message : "Archive unpacking failed.",
            },
    };
    self.postMessage(response);
  }
};
