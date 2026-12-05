import { randomBytes, randomUUID } from "node:crypto";
import { db, now, id } from "./db";
import { HttpError, type Ctx } from "./http";

export type Role = "admin" | "guard" | "resident";

export type SessionUser = {
  id: string;
  name: string;
  phone: string;
  role: Role;
  societyId: string;
  societyName: string;
  unitId: string | null;
  unitLabel: string | null;
};

const SESSION_TTL_MS = 1000 * 60 * 60 * 12; // 12 hours

export const SESSION_COOKIE = "mg_session";

export async function login(phone: string, password: string): Promise<{ token: string; user: SessionUser } | null> {
  const row = db
    .query(
      `SELECT u.id, u.society_id, u.name, u.phone, u.role, u.password_hash, u.unit_id
       FROM users u WHERE u.phone = ? LIMIT 1`,
    )
    .get(phone) as
    | { id: string; society_id: string; name: string; phone: string; role: Role; password_hash: string; unit_id: string | null }
    | null;
  if (!row) return null;
  const ok = await Bun.password.verify(password, row.password_hash);
  if (!ok) return null;
  const token = newSession(row.id);
  return { token, user: toSessionUser(row.id) };
}

export function newSession(userId: string): string {
  const token = randomBytes(32).toString("hex");
  const t = now();
  db.query("INSERT INTO sessions (token, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)")
    .run(token, userId, t + SESSION_TTL_MS, t);
  return token;
}

export function readSession(token: string): SessionUser | null {
  if (!token) return null;
  const row = db
    .query("SELECT user_id, expires_at FROM sessions WHERE token = ?")
    .get(token) as { user_id: string; expires_at: number } | null;
  if (!row) return null;
  if (row.expires_at < now()) {
    db.query("DELETE FROM sessions WHERE token = ?").run(token);
    return null;
  }
  return toSessionUser(row.user_id);
}

export function destroySession(token: string) {
  if (!token) return;
  db.query("DELETE FROM sessions WHERE token = ?").run(token);
}

export function toSessionUser(userId: string): SessionUser | null {
  const row = db
    .query(
      `SELECT u.id, u.name, u.phone, u.role, u.society_id, s.name AS society_name,
              u.unit_id, un.label AS unit_label
       FROM users u
       JOIN societies s ON s.id = u.society_id
       LEFT JOIN units un ON un.id = u.unit_id
       WHERE u.id = ?`,
    )
    .get(userId) as
    | {
        id: string; name: string; phone: string; role: Role; society_id: string;
        society_name: string; unit_id: string | null; unit_label: string | null;
      }
    | null;
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    phone: row.phone,
    role: row.role,
    societyId: row.society_id,
    societyName: row.society_name,
    unitId: row.unit_id,
    unitLabel: row.unit_label,
  };
}

export function requireAuth(ctx: Ctx): SessionUser {
  if (!ctx.auth) throw new HttpError(401, "Sign in to continue");
  return ctx.auth;
}

export function requireRole(ctx: Ctx, ...roles: Role[]): SessionUser {
  const user = requireAuth(ctx);
  if (!roles.includes(user.role)) throw new HttpError(403, "You do not have access to this");
  return user;
}

export function requireUnit(user: SessionUser): string {
  if (!user.unitId) throw new HttpError(409, "This account is not linked to a flat");
  return user.unitId;
}

/* --------------------------------------------------------------- audit ---- */

export function maskPhone(phone: string): string {
  const digits = phone.replace(/\D/g, "");
  if (digits.length <= 4) return "••••";
  return `${"•".repeat(Math.max(0, digits.length - 4))}${digits.slice(-4)}`;
}

export function audit(
  actor: { id: string; name: string } | null,
  societyId: string,
  action: string,
  entity: string,
  entityId: string,
  meta: Record<string, unknown> = {},
) {
  db.query(
    `INSERT INTO audit (id, society_id, actor_id, actor_name, action, entity, entity_id, meta, at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    randomUUID(), societyId, actor?.id ?? null, actor?.name ?? "system",
    action, entity, entityId, JSON.stringify(meta), now(),
  );
}

export function notify(
  societyId: string,
  userId: string,
  title: string,
  body: string,
  opts: { level?: "info" | "success" | "warn" | "alert"; ref?: string } = {},
) {
  db.query(
    `INSERT INTO notifications (id, society_id, user_id, title, body, level, ref, read_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
  ).run(id(), societyId, userId, title, body, opts.level ?? "info", opts.ref ?? null, now());
}
