export interface AuditEventInput {
  actorId?: string | null;
  weddingId?: string | null;
  eventType: string;
  metadata?: Record<string, string | number | boolean | null>;
}

/**
 * Persist minimal audit log. Never store raw guest tokens or PII in metadata.
 */
export async function recordAuditEvent(db: D1Database, input: AuditEventInput): Promise<void> {
  const id = `aud_${crypto.randomUUID()}`;
  const metadataMinimal = JSON.stringify(input.metadata ?? {});
  await db
    .prepare(
      `INSERT INTO audit_events (id, actor_id, wedding_id, event_type, metadata_minimal)
       VALUES (?, ?, ?, ?, ?)`,
    )
    .bind(id, input.actorId ?? null, input.weddingId ?? null, input.eventType, metadataMinimal)
    .run();
}

export function buildInviteUrl(origin: string, rawToken: string): string {
  const cleanOrigin = origin.replace(/\/+$/, "");
  return `${cleanOrigin}/i/${rawToken}`;
}

/**
 * Check if a wedding has reached terminal retention-purged state (purged_at IS NOT NULL).
 */
export async function isWeddingPurged(db: D1Database, weddingId: string): Promise<boolean> {
  const row = await db
    .prepare("SELECT purged_at FROM weddings WHERE id = ?")
    .bind(weddingId)
    .first<{ purged_at: string | null }>();
  return Boolean(row && row.purged_at !== null);
}

export type WeddingWriteGuardStatus = "ok" | "not_found" | "purged" | "expired";

/**
 * Check whether a wedding is still writable (neither purged nor past its active expires_at deadline).
 */
export async function checkWeddingWritableState(
  db: D1Database,
  weddingId: string,
): Promise<WeddingWriteGuardStatus> {
  const row = await db
    .prepare(
      `SELECT purged_at,
              CASE
                WHEN expires_at IS NOT NULL
                 AND strftime('%Y-%m-%dT%H:%M:%fZ', expires_at) <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
                THEN 1 ELSE 0
              END AS is_expired
       FROM weddings
       WHERE id = ?`,
    )
    .bind(weddingId)
    .first<{ purged_at: string | null; is_expired: number }>();

  if (!row) return "not_found";
  if (row.purged_at !== null) return "purged";
  if (row.is_expired === 1) return "expired";
  return "ok";
}
