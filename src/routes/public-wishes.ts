import { Hono } from "hono";
import type { AppEnv } from "../worker";
import { publicWishSchema } from "../security/validation";
import { checkRateLimit } from "../security/rate-limit";
import { submitPublicWish } from "../domain/wishes/service";

export function createPublicWishRoutes() {
  const router = new Hono<AppEnv>();

  router.post("/", async (c) => {
    const clientIp = c.req.header("CF-Connecting-IP") ?? c.req.header("X-Forwarded-For") ?? "local";
    const maxPerMinute = Math.max(5, Number(c.env.RATE_LIMIT_PUBLIC_PER_MINUTE ?? "60") || 60);
    const rate = await checkRateLimit(c.env.DB, `pub:wish:${clientIp}`, maxPerMinute, 60_000);
    if (!rate.allowed) {
      return c.json(
        { error: "RATE_LIMITED", message: "Too many wish requests, please try again shortly" },
        429,
      );
    }

    const rawBody = await c.req.json().catch(() => null);
    const parsed = publicWishSchema.safeParse(rawBody);
    if (!parsed.success) {
      return c.json(
        {
          error: "VALIDATION_ERROR",
          message: "Invalid wish payload",
          details: parsed.error.flatten(),
        },
        400,
      );
    }

    const result = await submitPublicWish(c.env.DB, parsed.data);
    if (!result.ok) {
      return c.json({ error: result.error, message: result.message }, result.status);
    }

    return c.json(
      {
        ok: true,
        idempotentReplay: result.idempotentReplay,
        wish: result.wish,
      },
      result.idempotentReplay ? 200 : 201,
    );
  });

  return router;
}
