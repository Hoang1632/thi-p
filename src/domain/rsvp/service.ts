import { resolveActiveInvitationContext } from "../invitations/service";
import { recordAuditEvent } from "../../db/queries";
import { sanitizePlainText } from "../../security/validation";
import type { RsvpRow } from "../../db/types";

export interface SubmitRsvpInput {
  token: string;
  eventId: string;
  status: "attending" | "declined" | "maybe";
  partySize: number;
  note?: string;
  requestId: string;
}

export type SubmitRsvpResult =
  | {
      ok: true;
      idempotentReplay: boolean;
      rsvp: {
        id: string;
        eventId: string;
        status: RsvpRow["status"];
        partySize: number;
        partySizeLimit: number;
        updatedAt: string;
      };
    }
  | { ok: false; status: 400 | 404; error: string; message: string };

export async function submitPublicRsvp(
  db: D1Database,
  input: SubmitRsvpInput,
): Promise<SubmitRsvpResult> {
  const ctx = await resolveActiveInvitationContext(db, input.token);
  if (!ctx) {
    return {
      ok: false,
      status: 404,
      error: "INVITATION_NOT_FOUND",
      message: "Invitation not found or no longer active",
    };
  }

  // Verify event belongs to the same wedding AND guest is invited to it
  const eventExists = await db
    .prepare("SELECT id FROM wedding_events WHERE id = ? AND wedding_id = ?")
    .bind(input.eventId, ctx.wedding.id)
    .first<{ id: string }>();

  if (!eventExists) {
    return {
      ok: false,
      status: 404,
      error: "EVENT_NOT_FOUND",
      message: "Event not accessible for this invitation",
    };
  }

  if (ctx.invitedEventIds.size > 0 && !ctx.invitedEventIds.has(input.eventId)) {
    return {
      ok: false,
      status: 404,
      error: "EVENT_NOT_FOUND",
      message: "Event not accessible for this invitation",
    };
  }

  const effectivePartySize = input.status === "declined" ? 0 : input.partySize;
  if (input.status === "attending" && effectivePartySize < 1) {
    return {
      ok: false,
      status: 400,
      error: "VALIDATION_ERROR",
      message: "partySize must be at least 1 when attending",
    };
  }
  if (effectivePartySize > ctx.guest.party_size_limit) {
    return {
      ok: false,
      status: 400,
      error: "VALIDATION_ERROR",
      message: `partySize (${effectivePartySize}) exceeds guest partySizeLimit (${ctx.guest.party_size_limit})`,
    };
  }

  const existing = await db
    .prepare("SELECT * FROM rsvps WHERE invite_id = ? AND event_id = ? AND wedding_id = ?")
    .bind(ctx.invite.id, input.eventId, ctx.wedding.id)
    .first<RsvpRow>();

  if (existing && existing.last_request_id === input.requestId) {
    return {
      ok: true,
      idempotentReplay: true,
      rsvp: {
        id: existing.id,
        eventId: existing.event_id,
        status: existing.status,
        partySize: existing.party_size,
        partySizeLimit: ctx.guest.party_size_limit,
        updatedAt: existing.updated_at,
      },
    };
  }

  const nowIso = new Date().toISOString();
  const cleanNote = input.note ? sanitizePlainText(input.note) : null;
  const rsvpId = existing?.id ?? `rsv_${crypto.randomUUID()}`;

  await db
    .prepare(
      `INSERT INTO rsvps (id, invite_id, wedding_id, event_id, status, party_size, note, last_request_id, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(invite_id, event_id) DO UPDATE SET
         status = excluded.status,
         party_size = excluded.party_size,
         note = excluded.note,
         last_request_id = excluded.last_request_id,
         updated_at = excluded.updated_at`,
    )
    .bind(
      rsvpId,
      ctx.invite.id,
      ctx.wedding.id,
      input.eventId,
      input.status,
      effectivePartySize,
      cleanNote,
      input.requestId,
      nowIso,
    )
    .run();

  await recordAuditEvent(db, {
    weddingId: ctx.wedding.id,
    eventType: "rsvp.submitted",
    metadata: {
      inviteId: ctx.invite.id,
      eventId: input.eventId,
      status: input.status,
      partySize: effectivePartySize,
    },
  });

  return {
    ok: true,
    idempotentReplay: false,
    rsvp: {
      id: rsvpId,
      eventId: input.eventId,
      status: input.status,
      partySize: effectivePartySize,
      partySizeLimit: ctx.guest.party_size_limit,
      updatedAt: nowIso,
    },
  };
}
