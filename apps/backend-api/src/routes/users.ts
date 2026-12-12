import {
  USER_ROLES,
  type CreateUserRequestDto,
  type PaginatedResult,
  type ResetPasswordRequestDto,
  type UpdateUserRequestDto,
  type UserDto,
  type UserRole,
} from '@autofile/shared';
import { Hono } from 'hono';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { disconnectRevokedPeer } from '../services/hub-client.js';
import type { AppEnv } from '../types.js';
import { writeAuditLog } from '../utils/audit.js';
import { hashPassword } from '../utils/crypto.js';
import { AppHttpError, jsonOk } from '../utils/http.js';
import { mapDbUserToDto } from './auth.js';

interface DbUserPublicRow {
  id: string;
  username: string;
  full_name: string;
  role: UserRole;
  is_active: number;
  created_at: string;
  updated_at: string;
}

const USERNAME_REGEX = /^[a-zA-Z0-9._-]{3,40}$/;

export function createUserRoutes(): Hono<AppEnv> {
  const router = new Hono<AppEnv>();

  router.use('*', requireAuth, requireRole('ADMIN'));

  // GET /api/users - Paginated & filterable staff list (~50 staff + admins)
  router.get('/', async (c) => {
    const page = Math.max(1, Number.parseInt(c.req.query('page') ?? '1', 10) || 1);
    const pageSize = Math.min(
      100,
      Math.max(1, Number.parseInt(c.req.query('pageSize') ?? '50', 10) || 50),
    );
    const roleFilter = c.req.query('role');
    const isActiveFilter = c.req.query('isActive');
    const search = (c.req.query('search') ?? '').trim();

    const whereClauses: string[] = [];
    const params: unknown[] = [];

    if (roleFilter && (USER_ROLES as readonly string[]).includes(roleFilter)) {
      whereClauses.push(`role = ?`);
      params.push(roleFilter);
    }

    if (isActiveFilter === 'true' || isActiveFilter === 'false') {
      whereClauses.push(`is_active = ?`);
      params.push(isActiveFilter === 'true' ? 1 : 0);
    }

    if (search) {
      whereClauses.push(`(username LIKE ? OR full_name LIKE ?)`);
      params.push(`%${search}%`, `%${search}%`);
    }

    const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';

    const countRow = await c.env.DB.prepare(`SELECT COUNT(*) AS cnt FROM users ${whereSql}`)
      .bind(...params)
      .first<{ cnt: number }>();

    const offset = (page - 1) * pageSize;
    const listRes = await c.env.DB.prepare(
      `SELECT id, username, full_name, role, is_active, created_at, updated_at
       FROM users
       ${whereSql}
       ORDER BY role ASC, username ASC
       LIMIT ? OFFSET ?`,
    )
      .bind(...params, pageSize, offset)
      .all<DbUserPublicRow>();

    const result: PaginatedResult<UserDto> = {
      items: (listRes.results ?? []).map(mapDbUserToDto),
      total: countRow?.cnt ?? 0,
      page,
      pageSize,
    };

    return jsonOk(c, result);
  });

  // POST /api/users - Create staff/admin account
  router.post('/', async (c) => {
    const adminUser = c.get('authUser');
    let body: Partial<CreateUserRequestDto>;
    try {
      body = (await c.req.json()) as Partial<CreateUserRequestDto>;
    } catch {
      throw new AppHttpError(400, 'INVALID_JSON', 'Request body must be valid JSON.');
    }

    const username = typeof body.username === 'string' ? body.username.trim() : '';
    const password = typeof body.password === 'string' ? body.password : '';
    const fullName = typeof body.fullName === 'string' ? body.fullName.trim() : '';
    const role = body.role;

    if (!USERNAME_REGEX.test(username)) {
      throw new AppHttpError(
        400,
        'INVALID_USERNAME',
        'Username must be 3-40 characters containing letters, numbers, dots, underscores, or hyphens.',
      );
    }

    if (password.length < 6) {
      throw new AppHttpError(
        400,
        'WEAK_PASSWORD',
        'Password must be at least 6 characters long.',
      );
    }

    if (!fullName || fullName.length > 100) {
      throw new AppHttpError(
        400,
        'INVALID_FULL_NAME',
        'Full name is required (max 100 characters).',
      );
    }

    if (!role || !(USER_ROLES as readonly string[]).includes(role)) {
      throw new AppHttpError(400, 'INVALID_ROLE', 'Role must be ADMIN or STAFF.');
    }

    const existing = await c.env.DB.prepare(
      `SELECT id FROM users WHERE username = ?1 LIMIT 1`,
    )
      .bind(username)
      .first<{ id: string }>();

    if (existing) {
      throw new AppHttpError(
        409,
        'USERNAME_ALREADY_EXISTS',
        `Username "${username}" is already taken.`,
      );
    }

    const id = `usr_${crypto.randomUUID().replace(/-/g, '')}`;
    const nowIso = new Date().toISOString();
    const passwordHash = await hashPassword(password);

    await c.env.DB.prepare(
      `INSERT INTO users (id, username, password_hash, full_name, role, is_active, created_at, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?5, 1, ?6, ?6)`,
    )
      .bind(id, username, passwordHash, fullName, role, nowIso)
      .run();

    await writeAuditLog(c.env.DB, {
      action: 'USER_CREATED',
      userId: adminUser.id,
      metadata: { createdUserId: id, username, role },
    });

    const created: UserDto = {
      id,
      username,
      fullName,
      role,
      isActive: true,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    return jsonOk(c, { user: created }, 201);
  });

  // PATCH /api/users/:id - Update fullName, role, or lock/unlock (isActive)
  router.patch('/:id', async (c) => {
    const adminUser = c.get('authUser');
    const targetUserId = c.req.param('id');

    let body: Partial<UpdateUserRequestDto>;
    try {
      body = (await c.req.json()) as Partial<UpdateUserRequestDto>;
    } catch {
      throw new AppHttpError(400, 'INVALID_JSON', 'Request body must be valid JSON.');
    }

    const existing = await c.env.DB.prepare(
      `SELECT id, username, full_name, role, is_active, created_at, updated_at
       FROM users
       WHERE id = ?1
       LIMIT 1`,
    )
      .bind(targetUserId)
      .first<DbUserPublicRow>();

    if (!existing) {
      throw new AppHttpError(404, 'USER_NOT_FOUND', 'Target user account does not exist.');
    }

    if (targetUserId === adminUser.id) {
      if (body.isActive === false) {
        throw new AppHttpError(
          400,
          'CANNOT_DISABLE_SELF',
          'You cannot lock your own Administrator account.',
        );
      }
      if (body.role && body.role !== 'ADMIN') {
        throw new AppHttpError(
          400,
          'CANNOT_DEMOTE_SELF',
          'You cannot demote your own Administrator role.',
        );
      }
    }

    const nextFullName =
      typeof body.fullName === 'string' && body.fullName.trim().length > 0
        ? body.fullName.trim()
        : existing.full_name;

    const nextRole =
      body.role && (USER_ROLES as readonly string[]).includes(body.role)
        ? body.role
        : existing.role;

    const nextIsActive =
      typeof body.isActive === 'boolean' ? (body.isActive ? 1 : 0) : existing.is_active;

    const nowIso = new Date().toISOString();

    await c.env.DB.prepare(
      `UPDATE users
       SET full_name = ?1, role = ?2, is_active = ?3, updated_at = ?4
       WHERE id = ?5`,
    )
      .bind(nextFullName, nextRole, nextIsActive, nowIso, targetUserId)
      .run();

    // Immediately force-disconnect active WebSockets if account was deactivated
    if (existing.is_active === 1 && nextIsActive === 0) {
      await c.env.DB.prepare(`UPDATE devices SET is_online = 0 WHERE user_id = ?1`)
        .bind(targetUserId)
        .run();

      await disconnectRevokedPeer(c.env, {
        userId: targetUserId,
        reason: 'Account locked by Administrator.',
      });
    }

    await writeAuditLog(c.env.DB, {
      action: 'USER_UPDATED',
      userId: adminUser.id,
      metadata: {
        targetUserId,
        username: existing.username,
        previousIsActive: existing.is_active === 1,
        nextIsActive: nextIsActive === 1,
        nextRole,
      },
    });

    const updatedRow: DbUserPublicRow = {
      ...existing,
      full_name: nextFullName,
      role: nextRole,
      is_active: nextIsActive,
      updated_at: nowIso,
    };

    return jsonOk(c, { user: mapDbUserToDto(updatedRow) });
  });

  // POST /api/users/:id/reset-password
  router.post('/:id/reset-password', async (c) => {
    const adminUser = c.get('authUser');
    const targetUserId = c.req.param('id');

    let body: Partial<ResetPasswordRequestDto>;
    try {
      body = (await c.req.json()) as Partial<ResetPasswordRequestDto>;
    } catch {
      throw new AppHttpError(400, 'INVALID_JSON', 'Request body must be valid JSON.');
    }

    const newPassword = typeof body.newPassword === 'string' ? body.newPassword : '';
    if (newPassword.length < 6) {
      throw new AppHttpError(
        400,
        'WEAK_PASSWORD',
        'New password must be at least 6 characters long.',
      );
    }

    const existing = await c.env.DB.prepare(
      `SELECT id, username FROM users WHERE id = ?1 LIMIT 1`,
    )
      .bind(targetUserId)
      .first<{ id: string; username: string }>();

    if (!existing) {
      throw new AppHttpError(404, 'USER_NOT_FOUND', 'Target user account does not exist.');
    }

    const pwHash = await hashPassword(newPassword);
    const nowIso = new Date().toISOString();

    await c.env.DB.prepare(
      `UPDATE users SET password_hash = ?1, updated_at = ?2 WHERE id = ?3`,
    )
      .bind(pwHash, nowIso, targetUserId)
      .run();

    await writeAuditLog(c.env.DB, {
      action: 'USER_PASSWORD_RESET',
      userId: adminUser.id,
      metadata: { targetUserId, targetUsername: existing.username },
    });

    return jsonOk(c, { reset: true, userId: targetUserId });
  });

  return router;
}
