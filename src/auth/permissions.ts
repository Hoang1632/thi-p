import type { MiddlewareHandler } from "hono";
import type { AppEnv } from "../worker";
import { authenticateAdminSession, type AuthenticatedAdmin } from "./session";
import type { WeddingMemberRow } from "../db/types";

export const requireAdminAuth: MiddlewareHandler<AppEnv> = async (c, next) => {
  const admin = await authenticateAdminSession(c.env.DB, c.req.header("Authorization"));
  if (!admin) {
    return c.json(
      {
        error: "UNAUTHORIZED",
        message: "Valid studio bearer session is required",
      },
      401,
    );
  }
  c.set("adminUser", admin);
  await next();
};

export async function assertWeddingMembership(
  db: D1Database,
  user: AuthenticatedAdmin,
  weddingId: string,
  allowedMemberRoles: Array<WeddingMemberRow["role"]> = ["owner", "editor", "viewer"],
): Promise<WeddingMemberRow | null> {
  const membership = await db
    .prepare(
      `SELECT wedding_id, user_id, role, created_at
       FROM wedding_members
       WHERE wedding_id = ? AND user_id = ?`,
    )
    .bind(weddingId, user.id)
    .first<WeddingMemberRow>();

  if (!membership) {
    return null;
  }

  if (!allowedMemberRoles.includes(membership.role)) {
    return null;
  }

  return membership;
}
