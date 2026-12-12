import {
  RECEIVER_MAX_CONCURRENT_DOWNLOADS,
  RECEIVER_MAX_CONCURRENT_EXTRACTS,
  RECEIVER_POLL_FALLBACK_MS,
  type DeviceDto,
  type TransferErrorCode,
  type UserDto,
  type WsServerMessage,
} from '@autofile/shared';
import {
  ReceiverExtractionError,
  type PayloadExtractorAdapter,
} from '../browser/worker-extractor-bridge.js';
import { ReceiverControlPlaneClient, backoffMs } from './receiver-api.js';
import { ReceiverRealtimeWsClient } from './receiver-ws.js';
import { IncrementalSha256 } from './sha256-stream.js';

export interface KeyValueStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export type ReceiverItemStage =
  | 'QUEUED_DOWNLOAD'
  | 'DOWNLOADING'
  | 'QUEUED_EXTRACT'
  | 'EXTRACTING'
  | 'COMPLETED'
  | 'FAILED';

export interface ReceiverTransferItemDto {
  transferId: string;
  originalName: string;
  isFolderZipped: boolean;
  fileSizeBytes: number;
  downloadedBytes: number;
  sha256Hash: string;
  uploadedByUsername: string;
  uploadedByFullName: string;
  sourceDeviceName: string;
  stage: ReceiverItemStage;
  extractedFilesCount: number;
  currentEntry: string | null;
  attemptCount: number;
  errorCode: TransferErrorCode | string | null;
  errorMessage: string | null;
  updatedAt: string;
}

export interface ReceiverEngineSnapshot {
  apiBaseUrl: string;
  deviceName: string;
  machineFingerprint: string;
  targetDirectoryLabel: string | null;
  directoryPermissionGranted: boolean;
  currentUser: UserDto | null;
  registeredDevice: DeviceDto | null;
  wsConnected: boolean;
  activeDownloadsCount: number;
  activeExtractionsCount: number;
  queuedDownloadsCount: number;
  queuedExtractionsCount: number;
  peakConcurrentDownloadsObserved: number;
  peakConcurrentExtractionsObserved: number;
  items: ReceiverTransferItemDto[];
}

export interface ReceiverEngineOptions {
  storage: KeyValueStore;
  extractor: PayloadExtractorAdapter;
  fetchImpl?: typeof fetch;
  enableWebSocket?: boolean;
  webSocketFactory?: (url: string) => WebSocket;
  maxConcurrentDownloads?: number;
  maxConcurrentExtractions?: number;
  pollIntervalMs?: number;
  retryBaseDelayMs?: number;
  maxDownloadChecksumRetries?: number;
  onStateChange?: (snapshot: ReceiverEngineSnapshot) => void;
}

interface VerifiedPayloadJob {
  transferId: string;
  payloadBytes: Uint8Array;
}

function generateReceiverFingerprint(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `us-chrome-${hex}`;
}

/**
 * UI-Independent US Receiver Core Engine (reusable across Chrome Web Receiver and `ReceiverPortable.exe`).
 * Enforces strict Traffic Shaping when 20-50 Vietnam staff transmit concurrently:
 * - FIFO Download Pool: Max 2 parallel streams directly from Cloudflare R2 (`RECEIVER_MAX_CONCURRENT_DOWNLOADS = 2`).
 * - Bounded Memory Backpressure: Pauses pulling new R2 downloads when >= 2 verified payloads are waiting for extraction.
 * - Sequential Extractor: Max 1 extraction & disk write at a time (`RECEIVER_MAX_CONCURRENT_EXTRACTS = 1`).
 * - Streaming Incremental SHA-256 verification during download (auto-discards & retries up to 3x on mismatch).
 */
export class ReceiverEngine {
  public readonly api: ReceiverControlPlaneClient;

  private readonly storage: KeyValueStore;
  private readonly extractor: PayloadExtractorAdapter;
  private readonly fetchFn: typeof fetch;
  private readonly enableWebSocket: boolean;
  private readonly webSocketFactory?: (url: string) => WebSocket;
  private readonly maxConcurrentDownloads: number;
  private readonly maxConcurrentExtractions: number;
  private readonly pollIntervalMs: number;
  private readonly retryBaseDelayMs: number;
  private readonly maxDownloadChecksumRetries: number;
  private readonly onStateChange?: (snapshot: ReceiverEngineSnapshot) => void;

  private wsClient: ReceiverRealtimeWsClient | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private wsConnected = false;
  private directoryPermissionGranted = false;
  private targetDirectoryLabel: string | null = null;

  private currentUser: UserDto | null = null;
  private registeredDevice: DeviceDto | null = null;

  // FIFO Traffic Shaping Queues & Concurrency Counters
  private readonly itemsMap = new Map<string, ReceiverTransferItemDto>();
  private readonly downloadQueue: string[] = [];
  private readonly extractQueue: VerifiedPayloadJob[] = [];
  private readonly activeOrQueuedIds = new Set<string>();

  private activeDownloadsCount = 0;
  private activeExtractionsCount = 0;
  private peakConcurrentDownloadsObserved = 0;
  private peakConcurrentExtractionsObserved = 0;

  constructor(options: ReceiverEngineOptions) {
    this.storage = options.storage;
    this.extractor = options.extractor;
    this.fetchFn = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.enableWebSocket = options.enableWebSocket ?? true;
    this.webSocketFactory = options.webSocketFactory;
    this.maxConcurrentDownloads =
      options.maxConcurrentDownloads ?? RECEIVER_MAX_CONCURRENT_DOWNLOADS;
    this.maxConcurrentExtractions =
      options.maxConcurrentExtractions ?? RECEIVER_MAX_CONCURRENT_EXTRACTS;
    this.pollIntervalMs = options.pollIntervalMs ?? RECEIVER_POLL_FALLBACK_MS;
    this.retryBaseDelayMs = options.retryBaseDelayMs ?? 500;
    this.maxDownloadChecksumRetries = options.maxDownloadChecksumRetries ?? 3;
    this.onStateChange = options.onStateChange;

    if (!this.storage.getItem('us_machine_fingerprint')) {
      this.storage.setItem(
        'us_machine_fingerprint',
        generateReceiverFingerprint(),
      );
    }
    if (!this.storage.getItem('us_device_name')) {
      this.storage.setItem('us_device_name', 'US-Remote-Chrome-Shop');
    }
    if (!this.storage.getItem('us_api_base_url')) {
      this.storage.setItem('us_api_base_url', 'http://127.0.0.1:8787');
    }

    this.restoreSessionFromStorage();

    this.api = new ReceiverControlPlaneClient({
      getApiBaseUrl: () =>
        this.storage.getItem('us_api_base_url') ?? 'http://127.0.0.1:8787',
      getAccessToken: () => this.storage.getItem('us_access_token'),
      getDeviceId: () => this.registeredDevice?.id ?? null,
      getMachineFingerprint: () =>
        this.storage.getItem('us_machine_fingerprint') ?? '',
      fetchImpl: this.fetchFn,
      retryBaseDelayMs: this.retryBaseDelayMs,
    });
  }

  async initialize(): Promise<void> {
    if (this.storage.getItem('us_access_token')) {
      try {
        await this.refreshSessionAndApproval();
      } catch {
        // Offline at startup: start reconnect loops
        this.syncBackgroundLoops();
      }
    }
    this.emitSnapshot();
  }

  shutdown(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.wsClient) {
      this.wsClient.stop();
      this.wsClient = null;
    }
    this.extractor.dispose?.();
  }

  getSnapshot(): ReceiverEngineSnapshot {
    const items = [...this.itemsMap.values()].sort((a, b) =>
      b.updatedAt.localeCompare(a.updatedAt),
    );

    return {
      apiBaseUrl:
        this.storage.getItem('us_api_base_url') ?? 'http://127.0.0.1:8787',
      deviceName:
        this.storage.getItem('us_device_name') ?? 'US-Remote-Chrome-Shop',
      machineFingerprint:
        this.storage.getItem('us_machine_fingerprint') ?? '',
      targetDirectoryLabel: this.targetDirectoryLabel,
      directoryPermissionGranted: this.directoryPermissionGranted,
      currentUser: this.currentUser,
      registeredDevice: this.registeredDevice,
      wsConnected: this.wsConnected,
      activeDownloadsCount: this.activeDownloadsCount,
      activeExtractionsCount: this.activeExtractionsCount,
      queuedDownloadsCount: this.downloadQueue.length,
      queuedExtractionsCount: this.extractQueue.length,
      peakConcurrentDownloadsObserved: this.peakConcurrentDownloadsObserved,
      peakConcurrentExtractionsObserved: this.peakConcurrentExtractionsObserved,
      items,
    };
  }

  setDirectoryAccessState(input: {
    granted: boolean;
    label: string | null;
  }): void {
    this.directoryPermissionGranted = input.granted;
    this.targetDirectoryLabel = input.label;
    this.reportReceiverQueueTelemetry();
    this.emitSnapshot();

    if (input.granted) {
      void this.pollPendingQueueFromServer();
      this.pumpPipelines();
    }
  }

  async login(input: {
    apiBaseUrl: string;
    username: string;
    password: string;
    deviceName?: string;
  }): Promise<ReceiverEngineSnapshot> {
    const cleanUrl = input.apiBaseUrl.trim().replace(/\/+$/, '');
    this.storage.setItem('us_api_base_url', cleanUrl);
    if (input.deviceName && input.deviceName.trim()) {
      this.storage.setItem('us_device_name', input.deviceName.trim());
    }

    const loginRes = await this.api.login(
      cleanUrl,
      input.username,
      input.password,
    );
    this.storage.setItem('us_access_token', loginRes.accessToken);
    this.storage.setItem('us_current_user', JSON.stringify(loginRes.user));
    this.currentUser = loginRes.user;

    const regRes = await this.api.registerReceiverDevice({
      deviceName:
        this.storage.getItem('us_device_name') ?? 'US-Remote-Chrome-Shop',
      machineFingerprint:
        this.storage.getItem('us_machine_fingerprint') ?? '',
      targetPath: this.targetDirectoryLabel ?? 'D:\\Shop',
    });
    this.registeredDevice = regRes.device;
    this.storage.setItem('us_registered_device', JSON.stringify(regRes.device));

    this.syncBackgroundLoops();
    if (this.registeredDevice.isApproved && this.directoryPermissionGranted) {
      await this.pollPendingQueueFromServer();
    }

    this.emitSnapshot();
    return this.getSnapshot();
  }

  logout(): ReceiverEngineSnapshot {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.wsClient) {
      this.wsClient.stop();
      this.wsClient = null;
    }

    this.storage.removeItem('us_access_token');
    this.storage.removeItem('us_current_user');
    this.storage.removeItem('us_registered_device');
    this.currentUser = null;
    this.registeredDevice = null;
    this.wsConnected = false;

    this.emitSnapshot();
    return this.getSnapshot();
  }

  async refreshSessionAndApproval(): Promise<ReceiverEngineSnapshot> {
    if (!this.storage.getItem('us_access_token')) {
      return this.getSnapshot();
    }

    const meRes = await this.api.getMe();
    this.currentUser = meRes.user;
    this.storage.setItem('us_current_user', JSON.stringify(meRes.user));

    const regRes = await this.api.registerReceiverDevice({
      deviceName:
        this.storage.getItem('us_device_name') ?? 'US-Remote-Chrome-Shop',
      machineFingerprint:
        this.storage.getItem('us_machine_fingerprint') ?? '',
      targetPath: this.targetDirectoryLabel ?? 'D:\\Shop',
    });
    this.registeredDevice = regRes.device;
    this.storage.setItem('us_registered_device', JSON.stringify(regRes.device));

    this.syncBackgroundLoops();
    if (this.registeredDevice.isApproved) {
      await this.pollPendingQueueFromServer();
    }

    this.emitSnapshot();
    return this.getSnapshot();
  }

  /**
   * Handles realtime WebSocket events from `TransferHubDO` (`NEW_FILE_AVAILABLE`, cancellation, revocation).
   */
  handleWsEvent(event: WsServerMessage): void {
    if (event.type === 'NEW_FILE_AVAILABLE') {
      const t = event.transfer;
      this.enqueueTransfer(
        {
          transferId: t.id,
          originalName: t.originalName,
          isFolderZipped: t.isFolderZipped,
          fileSizeBytes: t.fileSizeBytes,
          sha256Hash: t.sha256Hash,
          uploadedByUsername: t.uploadedByUsername,
          uploadedByFullName: t.uploadedByFullName,
          sourceDeviceName: t.sourceDeviceName,
        },
        Boolean(event.isRetryNotify),
      );
      return;
    }

    if (
      event.type === 'TRANSFER_STATE_CHANGED' &&
      event.status === 'CANCELLED'
    ) {
      const idx = this.downloadQueue.indexOf(event.transferId);
      if (idx >= 0) {
        this.downloadQueue.splice(idx, 1);
      }
      this.activeOrQueuedIds.delete(event.transferId);
      const existing = this.itemsMap.get(event.transferId);
      if (existing) {
        existing.stage = 'FAILED';
        existing.errorCode = 'FORCE_CANCELLED';
        existing.errorMessage = event.errorMessage ?? 'Cancelled by Administrator.';
        existing.updatedAt = event.updatedAt;
        this.emitSnapshot();
      }
      return;
    }

    if (event.type === 'ERROR_NOTICE' && event.code === 'SESSION_REVOKED') {
      if (this.registeredDevice) {
        this.registeredDevice = { ...this.registeredDevice, isApproved: false };
      }
      this.syncBackgroundLoops();
      this.emitSnapshot();
    }
  }

  /**
   * Enqueues a transfer into the FIFO download queue (deduplicated unless `forceRequeue` from Admin Retry Notify).
   */
  enqueueTransfer(
    meta: {
      transferId: string;
      originalName: string;
      isFolderZipped: boolean;
      fileSizeBytes: number;
      sha256Hash: string;
      uploadedByUsername: string;
      uploadedByFullName: string;
      sourceDeviceName: string;
    },
    forceRequeue = false,
  ): void {
    const existing = this.itemsMap.get(meta.transferId);

    if (this.activeOrQueuedIds.has(meta.transferId)) {
      return;
    }

    if (
      existing &&
      !forceRequeue &&
      (existing.stage === 'COMPLETED' || existing.stage === 'FAILED')
    ) {
      return;
    }

    const nowIso = new Date().toISOString();
    this.itemsMap.set(meta.transferId, {
      transferId: meta.transferId,
      originalName: meta.originalName,
      isFolderZipped: meta.isFolderZipped,
      fileSizeBytes: meta.fileSizeBytes,
      downloadedBytes: 0,
      sha256Hash: meta.sha256Hash.toLowerCase(),
      uploadedByUsername: meta.uploadedByUsername,
      uploadedByFullName: meta.uploadedByFullName,
      sourceDeviceName: meta.sourceDeviceName,
      stage: 'QUEUED_DOWNLOAD',
      extractedFilesCount: 0,
      currentEntry: null,
      attemptCount: 0,
      errorCode: null,
      errorMessage: null,
      updatedAt: nowIso,
    });

    this.activeOrQueuedIds.add(meta.transferId);
    this.downloadQueue.push(meta.transferId);
    this.reportReceiverQueueTelemetry();
    this.emitSnapshot();
    this.pumpPipelines();
  }

  /**
   * Polling fallback & startup catch-up from `/api/transfers/receiver/queue`.
   */
  async pollPendingQueueFromServer(): Promise<void> {
    if (!this.registeredDevice?.isApproved) {
      return;
    }

    try {
      const { queue } = await this.api.fetchPendingQueue();
      for (const item of queue) {
        this.enqueueTransfer({
          transferId: item.id,
          originalName: item.originalName,
          isFolderZipped: item.isFolderZipped,
          fileSizeBytes: item.fileSizeBytes,
          sha256Hash: item.sha256Hash,
          uploadedByUsername: item.username ?? 'staff',
          uploadedByFullName: item.userFullName ?? 'Vietnam Staff',
          sourceDeviceName: item.sourceDeviceName ?? 'VN-PC',
        });
      }
    } catch {
      // Transient offline error; next poll or WebSocket reconnect will catch up
    }
  }

  clearFinishedHistory(): void {
    for (const [id, item] of this.itemsMap.entries()) {
      if (item.stage === 'COMPLETED' || item.stage === 'FAILED') {
        this.itemsMap.delete(id);
      }
    }
    this.emitSnapshot();
  }

  // ==========================================================================
  // FIFO Traffic Shaper: Max 2 R2 Downloads + Bounded Backpressure + 1 Sequential Extract
  // ==========================================================================

  private pumpPipelines(): void {
    if (!this.directoryPermissionGranted || !this.registeredDevice?.isApproved) {
      return;
    }

    // 1. Pump Sequential Extraction Worker (Strictly Max 1 concurrent extraction)
    while (
      this.activeExtractionsCount < this.maxConcurrentExtractions &&
      this.extractQueue.length > 0
    ) {
      const nextExtractJob = this.extractQueue.shift()!;
      this.activeExtractionsCount++;
      if (this.activeExtractionsCount > this.peakConcurrentExtractionsObserved) {
        this.peakConcurrentExtractionsObserved = this.activeExtractionsCount;
      }
      void this.runExtractionTask(nextExtractJob);
    }

    // 2. Pump R2 Download Pool (Max 2 concurrent downloads + backpressure cap of 2 buffered payloads)
    const maxBufferedExtracts = this.maxConcurrentDownloads;
    while (
      this.activeDownloadsCount < this.maxConcurrentDownloads &&
      this.extractQueue.length < maxBufferedExtracts &&
      this.downloadQueue.length > 0
    ) {
      const nextTransferId = this.downloadQueue.shift()!;
      this.activeDownloadsCount++;
      if (this.activeDownloadsCount > this.peakConcurrentDownloadsObserved) {
        this.peakConcurrentDownloadsObserved = this.activeDownloadsCount;
      }
      void this.runDownloadTask(nextTransferId);
    }

    this.reportReceiverQueueTelemetry();
  }

  private async runDownloadTask(transferId: string): Promise<void> {
    const item = this.itemsMap.get(transferId);
    if (!item) {
      this.activeDownloadsCount--;
      this.activeOrQueuedIds.delete(transferId);
      this.pumpPipelines();
      return;
    }

    try {
      item.stage = 'DOWNLOADING';
      item.updatedAt = new Date().toISOString();
      this.emitSnapshot();

      await this.api
        .sendAck(transferId, { status: 'DOWNLOADING' })
        .catch(() => undefined);

      let verifiedBytes: Uint8Array | null = null;
      let lastChecksumError: string | null = null;

      // Retry download automatically up to `maxDownloadChecksumRetries` times on network or SHA-256 mismatch
      for (
        let attempt = 1;
        attempt <= this.maxDownloadChecksumRetries;
        attempt++
      ) {
        item.attemptCount = attempt;
        item.downloadedBytes = 0;
        this.emitSnapshot();

        try {
          const dlMeta = await this.api.getDownloadUrl(transferId);
          const expectedSha256 = dlMeta.sha256Hash.trim().toLowerCase();

          const res = await this.fetchFn(dlMeta.downloadUrl, { method: 'GET' });
          if (!res.ok) {
            throw new Error(
              `R2 Presigned GET failed with HTTP ${res.status}`,
            );
          }

          const hasher = new IncrementalSha256();
          const chunks: Uint8Array[] = [];
          let totalRead = 0;

          if (res.body) {
            const reader = res.body.getReader();
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              if (value && value.byteLength > 0) {
                hasher.update(value);
                chunks.push(value);
                totalRead += value.byteLength;
                item.downloadedBytes = totalRead;
                this.emitSnapshot();
              }
            }
          } else {
            const buf = new Uint8Array(await res.arrayBuffer());
            hasher.update(buf);
            chunks.push(buf);
            totalRead = buf.byteLength;
            item.downloadedBytes = totalRead;
          }

          const actualSha256 = hasher.digestHex().toLowerCase();
          if (actualSha256 !== expectedSha256) {
            // Immediately discard corrupted chunks and retry download!
            chunks.length = 0;
            lastChecksumError = `SHA-256 mismatch (expected ${expectedSha256.slice(0, 16)}…, received ${actualSha256.slice(0, 16)}…)`;
            if (attempt < this.maxDownloadChecksumRetries) {
              await new Promise((r) =>
                setTimeout(r, backoffMs(attempt, this.retryBaseDelayMs)),
              );
              continue;
            }
            throw new ReceiverExtractionError(
              'CHECKSUM_MISMATCH',
              `${lastChecksumError} after ${attempt} download attempts.`,
            );
          }

          // Concatenate verified chunks into contiguous payload for Web Worker zero-copy transfer
          const assembled = new Uint8Array(totalRead);
          let offset = 0;
          for (const c of chunks) {
            assembled.set(c, offset);
            offset += c.byteLength;
          }
          chunks.length = 0;
          verifiedBytes = assembled;
          break;
        } catch (err) {
          if (err instanceof ReceiverExtractionError) {
            throw err;
          }
          if (attempt >= this.maxDownloadChecksumRetries) {
            throw new ReceiverExtractionError(
              'R2_DOWNLOAD_FAILED',
              err instanceof Error ? err.message : String(err),
            );
          }
          await new Promise((r) =>
            setTimeout(r, backoffMs(attempt, this.retryBaseDelayMs)),
          );
        }
      }

      if (!verifiedBytes) {
        throw new ReceiverExtractionError(
          'CHECKSUM_MISMATCH',
          lastChecksumError ?? 'Failed to verify SHA-256 digest.',
        );
      }

      item.stage = 'QUEUED_EXTRACT';
      item.updatedAt = new Date().toISOString();
      this.extractQueue.push({
        transferId,
        payloadBytes: verifiedBytes,
      });
      this.emitSnapshot();
    } catch (err) {
      const errorCode: TransferErrorCode =
        err instanceof ReceiverExtractionError
          ? err.errorCode
          : 'R2_DOWNLOAD_FAILED';
      const errorMessage = err instanceof Error ? err.message : String(err);

      item.stage = 'FAILED';
      item.errorCode = errorCode;
      item.errorMessage = errorMessage;
      item.updatedAt = new Date().toISOString();
      this.activeOrQueuedIds.delete(transferId);

      await this.api
        .sendAck(transferId, {
          status: 'FAILED',
          errorCode,
          errorMessage,
        })
        .catch(() => undefined);

      this.emitSnapshot();
    } finally {
      this.activeDownloadsCount--;
      this.pumpPipelines();
    }
  }

  private async runExtractionTask(job: VerifiedPayloadJob): Promise<void> {
    const item = this.itemsMap.get(job.transferId);
    if (!item) {
      this.activeExtractionsCount--;
      this.activeOrQueuedIds.delete(job.transferId);
      this.pumpPipelines();
      return;
    }

    try {
      item.stage = 'EXTRACTING';
      item.updatedAt = new Date().toISOString();
      this.reportReceiverQueueTelemetry();
      this.emitSnapshot();

      await this.api
        .sendAck(job.transferId, { status: 'EXTRACTING' })
        .catch(() => undefined);

      const extractResult = await this.extractor.extractAndWrite({
        transferId: job.transferId,
        originalName: item.originalName,
        isFolderZipped: item.isFolderZipped,
        payloadBytes: job.payloadBytes,
        onProgress: ({ extractedFiles, currentEntry }) => {
          item.extractedFilesCount = extractedFiles;
          item.currentEntry = currentEntry;
          this.emitSnapshot();
        },
      });

      item.extractedFilesCount = extractResult.extractedFilesCount;
      item.currentEntry = null;
      item.stage = 'COMPLETED';
      item.errorCode = null;
      item.errorMessage = null;
      item.updatedAt = new Date().toISOString();

      await this.api.sendAck(job.transferId, { status: 'COMPLETED' });
      this.emitSnapshot();
    } catch (err) {
      const errorCode: TransferErrorCode =
        err instanceof ReceiverExtractionError
          ? err.errorCode
          : 'EXTRACTION_FAILED';
      const errorMessage = err instanceof Error ? err.message : String(err);

      item.stage = 'FAILED';
      item.errorCode = errorCode;
      item.errorMessage = errorMessage;
      item.updatedAt = new Date().toISOString();

      await this.api
        .sendAck(job.transferId, {
          status: 'FAILED',
          errorCode,
          errorMessage,
        })
        .catch(() => undefined);

      this.emitSnapshot();
    } finally {
      // Release payload reference immediately for GC
      job.payloadBytes = new Uint8Array(0);
      this.activeExtractionsCount--;
      this.activeOrQueuedIds.delete(job.transferId);
      this.pumpPipelines();
    }
  }

  private syncBackgroundLoops(): void {
    const ready = Boolean(
      this.currentUser &&
        this.registeredDevice?.isApproved &&
        this.storage.getItem('us_access_token'),
    );

    if (!ready) {
      if (this.wsClient) {
        this.wsClient.stop();
        this.wsClient = null;
      }
      if (this.pollTimer) {
        clearInterval(this.pollTimer);
        this.pollTimer = null;
      }
      return;
    }

    if (this.enableWebSocket && !this.wsClient) {
      this.wsClient = new ReceiverRealtimeWsClient({
        getWsUrl: () => this.buildWsUrl(),
        webSocketFactory: this.webSocketFactory,
        onMessage: (ev) => this.handleWsEvent(ev),
        onConnectionChange: (connected) => {
          this.wsConnected = connected;
          if (connected) {
            this.reportReceiverQueueTelemetry();
            void this.pollPendingQueueFromServer();
          }
          this.emitSnapshot();
        },
      });
      this.wsClient.start();
    }

    if (!this.pollTimer) {
      this.pollTimer = setInterval(() => {
        void this.pollPendingQueueFromServer();
      }, this.pollIntervalMs);
    }
  }

  private reportReceiverQueueTelemetry(): void {
    if (!this.wsClient) {
      return;
    }
    const extractingItem = [...this.itemsMap.values()].find(
      (i) => i.stage === 'EXTRACTING',
    );
    this.wsClient.send({
      type: 'RECEIVER_QUEUE_STATUS',
      activeDownloads: this.activeDownloadsCount,
      queuedItems: this.downloadQueue.length + this.extractQueue.length,
      extractingTransferId: extractingItem?.transferId ?? null,
      directoryPermissionGranted: this.directoryPermissionGranted,
    });
  }

  private buildWsUrl(): string | null {
    const token = this.storage.getItem('us_access_token');
    const dev = this.registeredDevice;
    if (!token || !dev || !dev.isApproved) {
      return null;
    }
    const apiBase = (
      this.storage.getItem('us_api_base_url') ?? 'http://127.0.0.1:8787'
    ).replace(/\/+$/, '');
    const wsBase = apiBase.replace(/^http:/i, 'ws:').replace(/^https:/i, 'wss:');
    const fp = this.storage.getItem('us_machine_fingerprint') ?? '';
    return `${wsBase}/api/ws?token=${encodeURIComponent(token)}&deviceId=${encodeURIComponent(dev.id)}&fingerprint=${encodeURIComponent(fp)}`;
  }

  private restoreSessionFromStorage(): void {
    const u = this.storage.getItem('us_current_user');
    if (u) {
      try {
        this.currentUser = JSON.parse(u) as UserDto;
      } catch {
        this.currentUser = null;
      }
    }
    const d = this.storage.getItem('us_registered_device');
    if (d) {
      try {
        this.registeredDevice = JSON.parse(d) as DeviceDto;
      } catch {
        this.registeredDevice = null;
      }
    }
  }

  private emitSnapshot(): void {
    this.onStateChange?.(this.getSnapshot());
  }
}
