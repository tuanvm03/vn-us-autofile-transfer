import type {
  DeviceDto,
  DuplicateTransferConflictDto,
  UserDto,
} from '@autofile/shared';

export type LocalJobStatus =
  | 'STABILIZING'
  | 'PACKAGING'
  | 'AWAITING_DEDUP_DECISION'
  | 'UPLOADING'
  | 'READY_FOR_DOWNLOAD'
  | 'DOWNLOADING'
  | 'EXTRACTING'
  | 'COMPLETED'
  | 'FAILED'
  | 'CANCELLED';

export interface LocalUploadJobDto {
  localJobId: string;
  sourcePath: string;
  originalName: string;
  isDirectory: boolean;
  isFolderZipped: boolean;
  payloadPath: string | null;
  tempZipPath: string | null;
  fileSizeBytes: number;
  sha256Hash: string | null;
  remoteTransferId: string | null;
  r2UploadId: string | null;
  storedObjectKey: string | null;
  totalParts: number;
  uploadedPartsCount: number;
  uploadedBytes: number;
  speedBytesPerSec: number;
  localStatus: LocalJobStatus;
  dedupConflict: DuplicateTransferConflictDto | null;
  retryCount: number;
  errorMessage: string | null;
  tempCleaned: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface UsReceiverPresenceDto {
  id: string;
  deviceName: string;
  targetPath: string | null;
  isOnline: boolean;
  lastSeenAt: string | null;
}

export interface DesktopAppStateDto {
  apiBaseUrl: string;
  watchFolderPath: string;
  autoWatchEnabled: boolean;
  packageSingleFilesAsZip: boolean;
  machineFingerprint: string;
  deviceName: string;
  currentUser: UserDto | null;
  registeredDevice: DeviceDto | null;
  wsConnected: boolean;
  usReceivers: UsReceiverPresenceDto[];
  jobs: LocalUploadJobDto[];
}

export interface DesktopElectronApi {
  getState(): Promise<DesktopAppStateDto>;
  updateSettings(input: {
    apiBaseUrl?: string;
    watchFolderPath?: string;
    autoWatchEnabled?: boolean;
    packageSingleFilesAsZip?: boolean;
    deviceName?: string;
  }): Promise<DesktopAppStateDto>;
  login(input: {
    apiBaseUrl: string;
    username: string;
    password: string;
    deviceName?: string;
  }): Promise<DesktopAppStateDto>;
  logout(): Promise<DesktopAppStateDto>;
  refreshDeviceApproval(): Promise<DesktopAppStateDto>;
  pickWatchFolder(): Promise<DesktopAppStateDto>;
  openWatchFolder(): Promise<void>;
  pickAndEnqueueManualItems(): Promise<void>;
  resolveDedupConflict(input: {
    localJobId: string;
    action: 'SKIP' | 'FORCE_RESEND';
  }): Promise<void>;
  retryJob(localJobId: string): Promise<void>;
  cancelJob(localJobId: string): Promise<void>;
  clearFinishedJobs(): Promise<void>;
  onStateChanged(listener: (state: DesktopAppStateDto) => void): () => void;
}
