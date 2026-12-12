/// <reference lib="webworker" />

import { validateSafeSingleItemName } from '@autofile/shared';
import {
  ZipSlipSecurityError,
  createFileSystemHandleSink,
  extractValidatedZipToSink,
} from '../core/zip-security-extractor.js';

export interface WorkerExtractRequest {
  requestId: string;
  isFolderZipped: boolean;
  originalName: string;
  payloadBuffer: ArrayBuffer;
  directoryHandle: FileSystemDirectoryHandle;
}

export type WorkerExtractMessageOut =
  | {
      type: 'PROGRESS';
      requestId: string;
      extractedFiles: number;
      currentEntry: string;
    }
  | {
      type: 'SUCCESS';
      requestId: string;
      extractedFilesCount: number;
      extractedBytesTotal: number;
    }
  | {
      type: 'ERROR';
      requestId: string;
      errorCode: 'ZIP_SLIP_BLOCKED' | 'FS_WRITE_ERROR' | 'EXTRACTION_FAILED';
      errorMessage: string;
    };

declare const self: DedicatedWorkerGlobalScope;

self.onmessage = async (event: MessageEvent<WorkerExtractRequest>) => {
  const { requestId, isFolderZipped, originalName, payloadBuffer, directoryHandle } =
    event.data;

  const sink = createFileSystemHandleSink(directoryHandle);
  const bytes = new Uint8Array(payloadBuffer);

  try {
    if (isFolderZipped) {
      const result = await extractValidatedZipToSink(bytes, sink, (progress) => {
        const msg: WorkerExtractMessageOut = {
          type: 'PROGRESS',
          requestId,
          extractedFiles: progress.extractedFiles,
          currentEntry: progress.currentEntry,
        };
        self.postMessage(msg);
      });

      const okMsg: WorkerExtractMessageOut = {
        type: 'SUCCESS',
        requestId,
        extractedFilesCount: result.extractedFilesCount,
        extractedBytesTotal: result.extractedBytesTotal,
      };
      self.postMessage(okMsg);
      return;
    }

    // Raw standalone file (uncompressed) -> validate safe single filename before writing
    if (!validateSafeSingleItemName(originalName)) {
      throw new ZipSlipSecurityError(
        originalName,
        'Standalone filename contains unsafe path separator or Windows reserved name.',
      );
    }

    const writer = await sink.openFileWriter([originalName]);
    try {
      await writer.write(bytes);
      await writer.close();
    } catch (writeErr) {
      await writer.abort().catch(() => undefined);
      throw writeErr;
    }

    const okMsg: WorkerExtractMessageOut = {
      type: 'SUCCESS',
      requestId,
      extractedFilesCount: 1,
      extractedBytesTotal: bytes.byteLength,
    };
    self.postMessage(okMsg);
  } catch (err) {
    let errorCode: 'ZIP_SLIP_BLOCKED' | 'FS_WRITE_ERROR' | 'EXTRACTION_FAILED' =
      'EXTRACTION_FAILED';

    if (err instanceof ZipSlipSecurityError) {
      errorCode = 'ZIP_SLIP_BLOCKED';
    } else if (
      err instanceof DOMException &&
      (err.name === 'NotAllowedError' ||
        err.name === 'NoModificationAllowedError' ||
        err.name === 'QuotaExceededError')
    ) {
      errorCode = 'FS_WRITE_ERROR';
    }

    const errMsg: WorkerExtractMessageOut = {
      type: 'ERROR',
      requestId,
      errorCode,
      errorMessage: err instanceof Error ? err.message : String(err),
    };
    self.postMessage(errMsg);
  }
};
