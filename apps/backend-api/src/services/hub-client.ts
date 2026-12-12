import type { WsServerMessage } from '@autofile/shared';
import type { Env } from '../types.js';

export const GLOBAL_HUB_NAME = 'global-transfer-hub';

export interface HubBroadcastRequest {
  event: WsServerMessage;
  /** Optional target userId (for uploader-specific notifications) */
  targetUserId?: string | null;
  /** Optional target deviceId (for targeted receiver notifications) */
  targetDeviceId?: string | null;
}

/**
 * Dispatches realtime Control Plane events to the singleton `TransferHubDO` Durable Object.
 * Safely swallows transient DO errors so core database transactions never fail if no WebSocket clients are listening.
 */
export async function broadcastHubEvent(
  env: Env,
  payload: HubBroadcastRequest,
): Promise<void> {
  if (!env.TRANSFER_HUB || typeof env.TRANSFER_HUB.idFromName !== 'function') {
    return;
  }

  try {
    const id = env.TRANSFER_HUB.idFromName(GLOBAL_HUB_NAME);
    const stub = env.TRANSFER_HUB.get(id);
    await stub.fetch('https://transfer-hub.internal/internal/broadcast', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
  } catch (err) {
    console.error('[HubBroadcastWarning] Failed to notify TransferHubDO:', err);
  }
}

/**
 * Instructs `TransferHubDO` to terminate active WebSocket sessions when a user or device is revoked by Admin.
 */
export async function disconnectRevokedPeer(
  env: Env,
  target: { userId?: string; deviceId?: string; reason: string },
): Promise<void> {
  if (!env.TRANSFER_HUB || typeof env.TRANSFER_HUB.idFromName !== 'function') {
    return;
  }

  try {
    const id = env.TRANSFER_HUB.idFromName(GLOBAL_HUB_NAME);
    const stub = env.TRANSFER_HUB.get(id);
    await stub.fetch('https://transfer-hub.internal/internal/disconnect', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(target),
    });
  } catch (err) {
    console.error('[HubDisconnectWarning] Failed to disconnect revoked peer:', err);
  }
}
