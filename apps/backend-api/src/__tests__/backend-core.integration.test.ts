import {
  HEADER_DEVICE_ID,
  HEADER_MACHINE_FINGERPRINT,
  MULTIPART_CHUNK_SIZE_BYTES,
  type ApiErrorResponse,
  type ApiSuccessResponse,
  type AuditLogDto,
  type CompletedPartDto,
  type DeviceDto,
  type DownloadTransferUrlResponseDto,
  type DuplicateTransferConflictDto,
  type InitTransferResponseDto,
  type LoginResponseDto,
  type PaginatedResult,
  type PresignPartsResponseDto,
  type TransferDto,
  type UserDto,
} from '@autofile/shared';
import { beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../app.js';
import {
  CloudflareR2S3Storage,
  type R2StorageProvider,
} from '../services/r2-storage.js';
import type { Env } from '../types.js';
import {
  MockLinkedWebSocket,
  createTestTransferHubNamespace,
  type TestHubHarness,
} from './helpers/do-hub-harness.js';
import { createInMemoryD1 } from './helpers/sqlite-d1.js';

const TEST_JWT_SECRET = 'phase2-integration-test-jwt-secret-key-at-least-32-bytes';
const FP_HOA_VN = 'vn-win11-staff-hoa-f8a92c11d4e70001';
const FP_TUAN_VN = 'vn-win11-staff-tuan-a1b2c3d4e5f60002';
const FP_US_CHROME = 'us-chrome-remote-shop-9988776655443322';
const SAMPLE_SHA256_A =
  '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08';
const SAMPLE_SHA256_B =
  '4b227777d4dd1fc61c6f884f48641d02b4d121d3fd328cb08b5531fcacdabf8a';

class FakeR2DataPlane implements R2StorageProvider {
  public readonly initiatedUploads = new Map<string, string>();
  public readonly completedUploads = new Map<string, CompletedPartDto[]>();
  public readonly abortedUploads: string[] = [];
  private readonly realSigner = new CloudflareR2S3Storage({
    accountId: '11223344556677889900aabbccddeeff',
    bucketName: 'vn-us-autofile-transit',
    accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
    secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
  });

  async createMultipartUpload(params: {
    objectKey: string;
  }): Promise<{ uploadId: string }> {
    const uploadId = `r2mpu_${crypto.randomUUID().replace(/-/g, '')}`;
    this.initiatedUploads.set(uploadId, params.objectKey);
    return { uploadId };
  }

  async presignUploadParts(params: {
    objectKey: string;
    uploadId: string;
    partNumbers: number[];
    expiresInSeconds?: number;
  }) {
    // Uses the REAL @aws-sdk/s3-request-presigner AWS SigV4 implementation
    return this.realSigner.presignUploadParts(params);
  }

  async completeMultipartUpload(params: {
    objectKey: string;
    uploadId: string;
    parts: CompletedPartDto[];
  }): Promise<{ etag: string | null }> {
    this.completedUploads.set(params.uploadId, params.parts);
    return { etag: '"completed-multipart-etag"' };
  }

  async abortMultipartUpload(params: {
    objectKey: string;
    uploadId: string;
  }): Promise<void> {
    this.abortedUploads.push(params.uploadId);
  }

  async presignDownloadUrl(params: {
    objectKey: string;
    downloadFileName: string;
    expiresInSeconds?: number;
  }) {
    // Uses the REAL @aws-sdk/s3-request-presigner AWS SigV4 implementation
    return this.realSigner.presignDownloadUrl(params);
  }
}

describe('Phase 2 Backend Core: End-to-End API, Multipart R2 Presigning, 24h Dedup & DO WebSocket Hub', () => {
  let env: Env;
  let hubHarness: TestHubHarness;
  let r2Fake: FakeR2DataPlane;

  beforeEach(() => {
    const { db } = createInMemoryD1();
    r2Fake = new FakeR2DataPlane();
    hubHarness = createTestTransferHubNamespace(() => env);

    env = {
      DB: db,
      TRANSFER_HUB: hubHarness.namespace,
      ALLOWED_ORIGINS: '*',
      R2_BUCKET_NAME: 'vn-us-autofile-transit',
      JWT_SECRET: TEST_JWT_SECRET,
      BOOTSTRAP_ADMIN_USERNAME: 'admin',
      BOOTSTRAP_ADMIN_PASSWORD: 'AdminBootstrapPassword!2026',
    };
  });

  it('generates genuine AWS SigV4 direct-to-R2 presigned PUT and GET URLs without proxying bytes', async () => {
    const r2 = new CloudflareR2S3Storage({
      accountId: 'acc1234567890cloudflare',
      bucketName: 'vn-us-autofile-transit',
      accessKeyId: 'r2-access-key-id-test',
      secretAccessKey: 'r2-secret-access-key-test-value',
    });

    const parts = await r2.presignUploadParts({
      objectKey: 'transit/2026-12-10/tr_01/ProductBatch.zip',
      uploadId: 'mpu_xyz_999',
      partNumbers: [1, 2, 3],
    });

    expect(parts).toHaveLength(3);
    const urlPart1 = new URL(parts[0]!.uploadUrl);
    expect(urlPart1.origin).toBe('https://acc1234567890cloudflare.r2.cloudflarestorage.com');
    expect(urlPart1.pathname).toContain('/vn-us-autofile-transit/transit/2026-12-10/tr_01/ProductBatch.zip');
    expect(urlPart1.searchParams.get('partNumber')).toBe('1');
    expect(urlPart1.searchParams.get('uploadId')).toBe('mpu_xyz_999');
    expect(urlPart1.searchParams.get('X-Amz-Algorithm')).toBe('AWS4-HMAC-SHA256');
    expect(urlPart1.searchParams.get('X-Amz-Signature')).toBeTruthy();

    const dl = await r2.presignDownloadUrl({
      objectKey: 'transit/2026-12-10/tr_01/ProductBatch.zip',
      downloadFileName: 'ProductBatch.zip',
    });
    const dlUrl = new URL(dl.downloadUrl);
    expect(dlUrl.origin).toBe('https://acc1234567890cloudflare.r2.cloudflarestorage.com');
    expect(dlUrl.searchParams.get('response-content-disposition')).toContain('ProductBatch.zip');
    expect(dlUrl.searchParams.get('X-Amz-Signature')).toBeTruthy();
  });

  it('executes full multi-user lifecycle: Auth, Staff/Device RBAC, DO WebSockets, Multipart, 409 Dedup, ZIP-Slip ACK, Retry Notify & Force Cancel', async () => {
    const app = createApp({ r2Storage: r2Fake });

    // ------------------------------------------------------------------------
    // 1. Bootstrap Admin Login & Staff Account Creation
    // ------------------------------------------------------------------------
    const adminLoginRes = await app.request(
      '/api/auth/login',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: 'admin',
          password: 'AdminBootstrapPassword!2026',
        }),
      },
      env,
    );
    expect(adminLoginRes.status).toBe(200);
    const adminLogin = ((await adminLoginRes.json()) as ApiSuccessResponse<LoginResponseDto>).data;
    const adminToken = adminLogin.accessToken;
    expect(adminLogin.user.role).toBe('ADMIN');

    // Admin cannot disable their own account
    const selfDisableRes = await app.request(
      `/api/users/${adminLogin.user.id}`,
      {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${adminToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ isActive: false }),
      },
      env,
    );
    expect(selfDisableRes.status).toBe(400);

    // Create 2 Vietnam Staff accounts (Hoa & Tuan)
    const createStaff = async (username: string, fullName: string) => {
      const res = await app.request(
        '/api/users',
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${adminToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            username,
            password: 'StaffPassword!2026',
            fullName,
            role: 'STAFF',
          }),
        },
        env,
      );
      expect(res.status).toBe(201);
      return ((await res.json()) as ApiSuccessResponse<{ user: UserDto }>).data.user;
    };

    const staffHoa = await createStaff('nv_hoa', 'Le Thi Hoa');
    const staffTuan = await createStaff('nv_tuan', 'Pham Minh Tuan');

    // Duplicate username returns 409
    const dupUserRes = await app.request(
      '/api/users',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${adminToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          username: 'nv_hoa',
          password: 'StaffPassword!2026',
          fullName: 'Duplicate Hoa',
          role: 'STAFF',
        }),
      },
      env,
    );
    expect(dupUserRes.status).toBe(409);

    const loginStaff = async (username: string) => {
      const res = await app.request(
        '/api/auth/login',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ username, password: 'StaffPassword!2026' }),
        },
        env,
      );
      expect(res.status).toBe(200);
      return ((await res.json()) as ApiSuccessResponse<LoginResponseDto>).data.accessToken;
    };

    const hoaToken = await loginStaff('nv_hoa');
    const tuanToken = await loginStaff('nv_tuan');

    // ------------------------------------------------------------------------
    // 2. Device Registration (VN Uploaders + US Chrome Receiver) & Admin Approval
    // ------------------------------------------------------------------------
    const registerDevice = async (
      token: string,
      payload: {
        deviceName: string;
        deviceType: 'UPLOADER_VN' | 'RECEIVER_US';
        machineFingerprint: string;
        targetPath?: string;
      },
    ) => {
      const res = await app.request(
        '/api/devices/register',
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(payload),
        },
        env,
      );
      expect(res.status).toBe(201);
      return ((await res.json()) as ApiSuccessResponse<{ device: DeviceDto }>).data.device;
    };

    const devHoa = await registerDevice(hoaToken, {
      deviceName: 'PC-Hoa-HCM',
      deviceType: 'UPLOADER_VN',
      machineFingerprint: FP_HOA_VN,
    });
    const devTuan = await registerDevice(tuanToken, {
      deviceName: 'PC-Tuan-HN',
      deviceType: 'UPLOADER_VN',
      machineFingerprint: FP_TUAN_VN,
    });
    const devUsReceiver = await registerDevice(adminToken, {
      deviceName: 'Chrome-US-Remote-Shop',
      deviceType: 'RECEIVER_US',
      machineFingerprint: FP_US_CHROME,
      targetPath: 'D:\\Shop',
    });

    expect(devHoa.isApproved).toBe(false);
    expect(devUsReceiver.isApproved).toBe(false);

    // Unapproved device cannot initiate transfer OR connect WebSocket
    const blockedInitRes = await app.request(
      '/api/transfers/init',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${hoaToken}`,
          [HEADER_DEVICE_ID]: devHoa.id,
          [HEADER_MACHINE_FINGERPRINT]: FP_HOA_VN,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          originalName: 'SKU_Batch_01',
          isFolderZipped: true,
          fileSizeBytes: 1024,
          sha256Hash: SAMPLE_SHA256_A,
        }),
      },
      env,
    );
    expect(blockedInitRes.status).toBe(403);

    const blockedWsRes = await app.request(
      `/api/ws?token=${encodeURIComponent(hoaToken)}&deviceId=${devHoa.id}&fingerprint=${FP_HOA_VN}`,
      { headers: { Upgrade: 'websocket' } },
      env,
    );
    expect(blockedWsRes.status).toBe(403);

    // Admin approves all 3 devices
    for (const dev of [devHoa, devTuan, devUsReceiver]) {
      const approveRes = await app.request(
        `/api/devices/${dev.id}/approval`,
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
      expect(approveRes.status).toBe(200);
    }

    // ------------------------------------------------------------------------
    // 3. Connect Realtime WebSocket Sessions (Admin, US Receiver, Staff Hoa, Staff Tuan)
    // ------------------------------------------------------------------------
    // Staff without deviceId is rejected
    const staffNoDevWs = await app.request(
      `/api/ws?token=${encodeURIComponent(hoaToken)}`,
      { headers: { Upgrade: 'websocket' } },
      env,
    );
    expect(staffNoDevWs.status).toBe(403);

    const connectWs = async (url: string): Promise<MockLinkedWebSocket> => {
      const res = (await app.request(
        url,
        { headers: { Upgrade: 'websocket' } },
        env,
      )) as Response & { webSocket?: MockLinkedWebSocket };
      expect(res.status).toBe(101);
      expect(res.webSocket).toBeDefined();
      return res.webSocket!;
    };

    const wsAdmin = await connectWs(`/api/ws?token=${encodeURIComponent(adminToken)}`);
    const wsUsReceiver = await connectWs(
      `/api/ws?token=${encodeURIComponent(adminToken)}&deviceId=${devUsReceiver.id}&fingerprint=${FP_US_CHROME}`,
    );
    const wsHoa = await connectWs(
      `/api/ws?token=${encodeURIComponent(hoaToken)}&deviceId=${devHoa.id}&fingerprint=${FP_HOA_VN}`,
    );
    const wsTuan = await connectWs(
      `/api/ws?token=${encodeURIComponent(tuanToken)}&deviceId=${devTuan.id}&fingerprint=${FP_TUAN_VN}`,
    );

    // Verify US Receiver connection marked `is_online = 1` in D1 and alerted Admin Dashboard
    const mineCheck = await app.request(
      '/api/devices/mine',
      { headers: { Authorization: `Bearer ${hoaToken}` } },
      env,
    );
    const mineData = (
      (await mineCheck.json()) as ApiSuccessResponse<{
        usReceivers: Array<{ id: string; isOnline: boolean }>;
      }>
    ).data;
    expect(mineData.usReceivers[0]?.isOnline).toBe(true);
    expect(
      wsAdmin.receivedMessages.some(
        (m) =>
          m.type === 'DEVICE_PRESENCE_CHANGED' &&
          m.deviceId === devUsReceiver.id &&
          m.isOnline === true,
      ),
    ).toBe(true);

    // Test 25s PING / PONG heartbeat on TransferHubDO
    const usServerSocket = hubHarness.getServerSocketForClient(wsUsReceiver) as unknown as WebSocket;
    await hubHarness.hubInstance.webSocketMessage(
      usServerSocket,
      JSON.stringify({ type: 'PING', sentAt: '2026-12-10T07:00:00.000Z' }),
    );
    expect(wsUsReceiver.receivedMessages.some((m) => m.type === 'PONG')).toBe(true);

    // ------------------------------------------------------------------------
    // 4. Multipart Upload Flow (20 MB = 3 chunks: 8MB + 8MB + 4MB)
    // ------------------------------------------------------------------------
    const totalFileBytes = 20 * 1024 * 1024;
    const initRes = await app.request(
      '/api/transfers/init',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${hoaToken}`,
          [HEADER_DEVICE_ID]: devHoa.id,
          [HEADER_MACHINE_FINGERPRINT]: FP_HOA_VN,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          originalName: 'Bo_Suu_Tap_Mua_Dong_2026',
          isFolderZipped: true,
          fileSizeBytes: totalFileBytes,
          sha256Hash: SAMPLE_SHA256_A,
        }),
      },
      env,
    );
    expect(initRes.status).toBe(201);
    const initData = ((await initRes.json()) as ApiSuccessResponse<InitTransferResponseDto>).data;
    expect(initData.totalParts).toBe(3);
    expect(initData.chunkSizeBytes).toBe(MULTIPART_CHUNK_SIZE_BYTES);

    // Presign all 3 parts
    const presignRes = await app.request(
      `/api/transfers/${initData.transferId}/presign-parts`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${hoaToken}`,
          [HEADER_DEVICE_ID]: devHoa.id,
          [HEADER_MACHINE_FINGERPRINT]: FP_HOA_VN,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ partNumbers: [1, 2, 3] }),
      },
      env,
    );
    expect(presignRes.status).toBe(200);
    const presignData = (
      (await presignRes.json()) as ApiSuccessResponse<PresignPartsResponseDto>
    ).data;
    expect(presignData.parts).toHaveLength(3);

    // Record part #1 checkpoint for crash-resume verification
    const checkpointRes = await app.request(
      `/api/transfers/${initData.transferId}/parts`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${hoaToken}`,
          [HEADER_DEVICE_ID]: devHoa.id,
          [HEADER_MACHINE_FINGERPRINT]: FP_HOA_VN,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          partNumber: 1,
          etag: 'etag-part-1',
          sizeBytes: 8 * 1024 * 1024,
        }),
      },
      env,
    );
    expect(checkpointRes.status).toBe(200);

    // Complete Multipart Upload
    const completeParts: CompletedPartDto[] = [
      { partNumber: 1, etag: 'etag-part-1', sizeBytes: 8 * 1024 * 1024 },
      { partNumber: 2, etag: 'etag-part-2', sizeBytes: 8 * 1024 * 1024 },
      { partNumber: 3, etag: 'etag-part-3', sizeBytes: 4 * 1024 * 1024 },
    ];
    const completeRes = await app.request(
      `/api/transfers/${initData.transferId}/complete`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${hoaToken}`,
          [HEADER_DEVICE_ID]: devHoa.id,
          [HEADER_MACHINE_FINGERPRINT]: FP_HOA_VN,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ parts: completeParts }),
      },
      env,
    );
    expect(completeRes.status).toBe(200);

    // Verify realtime WebSocket broadcasts:
    // - US Receiver received NEW_FILE_AVAILABLE
    expect(
      wsUsReceiver.receivedMessages.some(
        (m) => m.type === 'NEW_FILE_AVAILABLE' && m.transfer.id === initData.transferId,
      ),
    ).toBe(true);
    // - Staff Hoa received TRANSFER_STATE_CHANGED (READY_FOR_DOWNLOAD)
    expect(
      wsHoa.receivedMessages.some(
        (m) =>
          m.type === 'TRANSFER_STATE_CHANGED' &&
          m.transferId === initData.transferId &&
          m.status === 'READY_FOR_DOWNLOAD',
      ),
    ).toBe(true);
    // - Staff Tuan did NOT receive Staff Hoa's private transfer events!
    expect(
      wsTuan.receivedMessages.some(
        (m) =>
          m.type === 'TRANSFER_STATE_CHANGED' && m.transferId === initData.transferId,
      ),
    ).toBe(false);

    // ------------------------------------------------------------------------
    // 5. 24-Hour SHA-256 Deduplication (409 Conflict + Force Override + Cancel)
    // ------------------------------------------------------------------------
    const dedupRes = await app.request(
      '/api/transfers/init',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${tuanToken}`,
          [HEADER_DEVICE_ID]: devTuan.id,
          [HEADER_MACHINE_FINGERPRINT]: FP_TUAN_VN,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          originalName: 'Bo_Suu_Tap_Mua_Dong_Copy',
          isFolderZipped: true,
          fileSizeBytes: totalFileBytes,
          sha256Hash: SAMPLE_SHA256_A,
        }),
      },
      env,
    );
    expect(dedupRes.status).toBe(409);
    const dedupErr = (await dedupRes.json()) as ApiErrorResponse<DuplicateTransferConflictDto>;
    expect(dedupErr.error.code).toBe('DUPLICATE_FILE_24H');
    expect(dedupErr.error.details?.uploadedByUsername).toBe('nv_hoa');
    expect(dedupErr.error.details?.sourceDeviceName).toBe('PC-Hoa-HCM');

    // Tuan explicitly forces duplicate re-send
    const forcedRes = await app.request(
      '/api/transfers/init',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${tuanToken}`,
          [HEADER_DEVICE_ID]: devTuan.id,
          [HEADER_MACHINE_FINGERPRINT]: FP_TUAN_VN,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          originalName: 'Bo_Suu_Tap_Mua_Dong_Forced',
          isFolderZipped: true,
          fileSizeBytes: 5 * 1024 * 1024,
          sha256Hash: SAMPLE_SHA256_A,
          forceDuplicate: true,
        }),
      },
      env,
    );
    expect(forcedRes.status).toBe(201);
    const forcedTransfer = (
      (await forcedRes.json()) as ApiSuccessResponse<InitTransferResponseDto>
    ).data;

    // Admin Force Cancels Tuan's in-progress upload -> aborts R2 Multipart upload
    const forceCancelRes = await app.request(
      `/api/transfers/${forcedTransfer.transferId}/cancel`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminToken}` },
      },
      env,
    );
    expect(forceCancelRes.status).toBe(200);
    expect(r2Fake.abortedUploads).toContain(forcedTransfer.r2UploadId);

    // ------------------------------------------------------------------------
    // 6. US Web Receiver Queue, Presigned GET, COMPLETED ACK & ZIP-Slip Security Flow
    // ------------------------------------------------------------------------
    const queueRes = await app.request(
      '/api/transfers/receiver/queue',
      {
        headers: {
          Authorization: `Bearer ${adminToken}`,
          [HEADER_DEVICE_ID]: devUsReceiver.id,
          [HEADER_MACHINE_FINGERPRINT]: FP_US_CHROME,
        },
      },
      env,
    );
    expect(queueRes.status).toBe(200);
    const queueItems = (
      (await queueRes.json()) as ApiSuccessResponse<{ queue: TransferDto[] }>
    ).data.queue;
    expect(queueItems.map((q) => q.id)).toContain(initData.transferId);

    const dlUrlRes = await app.request(
      `/api/transfers/${initData.transferId}/download-url`,
      {
        headers: {
          Authorization: `Bearer ${adminToken}`,
          [HEADER_DEVICE_ID]: devUsReceiver.id,
          [HEADER_MACHINE_FINGERPRINT]: FP_US_CHROME,
        },
      },
      env,
    );
    expect(dlUrlRes.status).toBe(200);
    const dlInfo = (
      (await dlUrlRes.json()) as ApiSuccessResponse<DownloadTransferUrlResponseDto>
    ).data;
    expect(dlInfo.sha256Hash).toBe(SAMPLE_SHA256_A);
    expect(dlInfo.downloadUrl).toContain('X-Amz-Signature=');

    // US Receiver reports DOWNLOADING -> EXTRACTING -> COMPLETED
    for (const status of ['DOWNLOADING', 'EXTRACTING', 'COMPLETED'] as const) {
      const ackRes = await app.request(
        `/api/transfers/${initData.transferId}/ack`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${adminToken}`,
            [HEADER_DEVICE_ID]: devUsReceiver.id,
            [HEADER_MACHINE_FINGERPRINT]: FP_US_CHROME,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ status }),
        },
        env,
      );
      expect(ackRes.status).toBe(200);
    }

    // Staff Hoa receives COMPLETED event over WebSocket (triggering local temp ZIP cleanup!)
    expect(
      wsHoa.receivedMessages.some(
        (m) =>
          m.type === 'TRANSFER_STATE_CHANGED' &&
          m.transferId === initData.transferId &&
          m.status === 'COMPLETED',
      ),
    ).toBe(true);

    // Test second transfer hitting ZIP_SLIP_BLOCKED on US Receiver + Admin Retry Notify
    const secondInitRes = await app.request(
      '/api/transfers/init',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${hoaToken}`,
          [HEADER_DEVICE_ID]: devHoa.id,
          [HEADER_MACHINE_FINGERPRINT]: FP_HOA_VN,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          originalName: 'Suspicious_Archive',
          isFolderZipped: true,
          fileSizeBytes: 1024 * 1024,
          sha256Hash: SAMPLE_SHA256_B,
        }),
      },
      env,
    );
    const secondInit = (
      (await secondInitRes.json()) as ApiSuccessResponse<InitTransferResponseDto>
    ).data;

    await app.request(
      `/api/transfers/${secondInit.transferId}/complete`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${hoaToken}`,
          [HEADER_DEVICE_ID]: devHoa.id,
          [HEADER_MACHINE_FINGERPRINT]: FP_HOA_VN,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          parts: [{ partNumber: 1, etag: 'etag-single', sizeBytes: 1024 * 1024 }],
        }),
      },
      env,
    );

    const zipSlipAckRes = await app.request(
      `/api/transfers/${secondInit.transferId}/ack`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${adminToken}`,
          [HEADER_DEVICE_ID]: devUsReceiver.id,
          [HEADER_MACHINE_FINGERPRINT]: FP_US_CHROME,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          status: 'FAILED',
          errorCode: 'ZIP_SLIP_BLOCKED',
          errorMessage: 'Blocked entry "../../Windows/evil.dll"',
        }),
      },
      env,
    );
    expect(zipSlipAckRes.status).toBe(200);

    // Admin triggers Retry Notify
    const retryRes = await app.request(
      `/api/transfers/${secondInit.transferId}/retry-notify`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminToken}` },
      },
      env,
    );
    expect(retryRes.status).toBe(200);
    expect(
      wsUsReceiver.receivedMessages.some(
        (m) =>
          m.type === 'NEW_FILE_AVAILABLE' &&
          m.transfer.id === secondInit.transferId &&
          m.isRetryNotify === true,
      ),
    ).toBe(true);

    // ------------------------------------------------------------------------
    // 7. Disconnect US Receiver WebSocket -> Marks Offline in D1 & Alerts Admin
    // ------------------------------------------------------------------------
    await hubHarness.hubInstance.webSocketClose(
      usServerSocket,
      1000,
      'Chrome tab closed',
      true,
    );

    const afterCloseDevices = await app.request(
      '/api/devices?deviceType=RECEIVER_US',
      { headers: { Authorization: `Bearer ${adminToken}` } },
      env,
    );
    const usDeviceAfterClose = (
      (await afterCloseDevices.json()) as ApiSuccessResponse<{ devices: DeviceDto[] }>
    ).data.devices[0]!;
    expect(usDeviceAfterClose.isOnline).toBe(false);

    // ------------------------------------------------------------------------
    // 8. Audit Logs Query Verification
    // ------------------------------------------------------------------------
    const auditRes = await app.request(
      '/api/audit-logs?pageSize=100',
      { headers: { Authorization: `Bearer ${adminToken}` } },
      env,
    );
    expect(auditRes.status).toBe(200);
    const auditActions = (
      (await auditRes.json()) as ApiSuccessResponse<PaginatedResult<AuditLogDto>>
    ).data.items.map((a) => a.action);

    expect(auditActions).toContain('TRANSFER_DEDUP_BLOCKED');
    expect(auditActions).toContain('TRANSFER_DEDUP_FORCED');
    expect(auditActions).toContain('TRANSFER_FORCE_CANCELLED');
    expect(auditActions).toContain('TRANSFER_COMPLETED');
    expect(auditActions).toContain('SECURITY_ZIP_SLIP_BLOCKED');
    expect(auditActions).toContain('TRANSFER_RETRY_NOTIFY');
    expect(auditActions).toContain('DEVICE_ONLINE');
    expect(auditActions).toContain('DEVICE_OFFLINE');

    // ------------------------------------------------------------------------
    // 9. Account Lockout Immediately Revokes Active WebSocket Session
    // ------------------------------------------------------------------------
    expect(wsTuan.readyState).toBe(1);
    const lockTuanRes = await app.request(
      `/api/users/${staffTuan.id}`,
      {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${adminToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ isActive: false }),
      },
      env,
    );
    expect(lockTuanRes.status).toBe(200);
    expect(wsTuan.readyState).toBe(3);
    expect(
      wsTuan.receivedMessages.some(
        (m) => m.type === 'ERROR_NOTICE' && m.code === 'SESSION_REVOKED',
      ),
    ).toBe(true);
    expect(staffHoa.username).toBe('nv_hoa');
  });
});
