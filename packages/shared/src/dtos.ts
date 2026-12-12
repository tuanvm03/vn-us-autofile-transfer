import type {
  AuditAction,
  DeviceType,
  TransferErrorCode,
  TransferStatus,
  UserRole,
} from './enums.js';

/** Standard API Success Envelope */
export interface ApiSuccessResponse<T> {
  success: true;
  data: T;
  requestId?: string;
}

/** Standard API Error Envelope */
export interface ApiErrorResponse<TDetails = unknown> {
  success: false;
  error: {
    code: string;
    message: string;
    details?: TDetails;
  };
  requestId?: string;
}

export type ApiResponse<T, TDetails = unknown> =
  | ApiSuccessResponse<T>
  | ApiErrorResponse<TDetails>;

export interface PaginatedResult<T> {
  items: T[];
  total: number;
  page: number;
  pageSize: number;
}

// ============================================================================
// Authentication & Users
// ============================================================================

export interface JwtClaims {
  sub: string;
  username: string;
  fullName: string;
  role: UserRole;
  iat?: number;
  exp?: number;
}

export interface LoginRequestDto {
  username: string;
  password: string;
}

export interface UserDto {
  id: string;
  username: string;
  fullName: string;
  role: UserRole;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface LoginResponseDto {
  accessToken: string;
  expiresInSeconds: number;
  user: UserDto;
}

export interface CreateUserRequestDto {
  username: string;
  password: string;
  fullName: string;
  role: UserRole;
}

export interface UpdateUserRequestDto {
  fullName?: string;
  role?: UserRole;
  isActive?: boolean;
}

export interface ResetPasswordRequestDto {
  newPassword: string;
}

// ============================================================================
// Devices (RBAC & Presence)
// ============================================================================

export interface RegisterDeviceRequestDto {
  deviceName: string;
  deviceType: DeviceType;
  machineFingerprint: string;
  targetPath?: string | null;
}

export interface UpdateDeviceApprovalRequestDto {
  isApproved: boolean;
  targetPath?: string | null;
}

export interface DeviceDto {
  id: string;
  userId: string;
  username?: string;
  userFullName?: string;
  deviceName: string;
  deviceType: DeviceType;
  machineFingerprint: string;
  targetPath: string | null;
  isApproved: boolean;
  isOnline: boolean;
  lastSeenAt: string | null;
  createdAt: string;
}

// ============================================================================
// Transfers & Multipart Data Plane Orchestration
// ============================================================================

export interface InitTransferRequestDto {
  originalName: string;
  isFolderZipped: boolean;
  fileSizeBytes: number;
  sha256Hash: string;
  targetDeviceId?: string | null;
  /** Set true when user explicitly clicks "Force Re-send" after a 409 Dedup warning */
  forceDuplicate?: boolean;
}

export interface DuplicateTransferConflictDto {
  existingTransferId: string;
  originalName: string;
  sha256Hash: string;
  fileSizeBytes: number;
  status: TransferStatus;
  uploadedByUsername: string;
  uploadedByFullName: string;
  sourceDeviceName: string;
  createdAt: string;
  completedAt: string | null;
}

export interface InitTransferResponseDto {
  transferId: string;
  storedObjectKey: string;
  r2UploadId: string;
  chunkSizeBytes: number;
  totalParts: number;
  status: TransferStatus;
}

export interface PresignPartsRequestDto {
  partNumbers: number[];
}

export interface PresignedPartUrlDto {
  partNumber: number;
  uploadUrl: string;
  expiresInSeconds: number;
}

export interface PresignPartsResponseDto {
  transferId: string;
  r2UploadId: string;
  parts: PresignedPartUrlDto[];
}

export interface CompletedPartDto {
  partNumber: number;
  etag: string;
  sizeBytes: number;
}

export interface CompleteTransferRequestDto {
  parts: CompletedPartDto[];
}

export interface DownloadTransferUrlResponseDto {
  transferId: string;
  originalName: string;
  storedObjectKey: string;
  isFolderZipped: boolean;
  fileSizeBytes: number;
  sha256Hash: string;
  downloadUrl: string;
  expiresInSeconds: number;
}

export interface TransferAckRequestDto {
  status: 'DOWNLOADING' | 'EXTRACTING' | 'COMPLETED' | 'FAILED';
  errorCode?: TransferErrorCode | null;
  errorMessage?: string | null;
}

export interface TransferDto {
  id: string;
  userId: string;
  username?: string;
  userFullName?: string;
  sourceDeviceId: string;
  sourceDeviceName?: string;
  targetDeviceId: string | null;
  targetDeviceName?: string | null;
  originalName: string;
  storedObjectKey: string;
  isFolderZipped: boolean;
  fileSizeBytes: number;
  sha256Hash: string;
  r2UploadId: string | null;
  totalParts: number;
  uploadedPartsCount?: number;
  status: TransferStatus;
  errorCode: TransferErrorCode | string | null;
  errorMessage: string | null;
  createdAt: string;
  uploadedAt: string | null;
  completedAt: string | null;
}

export interface TransferListQueryDto {
  page?: number;
  pageSize?: number;
  status?: TransferStatus;
  userId?: string;
  search?: string;
}

// ============================================================================
// Audit Logs
// ============================================================================

export interface AuditLogDto {
  id: string;
  transferId: string | null;
  userId: string | null;
  username?: string | null;
  deviceId: string | null;
  deviceName?: string | null;
  action: AuditAction | string;
  metadata: Record<string, unknown> | null;
  createdAt: string;
}

export interface AuditLogQueryDto {
  page?: number;
  pageSize?: number;
  transferId?: string;
  userId?: string;
  action?: AuditAction;
}
