import {
  DEVICE_TYPES,
  isValidMachineFingerprint,
  type DeviceDto,
  type DeviceType,
  type RegisterDeviceRequestDto,
  type UpdateDeviceApprovalRequestDto,
} from '@autofile/shared';
import { Hono } from 'hono';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { broadcastHubEvent, disconnectRevokedPeer } from '../services/hub-client.js';
import type { AppEnv } from '../types.js';
import { writeAuditLog } from '../utils/audit.js';
import { AppHttpError, jsonOk } from '../utils/http.js';

interface DbDeviceJoinedRow {
  id: string;
  user_id: string;
  username?: string;
  user_full_name?: string;
  device_name: string;
  device_type: DeviceType;
  machine_fingerprint: string;
  target_path: string | null;
  is_approved: number;
  is_online: number;
  last_seen_at: string | null;
  created_at: string;
}

function mapDbDeviceToDto(row: DbDeviceJoinedRow): DeviceDto {
  return {
    id: row.id,
    userId: row.user_id,
    ...(row.username !== undefined ? { username: row.username } : {}),
    ...(row.user_full_name !== undefined ? { userFullName: row.user_full_name } : {}),
    deviceName: row.device_name,
    deviceType: row.device_type,
    machineFingerprint: row.machine_fingerprint,
    targetPath: row.target_path,
    isApproved: row.is_approved === 1,
    isOnline: row.is_online === 1,
    lastSeenAt: row.last_seen_at,
    createdAt: row.created_at,
  };
}

export function createDeviceRoutes(): Hono<AppEnv> {
  const router = new Hono<AppEnv>();

  router.use('*', requireAuth);

  // POST /api/devices/register - Register or refresh VN Uploader / US Web Receiver device
  router.post('/register', async (c) => {
    const authUser = c.get('authUser');
    let body: Partial<RegisterDeviceRequestDto>;
    try {
      body = (await c.req.json()) as Partial<RegisterDeviceRequestDto>;
    } catch {
      throw new AppHttpError(400, 'INVALID_JSON', 'Request body must be valid JSON.');
    }

    const deviceName = typeof body.deviceName === 'string' ? body.deviceName.trim() : '';
    const deviceType = body.deviceType;
    const machineFingerprint =
      typeof body.machineFingerprint === 'string' ? body.machineFingerprint.trim() : '';
    const targetPath =
      typeof body.targetPath === 'string' && body.targetPath.trim().length > 0
        ? body.targetPath.trim()
        : null;

    if (!deviceName || deviceName.length > 100) {
      throw new AppHttpError(
        400,
        'INVALID_DEVICE_NAME',
        'deviceName is required (max 100 characters).',
      );
    }

    if (!deviceType || !(DEVICE_TYPES as readonly string[]).includes(deviceType)) {
      throw new AppHttpError(
        400,
        'INVALID_DEVICE_TYPE',
        'deviceType must be UPLOADER_VN or RECEIVER_US.',
      );
    }

    if (!isValidMachineFingerprint(machineFingerprint)) {
      throw new AppHttpError(
        400,
        'INVALID_MACHINE_FINGERPRINT',
        'machineFingerprint must be 16-128 characters [a-zA-Z0-9._:-].',
      );
    }

    const nowIso = new Date().toISOString();

    const existing = await c.env.DB.prepare(
      `SELECT id, user_id, device_name, device_type, machine_fingerprint, target_path,
              is_approved, is_online, last_seen_at, created_at
       FROM devices
       WHERE user_id = ?1 AND machine_fingerprint = ?2 AND device_type = ?3
       LIMIT 1`,
    )
      .bind(authUser.id, machineFingerprint, deviceType)
      .first<DbDeviceJoinedRow>();

    if (existing) {
      const nextTargetPath = targetPath ?? existing.target_path;
      await c.env.DB.prepare(
        `UPDATE devices
         SET device_name = ?1, target_path = ?2, last_seen_at = ?3
         WHERE id = ?4`,
      )
        .bind(deviceName, nextTargetPath, nowIso, existing.id)
        .run();

      return jsonOk(c, {
        device: mapDbDeviceToDto({
          ...existing,
          device_name: deviceName,
          target_path: nextTargetPath,
          last_seen_at: nowIso,
        }),
        alreadyRegistered: true,
      });
    }

    const id = `dev_${crypto.randomUUID().replace(/-/g, '')}`;
    await c.env.DB.prepare(
      `INSERT INTO devices (
         id, user_id, device_name, device_type, machine_fingerprint,
         target_path, is_approved, is_online, last_seen_at, created_at
       )
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, 0, 0, ?7, ?7)`,
    )
      .bind(id, authUser.id, deviceName, deviceType, machineFingerprint, targetPath, nowIso)
      .run();

    await writeAuditLog(c.env.DB, {
      action: 'DEVICE_REGISTERED',
      userId: authUser.id,
      deviceId: id,
      metadata: { deviceName, deviceType, targetPath },
    });

    const created: DbDeviceJoinedRow = {
      id,
      user_id: authUser.id,
      username: authUser.username,
      user_full_name: authUser.fullName,
      device_name: deviceName,
      device_type: deviceType,
      machine_fingerprint: machineFingerprint,
      target_path: targetPath,
      is_approved: 0,
      is_online: 0,
      last_seen_at: nowIso,
      created_at: nowIso,
    };

    return jsonOk(
      c,
      {
        device: mapDbDeviceToDto(created),
        alreadyRegistered: false,
      },
      201,
    );
  });

  // GET /api/devices/mine - Current user's devices + US Receiver online summary
  router.get('/mine', async (c) => {
    const authUser = c.get('authUser');

    const myRows = await c.env.DB.prepare(
      `SELECT id, user_id, device_name, device_type, machine_fingerprint, target_path,
              is_approved, is_online, last_seen_at, created_at
       FROM devices
       WHERE user_id = ?1
       ORDER BY created_at DESC`,
    )
      .bind(authUser.id)
      .all<DbDeviceJoinedRow>();

    const usReceivers = await c.env.DB.prepare(
      `SELECT id, device_name, target_path, is_online, last_seen_at
       FROM devices
       WHERE device_type = 'RECEIVER_US' AND is_approved = 1
       ORDER BY is_online DESC, last_seen_at DESC`,
    ).all<{
      id: string;
      device_name: string;
      target_path: string | null;
      is_online: number;
      last_seen_at: string | null;
    }>();

    return jsonOk(c, {
      myDevices: (myRows.results ?? []).map(mapDbDeviceToDto),
      usReceivers: (usReceivers.results ?? []).map((r) => ({
        id: r.id,
        deviceName: r.device_name,
        targetPath: r.target_path,
        isOnline: r.is_online === 1,
        lastSeenAt: r.last_seen_at,
      })),
    });
  });

  // GET /api/devices - Admin device inventory across all 50 VN staff + US Receiver
  router.get('/', requireRole('ADMIN'), async (c) => {
    const deviceType = c.req.query('deviceType');
    const isApproved = c.req.query('isApproved');
    const isOnline = c.req.query('isOnline');

    const whereClauses: string[] = [];
    const params: unknown[] = [];

    if (deviceType && (DEVICE_TYPES as readonly string[]).includes(deviceType)) {
      whereClauses.push(`d.device_type = ?`);
      params.push(deviceType);
    }
    if (isApproved === 'true' || isApproved === 'false') {
      whereClauses.push(`d.is_approved = ?`);
      params.push(isApproved === 'true' ? 1 : 0);
    }
    if (isOnline === 'true' || isOnline === 'false') {
      whereClauses.push(`d.is_online = ?`);
      params.push(isOnline === 'true' ? 1 : 0);
    }

    const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';

    const rows = await c.env.DB.prepare(
      `SELECT d.id, d.user_id, u.username, u.full_name AS user_full_name,
              d.device_name, d.device_type, d.machine_fingerprint, d.target_path,
              d.is_approved, d.is_online, d.last_seen_at, d.created_at
       FROM devices d
       JOIN users u ON u.id = d.user_id
       ${whereSql}
       ORDER BY d.is_approved ASC, d.device_type DESC, d.created_at DESC`,
    )
      .bind(...params)
      .all<DbDeviceJoinedRow>();

    return jsonOk(c, {
      devices: (rows.results ?? []).map(mapDbDeviceToDto),
    });
  });

  // PATCH /api/devices/:id/approval - Admin approves or revokes device
  router.patch('/:id/approval', requireRole('ADMIN'), async (c) => {
    const adminUser = c.get('authUser');
    const deviceId = c.req.param('id');

    let body: Partial<UpdateDeviceApprovalRequestDto>;
    try {
      body = (await c.req.json()) as Partial<UpdateDeviceApprovalRequestDto>;
    } catch {
      throw new AppHttpError(400, 'INVALID_JSON', 'Request body must be valid JSON.');
    }

    if (typeof body.isApproved !== 'boolean') {
      throw new AppHttpError(
        400,
        'VALIDATION_ERROR',
        'Boolean field "isApproved" is required.',
      );
    }

    const existing = await c.env.DB.prepare(
      `SELECT d.id, d.user_id, u.username, u.full_name AS user_full_name,
              d.device_name, d.device_type, d.machine_fingerprint, d.target_path,
              d.is_approved, d.is_online, d.last_seen_at, d.created_at
       FROM devices d
       JOIN users u ON u.id = d.user_id
       WHERE d.id = ?1
       LIMIT 1`,
    )
      .bind(deviceId)
      .first<DbDeviceJoinedRow>();

    if (!existing) {
      throw new AppHttpError(404, 'DEVICE_NOT_FOUND', 'Device record does not exist.');
    }

    const nextApproved = body.isApproved ? 1 : 0;
    const nextTargetPath =
      body.targetPath !== undefined ? body.targetPath : existing.target_path;
    const nextOnline = nextApproved === 0 ? 0 : existing.is_online;

    await c.env.DB.prepare(
      `UPDATE devices
       SET is_approved = ?1, target_path = ?2, is_online = ?3
       WHERE id = ?4`,
    )
      .bind(nextApproved, nextTargetPath, nextOnline, deviceId)
      .run();

    await writeAuditLog(c.env.DB, {
      action: body.isApproved ? 'DEVICE_APPROVED' : 'DEVICE_REVOKED',
      userId: adminUser.id,
      deviceId,
      metadata: {
        ownerUserId: existing.user_id,
        deviceName: existing.device_name,
        deviceType: existing.device_type,
      },
    });

    if (!body.isApproved) {
      await disconnectRevokedPeer(c.env, {
        deviceId,
        reason: 'Device approval revoked by Administrator.',
      });

      if (existing.is_online === 1) {
        await broadcastHubEvent(c.env, {
          event: {
            type: 'DEVICE_PRESENCE_CHANGED',
            deviceId,
            deviceName: existing.device_name,
            deviceType: existing.device_type,
            isOnline: false,
            lastSeenAt: new Date().toISOString(),
          },
        });
      }
    }

    return jsonOk(c, {
      device: mapDbDeviceToDto({
        ...existing,
        is_approved: nextApproved,
        target_path: nextTargetPath,
        is_online: nextOnline,
      }),
    });
  });

  return router;
}
