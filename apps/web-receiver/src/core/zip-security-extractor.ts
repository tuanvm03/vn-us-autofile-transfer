import { validateArchiveEntryPath } from '@autofile/shared';
import { Unzip, UnzipInflate, UnzipPassThrough } from 'fflate';

export interface WritableFileSinkHandle {
  write(chunk: Uint8Array): Promise<void>;
  close(): Promise<void>;
  abort(): Promise<void>;
}

/**
 * UI-independent destination directory abstraction (`D:\Shop`).
 * Implemented via Chrome `FileSystemDirectoryHandle` in browser and `node:fs` in tests / Portable EXE.
 */
export interface TargetDirectorySink {
  readonly label: string;
  ensureDirectory(segments: string[]): Promise<void>;
  openFileWriter(segments: string[]): Promise<WritableFileSinkHandle>;
}

export class ZipSlipSecurityError extends Error {
  public readonly code = 'ZIP_SLIP_BLOCKED' as const;
  public readonly offendingEntry: string;

  constructor(offendingEntry: string, reason: string) {
    super(`ZIP_SLIP_BLOCKED on entry "${offendingEntry}": ${reason}`);
    this.name = 'ZipSlipSecurityError';
    this.offendingEntry = offendingEntry;
  }
}

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_FILE_HEADER_SIGNATURE = 0x02014b50;
const utf8Decoder = new TextDecoder('utf-8');

/**
 * Layer 1 Defense: Parses the ZIP Central Directory upfront BEFORE touching the destination
 * filesystem. If ANY entry anywhere in the archive contains `../`, `..\`, absolute paths,
 * drive letters, NTFS streams, or Windows reserved names (`CON`, `NUL`, etc.), throws
 * `ZipSlipSecurityError` immediately so ZERO files or folders are created on `D:\Shop`.
 */
export function preScanZipCentralDirectoryForZipSlip(zipBytes: Uint8Array): string[] {
  if (zipBytes.byteLength < 22) {
    throw new Error('Invalid or truncated ZIP archive (< 22 bytes).');
  }

  const view = new DataView(
    zipBytes.buffer,
    zipBytes.byteOffset,
    zipBytes.byteLength,
  );

  // Locate End of Central Directory (EOCD) record scanning backward (max 64KB comment)
  const minEocdOffset = Math.max(0, zipBytes.byteLength - 65_557);
  let eocdOffset = -1;

  for (let pos = zipBytes.byteLength - 22; pos >= minEocdOffset; pos--) {
    if (view.getUint32(pos, true) === EOCD_SIGNATURE) {
      eocdOffset = pos;
      break;
    }
  }

  if (eocdOffset < 0) {
    throw new Error('Malformed ZIP archive: End of Central Directory (EOCD) signature not found.');
  }

  const totalEntries = view.getUint16(eocdOffset + 10, true);
  const centralDirSize = view.getUint32(eocdOffset + 12, true);
  const centralDirOffset = view.getUint32(eocdOffset + 16, true);

  // Standard non-ZIP64 Central Directory check
  if (
    centralDirOffset !== 0xffffffff &&
    centralDirOffset + centralDirSize <= zipBytes.byteLength
  ) {
    const verifiedPaths: string[] = [];
    let cursor = centralDirOffset;

    for (let i = 0; i < totalEntries && cursor + 46 <= zipBytes.byteLength; i++) {
      const sig = view.getUint32(cursor, true);
      if (sig !== CENTRAL_FILE_HEADER_SIGNATURE) {
        throw new Error('Malformed ZIP Central Directory header signature.');
      }

      const fileNameLen = view.getUint16(cursor + 28, true);
      const extraLen = view.getUint16(cursor + 30, true);
      const commentLen = view.getUint16(cursor + 32, true);

      const nameStart = cursor + 46;
      const nameEnd = nameStart + fileNameLen;
      if (nameEnd > zipBytes.byteLength) {
        throw new Error('Truncated ZIP Central Directory entry filename.');
      }

      const rawEntryName = utf8Decoder.decode(zipBytes.subarray(nameStart, nameEnd));
      const check = validateArchiveEntryPath(rawEntryName);
      if (!check.valid) {
        throw new ZipSlipSecurityError(rawEntryName, check.reason);
      }

      verifiedPaths.push(check.normalizedPath);
      cursor = nameEnd + extraLen + commentLen;
    }

    return verifiedPaths;
  }

  return [];
}

export interface ExtractZipResult {
  extractedFilesCount: number;
  extractedBytesTotal: number;
}

/**
 * Layer 1 + Layer 2 Streaming `fflate` Extractor:
 * 1. Pre-scans Central Directory so malicious ZIPs are rejected with zero partial disk writes.
 * 2. Streams decompression via `fflate.Unzip` (`UnzipPassThrough` + `UnzipInflate`), re-validating
 *    every Local File Header path against `validateArchiveEntryPath` (defeating polyglot header mismatches!)
 *    and writing chunks sequentially into `TargetDirectorySink`.
 */
export async function extractValidatedZipToSink(
  zipBytes: Uint8Array,
  sink: TargetDirectorySink,
  onProgress?: (info: { extractedFiles: number; currentEntry: string }) => void,
): Promise<ExtractZipResult> {
  // Layer 1: Pre-flight Central Directory full scan
  preScanZipCentralDirectoryForZipSlip(zipBytes);

  // Layer 2: Streaming fflate Unzip with Local File Header validation
  interface PendingEntryStream {
    rawName: string;
    segments: string[];
    isDirectory: boolean;
    chunks: Uint8Array[];
    finished: boolean;
    error: Error | null;
  }

  const collectedEntries: PendingEntryStream[] = [];
  let fatalSecurityOrStreamError: Error | null = null;

  const unzipper = new Unzip((file) => {
    if (fatalSecurityOrStreamError) {
      return;
    }

    const validation = validateArchiveEntryPath(file.name);
    if (!validation.valid) {
      fatalSecurityOrStreamError = new ZipSlipSecurityError(
        file.name,
        validation.reason,
      );
      return;
    }

    // Skip benign root "./" directory entry
    if (validation.segments.length === 0) {
      return;
    }

    const entryRecord: PendingEntryStream = {
      rawName: file.name,
      segments: validation.segments,
      isDirectory: validation.isDirectory,
      chunks: [],
      finished: false,
      error: null,
    };
    collectedEntries.push(entryRecord);

    if (validation.isDirectory) {
      entryRecord.finished = true;
      return;
    }

    file.ondata = (err, data, final) => {
      if (fatalSecurityOrStreamError) {
        return;
      }
      if (err) {
        entryRecord.error = err;
        fatalSecurityOrStreamError = err;
        return;
      }
      if (data && data.byteLength > 0) {
        // Copy slice so underlying fflate window buffer isn't mutated
        entryRecord.chunks.push(new Uint8Array(data));
      }
      if (final) {
        entryRecord.finished = true;
      }
    };

    file.start();
  });

  unzipper.register(UnzipPassThrough);
  unzipper.register(UnzipInflate);

  // Feed zipBytes in 256 KB slices to `fflate.Unzip`
  const FEED_SLICE_BYTES = 256 * 1024;
  for (let offset = 0; offset < zipBytes.byteLength; offset += FEED_SLICE_BYTES) {
    if (fatalSecurityOrStreamError) {
      throw fatalSecurityOrStreamError;
    }
    const end = Math.min(offset + FEED_SLICE_BYTES, zipBytes.byteLength);
    const isFinalSlice = end >= zipBytes.byteLength;
    unzipper.push(zipBytes.subarray(offset, end), isFinalSlice);
  }

  if (fatalSecurityOrStreamError) {
    throw fatalSecurityOrStreamError;
  }

  // Final check before writing any entry to disk: ensure ZERO entry encountered errors
  for (const entry of collectedEntries) {
    if (entry.error) {
      throw entry.error;
    }
    if (!entry.finished) {
      throw new Error(`Incomplete decompression stream for entry "${entry.rawName}".`);
    }
  }

  // Commit all validated entries sequentially to `TargetDirectorySink` (`D:\Shop`)
  let extractedFilesCount = 0;
  let extractedBytesTotal = 0;

  for (const entry of collectedEntries) {
    if (entry.isDirectory) {
      await sink.ensureDirectory(entry.segments);
      continue;
    }

    const writer = await sink.openFileWriter(entry.segments);
    try {
      for (const chunk of entry.chunks) {
        await writer.write(chunk);
        extractedBytesTotal += chunk.byteLength;
      }
      await writer.close();
      // Free memory of written entry chunks immediately
      entry.chunks.length = 0;
      extractedFilesCount++;
      onProgress?.({
        extractedFiles: extractedFilesCount,
        currentEntry: entry.segments.join('/'),
      });
    } catch (writeErr) {
      await writer.abort().catch(() => undefined);
      throw writeErr;
    }
  }

  return {
    extractedFilesCount,
    extractedBytesTotal,
  };
}

/**
 * Creates a `TargetDirectorySink` backed by a W3C `FileSystemDirectoryHandle` (`D:\Shop`).
 * Works both on Chrome Main Thread and inside Chrome Web Workers (`unzip.worker.ts`)!
 */
export function createFileSystemHandleSink(
  rootHandle: FileSystemDirectoryHandle,
): TargetDirectorySink {
  const resolveParentDir = async (
    dirSegments: string[],
  ): Promise<FileSystemDirectoryHandle> => {
    let current = rootHandle;
    for (const seg of dirSegments) {
      current = await current.getDirectoryHandle(seg, { create: true });
    }
    return current;
  };

  return {
    label: rootHandle.name,
    async ensureDirectory(segments: string[]): Promise<void> {
      await resolveParentDir(segments);
    },
    async openFileWriter(segments: string[]): Promise<WritableFileSinkHandle> {
      if (segments.length === 0) {
        throw new Error('Cannot write file with empty path segments');
      }
      const dirSegments = segments.slice(0, -1);
      const fileName = segments[segments.length - 1]!;
      const parentDir = await resolveParentDir(dirSegments);
      const fileHandle = await parentDir.getFileHandle(fileName, { create: true });
      const writable = await fileHandle.createWritable();

      return {
        async write(chunk: Uint8Array): Promise<void> {
          await writable.write(chunk as unknown as BufferSource);
        },
        async close(): Promise<void> {
          await writable.close();
        },
        async abort(): Promise<void> {
          await writable.abort();
        },
      };
    },
  };
}
