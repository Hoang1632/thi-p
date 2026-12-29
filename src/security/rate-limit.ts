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

const PURGE_ELIGIBLE_WEDDING_SQL = `
  EXISTS (
    SELECT 1 FROM weddings
    WHERE id = ?
      AND status = 'archived'
      AND purged_at IS NULL
      AND datetime(updated_at, '+' || retention_days || ' days') <= datetime(?)
  )
`;

/**
 * Purge expired rate-limit buckets, expired/revoked sessions, and archived weddings past retention_days.
 * - Executes ALL deletes, import-lease invalidation, PII scrubbing, AND setting weddings.purged_at
 *   in ONE SINGLE ATOMIC db.batch() transaction per wedding.
 * - If the batch fails transiently, NOTHING commits (purged_at stays NULL) so retry cleanly completes the purge.
 * - If the wedding is unarchived or concurrently purged before the batch runs, every guarded statement
 *   matches 0 rows and purgedArchivedWeddings is NOT incremented.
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
    // Single atomic SQLite transaction: guard + delete all guest PII + invalidate active import leases + scrub guest_imports + tombstone weddings.purged_at
    const batchResults = await db.batch([
      db
        .prepare(`DELETE FROM delivery_jobs WHERE wedding_id = ? AND ${PURGE_ELIGIBLE_WEDDING_SQL}`)
        .bind(w.id, w.id, nowIso),
      db
        .prepare(`DELETE FROM rsvp_requests WHERE wedding_id = ? AND ${PURGE_ELIGIBLE_WEDDING_SQL}`)
        .bind(w.id, w.id, nowIso),
      db
        .prepare(`DELETE FROM rsvps WHERE wedding_id = ? AND ${PURGE_ELIGIBLE_WEDDING_SQL}`)
        .bind(w.id, w.id, nowIso),
      db
        .prepare(`DELETE FROM wishes WHERE wedding_id = ? AND ${PURGE_ELIGIBLE_WEDDING_SQL}`)
        .bind(w.id, w.id, nowIso),
      db
        .prepare(`DELETE FROM invitation_tokens WHERE wedding_id = ? AND ${PURGE_ELIGIBLE_WEDDING_SQL}`)
        .bind(w.id, w.id, nowIso),
      db
        .prepare(`DELETE FROM guest_import_items WHERE wedding_id = ? AND ${PURGE_ELIGIBLE_WEDDING_SQL}`)
        .bind(w.id, w.id, nowIso),
      db
        .prepare(`DELETE FROM guest_events WHERE wedding_id = ? AND ${PURGE_ELIGIBLE_WEDDING_SQL}`)
        .bind(w.id, w.id, nowIso),
      db
        .prepare(`DELETE FROM invitations WHERE wedding_id = ? AND ${PURGE_ELIGIBLE_WEDDING_SQL}`)
        .bind(w.id, w.id, nowIso),
      db
        .prepare(`DELETE FROM guests WHERE wedding_id = ? AND ${PURGE_ELIGIBLE_WEDDING_SQL}`)
        .bind(w.id, w.id, nowIso),
      db
        .prepare(
          `UPDATE guest_imports
           SET status = CASE WHEN status = 'in_progress' THEN 'failed' ELSE status END,
               lease_generation = lease_generation + 1,
               result_json = '{"purged":true}',
               errors_json = '[]',
               counts_json = '{"purged":true}',
               updated_at = ?
           WHERE wedding_id = ? AND ${PURGE_ELIGIBLE_WEDDING_SQL}`,
        )
        .bind(nowIso, w.id, w.id, nowIso),
      db
        .prepare(
          `UPDATE weddings
           SET purged_at = ?
           WHERE id = ?
             AND status = 'archived'
             AND purged_at IS NULL
             AND datetime(updated_at, '+' || retention_days || ' days') <= datetime(?)`,
        )
        .bind(nowIso, w.id, nowIso),
    ]);

    const tombstoneResult = batchResults[batchResults.length - 1];
    if ((tombstoneResult?.meta.changes ?? 0) === 1) {
      purgedArchivedWeddings++;
    }
  }

  return {
    deletedBuckets: bucketRes.meta.changes ?? 0,
    deletedSessions: sessionRes.meta.changes ?? 0,
    purgedArchivedWeddings,
  };
}
