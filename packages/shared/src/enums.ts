export const USER_ROLES = ['ADMIN', 'STAFF'] as const;
export type UserRole = (typeof USER_ROLES)[number];

export const DEVICE_TYPES = ['UPLOADER_VN', 'RECEIVER_US'] as const;
export type DeviceType = (typeof DEVICE_TYPES)[number];

export const TRANSFER_STATUSES = [
  'INITIATED',
  'UPLOADING',
  'READY_FOR_DOWNLOAD',
  'DOWNLOADING',
  'EXTRACTING',
  'COMPLETED',
  'FAILED',
  'CANCELLED',
] as const;
export type TransferStatus = (typeof TRANSFER_STATUSES)[number];

/**
 * Statuses considered active/delivered within the past 24 hours for SHA-256 deduplication.
 */
export const DEDUP_CONFLICT_STATUSES: readonly TransferStatus[] = [
  'READY_FOR_DOWNLOAD',
  'DOWNLOADING',
  'EXTRACTING',
  'COMPLETED',
] as const;

export const TRANSFER_ERROR_CODES = [
  'ZIP_SLIP_BLOCKED',
  'CHECKSUM_MISMATCH',
  'R2_UPLOAD_FAILED',
  'R2_DOWNLOAD_FAILED',
  'FS_PERMISSION_DENIED',
  'FS_WRITE_ERROR',
  'EXTRACTION_FAILED',
  'FORCE_CANCELLED',
  'EXPIRED_24H',
  'INTERNAL_ERROR',
] as const;
export type TransferErrorCode = (typeof TRANSFER_ERROR_CODES)[number];

export const AUDIT_ACTIONS = [
  'AUTH_LOGIN_SUCCESS',
  'AUTH_LOGIN_FAILED',
  'USER_CREATED',
  'USER_UPDATED',
  'USER_PASSWORD_RESET',
  'DEVICE_REGISTERED',
  'DEVICE_APPROVED',
  'DEVICE_REVOKED',
  'DEVICE_ONLINE',
  'DEVICE_OFFLINE',
  'TRANSFER_INITIATED',
  'TRANSFER_DEDUP_BLOCKED',
  'TRANSFER_DEDUP_FORCED',
  'TRANSFER_UPLOAD_COMPLETED',
  'TRANSFER_DOWNLOAD_STARTED',
  'TRANSFER_EXTRACT_STARTED',
  'TRANSFER_COMPLETED',
  'TRANSFER_FAILED',
  'TRANSFER_FORCE_CANCELLED',
  'TRANSFER_RETRY_NOTIFY',
  'SECURITY_ZIP_SLIP_BLOCKED',
  'SECURITY_CHECKSUM_MISMATCH',
] as const;
export type AuditAction = (typeof AUDIT_ACTIONS)[number];
