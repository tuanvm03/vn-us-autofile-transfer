import type { ApiErrorResponse, ApiSuccessResponse } from '@autofile/shared';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import type { AppContext } from '../types.js';

export class AppHttpError extends Error {
  public readonly status: ContentfulStatusCode;
  public readonly code: string;
  public readonly details?: unknown;

  constructor(
    status: ContentfulStatusCode,
    code: string,
    message: string,
    details?: unknown,
  ) {
    super(message);
    this.name = 'AppHttpError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export function jsonOk<T>(
  c: AppContext,
  data: T,
  status: ContentfulStatusCode = 200,
): Response {
  const payload: ApiSuccessResponse<T> = {
    success: true,
    data,
    requestId: c.get('requestId'),
  };
  return c.json(payload, status);
}

export function jsonError<TDetails = unknown>(
  c: AppContext,
  status: ContentfulStatusCode,
  code: string,
  message: string,
  details?: TDetails,
): Response {
  const payload: ApiErrorResponse<TDetails> = {
    success: false,
    error: {
      code,
      message,
      ...(details !== undefined ? { details } : {}),
    },
    requestId: c.get('requestId'),
  };
  return c.json(payload, status);
}
