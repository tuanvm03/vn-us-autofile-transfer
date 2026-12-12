import {
  DEDUP_WINDOW_MS,
  MAX_MULTIPART_PARTS,
  MULTIPART_CHUNK_SIZE_BYTES,
  TRANSFER_ERROR_CODES,
  TRANSFER_STATUSES,
  buildR2ObjectKey,
  calculateTotalParts,
  isValidSha256Hex,
  validateSafeSingleItemName,
  type CompleteTransferRequestDto,
  type CompletedPartDto,
  type DownloadTransferUrlResponseDto,
  type DuplicateTransferConflictDto,
  type InitTransferRequestDto,
  type InitTransferResponseDto,
  type PaginatedResult,
  type PresignPartsRequestDto,
  type PresignPartsResponseDto,
  type TransferAckRequestDto,
  type TransferDto,
  type TransferErrorCode,
  type TransferStatus,
} from '@autofile/shared';
import { Hono } from 'hono';
import {
  requireApprovedDevice,
  requireAuth,
  requireRole,
} from '../middleware/auth.js';
import { broadcastHubEvent } from '../services/hub-client.js';
import { resolveR2Storage, type R2StorageProvider } from '../services/r2-storage.js';
import type { AppEnv } from '../types.js';
import { writeAuditLog } from '../utils/audit.js';
import { AppHttpError, jsonOk } from '../utils/http.js';

interface DbTransferJoinedRow {
  id: string;
  user_id: string;
  username?: string;
  user_full_name?: string;
  source_device_id: string;
  source_device_name?: string;
  target_device_id: string | null;
  target_device_name?: string | null;
  original_name: string;
  stored_object_key: string;
  is_folder_zipped: number;
  file_size_bytes: number;
  sha256_hash: string;
  r2_upload_id: string | null;
  total_parts: number;
  uploaded_parts_count?: number;
  status: TransferStatus;
  error_code: string | null;
  error_message: string | null;
  created_at: string;
  uploaded_at: string | null;
  completed_at: string | null;
}

function mapDbTransferToDto(row: DbTransferJoinedRow): TransferDto {
  return {
    id: row.id,
    userId: row.user_id,
    ...(row.username !== undefined ? { username: row.username } : {}),
    ...(row.user_full_name !== undefined ? { userFullName: row.user_full_name } : {}),
    sourceDeviceId: row.source_device_id,
    ...(row.source_device_name !== undefined ? { sourceDeviceName: row.source_device_name } : {}),
    targetDeviceId: row.target_device_id,
    ...(row.target_device_name !== undefined ? { targetDeviceName: row.target_device_name } : {}),
    originalName: row.original_name,
    storedObjectKey: row.stored_object_key,
    isFolderZipped: row.is_folder_zipped === 1,
    fileSizeBytes: row.file_size_bytes,
    sha256Hash: row.sha256_hash,
    r2UploadId: row.r2_upload_id,
    totalParts: row.total_parts,
    ...(row.uploaded_parts_count !== undefined
      ? { uploadedPartsCount: row.uploaded_parts_count }
      : {}),
    status: row.status,
    errorCode: row.error_code,
    errorMessage: row.error_message,
    createdAt: row.created_at,
    uploadedAt: row.uploaded_at,
    completedAt: row.completed_at,
  };
}

export function createTransferRoutes(r2Override?: R2StorageProvider): Hono<AppEnv> {
  const router = new Hono<AppEnv>();

  router.use('*', requireAuth);

  // ==========================================================================
  // 1. POST /api/transfers/init - Deduplication (409) + CreateMultipartUpload
  // ==========================================================================
  router.post('/init', requireApprovedDevice('UPLOADER_VN'), async (c) => {
    const authUser = c.get('authUser');
    const sourceDevice = c.get('approvedDevice');

    let body: Partial<InitTransferRequestDto>;
    try {
      body = (await c.req.json()) as Partial<InitTransferRequestDto>;
    } catch {
      throw new AppHttpError(400, 'INVALID_JSON', 'Request body must be valid JSON.');
    }

    const originalName =
      typeof body.originalName === 'string' ? body.originalName.trim() : '';
    const isFolderZipped = Boolean(body.isFolderZipped);
    const fileSizeBytes =
      typeof body.fileSizeBytes === 'number' ? Math.trunc(body.fileSizeBytes) : -1;
    const sha256Hash =
      typeof body.sha256Hash === 'string' ? body.sha256Hash.trim().toLowerCase() : '';
    const forceDuplicate = Boolean(body.forceDuplicate);

    if (!validateSafeSingleItemName(originalName)) {
      throw new AppHttpError(
        400,
        'UNSAFE_ORIGINAL_NAME',
        'originalName must be a valid Windows filename or folder name without path separators or reserved device names.',
      );
    }

    if (!Number.isSafeInteger(fileSizeBytes) || fileSizeBytes <= 0) {
      throw new AppHttpError(
        400,
        'INVALID_FILE_SIZE',
        'fileSizeBytes must be a positive integer greater than 0.',
      );
    }

    if (!isValidSha256Hex(sha256Hash)) {
      throw new AppHttpError(
        400,
        'INVALID_SHA256_HASH',
        'sha256Hash must be a valid 64-character hexadecimal SHA-256 digest.',
      );
    }

    const totalParts = calculateTotalParts(fileSizeBytes, MULTIPART_CHUNK_SIZE_BYTES);
    if (totalParts > MAX_MULTIPART_PARTS) {
      throw new AppHttpError(
        400,
        'FILE_TOO_LARGE',
        `File exceeds maximum multipart limit (${MAX_MULTIPART_PARTS} parts x 8 MB = 80 GB).`,
      );
    }

    // Check 24-hour SHA-256 Deduplication
    const cutoffIso = new Date(Date.now() - DEDUP_WINDOW_MS).toISOString();
    const existingDup = await c.env.DB.prepare(
      `SELECT t.id, t.original_name, t.sha256_hash, t.file_size_bytes, t.status,
              t.created_at, t.completed_at,
              u.username AS uploaded_by_username,
              u.full_name AS uploaded_by_full_name,
              d.device_name AS source_device_name
       FROM transfers t
       JOIN users u ON u.id = t.user_id
       JOIN devices d ON d.id = t.source_device_id
       WHERE t.sha256_hash = ?1
         AND t.status IN ('READY_FOR_DOWNLOAD', 'DOWNLOADING', 'EXTRACTING', 'COMPLETED')
         AND t.created_at >= ?2
       ORDER BY t.created_at DESC
       LIMIT 1`,
    )
      .bind(sha256Hash, cutoffIso)
      .first<{
        id: string;
        original_name: string;
        sha256_hash: string;
        file_size_bytes: number;
        status: TransferStatus;
        created_at: string;
        completed_at: string | null;
        uploaded_by_username: string;
        uploaded_by_full_name: string;
        source_device_name: string;
      }>();

    if (existingDup && !forceDuplicate) {
      const conflictDetails: DuplicateTransferConflictDto = {
        existingTransferId: existingDup.id,
        originalName: existingDup.original_name,
        sha256Hash: existingDup.sha256_hash,
        fileSizeBytes: existingDup.file_size_bytes,
        status: existingDup.status,
        uploadedByUsername: existingDup.uploaded_by_username,
        uploadedByFullName: existingDup.uploaded_by_full_name,
        sourceDeviceName: existingDup.source_device_name,
        createdAt: existingDup.created_at,
        completedAt: existingDup.completed_at,
      };

      await writeAuditLog(c.env.DB, {
        action: 'TRANSFER_DEDUP_BLOCKED',
        userId: authUser.id,
        deviceId: sourceDevice.id,
        transferId: existingDup.id,
        metadata: {
          attemptedOriginalName: originalName,
          sha256Hash,
          existingTransferId: existingDup.id,
          previousSender: existingDup.uploaded_by_username,
        },
      });

      throw new AppHttpError(
        409,
        'DUPLICATE_FILE_24H',
        `Duplicate file detected: already sent by ${existingDup.uploaded_by_full_name} (${existingDup.uploaded_by_username}) at ${existingDup.created_at}.`,
        conflictDetails,
      );
    }

    // Resolve target US Receiver device (explicit or primary approved US receiver)
    let targetDeviceId: string | null = null;
    if (typeof body.targetDeviceId === 'string' && body.targetDeviceId.trim().length > 0) {
      const targetRow = await c.env.DB.prepare(
        `SELECT id FROM devices
         WHERE id = ?1 AND device_type = 'RECEIVER_US' AND is_approved = 1
         LIMIT 1`,
      )
        .bind(body.targetDeviceId.trim())
        .first<{ id: string }>();

      if (!targetRow) {
        throw new AppHttpError(
          400,
          'INVALID_TARGET_DEVICE',
          'Specified target US Receiver device does not exist or is not approved.',
        );
      }
      targetDeviceId = targetRow.id;
    } else {
      const defaultUsRow = await c.env.DB.prepare(
        `SELECT id FROM devices
         WHERE device_type = 'RECEIVER_US' AND is_approved = 1
         ORDER BY is_online DESC, last_seen_at DESC
         LIMIT 1`,
      ).first<{ id: string }>();
      targetDeviceId = defaultUsRow?.id ?? null;
    }

    const r2 = resolveR2Storage(c.env, r2Override);
    const now = new Date();
    const nowIso = now.toISOString();
    const transferId = `tr_${crypto.randomUUID().replace(/-/g, '')}`;
    const storedObjectKey = buildR2ObjectKey({
      transferId,
      originalName,
      isFolderZipped,
      now,
    });

    const { uploadId } = await r2.createMultipartUpload({
      objectKey: storedObjectKey,
      contentType: isFolderZipped ? 'application/zip' : 'application/octet-stream',
    });

    await c.env.DB.prepare(
      `INSERT INTO transfers (
         id, user_id, source_device_id, target_device_id, original_name, stored_object_key,
         is_folder_zipped, file_size_bytes, sha256_hash, r2_upload_id, total_parts, status, created_at
       )
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, 'UPLOADING', ?12)`,
    )
      .bind(
        transferId,
        authUser.id,
        sourceDevice.id,
        targetDeviceId,
        originalName,
        storedObjectKey,
        isFolderZipped ? 1 : 0,
        fileSizeBytes,
        sha256Hash,
        uploadId,
        totalParts,
        nowIso,
      )
      .run();

    await writeAuditLog(c.env.DB, {
      action: 'TRANSFER_INITIATED',
      transferId,
      userId: authUser.id,
      deviceId: sourceDevice.id,
      metadata: {
        originalName,
        isFolderZipped,
        fileSizeBytes,
        totalParts,
        sha256Hash,
        forceDuplicate,
      },
    });

    if (existingDup && forceDuplicate) {
      await writeAuditLog(c.env.DB, {
        action: 'TRANSFER_DEDUP_FORCED',
        transferId,
        userId: authUser.id,
        deviceId: sourceDevice.id,
        metadata: { previousTransferId: existingDup.id, sha256Hash },
      });
    }

    await broadcastHubEvent(c.env, {
      targetUserId: authUser.id,
      event: {
        type: 'TRANSFER_STATE_CHANGED',
        transferId,
        userId: authUser.id,
        sourceDeviceId: sourceDevice.id,
        targetDeviceId,
        originalName,
        status: 'UPLOADING',
        errorCode: null,
        errorMessage: null,
        updatedAt: nowIso,
      },
    });

    const response: InitTransferResponseDto = {
      transferId,
      storedObjectKey,
      r2UploadId: uploadId,
      chunkSizeBytes: MULTIPART_CHUNK_SIZE_BYTES,
      totalParts,
      status: 'UPLOADING',
    };

    return jsonOk(c, response, 201);
  });

  // ==========================================================================
  // 2. POST /api/transfers/:id/presign-parts - Batch Presigned PUT URLs
  // ==========================================================================
  router.post('/:id/presign-parts', requireApprovedDevice('UPLOADER_VN'), async (c) => {
    const authUser = c.get('authUser');
    const transferId = c.req.param('id');

    let body: Partial<PresignPartsRequestDto>;
    try {
      body = (await c.req.json()) as Partial<PresignPartsRequestDto>;
    } catch {
      throw new AppHttpError(400, 'INVALID_JSON', 'Request body must be valid JSON.');
    }

    if (!Array.isArray(body.partNumbers) || body.partNumbers.length === 0) {
      throw new AppHttpError(
        400,
        'VALIDATION_ERROR',
        'partNumbers must be a non-empty array of part numbers.',
      );
    }

    if (body.partNumbers.length > 100) {
      throw new AppHttpError(
        400,
        'BATCH_TOO_LARGE',
        'Cannot presign more than 100 parts in a single request.',
      );
    }

    const transfer = await c.env.DB.prepare(
      `SELECT id, user_id, stored_object_key, r2_upload_id, total_parts, status
       FROM transfers
       WHERE id = ?1
       LIMIT 1`,
    )
      .bind(transferId)
      .first<{
        id: string;
        user_id: string;
        stored_object_key: string;
        r2_upload_id: string | null;
        total_parts: number;
        status: TransferStatus;
      }>();

    if (!transfer) {
      throw new AppHttpError(404, 'TRANSFER_NOT_FOUND', 'Transfer session does not exist.');
    }

    if (transfer.user_id !== authUser.id && authUser.role !== 'ADMIN') {
      throw new AppHttpError(
        403,
        'FORBIDDEN_TRANSFER_OWNER',
        'You do not own this transfer session.',
      );
    }

    if (transfer.status !== 'UPLOADING' || !transfer.r2_upload_id) {
      throw new AppHttpError(
        409,
        'INVALID_TRANSFER_STATE',
        `Cannot presign upload parts when transfer status is "${transfer.status}".`,
      );
    }

    const uniquePartNumbers = [...new Set(body.partNumbers)];
    for (const partNum of uniquePartNumbers) {
      if (
        !Number.isInteger(partNum) ||
        partNum < 1 ||
        partNum > transfer.total_parts
      ) {
        throw new AppHttpError(
          400,
          'INVALID_PART_NUMBER',
          `partNumber ${String(partNum)} must be an integer between 1 and ${transfer.total_parts}.`,
        );
      }
    }

    const r2 = resolveR2Storage(c.env, r2Override);
    const signedParts = await r2.presignUploadParts({
      objectKey: transfer.stored_object_key,
      uploadId: transfer.r2_upload_id,
      partNumbers: uniquePartNumbers,
    });

    const response: PresignPartsResponseDto = {
      transferId: transfer.id,
      r2UploadId: transfer.r2_upload_id,
      parts: signedParts,
    };

    return jsonOk(c, response);
  });

  // ==========================================================================
  // 3. POST /api/transfers/:id/parts & GET /api/transfers/:id/parts
  //    Chunk progress checkpointing & server-side crash recovery ledger
  // ==========================================================================
  router.post('/:id/parts', requireApprovedDevice('UPLOADER_VN'), async (c) => {
    const authUser = c.get('authUser');
    const transferId = c.req.param('id');

    let body: Partial<CompletedPartDto>;
    try {
      body = (await c.req.json()) as Partial<CompletedPartDto>;
    } catch {
      throw new AppHttpError(400, 'INVALID_JSON', 'Request body must be valid JSON.');
    }

    const transfer = await c.env.DB.prepare(
      `SELECT id, user_id, total_parts, status FROM transfers WHERE id = ?1 LIMIT 1`,
    )
      .bind(transferId)
      .first<{ id: string; user_id: string; total_parts: number; status: TransferStatus }>();

    if (!transfer) {
      throw new AppHttpError(404, 'TRANSFER_NOT_FOUND', 'Transfer session does not exist.');
    }
    if (transfer.user_id !== authUser.id && authUser.role !== 'ADMIN') {
      throw new AppHttpError(403, 'FORBIDDEN_TRANSFER_OWNER', 'Not owner of transfer.');
    }
    if (transfer.status !== 'UPLOADING') {
      throw new AppHttpError(409, 'INVALID_TRANSFER_STATE', 'Transfer is not in UPLOADING state.');
    }

    const partNumber = body.partNumber;
    const etag = typeof body.etag === 'string' ? body.etag.trim() : '';
    const sizeBytes = typeof body.sizeBytes === 'number' ? Math.trunc(body.sizeBytes) : -1;

    if (
      typeof partNumber !== 'number' ||
      !Number.isInteger(partNumber) ||
      partNumber < 1 ||
      partNumber > transfer.total_parts ||
      !etag ||
      sizeBytes <= 0
    ) {
      throw new AppHttpError(
        400,
        'INVALID_PART_METADATA',
        'Valid partNumber, non-empty etag, and positive sizeBytes are required.',
      );
    }

    const nowIso = new Date().toISOString();
    await c.env.DB.prepare(
      `INSERT OR REPLACE INTO transfer_parts (transfer_id, part_number, etag, size_bytes, uploaded_at)
       VALUES (?1, ?2, ?3, ?4, ?5)`,
    )
      .bind(transferId, partNumber, etag, sizeBytes, nowIso)
      .run();

    return jsonOk(c, { recorded: true, partNumber });
  });

  router.get('/:id/parts', requireApprovedDevice('UPLOADER_VN'), async (c) => {
    const authUser = c.get('authUser');
    const transferId = c.req.param('id');

    const transfer = await c.env.DB.prepare(
      `SELECT id, user_id FROM transfers WHERE id = ?1 LIMIT 1`,
    )
      .bind(transferId)
      .first<{ id: string; user_id: string }>();

    if (!transfer) {
      throw new AppHttpError(404, 'TRANSFER_NOT_FOUND', 'Transfer session does not exist.');
    }
    if (transfer.user_id !== authUser.id && authUser.role !== 'ADMIN') {
      throw new AppHttpError(403, 'FORBIDDEN_TRANSFER_OWNER', 'Not owner of transfer.');
    }

    const partsRes = await c.env.DB.prepare(
      `SELECT part_number, etag, size_bytes, uploaded_at
       FROM transfer_parts
       WHERE transfer_id = ?1
       ORDER BY part_number ASC`,
    )
      .bind(transferId)
      .all<{ part_number: number; etag: string; size_bytes: number; uploaded_at: string }>();

    return jsonOk(c, {
      transferId,
      parts: (partsRes.results ?? []).map((p) => ({
        partNumber: p.part_number,
        etag: p.etag,
        sizeBytes: p.size_bytes,
        uploadedAt: p.uploaded_at,
      })),
    });
  });

  // ==========================================================================
  // 4. POST /api/transfers/:id/complete - Complete R2 Multipart & Notify US PC
  // ==========================================================================
  router.post('/:id/complete', requireApprovedDevice('UPLOADER_VN'), async (c) => {
    const authUser = c.get('authUser');
    const sourceDevice = c.get('approvedDevice');
    const transferId = c.req.param('id');

    let body: Partial<CompleteTransferRequestDto>;
    try {
      body = (await c.req.json()) as Partial<CompleteTransferRequestDto>;
    } catch {
      throw new AppHttpError(400, 'INVALID_JSON', 'Request body must be valid JSON.');
    }

    if (!Array.isArray(body.parts) || body.parts.length === 0) {
      throw new AppHttpError(
        400,
        'VALIDATION_ERROR',
        'parts array is required to complete multipart upload.',
      );
    }

    const transfer = await c.env.DB.prepare(
      `SELECT id, user_id, source_device_id, target_device_id, original_name,
              stored_object_key, is_folder_zipped, file_size_bytes, sha256_hash,
              r2_upload_id, total_parts, status
       FROM transfers
       WHERE id = ?1
       LIMIT 1`,
    )
      .bind(transferId)
      .first<{
        id: string;
        user_id: string;
        source_device_id: string;
        target_device_id: string | null;
        original_name: string;
        stored_object_key: string;
        is_folder_zipped: number;
        file_size_bytes: number;
        sha256_hash: string;
        r2_upload_id: string | null;
        total_parts: number;
        status: TransferStatus;
      }>();

    if (!transfer) {
      throw new AppHttpError(404, 'TRANSFER_NOT_FOUND', 'Transfer session does not exist.');
    }

    if (transfer.user_id !== authUser.id && authUser.role !== 'ADMIN') {
      throw new AppHttpError(
        403,
        'FORBIDDEN_TRANSFER_OWNER',
        'You do not own this transfer session.',
      );
    }

    if (transfer.status !== 'UPLOADING' || !transfer.r2_upload_id) {
      throw new AppHttpError(
        409,
        'INVALID_TRANSFER_STATE',
        `Cannot complete upload when transfer status is "${transfer.status}".`,
      );
    }

    if (body.parts.length !== transfer.total_parts) {
      throw new AppHttpError(
        400,
        'INCOMPLETE_PARTS_LIST',
        `Expected exactly ${transfer.total_parts} parts, received ${body.parts.length}.`,
      );
    }

    const sortedParts = [...body.parts].sort((a, b) => a.partNumber - b.partNumber);
    let totalUploadedBytes = 0;

    for (let i = 0; i < sortedParts.length; i++) {
      const part = sortedParts[i]!;
      const expectedPartNum = i + 1;
      if (
        part.partNumber !== expectedPartNum ||
        typeof part.etag !== 'string' ||
        part.etag.trim().length === 0 ||
        typeof part.sizeBytes !== 'number' ||
        part.sizeBytes <= 0
      ) {
        throw new AppHttpError(
          400,
          'INVALID_PART_SEQUENCE',
          `Invalid metadata at part #${expectedPartNum}. Parts must be contiguous 1..${transfer.total_parts} with valid etag and sizeBytes.`,
        );
      }
      totalUploadedBytes += part.sizeBytes;
    }

    if (totalUploadedBytes !== transfer.file_size_bytes) {
      throw new AppHttpError(
        400,
        'TOTAL_SIZE_MISMATCH',
        `Sum of uploaded parts (${totalUploadedBytes} bytes) does not match declared fileSizeBytes (${transfer.file_size_bytes} bytes).`,
      );
    }

    const r2 = resolveR2Storage(c.env, r2Override);
    await r2.completeMultipartUpload({
      objectKey: transfer.stored_object_key,
      uploadId: transfer.r2_upload_id,
      parts: sortedParts,
    });

    const nowIso = new Date().toISOString();
    const batchStmts: D1PreparedStatement[] = sortedParts.map((part) =>
      c.env.DB.prepare(
        `INSERT OR REPLACE INTO transfer_parts (transfer_id, part_number, etag, size_bytes, uploaded_at)
         VALUES (?1, ?2, ?3, ?4, ?5)`,
      ).bind(transferId, part.partNumber, part.etag.trim(), part.sizeBytes, nowIso),
    );

    batchStmts.push(
      c.env.DB.prepare(
        `UPDATE transfers
         SET status = 'READY_FOR_DOWNLOAD', uploaded_at = ?1, error_code = NULL, error_message = NULL
         WHERE id = ?2`,
      ).bind(nowIso, transferId),
    );

    await c.env.DB.batch(batchStmts);

    await writeAuditLog(c.env.DB, {
      action: 'TRANSFER_UPLOAD_COMPLETED',
      transferId,
      userId: authUser.id,
      deviceId: sourceDevice.id,
      metadata: {
        totalParts: transfer.total_parts,
        fileSizeBytes: transfer.file_size_bytes,
      },
    });

    // Notify US Web Receiver immediately over WebSocket
    await broadcastHubEvent(c.env, {
      targetDeviceId: transfer.target_device_id,
      event: {
        type: 'NEW_FILE_AVAILABLE',
        transfer: {
          id: transfer.id,
          originalName: transfer.original_name,
          storedObjectKey: transfer.stored_object_key,
          isFolderZipped: transfer.is_folder_zipped === 1,
          fileSizeBytes: transfer.file_size_bytes,
          sha256Hash: transfer.sha256_hash,
          uploadedByUsername: authUser.username,
          uploadedByFullName: authUser.fullName,
          sourceDeviceName: sourceDevice.deviceName,
          targetDeviceId: transfer.target_device_id,
          uploadedAt: nowIso,
        },
      },
    });

    // Sync state change to Vietnam uploader & Admin Dashboard
    await broadcastHubEvent(c.env, {
      targetUserId: transfer.user_id,
      event: {
        type: 'TRANSFER_STATE_CHANGED',
        transferId: transfer.id,
        userId: transfer.user_id,
        sourceDeviceId: transfer.source_device_id,
        targetDeviceId: transfer.target_device_id,
        originalName: transfer.original_name,
        status: 'READY_FOR_DOWNLOAD',
        errorCode: null,
        errorMessage: null,
        updatedAt: nowIso,
      },
    });

    return jsonOk(c, {
      transferId: transfer.id,
      status: 'READY_FOR_DOWNLOAD' as const,
      uploadedAt: nowIso,
    });
  });

  // ==========================================================================
  // 5. US Web Receiver Endpoints: FIFO Queue Catch-Up, Presigned GET & ACK
  // ==========================================================================

  // GET /api/transfers/receiver/queue - FIFO pending queue for US Chrome Receiver
  router.get('/receiver/queue', requireApprovedDevice('RECEIVER_US'), async (c) => {
    const receiverDevice = c.get('approvedDevice');

    const rows = await c.env.DB.prepare(
      `SELECT t.id, t.user_id, u.username, u.full_name AS user_full_name,
              t.source_device_id, sd.device_name AS source_device_name,
              t.target_device_id, t.original_name, t.stored_object_key,
              t.is_folder_zipped, t.file_size_bytes, t.sha256_hash,
              t.r2_upload_id, t.total_parts, t.status, t.error_code, t.error_message,
              t.created_at, t.uploaded_at, t.completed_at
       FROM transfers t
       JOIN users u ON u.id = t.user_id
       JOIN devices sd ON sd.id = t.source_device_id
       WHERE t.status IN ('READY_FOR_DOWNLOAD', 'DOWNLOADING', 'EXTRACTING')
         AND (t.target_device_id IS NULL OR t.target_device_id = ?1)
       ORDER BY t.uploaded_at ASC, t.created_at ASC
       LIMIT 200`,
    )
      .bind(receiverDevice.id)
      .all<DbTransferJoinedRow>();

    return jsonOk(c, {
      queue: (rows.results ?? []).map(mapDbTransferToDto),
    });
  });

  // GET /api/transfers/:id/download-url - Presigned GET URL directly to R2 (Zero Egress Fee)
  router.get('/:id/download-url', requireApprovedDevice('RECEIVER_US'), async (c) => {
    const receiverDevice = c.get('approvedDevice');
    const transferId = c.req.param('id');

    const transfer = await c.env.DB.prepare(
      `SELECT id, target_device_id, original_name, stored_object_key,
              is_folder_zipped, file_size_bytes, sha256_hash, status
       FROM transfers
       WHERE id = ?1
       LIMIT 1`,
    )
      .bind(transferId)
      .first<{
        id: string;
        target_device_id: string | null;
        original_name: string;
        stored_object_key: string;
        is_folder_zipped: number;
        file_size_bytes: number;
        sha256_hash: string;
        status: TransferStatus;
      }>();

    if (!transfer) {
      throw new AppHttpError(404, 'TRANSFER_NOT_FOUND', 'Transfer record does not exist.');
    }

    if (
      transfer.target_device_id &&
      transfer.target_device_id !== receiverDevice.id
    ) {
      throw new AppHttpError(
        403,
        'WRONG_TARGET_RECEIVER',
        'This transfer is assigned to a different US Receiver device.',
      );
    }

    if (
      !['READY_FOR_DOWNLOAD', 'DOWNLOADING', 'EXTRACTING'].includes(transfer.status)
    ) {
      throw new AppHttpError(
        409,
        'TRANSFER_NOT_DOWNLOADABLE',
        `Transfer cannot be downloaded in status "${transfer.status}".`,
      );
    }

    const r2 = resolveR2Storage(c.env, r2Override);
    const downloadFileName =
      transfer.is_folder_zipped === 1 && !transfer.original_name.toLowerCase().endsWith('.zip')
        ? `${transfer.original_name}.zip`
        : transfer.original_name;

    const { downloadUrl, expiresInSeconds } = await r2.presignDownloadUrl({
      objectKey: transfer.stored_object_key,
      downloadFileName,
    });

    const response: DownloadTransferUrlResponseDto = {
      transferId: transfer.id,
      originalName: transfer.original_name,
      storedObjectKey: transfer.stored_object_key,
      isFolderZipped: transfer.is_folder_zipped === 1,
      fileSizeBytes: transfer.file_size_bytes,
      sha256Hash: transfer.sha256_hash,
      downloadUrl,
      expiresInSeconds,
    };

    return jsonOk(c, response);
  });

  // POST /api/transfers/:id/ack - US Web Receiver reports DOWNLOADING / EXTRACTING / COMPLETED / FAILED
  router.post('/:id/ack', requireApprovedDevice('RECEIVER_US'), async (c) => {
    const authUser = c.get('authUser');
    const receiverDevice = c.get('approvedDevice');
    const transferId = c.req.param('id');

    let body: Partial<TransferAckRequestDto>;
    try {
      body = (await c.req.json()) as Partial<TransferAckRequestDto>;
    } catch {
      throw new AppHttpError(400, 'INVALID_JSON', 'Request body must be valid JSON.');
    }

    const allowedAckStatuses = ['DOWNLOADING', 'EXTRACTING', 'COMPLETED', 'FAILED'] as const;
    if (
      !body.status ||
      !(allowedAckStatuses as readonly string[]).includes(body.status)
    ) {
      throw new AppHttpError(
        400,
        'INVALID_ACK_STATUS',
        'status must be DOWNLOADING, EXTRACTING, COMPLETED, or FAILED.',
      );
    }

    const transfer = await c.env.DB.prepare(
      `SELECT id, user_id, source_device_id, target_device_id, original_name, status
       FROM transfers
       WHERE id = ?1
       LIMIT 1`,
    )
      .bind(transferId)
      .first<{
        id: string;
        user_id: string;
        source_device_id: string;
        target_device_id: string | null;
        original_name: string;
        status: TransferStatus;
      }>();

    if (!transfer) {
      throw new AppHttpError(404, 'TRANSFER_NOT_FOUND', 'Transfer record does not exist.');
    }

    if (transfer.status === 'CANCELLED') {
      throw new AppHttpError(
        409,
        'TRANSFER_ALREADY_CANCELLED',
        'Transfer was cancelled by Administrator.',
      );
    }

    const nextStatus = body.status;
    let errorCode: TransferErrorCode | null = null;
    let errorMessage: string | null = null;

    if (nextStatus === 'FAILED') {
      errorCode =
        body.errorCode &&
        (TRANSFER_ERROR_CODES as readonly string[]).includes(body.errorCode)
          ? body.errorCode
          : 'INTERNAL_ERROR';
      errorMessage =
        typeof body.errorMessage === 'string' && body.errorMessage.trim().length > 0
          ? body.errorMessage.trim().slice(0, 500)
          : 'Receiver reported transfer failure.';
    }

    const nowIso = new Date().toISOString();
    const completedAt =
      nextStatus === 'COMPLETED' || nextStatus === 'FAILED' ? nowIso : null;

    await c.env.DB.prepare(
      `UPDATE transfers
       SET status = ?1,
           target_device_id = ?2,
           error_code = ?3,
           error_message = ?4,
           completed_at = COALESCE(?5, completed_at)
       WHERE id = ?6`,
    )
      .bind(nextStatus, receiverDevice.id, errorCode, errorMessage, completedAt, transferId)
      .run();

    // Write security-specific audit events when ZIP-Slip or Checksum guard triggers
    if (nextStatus === 'FAILED' && errorCode === 'ZIP_SLIP_BLOCKED') {
      await writeAuditLog(c.env.DB, {
        action: 'SECURITY_ZIP_SLIP_BLOCKED',
        transferId,
        userId: transfer.user_id,
        deviceId: receiverDevice.id,
        metadata: { errorMessage, originalName: transfer.original_name },
      });
    } else if (nextStatus === 'FAILED' && errorCode === 'CHECKSUM_MISMATCH') {
      await writeAuditLog(c.env.DB, {
        action: 'SECURITY_CHECKSUM_MISMATCH',
        transferId,
        userId: transfer.user_id,
        deviceId: receiverDevice.id,
        metadata: { errorMessage, originalName: transfer.original_name },
      });
    }

    const actionMap = {
      DOWNLOADING: 'TRANSFER_DOWNLOAD_STARTED',
      EXTRACTING: 'TRANSFER_EXTRACT_STARTED',
      COMPLETED: 'TRANSFER_COMPLETED',
      FAILED: 'TRANSFER_FAILED',
    } as const;

    await writeAuditLog(c.env.DB, {
      action: actionMap[nextStatus],
      transferId,
      userId: authUser.id,
      deviceId: receiverDevice.id,
      metadata: {
        status: nextStatus,
        ...(errorCode ? { errorCode, errorMessage } : {}),
      },
    });

    await broadcastHubEvent(c.env, {
      targetUserId: transfer.user_id,
      event: {
        type: 'TRANSFER_STATE_CHANGED',
        transferId: transfer.id,
        userId: transfer.user_id,
        sourceDeviceId: transfer.source_device_id,
        targetDeviceId: receiverDevice.id,
        originalName: transfer.original_name,
        status: nextStatus,
        errorCode,
        errorMessage,
        updatedAt: nowIso,
      },
    });

    return jsonOk(c, {
      transferId,
      status: nextStatus,
      updatedAt: nowIso,
    });
  });

  // ==========================================================================
  // 6. Admin & Staff Monitoring, Retry Notify & Force Cancel
  // ==========================================================================

  // GET /api/transfers - Paginated transfer monitoring (Admin sees all 50 staff; Staff sees own)
  router.get('/', async (c) => {
    const authUser = c.get('authUser');
    const page = Math.max(1, Number.parseInt(c.req.query('page') ?? '1', 10) || 1);
    const pageSize = Math.min(
      100,
      Math.max(1, Number.parseInt(c.req.query('pageSize') ?? '30', 10) || 30),
    );
    const statusFilter = c.req.query('status');
    const userIdFilter = c.req.query('userId');
    const search = (c.req.query('search') ?? '').trim();

    const whereClauses: string[] = [];
    const params: unknown[] = [];

    if (authUser.role !== 'ADMIN') {
      whereClauses.push(`t.user_id = ?`);
      params.push(authUser.id);
    } else if (userIdFilter) {
      whereClauses.push(`t.user_id = ?`);
      params.push(userIdFilter);
    }

    if (statusFilter && (TRANSFER_STATUSES as readonly string[]).includes(statusFilter)) {
      whereClauses.push(`t.status = ?`);
      params.push(statusFilter);
    }

    if (search) {
      whereClauses.push(`(t.original_name LIKE ? OR t.sha256_hash LIKE ?)`);
      params.push(`%${search}%`, `${search.toLowerCase()}%`);
    }

    const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';

    const countRow = await c.env.DB.prepare(
      `SELECT COUNT(*) AS cnt FROM transfers t ${whereSql}`,
    )
      .bind(...params)
      .first<{ cnt: number }>();

    const offset = (page - 1) * pageSize;
    const rows = await c.env.DB.prepare(
      `SELECT t.id, t.user_id, u.username, u.full_name AS user_full_name,
              t.source_device_id, sd.device_name AS source_device_name,
              t.target_device_id, td.device_name AS target_device_name,
              t.original_name, t.stored_object_key, t.is_folder_zipped,
              t.file_size_bytes, t.sha256_hash, t.r2_upload_id, t.total_parts,
              (SELECT COUNT(*) FROM transfer_parts tp WHERE tp.transfer_id = t.id) AS uploaded_parts_count,
              t.status, t.error_code, t.error_message,
              t.created_at, t.uploaded_at, t.completed_at
       FROM transfers t
       JOIN users u ON u.id = t.user_id
       JOIN devices sd ON sd.id = t.source_device_id
       LEFT JOIN devices td ON td.id = t.target_device_id
       ${whereSql}
       ORDER BY t.created_at DESC
       LIMIT ? OFFSET ?`,
    )
      .bind(...params, pageSize, offset)
      .all<DbTransferJoinedRow>();

    const result: PaginatedResult<TransferDto> = {
      items: (rows.results ?? []).map(mapDbTransferToDto),
      total: countRow?.cnt ?? 0,
      page,
      pageSize,
    };

    return jsonOk(c, result);
  });

  // GET /api/transfers/:id - Single transfer detail
  router.get('/:id', async (c) => {
    const authUser = c.get('authUser');
    const transferId = c.req.param('id');

    const row = await c.env.DB.prepare(
      `SELECT t.id, t.user_id, u.username, u.full_name AS user_full_name,
              t.source_device_id, sd.device_name AS source_device_name,
              t.target_device_id, td.device_name AS target_device_name,
              t.original_name, t.stored_object_key, t.is_folder_zipped,
              t.file_size_bytes, t.sha256_hash, t.r2_upload_id, t.total_parts,
              (SELECT COUNT(*) FROM transfer_parts tp WHERE tp.transfer_id = t.id) AS uploaded_parts_count,
              t.status, t.error_code, t.error_message,
              t.created_at, t.uploaded_at, t.completed_at
       FROM transfers t
       JOIN users u ON u.id = t.user_id
       JOIN devices sd ON sd.id = t.source_device_id
       LEFT JOIN devices td ON td.id = t.target_device_id
       WHERE t.id = ?1
       LIMIT 1`,
    )
      .bind(transferId)
      .first<DbTransferJoinedRow>();

    if (!row) {
      throw new AppHttpError(404, 'TRANSFER_NOT_FOUND', 'Transfer record does not exist.');
    }

    if (row.user_id !== authUser.id && authUser.role !== 'ADMIN') {
      throw new AppHttpError(
        403,
        'FORBIDDEN_TRANSFER_OWNER',
        'You do not have permission to view this transfer.',
      );
    }

    return jsonOk(c, { transfer: mapDbTransferToDto(row) });
  });

  // POST /api/transfers/:id/retry-notify - Admin re-triggers NEW_FILE_AVAILABLE to US Receiver
  router.post('/:id/retry-notify', requireRole('ADMIN'), async (c) => {
    const adminUser = c.get('authUser');
    const transferId = c.req.param('id');

    const row = await c.env.DB.prepare(
      `SELECT t.id, t.user_id, u.username, u.full_name AS user_full_name,
              t.source_device_id, sd.device_name AS source_device_name,
              t.target_device_id, t.original_name, t.stored_object_key,
              t.is_folder_zipped, t.file_size_bytes, t.sha256_hash,
              t.status, t.uploaded_at
       FROM transfers t
       JOIN users u ON u.id = t.user_id
       JOIN devices sd ON sd.id = t.source_device_id
       WHERE t.id = ?1
       LIMIT 1`,
    )
      .bind(transferId)
      .first<{
        id: string;
        user_id: string;
        username: string;
        user_full_name: string;
        source_device_id: string;
        source_device_name: string;
        target_device_id: string | null;
        original_name: string;
        stored_object_key: string;
        is_folder_zipped: number;
        file_size_bytes: number;
        sha256_hash: string;
        status: TransferStatus;
        uploaded_at: string | null;
      }>();

    if (!row) {
      throw new AppHttpError(404, 'TRANSFER_NOT_FOUND', 'Transfer record does not exist.');
    }

    if (
      !['READY_FOR_DOWNLOAD', 'DOWNLOADING', 'EXTRACTING', 'FAILED'].includes(row.status) ||
      !row.uploaded_at
    ) {
      throw new AppHttpError(
        409,
        'RETRY_NOTIFY_NOT_APPLICABLE',
        `Retry Notify requires an uploaded file; current status is "${row.status}".`,
      );
    }

    // Guard against 24-hour R2 Lifecycle auto-deletion
    if (Date.now() - Date.parse(row.uploaded_at) >= DEDUP_WINDOW_MS) {
      throw new AppHttpError(
        410,
        'R2_OBJECT_EXPIRED_24H',
        'Object has exceeded the 24-hour R2 lifecycle retention policy and must be re-uploaded from Vietnam.',
      );
    }

    const nowIso = new Date().toISOString();
    if (row.status === 'FAILED') {
      await c.env.DB.prepare(
        `UPDATE transfers
         SET status = 'READY_FOR_DOWNLOAD', error_code = NULL, error_message = NULL, completed_at = NULL
         WHERE id = ?1`,
      )
        .bind(transferId)
        .run();
    }

    await writeAuditLog(c.env.DB, {
      action: 'TRANSFER_RETRY_NOTIFY',
      transferId,
      userId: adminUser.id,
      metadata: { previousStatus: row.status },
    });

    await broadcastHubEvent(c.env, {
      targetDeviceId: row.target_device_id,
      event: {
        type: 'NEW_FILE_AVAILABLE',
        isRetryNotify: true,
        transfer: {
          id: row.id,
          originalName: row.original_name,
          storedObjectKey: row.stored_object_key,
          isFolderZipped: row.is_folder_zipped === 1,
          fileSizeBytes: row.file_size_bytes,
          sha256Hash: row.sha256_hash,
          uploadedByUsername: row.username,
          uploadedByFullName: row.user_full_name,
          sourceDeviceName: row.source_device_name,
          targetDeviceId: row.target_device_id,
          uploadedAt: row.uploaded_at,
        },
      },
    });

    if (row.status === 'FAILED') {
      await broadcastHubEvent(c.env, {
        targetUserId: row.user_id,
        event: {
          type: 'TRANSFER_STATE_CHANGED',
          transferId: row.id,
          userId: row.user_id,
          sourceDeviceId: row.source_device_id,
          targetDeviceId: row.target_device_id,
          originalName: row.original_name,
          status: 'READY_FOR_DOWNLOAD',
          errorCode: null,
          errorMessage: null,
          updatedAt: nowIso,
        },
      });
    }

    return jsonOk(c, {
      retried: true,
      transferId: row.id,
      status: row.status === 'FAILED' ? 'READY_FOR_DOWNLOAD' : row.status,
    });
  });

  // POST /api/transfers/:id/cancel - Force Cancel by Admin (or Staff during upload)
  router.post('/:id/cancel', async (c) => {
    const authUser = c.get('authUser');
    const transferId = c.req.param('id');

    const row = await c.env.DB.prepare(
      `SELECT id, user_id, source_device_id, target_device_id, original_name,
              stored_object_key, r2_upload_id, status
       FROM transfers
       WHERE id = ?1
       LIMIT 1`,
    )
      .bind(transferId)
      .first<{
        id: string;
        user_id: string;
        source_device_id: string;
        target_device_id: string | null;
        original_name: string;
        stored_object_key: string;
        r2_upload_id: string | null;
        status: TransferStatus;
      }>();

    if (!row) {
      throw new AppHttpError(404, 'TRANSFER_NOT_FOUND', 'Transfer record does not exist.');
    }

    if (authUser.role !== 'ADMIN') {
      if (row.user_id !== authUser.id) {
        throw new AppHttpError(
          403,
          'FORBIDDEN_TRANSFER_OWNER',
          'You cannot cancel another user transfer.',
        );
      }
      if (!['INITIATED', 'UPLOADING'].includes(row.status)) {
        throw new AppHttpError(
          403,
          'STAFF_CANCEL_RESTRICTED',
          'Staff can only cancel transfers while still uploading. Contact an Administrator for Force Cancel.',
        );
      }
    }

    if (row.status === 'COMPLETED' || row.status === 'CANCELLED') {
      throw new AppHttpError(
        409,
        'CANNOT_CANCEL_TERMINAL_TRANSFER',
        `Cannot cancel a transfer that is already "${row.status}".`,
      );
    }

    // Best-effort abort incomplete R2 multipart chunks to save Free Tier quota
    if (
      (row.status === 'INITIATED' || row.status === 'UPLOADING') &&
      row.r2_upload_id
    ) {
      try {
        const r2 = resolveR2Storage(c.env, r2Override);
        await r2.abortMultipartUpload({
          objectKey: row.stored_object_key,
          uploadId: row.r2_upload_id,
        });
      } catch (err) {
        console.warn('[AbortMultipartWarning] Non-fatal R2 abort error during cancel:', err);
      }
    }

    const nowIso = new Date().toISOString();
    await c.env.DB.prepare(
      `UPDATE transfers
       SET status = 'CANCELLED',
           error_code = 'FORCE_CANCELLED',
           error_message = ?1,
           completed_at = ?2
       WHERE id = ?3`,
    )
      .bind(`Cancelled by ${authUser.username} (${authUser.role})`, nowIso, transferId)
      .run();

    await writeAuditLog(c.env.DB, {
      action: 'TRANSFER_FORCE_CANCELLED',
      transferId,
      userId: authUser.id,
      metadata: {
        previousStatus: row.status,
        cancelledByRole: authUser.role,
      },
    });

    await broadcastHubEvent(c.env, {
      targetUserId: row.user_id,
      event: {
        type: 'TRANSFER_STATE_CHANGED',
        transferId: row.id,
        userId: row.user_id,
        sourceDeviceId: row.source_device_id,
        targetDeviceId: row.target_device_id,
        originalName: row.original_name,
        status: 'CANCELLED',
        errorCode: 'FORCE_CANCELLED',
        errorMessage: `Cancelled by ${authUser.username} (${authUser.role})`,
        updatedAt: nowIso,
      },
    });

    return jsonOk(c, {
      cancelled: true,
      transferId: row.id,
      status: 'CANCELLED' as const,
    });
  });

  return router;
}
