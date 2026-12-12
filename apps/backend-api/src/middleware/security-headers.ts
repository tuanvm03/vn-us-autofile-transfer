import {
  HEADER_DEVICE_ID,
  HEADER_MACHINE_FINGERPRINT,
  HEADER_REQUEST_ID,
} from '@autofile/shared';
import { cors } from 'hono/cors';
import { createMiddleware } from 'hono/factory';
import type { AppEnv } from '../types.js';

/**
 * Attaches a unique Request ID and strict HTTP security headers to every Control Plane response.
 */
export const requestContextAndSecurityHeaders = createMiddleware<AppEnv>(async (c, next) => {
  const incomingReqId = c.req.header(HEADER_REQUEST_ID);
  const requestId =
    incomingReqId && /^[a-zA-Z0-9_-]{8,64}$/.test(incomingReqId)
      ? incomingReqId
      : crypto.randomUUID();

  c.set('requestId', requestId);

  await next();

  c.header('X-Request-Id', requestId);
  c.header('X-Content-Type-Options', 'nosniff');
  c.header('X-Frame-Options', 'DENY');
  c.header('Referrer-Policy', 'no-referrer');
  c.header('Cache-Control', 'no-store');
});

/**
 * Dynamic CORS middleware honoring `ALLOWED_ORIGINS` (comma-separated list or `*`).
 */
export const dynamicCors = createMiddleware<AppEnv>(async (c, next) => {
  const rawAllowed = (c.env.ALLOWED_ORIGINS ?? '*').trim();
  const allowedList =
    rawAllowed === '*'
      ? null
      : rawAllowed
          .split(',')
          .map((item) => item.trim())
          .filter(Boolean);

  const middleware = cors({
    origin: (requestOrigin) => {
      if (!allowedList) {
        return requestOrigin || '*';
      }
      if (requestOrigin && allowedList.includes(requestOrigin)) {
        return requestOrigin;
      }
      return '';
    },
    allowMethods: ['GET', 'POST', 'PATCH', 'PUT', 'DELETE', 'OPTIONS'],
    allowHeaders: [
      'Content-Type',
      'Authorization',
      HEADER_DEVICE_ID,
      HEADER_MACHINE_FINGERPRINT,
      HEADER_REQUEST_ID,
    ],
    exposeHeaders: ['X-Request-Id'],
    maxAge: 86400,
  });

  return middleware(c, next);
});
