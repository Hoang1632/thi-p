import { Hono } from "hono";
import type { AppEnv } from "../worker";
import { assertWeddingMembership, requireAdminAuth } from "../auth/permissions";
import { checkWeddingWritableState } from "../db/queries";
import {
  csvCommitSchema,
  csvPreviewSchema,
  escapeCsvCell,
  inviteActionSchema,
} from "../security/validation";
import { commitGuestImport, previewGuestImport } from "../domain/guests/service";
import {
  issueOrReissueGuestToken,
  revealInviteLink,
  revokeInviteToken,
} from "../domain/invitations/service";

export function createAdminGuestRoutes() {
  const router = new Hono<AppEnv>();
  router.use("*", requireAdminAuth);

  router.post("/:id/import/preview", async (c) => {
    const admin = c.get("adminUser");
    const weddingId = c.req.param("id");
    const membership = await assertWeddingMembership(c.env.DB, admin, weddingId, [
      "owner",
      "editor",
    ]);
    if (!membership) {
      return c.json({ error: "FORBIDDEN", message: "Access denied" }, 403);
    }
    const state = await checkWeddingWritableState(c.env.DB, weddingId);
    if (state === "purged" || state === "expired") {
      return c.json(
        {
          error: state === "purged" ? "WEDDING_PURGED" : "WEDDING_EXPIRED",
          message: "Purged or expired wedding cannot accept guest imports",
        },
        410,
      );
    }

    const rawBody = await c.req.json().catch(() => null);
    const parsed = csvPreviewSchema.safeParse(rawBody);
    if (!parsed.success) {
      return c.json(
        {
          error: "VALIDATION_ERROR",
          message: "Invalid CSV preview payload",
          details: parsed.error.flatten(),
        },
        400,
      );
    }

    const preview = await previewGuestImport(c.env.DB, weddingId, parsed.data.csv);
    return c.json({
      totalRows: preview.totalRows,
      validCount: preview.validRows.length,
      errorCount: preview.errors.length,
      duplicateWarningCount: preview.duplicateWarnings.length,
      sampleValidRows: preview.validRows.slice(0, 20),
      errors: preview.errors,
      duplicateWarnings: preview.duplicateWarnings,
    });
  });

  router.post("/:id/import/commit", async (c) => {
    const admin = c.get("adminUser");
    const weddingId = c.req.param("id");
    const membership = await assertWeddingMembership(c.env.DB, admin, weddingId, [
      "owner",
      "editor",
    ]);
    if (!membership) {
      return c.json({ error: "FORBIDDEN", message: "Access denied" }, 403);
    }
    const state = await checkWeddingWritableState(c.env.DB, weddingId);
    if (state === "purged" || state === "expired") {
      return c.json(
        {
          error: state === "purged" ? "WEDDING_PURGED" : "WEDDING_EXPIRED",
          message: "Purged or expired wedding cannot accept guest imports",
        },
        410,
      );
    }

    const rawBody = await c.req.json().catch(() => null);
    const parsed = csvCommitSchema.safeParse(rawBody);
    if (!parsed.success) {
      return c.json(
        {
          error: "VALIDATION_ERROR",
          message: "Invalid CSV commit payload",
          details: parsed.error.flatten(),
        },
        400,
      );
    }

    const result = await commitGuestImport(c.env.DB, c.env, weddingId, admin.id, parsed.data);
    if (!result.ok) {
      return c.json(
        {
          error: result.error,
          message: result.message,
          ...(result.details ? { details: result.details } : {}),
        },
        result.status,
      );
    }

    return c.json(
      {
        importId: result.importId,
        idempotentReplay: result.idempotentReplay,
        counts: result.counts,
        errors: result.errors,
        duplicateWarnings: result.duplicateWarnings,
        invites: result.invites,
      },
      result.idempotentReplay ? 200 : 201,
    );
  });

  router.post("/:id/invites", async (c) => {
    const admin = c.get("adminUser");
    const weddingId = c.req.param("id");
    const membership = await assertWeddingMembership(c.env.DB, admin, weddingId, [
      "owner",
      "editor",
    ]);
    if (!membership) {
      return c.json({ error: "FORBIDDEN", message: "Access denied" }, 403);
    }
    const state = await checkWeddingWritableState(c.env.DB, weddingId);
    if (state === "purged" || state === "expired") {
      return c.json(
        {
          error: state === "purged" ? "WEDDING_PURGED" : "WEDDING_EXPIRED",
          message: "Purged or expired wedding cannot manage invites",
        },
        410,
      );
    }

    const rawBody = await c.req.json().catch(() => null);
    const parsed = inviteActionSchema.safeParse(rawBody);
    if (!parsed.success) {
      return c.json(
        {
          error: "VALIDATION_ERROR",
          message: "Invalid invite action payload",
          details: parsed.error.flatten(),
        },
        400,
      );
    }

    const data = parsed.data;
    if (data.action === "issue" || data.action === "reissue") {
      const issued = await issueOrReissueGuestToken(
        c.env.DB,
        c.env,
        weddingId,
        data.guestId,
        admin.id,
        data.action,
        data.expiresAt,
      );
      if (!issued.ok) {
        return c.json({ error: issued.error, message: issued.message }, issued.status);
      }
      return c.json({ invite: issued.invite }, data.action === "issue" ? 201 : 200);
    }

    if (data.action === "revoke") {
      const revoked = await revokeInviteToken(c.env.DB, weddingId, data.inviteId, admin.id);
      if (!revoked) {
        return c.json({ error: "NOT_FOUND", message: "Invite not found in this wedding" }, 404);
      }
      return c.json({ ok: true, inviteId: data.inviteId, revoked: true }, 200);
    }

    const revealed = await revealInviteLink(c.env.DB, c.env, weddingId, data.inviteId, admin.id);
    if (!revealed) {
      return c.json(
        { error: "NOT_FOUND", message: "Active invite link not found in this wedding" },
        404,
      );
    }
    return c.json({ invite: revealed }, 200);
  });

  router.get("/:id/guests", async (c) => {
    const admin = c.get("adminUser");
    const weddingId = c.req.param("id");
    const membership = await assertWeddingMembership(c.env.DB, admin, weddingId);
    if (!membership) {
      return c.json({ error: "FORBIDDEN", message: "Access denied" }, 403);
    }

    const page = Math.max(1, Number(c.req.query("page") ?? 1) || 1);
    const limit = Math.min(100, Math.max(1, Number(c.req.query("limit") ?? 50) || 50));
    const offset = (page - 1) * limit;
    const nowIso = new Date().toISOString();

    const [totalRow, guestsRes] = await Promise.all([
      c.env.DB.prepare("SELECT COUNT(*) AS total FROM guests WHERE wedding_id = ? AND active = 1")
        .bind(weddingId)
        .first<{ total: number }>(),
      c.env.DB.prepare(
        `SELECT g.id, g.display_name, g.salutation, g.party_size_limit,
                g.contact_phone, g.facebook_url, g.notes, g.created_at,
                (
                  SELECT t.id FROM invitation_tokens t
                  WHERE t.guest_id = g.id AND t.wedding_id = g.wedding_id
                    AND t.revoked_at IS NULL AND (t.expires_at IS NULL OR t.expires_at > ?)
                  ORDER BY t.created_at DESC LIMIT 1
                ) AS active_invite_id,
                (
                  SELECT t.last_opened_at FROM invitation_tokens t
                  WHERE t.guest_id = g.id AND t.wedding_id = g.wedding_id
                    AND t.revoked_at IS NULL AND (t.expires_at IS NULL OR t.expires_at > ?)
                  ORDER BY t.created_at DESC LIMIT 1
                ) AS last_opened_at
         FROM guests g
         WHERE g.wedding_id = ? AND g.active = 1
         ORDER BY g.created_at ASC
         LIMIT ? OFFSET ?`,
      )
        .bind(nowIso, nowIso, weddingId, limit, offset)
        .all<{
          id: string;
          display_name: string;
          salutation: string;
          party_size_limit: number;
          contact_phone: string | null;
          facebook_url: string | null;
          notes: string | null;
          created_at: string;
          active_invite_id: string | null;
          last_opened_at: string | null;
        }>(),
    ]);

    return c.json({
      page,
      limit,
      total: totalRow?.total ?? 0,
      guests: guestsRes.results.map((g) => ({
        id: g.id,
        displayName: g.display_name,
        salutation: g.salutation,
        partySizeLimit: g.party_size_limit,
        contactPhone: g.contact_phone,
        facebookUrl: g.facebook_url,
        notes: g.notes,
        activeInviteId: g.active_invite_id,
        lastOpenedAt: g.last_opened_at,
        createdAt: g.created_at,
      })),
    });
  });

  // Paginated RSVPs + per-event summary keyed stably by guest (never double-counted on token reissue)
  router.get("/:id/rsvps", async (c) => {
    const admin = c.get("adminUser");
    const weddingId = c.req.param("id");
    const membership = await assertWeddingMembership(c.env.DB, admin, weddingId);
    if (!membership) {
      return c.json({ error: "FORBIDDEN", message: "Access denied" }, 403);
    }

    const page = Math.max(1, Number(c.req.query("page") ?? 1) || 1);
    const limit = Math.min(100, Math.max(1, Number(c.req.query("limit") ?? 50) || 50));
    const offset = (page - 1) * limit;

    const [totalRow, rowsRes, summaryRes] = await Promise.all([
      c.env.DB.prepare("SELECT COUNT(*) AS total FROM rsvps WHERE wedding_id = ?")
        .bind(weddingId)
        .first<{ total: number }>(),
      c.env.DB.prepare(
        `SELECT r.id, r.guest_id, r.invite_id, r.event_id, e.title AS event_title,
                g.display_name, g.salutation, r.status, r.party_size, r.note, r.updated_at
         FROM rsvps r
         JOIN guests g ON g.id = r.guest_id AND g.wedding_id = r.wedding_id
         JOIN wedding_events e ON e.id = r.event_id AND e.wedding_id = r.wedding_id
         WHERE r.wedding_id = ?
         ORDER BY r.updated_at DESC
         LIMIT ? OFFSET ?`,
      )
        .bind(weddingId, limit, offset)
        .all<{
          id: string;
          guest_id: string;
          invite_id: string | null;
          event_id: string;
          event_title: string;
          display_name: string;
          salutation: string;
          status: string;
          party_size: number;
          note: string | null;
          updated_at: string;
        }>(),
      c.env.DB.prepare(
        `SELECT event_id,
                SUM(CASE WHEN status = 'attending' THEN 1 ELSE 0 END) AS attending_count,
                SUM(CASE WHEN status = 'declined' THEN 1 ELSE 0 END) AS declined_count,
                SUM(CASE WHEN status = 'maybe' THEN 1 ELSE 0 END) AS maybe_count,
                SUM(CASE WHEN status = 'attending' THEN party_size ELSE 0 END) AS attending_party_size
         FROM rsvps
         WHERE wedding_id = ?
         GROUP BY event_id`,
      )
        .bind(weddingId)
        .all<{
          event_id: string;
          attending_count: number;
          declined_count: number;
          maybe_count: number;
          attending_party_size: number;
        }>(),
    ]);

    return c.json({
      page,
      limit,
      total: totalRow?.total ?? 0,
      summaryByEvent: summaryRes.results.map((s) => ({
        eventId: s.event_id,
        attendingCount: s.attending_count,
        declinedCount: s.declined_count,
        maybeCount: s.maybe_count,
        attendingPartySize: s.attending_party_size,
      })),
      rsvps: rowsRes.results.map((r) => ({
        id: r.id,
        guestId: r.guest_id,
        inviteId: r.invite_id,
        eventId: r.event_id,
        eventTitle: r.event_title,
        guestDisplayName: r.display_name,
        guestSalutation: r.salutation,
        status: r.status,
        partySize: r.party_size,
        note: r.note,
        updatedAt: r.updated_at,
      })),
    });
  });

  // Paginated private wishes keyed stably by guest
  router.get("/:id/wishes", async (c) => {
    const admin = c.get("adminUser");
    const weddingId = c.req.param("id");
    const membership = await assertWeddingMembership(c.env.DB, admin, weddingId);
    if (!membership) {
      return c.json({ error: "FORBIDDEN", message: "Access denied" }, 403);
    }

    const page = Math.max(1, Number(c.req.query("page") ?? 1) || 1);
    const limit = Math.min(100, Math.max(1, Number(c.req.query("limit") ?? 50) || 50));
    const offset = (page - 1) * limit;

    const [totalRow, wishesRes] = await Promise.all([
      c.env.DB.prepare("SELECT COUNT(*) AS total FROM wishes WHERE wedding_id = ?")
        .bind(weddingId)
        .first<{ total: number }>(),
      c.env.DB.prepare(
        `SELECT w.id, w.guest_id, w.invite_id, g.display_name, g.salutation,
                w.message, w.moderation_status, w.created_at
         FROM wishes w
         JOIN guests g ON g.id = w.guest_id AND g.wedding_id = w.wedding_id
         WHERE w.wedding_id = ?
         ORDER BY w.created_at DESC
         LIMIT ? OFFSET ?`,
      )
        .bind(weddingId, limit, offset)
        .all<{
          id: string;
          guest_id: string;
          invite_id: string | null;
          display_name: string;
          salutation: string;
          message: string;
          moderation_status: string;
          created_at: string;
        }>(),
    ]);

    return c.json({
      page,
      limit,
      total: totalRow?.total ?? 0,
      wishes: wishesRes.results.map((w) => ({
        id: w.id,
        guestId: w.guest_id,
        inviteId: w.invite_id,
        guestDisplayName: w.display_name,
        guestSalutation: w.salutation,
        message: w.message,
        moderationStatus: w.moderation_status,
        createdAt: w.created_at,
      })),
    });
  });

  // Safe CSV Export (UTF-8 BOM + spreadsheet formula injection protection)
  router.get("/:id/export", async (c) => {
    const admin = c.get("adminUser");
    const weddingId = c.req.param("id");
    const membership = await assertWeddingMembership(c.env.DB, admin, weddingId);
    if (!membership) {
      return c.json({ error: "FORBIDDEN", message: "Access denied" }, 403);
    }

    const exportType = c.req.query("type") ?? "rsvps";
    if (!["guests", "rsvps", "wishes"].includes(exportType)) {
      return c.json(
        { error: "VALIDATION_ERROR", message: "type must be guests, rsvps, or wishes" },
        400,
      );
    }

    let lines: string[] = [];

    if (exportType === "guests") {
      const res = await c.env.DB.prepare(
        `SELECT display_name, salutation, party_size_limit, contact_phone, notes, created_at
         FROM guests WHERE wedding_id = ? AND active = 1 ORDER BY created_at ASC`,
      )
        .bind(weddingId)
        .all<{
          display_name: string;
          salutation: string;
          party_size_limit: number;
          contact_phone: string | null;
          notes: string | null;
          created_at: string;
        }>();
      lines = [
        "display_name,salutation,party_size_limit,contact_phone,notes,created_at",
        ...res.results.map((g) =>
          [
            escapeCsvCell(g.display_name),
            escapeCsvCell(g.salutation),
            escapeCsvCell(g.party_size_limit),
            escapeCsvCell(g.contact_phone),
            escapeCsvCell(g.notes),
            escapeCsvCell(g.created_at),
          ].join(","),
        ),
      ];
    } else if (exportType === "rsvps") {
      const res = await c.env.DB.prepare(
        `SELECT g.display_name, g.salutation, e.title AS event_title, r.status, r.party_size, r.note, r.updated_at
         FROM rsvps r
         JOIN guests g ON g.id = r.guest_id AND g.wedding_id = r.wedding_id
         JOIN wedding_events e ON e.id = r.event_id AND e.wedding_id = r.wedding_id
         WHERE r.wedding_id = ?
         ORDER BY r.updated_at DESC`,
      )
        .bind(weddingId)
        .all<{
          display_name: string;
          salutation: string;
          event_title: string;
          status: string;
          party_size: number;
          note: string | null;
          updated_at: string;
        }>();
      lines = [
        "display_name,salutation,event_title,status,party_size,note,updated_at",
        ...res.results.map((r) =>
          [
            escapeCsvCell(r.display_name),
            escapeCsvCell(r.salutation),
            escapeCsvCell(r.event_title),
            escapeCsvCell(r.status),
            escapeCsvCell(r.party_size),
            escapeCsvCell(r.note),
            escapeCsvCell(r.updated_at),
          ].join(","),
        ),
      ];
    } else {
      const res = await c.env.DB.prepare(
        `SELECT g.display_name, g.salutation, w.message, w.moderation_status, w.created_at
         FROM wishes w
         JOIN guests g ON g.id = w.guest_id AND g.wedding_id = w.wedding_id
         WHERE w.wedding_id = ?
         ORDER BY w.created_at DESC`,
      )
        .bind(weddingId)
        .all<{
          display_name: string;
          salutation: string;
          message: string;
          moderation_status: string;
          created_at: string;
        }>();
      lines = [
        "display_name,salutation,message,moderation_status,created_at",
        ...res.results.map((w) =>
          [
            escapeCsvCell(w.display_name),
            escapeCsvCell(w.salutation),
            escapeCsvCell(w.message),
            escapeCsvCell(w.moderation_status),
            escapeCsvCell(w.created_at),
          ].join(","),
        ),
      ];
    }

    const csvBody = `\uFEFF${lines.join("\r\n")}`;
    return new Response(csvBody, {
      status: 200,
      headers: {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": `attachment; filename="wedding-${exportType}.csv"`,
        "Cache-Control": "no-store",
      },
    });
  });

  return router;
}
