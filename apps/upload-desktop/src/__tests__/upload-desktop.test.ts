import {
  HEADER_DEVICE_ID,
  HEADER_MACHINE_FINGERPRINT,
  isValidMachineFingerprint,
  isValidSha256Hex,
  type CompletedPartDto,
} from '@autofile/shared';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, open, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../../backend-api/src/app.js';
import type { R2StorageProvider } from '../../../backend-api/src/services/r2-storage.js';
import type { Env } from '../../../backend-api/src/types.js';
import { createTestTransferHubNamespace } from '../../../backend-api/src/__tests__/helpers/do-hub-harness.js';
import { createInMemoryD1 } from '../../../backend-api/src/__tests__/helpers/sqlite-d1.js';
import { DesktopTransferCoordinator } from '../main/coordinator.js';
import {
  FolderStabilityWatcher,
  type StableOutboxItem,
} from '../main/file-stability.js';
import { generateMachineFingerprint } from '../main/fingerprint.js';
import { packageItemForTransfer } from '../main/packager.js';

const TEST_JWT_SECRET = 'phase3-desktop-integration-jwt-secret-key-minimum-32-chars';

async function waitForCondition(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 10_000,
  intervalMs = 50,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) {
      return;
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Condition timed out after ${timeoutMs}ms`);
}

describe('Phase 3 Upload Desktop Client: Windows File Stability, Stream ZIP, SQLite Crash Resume & Auto Cleanup', () => {
  let tempRoot: string;

  beforeEach(async () => {
    tempRoot = await mkdtemp(join(tmpdir(), 'autofile-phase3-'));
  });

  afterEach(async () => {
    await rm(tempRoot, { recursive: true, force: true }).catch(() => undefined);
  });

  it('generates a valid deterministic Windows machine fingerprint', () => {
    const fp1 = generateMachineFingerprint();
    const fp2 = generateMachineFingerprint();
    expect(fp1).toBe(fp2);
    expect(isValidMachineFingerprint(fp1)).toBe(true);
  });

  it('waits until actively written/growing file finishes and remains stable before firing', async () => {
    const outboxDir = join(tempRoot, 'Outbox');
    await mkdir(outboxDir, { recursive: true });

    const stabilizedItems: StableOutboxItem[] = [];
    const watcher = new FolderStabilityWatcher({
      watchDir: outboxDir,
      stabilityWindowMs: 450,
      pollIntervalMs: 100,
      onItemStabilized: (item) => {
        stabilizedItems.push(item);
      },
    });

    await watcher.start();
    try {
      const targetFile = join(outboxDir, 'copying-photo.bin');
      const handle = await open(targetFile, 'w');
      await handle.write(Buffer.alloc(4096, 1));

      // Keep growing the file every 150ms for 450ms -> must NOT stabilize prematurely!
      for (let i = 0; i < 3; i++) {
        await new Promise((r) => setTimeout(r, 150));
        expect(stabilizedItems).toHaveLength(0);
        await handle.write(Buffer.alloc(4096, i + 2));
      }

      await handle.close();

      // Once closed and untouched for >= 450ms, watcher emits stabilized item with full 16KB size
      await waitForCondition(() => stabilizedItems.length === 1, 4_000);
      expect(stabilizedItems[0]!.originalName).toBe('copying-photo.bin');
      expect(stabilizedItems[0]!.totalBytes).toBe(16 * 1024);
    } finally {
      await watcher.stop();
    }
  });

  it('streams directory into ZIP archive and calculates exact global SHA-256 digest', async () => {
    const skuFolder = join(tempRoot, 'SKU_2026_Winter');
    await mkdir(join(skuFolder, 'photos'), { recursive: true });
    await writeFile(join(skuFolder, 'photos', 'front.bin'), randomBytes(64 * 1024));
    await writeFile(join(skuFolder, 'description.txt'), 'Product specs for US Shop');
    await writeFile(join(skuFolder, 'Thumbs.db'), 'ignored-windows-cache');

    const packaged = await packageItemForTransfer({
      localJobId: 'job_test_zip_01',
      sourcePath: skuFolder,
      originalName: 'SKU_2026_Winter',
      isDirectory: true,
      packageSingleFilesAsZip: false,
      tempZipDir: join(tempRoot, 'temp-zips'),
    });

    expect(packaged.isFolderZipped).toBe(true);
    expect(packaged.tempZipPath).toBeTruthy();
    expect(existsSync(packaged.payloadPath)).toBe(true);
    expect(isValidSha256Hex(packaged.sha256Hash)).toBe(true);

    const diskBytes = await readFile(packaged.payloadPath);
    const independentSha256 = createHash('sha256').update(diskBytes).digest('hex');
    expect(packaged.fileSizeBytes).toBe(diskBytes.length);
    expect(packaged.sha256Hash).toBe(independentSha256);
  });

  it('resumes interrupted multipart upload from SQLite without re-zipping or re-uploading finished chunks, handles 409 Dedup, and auto-deletes temp ZIP on COMPLETED', async () => {
    // 1. Spin up real Phase 2 Backend Control Plane + Simulated Direct R2 Data Plane
    const { db: d1 } = createInMemoryD1();
    let env!: Env;
    const hub = createTestTransferHubNamespace(() => env);

    const r2UploadedParts = new Map<string, Buffer>();
    const partPutAttemptCounts = new Map<number, number>();
    let failOnPart3Active = true;

    const testR2Storage: R2StorageProvider = {
      async createMultipartUpload() {
        return { uploadId: `mpu_${randomBytes(6).toString('hex')}` };
      },
      async presignUploadParts({ objectKey, uploadId, partNumbers }) {
        return partNumbers.map((partNumber) => ({
          partNumber,
          uploadUrl: `https://r2-direct.test/${encodeURIComponent(objectKey)}?uploadId=${uploadId}&partNumber=${partNumber}`,
          expiresInSeconds: 3600,
        }));
      },
      async completeMultipartUpload() {
        return { etag: '"final-r2-object-etag"' };
      },
      async abortMultipartUpload() {
        // No-op
      },
      async presignDownloadUrl({ objectKey }) {
        return {
          downloadUrl: `https://r2-direct.test/${encodeURIComponent(objectKey)}`,
          expiresInSeconds: 3600,
        };
      },
    };

    env = {
      DB: d1,
      TRANSFER_HUB: hub.namespace,
      ALLOWED_ORIGINS: '*',
      R2_BUCKET_NAME: 'vn-us-autofile-transit',
      JWT_SECRET: TEST_JWT_SECRET,
      BOOTSTRAP_ADMIN_USERNAME: 'admin',
      BOOTSTRAP_ADMIN_PASSWORD: 'AdminPassword!2026',
    };

    const backendApp = createApp({ r2Storage: testR2Storage });

    // Custom fetch routing Control Plane requests to Hono `backendApp` and Data Plane PUTs directly to simulated R2
    const customFetch: typeof fetch = async (input, init) => {
      const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const parsedUrl = new URL(urlStr);

      if (parsedUrl.hostname === 'r2-direct.test') {
        const partNumber = Number(parsedUrl.searchParams.get('partNumber'));
        partPutAttemptCounts.set(
          partNumber,
          (partPutAttemptCounts.get(partNumber) ?? 0) + 1,
        );

        if (failOnPart3Active && partNumber === 3) {
          return new Response('Simulated R2 network outage on part #3', { status: 503 });
        }

        const bodyBuf = Buffer.from(await new Request(urlStr, init).arrayBuffer());
        r2UploadedParts.set(`${parsedUrl.searchParams.get('uploadId')}:${partNumber}`, bodyBuf);
        const partEtag = createHash('md5').update(bodyBuf).digest('hex');

        return new Response(null, {
          status: 200,
          headers: { ETag: `"${partEtag}"` },
        });
      }

      return backendApp.request(urlStr, init, env);
    };

    // Bootstrap Admin & create/approve Staff account + VN Desktop Device
    const adminLoginRes = await backendApp.request(
      'http://control.local/api/auth/login',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'admin', password: 'AdminPassword!2026' }),
      },
      env,
    );
    const adminToken = ((await adminLoginRes.json()) as { data: { accessToken: string } }).data
      .accessToken;

    await backendApp.request(
      'http://control.local/api/users',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${adminToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          username: 'nv_hung',
          password: 'StaffPassword!2026',
          fullName: 'Hoang Van Hung',
          role: 'STAFF',
        }),
      },
      env,
    );

    const dataDir = join(tempRoot, 'appdata');
    const outboxDir = join(tempRoot, 'Outbox');
    const productDir = join(tempRoot, 'ManualSource', 'Giay_The_Thao_US_01');
    await mkdir(productDir, { recursive: true });
    // Write 25 MB random incompressible bytes => 4 real 8 MB multipart chunks (8MB + 8MB + 8MB + 1MB)!
    await writeFile(join(productDir, 'raw_asset.bin'), randomBytes(25 * 1024 * 1024));

    // ------------------------------------------------------------------------
    // Session #1: Login, approve device, start upload -> fails on Part #3 (after Parts #1 & #2 succeed!)
    // ------------------------------------------------------------------------
    const coord1 = new DesktopTransferCoordinator({
      dataDir,
      defaultWatchDir: outboxDir,
      retryBaseDelayMs: 10,
      fetchImpl: customFetch,
      enableWebSocket: false,
    });
    // Cap max retries to 2 for fast failure simulation on Part #3
    (coord1.uploader as unknown as { maxRetryAttempts: number }).maxRetryAttempts = 2;

    const afterLogin = await coord1.login({
      apiBaseUrl: 'http://control.local',
      username: 'nv_hung',
      password: 'StaffPassword!2026',
      deviceName: 'PC-Hung-DaNang',
    });
    const deviceId = afterLogin.registeredDevice!.id;

    // Admin approves Hung's PC
    await backendApp.request(
      `http://control.local/api/devices/${deviceId}/approval`,
      {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${adminToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ isApproved: true }),
      },
      env,
    );
    await coord1.updateSettings({ autoWatchEnabled: false });
    await coord1.refreshDeviceApproval();

    const jobId = (await coord1.enqueueManualItem(productDir))!;
    expect(jobId).toBeTruthy();

    await waitForCondition(
      () => coord1.db.getJobById(jobId)?.localStatus === 'FAILED',
      8_000,
    );

    const jobAfterCrash = coord1.db.getJobById(jobId)!;
    const savedPartsBeforeRestart: CompletedPartDto[] = coord1.db.getUploadedParts(jobId);

    // Parts 1, 2 (and 4) succeeded while Part 3 failed -> SQLite saved completed parts!
    expect(savedPartsBeforeRestart.length).toBeGreaterThanOrEqual(2);
    expect(savedPartsBeforeRestart.some((p) => p.partNumber === 1)).toBe(true);
    expect(savedPartsBeforeRestart.some((p) => p.partNumber === 2)).toBe(true);
    expect(savedPartsBeforeRestart.some((p) => p.partNumber === 3)).toBe(false);

    const tempZipPathOnDisk = jobAfterCrash.tempZipPath!;
    expect(existsSync(tempZipPathOnDisk)).toBe(true);

    // Simulate job left in UPLOADING state during sudden power loss / crash
    coord1.db.updateJobStatus(jobId, 'UPLOADING');
    await coord1.shutdown();

    // ------------------------------------------------------------------------
    // Session #2: App restarts after crash, network restored -> resumes ONLY missing Part #3!
    // ------------------------------------------------------------------------
    failOnPart3Active = false;
    const part1AttemptsBeforeResume = partPutAttemptCounts.get(1) ?? 0;
    const part2AttemptsBeforeResume = partPutAttemptCounts.get(2) ?? 0;

    const coord2 = new DesktopTransferCoordinator({
      dataDir,
      defaultWatchDir: outboxDir,
      retryBaseDelayMs: 10,
      fetchImpl: customFetch,
      enableWebSocket: false,
    });

    await coord2.initialize();

    await waitForCondition(
      () => coord2.db.getJobById(jobId)?.localStatus === 'READY_FOR_DOWNLOAD',
      8_000,
    );

    // Proves Parts #1 and #2 were NEVER re-uploaded and ZIP was NEVER re-created!
    expect(partPutAttemptCounts.get(1)).toBe(part1AttemptsBeforeResume);
    expect(partPutAttemptCounts.get(2)).toBe(part2AttemptsBeforeResume);

    const completedUploadJob = coord2.db.getJobById(jobId)!;
    expect(completedUploadJob.tempZipPath).toBe(tempZipPathOnDisk);
    expect(existsSync(tempZipPathOnDisk)).toBe(true);

    // ------------------------------------------------------------------------
    // Auto Cleanup Verification: US Receiver sends COMPLETED -> Temp ZIP deleted automatically!
    // ------------------------------------------------------------------------
    await coord2.handleRealtimeWsEvent({
      type: 'TRANSFER_STATE_CHANGED',
      transferId: completedUploadJob.remoteTransferId!,
      userId: afterLogin.currentUser!.id,
      sourceDeviceId: deviceId,
      targetDeviceId: null,
      originalName: completedUploadJob.originalName,
      status: 'COMPLETED',
      errorCode: null,
      errorMessage: null,
      updatedAt: new Date().toISOString(),
    });

    const jobAfterUsCompleted = coord2.db.getJobById(jobId)!;
    expect(jobAfterUsCompleted.localStatus).toBe('COMPLETED');
    expect(jobAfterUsCompleted.tempCleaned).toBe(true);
    expect(existsSync(tempZipPathOnDisk)).toBe(false);
    // Original source folder remains completely untouched!
    expect(existsSync(join(productDir, 'raw_asset.bin'))).toBe(true);

    // ------------------------------------------------------------------------
    // 24h Deduplication (409 Conflict) -> Pause for Staff Decision -> Force Re-send
    // ------------------------------------------------------------------------
    // Enqueue a single raw file twice to verify deterministic SHA-256 409 Deduplication
    const singleFile = join(tempRoot, 'Catalog_2026.pdf');
    await writeFile(singleFile, randomBytes(45 * 1024));

    const firstPdfJobId = (await coord2.enqueueManualItem(singleFile))!;
    await waitForCondition(
      () => coord2.db.getJobById(firstPdfJobId)?.localStatus === 'READY_FOR_DOWNLOAD',
      6_000,
    );

    const dupPdfJobId = (await coord2.enqueueManualItem(singleFile))!;
    await waitForCondition(
      () =>
        coord2.db.getJobById(dupPdfJobId)?.localStatus === 'AWAITING_DEDUP_DECISION',
      6_000,
    );

    const pausedDupJob = coord2.db.getJobById(dupPdfJobId)!;
    expect(pausedDupJob.dedupConflict?.uploadedByUsername).toBe('nv_hung');
    expect(pausedDupJob.dedupConflict?.sourceDeviceName).toBe('PC-Hung-DaNang');

    // Staff clicks "Bắt buộc gửi lại" (FORCE_RESEND)
    await coord2.resolveDedupConflict(dupPdfJobId, 'FORCE_RESEND');
    await waitForCondition(
      () => coord2.db.getJobById(dupPdfJobId)?.localStatus === 'READY_FOR_DOWNLOAD',
      6_000,
    );

    await coord2.shutdown();
    expect(HEADER_DEVICE_ID).toBe('x-device-id');
    expect(HEADER_MACHINE_FINGERPRINT).toBe('x-machine-fingerprint');
  });
});
