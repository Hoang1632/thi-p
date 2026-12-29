import { Hono } from "hono";
import type { AppEnv } from "../worker";
import { publicResolveSchema } from "../security/validation";
import { checkRateLimit } from "../security/rate-limit";
import {
  buildPublicInvitationDto,
  resolveActiveInvitationContext,
} from "../domain/invitations/service";

export function createPublicInviteRoutes() {
  const router = new Hono<AppEnv>();

  router.post("/resolve", async (c) => {
    const clientIp = c.req.header("CF-Connecting-IP") ?? c.req.header("X-Forwarded-For") ?? "local";
    const maxPerMinute = Math.max(5, Number(c.env.RATE_LIMIT_PUBLIC_PER_MINUTE ?? "60") || 60);
    const rate = await checkRateLimit(c.env.DB, `pub:resolve:${clientIp}`, maxPerMinute, 60_000);
    if (!rate.allowed) {
      return c.json(
        { error: "RATE_LIMITED", message: "Too many requests, please try again shortly" },
        429,
      );
    }

    const rawBody = await c.req.json().catch(() => null);
    const parsed = publicResolveSchema.safeParse(rawBody);
    if (!parsed.success) {
      return c.json(
        { error: "VALIDATION_ERROR", message: "Invalid invitation token payload" },
        400,
      );
    }

    const resolved = await resolveActiveInvitationContext(c.env.DB, parsed.data.token);
    if (!resolved) {
      return c.json(
        { error: "INVITATION_NOT_FOUND", message: "Invitation not found or no longer active" },
        404,
      );
    }

    const dto = await buildPublicInvitationDto(c.env.DB, resolved);
    return c.json(dto, 200);
  });

  return router;
}
