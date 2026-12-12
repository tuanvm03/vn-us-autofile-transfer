import {
  HEADER_DEVICE_ID,
  HEADER_MACHINE_FINGERPRINT,
  isValidMachineFingerprint,
  type DeviceType,
} from '@autofile/shared';
import { Hono } from 'hono';
import { requireAuth } from '../middleware/auth.js';
import { GLOBAL_HUB_NAME } from '../services/hub-client.js';
import type { AppEnv } from '../types.js';
import { AppHttpError } from '../utils/http.js';

interface DbWsDeviceRow {
  id: string;
  user_id: string;
  device_name: string;
  device_type: DeviceType;
  machine_fingerprint: string;
  is_approved: number;
}

export function createWsRoutes(): Hono<AppEnv> {
  const router = new Hono<AppEnv>();

  // GET /api/ws?token=<JWT>&deviceId=<id>&fingerprint=<fp>
  router.get('/', requireAuth, async (c) => {
    if (c.req.header('Upgrade')?.toLowerCase() !== 'websocket') {
      throw new AppHttpError(
        426,
        'WEBSOCKET_UPGRADE_REQUIRED',
        'Expected HTTP Upgrade: websocket header.',
      );
    }

    const authUser = c.get('authUser');
    const deviceId = (
      c.req.header(HEADER_DEVICE_ID) ??
      c.req.query('deviceId') ??
      ''
    ).trim();
    const fingerprint = (
      c.req.header(HEADER_MACHINE_FINGERPRINT) ??
      c.req.query('fingerprint') ??
      ''
    ).trim();

    let verifiedDevice: DbWsDeviceRow | null = null;

    if (deviceId || fingerprint) {
      if (!deviceId || !isValidMachineFingerprint(fingerprint)) {
        throw new AppHttpError(
          400,
          'INVALID_DEVICE_CREDENTIALS',
          'Valid deviceId and machine fingerprint are required for device WebSocket session.',
        );
      }

      const row = await c.env.DB.prepare(
        `SELECT id, user_id, device_name, device_type, machine_fingerprint, is_approved
         FROM devices
         WHERE id = ?1
         LIMIT 1`,
      )
        .bind(deviceId)
        .first<DbWsDeviceRow>();

      if (!row) {
        throw new AppHttpError(403, 'DEVICE_NOT_REGISTERED', 'Device is not registered.');
      }

      if (row.machine_fingerprint !== fingerprint) {
        throw new AppHttpError(
          403,
          'DEVICE_FINGERPRINT_MISMATCH',
          'Device machine fingerprint mismatch.',
        );
      }

      if (row.user_id !== authUser.id && authUser.role !== 'ADMIN') {
        throw new AppHttpError(
          403,
          'DEVICE_OWNERSHIP_MISMATCH',
          'Device belongs to another user account.',
        );
      }

      if (row.is_approved !== 1) {
        throw new AppHttpError(
          403,
          'DEVICE_PENDING_APPROVAL',
          'Device must be approved by Administrator before connecting to Realtime Hub.',
        );
      }

      verifiedDevice = row;
    } else if (authUser.role !== 'ADMIN') {
      // Staff must always connect through an approved device; only Admin Dashboard can connect device-less
      throw new AppHttpError(
        403,
        'DEVICE_REQUIRED_FOR_STAFF',
        'Staff WebSocket connections must specify an approved deviceId and fingerprint.',
      );
    }

    const headers = new Headers(c.req.raw.headers);
    headers.set('x-hub-user-id', authUser.id);
    headers.set('x-hub-username', authUser.username);
    headers.set('x-hub-role', authUser.role);

    if (verifiedDevice) {
      headers.set('x-hub-device-id', verifiedDevice.id);
      headers.set('x-hub-device-name', verifiedDevice.device_name);
      headers.set('x-hub-device-type', verifiedDevice.device_type);
    } else {
      headers.delete('x-hub-device-id');
      headers.delete('x-hub-device-name');
      headers.delete('x-hub-device-type');
    }

    const hubId = c.env.TRANSFER_HUB.idFromName(GLOBAL_HUB_NAME);
    const hubStub = c.env.TRANSFER_HUB.get(hubId);

    const doRequest = new Request('https://transfer-hub.internal/ws', {
      method: 'GET',
      headers,
    });

    return hubStub.fetch(doRequest);
  });

  return router;
}
