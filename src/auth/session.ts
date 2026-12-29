import { generateOpaqueToken, sha256Hex } from "../security/tokens";
import type { StudioUserRow } from "../db/types";

export interface AuthenticatedAdmin {
  id: string;
  email: string;
  displayName: string;
  role: StudioUserRow["role"];
  sessionId: string;
}

const SESSION_TTL_HOURS = 24;

export async function createAdminSession(
  db: D1Database,
  userId: string,
): Promise<{ token: string; sessionId: string; expiresAt: string }> {
  const token = generateOpaqueToken(32); // 256-bit session token
  const tokenHash = await sha256Hex(token);
  const sessionId = `ses_${crypto.randomUUID()}`;
  const expiresAt = new Date(Date.now() + SESSION_TTL_HOURS * 3600 * 1000).toISOString();

  await db
    .prepare(
      `INSERT INTO admin_sessions (id, user_id, token_hash, expires_at)
       VALUES (?, ?, ?, ?)`,
    )
    .bind(sessionId, userId, tokenHash, expiresAt)
    .run();

  return { token, sessionId, expiresAt };
}

export async function authenticateAdminSession(
  db: D1Database,
  authHeader: string | undefined,
): Promise<AuthenticatedAdmin | null> {
  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    return null;
  }
  const rawToken = authHeader.slice("Bearer ".length).trim();
  if (rawToken.length < 16) {
    return null;
  }
  const tokenHash = await sha256Hex(rawToken);
  const nowIso = new Date().toISOString();

  const row = await db
    .prepare(
      `SELECT s.id AS session_id, u.id, u.email, u.display_name, u.role
       FROM admin_sessions s
       JOIN studio_users u ON u.id = s.user_id
       WHERE s.token_hash = ?
         AND s.revoked_at IS NULL
         AND s.expires_at > ?
         AND u.active = 1`,
    )
    .bind(tokenHash, nowIso)
    .first<{
      session_id: string;
      id: string;
      email: string;
      display_name: string;
      role: StudioUserRow["role"];
    }>();

  if (!row) return null;

  return {
    id: row.id,
    email: row.email,
    displayName: row.display_name,
    role: row.role,
    sessionId: row.session_id,
  };
}

export async function revokeAdminSession(db: D1Database, sessionId: string): Promise<void> {
  await db
    .prepare("UPDATE admin_sessions SET revoked_at = ? WHERE id = ?")
    .bind(new Date().toISOString(), sessionId)
    .run();
}
