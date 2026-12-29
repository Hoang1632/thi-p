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
 * - Atomically tombstones each archived wedding with purged_at to guard archive/unarchive & concurrent cleanup races.
 * - Scrubs ALL guest PII including guest names stored in guest_imports.result_json / errors_json.
 * - Strictly idempotent: a purged wedding is NEVER counted a second time.
 */
export async function runLifecycleCleanup(
  db: D1Database,
  options?: { weddingId?: string },
): Promise<{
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

  const expiredWeddings = options?.weddingId
    ? await db
        .prepare(
          `SELECT id FROM weddings
           WHERE id = ?
             AND status = 'archived'
             AND purged_at IS NULL
             AND datetime(updated_at, '+' || retention_days || ' days') <= datetime(?)`,
        )
        .bind(options.weddingId, nowIso)
        .all<{ id: string }>()
    : await db
        .prepare(
          `SELECT id FROM weddings
           WHERE status = 'archived'
             AND purged_at IS NULL
             AND datetime(updated_at, '+' || retention_days || ' days') <= datetime(?)`,
        )
        .bind(nowIso)
        .all<{ id: string }>();

  let purgedArchivedWeddings = 0;
  for (const w of expiredWeddings.results) {
    // Atomically claim & tombstone the archived wedding (guards concurrent cleanup and unarchive races)
    const claimed = await db
      .prepare(
        `UPDATE weddings
         SET purged_at = ?
         WHERE id = ?
           AND status = 'archived'
           AND purged_at IS NULL
           AND datetime(updated_at, '+' || retention_days || ' days') <= datetime(?)
         RETURNING id`,
      )
      .bind(nowIso, w.id, nowIso)
      .first<{ id: string }>();

    if (!claimed) {
      continue;
    }

    // Purge all guest PII, tokens, wishes, RSVPs, delivery jobs, and scrub guest_imports history
    await db.batch([
      db.prepare("DELETE FROM delivery_jobs WHERE wedding_id = ?").bind(w.id),
      db.prepare("DELETE FROM rsvp_requests WHERE wedding_id = ?").bind(w.id),
      db.prepare("DELETE FROM rsvps WHERE wedding_id = ?").bind(w.id),
      db.prepare("DELETE FROM wishes WHERE wedding_id = ?").bind(w.id),
      db.prepare("DELETE FROM invitation_tokens WHERE wedding_id = ?").bind(w.id),
      db.prepare("DELETE FROM guest_import_items WHERE wedding_id = ?").bind(w.id),
      db.prepare("DELETE FROM guest_events WHERE wedding_id = ?").bind(w.id),
      db.prepare("DELETE FROM invitations WHERE wedding_id = ?").bind(w.id),
      db.prepare("DELETE FROM guests WHERE wedding_id = ?").bind(w.id),
      db
        .prepare(
          `UPDATE guest_imports
           SET result_json = '{"purged":true}',
               errors_json = '[]',
               counts_json = '{"purged":true}',
               updated_at = ?
           WHERE wedding_id = ?`,
        )
        .bind(nowIso, w.id),
    ]);
    purgedArchivedWeddings++;
  }

  return {
    deletedBuckets: bucketRes.meta.changes ?? 0,
    deletedSessions: sessionRes.meta.changes ?? 0,
    purgedArchivedWeddings,
  };
}
