import {
  HEADER_DEVICE_ID,
  HEADER_MACHINE_FINGERPRINT,
} from '@autofile/shared';
import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { createApp } from '../../../backend-api/src/app.js';
import type { R2StorageProvider } from '../../../backend-api/src/services/r2-storage.js';
import type { Env } from '../../../backend-api/src/types.js';
import { createTestTransferHubNamespace } from '../../../backend-api/src/__tests__/helpers/do-hub-harness.js';
import { createInMemoryD1 } from '../../../backend-api/src/__tests__/helpers/sqlite-d1.js';
import { AdminApiError } from '../core/admin-api.js';
import {
  AdminDashboardController,
  type AdminKvStorage,
} from '../core/admin-controller.js';

const TEST_JWT_SECRET = 'phase5-admin-dashboard-integration-jwt-secret-key-2026';

class MemoryAdminStorage implements AdminKvStorage {
  private readonly store = new Map<string, string>();
  getItem(key: string): string | null {
    return this.store.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.store.set(key, value);
  }
  removeItem(key: string): void {
    this.store.delete(key);
  }
}

describe('Phase 5 Admin Dashboard: 50-Staff Scale Management, Device RBAC, Realtime Transfers, Retry Notify, Force Cancel & Audit Logs', () => {
  it('manages 50 staff accounts, enforces ADMIN-only login, approves/revokes VN & US devices, filters duplicates/errors, triggers Retry Notify & Force Cancel, and inspects audit_logs', async () => {
    const { db: d1 } = createInMemoryD1();
    let env!: Env;
    const hub = createTestTransferHubNamespace(() => env);

    const abortedUploads: string[] = [];
    const r2Fake: R2StorageProvider = {
      async createMultipartUpload() {
        return { uploadId: `mpu_${randomBytes(5).toString('hex')}` };
      },
      async presignUploadParts({ partNumbers }) {
        return partNumbers.map((partNumber) => ({
          partNumber,
          uploadUrl: `https://r2.test/part-${partNumber}`,
          expiresInSeconds: 3600,
        }));
      },
      async completeMultipartUpload() {
        return { etag: '"done"' };
      },
      async abortMultipartUpload({ uploadId }) {
        abortedUploads.push(uploadId);
      },
      async presignDownloadUrl() {
        return { downloadUrl: 'https://r2.test/dl', expiresInSeconds: 3600 };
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

    const backendApp = createApp({ r2Storage: r2Fake });
    const customFetch: typeof fetch = (input, init) => {
      const urlStr =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      return backendApp.request(urlStr, init, env);
    };

    const controller = new AdminDashboardController({
      storage: new MemoryAdminStorage(),
      fetchImpl: customFetch,
      enableWebSocket: false,
    });

    // 1. Admin Login (Bootstrap)
    await controller.login({
      apiBaseUrl: 'http://control.local',
      username: 'admin',
      password: 'AdminPassword!2026',
    });
    expect(controller.getSnapshot().currentAdmin?.role).toBe('ADMIN');

    // 2. Provision all 50 Vietnam Staff Accounts (`nv_01` .. `nv_50`)
    for (let i = 1; i <= 50; i++) {
      const code = String(i).padStart(2, '0');
      await controller.createUser({
        username: `nv_${code}`,
        fullName: `Nhân Viên Việt Nam #${code}`,
        password: 'StaffPassword!2026',
        role: 'STAFF',
      });
    }

    await controller.refreshAllData();
    expect(controller.getSnapshot().users).toHaveLength(51); // 50 Staff + 1 Admin

    // Verify STAFF account is strictly blocked from logging into Admin Dashboard
    const staffAttemptCtrl = new AdminDashboardController({
      storage: new MemoryAdminStorage(),
      fetchImpl: customFetch,
      enableWebSocket: false,
    });
    await expect(
      staffAttemptCtrl.login({
        apiBaseUrl: 'http://control.local',
        username: 'nv_01',
        password: 'StaffPassword!2026',
      }),
    ).rejects.toThrow(AdminApiError);

    // Lock & reset password on nv_50
    const nv50 = controller
      .getSnapshot()
      .users.find((u) => u.username === 'nv_50')!;
    const lockedNv50 = await controller.updateUser(nv50.id, {
      isActive: false,
    });
    expect(lockedNv50.isActive).toBe(false);
    await controller.resetUserPassword(nv50.id, 'NewStaffPass!999');
    await controller.updateUser(nv50.id, { isActive: true });

    // 3. Register VN Staff Device & US Chrome Receiver -> Admin Approves Both
    const nv01LoginRes = await backendApp.request(
      'http://control.local/api/auth/login',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: 'nv_01',
          password: 'StaffPassword!2026',
        }),
      },
      env,
    );
    const nv01Token = (
      (await nv01LoginRes.json()) as { data: { accessToken: string } }
    ).data.accessToken;

    const fpVn01 = 'vn-win11-pc-nv01-fingerprint-123456';
    const fpUs01 = 'us-chrome-remote-shop-fingerprint-99';

    const regVnRes = await backendApp.request(
      'http://control.local/api/devices/register',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${nv01Token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          deviceName: 'PC-NV01-HCM',
          deviceType: 'UPLOADER_VN',
          machineFingerprint: fpVn01,
        }),
      },
      env,
    );
    const vnDevId = (
      (await regVnRes.json()) as { data: { device: { id: string } } }
    ).data.device.id;

    const adminToken = (
      await (
        await backendApp.request(
          'http://control.local/api/auth/login',
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              username: 'admin',
              password: 'AdminPassword!2026',
            }),
          },
          env,
        )
      ).json()
    ).data.accessToken as string;

    const regUsRes = await backendApp.request(
      'http://control.local/api/devices/register',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${adminToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          deviceName: 'US-Remote-Chrome-Shop',
          deviceType: 'RECEIVER_US',
          machineFingerprint: fpUs01,
          targetPath: 'D:\\Shop',
        }),
      },
      env,
    );
    const usDevId = (
      (await regUsRes.json()) as { data: { device: { id: string } } }
    ).data.device.id;

    await controller.refreshAllData();
    expect(
      controller.getSnapshot().devices.filter((d) => !d.isApproved),
    ).toHaveLength(2);

    await controller.setDeviceApproval(vnDevId, true);
    await controller.setDeviceApproval(usDevId, true);
    expect(
      controller.getSnapshot().devices.every((d) => d.isApproved),
    ).toBe(true);

    // Simulate realtime WebSocket DEVICE_PRESENCE_CHANGED from US Receiver
    controller.handleWsEvent({
      type: 'DEVICE_PRESENCE_CHANGED',
      deviceId: usDevId,
      deviceName: 'US-Remote-Chrome-Shop',
      deviceType: 'RECEIVER_US',
      isOnline: true,
      lastSeenAt: new Date().toISOString(),
      directoryPermissionGranted: true,
    });
    const usDevLive = controller
      .getSnapshot()
      .devices.find((d) => d.id === usDevId)!;
    expect(usDevLive.isOnline).toBe(true);
    expect(usDevLive.directoryPermissionGranted).toBe(true);

    // 4. Create Transfers (Failed ZIP-Slip, Duplicate SHA-256, and Stuck Upload)
    const sharedHash = 'a'.repeat(64);
    const secondHash = 'b'.repeat(64);

    // Transfer #1: Uploaded -> US reports FAILED (ZIP_SLIP_BLOCKED) -> Admin hits Retry Notify!
    const t1InitRes = await backendApp.request(
      'http://control.local/api/transfers/init',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${nv01Token}`,
          [HEADER_DEVICE_ID]: vnDevId,
          [HEADER_MACHINE_FINGERPRINT]: fpVn01,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          originalName: 'Product_Folder_A',
          isFolderZipped: true,
          fileSizeBytes: 2048,
          sha256Hash: sharedHash,
        }),
      },
      env,
    );
    const t1Id = (
      (await t1InitRes.json()) as { data: { transferId: string } }
    ).data.transferId;

    await backendApp.request(
      `http://control.local/api/transfers/${t1Id}/complete`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${nv01Token}`,
          [HEADER_DEVICE_ID]: vnDevId,
          [HEADER_MACHINE_FINGERPRINT]: fpVn01,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          parts: [{ partNumber: 1, etag: 'e1', sizeBytes: 2048 }],
        }),
      },
      env,
    );

    await backendApp.request(
      `http://control.local/api/transfers/${t1Id}/ack`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${adminToken}`,
          [HEADER_DEVICE_ID]: usDevId,
          [HEADER_MACHINE_FINGERPRINT]: fpUs01,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          status: 'FAILED',
          errorCode: 'ZIP_SLIP_BLOCKED',
          errorMessage: 'Blocked ../evil.bat',
        }),
      },
      env,
    );

    // Transfer #2: Forced duplicate of `sharedHash` left in UPLOADING -> Admin Force Cancels!
    const t2InitRes = await backendApp.request(
      'http://control.local/api/transfers/init',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${nv01Token}`,
          [HEADER_DEVICE_ID]: vnDevId,
          [HEADER_MACHINE_FINGERPRINT]: fpVn01,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          originalName: 'Product_Folder_A_Dup',
          isFolderZipped: true,
          fileSizeBytes: 2048,
          sha256Hash: sharedHash,
          forceDuplicate: true,
        }),
      },
      env,
    );
    const t2Data = (
      (await t2InitRes.json()) as {
        data: { transferId: string; r2UploadId: string };
      }
    ).data;

    // Transfer #3: Distinct clean hash
    await backendApp.request(
      'http://control.local/api/transfers/init',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${nv01Token}`,
          [HEADER_DEVICE_ID]: vnDevId,
          [HEADER_MACHINE_FINGERPRINT]: fpVn01,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          originalName: 'Clean_Unique_Item',
          isFolderZipped: false,
          fileSizeBytes: 1024,
          sha256Hash: secondHash,
        }),
      },
      env,
    );

    await controller.refreshAllData();

    // Test "onlyErrors" filter -> returns solely t1
    await controller.setTransferFilters({ onlyErrors: true });
    expect(controller.getSnapshot().transfers.map((t) => t.id)).toEqual([t1Id]);

    // Test "onlyDuplicates" filter -> returns t1 & t2 sharing `sharedHash`
    await controller.setTransferFilters({ onlyDuplicates: true });
    expect(controller.getSnapshot().transfers).toHaveLength(2);

    // Reset filters, execute Retry Notify on t1 and Force Cancel on t2
    await controller.setTransferFilters({});
    await controller.retryNotifyTransfer(t1Id);
    expect(
      controller.getSnapshot().transfers.find((t) => t.id === t1Id)?.status,
    ).toBe('READY_FOR_DOWNLOAD');

    await controller.forceCancelTransfer(t2Data.transferId);
    expect(
      controller
        .getSnapshot()
        .transfers.find((t) => t.id === t2Data.transferId)?.status,
    ).toBe('CANCELLED');
    expect(abortedUploads).toContain(t2Data.r2UploadId);

    // 5. Inspect Security Audit Logs filtered by SECURITY_ZIP_SLIP_BLOCKED
    await controller.setAuditFilters({ action: 'SECURITY_ZIP_SLIP_BLOCKED' });
    const secAudits = controller.getSnapshot().auditLogs;
    expect(secAudits).toHaveLength(1);
    expect(secAudits[0]!.transferId).toBe(t1Id);

    controller.shutdown();
  });
});
