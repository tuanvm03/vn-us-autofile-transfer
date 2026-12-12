import type { DeviceType, UserRole } from '@autofile/shared';
import type { Context } from 'hono';

export interface Env {
  DB: D1Database;
  TRANSFER_HUB: DurableObjectNamespace;

  // Non-secret config vars from wrangler.toml
  ALLOWED_ORIGINS: string;
  R2_BUCKET_NAME: string;

  // Secret vars from .dev.vars or `wrangler secret put`
  JWT_SECRET: string;
  R2_ACCOUNT_ID?: string;
  R2_ACCESS_KEY_ID?: string;
  R2_SECRET_ACCESS_KEY?: string;
  BOOTSTRAP_ADMIN_USERNAME?: string;
  BOOTSTRAP_ADMIN_PASSWORD?: string;
}

export interface AuthenticatedUser {
  id: string;
  username: string;
  fullName: string;
  role: UserRole;
}

export interface AuthenticatedDevice {
  id: string;
  userId: string;
  deviceName: string;
  deviceType: DeviceType;
  machineFingerprint: string;
  targetPath: string | null;
  isApproved: boolean;
}

export interface AppVariables {
  requestId: string;
  authUser: AuthenticatedUser;
  approvedDevice: AuthenticatedDevice;
}

export type AppEnv = {
  Bindings: Env;
  Variables: AppVariables;
};

export type AppContext = Context<AppEnv>;
