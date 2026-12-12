import { Hono } from 'hono';
import {
  requireApprovedDevice,
  requireAuth,
  requireRole,
} from './middleware/auth.js';
import {
  dynamicCors,
  requestContextAndSecurityHeaders,
} from './middleware/security-headers.js';
import { createAuditLogRoutes } from './routes/audit-logs.js';
import { createAuthRoutes } from './routes/auth.js';
import { createDeviceRoutes } from './routes/devices.js';
import { createTransferRoutes } from './routes/transfers.js';
import { createUserRoutes } from './routes/users.js';
import { createWsRoutes } from './routes/ws.js';
import type { R2StorageProvider } from './services/r2-storage.js';
import type { AppEnv } from './types.js';
import { AppHttpError, jsonError, jsonOk } from './utils/http.js';

const EXPECTED_TABLES = [
  'audit_logs',
  'devices',
  'transfer_parts',
  'transfers',
  'users',
] as const;

export interface CreateAppOptions {
  r2Storage?: R2StorageProvider;
}

export function createApp(options: CreateAppOptions = {}): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  app.use('*', requestContextAndSecurityHeaders);
  app.use('*', dynamicCors);

  // System Health & D1 Schema Verification Endpoint
  app.get('/api/health', async (c) => {
    const rows = await c.env.DB.prepare(
      `SELECT name FROM sqlite_master
       WHERE type = 'table'
         AND name IN ('users', 'devices', 'transfers', 'transfer_parts', 'audit_logs')
       ORDER BY name ASC`,
    ).all<{ name: string }>();

    const existingTables = (rows.results ?? []).map((r) => r.name);
    const schemaReady = EXPECTED_TABLES.every((tbl) => existingTables.includes(tbl));

    return jsonOk(c, {
      service: 'vn-us-autofile-api',
      phase: 'phase-2-backend-core',
      controlPlaneOnly: true,
      dbReady: schemaReady,
      tables: existingTables,
      timestamp: new Date().toISOString(),
    });
  });

  // Core Phase 2 Feature Routers
  app.route('/api/auth', createAuthRoutes());
  app.route('/api/users', createUserRoutes());
  app.route('/api/devices', createDeviceRoutes());
  app.route('/api/transfers', createTransferRoutes(options.r2Storage));
  app.route('/api/audit-logs', createAuditLogRoutes());
  app.route('/api/ws', createWsRoutes());

  // Diagnostic RBAC Gate Routes (backward-compatible with Phase 1 Foundation checks)
  app.get('/api/admin/ping', requireAuth, requireRole('ADMIN'), (c) => {
    return jsonOk(c, {
      adminVerified: true,
      user: c.get('authUser'),
    });
  });

  app.get('/api/devices/verify-gate', requireAuth, requireApprovedDevice(), (c) => {
    return jsonOk(c, {
      deviceVerified: true,
      device: c.get('approvedDevice'),
    });
  });

  app.notFound((c) => {
    return jsonError(c, 404, 'ROUTE_NOT_FOUND', `Route ${c.req.method} ${c.req.path} not found.`);
  });

  app.onError((err, c) => {
    if (err instanceof AppHttpError) {
      return jsonError(c, err.status, err.code, err.message, err.details);
    }

    console.error('[Unhandled Worker Error]', err);
    return jsonError(
      c,
      500,
      'INTERNAL_SERVER_ERROR',
      'An unexpected internal server error occurred.',
    );
  });

  return app;
}
