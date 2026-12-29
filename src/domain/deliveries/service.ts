import type { DeliveryJobRow, WeddingRow } from "../../db/types";
import { buildInviteUrl, recordAuditEvent } from "../../db/queries";
import { decryptToken, sha256Hex } from "../../security/tokens";
import { sanitizePlainText } from "../../security/validation";
import { buildSharePreview } from "../../delivery/share";
import { mockOutboxAdapter } from "../../delivery/mock";
import { smsDisabledAdapter } from "../../delivery/sms.disabled";
import { messengerDisabledAdapter } from "../../delivery/messenger.disabled";
import type { DeliveryAdapter } from "../../delivery/interface";

export function isRealDeliveryEnabled(env: Env): boolean {
  return String(env.REAL_DELIVERY_ENABLED) === "true";
}

/**
 * Redact raw guest invite URLs/tokens before persisting any preview text in D1 or logs.
 */
export function redactInviteTokens(text: string): string {
  return text.replace(/https?:\/\/[^\s]+\/i\/[A-Za-z0-9_-]{16,}/g, "[INVITE_LINK_REDACTED]")
    .replace(/\/i\/[A-Za-z0-9_-]{16,}/g, "/i/[REDACTED]");
}

function getAdapter(channel: "mock_v2" | "sms_disabled" | "messenger_disabled"): DeliveryAdapter {
  switch (channel) {
    case "sms_disabled":
      return smsDisabledAdapter;
    case "messenger_disabled":
      return messengerDisabledAdapter;
    default:
      return mockOutboxAdapter;
  }
}

/**
 * Single batched SQL query for up to 50 inviteIds (O(1) D1 queries for Free Tier).
 * Strictly excludes revoked, expired, or inactive-guest invitations.
 */
export async function previewShareMessages(
  db: D1Database,
  env: Env,
  weddingId: string,
  inviteIds: string[],
  messageTemplate?: string,
) {
  const uniqueIds = Array.from(new Set(inviteIds));
  const placeholders = uniqueIds.map(() => "?").join(", ");

  const [wedding, rowsRes] = await Promise.all([
    db
      .prepare("SELECT id, title FROM weddings WHERE id = ?")
      .bind(weddingId)
      .first<Pick<WeddingRow, "id" | "title">>(),
    db
      .prepare(
        `SELECT t.id AS invite_id, t.token_ciphertext, t.token_iv, g.display_name, g.salutation
         FROM invitation_tokens t
         JOIN guests g ON g.id = t.guest_id AND g.wedding_id = t.wedding_id
         JOIN weddings w ON w.id = t.wedding_id
         WHERE t.wedding_id = ?
           AND t.id IN (${placeholders})
           AND t.revoked_at IS NULL
           AND (t.expires_at IS NULL OR strftime('%Y-%m-%dT%H:%M:%fZ', t.expires_at) > strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
           AND g.active = 1
           AND w.purged_at IS NULL
           AND (w.expires_at IS NULL OR strftime('%Y-%m-%dT%H:%M:%fZ', w.expires_at) > strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))`,
      )
      .bind(weddingId, ...uniqueIds)
      .all<{
        invite_id: string;
        token_ciphertext: string | null;
        token_iv: string | null;
        display_name: string;
        salutation: string;
      }>(),
  ]);

  if (!wedding) return null;

  const rowById = new Map(rowsRes.results.map((r) => [r.invite_id, r]));
  const previews = [];

  for (const inviteId of uniqueIds) {
    const row = rowById.get(inviteId);
    if (!row || !row.token_ciphertext || !row.token_iv) continue;

    const rawToken = await decryptToken(row.token_ciphertext, row.token_iv, env.TOKEN_ENCRYPTION_KEY);
    const inviteUrl = buildInviteUrl(env.PUBLIC_INVITE_ORIGIN, rawToken);
    const preview = buildSharePreview({
      salutation: row.salutation,
      displayName: row.display_name,
      weddingTitle: wedding.title,
      inviteUrl,
      messageTemplate,
    });

    previews.push({
      inviteId: row.invite_id,
      displayName: row.display_name,
      salutation: row.salutation,
      ...preview,
    });
  }

  return {
    weddingId,
    realDeliveryEnabled: isRealDeliveryEnabled(env),
    previews,
  };
}

async function isActiveInvite(db: D1Database, weddingId: string, inviteId: string): Promise<boolean> {
  const row = await db
    .prepare(
      `SELECT t.id
       FROM invitation_tokens t
       JOIN guests g ON g.id = t.guest_id AND g.wedding_id = t.wedding_id
       JOIN weddings w ON w.id = t.wedding_id
       WHERE t.id = ?
         AND t.wedding_id = ?
         AND t.revoked_at IS NULL
         AND (t.expires_at IS NULL OR strftime('%Y-%m-%dT%H:%M:%fZ', t.expires_at) > strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
         AND g.active = 1
         AND w.purged_at IS NULL
         AND (w.expires_at IS NULL OR strftime('%Y-%m-%dT%H:%M:%fZ', w.expires_at) > strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))`,
    )
    .bind(inviteId, weddingId)
    .first<{ id: string }>();
  return Boolean(row);
}

export async function markInviteSharedManually(
  db: D1Database,
  weddingId: string,
  actorId: string,
  input: {
    inviteId: string;
    idempotencyKey: string;
    messagePreview: string;
  },
) {
  if (!(await isActiveInvite(db, weddingId, input.inviteId))) {
    return {
      ok: false as const,
      status: 404 as const,
      error: "NOT_FOUND",
      message: "Active invite not found (may be revoked, expired, or guest inactive)",
    };
  }

  const scopedKey = `share:${weddingId}:${input.idempotencyKey}`;
  const redactedPreview = redactInviteTokens(sanitizePlainText(input.messagePreview)).slice(0, 600);
  const requestFingerprint = await sha256Hex(
    JSON.stringify({ inviteId: input.inviteId, messagePreview: redactedPreview }),
  );

  const existing = await db
    .prepare("SELECT * FROM delivery_jobs WHERE idempotency_key = ?")
    .bind(scopedKey)
    .first<DeliveryJobRow>();

  if (existing) {
    if (existing.request_fingerprint && existing.request_fingerprint !== requestFingerprint) {
      return {
        ok: false as const,
        status: 409 as const,
        error: "IDEMPOTENCY_CONFLICT",
        message: "idempotencyKey was already used with a different delivery payload",
      };
    }
    return {
      ok: true as const,
      idempotentReplay: true,
      job: existing,
      delivered: false as const,
    };
  }

  const jobId = `dlv_${crypto.randomUUID()}`;
  const nowIso = new Date().toISOString();

  const insertRes = await db
    .prepare(
      `INSERT INTO delivery_jobs (
        id, wedding_id, invite_id, channel, message_revision, message_preview,
        idempotency_key, request_fingerprint, status, attempts, max_attempts, created_at, updated_at
      )
      SELECT ?, ?, ?, 'share_manual', 1, ?, ?, ?, 'shared_manually', 1, 1, ?, ?
      WHERE EXISTS (
        SELECT 1
        FROM invitation_tokens t
        JOIN guests g ON g.id = t.guest_id AND g.wedding_id = t.wedding_id
        JOIN weddings w ON w.id = t.wedding_id
        WHERE t.id = ? AND t.wedding_id = ?
          AND t.revoked_at IS NULL
          AND (t.expires_at IS NULL OR strftime('%Y-%m-%dT%H:%M:%fZ', t.expires_at) > strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
          AND g.active = 1
          AND w.purged_at IS NULL
          AND (w.expires_at IS NULL OR strftime('%Y-%m-%dT%H:%M:%fZ', w.expires_at) > strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      )`,
    )
    .bind(
      jobId,
      weddingId,
      input.inviteId,
      redactedPreview,
      scopedKey,
      requestFingerprint,
      nowIso,
      nowIso,
      input.inviteId,
      weddingId,
    )
    .run();

  if ((insertRes.meta.changes ?? 0) === 0) {
    return {
      ok: false as const,
      status: 410 as const,
      error: "WEDDING_PURGED",
      message: "Wedding was purged or invitation is no longer active",
    };
  }

  await recordAuditEvent(db, {
    actorId,
    weddingId,
    eventType: "delivery.marked_shared_manually",
    metadata: { jobId, inviteId: input.inviteId },
  });

  const saved = await db
    .prepare("SELECT * FROM delivery_jobs WHERE id = ?")
    .bind(jobId)
    .first<DeliveryJobRow>();

  return {
    ok: true as const,
    idempotentReplay: false,
    job: saved!,
    delivered: false as const,
  };
}

export async function runMockOutboxDispatch(
  db: D1Database,
  env: Env,
  weddingId: string,
  actorId: string,
  input: {
    inviteId: string;
    idempotencyKey: string;
    channel: "mock_v2" | "sms_disabled" | "messenger_disabled";
    simulateOutcome: "sent" | "rate_limit_429" | "permanent_invalid";
    maxAttempts: number;
  },
) {
  if (!(await isActiveInvite(db, weddingId, input.inviteId))) {
    return {
      ok: false as const,
      status: 404 as const,
      error: "NOT_FOUND",
      message: "Active invite not found (may be revoked, expired, or guest inactive)",
    };
  }

  const adapter = getAdapter(input.channel);
  if (adapter.isRealExternalSend && !isRealDeliveryEnabled(env)) {
    return {
      ok: false as const,
      status: 403 as const,
      error: "REAL_DELIVERY_DISABLED",
      message: `Channel ${input.channel} is blocked because REAL_DELIVERY_ENABLED is false`,
    };
  }

  const scopedKey = `outbox:${weddingId}:${input.idempotencyKey}`;
  const requestFingerprint = await sha256Hex(
    JSON.stringify({ inviteId: input.inviteId, channel: input.channel }),
  );

  let job = await db
    .prepare("SELECT * FROM delivery_jobs WHERE idempotency_key = ?")
    .bind(scopedKey)
    .first<DeliveryJobRow>();

  if (job && job.request_fingerprint && job.request_fingerprint !== requestFingerprint) {
    return {
      ok: false as const,
      status: 409 as const,
      error: "IDEMPOTENCY_CONFLICT",
      message: "idempotencyKey was already used for a different invite or channel",
    };
  }

  // Terminal states are strictly idempotent — never re-dispatch!
  if (
    job &&
    (job.status === "sent" ||
      job.status === "failed_permanent" ||
      job.status === "failed_max_attempts")
  ) {
    return {
      ok: true as const,
      idempotentReplay: true,
      simulatedOnly: true as const,
      delivered: false as const,
      job,
    };
  }

  const now = Date.now();
  const nowIso = new Date(now).toISOString();
  const nextAttempt = (job?.attempts ?? 0) + 1;
  const maxAttempts = job?.max_attempts ?? input.maxAttempts;
  const outcome = await adapter.dispatch({
    inviteId: input.inviteId,
    attempt: nextAttempt,
    simulateOutcome: input.simulateOutcome,
  });

  if (outcome.kind === "disabled") {
    return {
      ok: false as const,
      status: 403 as const,
      error: "ADAPTER_DISABLED",
      message: outcome.error,
    };
  }

  let nextStatus: DeliveryJobRow["status"];
  let nextRetryAt: string | null = null;
  let lastError: string | null = null;
  let receiptId: string | null = null;

  if (outcome.kind === "permanent_error") {
    nextStatus = "failed_permanent";
    lastError = outcome.error;
  } else if (outcome.kind === "transient_rate_limit_429") {
    lastError = outcome.error;
    if (nextAttempt >= maxAttempts) {
      nextStatus = "failed_max_attempts";
    } else {
      nextStatus = "retry_scheduled";
      nextRetryAt = new Date(now + outcome.backoffMs).toISOString();
    }
  } else {
    nextStatus = "sent";
    receiptId = outcome.receiptId;
  }

  const jobId = job?.id ?? `dlv_${crypto.randomUUID()}`;
  let writeRes: D1Result;
  if (!job) {
    writeRes = await db
      .prepare(
        `INSERT INTO delivery_jobs (
          id, wedding_id, invite_id, channel, message_revision, message_preview,
          idempotency_key, request_fingerprint, status, attempts, max_attempts, next_retry_at,
          last_error, provider_receipt_id, created_at, updated_at
        )
        SELECT ?, ?, ?, ?, 1, 'mock-outbox-simulation', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
        WHERE EXISTS (
          SELECT 1
          FROM invitation_tokens t
          JOIN guests g ON g.id = t.guest_id AND g.wedding_id = t.wedding_id
          JOIN weddings w ON w.id = t.wedding_id
          WHERE t.id = ? AND t.wedding_id = ?
            AND t.revoked_at IS NULL
            AND (t.expires_at IS NULL OR strftime('%Y-%m-%dT%H:%M:%fZ', t.expires_at) > strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
            AND g.active = 1
            AND w.purged_at IS NULL
            AND (w.expires_at IS NULL OR strftime('%Y-%m-%dT%H:%M:%fZ', w.expires_at) > strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
        )`,
      )
      .bind(
        jobId,
        weddingId,
        input.inviteId,
        input.channel,
        scopedKey,
        requestFingerprint,
        nextStatus,
        nextAttempt,
        maxAttempts,
        nextRetryAt,
        lastError,
        receiptId,
        nowIso,
        nowIso,
        input.inviteId,
        weddingId,
      )
      .run();
  } else {
    writeRes = await db
      .prepare(
        `UPDATE delivery_jobs
         SET status = ?, attempts = ?, next_retry_at = ?, last_error = ?,
             provider_receipt_id = ?, updated_at = ?
         WHERE id = ?
           AND EXISTS (
             SELECT 1 FROM weddings
             WHERE id = ?
               AND purged_at IS NULL
               AND (expires_at IS NULL OR strftime('%Y-%m-%dT%H:%M:%fZ', expires_at) > strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
           )`,
      )
      .bind(nextStatus, nextAttempt, nextRetryAt, lastError, receiptId, nowIso, jobId, weddingId)
      .run();
  }

  if ((writeRes.meta.changes ?? 0) === 0) {
    return {
      ok: false as const,
      status: 410 as const,
      error: "WEDDING_PURGED",
      message: "Wedding was purged or invitation is no longer active",
    };
  }

  await recordAuditEvent(db, {
    actorId,
    weddingId,
    eventType: "delivery.mock_dispatched",
    metadata: {
      jobId,
      channel: input.channel,
      status: nextStatus,
      attempts: nextAttempt,
    },
  });

  job = await db
    .prepare("SELECT * FROM delivery_jobs WHERE id = ?")
    .bind(jobId)
    .first<DeliveryJobRow>();

  return {
    ok: true as const,
    idempotentReplay: false,
    simulatedOnly: true as const,
    delivered: false as const,
    job: job!,
  };
}
