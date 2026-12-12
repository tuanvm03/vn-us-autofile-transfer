import type {
  ApiErrorResponse,
  ApiResponse,
  AuditAction,
  AuditLogDto,
  CreateUserRequestDto,
  DeviceDto,
  DeviceType,
  LoginResponseDto,
  PaginatedResult,
  TransferDto,
  TransferStatus,
  UpdateDeviceApprovalRequestDto,
  UpdateUserRequestDto,
  UserDto,
  UserRole,
} from '@autofile/shared';

export class AdminApiError extends Error {
  public readonly status: number;
  public readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'AdminApiError';
    this.status = status;
    this.code = code;
  }
}

export interface AdminApiClientOptions {
  getApiBaseUrl(): string;
  getAccessToken(): string | null;
  fetchImpl?: typeof fetch;
}

export class AdminControlPlaneClient {
  private readonly opts: AdminApiClientOptions;
  private readonly fetchFn: typeof fetch;

  constructor(opts: AdminApiClientOptions) {
    this.opts = opts;
    this.fetchFn = opts.fetchImpl ?? globalThis.fetch.bind(globalThis);
  }

  async login(
    apiBaseUrl: string,
    username: string,
    password: string,
  ): Promise<LoginResponseDto> {
    const res = await this.request<LoginResponseDto>(
      '/api/auth/login',
      {
        method: 'POST',
        body: JSON.stringify({ username, password }),
      },
      { baseUrlOverride: apiBaseUrl, includeAuth: false },
    );

    if (res.user.role !== 'ADMIN') {
      throw new AdminApiError(
        403,
        'ADMIN_ROLE_REQUIRED',
        'Tài khoản này không có quyền Quản trị viên (ADMIN).',
      );
    }

    return res;
  }

  async getMe(): Promise<{ user: UserDto }> {
    const res = await this.request<{ user: UserDto }>('/api/auth/me', {
      method: 'GET',
    });
    if (res.user.role !== 'ADMIN') {
      throw new AdminApiError(
        403,
        'ADMIN_ROLE_REQUIRED',
        'Yêu cầu quyền Quản trị viên (ADMIN).',
      );
    }
    return res;
  }

  // ==========================================================================
  // ~50 Staff & Admin User Management
  // ==========================================================================

  async listUsers(query?: {
    page?: number;
    pageSize?: number;
    role?: UserRole;
    isActive?: boolean;
    search?: string;
  }): Promise<PaginatedResult<UserDto>> {
    const qs = new URLSearchParams();
    if (query?.page) qs.set('page', String(query.page));
    qs.set('pageSize', String(query?.pageSize ?? 100));
    if (query?.role) qs.set('role', query.role);
    if (typeof query?.isActive === 'boolean') {
      qs.set('isActive', String(query.isActive));
    }
    if (query?.search?.trim()) qs.set('search', query.search.trim());

    return this.request<PaginatedResult<UserDto>>(
      `/api/users?${qs.toString()}`,
      { method: 'GET' },
    );
  }

  async createUser(payload: CreateUserRequestDto): Promise<{ user: UserDto }> {
    return this.request<{ user: UserDto }>('/api/users', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  async updateUser(
    userId: string,
    payload: UpdateUserRequestDto,
  ): Promise<{ user: UserDto }> {
    return this.request<{ user: UserDto }>(
      `/api/users/${encodeURIComponent(userId)}`,
      {
        method: 'PATCH',
        body: JSON.stringify(payload),
      },
    );
  }

  async resetUserPassword(
    userId: string,
    newPassword: string,
  ): Promise<{ reset: boolean; userId: string }> {
    return this.request<{ reset: boolean; userId: string }>(
      `/api/users/${encodeURIComponent(userId)}/reset-password`,
      {
        method: 'POST',
        body: JSON.stringify({ newPassword }),
      },
    );
  }

  // ==========================================================================
  // Device RBAC Approval & Online Presence (VN Uploaders & US Receiver)
  // ==========================================================================

  async listDevices(query?: {
    deviceType?: DeviceType;
    isApproved?: boolean;
    isOnline?: boolean;
  }): Promise<{ devices: DeviceDto[] }> {
    const qs = new URLSearchParams();
    if (query?.deviceType) qs.set('deviceType', query.deviceType);
    if (typeof query?.isApproved === 'boolean') {
      qs.set('isApproved', String(query.isApproved));
    }
    if (typeof query?.isOnline === 'boolean') {
      qs.set('isOnline', String(query.isOnline));
    }
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return this.request<{ devices: DeviceDto[] }>(`/api/devices${suffix}`, {
      method: 'GET',
    });
  }

  async updateDeviceApproval(
    deviceId: string,
    payload: UpdateDeviceApprovalRequestDto,
  ): Promise<{ device: DeviceDto }> {
    return this.request<{ device: DeviceDto }>(
      `/api/devices/${encodeURIComponent(deviceId)}/approval`,
      {
        method: 'PATCH',
        body: JSON.stringify(payload),
      },
    );
  }

  // ==========================================================================
  // Realtime Transfers Monitoring, Retry Notify & Force Cancel
  // ==========================================================================

  async listTransfers(query?: {
    page?: number;
    pageSize?: number;
    status?: TransferStatus;
    userId?: string;
    search?: string;
  }): Promise<PaginatedResult<TransferDto>> {
    const qs = new URLSearchParams();
    if (query?.page) qs.set('page', String(query.page));
    qs.set('pageSize', String(query?.pageSize ?? 50));
    if (query?.status) qs.set('status', query.status);
    if (query?.userId) qs.set('userId', query.userId);
    if (query?.search?.trim()) qs.set('search', query.search.trim());

    return this.request<PaginatedResult<TransferDto>>(
      `/api/transfers?${qs.toString()}`,
      { method: 'GET' },
    );
  }

  async retryNotifyTransfer(
    transferId: string,
  ): Promise<{ retried: boolean; transferId: string; status: string }> {
    return this.request<{ retried: boolean; transferId: string; status: string }>(
      `/api/transfers/${encodeURIComponent(transferId)}/retry-notify`,
      { method: 'POST' },
    );
  }

  async forceCancelTransfer(
    transferId: string,
  ): Promise<{ cancelled: boolean; transferId: string; status: string }> {
    return this.request<{
      cancelled: boolean;
      transferId: string;
      status: string;
    }>(`/api/transfers/${encodeURIComponent(transferId)}/cancel`, {
      method: 'POST',
    });
  }

  // ==========================================================================
  // Audit & Security Logs
  // ==========================================================================

  async listAuditLogs(query?: {
    page?: number;
    pageSize?: number;
    transferId?: string;
    userId?: string;
    action?: AuditAction | string;
  }): Promise<PaginatedResult<AuditLogDto>> {
    const qs = new URLSearchParams();
    if (query?.page) qs.set('page', String(query.page));
    qs.set('pageSize', String(query?.pageSize ?? 50));
    if (query?.transferId?.trim()) qs.set('transferId', query.transferId.trim());
    if (query?.userId?.trim()) qs.set('userId', query.userId.trim());
    if (query?.action?.trim()) qs.set('action', query.action.trim());

    return this.request<PaginatedResult<AuditLogDto>>(
      `/api/audit-logs?${qs.toString()}`,
      { method: 'GET' },
    );
  }

  private async request<T>(
    path: string,
    init: RequestInit,
    cfg?: { baseUrlOverride?: string; includeAuth?: boolean },
  ): Promise<T> {
    const baseUrl = (cfg?.baseUrlOverride ?? this.opts.getApiBaseUrl()).replace(
      /\/+$/,
      '',
    );
    const headers = new Headers(init.headers);
    if (init.body && !headers.has('Content-Type')) {
      headers.set('Content-Type', 'application/json');
    }

    if (cfg?.includeAuth !== false) {
      const token = this.opts.getAccessToken();
      if (token) {
        headers.set('Authorization', `Bearer ${token}`);
      }
    }

    const res = await this.fetchFn(`${baseUrl}${path}`, { ...init, headers });
    const body = (await res.json()) as ApiResponse<T>;

    if (res.ok && body.success) {
      return body.data;
    }

    const err = body as ApiErrorResponse;
    throw new AdminApiError(
      res.status,
      err.error?.code ?? `HTTP_${res.status}`,
      err.error?.message ?? `Request failed with HTTP ${res.status}`,
    );
  }
}
