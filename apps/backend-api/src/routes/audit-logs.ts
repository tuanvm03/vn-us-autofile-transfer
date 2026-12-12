import {
  AUDIT_ACTIONS,
  type AuditLogDto,
  type PaginatedResult,
} from '@autofile/shared';
import { Hono } from 'hono';
import { requireAuth, requireRole } from '../middleware/auth.js';
import type { AppEnv } from '../types.js';
import { jsonOk } from '../utils/http.js';

interface DbAuditJoinedRow {
  id: string;
  transfer_id: string | null;
  user_id: string | null;
  username: string | null;
  device_id: string | null;
  device_name: string | null;
  action: string;
  metadata_json: string | null;
  created_at: string;
}

function safeParseMetadata(raw: string | null): Record<string, unknown> | null {
  if (!raw) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export function createAuditLogRoutes(): Hono<AppEnv> {
  const router = new Hono<AppEnv>();

  router.use('*', requireAuth, requireRole('ADMIN'));

  // GET /api/audit-logs - Paginated security & operational trail
  router.get('/', async (c) => {
    const page = Math.max(1, Number.parseInt(c.req.query('page') ?? '1', 10) || 1);
    const pageSize = Math.min(
      100,
      Math.max(1, Number.parseInt(c.req.query('pageSize') ?? '50', 10) || 50),
    );
    const transferId = c.req.query('transferId');
    const userId = c.req.query('userId');
    const deviceId = c.req.query('deviceId');
    const action = c.req.query('action');

    const whereClauses: string[] = [];
    const params: unknown[] = [];

    if (transferId) {
      whereClauses.push(`a.transfer_id = ?`);
      params.push(transferId);
    }
    if (userId) {
      whereClauses.push(`a.user_id = ?`);
      params.push(userId);
    }
    if (deviceId) {
      whereClauses.push(`a.device_id = ?`);
      params.push(deviceId);
    }
    if (action && (AUDIT_ACTIONS as readonly string[]).includes(action)) {
      whereClauses.push(`a.action = ?`);
      params.push(action);
    }

    const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';

    const countRow = await c.env.DB.prepare(
      `SELECT COUNT(*) AS cnt FROM audit_logs a ${whereSql}`,
    )
      .bind(...params)
      .first<{ cnt: number }>();

    const offset = (page - 1) * pageSize;
    const rows = await c.env.DB.prepare(
      `SELECT a.id, a.transfer_id, a.user_id, u.username,
              a.device_id, d.device_name, a.action, a.metadata_json, a.created_at
       FROM audit_logs a
       LEFT JOIN users u ON u.id = a.user_id
       LEFT JOIN devices d ON d.id = a.device_id
       ${whereSql}
       ORDER BY a.created_at DESC
       LIMIT ? OFFSET ?`,
    )
      .bind(...params, pageSize, offset)
      .all<DbAuditJoinedRow>();

    const items: AuditLogDto[] = (rows.results ?? []).map((row) => ({
      id: row.id,
      transferId: row.transfer_id,
      userId: row.user_id,
      username: row.username,
      deviceId: row.device_id,
      deviceName: row.device_name,
      action: row.action,
      metadata: safeParseMetadata(row.metadata_json),
      createdAt: row.created_at,
    }));

    const result: PaginatedResult<AuditLogDto> = {
      items,
      total: countRow?.cnt ?? 0,
      page,
      pageSize,
    };

    return jsonOk(c, result);
  });

  return router;
}
