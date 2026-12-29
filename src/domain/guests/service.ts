import type { GuestImportRow, GuestRow, InvitationTokenRow, WeddingEventRow } from "../../db/types";
import { buildInviteUrl, recordAuditEvent } from "../../db/queries";
import { runAtomicBatch } from "../../db/transactions";
import {
  decryptToken,
  encryptToken,
  generateOpaqueToken,
  sha256Hex,
} from "../../security/tokens";
import { validateGuestCsv, type CsvParseResult } from "./csv";

function normalizeNameKey(name: string): string {
  return name.trim().replace(/\s+/g, " ").toLocaleLowerCase("vi");
}

async function loadWeddingEventsAndExistingGuests(db: D1Database, weddingId: string) {
  const [eventsRes, guestsRes] = await Promise.all([
    db
      .prepare("SELECT id, slug FROM wedding_events WHERE wedding_id = ? ORDER BY sort_order ASC")
      .bind(weddingId)
      .all<Pick<WeddingEventRow, "id" | "slug">>(),
    db
      .prepare("SELECT id, display_name FROM guests WHERE wedding_id = ? AND active = 1")
      .bind(weddingId)
      .all<Pick<GuestRow, "id" | "display_name">>(),
  ]);

  const eventSlugToId = new Map<string, string>();
  for (const e of eventsRes.results) {
    eventSlugToId.set(e.slug.toLowerCase(), e.id);
  }

  const existingByName = new Map<string, string>();
  for (const g of guestsRes.results) {
    const key = normalizeNameKey(g.display_name);
    if (!existingByName.has(key)) {
      existingByName.set(key, g.id);
    }
  }

  return {
    allEventIds: eventsRes.results.map((e) => e.id),
    eventSlugToId,
    existingByName,
  };
}

export async function previewGuestImport(
  db: D1Database,
  weddingId: string,
  csv: string,
): Promise<CsvParseResult> {
  const { eventSlugToId, existingByName } = await loadWeddingEventsAndExistingGuests(db, weddingId);
  return validateGuestCsv(csv, new Set(eventSlugToId.keys()), existingByName);
}

export interface CommittedInviteSummary {
  guestId: string;
  inviteId: string;
  displayName: string;
  salutation: string;
  inviteUrl: string;
  action: "created" | "updated";
}

export async function commitGuestImport(
  db: D1Database,
  env: Env,
  weddingId: string,
  actorId: string,
  input: {
    csv: string;
    idempotencyKey: string;
    duplicateStrategy: "create_separate" | "overwrite_existing";
    expiresAt?: string | null;
  },
): Promise<{
  importId: string;
  idempotentReplay: boolean;
  counts: {
    totalRows: number;
    committed: number;
    created: number;
    updated: number;
    errors: number;
    duplicateWarnings: number;
  };
  errors: CsvParseResult["errors"];
  duplicateWarnings: CsvParseResult["duplicateWarnings"];
  invites: CommittedInviteSummary[];
}> {
  // Check idempotency first
  const existingImport = await db
    .prepare(
      "SELECT * FROM guest_imports WHERE wedding_id = ? AND idempotency_key = ?",
    )
    .bind(weddingId, input.idempotencyKey)
    .first<GuestImportRow>();

  if (existingImport && existingImport.status === "committed") {
    const counts = JSON.parse(existingImport.counts_json);
    const errors = JSON.parse(existingImport.errors_json);
    const stored = JSON.parse(existingImport.result_json) as {
      duplicateWarnings?: CsvParseResult["duplicateWarnings"];
      inviteIds?: string[];
    };

    // Reconstruct invite URLs securely on replay from encrypted vault
    const invites: CommittedInviteSummary[] = [];
    if (stored.inviteIds && stored.inviteIds.length > 0) {
      for (const invId of stored.inviteIds) {
        const row = await db
          .prepare(
            `SELECT t.id AS invite_id, t.guest_id, t.token_ciphertext, t.token_iv, g.display_name, g.salutation
             FROM invitation_tokens t
             JOIN guests g ON g.id = t.guest_id AND g.wedding_id = t.wedding_id
             WHERE t.id = ? AND t.wedding_id = ?`,
          )
          .bind(invId, weddingId)
          .first<{
            invite_id: string;
            guest_id: string;
            token_ciphertext: string | null;
            token_iv: string | null;
            display_name: string;
            salutation: string;
          }>();
        if (row && row.token_ciphertext && row.token_iv) {
          const raw = await decryptToken(row.token_ciphertext, row.token_iv, env.TOKEN_ENCRYPTION_KEY);
          invites.push({
            guestId: row.guest_id,
            inviteId: row.invite_id,
            displayName: row.display_name,
            salutation: row.salutation,
            inviteUrl: buildInviteUrl(env.PUBLIC_INVITE_ORIGIN, raw),
            action: "created",
          });
        }
      }
    }

    return {
      importId: existingImport.id,
      idempotentReplay: true,
      counts,
      errors,
      duplicateWarnings: stored.duplicateWarnings ?? [],
      invites,
    };
  }

  const { allEventIds, eventSlugToId, existingByName } = await loadWeddingEventsAndExistingGuests(
    db,
    weddingId,
  );
  const parsed = validateGuestCsv(input.csv, new Set(eventSlugToId.keys()), existingByName);

  const importId = `imp_${crypto.randomUUID()}`;
  const nowIso = new Date().toISOString();
  const invites: CommittedInviteSummary[] = [];
  const committedInviteIds: string[] = [];
  let createdCount = 0;
  let updatedCount = 0;

  // Process in chunks of 25 guests to stay safely within D1 batch limits even for 500-1000 rows
  const CHUNK_SIZE = 25;
  for (let start = 0; start < parsed.validRows.length; start += CHUNK_SIZE) {
    const chunk = parsed.validRows.slice(start, start + CHUNK_SIZE);
    const statements: D1PreparedStatement[] = [];

    for (const row of chunk) {
      const targetEventIds =
        row.eventSlugs.length > 0
          ? row.eventSlugs.map((slug) => eventSlugToId.get(slug)!).filter(Boolean)
          : allEventIds;

      const nameKey = normalizeNameKey(row.displayName);
      const existingGuestId =
        input.duplicateStrategy === "overwrite_existing" ? existingByName.get(nameKey) : undefined;

      if (existingGuestId) {
        // Intentional overwrite requested by admin
        statements.push(
          db
            .prepare(
              `UPDATE guests
               SET salutation = ?, party_size_limit = ?, contact_phone = ?, facebook_url = ?, notes = ?, updated_at = ?
               WHERE id = ? AND wedding_id = ?`,
            )
            .bind(
              row.salutation,
              row.partySizeLimit,
              row.contactPhone,
              row.facebookUrl,
              row.notes,
              nowIso,
              existingGuestId,
              weddingId,
            ),
        );
        statements.push(
          db
            .prepare("DELETE FROM guest_events WHERE guest_id = ? AND wedding_id = ?")
            .bind(existingGuestId, weddingId),
        );
        for (const evtId of targetEventIds) {
          statements.push(
            db
              .prepare(
                "INSERT OR IGNORE INTO guest_events (guest_id, event_id, wedding_id) VALUES (?, ?, ?)",
              )
              .bind(existingGuestId, evtId, weddingId),
          );
        }

        // Reuse existing active invite if present, else issue new
        const activeInvite = await db
          .prepare(
            `SELECT * FROM invitation_tokens
             WHERE wedding_id = ? AND guest_id = ? AND revoked_at IS NULL
             ORDER BY created_at DESC LIMIT 1`,
          )
          .bind(weddingId, existingGuestId)
          .first<InvitationTokenRow>();

        if (activeInvite && activeInvite.token_ciphertext && activeInvite.token_iv) {
          const raw = await decryptToken(
            activeInvite.token_ciphertext,
            activeInvite.token_iv,
            env.TOKEN_ENCRYPTION_KEY,
          );
          committedInviteIds.push(activeInvite.id);
          invites.push({
            guestId: existingGuestId,
            inviteId: activeInvite.id,
            displayName: row.displayName,
            salutation: row.salutation,
            inviteUrl: buildInviteUrl(env.PUBLIC_INVITE_ORIGIN, raw),
            action: "updated",
          });
        } else {
          const rawToken = generateOpaqueToken(24);
          const tokenHash = await sha256Hex(rawToken);
          const encrypted = await encryptToken(rawToken, env.TOKEN_ENCRYPTION_KEY);
          const inviteId = `inv_${crypto.randomUUID()}`;
          statements.push(
            db
              .prepare(
                `INSERT INTO invitation_tokens (id, wedding_id, guest_id, token_hash, token_ciphertext, token_iv, expires_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?)`,
              )
              .bind(
                inviteId,
                weddingId,
                existingGuestId,
                tokenHash,
                encrypted.ciphertext,
                encrypted.iv,
                input.expiresAt ?? null,
              ),
          );
          committedInviteIds.push(inviteId);
          invites.push({
            guestId: existingGuestId,
            inviteId,
            displayName: row.displayName,
            salutation: row.salutation,
            inviteUrl: buildInviteUrl(env.PUBLIC_INVITE_ORIGIN, rawToken),
            action: "updated",
          });
        }
        updatedCount++;
      } else {
        const guestId = `gst_${crypto.randomUUID()}`;
        const inviteId = `inv_${crypto.randomUUID()}`;
        const rawToken = generateOpaqueToken(24);
        const tokenHash = await sha256Hex(rawToken);
        const encrypted = await encryptToken(rawToken, env.TOKEN_ENCRYPTION_KEY);

        statements.push(
          db
            .prepare(
              `INSERT INTO guests (
                id, wedding_id, display_name, salutation, party_size_limit,
                contact_phone, facebook_url, notes, active, created_at, updated_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
            )
            .bind(
              guestId,
              weddingId,
              row.displayName,
              row.salutation,
              row.partySizeLimit,
              row.contactPhone,
              row.facebookUrl,
              row.notes,
              nowIso,
              nowIso,
            ),
        );

        for (const evtId of targetEventIds) {
          statements.push(
            db
              .prepare(
                "INSERT OR IGNORE INTO guest_events (guest_id, event_id, wedding_id) VALUES (?, ?, ?)",
              )
              .bind(guestId, evtId, weddingId),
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
              input.expiresAt ?? null,
            ),
        );

        committedInviteIds.push(inviteId);
        invites.push({
          guestId,
          inviteId,
          displayName: row.displayName,
          salutation: row.salutation,
          inviteUrl: buildInviteUrl(env.PUBLIC_INVITE_ORIGIN, rawToken),
          action: "created",
        });
        createdCount++;
      }
    }

    await runAtomicBatch(db, statements);
  }

  const counts = {
    totalRows: parsed.totalRows,
    committed: createdCount + updatedCount,
    created: createdCount,
    updated: updatedCount,
    errors: parsed.errors.length,
    duplicateWarnings: parsed.duplicateWarnings.length,
  };

  await db
    .prepare(
      `INSERT INTO guest_imports (
        id, wedding_id, status, counts_json, errors_json, result_json, idempotency_key, created_by
      ) VALUES (?, ?, 'committed', ?, ?, ?, ?, ?)`,
    )
    .bind(
      importId,
      weddingId,
      JSON.stringify(counts),
      JSON.stringify(parsed.errors),
      JSON.stringify({
        duplicateWarnings: parsed.duplicateWarnings,
        inviteIds: committedInviteIds,
      }),
      input.idempotencyKey,
      actorId,
    )
    .run();

  await recordAuditEvent(db, {
    actorId,
    weddingId,
    eventType: "guests.csv_committed",
    metadata: {
      importId,
      created: createdCount,
      updated: updatedCount,
      errors: parsed.errors.length,
    },
  });

  return {
    importId,
    idempotentReplay: false,
    counts,
    errors: parsed.errors,
    duplicateWarnings: parsed.duplicateWarnings,
    invites,
  };
}
