import type {
  GuestRow,
  InvitationTokenRow,
  PublicationRevisionRow,
  PublicInvitationDto,
  RsvpRow,
  WeddingRow,
} from "../../db/types";
import type { PublishedWeddingContent } from "../weddings/service";
import { buildInviteUrl, recordAuditEvent } from "../../db/queries";
import { runAtomicBatch } from "../../db/transactions";
import {
  decryptToken,
  encryptToken,
  generateOpaqueToken,
  sha256Hex,
} from "../../security/tokens";

export interface ResolvedActiveInvite {
  invite: InvitationTokenRow;
  guest: GuestRow;
  wedding: WeddingRow;
  revision: PublicationRevisionRow;
  invitedEventIds: Set<string>;
}

/**
 * Resolve a raw opaque token into an active, published invitation context.
 * Returns null uniformly for nonexistent, revoked, expired, inactive guest, or unpublished draft weddings.
 */
export async function resolveActiveInvitationContext(
  db: D1Database,
  rawToken: string,
): Promise<ResolvedActiveInvite | null> {
  const tokenHash = await sha256Hex(rawToken);
  const nowIso = new Date().toISOString();

  const invite = await db
    .prepare(
      `SELECT * FROM invitation_tokens
       WHERE token_hash = ?
         AND revoked_at IS NULL
         AND (expires_at IS NULL OR expires_at > ?)`,
    )
    .bind(tokenHash, nowIso)
    .first<InvitationTokenRow>();

  if (!invite) return null;

  const [guest, wedding] = await Promise.all([
    db
      .prepare("SELECT * FROM guests WHERE id = ? AND wedding_id = ? AND active = 1")
      .bind(invite.guest_id, invite.wedding_id)
      .first<GuestRow>(),
    db
      .prepare("SELECT * FROM weddings WHERE id = ? AND status = 'published' AND published_revision_id IS NOT NULL")
      .bind(invite.wedding_id)
      .first<WeddingRow>(),
  ]);

  if (!guest || !wedding || !wedding.published_revision_id) {
    return null;
  }

  const [revision, guestEventsRes] = await Promise.all([
    db
      .prepare("SELECT * FROM publication_revisions WHERE id = ? AND wedding_id = ?")
      .bind(wedding.published_revision_id, wedding.id)
      .first<PublicationRevisionRow>(),
    db
      .prepare("SELECT event_id FROM guest_events WHERE guest_id = ? AND wedding_id = ?")
      .bind(guest.id, wedding.id)
      .all<{ event_id: string }>(),
  ]);

  if (!revision) return null;

  return {
    invite,
    guest,
    wedding,
    revision,
    invitedEventIds: new Set(guestEventsRes.results.map((r) => r.event_id)),
  };
}

export async function buildPublicInvitationDto(
  db: D1Database,
  ctx: ResolvedActiveInvite,
): Promise<PublicInvitationDto> {
  const snapshot = JSON.parse(ctx.revision.validated_content_json) as PublishedWeddingContent;

  const allowedEvents =
    ctx.invitedEventIds.size > 0
      ? snapshot.events.filter((e) => ctx.invitedEventIds.has(e.id))
      : snapshot.events;

  const rsvpsRes = await db
    .prepare(
      `SELECT event_id, status, party_size, updated_at
       FROM rsvps
       WHERE invite_id = ? AND wedding_id = ?`,
    )
    .bind(ctx.invite.id, ctx.wedding.id)
    .all<Pick<RsvpRow, "event_id" | "status" | "party_size" | "updated_at">>();

  const allowedEventIdSet = new Set(allowedEvents.map((e) => e.id));

  await db
    .prepare("UPDATE invitation_tokens SET last_opened_at = ? WHERE id = ?")
    .bind(new Date().toISOString(), ctx.invite.id)
    .run();

  return {
    apiVersion: "1",
    wedding: {
      title: snapshot.title,
      template: snapshot.template,
      theme: snapshot.theme,
      couple: snapshot.couple,
      ...(snapshot.story ? { story: snapshot.story } : {}),
      events: allowedEvents,
      images: snapshot.images,
    },
    guest: {
      displayName: ctx.guest.display_name,
      salutation: ctx.guest.salutation,
      partySizeLimit: ctx.guest.party_size_limit,
      rsvps: rsvpsRes.results
        .filter((r) => allowedEventIdSet.has(r.event_id))
        .map((r) => ({
          eventId: r.event_id,
          status: r.status,
          partySize: r.party_size,
          updatedAt: r.updated_at,
        })),
    },
    capabilities: {
      rsvp: true,
      wishes: true,
      publicGuestbook: Boolean(snapshot.publicGuestbook),
    },
  };
}

export async function issueOrReissueGuestToken(
  db: D1Database,
  env: Env,
  weddingId: string,
  guestId: string,
  actorId: string,
  mode: "issue" | "reissue",
  expiresAt?: string | null,
): Promise<{ inviteId: string; inviteUrl: string; expiresAt: string | null } | null> {
  const guest = await db
    .prepare("SELECT id FROM guests WHERE id = ? AND wedding_id = ? AND active = 1")
    .bind(guestId, weddingId)
    .first<{ id: string }>();

  if (!guest) return null;

  const rawToken = generateOpaqueToken(24);
  const tokenHash = await sha256Hex(rawToken);
  const encrypted = await encryptToken(rawToken, env.TOKEN_ENCRYPTION_KEY);
  const inviteId = `inv_${crypto.randomUUID()}`;
  const nowIso = new Date().toISOString();

  const statements: D1PreparedStatement[] = [];
  if (mode === "reissue") {
    statements.push(
      db
        .prepare(
          "UPDATE invitation_tokens SET revoked_at = ? WHERE wedding_id = ? AND guest_id = ? AND revoked_at IS NULL",
        )
        .bind(nowIso, weddingId, guestId),
    );
  }
  statements.push(
    db
      .prepare(
        `INSERT INTO invitation_tokens (
          id, wedding_id, guest_id, token_hash, token_ciphertext, token_iv, expires_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        inviteId,
        weddingId,
        guestId,
        tokenHash,
        encrypted.ciphertext,
        encrypted.iv,
        expiresAt ?? null,
      ),
  );

  await runAtomicBatch(db, statements);

  await recordAuditEvent(db, {
    actorId,
    weddingId,
    eventType: mode === "reissue" ? "invite.reissued" : "invite.issued",
    metadata: { inviteId, guestId },
  });

  return {
    inviteId,
    inviteUrl: buildInviteUrl(env.PUBLIC_INVITE_ORIGIN, rawToken),
    expiresAt: expiresAt ?? null,
  };
}

export async function revokeInviteToken(
  db: D1Database,
  weddingId: string,
  inviteId: string,
  actorId: string,
): Promise<boolean> {
  const existing = await db
    .prepare("SELECT id FROM invitation_tokens WHERE id = ? AND wedding_id = ?")
    .bind(inviteId, weddingId)
    .first<{ id: string }>();

  if (!existing) return false;

  await db
    .prepare("UPDATE invitation_tokens SET revoked_at = ? WHERE id = ? AND wedding_id = ?")
    .bind(new Date().toISOString(), inviteId, weddingId)
    .run();

  await recordAuditEvent(db, {
    actorId,
    weddingId,
    eventType: "invite.revoked",
    metadata: { inviteId },
  });

  return true;
}

export async function revealInviteLink(
  db: D1Database,
  env: Env,
  weddingId: string,
  inviteId: string,
  actorId: string,
): Promise<{ inviteId: string; inviteUrl: string } | null> {
  const row = await db
    .prepare(
      `SELECT id, token_ciphertext, token_iv
       FROM invitation_tokens
       WHERE id = ? AND wedding_id = ? AND revoked_at IS NULL`,
    )
    .bind(inviteId, weddingId)
    .first<{ id: string; token_ciphertext: string | null; token_iv: string | null }>();

  if (!row || !row.token_ciphertext || !row.token_iv) {
    return null;
  }

  const rawToken = await decryptToken(row.token_ciphertext, row.token_iv, env.TOKEN_ENCRYPTION_KEY);

  await recordAuditEvent(db, {
    actorId,
    weddingId,
    eventType: "invite.link_revealed",
    metadata: { inviteId },
  });

  return {
    inviteId: row.id,
    inviteUrl: buildInviteUrl(env.PUBLIC_INVITE_ORIGIN, rawToken),
  };
}
