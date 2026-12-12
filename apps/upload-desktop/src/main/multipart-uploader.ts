import {
  MULTIPART_CHUNK_SIZE_BYTES,
  RETRY_BASE_DELAY_MS,
  RETRY_MAX_ATTEMPTS,
  UPLOAD_MAX_CONCURRENCY,
  calculateTotalParts,
} from '@autofile/shared';
import { existsSync } from 'node:fs';
import { open } from 'node:fs/promises';
import {
  ControlPlaneApiClient,
  DedupConflictError,
  computeBackoffDelayMs,
  sleepWithAbort,
} from './api-client.js';
import type { UploadQueueDatabase } from './local-db.js';

export interface MultipartUploadEngineOptions {
  db: UploadQueueDatabase;
  api: ControlPlaneApiClient;
  fetchImpl?: typeof fetch;
  chunkSizeBytes?: number;
  maxConcurrency?: number;
  retryBaseDelayMs?: number;
  maxRetryAttempts?: number;
  onProgress?: (info: {
    localJobId: string;
    speedBytesPerSec: number;
  }) => void;
}

const PRESIGN_BATCH_SIZE = 24;

/**
 * Direct-to-R2 Multipart Upload Engine with SQLite Crash Resume & Exponential Backoff.
 * - Splits payload into 8 MB slices read directly from disk on demand (constant memory).
 * - Uploads up to 3 parts concurrently straight to Cloudflare R2 Presigned PUT URLs.
 * - Saves `{ part_number, etag, size_bytes }` into `better-sqlite3` immediately after each PUT.
 * - On restart after crash/network loss, resumes strictly from unuploaded part numbers.
 */
export class MultipartUploadEngine {
  private readonly db: UploadQueueDatabase;
  private readonly api: ControlPlaneApiClient;
  private readonly fetchFn: typeof fetch;
  private readonly chunkSizeBytes: number;
  private readonly maxConcurrency: number;
  private readonly retryBaseDelayMs: number;
  private readonly maxRetryAttempts: number;
  private readonly onProgress?: MultipartUploadEngineOptions['onProgress'];

  constructor(options: MultipartUploadEngineOptions) {
    this.db = options.db;
    this.api = options.api;
    this.fetchFn = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.chunkSizeBytes = options.chunkSizeBytes ?? MULTIPART_CHUNK_SIZE_BYTES;
    this.maxConcurrency = options.maxConcurrency ?? UPLOAD_MAX_CONCURRENCY;
    this.retryBaseDelayMs = options.retryBaseDelayMs ?? RETRY_BASE_DELAY_MS;
    this.maxRetryAttempts = options.maxRetryAttempts ?? RETRY_MAX_ATTEMPTS;
    this.onProgress = options.onProgress;
  }

  async executeUpload(localJobId: string, signal?: AbortSignal): Promise<'COMPLETED_UPLOAD' | 'DEDUP_PAUSED'> {
    const job = this.db.getJobById(localJobId);
    if (!job) {
      throw new Error(`Upload job ${localJobId} not found in local database.`);
    }

    if (!job.payloadPath || !existsSync(job.payloadPath)) {
      throw new Error(
        `Packaged payload file "${job.payloadPath ?? ''}" is missing on disk.`,
      );
    }

    if (!job.sha256Hash || job.fileSizeBytes <= 0) {
      throw new Error(`Job ${localJobId} is missing sha256Hash or valid fileSizeBytes.`);
    }

    let remoteTransferId = job.remoteTransferId;
    let r2UploadId = job.r2UploadId;
    let totalParts =
      job.totalParts > 0
        ? job.totalParts
        : calculateTotalParts(job.fileSizeBytes, this.chunkSizeBytes);

    // 1. Initiate R2 Multipart Session on Control Plane ONLY if not resuming an existing session
    if (!remoteTransferId || !r2UploadId) {
      try {
        const initRes = await this.api.initTransfer(
          {
            originalName: job.originalName,
            isFolderZipped: job.isFolderZipped,
            fileSizeBytes: job.fileSizeBytes,
            sha256Hash: job.sha256Hash,
            forceDuplicate: job.forceDuplicate,
          },
          signal,
        );

        remoteTransferId = initRes.transferId;
        r2UploadId = initRes.r2UploadId;
        totalParts = initRes.totalParts;

        this.db.updateJobRemoteSession(localJobId, {
          remoteTransferId,
          r2UploadId,
          storedObjectKey: initRes.storedObjectKey,
          totalParts,
        });
        this.onProgress?.({ localJobId, speedBytesPerSec: 0 });
      } catch (err) {
        if (err instanceof DedupConflictError) {
          this.db.markJobDedupConflict(localJobId, err.conflict);
          this.onProgress?.({ localJobId, speedBytesPerSec: 0 });
          return 'DEDUP_PAUSED';
        }
        throw err;
      }
    } else {
      this.db.updateJobStatus(localJobId, 'UPLOADING');
      this.onProgress?.({ localJobId, speedBytesPerSec: 0 });
    }

    // 2. Determine remaining parts by consulting local SQLite ledger (Crash Resume!)
    const alreadyUploaded = this.db.getUploadedParts(localJobId);
    const completedSet = new Set(alreadyUploaded.map((p) => p.partNumber));

    const pendingPartNumbers: number[] = [];
    for (let partNum = 1; partNum <= totalParts; partNum++) {
      if (!completedSet.has(partNum)) {
        pendingPartNumbers.push(partNum);
      }
    }

    // 3. Open file descriptor once and upload missing 8 MB chunks with max 3 parallel workers
    if (pendingPartNumbers.length > 0) {
      const presignedUrlCache = new Map<number, string>();
      const startTimeMs = Date.now();
      let sessionBytesTransferred = 0;

      const fileHandle = await open(job.payloadPath, 'r');
      try {
        let queueCursor = 0;

        const ensurePresignedUrl = async (partNumber: number, forceRefresh = false): Promise<string> => {
          if (!forceRefresh && presignedUrlCache.has(partNumber)) {
            return presignedUrlCache.get(partNumber)!;
          }

          // Batch-presign upcoming uncached parts to minimize Control Plane HTTP calls
          const batchToSign: number[] = [partNumber];
          for (
            let idx = queueCursor;
            idx < pendingPartNumbers.length && batchToSign.length < PRESIGN_BATCH_SIZE;
            idx++
          ) {
            const candidate = pendingPartNumbers[idx]!;
            if (candidate !== partNumber && !presignedUrlCache.has(candidate)) {
              batchToSign.push(candidate);
            }
          }

          const signed = await this.api.presignParts(remoteTransferId!, batchToSign, signal);
          for (const item of signed.parts) {
            presignedUrlCache.set(item.partNumber, item.uploadUrl);
          }

          const url = presignedUrlCache.get(partNumber);
          if (!url) {
            throw new Error(`Backend did not return presigned URL for part #${partNumber}`);
          }
          return url;
        };

        const uploadSinglePart = async (partNumber: number): Promise<void> => {
          const byteOffset = (partNumber - 1) * this.chunkSizeBytes;
          const partSize = Math.min(
            this.chunkSizeBytes,
            job.fileSizeBytes - byteOffset,
          );
          const buffer = Buffer.allocUnsafe(partSize);
          let bytesReadTotal = 0;
          while (bytesReadTotal < partSize) {
            const { bytesRead } = await fileHandle.read(
              buffer,
              bytesReadTotal,
              partSize - bytesReadTotal,
              byteOffset + bytesReadTotal,
            );
            if (bytesRead === 0) break;
            bytesReadTotal += bytesRead;
          }

          if (bytesReadTotal !== partSize) {
            throw new Error(
              `Short disk read on part #${partNumber}: expected ${partSize} bytes, read ${bytesReadTotal}.`,
            );
          }

          const bodyView = new Uint8Array(
            buffer.buffer,
            buffer.byteOffset,
            bytesReadTotal,
          );

          let forceRefreshUrl = false;
          for (let attempt = 1; attempt <= this.maxRetryAttempts; attempt++) {
            if (signal?.aborted) {
              throw new Error('Upload aborted');
            }

            try {
              const putUrl = await ensurePresignedUrl(partNumber, forceRefreshUrl);
              forceRefreshUrl = false;

              const putRes = await this.fetchFn(putUrl, {
                method: 'PUT',
                headers: {
                  'Content-Length': String(bytesReadTotal),
                  'Content-Type': 'application/octet-stream',
                },
                body: bodyView,
                signal,
              });

              if (putRes.status === 403 && attempt < this.maxRetryAttempts) {
                // Presigned URL may have expired during long network outage -> refresh URL
                forceRefreshUrl = true;
                await sleepWithAbort(
                  computeBackoffDelayMs(attempt, this.retryBaseDelayMs),
                  signal,
                );
                continue;
              }

              if (!putRes.ok) {
                const errText = await putRes.text().catch(() => '');
                throw new Error(
                  `R2 PUT part #${partNumber} failed (HTTP ${putRes.status}): ${errText.slice(0, 160)}`,
                );
              }

              const rawEtag =
                putRes.headers.get('etag') ?? putRes.headers.get('ETag') ?? '';
              const cleanEtag = rawEtag.replace(/^"+|"+$/g, '').trim();
              if (!cleanEtag) {
                throw new Error(
                  `Cloudflare R2 response for part #${partNumber} did not expose an ETag header.`,
                );
              }

              const completedPart = {
                partNumber,
                etag: cleanEtag,
                sizeBytes: bytesReadTotal,
              };

              // Commit immediately to local SQLite before moving to next chunk
              this.db.recordUploadedPart(localJobId, completedPart);

              // Best-effort server checkpoint for live Admin Dashboard chunk progress
              void this.api
                .checkpointPart(remoteTransferId!, completedPart, signal)
                .catch(() => undefined);

              sessionBytesTransferred += bytesReadTotal;
              const elapsedSec = Math.max(0.1, (Date.now() - startTimeMs) / 1000);
              const speedBytesPerSec = Math.round(sessionBytesTransferred / elapsedSec);
              this.onProgress?.({ localJobId, speedBytesPerSec });
              return;
            } catch (err) {
              if (signal?.aborted || attempt >= this.maxRetryAttempts) {
                throw err;
              }
              this.db.updateJobStatus(localJobId, 'UPLOADING', {
                errorMessage: `Retrying part #${partNumber} (attempt ${attempt + 1}/${this.maxRetryAttempts})...`,
                incrementRetry: true,
              });
              this.onProgress?.({ localJobId, speedBytesPerSec: 0 });
              await sleepWithAbort(
                computeBackoffDelayMs(attempt, this.retryBaseDelayMs),
                signal,
              );
            }
          }
        };

        const workerCount = Math.min(this.maxConcurrency, pendingPartNumbers.length);
        const workers = Array.from({ length: workerCount }, async () => {
          while (true) {
            if (signal?.aborted) {
              throw new Error('Upload aborted');
            }
            const nextIdx = queueCursor++;
            if (nextIdx >= pendingPartNumbers.length) {
              return;
            }
            const partNumber = pendingPartNumbers[nextIdx]!;
            await uploadSinglePart(partNumber);
          }
        });

        await Promise.all(workers);
      } finally {
        await fileHandle.close();
      }
    }

    // 4. Complete Multipart Upload on Control Plane
    const finalParts = this.db.getUploadedParts(localJobId);
    if (finalParts.length !== totalParts) {
      throw new Error(
        `Cannot complete upload: expected ${totalParts} parts in SQLite, found ${finalParts.length}.`,
      );
    }

    await this.api.completeTransfer(remoteTransferId, finalParts, signal);
    this.db.updateJobStatus(localJobId, 'READY_FOR_DOWNLOAD', { errorMessage: null });
    this.onProgress?.({ localJobId, speedBytesPerSec: 0 });

    return 'COMPLETED_UPLOAD';
  }
}
