import {
  HEADER_DEVICE_ID,
  HEADER_MACHINE_FINGERPRINT,
  type ApiErrorResponse,
  type ApiSuccessResponse,
} from '@autofile/shared';
import { beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../app.js';
import type { Env } from '../types.js';
import { writeAuditLog } from '../utils/audit.js';
import { hashPassword, verifyPassword } from '../utils/crypto.js';
import { signAccessToken, verifyAccessToken } from '../utils/jwt.js';
import { createInMemoryD1 } from './helpers/sqlite-d1.js';

const TEST_JWT_SECRET = 'phase1-unit-test-super-secret-jwt-key-at-least-32-chars';
const VALID_VN_FINGERPRINT = 'vn-pc-staff01-fingerprint-9876543210';

describe('Phase 1 Backend Foundation: Schema, Crypto, JWT & Device RBAC', () => {
  let env: Env;

  beforeEach(() => {
    const { db } = createInMemoryD1();
    env = {
      DB: db,
      TRANSFER_HUB: {} as DurableObjectNamespace,
      ALLOWED_ORIGINS: '*',
      R2_BUCKET_NAME: 'vn-us-autofile-transit',
      JWT_SECRET: TEST_JWT_SECRET,
    };
  });

  it('reports dbReady = true with all 5 required tables on GET /api/health', async () => {
    const app = createApp();
    const res = await app.request('/api/health', { method: 'GET' }, env);

    expect(res.status).toBe(200);
    expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(res.headers.get('X-Frame-Options')).toBe('DENY');
    expect(res.headers.get('X-Request-Id')).toBeTruthy();

    const body = (await res.json()) as ApiSuccessResponse<{
      dbReady: boolean;
      tables: string[];
    }>;
    expect(body.success).toBe(true);
    expect(body.data.dbReady).toBe(true);
    expect(body.data.tables).toEqual([
      'audit_logs',
      'devices',
      'transfer_parts',
      'transfers',
      'users',
    ]);
  });

  it('hashes and verifies passwords accurately via Web Crypto PBKDF2-SHA256 (100k iterations)', async () => {
    const hash = await hashPassword('VietNam@2026#Secure');
    expect(hash.startsWith('pbkdf2_sha256$100000$')).toBe(true);

    expect(await verifyPassword('VietNam@2026#Secure', hash)).toBe(true);
    expect(await verifyPassword('WrongPassword123', hash)).toBe(false);
    expect(await verifyPassword('VietNam@2026#Secure', 'malformed$hash')).toBe(false);
  });

  it('signs and verifies JWT access tokens and rejects tampered tokens', async () => {
    const token = await signAccessToken(
      {
        sub: 'usr_admin_01',
        username: 'admin',
        fullName: 'System Admin',
        role: 'ADMIN',
      },
      TEST_JWT_SECRET,
    );

    const claims = await verifyAccessToken(token, TEST_JWT_SECRET);
    expect(claims.sub).toBe('usr_admin_01');
    expect(claims.role).toBe('ADMIN');

    await expect(verifyAccessToken(`${token}tampered`, TEST_JWT_SECRET)).rejects.toThrow();
  });

  it('enforces requireAuth, immediate account deactivation (is_active=0), and ADMIN role gate', async () => {
    const app = createApp();
    const pwHash = await hashPassword('StaffPass!123');

    await env.DB.prepare(
      `INSERT INTO users (id, username, password_hash, full_name, role, is_active)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6)`,
    )
      .bind('usr_staff_01', 'nv_lan', pwHash, 'Nguyen Thi Lan', 'STAFF', 1)
      .run();

    const staffToken = await signAccessToken(
      {
        sub: 'usr_staff_01',
        username: 'nv_lan',
        fullName: 'Nguyen Thi Lan',
        role: 'STAFF',
      },
      TEST_JWT_SECRET,
    );

    // 1. Authenticated staff can access /api/auth/me
    const meRes = await app.request(
      '/api/auth/me',
      { headers: { Authorization: `Bearer ${staffToken}` } },
      env,
    );
    expect(meRes.status).toBe(200);

    // 2. Staff is blocked from ADMIN route /api/admin/ping
    const adminPingRes = await app.request(
      '/api/admin/ping',
      { headers: { Authorization: `Bearer ${staffToken}` } },
      env,
    );
    expect(adminPingRes.status).toBe(403);
    const adminErr = (await adminPingRes.json()) as ApiErrorResponse;
    expect(adminErr.error.code).toBe('FORBIDDEN_ROLE');

    // 3. Deactivating staff account in D1 immediately revokes active JWT
    await env.DB.prepare(`UPDATE users SET is_active = 0 WHERE id = ?1`)
      .bind('usr_staff_01')
      .run();

    const revokedRes = await app.request(
      '/api/auth/me',
      { headers: { Authorization: `Bearer ${staffToken}` } },
      env,
    );
    expect(revokedRes.status).toBe(403);
    const revokedErr = (await revokedRes.json()) as ApiErrorResponse;
    expect(revokedErr.error.code).toBe('ACCOUNT_DISABLED');
  });

  it('enforces Device RBAC: blocks unapproved or mismatched fingerprint devices and allows approved devices', async () => {
    const app = createApp();
    const pwHash = await hashPassword('StaffPass!123');

    await env.DB.prepare(
      `INSERT INTO users (id, username, password_hash, full_name, role, is_active)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6)`,
    )
      .bind('usr_staff_02', 'nv_minh', pwHash, 'Tran Van Minh', 'STAFF', 1)
      .run();

    await env.DB.prepare(
      `INSERT INTO devices (id, user_id, device_name, device_type, machine_fingerprint, is_approved)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6)`,
    )
      .bind('dev_vn_01', 'usr_staff_02', 'PC-Minh-Q7', 'UPLOADER_VN', VALID_VN_FINGERPRINT, 0)
      .run();

    const token = await signAccessToken(
      {
        sub: 'usr_staff_02',
        username: 'nv_minh',
        fullName: 'Tran Van Minh',
        role: 'STAFF',
      },
      TEST_JWT_SECRET,
    );

    // 1. Unapproved device (is_approved = 0) -> 403 DEVICE_PENDING_APPROVAL
    const pendingRes = await app.request(
      '/api/devices/verify-gate',
      {
        headers: {
          Authorization: `Bearer ${token}`,
          [HEADER_DEVICE_ID]: 'dev_vn_01',
          [HEADER_MACHINE_FINGERPRINT]: VALID_VN_FINGERPRINT,
        },
      },
      env,
    );
    expect(pendingRes.status).toBe(403);
    expect(((await pendingRes.json()) as ApiErrorResponse).error.code).toBe(
      'DEVICE_PENDING_APPROVAL',
    );

    // 2. Admin approves device -> is_approved = 1
    await env.DB.prepare(`UPDATE devices SET is_approved = 1 WHERE id = ?1`)
      .bind('dev_vn_01')
      .run();

    // 3. Spoofed fingerprint -> 403 DEVICE_FINGERPRINT_MISMATCH
    const spoofedRes = await app.request(
      '/api/devices/verify-gate',
      {
        headers: {
          Authorization: `Bearer ${token}`,
          [HEADER_DEVICE_ID]: 'dev_vn_01',
          [HEADER_MACHINE_FINGERPRINT]: 'spoofed-fingerprint-000000000000',
        },
      },
      env,
    );
    expect(spoofedRes.status).toBe(403);
    expect(((await spoofedRes.json()) as ApiErrorResponse).error.code).toBe(
      'DEVICE_FINGERPRINT_MISMATCH',
    );

    // 4. Valid approved device + matching fingerprint -> 200 OK
    const approvedRes = await app.request(
      '/api/devices/verify-gate',
      {
        headers: {
          Authorization: `Bearer ${token}`,
          [HEADER_DEVICE_ID]: 'dev_vn_01',
          [HEADER_MACHINE_FINGERPRINT]: VALID_VN_FINGERPRINT,
        },
      },
      env,
    );
    expect(approvedRes.status).toBe(200);

    // 5. Audit log writer stores structured JSON trail cleanly
    await writeAuditLog(env.DB, {
      action: 'DEVICE_APPROVED',
      userId: 'usr_staff_02',
      deviceId: 'dev_vn_01',
      metadata: { approvedBy: 'admin' },
    });

    const auditCount = await env.DB.prepare(`SELECT COUNT(*) AS cnt FROM audit_logs`).first<{
      cnt: number;
    }>();
    expect(auditCount?.cnt).toBe(1);
  });
});
