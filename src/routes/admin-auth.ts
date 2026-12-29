import { Hono } from "hono";
import type { AppEnv } from "../worker";
import {
  bootstrapAdminSchema,
  loginSchema,
  sanitizePlainText,
} from "../security/validation";
import {
  hashPassword,
  timingSafeEqualStrings,
  verifyPassword,
} from "../security/tokens";
import { createAdminSession, revokeAdminSession } from "../auth/session";
import { requireAdminAuth } from "../auth/permissions";
import { recordAuditEvent } from "../db/queries";
import type { StudioUserRow } from "../db/types";

export function createAdminAuthRoutes() {
  const router = new Hono<AppEnv>();

  router.post("/bootstrap", async (c) => {
    const providedKey = c.req.header("X-Bootstrap-Key") ?? "";
    const expectedKey = c.env.BOOTSTRAP_ADMIN_KEY ?? "";
    if (!expectedKey || !(await timingSafeEqualStrings(providedKey, expectedKey))) {
      return c.json(
        { error: "FORBIDDEN", message: "Invalid or missing bootstrap key" },
        403,
      );
    }

    const rawBody = await c.req.json().catch(() => null);
    const parsed = bootstrapAdminSchema.safeParse(rawBody);
    if (!parsed.success) {
      return c.json(
        {
          error: "VALIDATION_ERROR",
          message: "Invalid bootstrap payload",
          details: parsed.error.flatten(),
        },
        400,
      );
    }

    const email = parsed.data.email.toLowerCase().trim();
    const existing = await c.env.DB.prepare("SELECT id FROM studio_users WHERE email = ?")
      .bind(email)
      .first<{ id: string }>();

    if (existing) {
      return c.json(
        { error: "CONFLICT", message: "Studio user with this email already exists" },
        409,
      );
    }

    const userId = `usr_${crypto.randomUUID()}`;
    const passwordHash = await hashPassword(parsed.data.password);
    const displayName = sanitizePlainText(parsed.data.displayName);

    await c.env.DB.prepare(
      `INSERT INTO studio_users (id, identity_provider_id, email, display_name, role, password_hash, active)
       VALUES (?, ?, ?, ?, ?, ?, 1)`,
    )
      .bind(userId, `local:${email}`, email, displayName, parsed.data.role, passwordHash)
      .run();

    await recordAuditEvent(c.env.DB, {
      actorId: userId,
      eventType: "auth.user_bootstrapped",
      metadata: { role: parsed.data.role },
    });

    return c.json(
      {
        user: {
          id: userId,
          email,
          displayName,
          role: parsed.data.role,
        },
      },
      201,
    );
  });

  router.post("/login", async (c) => {
    const rawBody = await c.req.json().catch(() => null);
    const parsed = loginSchema.safeParse(rawBody);
    if (!parsed.success) {
      return c.json(
        { error: "VALIDATION_ERROR", message: "Invalid login payload" },
        400,
      );
    }

    const email = parsed.data.email.toLowerCase().trim();
    const user = await c.env.DB.prepare(
      "SELECT * FROM studio_users WHERE email = ? AND active = 1",
    )
      .bind(email)
      .first<StudioUserRow>();

    if (!user || !user.password_hash) {
      return c.json(
        { error: "UNAUTHORIZED", message: "Invalid email or password" },
        401,
      );
    }

    const valid = await verifyPassword(parsed.data.password, user.password_hash);
    if (!valid) {
      return c.json(
        { error: "UNAUTHORIZED", message: "Invalid email or password" },
        401,
      );
    }

    const session = await createAdminSession(c.env.DB, user.id);

    await recordAuditEvent(c.env.DB, {
      actorId: user.id,
      eventType: "auth.login",
      metadata: { sessionId: session.sessionId },
    });

    return c.json(
      {
        token: session.token,
        expiresAt: session.expiresAt,
        user: {
          id: user.id,
          email: user.email,
          displayName: user.display_name,
          role: user.role,
        },
      },
      200,
    );
  });

  router.post("/logout", requireAdminAuth, async (c) => {
    const admin = c.get("adminUser");
    await revokeAdminSession(c.env.DB, admin.sessionId);
    await recordAuditEvent(c.env.DB, {
      actorId: admin.id,
      eventType: "auth.logout",
      metadata: { sessionId: admin.sessionId },
    });
    return c.json({ ok: true }, 200);
  });

  router.get("/me", requireAdminAuth, (c) => {
    const admin = c.get("adminUser");
    return c.json(
      {
        user: {
          id: admin.id,
          email: admin.email,
          displayName: admin.displayName,
          role: admin.role,
        },
      },
      200,
    );
  });

  return router;
}
