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
    if (existing.payload_hash && existing.payload_hash !== payloadHash) {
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

  try {
    await db
      .prepare(
        `INSERT INTO wishes (
          id, wedding_id, guest_id, invite_id, message, moderation_status, idempotency_key, payload_hash, created_at
        ) VALUES (?, ?, ?, ?, ?, 'private', ?, ?, ?)`,
      )
      .bind(wishId, ctx.wedding.id, ctx.guest.id, ctx.invite.id, sanitized, scopedKey, payloadHash, nowIso)
      .run();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes("UNIQUE")) {
      const raced = await db
        .prepare("SELECT * FROM wishes WHERE idempotency_key = ?")
        .bind(scopedKey)
        .first<WishRow>();
      if (raced) {
        if (raced.payload_hash && raced.payload_hash !== payloadHash) {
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
