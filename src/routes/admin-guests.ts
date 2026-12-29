import { Hono } from "hono";
import type { AppEnv } from "../worker";
import { assertWeddingMembership, requireAdminAuth } from "../auth/permissions";
import {
  csvCommitSchema,
  csvPreviewSchema,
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
    return c.json(result, result.idempotentReplay ? 200 : 201);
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
      if (!issued) {
        return c.json({ error: "NOT_FOUND", message: "Guest not found in this wedding" }, 404);
      }
      return c.json({ invite: issued }, data.action === "issue" ? 201 : 200);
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

    const [totalRow, guestsRes] = await Promise.all([
      c.env.DB.prepare("SELECT COUNT(*) AS total FROM guests WHERE wedding_id = ? AND active = 1")
        .bind(weddingId)
        .first<{ total: number }>(),
      c.env.DB.prepare(
        `SELECT g.id, g.display_name, g.salutation, g.party_size_limit,
                g.contact_phone, g.facebook_url, g.notes, g.created_at,
                (
                  SELECT t.id FROM invitation_tokens t
                  WHERE t.guest_id = g.id AND t.wedding_id = g.wedding_id AND t.revoked_at IS NULL
                  ORDER BY t.created_at DESC LIMIT 1
                ) AS active_invite_id,
                (
                  SELECT t.last_opened_at FROM invitation_tokens t
                  WHERE t.guest_id = g.id AND t.wedding_id = g.wedding_id AND t.revoked_at IS NULL
                  ORDER BY t.created_at DESC LIMIT 1
                ) AS last_opened_at
         FROM guests g
         WHERE g.wedding_id = ? AND g.active = 1
         ORDER BY g.created_at ASC
         LIMIT ? OFFSET ?`,
      )
        .bind(weddingId, limit, offset)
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

  return router;
}
