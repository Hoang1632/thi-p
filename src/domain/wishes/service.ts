import { resolveActiveInvitationContext } from "../invitations/service";
import { recordAuditEvent } from "../../db/queries";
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
  | { ok: false; status: 400 | 404; error: string; message: string };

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

  const scopedKey = `${ctx.invite.id}:${input.requestId}`;
  const existing = await db
    .prepare("SELECT * FROM wishes WHERE idempotency_key = ?")
    .bind(scopedKey)
    .first<WishRow>();

  if (existing) {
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

  await db
    .prepare(
      `INSERT INTO wishes (id, invite_id, wedding_id, message, moderation_status, idempotency_key, created_at)
       VALUES (?, ?, ?, ?, 'private', ?, ?)`,
    )
    .bind(wishId, ctx.invite.id, ctx.wedding.id, sanitized, scopedKey, nowIso)
    .run();

  await recordAuditEvent(db, {
    weddingId: ctx.wedding.id,
    eventType: "wish.submitted",
    metadata: {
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
