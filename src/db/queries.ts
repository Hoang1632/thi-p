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
