import {
  WS_PING_INTERVAL_MS,
  WS_STALE_TIMEOUT_MS,
  parseWsClientMessage,
  type DeviceType,
  type UserRole,
  type WsServerMessage,
} from '@autofile/shared';
import type { HubBroadcastRequest } from '../services/hub-client.js';
import type { Env } from '../types.js';
import { writeAuditLog } from '../utils/audit.js';

export interface SocketSessionMeta {
  connectionId: string;
  userId: string;
  username: string;
  role: UserRole;
  deviceId: string | null;
  deviceName: string | null;
  deviceType: DeviceType | null;
  connectedAtMs: number;
  lastSeenAtMs: number;
  lastDbTouchAtMs: number;
  directoryPermissionGranted?: boolean;
}

const ALARM_SWEEP_INTERVAL_MS = 30_000;

/**
 * Cloudflare SQLite-backed Durable Object (`new_sqlite_classes`) for Realtime Control Plane Hub.
 * - Maintains WebSocket connections for ~50 VN Upload Desktops, US Chrome Web Receiver, and Admin Dashboards.
 * - Tracks 25s PING/PONG heartbeats and updates `devices.is_online` / `last_seen_at` in D1.
 * - Routes `NEW_FILE_AVAILABLE`, `TRANSFER_STATE_CHANGED`, and `DEVICE_PRESENCE_CHANGED` with strict RBAC scoping.
 */
export class TransferHubDO implements DurableObject {
  private readonly state: DurableObjectState;
  private readonly env: Env;

  constructor(state: DurableObjectState, env: Env) {
    this.state = state;
    this.env = env;
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === '/internal/status' && request.method === 'GET') {
      const sessions = this.getAllSessions().map((item) => item.meta);
      return Response.json({
        hubReady: true,
        activeWebSockets: sessions.length,
        onlineReceiverCount: sessions.filter((s) => s.deviceType === 'RECEIVER_US').length,
        onlineUploaderCount: sessions.filter((s) => s.deviceType === 'UPLOADER_VN').length,
        sessions,
        timestamp: new Date().toISOString(),
      });
    }

    if (url.pathname === '/internal/broadcast' && request.method === 'POST') {
      const payload = (await request.json()) as HubBroadcastRequest;
      const delivered = this.dispatchEventToSubscribers(payload);
      return Response.json({ delivered });
    }

    if (url.pathname === '/internal/disconnect' && request.method === 'POST') {
      const body = (await request.json()) as {
        userId?: string;
        deviceId?: string;
        reason?: string;
      };
      const closed = await this.forceDisconnectMatching(body);
      return Response.json({ closed });
    }

    if (url.pathname === '/ws') {
      if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
        return new Response('Expected Upgrade: websocket', { status: 426 });
      }
      return this.handleWebSocketUpgrade(request);
    }

    return new Response('TransferHubDO Active', { status: 200 });
  }

  private async handleWebSocketUpgrade(request: Request): Promise<Response> {
    const userId = request.headers.get('x-hub-user-id') ?? '';
    const username = request.headers.get('x-hub-username') ?? '';
    const role = (request.headers.get('x-hub-role') ?? 'STAFF') as UserRole;
    const deviceId = request.headers.get('x-hub-device-id') || null;
    const deviceName = request.headers.get('x-hub-device-name') || null;
    const deviceType = (request.headers.get('x-hub-device-type') || null) as DeviceType | null;

    if (!userId || !username) {
      return new Response('Missing authenticated hub headers', { status: 401 });
    }

    const pair = new WebSocketPair();
    const clientWs = pair[0];
    const serverWs = pair[1];

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const connectionId = `ws_${crypto.randomUUID().replace(/-/g, '')}`;

    const meta: SocketSessionMeta = {
      connectionId,
      userId,
      username,
      role,
      deviceId,
      deviceName,
      deviceType,
      connectedAtMs: nowMs,
      lastSeenAtMs: nowMs,
      lastDbTouchAtMs: nowMs,
    };

    const tags = [`user:${userId}`, `role:${role}`];
    if (deviceId) tags.push(`device:${deviceId}`);
    if (deviceType) tags.push(`dtype:${deviceType}`);

    this.state.acceptWebSocket(serverWs, tags);
    serverWs.serializeAttachment(meta);

    // Send immediate CONNECTED handshake packet
    this.safeSend(serverWs, {
      type: 'CONNECTED',
      connectionId,
      userId,
      role,
      deviceId,
      deviceType,
      serverTime: nowIso,
    });

    // Mark device online in D1 & notify peers
    if (deviceId && deviceType && deviceName) {
      await this.markDeviceOnlineInDb(deviceId, deviceName, deviceType, userId, nowIso);
    }

    await this.ensureSweepAlarmScheduled();

    return new Response(null, {
      status: 101,
      webSocket: clientWs,
    });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const rawText =
      typeof message === 'string' ? message : new TextDecoder().decode(message);
    const parsed = parseWsClientMessage(rawText);
    const meta = this.readMeta(ws);
    if (!meta) {
      return;
    }

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    meta.lastSeenAtMs = nowMs;

    if (!parsed) {
      ws.serializeAttachment(meta);
      this.safeSend(ws, {
        type: 'ERROR_NOTICE',
        code: 'INVALID_WS_MESSAGE',
        message: 'Unrecognized WebSocket message payload.',
      });
      return;
    }

    if (parsed.type === 'PING') {
      // Throttle D1 heartbeat writes to once per PING interval (~25s) to stay well within Free Tier D1 row writes
      if (
        meta.deviceId &&
        nowMs - meta.lastDbTouchAtMs >= WS_PING_INTERVAL_MS - 2_000
      ) {
        meta.lastDbTouchAtMs = nowMs;
        await this.env.DB.prepare(
          `UPDATE devices SET is_online = 1, last_seen_at = ?1 WHERE id = ?2`,
        )
          .bind(nowIso, meta.deviceId)
          .run();
      }

      ws.serializeAttachment(meta);

      this.safeSend(ws, {
        type: 'PONG',
        clientSentAt: parsed.sentAt,
        serverTime: nowIso,
      });
      return;
    }

    if (parsed.type === 'RECEIVER_QUEUE_STATUS') {
      const permissionChanged =
        meta.directoryPermissionGranted !== parsed.directoryPermissionGranted;
      meta.directoryPermissionGranted = parsed.directoryPermissionGranted;
      ws.serializeAttachment(meta);

      if (permissionChanged && meta.deviceId && meta.deviceName && meta.deviceType) {
        this.dispatchEventToSubscribers({
          event: {
            type: 'DEVICE_PRESENCE_CHANGED',
            deviceId: meta.deviceId,
            deviceName: meta.deviceName,
            deviceType: meta.deviceType,
            isOnline: true,
            lastSeenAt: nowIso,
            directoryPermissionGranted: parsed.directoryPermissionGranted,
          },
        });
      }
    }
  }

  async webSocketClose(
    ws: WebSocket,
    code: number,
    reason: string,
    _wasClean: boolean,
  ): Promise<void> {
    const meta = this.readMeta(ws);
    try {
      ws.close(code || 1000, reason || 'Closed');
    } catch {
      // Socket may already be closed
    }
    if (meta) {
      await this.handleSocketDisconnected(ws, meta);
    }
  }

  async webSocketError(ws: WebSocket, _error: unknown): Promise<void> {
    const meta = this.readMeta(ws);
    try {
      ws.close(1011, 'WebSocket transport error');
    } catch {
      // Ignore
    }
    if (meta) {
      await this.handleSocketDisconnected(ws, meta);
    }
  }

  /**
   * Periodic sweep evicting dead/half-open connections that stopped sending 25s PINGs (> 65s silent).
   */
  async alarm(): Promise<void> {
    const nowMs = Date.now();
    const sessions = this.getAllSessions();

    for (const { ws, meta } of sessions) {
      if (nowMs - meta.lastSeenAtMs > WS_STALE_TIMEOUT_MS) {
        try {
          ws.close(4000, 'Heartbeat timeout');
        } catch {
          // Ignore
        }
        await this.handleSocketDisconnected(ws, meta);
      }
    }

    if (this.state.getWebSockets().length > 0) {
      await this.state.storage.setAlarm(Date.now() + ALARM_SWEEP_INTERVAL_MS);
    }
  }

  private dispatchEventToSubscribers(payload: HubBroadcastRequest): number {
    const { event, targetUserId, targetDeviceId } = payload;
    const sessions = this.getAllSessions();
    let delivered = 0;

    for (const { ws, meta } of sessions) {
      if (this.shouldDeliverEvent(meta, event, targetUserId, targetDeviceId)) {
        if (this.safeSend(ws, event)) {
          delivered++;
        }
      }
    }

    return delivered;
  }

  private shouldDeliverEvent(
    meta: SocketSessionMeta,
    event: WsServerMessage,
    targetUserId?: string | null,
    targetDeviceId?: string | null,
  ): boolean {
    // System Administrators receive all live operational events for the Admin Dashboard
    if (meta.role === 'ADMIN' && meta.deviceType !== 'UPLOADER_VN') {
      // If an ADMIN account is specifically running the US Receiver tab and targetDeviceId is set, check match
      if (
        event.type === 'NEW_FILE_AVAILABLE' &&
        meta.deviceType === 'RECEIVER_US' &&
        targetDeviceId &&
        meta.deviceId !== targetDeviceId
      ) {
        return false;
      }
      return true;
    }

    switch (event.type) {
      case 'NEW_FILE_AVAILABLE': {
        if (meta.deviceType !== 'RECEIVER_US') {
          return false;
        }
        if (targetDeviceId && meta.deviceId !== targetDeviceId) {
          return false;
        }
        return true;
      }

      case 'TRANSFER_STATE_CHANGED': {
        if (meta.deviceType === 'RECEIVER_US') {
          return !event.targetDeviceId || meta.deviceId === event.targetDeviceId;
        }
        // Vietnam staff only receive state updates for their OWN transfers
        return meta.userId === (targetUserId ?? event.userId);
      }

      case 'DEVICE_PRESENCE_CHANGED': {
        // Vietnam uploaders receive US Receiver online/offline indicator updates
        if (event.deviceType === 'RECEIVER_US') {
          return true;
        }
        return meta.deviceId === event.deviceId;
      }

      default:
        return false;
    }
  }

  private async markDeviceOnlineInDb(
    deviceId: string,
    deviceName: string,
    deviceType: DeviceType,
    userId: string,
    nowIso: string,
  ): Promise<void> {
    await this.env.DB.prepare(
      `UPDATE devices SET is_online = 1, last_seen_at = ?1 WHERE id = ?2`,
    )
      .bind(nowIso, deviceId)
      .run();

    if (deviceType === 'RECEIVER_US') {
      await writeAuditLog(this.env.DB, {
        action: 'DEVICE_ONLINE',
        userId,
        deviceId,
        metadata: { deviceName, deviceType },
      });
    }

    this.dispatchEventToSubscribers({
      event: {
        type: 'DEVICE_PRESENCE_CHANGED',
        deviceId,
        deviceName,
        deviceType,
        isOnline: true,
        lastSeenAt: nowIso,
      },
    });
  }

  private async handleSocketDisconnected(
    closedWs: WebSocket,
    meta: SocketSessionMeta,
  ): Promise<void> {
    if (!meta.deviceId || !meta.deviceType || !meta.deviceName) {
      return;
    }

    // Check if another active WebSocket tab/reconnect for the same deviceId is still alive
    const stillConnected = this.getAllSessions().some(
      (item) => item.ws !== closedWs && item.meta.deviceId === meta.deviceId,
    );

    if (stillConnected) {
      return;
    }

    const nowIso = new Date().toISOString();
    await this.env.DB.prepare(
      `UPDATE devices SET is_online = 0, last_seen_at = ?1 WHERE id = ?2`,
    )
      .bind(nowIso, meta.deviceId)
      .run();

    if (meta.deviceType === 'RECEIVER_US') {
      await writeAuditLog(this.env.DB, {
        action: 'DEVICE_OFFLINE',
        userId: meta.userId,
        deviceId: meta.deviceId,
        metadata: { deviceName: meta.deviceName, deviceType: meta.deviceType },
      });
    }

    this.dispatchEventToSubscribers({
      event: {
        type: 'DEVICE_PRESENCE_CHANGED',
        deviceId: meta.deviceId,
        deviceName: meta.deviceName,
        deviceType: meta.deviceType,
        isOnline: false,
        lastSeenAt: nowIso,
      },
    });
  }

  private async forceDisconnectMatching(filter: {
    userId?: string;
    deviceId?: string;
    reason?: string;
  }): Promise<number> {
    const sessions = this.getAllSessions();
    let closedCount = 0;

    for (const { ws, meta } of sessions) {
      const matchUser = filter.userId && meta.userId === filter.userId;
      const matchDevice = filter.deviceId && meta.deviceId === filter.deviceId;
      if (matchUser || matchDevice) {
        this.safeSend(ws, {
          type: 'ERROR_NOTICE',
          code: 'SESSION_REVOKED',
          message: filter.reason ?? 'Session revoked by Administrator.',
        });
        try {
          ws.close(4003, filter.reason ?? 'Revoked');
        } catch {
          // Ignore
        }
        closedCount++;
      }
    }

    return closedCount;
  }

  private async ensureSweepAlarmScheduled(): Promise<void> {
    const existingAlarm = await this.state.storage.getAlarm();
    if (existingAlarm === null) {
      await this.state.storage.setAlarm(Date.now() + ALARM_SWEEP_INTERVAL_MS);
    }
  }

  private getAllSessions(): Array<{ ws: WebSocket; meta: SocketSessionMeta }> {
    const sockets = this.state.getWebSockets();
    const out: Array<{ ws: WebSocket; meta: SocketSessionMeta }> = [];
    for (const ws of sockets) {
      const meta = this.readMeta(ws);
      if (meta) {
        out.push({ ws, meta });
      }
    }
    return out;
  }

  private readMeta(ws: WebSocket): SocketSessionMeta | null {
    try {
      const raw = ws.deserializeAttachment() as SocketSessionMeta | null | undefined;
      return raw && typeof raw === 'object' && typeof raw.connectionId === 'string'
        ? raw
        : null;
    } catch {
      return null;
    }
  }

  private safeSend(ws: WebSocket, payload: WsServerMessage): boolean {
    try {
      ws.send(JSON.stringify(payload));
      return true;
    } catch {
      return false;
    }
  }
}
