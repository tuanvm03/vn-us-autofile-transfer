import {
  JWT_EXPIRES_IN_SECONDS,
  type LoginRequestDto,
  type LoginResponseDto,
  type UserDto,
  type UserRole,
} from '@autofile/shared';
import { Hono } from 'hono';
import { requireAuth } from '../middleware/auth.js';
import type { AppEnv, Env } from '../types.js';
import { writeAuditLog } from '../utils/audit.js';
import { hashPassword, verifyPassword } from '../utils/crypto.js';
import { AppHttpError, jsonOk } from '../utils/http.js';
import { signAccessToken } from '../utils/jwt.js';

interface DbUserFullRow {
  id: string;
  username: string;
  password_hash: string;
  full_name: string;
  role: UserRole;
  is_active: number;
  created_at: string;
  updated_at: string;
}

export function mapDbUserToDto(row: Omit<DbUserFullRow, 'password_hash'>): UserDto {
  return {
    id: row.id,
    username: row.username,
    fullName: row.full_name,
    role: row.role,
    isActive: row.is_active === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * Idempotently seeds the initial ADMIN account if the `users` table is completely empty
 * and `BOOTSTRAP_ADMIN_PASSWORD` is configured in Worker environment secrets.
 */
async function ensureBootstrapAdminIfEmpty(env: Env): Promise<void> {
  const adminPassword = env.BOOTSTRAP_ADMIN_PASSWORD?.trim();
  if (!adminPassword || adminPassword.length < 6) {
    return;
  }

  const countRow = await env.DB.prepare(`SELECT COUNT(*) AS cnt FROM users`).first<{
    cnt: number;
  }>();
  if ((countRow?.cnt ?? 0) > 0) {
    return;
  }

  const adminUsername = (env.BOOTSTRAP_ADMIN_USERNAME ?? 'admin').trim() || 'admin';
  const adminId = `usr_${crypto.randomUUID().replace(/-/g, '')}`;
  const nowIso = new Date().toISOString();
  const pwHash = await hashPassword(adminPassword);

  await env.DB.prepare(
    `INSERT OR IGNORE INTO users (id, username, password_hash, full_name, role, is_active, created_at, updated_at)
     VALUES (?1, ?2, ?3, ?4, 'ADMIN', 1, ?5, ?5)`,
  )
    .bind(adminId, adminUsername, pwHash, 'System Administrator', nowIso)
    .run();

  await writeAuditLog(env.DB, {
    action: 'USER_CREATED',
    userId: adminId,
    metadata: { bootstrap: true, username: adminUsername, role: 'ADMIN' },
  });
}

export function createAuthRoutes(): Hono<AppEnv> {
  const router = new Hono<AppEnv>();

  // POST /api/auth/login
  router.post('/login', async (c) => {
    let body: Partial<LoginRequestDto>;
    try {
      body = (await c.req.json()) as Partial<LoginRequestDto>;
    } catch {
      throw new AppHttpError(400, 'INVALID_JSON', 'Request body must be valid JSON.');
    }

    const username = typeof body.username === 'string' ? body.username.trim() : '';
    const password = typeof body.password === 'string' ? body.password : '';

    if (!username || !password) {
      throw new AppHttpError(400, 'VALIDATION_ERROR', 'Username and password are required.');
    }

    await ensureBootstrapAdminIfEmpty(c.env);

    const userRow = await c.env.DB.prepare(
      `SELECT id, username, password_hash, full_name, role, is_active, created_at, updated_at
       FROM users
       WHERE username = ?1
       LIMIT 1`,
    )
      .bind(username)
      .first<DbUserFullRow>();

    if (!userRow) {
      await writeAuditLog(c.env.DB, {
        action: 'AUTH_LOGIN_FAILED',
        metadata: { attemptedUsername: username, reason: 'USER_NOT_FOUND' },
      });
      throw new AppHttpError(401, 'INVALID_CREDENTIALS', 'Invalid username or password.');
    }

    const passwordValid = await verifyPassword(password, userRow.password_hash);
    if (!passwordValid) {
      await writeAuditLog(c.env.DB, {
        action: 'AUTH_LOGIN_FAILED',
        userId: userRow.id,
        metadata: { attemptedUsername: username, reason: 'WRONG_PASSWORD' },
      });
      throw new AppHttpError(401, 'INVALID_CREDENTIALS', 'Invalid username or password.');
    }

    if (userRow.is_active !== 1) {
      await writeAuditLog(c.env.DB, {
        action: 'AUTH_LOGIN_FAILED',
        userId: userRow.id,
        metadata: { attemptedUsername: username, reason: 'ACCOUNT_DISABLED' },
      });
      throw new AppHttpError(
        403,
        'ACCOUNT_DISABLED',
        'Your account has been locked by an Administrator.',
      );
    }

    const accessToken = await signAccessToken(
      {
        sub: userRow.id,
        username: userRow.username,
        fullName: userRow.full_name,
        role: userRow.role,
      },
      c.env.JWT_SECRET,
      JWT_EXPIRES_IN_SECONDS,
    );

    await writeAuditLog(c.env.DB, {
      action: 'AUTH_LOGIN_SUCCESS',
      userId: userRow.id,
      metadata: { role: userRow.role },
    });

    const responseData: LoginResponseDto = {
      accessToken,
      expiresInSeconds: JWT_EXPIRES_IN_SECONDS,
      user: mapDbUserToDto(userRow),
    };

    return jsonOk(c, responseData);
  });

  // GET /api/auth/me
  router.get('/me', requireAuth, async (c) => {
    const authUser = c.get('authUser');
    const userRow = await c.env.DB.prepare(
      `SELECT id, username, full_name, role, is_active, created_at, updated_at
       FROM users
       WHERE id = ?1
       LIMIT 1`,
    )
      .bind(authUser.id)
      .first<Omit<DbUserFullRow, 'password_hash'>>();

    if (!userRow) {
      throw new AppHttpError(404, 'USER_NOT_FOUND', 'User profile not found.');
    }

    return jsonOk(c, { user: mapDbUserToDto(userRow) });
  });

  // POST /api/auth/change-password
  router.post('/change-password', requireAuth, async (c) => {
    const authUser = c.get('authUser');
    let body: { currentPassword?: unknown; newPassword?: unknown };
    try {
      body = (await c.req.json()) as { currentPassword?: unknown; newPassword?: unknown };
    } catch {
      throw new AppHttpError(400, 'INVALID_JSON', 'Request body must be valid JSON.');
    }

    const currentPassword = typeof body.currentPassword === 'string' ? body.currentPassword : '';
    const newPassword = typeof body.newPassword === 'string' ? body.newPassword : '';

    if (!currentPassword || newPassword.length < 6) {
      throw new AppHttpError(
        400,
        'VALIDATION_ERROR',
        'currentPassword is required and newPassword must be at least 6 characters.',
      );
    }

    const row = await c.env.DB.prepare(`SELECT password_hash FROM users WHERE id = ?1 LIMIT 1`)
      .bind(authUser.id)
      .first<{ password_hash: string }>();

    if (!row || !(await verifyPassword(currentPassword, row.password_hash))) {
      throw new AppHttpError(401, 'INVALID_CURRENT_PASSWORD', 'Current password is incorrect.');
    }

    const nextHash = await hashPassword(newPassword);
    const nowIso = new Date().toISOString();

    await c.env.DB.prepare(
      `UPDATE users SET password_hash = ?1, updated_at = ?2 WHERE id = ?3`,
    )
      .bind(nextHash, nowIso, authUser.id)
      .run();

    await writeAuditLog(c.env.DB, {
      action: 'USER_UPDATED',
      userId: authUser.id,
      metadata: { selfPasswordChange: true },
    });

    return jsonOk(c, { updated: true });
  });

  return router;
}
