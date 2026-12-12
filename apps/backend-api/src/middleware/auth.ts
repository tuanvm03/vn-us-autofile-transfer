import {
  HEADER_DEVICE_ID,
  HEADER_MACHINE_FINGERPRINT,
  isValidMachineFingerprint,
  type DeviceType,
  type UserRole,
} from '@autofile/shared';
import { createMiddleware } from 'hono/factory';
import type { AppEnv } from '../types.js';
import { AppHttpError } from '../utils/http.js';
import { verifyAccessToken } from '../utils/jwt.js';

interface DbUserRow {
  id: string;
  username: string;
  full_name: string;
  role: UserRole;
  is_active: number;
}

interface DbDeviceRow {
  id: string;
  user_id: string;
  device_name: string;
  device_type: DeviceType;
  machine_fingerprint: string;
  target_path: string | null;
  is_approved: number;
}

function extractBearerToken(authHeader: string | undefined, queryToken?: string): string {
  if (authHeader && authHeader.startsWith('Bearer ')) {
    const token = authHeader.slice('Bearer '.length).trim();
    if (token) {
      return token;
    }
  }
  if (queryToken && queryToken.trim().length > 0) {
    return queryToken.trim();
  }
  throw new AppHttpError(401, 'MISSING_AUTH_TOKEN', 'Authorization Bearer token is required.');
}

/**
 * Verifies JWT signature & claims AND checks D1 `users.is_active = 1` in real time
 * so locking any of the 50 staff accounts takes immediate effect.
 */
export const requireAuth = createMiddleware<AppEnv>(async (c, next) => {
  const isWebSocketUpgrade = c.req.header('Upgrade')?.toLowerCase() === 'websocket';
  const token = extractBearerToken(
    c.req.header('Authorization'),
    isWebSocketUpgrade ? c.req.query('token') : undefined,
  );

  const claims = await verifyAccessToken(token, c.env.JWT_SECRET);

  const userRow = await c.env.DB.prepare(
    `SELECT id, username, full_name, role, is_active
     FROM users
     WHERE id = ?1
     LIMIT 1`,
  )
    .bind(claims.sub)
    .first<DbUserRow>();

  if (!userRow) {
    throw new AppHttpError(401, 'USER_NOT_FOUND', 'Authenticated user account no longer exists.');
  }

  if (userRow.is_active !== 1) {
    throw new AppHttpError(
      403,
      'ACCOUNT_DISABLED',
      'Your account has been deactivated by an Administrator.',
    );
  }

  c.set('authUser', {
    id: userRow.id,
    username: userRow.username,
    fullName: userRow.full_name,
    role: userRow.role,
  });

  await next();
});

/**
 * Enforces Role-Based Access Control (`ADMIN` vs `STAFF`).
 * Must be chained after `requireAuth`.
 */
export function requireRole(...allowedRoles: UserRole[]) {
  return createMiddleware<AppEnv>(async (c, next) => {
    const authUser = c.get('authUser');
    if (!authUser) {
      throw new AppHttpError(401, 'UNAUTHENTICATED', 'Authentication is required.');
    }

    if (!allowedRoles.includes(authUser.role)) {
      throw new AppHttpError(
        403,
        'FORBIDDEN_ROLE',
        `Access denied. Required role: ${allowedRoles.join(' or ')}.`,
      );
    }

    await next();
  });
}

/**
 * Enforces Device-level RBAC (`is_approved = 1` + matching `machine_fingerprint`).
 * Prevents any unapproved Vietnam PC or US Chrome Browser from initiating uploads or downloads.
 */
export function requireApprovedDevice(expectedType?: DeviceType) {
  return createMiddleware<AppEnv>(async (c, next) => {
    const authUser = c.get('authUser');
    if (!authUser) {
      throw new AppHttpError(401, 'UNAUTHENTICATED', 'Authentication is required.');
    }

    const deviceId = (c.req.header(HEADER_DEVICE_ID) ?? c.req.query('deviceId') ?? '').trim();
    const fingerprint = (
      c.req.header(HEADER_MACHINE_FINGERPRINT) ??
      c.req.query('fingerprint') ??
      ''
    ).trim();

    if (!deviceId || !fingerprint) {
      throw new AppHttpError(
        400,
        'MISSING_DEVICE_HEADERS',
        `Headers "${HEADER_DEVICE_ID}" and "${HEADER_MACHINE_FINGERPRINT}" are required.`,
      );
    }

    if (!isValidMachineFingerprint(fingerprint)) {
      throw new AppHttpError(
        400,
        'INVALID_MACHINE_FINGERPRINT',
        'Machine fingerprint format is invalid.',
      );
    }

    const deviceRow = await c.env.DB.prepare(
      `SELECT id, user_id, device_name, device_type, machine_fingerprint, target_path, is_approved
       FROM devices
       WHERE id = ?1
       LIMIT 1`,
    )
      .bind(deviceId)
      .first<DbDeviceRow>();

    if (!deviceRow) {
      throw new AppHttpError(
        403,
        'DEVICE_NOT_REGISTERED',
        'This device is not registered in the system.',
      );
    }

    if (deviceRow.machine_fingerprint !== fingerprint) {
      throw new AppHttpError(
        403,
        'DEVICE_FINGERPRINT_MISMATCH',
        'Device fingerprint does not match registered hardware signature.',
      );
    }

    // Staff can only operate their own registered device; Admin may operate shared US receiver devices
    if (deviceRow.user_id !== authUser.id && authUser.role !== 'ADMIN') {
      throw new AppHttpError(
        403,
        'DEVICE_OWNERSHIP_MISMATCH',
        'This device belongs to a different user account.',
      );
    }

    if (expectedType && deviceRow.device_type !== expectedType) {
      throw new AppHttpError(
        403,
        'INVALID_DEVICE_TYPE',
        `Endpoint requires an approved ${expectedType} device.`,
      );
    }

    if (deviceRow.is_approved !== 1) {
      throw new AppHttpError(
        403,
        'DEVICE_PENDING_APPROVAL',
        'This device is awaiting Administrator approval before transferring files.',
      );
    }

    const nowIso = new Date().toISOString();
    await c.env.DB.prepare(`UPDATE devices SET last_seen_at = ?1 WHERE id = ?2`)
      .bind(nowIso, deviceRow.id)
      .run();

    c.set('approvedDevice', {
      id: deviceRow.id,
      userId: deviceRow.user_id,
      deviceName: deviceRow.device_name,
      deviceType: deviceRow.device_type,
      machineFingerprint: deviceRow.machine_fingerprint,
      targetPath: deviceRow.target_path,
      isApproved: true,
    });

    await next();
  });
}
