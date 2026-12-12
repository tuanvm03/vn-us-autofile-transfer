import { validateSafeSingleItemName, type TransferErrorCode } from '@autofile/shared';
import {
  ZipSlipSecurityError,
  extractValidatedZipToSink,
  type TargetDirectorySink,
} from '../core/zip-security-extractor.js';
import type {
  WorkerExtractMessageOut,
  WorkerExtractRequest,
} from '../workers/unzip.worker.js';

export interface ExtractionTaskInput {
  transferId: string;
  originalName: string;
  isFolderZipped: boolean;
  payloadBytes: Uint8Array;
  onProgress?: (info: { extractedFiles: number; currentEntry: string }) => void;
}

export interface ExtractionTaskOutput {
  extractedFilesCount: number;
  extractedBytesTotal: number;
}

export class ReceiverExtractionError extends Error {
  public readonly errorCode: TransferErrorCode;

  constructor(errorCode: TransferErrorCode, message: string) {
    super(message);
    this.name = 'ReceiverExtractionError';
    this.errorCode = errorCode;
  }
}

/**
 * UI-independent extraction executor interface.
 * - Browser Chrome implementation runs inside a dedicated Web Worker (`unzip.worker.ts`) using `fflate`.
 * - Portable EXE / Test implementation runs against any `TargetDirectorySink`.
 */
export interface PayloadExtractorAdapter {
  extractAndWrite(input: ExtractionTaskInput): Promise<ExtractionTaskOutput>;
  dispose?(): void;
}

/**
 * Dedicated Web Worker `fflate` Extractor for Chrome on the US Remote PC.
 * Transfers the downloaded `ArrayBuffer` zero-copy into `unzip.worker.ts` alongside `FileSystemDirectoryHandle`.
 */
export class WebWorkerFflateExtractor implements PayloadExtractorAdapter {
  private worker: Worker | null = null;
  private readonly getDirectoryHandle: () => FileSystemDirectoryHandle | null;

  constructor(getDirectoryHandle: () => FileSystemDirectoryHandle | null) {
    this.getDirectoryHandle = getDirectoryHandle;
  }

  async extractAndWrite(input: ExtractionTaskInput): Promise<ExtractionTaskOutput> {
    const dirHandle = this.getDirectoryHandle();
    if (!dirHandle) {
      throw new ReceiverExtractionError(
        'FS_PERMISSION_DENIED',
        'Target directory handle (D:\\Shop) is not available or write permission was lost.',
      );
    }

    if (!this.worker) {
      this.worker = new Worker(
        new URL('../workers/unzip.worker.ts', import.meta.url),
        { type: 'module' },
      );
    }

    const worker = this.worker;
    const requestId = `ext_${input.transferId}_${Date.now()}`;

    // Ensure standalone detached ArrayBuffer for zero-copy transferable postMessage
    const transferableBuffer =
      input.payloadBytes.byteOffset === 0 &&
      input.payloadBytes.byteLength === input.payloadBytes.buffer.byteLength
        ? (input.payloadBytes.buffer as ArrayBuffer)
        : input.payloadBytes.slice().buffer;

    return new Promise<ExtractionTaskOutput>((resolve, reject) => {
      const onMessage = (event: MessageEvent<WorkerExtractMessageOut>) => {
        const msg = event.data;
        if (!msg || msg.requestId !== requestId) {
          return;
        }

        if (msg.type === 'PROGRESS') {
          input.onProgress?.({
            extractedFiles: msg.extractedFiles,
            currentEntry: msg.currentEntry,
          });
          return;
        }

        cleanup();

        if (msg.type === 'SUCCESS') {
          resolve({
            extractedFilesCount: msg.extractedFilesCount,
            extractedBytesTotal: msg.extractedBytesTotal,
          });
          return;
        }

        reject(new ReceiverExtractionError(msg.errorCode, msg.errorMessage));
      };

      const onError = (err: ErrorEvent) => {
        cleanup();
        reject(
          new ReceiverExtractionError(
            'EXTRACTION_FAILED',
            err.message || 'Web Worker crashed during archive extraction.',
          ),
        );
      };

      const cleanup = () => {
        worker.removeEventListener('message', onMessage);
        worker.removeEventListener('error', onError);
      };

      worker.addEventListener('message', onMessage);
      worker.addEventListener('error', onError);

      const req: WorkerExtractRequest = {
        requestId,
        isFolderZipped: input.isFolderZipped,
        originalName: input.originalName,
        payloadBuffer: transferableBuffer,
        directoryHandle: dirHandle,
      };

      worker.postMessage(req, [transferableBuffer]);
    });
  }

  dispose(): void {
    if (this.worker) {
      this.worker.terminate();
      this.worker = null;
    }
  }
}

/**
 * Direct `TargetDirectorySink` extractor used by automated integration tests and future `ReceiverPortable.exe`.
 * Executes the exact same two-layer ZIP-Slip guard + streaming `fflate` decompression engine.
 */
export function createSinkExtractorAdapter(
  getSink: () => TargetDirectorySink | null,
): PayloadExtractorAdapter {
  return {
    async extractAndWrite(input: ExtractionTaskInput): Promise<ExtractionTaskOutput> {
      const sink = getSink();
      if (!sink) {
        throw new ReceiverExtractionError(
          'FS_PERMISSION_DENIED',
          'Destination directory sink is not configured or accessible.',
        );
      }

      try {
        if (input.isFolderZipped) {
          return await extractValidatedZipToSink(
            input.payloadBytes,
            sink,
            input.onProgress,
          );
        }

        if (!validateSafeSingleItemName(input.originalName)) {
          throw new ZipSlipSecurityError(
            input.originalName,
            'Unsafe standalone filename rejected.',
          );
        }

        const writer = await sink.openFileWriter([input.originalName]);
        try {
          await writer.write(input.payloadBytes);
          await writer.close();
        } catch (err) {
          await writer.abort().catch(() => undefined);
          throw err;
        }

        return {
          extractedFilesCount: 1,
          extractedBytesTotal: input.payloadBytes.byteLength,
        };
      } catch (err) {
        if (err instanceof ZipSlipSecurityError) {
          throw new ReceiverExtractionError('ZIP_SLIP_BLOCKED', err.message);
        }
        if (err instanceof ReceiverExtractionError) {
          throw err;
        }
        throw new ReceiverExtractionError(
          'EXTRACTION_FAILED',
          err instanceof Error ? err.message : String(err),
        );
      }
    },
  };
}
