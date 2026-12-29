export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  resetAt: number;
}

/**
 * D1-backed fixed-window rate limiter (no module-level mutable state).
 */
export async function checkRateLimit(
  db: D1Database,
  bucketKey: string,
  maxRequests: number,
  windowMs = 60_000,
): Promise<RateLimitResult> {
  const now = Date.now();
  const existing = await db
    .prepare("SELECT count, window_reset_at FROM rate_limit_buckets WHERE bucket_key = ?")
    .bind(bucketKey)
    .first<{ count: number; window_reset_at: number }>();

  if (!existing || existing.window_reset_at <= now) {
    const resetAt = now + windowMs;
    await db
      .prepare(
        `INSERT INTO rate_limit_buckets (bucket_key, count, window_reset_at)
         VALUES (?, 1, ?)
         ON CONFLICT(bucket_key) DO UPDATE SET count = 1, window_reset_at = excluded.window_reset_at`,
      )
      .bind(bucketKey, resetAt)
      .run();
    return {
      allowed: true,
      remaining: Math.max(0, maxRequests - 1),
      resetAt,
    };
  }

  if (existing.count >= maxRequests) {
    return {
      allowed: false,
      remaining: 0,
      resetAt: existing.window_reset_at,
    };
  }

  const nextCount = existing.count + 1;
  await db
    .prepare("UPDATE rate_limit_buckets SET count = ? WHERE bucket_key = ?")
    .bind(nextCount, bucketKey)
    .run();

  return {
    allowed: true,
    remaining: Math.max(0, maxRequests - nextCount),
    resetAt: existing.window_reset_at,
  };
}
