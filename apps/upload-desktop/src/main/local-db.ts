import type {
  CompletedPartDto,
  DuplicateTransferConflictDto,
} from '@autofile/shared';
import Database from 'better-sqlite3';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { LocalJobStatus, LocalUploadJobDto } from '../shared-ipc.js';

interface DbUploadJobRow {
  local_job_id: string;
  source_path: string;
  original_name: string;
  is_directory: number;
  is_folder_zipped: number;
  payload_path: string | null;
  temp_zip_path: string | null;
  file_size_bytes: number;
  sha256_hash: string | null;
  remote_transfer_id: string | null;
  r2_upload_id: string | null;
  stored_object_key: string | null;
  total_parts: number;
  uploaded_parts_count: number;
  uploaded_bytes: number;
  local_status: LocalJobStatus;
  dedup_conflict_json: string | null;
  force_duplicate: number;
  retry_count: number;
  error_message: string | null;
  source_signature: string;
  temp_cleaned: number;
  created_at: string;
  updated_at: string;
}

export class UploadQueueDatabase {
  private readonly db: Database.Database;

  constructor(dbFilePath: string) {
    if (dbFilePath !== ':memory:') {
      mkdirSync(dirname(dbFilePath), { recursive: true });
    }
    this.db = new Database(dbFilePath);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('synchronous = NORMAL');
    this.db.pragma('foreign_keys = ON');
    this.migrate();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS app_settings (
        key TEXT PRIMARY KEY NOT NULL,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS upload_jobs (
        local_job_id TEXT PRIMARY KEY NOT NULL,
        source_path TEXT NOT NULL,
        original_name TEXT NOT NULL,
        is_directory INTEGER NOT NULL CHECK (is_directory IN (0, 1)),
        is_folder_zipped INTEGER NOT NULL DEFAULT 0 CHECK (is_folder_zipped IN (0, 1)),
        payload_path TEXT,
        temp_zip_path TEXT,
        file_size_bytes INTEGER NOT NULL DEFAULT 0,
        sha256_hash TEXT,
        remote_transfer_id TEXT,
        r2_upload_id TEXT,
        stored_object_key TEXT,
        total_parts INTEGER NOT NULL DEFAULT 0,
        uploaded_parts_count INTEGER NOT NULL DEFAULT 0,
        uploaded_bytes INTEGER NOT NULL DEFAULT 0,
        local_status TEXT NOT NULL,
        dedup_conflict_json TEXT,
        force_duplicate INTEGER NOT NULL DEFAULT 0 CHECK (force_duplicate IN (0, 1)),
        retry_count INTEGER NOT NULL DEFAULT 0,
        error_message TEXT,
        source_signature TEXT NOT NULL,
        temp_cleaned INTEGER NOT NULL DEFAULT 0 CHECK (temp_cleaned IN (0, 1)),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS upload_job_parts (
        local_job_id TEXT NOT NULL,
        part_number INTEGER NOT NULL CHECK (part_number >= 1),
        etag TEXT NOT NULL,
        size_bytes INTEGER NOT NULL CHECK (size_bytes > 0),
        uploaded_at TEXT NOT NULL,
        PRIMARY KEY (local_job_id, part_number),
        FOREIGN KEY (local_job_id) REFERENCES upload_jobs(local_job_id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_upload_jobs_status
        ON upload_jobs(local_status, updated_at DESC);

      CREATE INDEX IF NOT EXISTS idx_upload_jobs_remote_id
        ON upload_jobs(remote_transfer_id);

      CREATE INDEX IF NOT EXISTS idx_upload_jobs_source_sig
        ON upload_jobs(source_path, source_signature);
    `);
  }

  getSetting(key: string, fallback = ''): string {
    const row = this.db
      .prepare(`SELECT value FROM app_settings WHERE key = ? LIMIT 1`)
      .get(key) as { value: string } | undefined;
    return row ? row.value : fallback;
  }

  setSetting(key: string, value: string): void {
    this.db
      .prepare(
        `INSERT INTO app_settings (key, value) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      )
      .run(key, value);
  }

  deleteSetting(key: string): void {
    this.db.prepare(`DELETE FROM app_settings WHERE key = ?`).run(key);
  }

  /**
   * Prevents Chokidar from re-queueing an unchanged folder/file already tracked or completed.
   */
  hasActiveOrCompletedSignature(sourcePath: string, sourceSignature: string): boolean {
    const row = this.db
      .prepare(
        `SELECT local_job_id FROM upload_jobs
         WHERE source_path = ?
           AND source_signature = ?
           AND local_status NOT IN ('FAILED', 'CANCELLED')
         LIMIT 1`,
      )
      .get(sourcePath, sourceSignature) as { local_job_id: string } | undefined;
    return Boolean(row);
  }

  createJob(input: {
    localJobId: string;
    sourcePath: string;
    originalName: string;
    isDirectory: boolean;
    sourceSignature: string;
    initialStatus?: LocalJobStatus;
  }): LocalUploadJobDto {
    const nowIso = new Date().toISOString();
    const status = input.initialStatus ?? 'PACKAGING';

    this.db
      .prepare(
        `INSERT INTO upload_jobs (
           local_job_id, source_path, original_name, is_directory,
           local_status, source_signature, created_at, updated_at
         )
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.localJobId,
        input.sourcePath,
        input.originalName,
        input.isDirectory ? 1 : 0,
        status,
        input.sourceSignature,
        nowIso,
        nowIso,
      );

    return this.getJobById(input.localJobId)!;
  }

  updateJobPackaged(
    localJobId: string,
    input: {
      payloadPath: string;
      tempZipPath: string | null;
      isFolderZipped: boolean;
      fileSizeBytes: number;
      sha256Hash: string;
      totalParts: number;
    },
  ): void {
    const nowIso = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE upload_jobs
         SET payload_path = ?,
             temp_zip_path = ?,
             is_folder_zipped = ?,
             file_size_bytes = ?,
             sha256_hash = ?,
             total_parts = ?,
             updated_at = ?
         WHERE local_job_id = ?`,
      )
      .run(
        input.payloadPath,
        input.tempZipPath,
        input.isFolderZipped ? 1 : 0,
        input.fileSizeBytes,
        input.sha256Hash,
        input.totalParts,
        nowIso,
        localJobId,
      );
  }

  markJobDedupConflict(
    localJobId: string,
    conflict: DuplicateTransferConflictDto,
  ): void {
    const nowIso = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE upload_jobs
         SET local_status = 'AWAITING_DEDUP_DECISION',
             dedup_conflict_json = ?,
             error_message = NULL,
             updated_at = ?
         WHERE local_job_id = ?`,
      )
      .run(JSON.stringify(conflict), nowIso, localJobId);
  }

  setForceDuplicate(localJobId: string, force: boolean): void {
    const nowIso = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE upload_jobs
         SET force_duplicate = ?, dedup_conflict_json = NULL, updated_at = ?
         WHERE local_job_id = ?`,
      )
      .run(force ? 1 : 0, nowIso, localJobId);
  }

  updateJobRemoteSession(
    localJobId: string,
    input: {
      remoteTransferId: string;
      r2UploadId: string;
      storedObjectKey: string;
      totalParts: number;
    },
  ): void {
    const nowIso = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE upload_jobs
         SET remote_transfer_id = ?,
             r2_upload_id = ?,
             stored_object_key = ?,
             total_parts = ?,
             local_status = 'UPLOADING',
             error_message = NULL,
             updated_at = ?
         WHERE local_job_id = ?`,
      )
      .run(
        input.remoteTransferId,
        input.r2UploadId,
        input.storedObjectKey,
        input.totalParts,
        nowIso,
        localJobId,
      );
  }

  /**
   * Atomically persists a completed 8 MB chunk ETag in SQLite so power loss or app crash
   * resumes from the exact remaining parts without re-uploading completed chunks.
   */
  recordUploadedPart(localJobId: string, part: CompletedPartDto): void {
    const nowIso = new Date().toISOString();
    const tx = this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT OR REPLACE INTO upload_job_parts (
             local_job_id, part_number, etag, size_bytes, uploaded_at
           )
           VALUES (?, ?, ?, ?, ?)`,
        )
        .run(localJobId, part.partNumber, part.etag, part.sizeBytes, nowIso);

      const summary = this.db
        .prepare(
          `SELECT COUNT(*) AS cnt, COALESCE(SUM(size_bytes), 0) AS total_bytes
           FROM upload_job_parts
           WHERE local_job_id = ?`,
        )
        .get(localJobId) as { cnt: number; total_bytes: number };

      this.db
        .prepare(
          `UPDATE upload_jobs
           SET uploaded_parts_count = ?,
               uploaded_bytes = ?,
               updated_at = ?
           WHERE local_job_id = ?`,
        )
        .run(summary.cnt, summary.total_bytes, nowIso, localJobId);
    });

    tx();
  }

  getUploadedParts(localJobId: string): CompletedPartDto[] {
    const rows = this.db
      .prepare(
        `SELECT part_number, etag, size_bytes
         FROM upload_job_parts
         WHERE local_job_id = ?
         ORDER BY part_number ASC`,
      )
      .all(localJobId) as Array<{
      part_number: number;
      etag: string;
      size_bytes: number;
    }>;

    return rows.map((r) => ({
      partNumber: r.part_number,
      etag: r.etag,
      sizeBytes: r.size_bytes,
    }));
  }

  clearUploadedParts(localJobId: string): void {
    const nowIso = new Date().toISOString();
    const tx = this.db.transaction(() => {
      this.db
        .prepare(`DELETE FROM upload_job_parts WHERE local_job_id = ?`)
        .run(localJobId);
      this.db
        .prepare(
          `UPDATE upload_jobs
           SET uploaded_parts_count = 0,
               uploaded_bytes = 0,
               remote_transfer_id = NULL,
               r2_upload_id = NULL,
               stored_object_key = NULL,
               updated_at = ?
           WHERE local_job_id = ?`,
        )
        .run(nowIso, localJobId);
    });
    tx();
  }

  updateJobStatus(
    localJobId: string,
    status: LocalJobStatus,
    extra?: { errorMessage?: string | null; incrementRetry?: boolean },
  ): void {
    const nowIso = new Date().toISOString();
    const errorMsg = extra?.errorMessage !== undefined ? extra.errorMessage : null;
    const retryInc = extra?.incrementRetry ? 1 : 0;

    this.db
      .prepare(
        `UPDATE upload_jobs
         SET local_status = ?,
             error_message = ?,
             retry_count = retry_count + ?,
             updated_at = ?
         WHERE local_job_id = ?`,
      )
      .run(status, errorMsg, retryInc, nowIso, localJobId);
  }

  markTempZipCleaned(localJobId: string): void {
    const nowIso = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE upload_jobs
         SET temp_cleaned = 1, updated_at = ?
         WHERE local_job_id = ?`,
      )
      .run(nowIso, localJobId);
  }

  getJobById(
    localJobId: string,
  ): (LocalUploadJobDto & { forceDuplicate: boolean }) | null {
    const row = this.db
      .prepare(`SELECT * FROM upload_jobs WHERE local_job_id = ? LIMIT 1`)
      .get(localJobId) as DbUploadJobRow | undefined;
    return row ? this.mapRow(row) : null;
  }

  getJobByRemoteTransferId(
    remoteTransferId: string,
  ): (LocalUploadJobDto & { forceDuplicate: boolean }) | null {
    const row = this.db
      .prepare(`SELECT * FROM upload_jobs WHERE remote_transfer_id = ? LIMIT 1`)
      .get(remoteTransferId) as DbUploadJobRow | undefined;
    return row ? this.mapRow(row) : null;
  }

  /**
   * Fetches jobs interrupted mid-flight when the PC lost internet/power or app closed abruptly.
   */
  getInterruptedJobsForResume(): Array<LocalUploadJobDto & { forceDuplicate: boolean }> {
    const rows = this.db
      .prepare(
        `SELECT * FROM upload_jobs
         WHERE local_status IN ('PACKAGING', 'UPLOADING')
         ORDER BY created_at ASC`,
      )
      .all() as DbUploadJobRow[];
    return rows.map((r) => this.mapRow(r));
  }

  /**
   * Lists jobs waiting on US Receiver confirmation (for status sync & auto-cleanup recovery).
   */
  getJobsAwaitingRemoteCompletion(): Array<LocalUploadJobDto & { forceDuplicate: boolean }> {
    const rows = this.db
      .prepare(
        `SELECT * FROM upload_jobs
         WHERE local_status IN ('READY_FOR_DOWNLOAD', 'DOWNLOADING', 'EXTRACTING')
           AND remote_transfer_id IS NOT NULL
         ORDER BY updated_at ASC`,
      )
      .all() as DbUploadJobRow[];
    return rows.map((r) => this.mapRow(r));
  }

  listJobs(limit = 100): LocalUploadJobDto[] {
    const rows = this.db
      .prepare(`SELECT * FROM upload_jobs ORDER BY created_at DESC LIMIT ?`)
      .all(limit) as DbUploadJobRow[];
    return rows.map((r) => this.mapRow(r));
  }

  clearFinishedJobs(): void {
    this.db
      .prepare(
        `DELETE FROM upload_jobs WHERE local_status IN ('COMPLETED', 'CANCELLED')`,
      )
      .run();
  }

  close(): void {
    this.db.close();
  }

  private mapRow(row: DbUploadJobRow): LocalUploadJobDto & { forceDuplicate: boolean } {
    let dedupConflict: DuplicateTransferConflictDto | null = null;
    if (row.dedup_conflict_json) {
      try {
        dedupConflict = JSON.parse(
          row.dedup_conflict_json,
        ) as DuplicateTransferConflictDto;
      } catch {
        dedupConflict = null;
      }
    }

    return {
      localJobId: row.local_job_id,
      sourcePath: row.source_path,
      originalName: row.original_name,
      isDirectory: row.is_directory === 1,
      isFolderZipped: row.is_folder_zipped === 1,
      payloadPath: row.payload_path,
      tempZipPath: row.temp_zip_path,
      fileSizeBytes: row.file_size_bytes,
      sha256Hash: row.sha256_hash,
      remoteTransferId: row.remote_transfer_id,
      r2UploadId: row.r2_upload_id,
      storedObjectKey: row.stored_object_key,
      totalParts: row.total_parts,
      uploadedPartsCount: row.uploaded_parts_count,
      uploadedBytes: row.uploaded_bytes,
      speedBytesPerSec: 0,
      localStatus: row.local_status,
      dedupConflict,
      forceDuplicate: row.force_duplicate === 1,
      retryCount: row.retry_count,
      errorMessage: row.error_message,
      tempCleaned: row.temp_cleaned === 1,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }
}
