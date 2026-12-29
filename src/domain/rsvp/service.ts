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

/**
 * Atomic commit-time SQL guard verifying:
 * - token is non-revoked and not naturally expired at SQLite's live UTC clock ('now')
 * - guest is active and current party_size_limit allows the requested partySize (or status='declined' with 0)
 * - wedding is published (not archived/purged) at the exact validated revision
 * - guest_events grants access to the event AND the event exists inside the immutable published revision snapshot
 */
const ACTIVE_RSVP_AUTH_GUARD_SQL = `
  EXISTS (
    SELECT 1
    FROM invitation_tokens t
    JOIN guests g ON g.id = t.guest_id AND g.wedding_id = t.wedding_id
    JOIN weddings w ON w.id = t.wedding_id
    JOIN publication_revisions pr ON pr.id = w.published_revision_id AND pr.wedding_id = w.id
    JOIN guest_events ge ON ge.guest_id = g.id AND ge.wedding_id = w.id AND ge.event_id = ?
    JOIN json_each(pr.validated_content_json, '$.events') pe
      ON json_extract(pe.value, '$.id') = ge.event_id
    WHERE t.id = ?
      AND t.wedding_id = ?
      AND t.guest_id = ?
      AND t.revoked_at IS NULL
      AND (t.expires_at IS NULL OR strftime('%Y-%m-%dT%H:%M:%fZ', t.expires_at) > strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      AND g.active = 1
      AND (? = 'declined' OR ? <= g.party_size_limit)
      AND w.status = 'published'
      AND w.purged_at IS NULL
      AND (w.expires_at IS NULL OR strftime('%Y-%m-%dT%H:%M:%fZ', w.expires_at) > strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      AND w.published_revision_id = ?
  )
`;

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

  // Canonical stable RSVP ID: reuse existing legacy row ID if present,
  // otherwise derive deterministically from (wedding_id, guest_id, event_id).
  const existingRsvp = await db
    .prepare("SELECT id FROM rsvps WHERE wedding_id = ? AND guest_id = ? AND event_id = ?")
    .bind(ctx.wedding.id, ctx.guest.id, input.eventId)
    .first<{ id: string }>();

  const deterministicId = `rsv_${(
    await sha256Hex(`${ctx.wedding.id}:${ctx.guest.id}:${input.eventId}`)
  ).slice(0, 24)}`;
  const rsvpId = existingRsvp?.id ?? deterministicId;

  const nowIso = new Date().toISOString();
  const responseDto = {
    id: rsvpId,
    eventId: input.eventId,
    status: input.status,
    partySize: effectivePartySize,
    partySizeLimit: ctx.guest.party_size_limit,
    updatedAt: nowIso,
  };

  let batchRes: D1Result[];
  try {
    batchRes = await runAtomicBatch(db, [
      db
        .prepare(
          `INSERT INTO rsvp_requests (
            id, wedding_id, guest_id, event_id, request_id, payload_hash, response_json, created_at
          )
          SELECT ?, ?, ?, ?, ?, ?, ?, ?
          WHERE ${ACTIVE_RSVP_AUTH_GUARD_SQL}`,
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
          input.eventId,
          ctx.invite.id,
          ctx.wedding.id,
          ctx.guest.id,
          input.status,
          effectivePartySize,
          ctx.revision.id,
        ),
      db
        .prepare(
          `INSERT INTO rsvps (
            id, wedding_id, guest_id, invite_id, event_id, status, party_size, note, last_request_id, updated_at
          )
          SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
          WHERE ${ACTIVE_RSVP_AUTH_GUARD_SQL}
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
          input.eventId,
          ctx.invite.id,
          ctx.wedding.id,
          ctx.guest.id,
          input.status,
          effectivePartySize,
          ctx.revision.id,
        ),
    ]);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes("UNIQUE")) {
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

  // Neither rsvp_requests nor rsvps committed — diagnose whether party_size_limit was reduced concurrently vs permission revoked
  if ((batchRes[0]?.meta.changes ?? 0) === 0 || (batchRes[1]?.meta.changes ?? 0) === 0) {
    const currentGuest = await db
      .prepare("SELECT party_size_limit, active FROM guests WHERE id = ? AND wedding_id = ?")
      .bind(ctx.guest.id, ctx.wedding.id)
      .first<{ party_size_limit: number; active: number }>();

    if (
      currentGuest &&
      currentGuest.active === 1 &&
      input.status !== "declined" &&
      effectivePartySize > currentGuest.party_size_limit
    ) {
      return {
        ok: false,
        status: 409,
        error: "PARTY_SIZE_LIMIT_EXCEEDED",
        message: `partySize (${effectivePartySize}) exceeds updated guest partySizeLimit (${currentGuest.party_size_limit}); please refresh and retry`,
      };
    }

    return {
      ok: false,
      status: 404,
      error: "INVITATION_NOT_FOUND",
      message: "Invitation or event permission is no longer active",
    };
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
