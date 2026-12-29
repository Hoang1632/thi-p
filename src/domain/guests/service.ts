import type {
  GuestImportItemRow,
  GuestImportRow,
  GuestRow,
  InvitationTokenRow,
  WeddingEventRow,
} from "../../db/types";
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
  const nowIso = new Date().toISOString();
  const [eventsRes, guestsRes, activeTokensRes] = await Promise.all([
    db
      .prepare("SELECT id, slug FROM wedding_events WHERE wedding_id = ? ORDER BY sort_order ASC")
      .bind(weddingId)
      .all<Pick<WeddingEventRow, "id" | "slug">>(),
    db
      .prepare("SELECT id, display_name FROM guests WHERE wedding_id = ? AND active = 1")
      .bind(weddingId)
      .all<Pick<GuestRow, "id" | "display_name">>(),
    db
      .prepare(
        `SELECT * FROM invitation_tokens
         WHERE wedding_id = ? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)`,
      )
      .bind(weddingId, nowIso)
      .all<InvitationTokenRow>(),
  ]);

  const eventSlugToId = new Map<string, string>();
  for (const e of eventsRes.results) {
    eventSlugToId.set(e.slug.toLowerCase(), e.id);
  }

  const existingIdsByName = new Map<string, string[]>();
  const existingFirstByName = new Map<string, string>();
  for (const g of guestsRes.results) {
    const key = normalizeNameKey(g.display_name);
    const list = existingIdsByName.get(key) ?? [];
    list.push(g.id);
    existingIdsByName.set(key, list);
    if (!existingFirstByName.has(key)) {
      existingFirstByName.set(key, g.id);
    }
  }

  const activeTokenByGuestId = new Map<string, InvitationTokenRow>();
  for (const tok of activeTokensRes.results) {
    if (!activeTokenByGuestId.has(tok.guest_id)) {
      activeTokenByGuestId.set(tok.guest_id, tok);
    }
  }

  return {
    allEventIds: eventsRes.results.map((e) => e.id),
    eventSlugToId,
    existingIdsByName,
    existingFirstByName,
    activeTokenByGuestId,
  };
}

export async function previewGuestImport(
  db: D1Database,
  weddingId: string,
  csv: string,
): Promise<CsvParseResult> {
  const { eventSlugToId, existingFirstByName } = await loadWeddingEventsAndExistingGuests(
    db,
    weddingId,
  );
  return validateGuestCsv(csv, new Set(eventSlugToId.keys()), existingFirstByName);
}

export interface CommittedInviteSummary {
  guestId: string;
  inviteId: string;
  displayName: string;
  salutation: string;
  inviteUrl: string | null;
  inviteActive: boolean;
  action: "created" | "updated";
}

export type CommitGuestImportResult =
  | {
      ok: true;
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
    }
  | {
      ok: false;
      status: 400 | 409;
      error: string;
      message: string;
      details?: Record<string, unknown>;
    };

/**
 * Single batched query to hydrate committed import items (O(1) D1 queries even for 500 guests).
 * Never returns revoked, expired, or inactive guest links as active.
 */
async function loadCommittedInviteSummaries(
  db: D1Database,
  env: Env,
  weddingId: string,
  importId: string,
): Promise<CommittedInviteSummary[]> {
  const nowIso = new Date().toISOString();
  const rows = await db
    .prepare(
      `SELECT i.row_number, i.guest_id, i.invite_id, i.action,
              g.display_name, g.salutation, g.active AS guest_active,
              t.token_ciphertext, t.token_iv, t.revoked_at, t.expires_at
       FROM guest_import_items i
       JOIN guests g ON g.id = i.guest_id AND g.wedding_id = i.wedding_id
       LEFT JOIN invitation_tokens t ON t.id = i.invite_id AND t.wedding_id = i.wedding_id
       WHERE i.import_id = ? AND i.wedding_id = ?
       ORDER BY i.row_number ASC`,
    )
    .bind(importId, weddingId)
    .all<{
      row_number: number;
      guest_id: string;
      invite_id: string;
      action: "created" | "updated";
      display_name: string;
      salutation: string;
      guest_active: number;
      token_ciphertext: string | null;
      token_iv: string | null;
      revoked_at: string | null;
      expires_at: string | null;
    }>();

  const invites: CommittedInviteSummary[] = [];
  for (const r of rows.results) {
    const isActive =
      r.guest_active === 1 &&
      r.revoked_at === null &&
      (r.expires_at === null || r.expires_at > nowIso) &&
      Boolean(r.token_ciphertext && r.token_iv);

    let inviteUrl: string | null = null;
    if (isActive && r.token_ciphertext && r.token_iv) {
      const raw = await decryptToken(r.token_ciphertext, r.token_iv, env.TOKEN_ENCRYPTION_KEY);
      inviteUrl = buildInviteUrl(env.PUBLIC_INVITE_ORIGIN, raw);
    }

    invites.push({
      guestId: r.guest_id,
      inviteId: r.invite_id,
      displayName: r.display_name,
      salutation: r.salutation,
      inviteUrl,
      inviteActive: isActive,
      action: r.action,
    });
  }

  return invites;
}

const IN_PROGRESS_STALE_MS = 30_000;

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
): Promise<CommitGuestImportResult> {
  const requestFingerprint = await sha256Hex(
    JSON.stringify({
      csv: input.csv,
      duplicateStrategy: input.duplicateStrategy,
      expiresAt: input.expiresAt ?? null,
    }),
  );

  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  let importId = `imp_${crypto.randomUUID()}`;

  // Step 1: Reserve idempotency key BEFORE mutating any guest rows
  let reservedFresh = false;
  try {
    await db
      .prepare(
        `INSERT INTO guest_imports (
          id, wedding_id, status, request_fingerprint, counts_json, errors_json, result_json,
          idempotency_key, created_by, created_at, updated_at
        ) VALUES (?, ?, 'in_progress', ?, '{}', '[]', '{}', ?, ?, ?, ?)`,
      )
      .bind(importId, weddingId, requestFingerprint, input.idempotencyKey, actorId, nowIso, nowIso)
      .run();
    reservedFresh = true;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!msg.includes("UNIQUE")) {
      throw err;
    }
  }

  if (!reservedFresh) {
    const existing = await db
      .prepare("SELECT * FROM guest_imports WHERE wedding_id = ? AND idempotency_key = ?")
      .bind(weddingId, input.idempotencyKey)
      .first<GuestImportRow>();

    if (!existing) {
      return {
        ok: false,
        status: 409,
        error: "IMPORT_CONFLICT",
        message: "Concurrent import state changed; please retry",
      };
    }

    if (existing.request_fingerprint && existing.request_fingerprint !== requestFingerprint) {
      return {
        ok: false,
        status: 409,
        error: "IDEMPOTENCY_CONFLICT",
        message: "idempotencyKey was already used with a different CSV or import configuration",
      };
    }

    if (existing.status === "committed") {
      const counts = JSON.parse(existing.counts_json);
      const errors = JSON.parse(existing.errors_json);
      const stored = JSON.parse(existing.result_json) as {
        duplicateWarnings?: CsvParseResult["duplicateWarnings"];
      };
      const invites = await loadCommittedInviteSummaries(db, env, weddingId, existing.id);
      return {
        ok: true,
        importId: existing.id,
        idempotentReplay: true,
        counts,
        errors,
        duplicateWarnings: stored.duplicateWarnings ?? [],
        invites,
      };
    }

    if (existing.status === "in_progress") {
      const updatedMs = Date.parse(existing.updated_at);
      const isStale = Number.isNaN(updatedMs) || nowMs - updatedMs > IN_PROGRESS_STALE_MS;
      if (!isStale) {
        return {
          ok: false,
          status: 409,
          error: "IMPORT_IN_PROGRESS",
          message: "An import with this idempotencyKey is currently executing",
        };
      }
      const claimed = await db
        .prepare(
          `UPDATE guest_imports SET updated_at = ?
           WHERE id = ? AND status = 'in_progress' AND updated_at = ?
           RETURNING id`,
        )
        .bind(nowIso, existing.id, existing.updated_at)
        .first<{ id: string }>();
      if (!claimed) {
        return {
          ok: false,
          status: 409,
          error: "IMPORT_IN_PROGRESS",
          message: "Another worker reclaimed this import",
        };
      }
      importId = existing.id;
    } else if (existing.status === "failed") {
      // Atomically claim retry/resume from failed state
      const claimed = await db
        .prepare(
          `UPDATE guest_imports SET status = 'in_progress', updated_at = ?
           WHERE id = ? AND status = 'failed'
           RETURNING id`,
        )
        .bind(nowIso, existing.id)
        .first<{ id: string }>();
      if (!claimed) {
        return {
          ok: false,
          status: 409,
          error: "IMPORT_IN_PROGRESS",
          message: "Import retry is already in progress",
        };
      }
      importId = existing.id;
    } else {
      importId = existing.id;
    }
  }

  try {
    // Step 2: Load events, existing guests, active tokens, and any already-committed rows for resume
    const [ctxData, completedRes] = await Promise.all([
      loadWeddingEventsAndExistingGuests(db, weddingId),
      db
        .prepare("SELECT * FROM guest_import_items WHERE import_id = ? AND wedding_id = ?")
        .bind(importId, weddingId)
        .all<GuestImportItemRow>(),
    ]);

    const { allEventIds, eventSlugToId, existingIdsByName, existingFirstByName, activeTokenByGuestId } =
      ctxData;
    const completedRows = new Set(completedRes.results.map((item) => item.row_number));
    const parsed = validateGuestCsv(input.csv, new Set(eventSlugToId.keys()), existingFirstByName);

    const remainingRows = parsed.validRows.filter((row) => !completedRows.has(row.rowNumber));

    // Reject ambiguous overwrite_existing matches instead of arbitrarily picking one guest by name
    if (input.duplicateStrategy === "overwrite_existing") {
      const ambiguous: Array<{ rowNumber: number; displayName: string; matchCount: number }> = [];
      for (const row of remainingRows) {
        const matches = existingIdsByName.get(normalizeNameKey(row.displayName)) ?? [];
        if (matches.length > 1) {
          ambiguous.push({
            rowNumber: row.rowNumber,
            displayName: row.displayName,
            matchCount: matches.length,
          });
        }
      }
      if (ambiguous.length > 0) {
        await db
          .prepare("UPDATE guest_imports SET status = 'failed', updated_at = ? WHERE id = ?")
          .bind(new Date().toISOString(), importId)
          .run();
        return {
          ok: false,
          status: 409,
          error: "AMBIGUOUS_DUPLICATE",
          message:
            "Cannot overwrite_existing when multiple existing guests share the same display_name",
          details: { ambiguous },
        };
      }
    }

    // Step 3: Process remaining rows in atomic chunks of 50 (500 rows = only 10 D1 batch queries!)
    const CHUNK_SIZE = 50;
    for (let start = 0; start < remainingRows.length; start += CHUNK_SIZE) {
      const chunk = remainingRows.slice(start, start + CHUNK_SIZE);
      const statements: D1PreparedStatement[] = [];
      const chunkIso = new Date().toISOString();

      for (const row of chunk) {
        const targetEventIds =
          row.eventSlugs.length > 0
            ? row.eventSlugs.map((slug) => eventSlugToId.get(slug)!).filter(Boolean)
            : allEventIds;

        const nameKey = normalizeNameKey(row.displayName);
        const matches = existingIdsByName.get(nameKey) ?? [];
        const existingGuestId =
          input.duplicateStrategy === "overwrite_existing" && matches.length === 1
            ? matches[0]
            : undefined;

        if (existingGuestId) {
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
                chunkIso,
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

          const existingActiveTok = activeTokenByGuestId.get(existingGuestId);
          let inviteId: string;
          if (existingActiveTok) {
            inviteId = existingActiveTok.id;
          } else {
            const rawToken = generateOpaqueToken(24);
            const tokenHash = await sha256Hex(rawToken);
            const encrypted = await encryptToken(rawToken, env.TOKEN_ENCRYPTION_KEY);
            inviteId = `inv_${crypto.randomUUID()}`;
            // Revoke any stale expired unrevoked tokens before inserting new active token
            statements.push(
              db
                .prepare(
                  "UPDATE invitation_tokens SET revoked_at = ? WHERE wedding_id = ? AND guest_id = ? AND revoked_at IS NULL",
                )
                .bind(chunkIso, weddingId, existingGuestId),
            );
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
                  existingGuestId,
                  tokenHash,
                  encrypted.ciphertext,
                  encrypted.iv,
                  input.expiresAt ?? null,
                ),
            );
          }

          statements.push(
            db
              .prepare(
                `INSERT INTO guest_import_items (import_id, wedding_id, row_number, guest_id, invite_id, action)
                 VALUES (?, ?, ?, ?, ?, 'updated')`,
              )
              .bind(importId, weddingId, row.rowNumber, existingGuestId, inviteId),
          );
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
                chunkIso,
                chunkIso,
              ),
          );

          statements.push(
            db
              .prepare(
                `INSERT OR IGNORE INTO invitations (id, wedding_id, guest_id, created_at)
                 VALUES (?, ?, ?, ?)`,
              )
              .bind(`invid_${guestId}`, weddingId, guestId, chunkIso),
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

          statements.push(
            db
              .prepare(
                `INSERT INTO guest_import_items (import_id, wedding_id, row_number, guest_id, invite_id, action)
                 VALUES (?, ?, ?, ?, ?, 'created')`,
              )
              .bind(importId, weddingId, row.rowNumber, guestId, inviteId),
          );
        }
      }

      await runAtomicBatch(db, statements);
    }

    // Step 4: Hydrate complete committed result in 1 query & mark import committed
    const invites = await loadCommittedInviteSummaries(db, env, weddingId, importId);
    const createdCount = invites.filter((i) => i.action === "created").length;
    const updatedCount = invites.filter((i) => i.action === "updated").length;
    const counts = {
      totalRows: parsed.totalRows,
      committed: invites.length,
      created: createdCount,
      updated: updatedCount,
      errors: parsed.errors.length,
      duplicateWarnings: parsed.duplicateWarnings.length,
    };

    await db
      .prepare(
        `UPDATE guest_imports
         SET status = 'committed', counts_json = ?, errors_json = ?, result_json = ?, updated_at = ?
         WHERE id = ?`,
      )
      .bind(
        JSON.stringify(counts),
        JSON.stringify(parsed.errors),
        JSON.stringify({ duplicateWarnings: parsed.duplicateWarnings }),
        new Date().toISOString(),
        importId,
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
      ok: true,
      importId,
      idempotentReplay: false,
      counts,
      errors: parsed.errors,
      duplicateWarnings: parsed.duplicateWarnings,
      invites,
    };
  } catch (err) {
    // Mark import failed cleanly so retry with the same idempotencyKey resumes from guest_import_items
    await db
      .prepare("UPDATE guest_imports SET status = 'failed', updated_at = ? WHERE id = ?")
      .bind(new Date().toISOString(), importId)
      .run()
      .catch(() => {});
    throw err;
  }
}
