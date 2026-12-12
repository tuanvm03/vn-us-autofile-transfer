import {
  HEADER_DEVICE_ID,
  HEADER_MACHINE_FINGERPRINT,
  RETRY_BASE_DELAY_MS,
  RETRY_MAX_ATTEMPTS,
  RETRY_MAX_DELAY_MS,
  type ApiErrorResponse,
  type ApiResponse,
  type CompletedPartDto,
  type DeviceDto,
  type DuplicateTransferConflictDto,
  type InitTransferRequestDto,
  type InitTransferResponseDto,
  type LoginResponseDto,
  type PresignPartsResponseDto,
  type RegisterDeviceRequestDto,
  type TransferDto,
  type UserDto,
} from '@autofile/shared';
import type { UsReceiverPresenceDto } from '../shared-ipc.js';

export class ControlPlaneHttpError extends Error {
  public readonly status: number;
  public readonly code: string;
  public readonly details?: unknown;

  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = 'ControlPlaneHttpError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export class DedupConflictError extends ControlPlaneHttpError {
  public readonly conflict: DuplicateTransferConflictDto;

  constructor(message: string, conflict: DuplicateTransferConflictDto) {
    super(409, 'DUPLICATE_FILE_24H', message, conflict);
    this.name = 'DedupConflictError';
    this.conflict = conflict;
  }
}

export interface ApiClientContext {
  getApiBaseUrl(): string;
  getAccessToken(): string | null;
  getDeviceId(): string | null;
  getMachineFingerprint(): string;
  fetchImpl?: typeof fetch;
  retryBaseDelayMs?: number;
}

export function computeBackoffDelayMs(
  attempt: number,
  baseDelayMs = RETRY_BASE_DELAY_MS,
  maxDelayMs = RETRY_MAX_DELAY_MS,
): number {
  const exp = Math.min(maxDelayMs, baseDelayMs * Math.pow(2, attempt - 1));
  const jitter = Math.floor(Math.random() * Math.min(250, baseDelayMs));
  return exp + jitter;
}

export async function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return;
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('Aborted'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);

    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('Aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export class ControlPlaneApiClient {
  private readonly ctx: ApiClientContext;
  private readonly fetchFn: typeof fetch;
  private readonly retryBaseDelayMs: number;

  constructor(ctx: ApiClientContext) {
    this.ctx = ctx;
    this.fetchFn = ctx.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.retryBaseDelayMs = ctx.retryBaseDelayMs ?? RETRY_BASE_DELAY_MS;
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

  async registerDevice(
    payload: RegisterDeviceRequestDto,
  ): Promise<{ device: DeviceDto; alreadyRegistered: boolean }> {
    return this.request<{ device: DeviceDto; alreadyRegistered: boolean }>(
      '/api/devices/register',
      {
        method: 'POST',
        body: JSON.stringify(payload),
      },
    );
  }

  async getMyDevicesAndReceivers(): Promise<{
    myDevices: DeviceDto[];
    usReceivers: UsReceiverPresenceDto[];
  }> {
    return this.request<{
      myDevices: DeviceDto[];
      usReceivers: UsReceiverPresenceDto[];
    }>('/api/devices/mine', { method: 'GET' });
  }

  async initTransfer(
    payload: InitTransferRequestDto,
    signal?: AbortSignal,
  ): Promise<InitTransferResponseDto> {
    return this.request<InitTransferResponseDto>(
      '/api/transfers/init',
      {
        method: 'POST',
        body: JSON.stringify(payload),
        signal,
      },
      { requireDeviceHeaders: true, retryable: true },
    );
  }

  async presignParts(
    transferId: string,
    partNumbers: number[],
    signal?: AbortSignal,
  ): Promise<PresignPartsResponseDto> {
    return this.request<PresignPartsResponseDto>(
      `/api/transfers/${encodeURIComponent(transferId)}/presign-parts`,
      {
        method: 'POST',
        body: JSON.stringify({ partNumbers }),
        signal,
      },
      { requireDeviceHeaders: true, retryable: true },
    );
  }

  async checkpointPart(
    transferId: string,
    part: CompletedPartDto,
    signal?: AbortSignal,
  ): Promise<void> {
    await this.request<{ recorded: boolean }>(
      `/api/transfers/${encodeURIComponent(transferId)}/parts`,
      {
        method: 'POST',
        body: JSON.stringify(part),
        signal,
      },
      { requireDeviceHeaders: true, retryable: false },
    );
  }

  async completeTransfer(
    transferId: string,
    parts: CompletedPartDto[],
    signal?: AbortSignal,
  ): Promise<{ transferId: string; status: string; uploadedAt: string }> {
    return this.request<{ transferId: string; status: string; uploadedAt: string }>(
      `/api/transfers/${encodeURIComponent(transferId)}/complete`,
      {
        method: 'POST',
        body: JSON.stringify({ parts }),
        signal,
      },
      { requireDeviceHeaders: true, retryable: true },
    );
  }

  async cancelTransfer(transferId: string): Promise<void> {
    await this.request(
      `/api/transfers/${encodeURIComponent(transferId)}/cancel`,
      { method: 'POST' },
      { retryable: false },
    );
  }

  async getTransfer(transferId: string): Promise<{ transfer: TransferDto }> {
    return this.request<{ transfer: TransferDto }>(
      `/api/transfers/${encodeURIComponent(transferId)}`,
      { method: 'GET' },
      { retryable: false },
    );
  }

  private async request<T>(
    path: string,
    init: RequestInit,
    opts?: {
      baseUrlOverride?: string;
      includeAuth?: boolean;
      requireDeviceHeaders?: boolean;
      retryable?: boolean;
    },
  ): Promise<T> {
    const baseUrl = (opts?.baseUrlOverride ?? this.ctx.getApiBaseUrl()).replace(/\/+$/, '');
    const url = `${baseUrl}${path}`;

    const headers = new Headers(init.headers);
    if (init.body && !headers.has('Content-Type')) {
      headers.set('Content-Type', 'application/json');
    }

    if (opts?.includeAuth !== false) {
      const token = this.ctx.getAccessToken();
      if (token) {
        headers.set('Authorization', `Bearer ${token}`);
      }
    }

    if (opts?.requireDeviceHeaders) {
      const deviceId = this.ctx.getDeviceId();
      if (deviceId) {
        headers.set(HEADER_DEVICE_ID, deviceId);
      }
      headers.set(HEADER_MACHINE_FINGERPRINT, this.ctx.getMachineFingerprint());
    }

    const maxAttempts = opts?.retryable ? RETRY_MAX_ATTEMPTS : 1;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const res = await this.fetchFn(url, { ...init, headers });
        const json = (await res.json()) as ApiResponse<T>;

        if (res.ok && json.success) {
          return json.data;
        }

        const errEnvelope = json as ApiErrorResponse;
        const code = errEnvelope.error?.code ?? `HTTP_${res.status}`;
        const msg = errEnvelope.error?.message ?? `Request failed with HTTP ${res.status}`;
        const details = errEnvelope.error?.details;

        if (res.status === 409 && code === 'DUPLICATE_FILE_24H' && details) {
          throw new DedupConflictError(msg, details as DuplicateTransferConflictDto);
        }

        const isTransientHttp =
          res.status === 408 || res.status === 429 || res.status >= 500;

        if (isTransientHttp && attempt < maxAttempts) {
          await sleepWithAbort(
            computeBackoffDelayMs(attempt, this.retryBaseDelayMs),
            init.signal ?? undefined,
          );
          continue;
        }

        throw new ControlPlaneHttpError(res.status, code, msg, details);
      } catch (err) {
        if (err instanceof ControlPlaneHttpError) {
          throw err;
        }
        if (init.signal?.aborted || attempt >= maxAttempts) {
          throw err;
        }
        await sleepWithAbort(
          computeBackoffDelayMs(attempt, this.retryBaseDelayMs),
          init.signal ?? undefined,
        );
      }
    }

    throw new Error('Exhausted retry attempts');
  }
}
