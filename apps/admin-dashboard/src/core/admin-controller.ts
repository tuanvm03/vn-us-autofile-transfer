import {
  RETRY_BASE_DELAY_MS,
  RETRY_MAX_DELAY_MS,
  WS_PING_INTERVAL_MS,
  type AuditAction,
  type AuditLogDto,
  type CreateUserRequestDto,
  type DeviceDto,
  type TransferDto,
  type TransferStatus,
  type UpdateUserRequestDto,
  type UserDto,
  type WsServerMessage,
} from '@autofile/shared';
import { AdminControlPlaneClient } from './admin-api.js';

export interface AdminKvStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface TransferFilterState {
  status?: TransferStatus | '';
  userId?: string;
  search?: string;
  onlyErrors?: boolean;
  onlyDuplicates?: boolean;
}

export interface AuditFilterState {
  transferId?: string;
  userId?: string;
  action?: AuditAction | string;
}

export interface AdminDashboardSnapshot {
  apiBaseUrl: string;
  currentAdmin: UserDto | null;
  wsConnected: boolean;
  users: UserDto[];
  devices: (DeviceDto & { directoryPermissionGranted?: boolean })[];
  transfers: TransferDto[];
  transfersTotal: number;
  auditLogs: AuditLogDto[];
  auditLogsTotal: number;
  transferFilters: TransferFilterState;
  auditFilters: AuditFilterState;
  duplicateSha256Set: string[];
}

export interface AdminControllerOptions {
  storage: AdminKvStorage;
  fetchImpl?: typeof fetch;
  enableWebSocket?: boolean;
  webSocketFactory?: (url: string) => WebSocket;
  onStateChange?: (snapshot: AdminDashboardSnapshot) => void;
}

/**
 * Stateful realtime orchestrator for the Admin Dashboard.
 * Maintains live WebSocket synchronization with `TransferHubDO` for ~50 VN staff,
 * US Remote Receiver online presence, transfer state changes, and security audit trails.
 */
export class AdminDashboardController {
  public readonly api: AdminControlPlaneClient;

  private readonly storage: AdminKvStorage;
  private readonly enableWebSocket: boolean;
  private readonly webSocketFactory?: (url: string) => WebSocket;
  private readonly onStateChange?: (snapshot: AdminDashboardSnapshot) => void;

  private currentAdmin: UserDto | null = null;
  private ws: WebSocket | null = null;
  private wsConnected = false;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempt = 0;
  private stopped = false;

  private users: UserDto[] = [];
  private devices: Array<DeviceDto & { directoryPermissionGranted?: boolean }> = [];
  private transfers: TransferDto[] = [];
  private transfersTotal = 0;
  private auditLogs: AuditLogDto[] = [];
  private auditLogsTotal = 0;

  private transferFilters: TransferFilterState = {};
  private auditFilters: AuditFilterState = {};

  constructor(options: AdminControllerOptions) {
    this.storage = options.storage;
    this.enableWebSocket = options.enableWebSocket ?? true;
    this.webSocketFactory = options.webSocketFactory;
    this.onStateChange = options.onStateChange;

    if (!this.storage.getItem('adm_api_base_url')) {
      this.storage.setItem('adm_api_base_url', 'http://127.0.0.1:8787');
    }

    const cachedAdmin = this.storage.getItem('adm_current_user');
    if (cachedAdmin) {
      try {
        this.currentAdmin = JSON.parse(cachedAdmin) as UserDto;
      } catch {
        this.currentAdmin = null;
      }
    }

    this.api = new AdminControlPlaneClient({
      getApiBaseUrl: () =>
        this.storage.getItem('adm_api_base_url') ?? 'http://127.0.0.1:8787',
      getAccessToken: () => this.storage.getItem('adm_access_token'),
      fetchImpl: options.fetchImpl,
    });
  }

  async initialize(): Promise<void> {
    if (this.storage.getItem('adm_access_token')) {
      try {
        const me = await this.api.getMe();
        this.currentAdmin = me.user;
        this.storage.setItem('adm_current_user', JSON.stringify(me.user));
        await this.refreshAllData();
        this.connectWebSocket();
      } catch {
        this.logout();
      }
    }
    this.emit();
  }

  shutdown(): void {
    this.stopped = true;
    this.disconnectWebSocket();
  }

  getSnapshot(): AdminDashboardSnapshot {
    // Identify SHA-256 hashes appearing more than once in active view or flagged in audit logs
    const hashCounts = new Map<string, number>();
    for (const t of this.transfers) {
      hashCounts.set(t.sha256Hash, (hashCounts.get(t.sha256Hash) ?? 0) + 1);
    }
    for (const log of this.auditLogs) {
      if (
        (log.action === 'TRANSFER_DEDUP_BLOCKED' ||
          log.action === 'TRANSFER_DEDUP_FORCED') &&
        typeof log.metadata?.['sha256Hash'] === 'string'
      ) {
        const h = log.metadata['sha256Hash'];
        hashCounts.set(h, Math.max(2, hashCounts.get(h) ?? 2));
      }
    }

    const duplicateHashes = new Set<string>();
    for (const [hash, cnt] of hashCounts.entries()) {
      if (cnt > 1) {
        duplicateHashes.add(hash);
      }
    }

    let visibleTransfers = [...this.transfers];
    if (this.transferFilters.onlyErrors) {
      visibleTransfers = visibleTransfers.filter(
        (t) => t.status === 'FAILED' || Boolean(t.errorCode),
      );
    }
    if (this.transferFilters.onlyDuplicates) {
      visibleTransfers = visibleTransfers.filter((t) =>
        duplicateHashes.has(t.sha256Hash),
      );
    }

    return {
      apiBaseUrl:
        this.storage.getItem('adm_api_base_url') ?? 'http://127.0.0.1:8787',
      currentAdmin: this.currentAdmin,
      wsConnected: this.wsConnected,
      users: [...this.users],
      devices: [...this.devices],
      transfers: visibleTransfers,
      transfersTotal: this.transfersTotal,
      auditLogs: [...this.auditLogs],
      auditLogsTotal: this.auditLogsTotal,
      transferFilters: { ...this.transferFilters },
      auditFilters: { ...this.auditFilters },
      duplicateSha256Set: [...duplicateHashes],
    };
  }

  async login(input: {
    apiBaseUrl: string;
    username: string;
    password: string;
  }): Promise<AdminDashboardSnapshot> {
    const cleanUrl = input.apiBaseUrl.trim().replace(/\/+$/, '');
    this.storage.setItem('adm_api_base_url', cleanUrl);

    const res = await this.api.login(cleanUrl, input.username, input.password);
    this.storage.setItem('adm_access_token', res.accessToken);
    this.storage.setItem('adm_current_user', JSON.stringify(res.user));
    this.currentAdmin = res.user;
    this.stopped = false;

    await this.refreshAllData();
    this.connectWebSocket();
    this.emit();
    return this.getSnapshot();
  }

  logout(): AdminDashboardSnapshot {
    this.disconnectWebSocket();
    this.storage.removeItem('adm_access_token');
    this.storage.removeItem('adm_current_user');
    this.currentAdmin = null;
    this.users = [];
    this.devices = [];
    this.transfers = [];
    this.auditLogs = [];
    this.emit();
    return this.getSnapshot();
  }

  async refreshAllData(): Promise<void> {
    const [usersRes, devicesRes, transfersRes, auditsRes] = await Promise.all([
      this.api.listUsers({ pageSize: 100 }),
      this.api.listDevices(),
      this.api.listTransfers({
        pageSize: 100,
        status: this.transferFilters.status || undefined,
        userId: this.transferFilters.userId || undefined,
        search: this.transferFilters.search || undefined,
      }),
      this.api.listAuditLogs({
        pageSize: 100,
        transferId: this.auditFilters.transferId || undefined,
        userId: this.auditFilters.userId || undefined,
        action: this.auditFilters.action || undefined,
      }),
    ]);

    this.users = usersRes.items;
    this.devices = devicesRes.devices;
    this.transfers = transfersRes.items;
    this.transfersTotal = transfersRes.total;
    this.auditLogs = auditsRes.items;
    this.auditLogsTotal = auditsRes.total;
    this.emit();
  }

  // ==========================================================================
  // User Management Actions
  // ==========================================================================

  async createUser(payload: CreateUserRequestDto): Promise<UserDto> {
    const { user } = await this.api.createUser(payload);
    this.users = [...this.users, user].sort((a, b) =>
      a.username.localeCompare(b.username),
    );
    this.emit();
    return user;
  }

  async updateUser(
    userId: string,
    payload: UpdateUserRequestDto,
  ): Promise<UserDto> {
    const { user } = await this.api.updateUser(userId, payload);
    this.users = this.users.map((u) => (u.id === userId ? user : u));
    if (payload.isActive === false) {
      this.devices = this.devices.map((d) =>
        d.userId === userId ? { ...d, isOnline: false } : d,
      );
    }
    this.emit();
    return user;
  }

  async resetUserPassword(userId: string, newPassword: string): Promise<void> {
    await this.api.resetUserPassword(userId, newPassword);
  }

  // ==========================================================================
  // Device Approval / Revocation Actions
  // ==========================================================================

  async setDeviceApproval(
    deviceId: string,
    isApproved: boolean,
    targetPath?: string | null,
  ): Promise<DeviceDto> {
    const { device } = await this.api.updateDeviceApproval(deviceId, {
      isApproved,
      ...(targetPath !== undefined ? { targetPath } : {}),
    });
    this.devices = this.devices.map((d) => (d.id === deviceId ? device : d));
    this.emit();
    return device;
  }

  // ==========================================================================
  // Transfer Filtering, Retry Notify & Force Cancel Actions
  // ==========================================================================

  async setTransferFilters(next: TransferFilterState): Promise<void> {
    this.transferFilters = { ...next };
    const res = await this.api.listTransfers({
      pageSize: 100,
      status: this.transferFilters.status || undefined,
      userId: this.transferFilters.userId || undefined,
      search: this.transferFilters.search || undefined,
    });
    this.transfers = res.items;
    this.transfersTotal = res.total;
    this.emit();
  }

  async retryNotifyTransfer(transferId: string): Promise<void> {
    const res = await this.api.retryNotifyTransfer(transferId);
    this.transfers = this.transfers.map((t) =>
      t.id === transferId
        ? {
            ...t,
            status: res.status as TransferStatus,
            errorCode: null,
            errorMessage: null,
          }
        : t,
    );
    await this.refreshAuditLogsOnly();
    this.emit();
  }

  async forceCancelTransfer(transferId: string): Promise<void> {
    await this.api.forceCancelTransfer(transferId);
    this.transfers = this.transfers.map((t) =>
      t.id === transferId
        ? {
            ...t,
            status: 'CANCELLED',
            errorCode: 'FORCE_CANCELLED',
          }
        : t,
    );
    await this.refreshAuditLogsOnly();
    this.emit();
  }

  // ==========================================================================
  // Audit Logs Filtering
  // ==========================================================================

  async setAuditFilters(next: AuditFilterState): Promise<void> {
    this.auditFilters = { ...next };
    await this.refreshAuditLogsOnly();
    this.emit();
  }

  private async refreshAuditLogsOnly(): Promise<void> {
    const res = await this.api.listAuditLogs({
      pageSize: 100,
      transferId: this.auditFilters.transferId || undefined,
      userId: this.auditFilters.userId || undefined,
      action: this.auditFilters.action || undefined,
    });
    this.auditLogs = res.items;
    this.auditLogsTotal = res.total;
  }

  // ==========================================================================
  // Realtime WebSocket Event Handling
  // ==========================================================================

  handleWsEvent(event: WsServerMessage): void {
    if (event.type === 'DEVICE_PRESENCE_CHANGED') {
      const idx = this.devices.findIndex((d) => d.id === event.deviceId);
      if (idx >= 0) {
        this.devices[idx] = {
          ...this.devices[idx]!,
          isOnline: event.isOnline,
          lastSeenAt: event.lastSeenAt,
          ...(event.directoryPermissionGranted !== undefined
            ? { directoryPermissionGranted: event.directoryPermissionGranted }
            : {}),
        };
        this.emit();
      } else {
        void this.api.listDevices().then((res) => {
          this.devices = res.devices;
          this.emit();
        });
      }
      return;
    }

    if (event.type === 'NEW_FILE_AVAILABLE') {
      const t = event.transfer;
      const idx = this.transfers.findIndex((item) => item.id === t.id);
      if (idx >= 0) {
        this.transfers[idx] = {
          ...this.transfers[idx]!,
          status: 'READY_FOR_DOWNLOAD',
          uploadedAt: t.uploadedAt,
        };
      } else {
        this.transfers.unshift({
          id: t.id,
          userId: '',
          username: t.uploadedByUsername,
          userFullName: t.uploadedByFullName,
          sourceDeviceId: '',
          sourceDeviceName: t.sourceDeviceName,
          targetDeviceId: t.targetDeviceId,
          originalName: t.originalName,
          storedObjectKey: t.storedObjectKey,
          isFolderZipped: t.isFolderZipped,
          fileSizeBytes: t.fileSizeBytes,
          sha256Hash: t.sha256Hash,
          r2UploadId: null,
          totalParts: 1,
          status: 'READY_FOR_DOWNLOAD',
          errorCode: null,
          errorMessage: null,
          createdAt: t.uploadedAt,
          uploadedAt: t.uploadedAt,
          completedAt: null,
        });
        this.transfersTotal++;
      }
      this.emit();
      return;
    }

    if (event.type === 'TRANSFER_STATE_CHANGED') {
      const idx = this.transfers.findIndex(
        (item) => item.id === event.transferId,
      );
      if (idx >= 0) {
        this.transfers[idx] = {
          ...this.transfers[idx]!,
          status: event.status,
          errorCode: event.errorCode,
          errorMessage: event.errorMessage,
          ...(event.status === 'COMPLETED' ||
          event.status === 'FAILED' ||
          event.status === 'CANCELLED'
            ? { completedAt: event.updatedAt }
            : {}),
        };
        this.emit();
      } else {
        // Fetch freshly initiated transfer from API so full sender/device join info appears live
        void this.api
          .listTransfers({
            pageSize: 100,
            status: this.transferFilters.status || undefined,
            userId: this.transferFilters.userId || undefined,
            search: this.transferFilters.search || undefined,
          })
          .then((res) => {
            this.transfers = res.items;
            this.transfersTotal = res.total;
            this.emit();
          })
          .catch(() => undefined);
      }
    }
  }

  private connectWebSocket(): void {
    if (!this.enableWebSocket || this.stopped) {
      return;
    }
    this.clearWsTimers();

    const token = this.storage.getItem('adm_access_token');
    if (!token || !this.currentAdmin) {
      return;
    }

    const baseUrl = (
      this.storage.getItem('adm_api_base_url') ?? 'http://127.0.0.1:8787'
    ).replace(/\/+$/, '');
    const wsBase = baseUrl.replace(/^http:/i, 'ws:').replace(/^https:/i, 'wss:');
    const url = `${wsBase}/api/ws?token=${encodeURIComponent(token)}`;

    try {
      const factory = this.webSocketFactory ?? ((u: string) => new WebSocket(u));
      const socket = factory(url);
      this.ws = socket;

      socket.onopen = () => {
        this.reconnectAttempt = 0;
        this.wsConnected = true;
        this.emit();
        this.pingTimer = setInterval(() => {
          if (this.ws && this.ws.readyState === 1) {
            this.ws.send(
              JSON.stringify({
                type: 'PING',
                sentAt: new Date().toISOString(),
              }),
            );
          }
        }, WS_PING_INTERVAL_MS);
      };

      socket.onmessage = (ev: MessageEvent) => {
        if (typeof ev.data !== 'string') return;
        try {
          const parsed = JSON.parse(ev.data) as WsServerMessage;
          if (parsed && typeof parsed === 'object' && 'type' in parsed) {
            this.handleWsEvent(parsed);
          }
        } catch {
          // Ignore malformed frame
        }
      };

      socket.onclose = () => {
        this.wsConnected = false;
        this.emit();
        if (!this.stopped && this.currentAdmin) {
          this.reconnectAttempt++;
          const delay = Math.min(
            RETRY_MAX_DELAY_MS,
            RETRY_BASE_DELAY_MS *
              Math.pow(2, Math.min(5, this.reconnectAttempt - 1)),
          );
          this.reconnectTimer = setTimeout(() => {
            this.reconnectTimer = null;
            this.connectWebSocket();
          }, delay);
        }
      };
    } catch {
      this.wsConnected = false;
      this.emit();
    }
  }

  private disconnectWebSocket(): void {
    this.clearWsTimers();
    if (this.ws) {
      try {
        this.ws.onopen = null;
        this.ws.onmessage = null;
        this.ws.onclose = null;
        this.ws.onerror = null;
        this.ws.close(1000, 'Admin logged out');
      } catch {
        // Ignore
      }
      this.ws = null;
    }
    this.wsConnected = false;
  }

  private clearWsTimers(): void {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private emit(): void {
    this.onStateChange?.(this.getSnapshot());
  }
}
