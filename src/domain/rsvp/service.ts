import { resolveActiveInvitationContext } from "../invitations/service";
import { recordAuditEvent } from "../../db/queries";
import { runAtomicBatch } from "../../db/transactions";
import { sha256Hex } from "../../security/tokens";
import { sanitizePlainText } from "../../security/validation";
import type { RsvpRequestRow, RsvpRow } from "../../db/types";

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
  | { ok: false; status: 400 | 404 | 409; error: string; message: string };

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

  // Strictly verify event exists in the IMMUTABLE PUBLISHED REVISION and is in this guest's invited scope
  const publishedEvent = ctx.allowedPublishedEvents.find((e) => e.id === input.eventId);
  if (!publishedEvent) {
    return {
      ok: false,
      status: 404,
      error: "EVENT_NOT_FOUND",
      message: "Event not accessible in published invitation",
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

  const cleanNote = input.note ? sanitizePlainText(input.note) : null;
  const payloadHash = await sha256Hex(
    JSON.stringify({
      eventId: input.eventId,
      status: input.status,
      partySize: effectivePartySize,
      note: cleanNote,
    }),
  );

  // Check full request idempotency history first so stale retries NEVER overwrite newer RSVPs
  const priorRequest = await db
    .prepare(
      `SELECT * FROM rsvp_requests
       WHERE wedding_id = ? AND guest_id = ? AND event_id = ? AND request_id = ?`,
    )
    .bind(ctx.wedding.id, ctx.guest.id, input.eventId, input.requestId)
    .first<RsvpRequestRow>();

  if (priorRequest) {
    if (priorRequest.payload_hash !== payloadHash) {
      return {
        ok: false,
        status: 409,
        error: "IDEMPOTENCY_CONFLICT",
        message: "requestId was already used with a different RSVP payload",
      };
    }
    const storedRsvp = JSON.parse(priorRequest.response_json) as {
      id: string;
      eventId: string;
      status: RsvpRow["status"];
      partySize: number;
      partySizeLimit: number;
      updatedAt: string;
    };
    return {
      ok: true,
      idempotentReplay: true,
      rsvp: storedRsvp,
    };
  }

  // Re-verify token is still active at write time
  const nowIso = new Date().toISOString();
  const stillActive = await db
    .prepare(
      `SELECT id FROM invitation_tokens
       WHERE id = ? AND wedding_id = ? AND revoked_at IS NULL
         AND (expires_at IS NULL OR expires_at > ?)`,
    )
    .bind(ctx.invite.id, ctx.wedding.id, nowIso)
    .first<{ id: string }>();

  if (!stillActive) {
    return {
      ok: false,
      status: 404,
      error: "INVITATION_NOT_FOUND",
      message: "Invitation is no longer active",
    };
  }

  const existingRsvp = await db
    .prepare("SELECT id FROM rsvps WHERE wedding_id = ? AND guest_id = ? AND event_id = ?")
    .bind(ctx.wedding.id, ctx.guest.id, input.eventId)
    .first<{ id: string }>();

  const rsvpId = existingRsvp?.id ?? `rsv_${crypto.randomUUID()}`;
  const responseDto = {
    id: rsvpId,
    eventId: input.eventId,
    status: input.status,
    partySize: effectivePartySize,
    partySizeLimit: ctx.guest.party_size_limit,
    updatedAt: nowIso,
  };

  try {
    await runAtomicBatch(db, [
      db
        .prepare(
          `INSERT INTO rsvp_requests (
            id, wedding_id, guest_id, event_id, request_id, payload_hash, response_json, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          `rreq_${crypto.randomUUID()}`,
          ctx.wedding.id,
          ctx.guest.id,
          input.eventId,
          input.requestId,
          payloadHash,
          JSON.stringify(responseDto),
          nowIso,
        ),
      db
        .prepare(
          `INSERT INTO rsvps (
            id, wedding_id, guest_id, invite_id, event_id, status, party_size, note, last_request_id, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(wedding_id, guest_id, event_id) DO UPDATE SET
            invite_id = excluded.invite_id,
            status = excluded.status,
            party_size = excluded.party_size,
            note = excluded.note,
            last_request_id = excluded.last_request_id,
            updated_at = excluded.updated_at`,
        )
        .bind(
          rsvpId,
          ctx.wedding.id,
          ctx.guest.id,
          ctx.invite.id,
          input.eventId,
          input.status,
          effectivePartySize,
          cleanNote,
          input.requestId,
          nowIso,
        ),
    ]);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes("UNIQUE")) {
      // Concurrent duplicate request_id won the race; replay or return 409
      const raced = await db
        .prepare(
          `SELECT * FROM rsvp_requests
           WHERE wedding_id = ? AND guest_id = ? AND event_id = ? AND request_id = ?`,
        )
        .bind(ctx.wedding.id, ctx.guest.id, input.eventId, input.requestId)
        .first<RsvpRequestRow>();
      if (raced) {
        if (raced.payload_hash !== payloadHash) {
          return {
            ok: false,
            status: 409,
            error: "IDEMPOTENCY_CONFLICT",
            message: "requestId was already used with a different RSVP payload",
          };
        }
        return {
          ok: true,
          idempotentReplay: true,
          rsvp: JSON.parse(raced.response_json),
        };
      }
    }
    throw err;
  }

  await recordAuditEvent(db, {
    weddingId: ctx.wedding.id,
    eventType: "rsvp.submitted",
    metadata: {
      guestId: ctx.guest.id,
      inviteId: ctx.invite.id,
      eventId: input.eventId,
      status: input.status,
      partySize: effectivePartySize,
    },
  });

  return {
    ok: true,
    idempotentReplay: false,
    rsvp: responseDto,
  };
}
