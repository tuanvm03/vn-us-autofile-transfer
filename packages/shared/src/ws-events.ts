import type { DeviceType, TransferErrorCode, TransferStatus, UserRole } from './enums.js';

// ============================================================================
// Client -> Durable Object Hub Messages
// ============================================================================

export interface WsPingMessage {
  type: 'PING';
  sentAt: string;
}

export interface WsReceiverStatusReportMessage {
  type: 'RECEIVER_QUEUE_STATUS';
  activeDownloads: number;
  queuedItems: number;
  extractingTransferId: string | null;
  directoryPermissionGranted: boolean;
}

export type WsClientMessage = WsPingMessage | WsReceiverStatusReportMessage;

// ============================================================================
// Durable Object Hub -> Client Messages
// ============================================================================

export interface WsConnectedMessage {
  type: 'CONNECTED';
  connectionId: string;
  userId: string;
  role: UserRole;
  deviceId: string | null;
  deviceType: DeviceType | null;
  serverTime: string;
}

export interface WsPongMessage {
  type: 'PONG';
  clientSentAt: string;
  serverTime: string;
}

export interface WsNewFileAvailableMessage {
  type: 'NEW_FILE_AVAILABLE';
  transfer: {
    id: string;
    originalName: string;
    storedObjectKey: string;
    isFolderZipped: boolean;
    fileSizeBytes: number;
    sha256Hash: string;
    uploadedByUsername: string;
    uploadedByFullName: string;
    sourceDeviceName: string;
    targetDeviceId: string | null;
    uploadedAt: string;
  };
  isRetryNotify?: boolean;
}

export interface WsTransferStateChangedMessage {
  type: 'TRANSFER_STATE_CHANGED';
  transferId: string;
  userId: string;
  sourceDeviceId: string;
  targetDeviceId: string | null;
  originalName: string;
  status: TransferStatus;
  errorCode: TransferErrorCode | string | null;
  errorMessage: string | null;
  updatedAt: string;
}

export interface WsDevicePresenceChangedMessage {
  type: 'DEVICE_PRESENCE_CHANGED';
  deviceId: string;
  deviceName: string;
  deviceType: DeviceType;
  isOnline: boolean;
  lastSeenAt: string;
  directoryPermissionGranted?: boolean;
}

export interface WsErrorNoticeMessage {
  type: 'ERROR_NOTICE';
  code: string;
  message: string;
}

export type WsServerMessage =
  | WsConnectedMessage
  | WsPongMessage
  | WsNewFileAvailableMessage
  | WsTransferStateChangedMessage
  | WsDevicePresenceChangedMessage
  | WsErrorNoticeMessage;

/**
 * Safely parses incoming client WebSocket JSON payload without throwing.
 */
export function parseWsClientMessage(raw: string): WsClientMessage | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || !('type' in parsed)) {
      return null;
    }
    const msg = parsed as Record<string, unknown>;
    if (msg.type === 'PING' && typeof msg.sentAt === 'string') {
      return { type: 'PING', sentAt: msg.sentAt };
    }
    if (
      msg.type === 'RECEIVER_QUEUE_STATUS' &&
      typeof msg.activeDownloads === 'number' &&
      typeof msg.queuedItems === 'number' &&
      typeof msg.directoryPermissionGranted === 'boolean'
    ) {
      return {
        type: 'RECEIVER_QUEUE_STATUS',
        activeDownloads: msg.activeDownloads,
        queuedItems: msg.queuedItems,
        extractingTransferId:
          typeof msg.extractingTransferId === 'string' ? msg.extractingTransferId : null,
        directoryPermissionGranted: msg.directoryPermissionGranted,
      };
    }
    return null;
  } catch {
    return null;
  }
}
