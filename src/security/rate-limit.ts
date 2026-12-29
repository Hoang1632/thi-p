export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  resetAt: number;
}

/**
 * Atomic single-statement D1 fixed-window rate limiter.
 * Eliminates read-modify-write race conditions under concurrent requests.
 */
export async function checkRateLimit(
  db: D1Database,
  bucketKey: string,
  maxRequests: number,
  windowMs = 60_000,
): Promise<RateLimitResult> {
  const now = Date.now();
  const nextResetAt = now + windowMs;

  const row = await db
    .prepare(
      `INSERT INTO rate_limit_buckets (bucket_key, count, window_reset_at)
       VALUES (?, 1, ?)
       ON CONFLICT(bucket_key) DO UPDATE SET
         count = CASE
           WHEN rate_limit_buckets.window_reset_at <= ? THEN 1
           ELSE rate_limit_buckets.count + 1
         END,
         window_reset_at = CASE
           WHEN rate_limit_buckets.window_reset_at <= ? THEN excluded.window_reset_at
           ELSE rate_limit_buckets.window_reset_at
         END
       RETURNING count, window_reset_at`,
    )
    .bind(bucketKey, nextResetAt, now, now)
    .first<{ count: number; window_reset_at: number }>();

  const count = row?.count ?? maxRequests + 1;
  const resetAt = row?.window_reset_at ?? nextResetAt;

  return {
    allowed: count <= maxRequests,
    remaining: Math.max(0, maxRequests - count),
    resetAt,
  };
}

/**
 * Purge expired rate-limit buckets, expired/revoked sessions, and archived weddings past retention_days.
 */
export async function runLifecycleCleanup(db: D1Database): Promise<{
  deletedBuckets: number;
  deletedSessions: number;
  purgedArchivedWeddings: number;
}> {
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();

  const [bucketRes, sessionRes] = await Promise.all([
    db
      .prepare("DELETE FROM rate_limit_buckets WHERE window_reset_at <= ?")
      .bind(nowMs)
      .run(),
    db
      .prepare("DELETE FROM admin_sessions WHERE expires_at <= ? OR revoked_at IS NOT NULL")
      .bind(nowIso)
      .run(),
  ]);

  // Identify archived weddings whose retention window has elapsed
  const expiredWeddings = await db
    .prepare(
      `SELECT id FROM weddings
       WHERE status = 'archived'
         AND datetime(updated_at, '+' || retention_days || ' days') <= datetime(?)`,
    )
    .bind(nowIso)
    .all<{ id: string }>();

  let purgedArchivedWeddings = 0;
  for (const w of expiredWeddings.results) {
    // Purge guest PII, tokens, wishes, RSVPs, delivery jobs while preserving minimal audit trail
    await db.batch([
      db.prepare("DELETE FROM delivery_jobs WHERE wedding_id = ?").bind(w.id),
      db.prepare("DELETE FROM rsvp_requests WHERE wedding_id = ?").bind(w.id),
      db.prepare("DELETE FROM rsvps WHERE wedding_id = ?").bind(w.id),
      db.prepare("DELETE FROM wishes WHERE wedding_id = ?").bind(w.id),
      db.prepare("DELETE FROM invitation_tokens WHERE wedding_id = ?").bind(w.id),
      db.prepare("DELETE FROM guest_import_items WHERE wedding_id = ?").bind(w.id),
      db.prepare("DELETE FROM guest_events WHERE wedding_id = ?").bind(w.id),
      db.prepare("DELETE FROM guests WHERE wedding_id = ?").bind(w.id),
    ]);
    purgedArchivedWeddings++;
  }

  return {
    deletedBuckets: bucketRes.meta.changes ?? 0,
    deletedSessions: sessionRes.meta.changes ?? 0,
    purgedArchivedWeddings,
  };
}
