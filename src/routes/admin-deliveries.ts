import { Hono } from "hono";
import type { AppEnv } from "../worker";
import { assertWeddingMembership, requireAdminAuth } from "../auth/permissions";
import { checkWeddingWritableState } from "../db/queries";
import {
  deliveryMarkSharedSchema,
  deliveryMockDispatchSchema,
  deliveryPreviewSchema,
} from "../security/validation";
import {
  isRealDeliveryEnabled,
  markInviteSharedManually,
  previewShareMessages,
  runMockOutboxDispatch,
} from "../domain/deliveries/service";
import type { DeliveryJobRow } from "../db/types";

export function createAdminDeliveryRoutes() {
  const router = new Hono<AppEnv>();
  router.use("*", requireAdminAuth);

  router.get("/:id/deliveries", async (c) => {
    const admin = c.get("adminUser");
    const weddingId = c.req.param("id");
    const membership = await assertWeddingMembership(c.env.DB, admin, weddingId);
    if (!membership) {
      return c.json({ error: "FORBIDDEN", message: "Access denied" }, 403);
    }

    const jobsRes = await c.env.DB.prepare(
      "SELECT * FROM delivery_jobs WHERE wedding_id = ? ORDER BY updated_at DESC LIMIT 100",
    )
      .bind(weddingId)
      .all<DeliveryJobRow>();

    return c.json({
      realDeliveryEnabled: isRealDeliveryEnabled(c.env),
      jobs: jobsRes.results,
    });
  });

  router.post("/:id/deliveries/preview", async (c) => {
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
          message: "Purged or expired wedding cannot preview deliveries",
        },
        410,
      );
    }

    const rawBody = await c.req.json().catch(() => null);
    const parsed = deliveryPreviewSchema.safeParse(rawBody);
    if (!parsed.success) {
      return c.json(
        {
          error: "VALIDATION_ERROR",
          message: "Invalid delivery preview payload",
          details: parsed.error.flatten(),
        },
        400,
      );
    }

    const result = await previewShareMessages(
      c.env.DB,
      c.env,
      weddingId,
      parsed.data.inviteIds,
      parsed.data.messageTemplate,
    );
    if (!result) {
      return c.json({ error: "NOT_FOUND", message: "Wedding not found" }, 404);
    }
    return c.json(result, 200);
  });

  router.post("/:id/deliveries/mark-shared", async (c) => {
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
          message: "Purged or expired wedding cannot record deliveries",
        },
        410,
      );
    }

    const rawBody = await c.req.json().catch(() => null);
    const parsed = deliveryMarkSharedSchema.safeParse(rawBody);
    if (!parsed.success) {
      return c.json(
        {
          error: "VALIDATION_ERROR",
          message: "Invalid mark-shared payload",
          details: parsed.error.flatten(),
        },
        400,
      );
    }

    const res = await markInviteSharedManually(c.env.DB, weddingId, admin.id, parsed.data);
    if (!res.ok) {
      return c.json({ error: res.error, message: res.message }, res.status);
    }
    return c.json(res, res.idempotentReplay ? 200 : 201);
  });

  router.post("/:id/deliveries/mock-dispatch", async (c) => {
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
          message: "Purged or expired wedding cannot dispatch deliveries",
        },
        410,
      );
    }

    const rawBody = await c.req.json().catch(() => null);
    const parsed = deliveryMockDispatchSchema.safeParse(rawBody);
    if (!parsed.success) {
      return c.json(
        {
          error: "VALIDATION_ERROR",
          message: "Invalid mock-dispatch payload",
          details: parsed.error.flatten(),
        },
        400,
      );
    }

    const res = await runMockOutboxDispatch(c.env.DB, c.env, weddingId, admin.id, parsed.data);
    if (!res.ok) {
      return c.json({ error: res.error, message: res.message }, res.status);
    }
    return c.json(res, 200);
  });

  return router;
}
