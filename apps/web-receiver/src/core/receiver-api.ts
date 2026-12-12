import {
  HEADER_DEVICE_ID,
  HEADER_MACHINE_FINGERPRINT,
  RETRY_BASE_DELAY_MS,
  RETRY_MAX_ATTEMPTS,
  RETRY_MAX_DELAY_MS,
  type ApiErrorResponse,
  type ApiResponse,
  type DeviceDto,
  type DownloadTransferUrlResponseDto,
  type LoginResponseDto,
  type TransferAckRequestDto,
  type TransferDto,
  type UserDto,
} from '@autofile/shared';

export class ReceiverHttpError extends Error {
  public readonly status: number;
  public readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'ReceiverHttpError';
    this.status = status;
    this.code = code;
  }
}

export interface ReceiverApiClientOptions {
  getApiBaseUrl(): string;
  getAccessToken(): string | null;
  getDeviceId(): string | null;
  getMachineFingerprint(): string;
  fetchImpl?: typeof fetch;
  retryBaseDelayMs?: number;
}

export function backoffMs(attempt: number, baseMs = RETRY_BASE_DELAY_MS): number {
  const exp = Math.min(RETRY_MAX_DELAY_MS, baseMs * Math.pow(2, attempt - 1));
  return exp + Math.floor(Math.random() * Math.min(200, baseMs));
}

export class ReceiverControlPlaneClient {
  private readonly opts: ReceiverApiClientOptions;
  private readonly fetchFn: typeof fetch;
  private readonly retryBaseMs: number;

  constructor(opts: ReceiverApiClientOptions) {
    this.opts = opts;
    this.fetchFn = opts.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.retryBaseMs = opts.retryBaseDelayMs ?? RETRY_BASE_DELAY_MS;
  }

  async login(
    apiBaseUrl: string,
    username: string,
    password: string,
  ): Promise<LoginResponseDto> {
    return this.request<LoginResponseDto>(
      '/api/auth/login',
      {
        method: 'POST',
        body: JSON.stringify({ username, password }),
      },
      { baseUrlOverride: apiBaseUrl, includeAuth: false },
    );
  }

  async getMe(): Promise<{ user: UserDto }> {
    return this.request<{ user: UserDto }>('/api/auth/me', { method: 'GET' });
  }

  async registerReceiverDevice(input: {
    deviceName: string;
    machineFingerprint: string;
    targetPath?: string | null;
  }): Promise<{ device: DeviceDto; alreadyRegistered: boolean }> {
    return this.request<{ device: DeviceDto; alreadyRegistered: boolean }>(
      '/api/devices/register',
      {
        method: 'POST',
        body: JSON.stringify({
          deviceName: input.deviceName,
          deviceType: 'RECEIVER_US',
          machineFingerprint: input.machineFingerprint,
          targetPath: input.targetPath ?? 'D:\\Shop',
        }),
      },
    );
  }

  async fetchPendingQueue(): Promise<{ queue: TransferDto[] }> {
    return this.request<{ queue: TransferDto[] }>(
      '/api/transfers/receiver/queue',
      { method: 'GET' },
      { requireDeviceHeaders: true, retryable: true },
    );
  }

  async getDownloadUrl(
    transferId: string,
  ): Promise<DownloadTransferUrlResponseDto> {
    return this.request<DownloadTransferUrlResponseDto>(
      `/api/transfers/${encodeURIComponent(transferId)}/download-url`,
      { method: 'GET' },
      { requireDeviceHeaders: true, retryable: true },
    );
  }

  async sendAck(
    transferId: string,
    payload: TransferAckRequestDto,
  ): Promise<{ transferId: string; status: string; updatedAt: string }> {
    return this.request<{ transferId: string; status: string; updatedAt: string }>(
      `/api/transfers/${encodeURIComponent(transferId)}/ack`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      },
      { requireDeviceHeaders: true, retryable: true },
    );
  }

  private async request<T>(
    path: string,
    init: RequestInit,
    cfg?: {
      baseUrlOverride?: string;
      includeAuth?: boolean;
      requireDeviceHeaders?: boolean;
      retryable?: boolean;
    },
  ): Promise<T> {
    const baseUrl = (cfg?.baseUrlOverride ?? this.opts.getApiBaseUrl()).replace(
      /\/+$/,
      '',
    );
    const url = `${baseUrl}${path}`;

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

    if (cfg?.requireDeviceHeaders) {
      const devId = this.opts.getDeviceId();
      if (devId) {
        headers.set(HEADER_DEVICE_ID, devId);
      }
      headers.set(HEADER_MACHINE_FINGERPRINT, this.opts.getMachineFingerprint());
    }

    const maxAttempts = cfg?.retryable ? RETRY_MAX_ATTEMPTS : 1;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const res = await this.fetchFn(url, { ...init, headers });
        const body = (await res.json()) as ApiResponse<T>;

        if (res.ok && body.success) {
          return body.data;
        }

        const errBody = body as ApiErrorResponse;
        const code = errBody.error?.code ?? `HTTP_${res.status}`;
        const message =
          errBody.error?.message ?? `Control Plane error (HTTP ${res.status})`;

        const isTransient =
          res.status === 408 || res.status === 429 || res.status >= 500;

        if (isTransient && attempt < maxAttempts) {
          await new Promise((r) =>
            setTimeout(r, backoffMs(attempt, this.retryBaseMs)),
          );
          continue;
        }

        throw new ReceiverHttpError(res.status, code, message);
      } catch (err) {
        if (err instanceof ReceiverHttpError || attempt >= maxAttempts) {
          throw err;
        }
        await new Promise((r) =>
          setTimeout(r, backoffMs(attempt, this.retryBaseMs)),
        );
      }
    }

    throw new Error('Exhausted Control Plane request retries');
  }
}
