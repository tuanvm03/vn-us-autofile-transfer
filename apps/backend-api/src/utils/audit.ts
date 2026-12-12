import type { AuditAction } from '@autofile/shared';

export interface WriteAuditLogInput {
  action: AuditAction;
  userId?: string | null;
  deviceId?: string | null;
  transferId?: string | null;
  metadata?: Record<string, unknown> | null;
}

export async function writeAuditLog(db: D1Database, input: WriteAuditLogInput): Promise<void> {
  const id = `aud_${crypto.randomUUID().replace(/-/g, '')}`;
  const metadataJson = input.metadata ? JSON.stringify(input.metadata) : null;

  await db
    .prepare(
      `INSERT INTO audit_logs (id, transfer_id, user_id, device_id, action, metadata_json, created_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)`,
    )
    .bind(
      id,
      input.transferId ?? null,
      input.userId ?? null,
      input.deviceId ?? null,
      input.action,
      metadataJson,
      new Date().toISOString(),
    )
    .run();
}
