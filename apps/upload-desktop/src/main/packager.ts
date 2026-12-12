import archiver from 'archiver';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, stat, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

export interface PackagedPayloadResult {
  payloadPath: string;
  tempZipPath: string | null;
  isFolderZipped: boolean;
  fileSizeBytes: number;
  sha256Hash: string;
}

const IGNORED_ARCHIVE_BASENAMES = new Set(['thumbs.db', 'desktop.ini', '.ds_store']);

/**
 * Streams a folder (or single file when configured) into a temporary `.zip` archive
 * while simultaneously computing the global SHA-256 digest in O(1) constant RAM.
 */
export async function packageItemForTransfer(params: {
  localJobId: string;
  sourcePath: string;
  originalName: string;
  isDirectory: boolean;
  packageSingleFilesAsZip: boolean;
  tempZipDir: string;
  signal?: AbortSignal;
}): Promise<PackagedPayloadResult> {
  const shouldZip = params.isDirectory || params.packageSingleFilesAsZip;

  if (!shouldZip) {
    const { fileSizeBytes, sha256Hash } = await computeFileSha256Stream(
      params.sourcePath,
      params.signal,
    );
    return {
      payloadPath: params.sourcePath,
      tempZipPath: null,
      isFolderZipped: false,
      fileSizeBytes,
      sha256Hash,
    };
  }

  await mkdir(params.tempZipDir, { recursive: true });
  const safeBase = params.originalName.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80);
  const tempZipPath = join(params.tempZipDir, `${params.localJobId}_${safeBase}.zip`);

  const hash = createHash('sha256');
  let totalZipBytes = 0;

  const hashingTap = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      hash.update(chunk);
      totalZipBytes += chunk.length;
      callback(null, chunk);
    },
  });

  const archive = archiver('zip', {
    zlib: { level: 6 },
  });

  const outStream = createWriteStream(tempZipPath);

  const onAbort = () => {
    archive.abort();
    outStream.destroy(new Error('Packaging aborted'));
  };

  if (params.signal) {
    if (params.signal.aborted) {
      throw new Error('Packaging aborted before start');
    }
    params.signal.addEventListener('abort', onAbort, { once: true });
  }

  try {
    const pipelinePromise = pipeline(archive, hashingTap, outStream);

    if (params.isDirectory) {
      // Preserve top-level folder name inside archive so US extraction writes `D:\Shop\<FolderName>\...`
      archive.directory(params.sourcePath, params.originalName, (entry) => {
        const lowerBase = entry.name.split('/').pop()?.toLowerCase() ?? '';
        if (IGNORED_ARCHIVE_BASENAMES.has(lowerBase)) {
          return false;
        }
        return entry;
      });
    } else {
      archive.file(params.sourcePath, { name: params.originalName });
    }

    await archive.finalize();
    await pipelinePromise;

    const finalStat = await stat(tempZipPath);
    const fileSizeBytes = finalStat.size > 0 ? finalStat.size : totalZipBytes;

    return {
      payloadPath: tempZipPath,
      tempZipPath,
      isFolderZipped: true,
      fileSizeBytes,
      sha256Hash: hash.digest('hex'),
    };
  } catch (err) {
    await safeDeleteFile(tempZipPath);
    throw err;
  } finally {
    params.signal?.removeEventListener('abort', onAbort);
  }
}

export async function computeFileSha256Stream(
  filePath: string,
  signal?: AbortSignal,
): Promise<{ fileSizeBytes: number; sha256Hash: string }> {
  const hash = createHash('sha256');
  let fileSizeBytes = 0;

  const readStream = createReadStream(filePath, {
    highWaterMark: 1024 * 1024,
    signal,
  });

  for await (const chunk of readStream) {
    const buf = chunk as Buffer;
    hash.update(buf);
    fileSizeBytes += buf.length;
  }

  return {
    fileSizeBytes,
    sha256Hash: hash.digest('hex'),
  };
}

export async function safeDeleteFile(filePath: string | null | undefined): Promise<boolean> {
  if (!filePath) {
    return false;
  }
  try {
    await unlink(filePath);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return true;
    }
    return false;
  }
}
