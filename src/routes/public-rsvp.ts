import { Hono } from "hono";
import type { AppEnv } from "../worker";
import { publicRsvpSchema } from "../security/validation";
import { checkRateLimit } from "../security/rate-limit";
import { submitPublicRsvp } from "../domain/rsvp/service";

export function createPublicRsvpRoutes() {
  const router = new Hono<AppEnv>();

  router.post("/", async (c) => {
    const clientIp = c.req.header("CF-Connecting-IP") ?? c.req.header("X-Forwarded-For") ?? "local";
    const maxPerMinute = Math.max(5, Number(c.env.RATE_LIMIT_PUBLIC_PER_MINUTE ?? "60") || 60);
    const rate = await checkRateLimit(c.env.DB, `pub:rsvp:${clientIp}`, maxPerMinute, 60_000);
    if (!rate.allowed) {
      return c.json(
        { error: "RATE_LIMITED", message: "Too many RSVP requests, please try again shortly" },
        429,
      );
    }

    const rawBody = await c.req.json().catch(() => null);
    const parsed = publicRsvpSchema.safeParse(rawBody);
    if (!parsed.success) {
      return c.json(
        {
          error: "VALIDATION_ERROR",
          message: "Invalid RSVP payload",
          details: parsed.error.flatten(),
        },
        400,
      );
    }

    const result = await submitPublicRsvp(c.env.DB, parsed.data);
    if (!result.ok) {
      return c.json({ error: result.error, message: result.message }, result.status);
    }

    return c.json(
      {
        ok: true,
        idempotentReplay: result.idempotentReplay,
        rsvp: result.rsvp,
      },
      200,
    );
  });

  return router;
}
