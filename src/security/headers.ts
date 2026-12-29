import type { MiddlewareHandler } from "hono";
import type { AppEnv } from "../worker";

export function parseAllowedOrigins(raw: string | undefined): Set<string> {
  if (!raw) return new Set();
  return new Set(
    raw
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  );
}

/**
 * Strict CORS allowlist + privacy/anti-caching security headers.
 * Never returns wildcard '*' with credentials.
 */
export const securityAndCorsMiddleware: MiddlewareHandler<AppEnv> = async (c, next) => {
  const origin = c.req.header("Origin");
  const allowedOrigins = parseAllowedOrigins(c.env.CORS_ALLOWED_ORIGINS);
  const isOriginAllowed = Boolean(origin && allowedOrigins.has(origin));

  if (c.req.method === "OPTIONS") {
    if (origin && !isOriginAllowed) {
      return c.json(
        { error: "CORS_ORIGIN_DENIED", message: "Origin not allowed" },
        403,
        {
          "Cache-Control": "no-store",
          Vary: "Origin",
        },
      );
    }
    const headers: Record<string, string> = {
      "Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Bootstrap-Key, Idempotency-Key",
      "Access-Control-Max-Age": "600",
      "Cache-Control": "no-store",
      Vary: "Origin",
    };
    if (isOriginAllowed && origin) {
      headers["Access-Control-Allow-Origin"] = origin;
    }
    return new Response(null, { status: 204, headers });
  }

  await next();

  c.header("Cache-Control", "no-store");
  c.header("Referrer-Policy", "no-referrer");
  c.header("X-Robots-Tag", "noindex, nofollow");
  c.header("X-Content-Type-Options", "nosniff");
  c.header("Vary", "Origin");

  if (isOriginAllowed && origin) {
    c.header("Access-Control-Allow-Origin", origin);
  }
};
