import { resolveActiveInvitationContext } from "../invitations/service";
import { recordAuditEvent } from "../../db/queries";
import { sha256Hex } from "../../security/tokens";
import { sanitizePlainText } from "../../security/validation";
import type { WishRow } from "../../db/types";

export interface SubmitWishInput {
  token: string;
  message: string;
  requestId: string;
}

export type SubmitWishResult =
  | {
      ok: true;
      idempotentReplay: boolean;
      wish: {
        id: string;
        message: string;
        moderationStatus: WishRow["moderation_status"];
        createdAt: string;
      };
    }
  | { ok: false; status: 400 | 404 | 409; error: string; message: string };

export async function submitPublicWish(
  db: D1Database,
  input: SubmitWishInput,
): Promise<SubmitWishResult> {
  const ctx = await resolveActiveInvitationContext(db, input.token);
  if (!ctx) {
    return {
      ok: false,
      status: 404,
      error: "INVITATION_NOT_FOUND",
      message: "Invitation not found or no longer active",
    };
  }

  const sanitized = sanitizePlainText(input.message);
  if (!sanitized) {
    return {
      ok: false,
      status: 400,
      error: "VALIDATION_ERROR",
      message: "Wish message cannot be empty after sanitization",
    };
  }
  if (sanitized.length > 1000) {
    return {
      ok: false,
      status: 400,
      error: "VALIDATION_ERROR",
      message: "Wish message exceeds 1000 characters",
    };
  }

  // Scope wish idempotency key stably by guest_id (survives token reissue)
  const scopedKey = `${ctx.wedding.id}:${ctx.guest.id}:${input.requestId}`;
  const payloadHash = await sha256Hex(sanitized);

  const existing = await db
    .prepare("SELECT * FROM wishes WHERE idempotency_key = ?")
    .bind(scopedKey)
    .first<WishRow>();

  if (existing) {
    const mismatch = existing.payload_hash
      ? existing.payload_hash !== payloadHash
      : existing.message !== sanitized;
    if (mismatch) {
      return {
        ok: false,
        status: 409,
        error: "IDEMPOTENCY_CONFLICT",
        message: "requestId was already used with a different wish message",
      };
    }
    return {
      ok: true,
      idempotentReplay: true,
      wish: {
        id: existing.id,
        message: existing.message,
        moderationStatus: existing.moderation_status,
        createdAt: existing.created_at,
      },
    };
  }

  const wishId = `wsh_${crypto.randomUUID()}`;
  const nowIso = new Date().toISOString();

  let insertRes: D1Result;
  try {
    // Atomic commit-time guard: verifies live SQLite UTC expiry, active token/guest, published non-purged wedding,
    // AND that at least one event in guest_events is STILL present in the immutable published revision snapshot.
    insertRes = await db
      .prepare(
        `INSERT INTO wishes (
          id, wedding_id, guest_id, invite_id, message, moderation_status, idempotency_key, payload_hash, created_at
        )
        SELECT ?, ?, ?, ?, ?, 'private', ?, ?, ?
        WHERE EXISTS (
          SELECT 1
          FROM invitation_tokens t
          JOIN guests g ON g.id = t.guest_id AND g.wedding_id = t.wedding_id
          JOIN weddings w ON w.id = t.wedding_id
          JOIN publication_revisions pr ON pr.id = w.published_revision_id AND pr.wedding_id = w.id
          JOIN guest_events ge ON ge.guest_id = g.id AND ge.wedding_id = w.id
          JOIN json_each(pr.validated_content_json, '$.events') pe
            ON json_extract(pe.value, '$.id') = ge.event_id
          WHERE t.id = ?
            AND t.wedding_id = ?
            AND t.guest_id = ?
            AND t.revoked_at IS NULL
            AND (t.expires_at IS NULL OR strftime('%Y-%m-%dT%H:%M:%fZ', t.expires_at) > strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
            AND g.active = 1
            AND w.status = 'published'
            AND w.purged_at IS NULL
            AND (w.expires_at IS NULL OR strftime('%Y-%m-%dT%H:%M:%fZ', w.expires_at) > strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
            AND w.published_revision_id = ?
        )`,
      )
      .bind(
        wishId,
        ctx.wedding.id,
        ctx.guest.id,
        ctx.invite.id,
        sanitized,
        scopedKey,
        payloadHash,
        nowIso,
        ctx.invite.id,
        ctx.wedding.id,
        ctx.guest.id,
        ctx.revision.id,
      )
      .run();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes("UNIQUE")) {
      const raced = await db
        .prepare("SELECT * FROM wishes WHERE idempotency_key = ?")
        .bind(scopedKey)
        .first<WishRow>();
      if (raced) {
        const mismatch = raced.payload_hash
          ? raced.payload_hash !== payloadHash
          : raced.message !== sanitized;
        if (mismatch) {
          return {
            ok: false,
            status: 409,
            error: "IDEMPOTENCY_CONFLICT",
            message: "requestId was already used with a different wish message",
          };
        }
        return {
          ok: true,
          idempotentReplay: true,
          wish: {
            id: raced.id,
            message: raced.message,
            moderationStatus: raced.moderation_status,
            createdAt: raced.created_at,
          },
        };
      }
    }
    throw err;
  }

  if ((insertRes.meta.changes ?? 0) === 0) {
    return {
      ok: false,
      status: 404,
      error: "INVITATION_NOT_FOUND",
      message: "Invitation is no longer active",
    };
  }

  await recordAuditEvent(db, {
    weddingId: ctx.wedding.id,
    eventType: "wish.submitted",
    metadata: {
      guestId: ctx.guest.id,
      inviteId: ctx.invite.id,
      wishId,
      moderationStatus: "private",
    },
  });

  return {
    ok: true,
    idempotentReplay: false,
    wish: {
      id: wishId,
      message: sanitized,
      moderationStatus: "private",
      createdAt: nowIso,
    },
  };
}
