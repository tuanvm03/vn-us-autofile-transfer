import {
  MULTIPART_CHUNK_SIZE_BYTES,
  calculateTotalParts,
  type DeviceDto,
  type UserDto,
  type WsServerMessage,
} from '@autofile/shared';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type {
  DesktopAppStateDto,
  LocalJobStatus,
  UsReceiverPresenceDto,
} from '../shared-ipc.js';
import { ControlPlaneApiClient } from './api-client.js';
import {
  FolderStabilityWatcher,
  inspectTargetSnapshot,
  type StableOutboxItem,
} from './file-stability.js';
import {
  generateMachineFingerprint,
  getDefaultDeviceName,
} from './fingerprint.js';
import { UploadQueueDatabase } from './local-db.js';
import { MultipartUploadEngine } from './multipart-uploader.js';
import { packageItemForTransfer, safeDeleteFile } from './packager.js';
import { ControlPlaneWsClient } from './ws-client.js';

export interface DesktopCoordinatorOptions {
  dataDir: string;
  defaultWatchDir?: string;
  stabilityWindowMs?: number;
  chunkSizeBytes?: number;
  retryBaseDelayMs?: number;
  fetchImpl?: typeof fetch;
  enableWebSocket?: boolean;
  onStateChanged?: (state: DesktopAppStateDto) => void;
}

const DEFAULT_WIN_OUTBOX =
  process.platform === 'win32' ? 'C:\\GuiHangMy\\Outbox' : join(process.cwd(), 'Outbox');

export class DesktopTransferCoordinator {
  public readonly db: UploadQueueDatabase;
  public readonly api: ControlPlaneApiClient;
  public readonly uploader: MultipartUploadEngine;

  private readonly tempZipDir: string;
  private readonly stabilityWindowMs?: number;
  private readonly chunkSizeBytes: number;
  private readonly enableWebSocket: boolean;
  private readonly onStateChanged?: (state: DesktopAppStateDto) => void;

  private watcher: FolderStabilityWatcher | null = null;
  private wsClient: ControlPlaneWsClient | null = null;
  private remoteSyncTimer: NodeJS.Timeout | null = null;

  private wsConnected = false;
  private currentUser: UserDto | null = null;
  private registeredDevice: DeviceDto | null = null;
  private usReceivers: UsReceiverPresenceDto[] = [];
  private readonly liveSpeedByJob = new Map<string, number>();
  private readonly activeAbortControllers = new Map<string, AbortController>();
  private readonly jobExecutionQueue: string[] = [];
  private isProcessingQueue = false;

  constructor(options: DesktopCoordinatorOptions) {
    this.tempZipDir = join(options.dataDir, 'temp-zips');
    this.stabilityWindowMs = options.stabilityWindowMs;
    this.chunkSizeBytes = options.chunkSizeBytes ?? MULTIPART_CHUNK_SIZE_BYTES;
    this.enableWebSocket = options.enableWebSocket ?? true;
    this.onStateChanged = options.onStateChanged;

    this.db = new UploadQueueDatabase(join(options.dataDir, 'upload-queue.sqlite'));

    // Initialize default persisted settings
    if (!this.db.getSetting('machineFingerprint')) {
      this.db.setSetting('machineFingerprint', generateMachineFingerprint());
    }
    if (!this.db.getSetting('deviceName')) {
      this.db.setSetting('deviceName', getDefaultDeviceName());
    }
    if (!this.db.getSetting('apiBaseUrl')) {
      this.db.setSetting('apiBaseUrl', 'http://127.0.0.1:8787');
    }
    if (!this.db.getSetting('watchFolderPath')) {
      this.db.setSetting(
        'watchFolderPath',
        options.defaultWatchDir ?? DEFAULT_WIN_OUTBOX,
      );
    }
    if (!this.db.getSetting('autoWatchEnabled')) {
      this.db.setSetting('autoWatchEnabled', 'true');
    }
    if (!this.db.getSetting('packageSingleFilesAsZip')) {
      this.db.setSetting('packageSingleFilesAsZip', 'false');
    }

    this.restoreCachedAuthAndDevice();

    this.api = new ControlPlaneApiClient({
      getApiBaseUrl: () => this.db.getSetting('apiBaseUrl', 'http://127.0.0.1:8787'),
      getAccessToken: () => this.db.getSetting('accessToken') || null,
      getDeviceId: () => this.registeredDevice?.id ?? null,
      getMachineFingerprint: () => this.db.getSetting('machineFingerprint'),
      fetchImpl: options.fetchImpl,
      retryBaseDelayMs: options.retryBaseDelayMs,
    });

    this.uploader = new MultipartUploadEngine({
      db: this.db,
      api: this.api,
      fetchImpl: options.fetchImpl,
      chunkSizeBytes: this.chunkSizeBytes,
      retryBaseDelayMs: options.retryBaseDelayMs,
      onProgress: ({ localJobId, speedBytesPerSec }) => {
        this.liveSpeedByJob.set(localJobId, speedBytesPerSec);
        this.emitState();
      },
    });
  }

  async initialize(): Promise<void> {
    if (this.db.getSetting('accessToken')) {
      try {
        await this.refreshDeviceApproval();
      } catch {
        // Offline at startup: continue with cached session and retry when online
        await this.syncRuntimePipelines();
      }
    }
  }

  async shutdown(): Promise<void> {
    if (this.remoteSyncTimer) {
      clearInterval(this.remoteSyncTimer);
      this.remoteSyncTimer = null;
    }
    for (const controller of this.activeAbortControllers.values()) {
      controller.abort();
    }
    this.activeAbortControllers.clear();

    if (this.watcher) {
      await this.watcher.stop();
      this.watcher = null;
    }
    if (this.wsClient) {
      this.wsClient.stop();
      this.wsClient = null;
    }
    this.db.close();
  }

  getState(): DesktopAppStateDto {
    const jobs = this.db.listJobs(100).map((job) => ({
      ...job,
      speedBytesPerSec: this.liveSpeedByJob.get(job.localJobId) ?? 0,
    }));

    return {
      apiBaseUrl: this.db.getSetting('apiBaseUrl'),
      watchFolderPath: this.db.getSetting('watchFolderPath'),
      autoWatchEnabled: this.db.getSetting('autoWatchEnabled') === 'true',
      packageSingleFilesAsZip:
        this.db.getSetting('packageSingleFilesAsZip') === 'true',
      machineFingerprint: this.db.getSetting('machineFingerprint'),
      deviceName: this.db.getSetting('deviceName'),
      currentUser: this.currentUser,
      registeredDevice: this.registeredDevice,
      wsConnected: this.wsConnected,
      usReceivers: this.usReceivers,
      jobs,
    };
  }

  async login(input: {
    apiBaseUrl: string;
    username: string;
    password: string;
    deviceName?: string;
  }): Promise<DesktopAppStateDto> {
    const cleanUrl = input.apiBaseUrl.trim().replace(/\/+$/, '');
    this.db.setSetting('apiBaseUrl', cleanUrl);
    if (input.deviceName && input.deviceName.trim().length > 0) {
      this.db.setSetting('deviceName', input.deviceName.trim());
    }

    const loginRes = await this.api.login(cleanUrl, input.username, input.password);
    this.db.setSetting('accessToken', loginRes.accessToken);
    this.db.setSetting('currentUserJson', JSON.stringify(loginRes.user));
    this.currentUser = loginRes.user;

    const regRes = await this.api.registerDevice({
      deviceName: this.db.getSetting('deviceName'),
      deviceType: 'UPLOADER_VN',
      machineFingerprint: this.db.getSetting('machineFingerprint'),
    });
    this.registeredDevice = regRes.device;
    this.db.setSetting('registeredDeviceJson', JSON.stringify(regRes.device));

    await this.refreshReceiversSummary();
    await this.syncRuntimePipelines();
    this.emitState();
    return this.getState();
  }

  async logout(): Promise<DesktopAppStateDto> {
    for (const controller of this.activeAbortControllers.values()) {
      controller.abort();
    }
    this.activeAbortControllers.clear();

    if (this.watcher) {
      await this.watcher.stop();
      this.watcher = null;
    }
    if (this.wsClient) {
      this.wsClient.stop();
      this.wsClient = null;
    }

    this.db.deleteSetting('accessToken');
    this.db.deleteSetting('currentUserJson');
    this.db.deleteSetting('registeredDeviceJson');
    this.currentUser = null;
    this.registeredDevice = null;
    this.usReceivers = [];
    this.wsConnected = false;

    this.emitState();
    return this.getState();
  }

  async refreshDeviceApproval(): Promise<DesktopAppStateDto> {
    if (!this.db.getSetting('accessToken')) {
      return this.getState();
    }

    const meRes = await this.api.getMe();
    this.currentUser = meRes.user;
    this.db.setSetting('currentUserJson', JSON.stringify(meRes.user));

    const regRes = await this.api.registerDevice({
      deviceName: this.db.getSetting('deviceName'),
      deviceType: 'UPLOADER_VN',
      machineFingerprint: this.db.getSetting('machineFingerprint'),
    });
    this.registeredDevice = regRes.device;
    this.db.setSetting('registeredDeviceJson', JSON.stringify(regRes.device));

    await this.refreshReceiversSummary();
    await this.syncRuntimePipelines();
    this.emitState();
    return this.getState();
  }

  async updateSettings(input: {
    apiBaseUrl?: string;
    watchFolderPath?: string;
    autoWatchEnabled?: boolean;
    packageSingleFilesAsZip?: boolean;
    deviceName?: string;
  }): Promise<DesktopAppStateDto> {
    let restartWatcher = false;

    if (typeof input.apiBaseUrl === 'string' && input.apiBaseUrl.trim()) {
      this.db.setSetting('apiBaseUrl', input.apiBaseUrl.trim().replace(/\/+$/, ''));
    }
    if (typeof input.deviceName === 'string' && input.deviceName.trim()) {
      this.db.setSetting('deviceName', input.deviceName.trim());
    }
    if (typeof input.packageSingleFilesAsZip === 'boolean') {
      this.db.setSetting(
        'packageSingleFilesAsZip',
        input.packageSingleFilesAsZip ? 'true' : 'false',
      );
    }
    if (
      typeof input.watchFolderPath === 'string' &&
      input.watchFolderPath.trim() &&
      input.watchFolderPath.trim() !== this.db.getSetting('watchFolderPath')
    ) {
      this.db.setSetting('watchFolderPath', input.watchFolderPath.trim());
      restartWatcher = true;
    }
    if (typeof input.autoWatchEnabled === 'boolean') {
      this.db.setSetting('autoWatchEnabled', input.autoWatchEnabled ? 'true' : 'false');
      restartWatcher = true;
    }

    if (restartWatcher && this.watcher) {
      await this.watcher.stop();
      this.watcher = null;
    }

    await this.syncRuntimePipelines();
    this.emitState();
    return this.getState();
  }

  /**
   * Manually enqueues a file or folder picked by the user outside or inside the Outbox.
   */
  async enqueueManualItem(targetPath: string): Promise<string | null> {
    const snap = await inspectTargetSnapshot(targetPath);
    if (!snap.exists || snap.fileCount === 0 || snap.totalBytes <= 0) {
      throw new Error('Selected item is empty or inaccessible.');
    }
    if (snap.hasLockedOrTempFile) {
      throw new Error(
        'Selected file/folder is currently locked by another program. Please close it and retry.',
      );
    }

    const parts = targetPath.replace(/[\\/]+$/, '').split(/[\\/]/);
    const originalName = parts[parts.length - 1] ?? 'Item';

    return this.handleStabilizedItem(
      {
        targetPath,
        originalName,
        isDirectory: snap.isDirectory,
        totalBytes: snap.totalBytes,
        fileCount: snap.fileCount,
        signature: `${snap.signature}:manual:${Date.now()}`,
      },
      true,
    );
  }

  async resolveDedupConflict(
    localJobId: string,
    action: 'SKIP' | 'FORCE_RESEND',
  ): Promise<void> {
    const job = this.db.getJobById(localJobId);
    if (!job) {
      return;
    }

    if (action === 'SKIP') {
      this.db.updateJobStatus(localJobId, 'CANCELLED', {
        errorMessage: 'Skipped duplicate file (already sent within 24h).',
      });
      await this.cleanupTempZipForJob(localJobId);
      this.emitState();
      return;
    }

    this.db.setForceDuplicate(localJobId, true);
    this.db.updateJobStatus(localJobId, 'UPLOADING', { errorMessage: null });
    this.emitState();
    this.scheduleJobExecution(localJobId);
  }

  async retryJob(localJobId: string): Promise<void> {
    const job = this.db.getJobById(localJobId);
    if (!job) {
      return;
    }

    // If payload file still exists, resume from left-off chunk; otherwise re-package from source
    if (job.payloadPath && existsSync(job.payloadPath) && job.sha256Hash) {
      this.db.updateJobStatus(localJobId, 'UPLOADING', { errorMessage: null });
    } else {
      this.db.clearUploadedParts(localJobId);
      this.db.updateJobStatus(localJobId, 'PACKAGING', { errorMessage: null });
    }

    this.emitState();
    this.scheduleJobExecution(localJobId);
  }

  async cancelJob(localJobId: string): Promise<void> {
    const controller = this.activeAbortControllers.get(localJobId);
    if (controller) {
      controller.abort();
      this.activeAbortControllers.delete(localJobId);
    }

    const job = this.db.getJobById(localJobId);
    if (!job) {
      return;
    }

    if (
      job.remoteTransferId &&
      ['UPLOADING'].includes(job.localStatus)
    ) {
      await this.api.cancelTransfer(job.remoteTransferId).catch(() => undefined);
    }

    this.db.updateJobStatus(localJobId, 'CANCELLED', {
      errorMessage: 'Cancelled by user.',
    });
    this.liveSpeedByJob.delete(localJobId);
    await this.cleanupTempZipForJob(localJobId);
    this.emitState();
  }

  clearFinishedJobs(): void {
    this.db.clearFinishedJobs();
    this.emitState();
  }

  /**
   * Processes incoming WebSocket Control Plane events (including COMPLETED -> Auto Temp ZIP Cleanup).
   */
  async handleRealtimeWsEvent(event: WsServerMessage): Promise<void> {
    if (event.type === 'DEVICE_PRESENCE_CHANGED') {
      if (event.deviceType === 'RECEIVER_US') {
        const idx = this.usReceivers.findIndex((r) => r.id === event.deviceId);
        if (idx >= 0) {
          this.usReceivers[idx] = {
            ...this.usReceivers[idx]!,
            isOnline: event.isOnline,
            lastSeenAt: event.lastSeenAt,
          };
        } else {
          this.usReceivers.push({
            id: event.deviceId,
            deviceName: event.deviceName,
            targetPath: 'D:\\Shop',
            isOnline: event.isOnline,
            lastSeenAt: event.lastSeenAt,
          });
        }
        this.emitState();
      }
      return;
    }

    if (event.type === 'TRANSFER_STATE_CHANGED') {
      const job = this.db.getJobByRemoteTransferId(event.transferId);
      if (!job) {
        return;
      }

      const mappedStatus = event.status as LocalJobStatus;
      this.db.updateJobStatus(job.localJobId, mappedStatus, {
        errorMessage: event.errorMessage,
      });

      // Module A Requirement: Auto-delete temporary ZIP file on Vietnam PC upon COMPLETED confirmation
      if (event.status === 'COMPLETED' || event.status === 'CANCELLED') {
        await this.cleanupTempZipForJob(job.localJobId);
      }

      this.emitState();
      return;
    }

    if (event.type === 'ERROR_NOTICE' && event.code === 'SESSION_REVOKED') {
      if (this.registeredDevice) {
        this.registeredDevice = { ...this.registeredDevice, isApproved: false };
      }
      if (this.watcher) {
        await this.watcher.stop();
        this.watcher = null;
      }
      this.emitState();
    }
  }

  /**
   * Resumes interrupted jobs stored in SQLite (`PACKAGING` or `UPLOADING`) after crash or power loss.
   */
  async recoverInterruptedJobs(): Promise<void> {
    const interrupted = this.db.getInterruptedJobsForResume();
    for (const job of interrupted) {
      this.scheduleJobExecution(job.localJobId);
    }
  }

  /**
   * Periodic fallback status check ensuring `COMPLETED` auto-cleanup runs even if WebSocket briefly blipped.
   */
  async syncPendingRemoteStatuses(): Promise<void> {
    const waitingJobs = this.db.getJobsAwaitingRemoteCompletion();
    for (const job of waitingJobs) {
      if (!job.remoteTransferId) continue;
      try {
        const { transfer } = await this.api.getTransfer(job.remoteTransferId);
        if (transfer.status !== job.localStatus) {
          this.db.updateJobStatus(job.localJobId, transfer.status as LocalJobStatus, {
            errorMessage: transfer.errorMessage,
          });
          if (transfer.status === 'COMPLETED' || transfer.status === 'CANCELLED') {
            await this.cleanupTempZipForJob(job.localJobId);
          }
          this.emitState();
        }
      } catch {
        // Ignore transient offline error
      }
    }
  }

  private async syncRuntimePipelines(): Promise<void> {
    const isReadyToOperate = Boolean(
      this.currentUser &&
        this.registeredDevice &&
        this.registeredDevice.isApproved &&
        this.db.getSetting('accessToken'),
    );

    if (!isReadyToOperate) {
      if (this.watcher) {
        await this.watcher.stop();
        this.watcher = null;
      }
      if (this.wsClient) {
        this.wsClient.stop();
        this.wsClient = null;
      }
      if (this.remoteSyncTimer) {
        clearInterval(this.remoteSyncTimer);
        this.remoteSyncTimer = null;
      }
      return;
    }

    // 1. Start WebSocket Realtime Connection
    if (this.enableWebSocket && !this.wsClient) {
      this.wsClient = new ControlPlaneWsClient({
        getWsUrl: () => this.buildAuthenticatedWsUrl(),
        onMessage: (msg) => {
          void this.handleRealtimeWsEvent(msg);
        },
        onConnectionChange: (connected) => {
          this.wsConnected = connected;
          this.emitState();
        },
      });
      this.wsClient.start();
    }

    // 2. Start Chokidar Outbox Stability Watcher
    const autoWatch = this.db.getSetting('autoWatchEnabled') === 'true';
    if (autoWatch && !this.watcher) {
      this.watcher = new FolderStabilityWatcher({
        watchDir: this.db.getSetting('watchFolderPath'),
        stabilityWindowMs: this.stabilityWindowMs,
        onItemStabilized: async (item) => {
          await this.handleStabilizedItem(item, false);
        },
      });
      await this.watcher.start();
    }

    // 3. Recover any interrupted SQLite jobs from prior crash/network drop
    await this.recoverInterruptedJobs();

    // 4. Start periodic fallback remote status sync (every 20s)
    if (!this.remoteSyncTimer) {
      this.remoteSyncTimer = setInterval(() => {
        void this.syncPendingRemoteStatuses();
      }, 20_000);
    }
  }

  private async handleStabilizedItem(
    item: StableOutboxItem,
    forceEnqueue: boolean,
  ): Promise<string | null> {
    if (
      !forceEnqueue &&
      this.db.hasActiveOrCompletedSignature(item.targetPath, item.signature)
    ) {
      return null;
    }

    const localJobId = `job_${randomUUID().replace(/-/g, '')}`;
    this.db.createJob({
      localJobId,
      sourcePath: item.targetPath,
      originalName: item.originalName,
      isDirectory: item.isDirectory,
      sourceSignature: item.signature,
      initialStatus: 'PACKAGING',
    });

    this.emitState();
    this.scheduleJobExecution(localJobId);
    return localJobId;
  }

  private scheduleJobExecution(localJobId: string): void {
    if (!this.jobExecutionQueue.includes(localJobId)) {
      this.jobExecutionQueue.push(localJobId);
    }
    void this.drainJobQueue();
  }

  private async drainJobQueue(): Promise<void> {
    if (this.isProcessingQueue) {
      return;
    }
    this.isProcessingQueue = true;

    try {
      while (this.jobExecutionQueue.length > 0) {
        const localJobId = this.jobExecutionQueue.shift()!;
        await this.runSingleJob(localJobId);
      }
    } finally {
      this.isProcessingQueue = false;
    }
  }

  private async runSingleJob(localJobId: string): Promise<void> {
    const job = this.db.getJobById(localJobId);
    if (!job || job.localStatus === 'CANCELLED' || job.localStatus === 'COMPLETED') {
      return;
    }

    const controller = new AbortController();
    this.activeAbortControllers.set(localJobId, controller);

    try {
      // Phase A: Package & SHA-256 stream ONLY if not already packaged on disk (Crash Resume skips re-zip!)
      const hasValidPackagedPayload = Boolean(
        job.payloadPath &&
          existsSync(job.payloadPath) &&
          job.sha256Hash &&
          job.fileSizeBytes > 0,
      );

      if (!hasValidPackagedPayload) {
        this.db.updateJobStatus(localJobId, 'PACKAGING', { errorMessage: null });
        this.emitState();

        const packaged = await packageItemForTransfer({
          localJobId,
          sourcePath: job.sourcePath,
          originalName: job.originalName,
          isDirectory: job.isDirectory,
          packageSingleFilesAsZip:
            this.db.getSetting('packageSingleFilesAsZip') === 'true',
          tempZipDir: this.tempZipDir,
          signal: controller.signal,
        });

        const totalParts = calculateTotalParts(
          packaged.fileSizeBytes,
          this.chunkSizeBytes,
        );

        this.db.updateJobPackaged(localJobId, {
          payloadPath: packaged.payloadPath,
          tempZipPath: packaged.tempZipPath,
          isFolderZipped: packaged.isFolderZipped,
          fileSizeBytes: packaged.fileSizeBytes,
          sha256Hash: packaged.sha256Hash,
          totalParts,
        });
        this.emitState();
      }

      // Phase B: Multipart Upload (8 MB x 3 concurrent streams with SQLite part ledger)
      await this.uploader.executeUpload(localJobId, controller.signal);
      this.liveSpeedByJob.delete(localJobId);
      this.emitState();
    } catch (err) {
      this.liveSpeedByJob.delete(localJobId);
      if (controller.signal.aborted) {
        return;
      }
      const message = err instanceof Error ? err.message : String(err);
      this.db.updateJobStatus(localJobId, 'FAILED', {
        errorMessage: message,
        incrementRetry: true,
      });
      this.emitState();
    } finally {
      this.activeAbortControllers.delete(localJobId);
    }
  }

  private async cleanupTempZipForJob(localJobId: string): Promise<void> {
    const job = this.db.getJobById(localJobId);
    if (!job) {
      return;
    }
    if (!job.tempZipPath) {
      this.db.markTempZipCleaned(localJobId);
      return;
    }
    const deleted = await safeDeleteFile(job.tempZipPath);
    if (deleted) {
      this.db.markTempZipCleaned(localJobId);
    }
  }

  private async refreshReceiversSummary(): Promise<void> {
    try {
      const mine = await this.api.getMyDevicesAndReceivers();
      this.usReceivers = mine.usReceivers;
    } catch {
      // Non-fatal
    }
  }

  private buildAuthenticatedWsUrl(): string | null {
    const token = this.db.getSetting('accessToken');
    const device = this.registeredDevice;
    if (!token || !device || !device.isApproved) {
      return null;
    }
    const apiBase = this.db.getSetting('apiBaseUrl').replace(/\/+$/, '');
    const wsBase = apiBase.replace(/^http:/i, 'ws:').replace(/^https:/i, 'wss:');
    const fp = this.db.getSetting('machineFingerprint');
    return `${wsBase}/api/ws?token=${encodeURIComponent(token)}&deviceId=${encodeURIComponent(device.id)}&fingerprint=${encodeURIComponent(fp)}`;
  }

  private restoreCachedAuthAndDevice(): void {
    const userJson = this.db.getSetting('currentUserJson');
    if (userJson) {
      try {
        this.currentUser = JSON.parse(userJson) as UserDto;
      } catch {
        this.currentUser = null;
      }
    }
    const devJson = this.db.getSetting('registeredDeviceJson');
    if (devJson) {
      try {
        this.registeredDevice = JSON.parse(devJson) as DeviceDto;
      } catch {
        this.registeredDevice = null;
      }
    }
  }

  private emitState(): void {
    this.onStateChanged?.(this.getState());
  }
}
