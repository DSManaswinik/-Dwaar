import { db, id, now, setting } from "./db";
import {
  audit, destroySession, login, maskPhone, notify, requireAuth, requireRole,
  requireUnit, SESSION_COOKIE, type SessionUser,
} from "./auth";
import { CODE_TTL_MS, generateCode, hashCode, signQr, verifyQr } from "./codes";
import { HttpError, cookie, json, num, route, str, type Ctx } from "./http";
import { broadcast, broadcastUnit, online } from "./realtime";
import {
  STAY_LIMIT_MIN, detectFlags, matchAutoRule, normalizePhone, overstays,
  patternCandidates, recentAnomalies, startOfToday,
} from "./insights";

/* ------------------------------------------------------------------ types ---- */

const PURPOSES = ["guest", "delivery", "service", "cab", "staff"] as const;
type Purpose = (typeof PURPOSES)[number];

type VisitRow = {
  id: string;
  society_id: string;
  unit_id: string;
  pass_id: string | null;
  guard_id: string | null;
  guest_name: string;
  guest_phone: string;
  guest_photo: string | null;
  purpose: string;
  vehicle: string;
  gate: string;
  status: string;
  flags: string;
  client_ref: string | null;
  entered_at: number | null;
  exited_at: number | null;
  decided_by: string | null;
  decided_at: number | null;
  decided_note: string | null;
  created_at: number;
  unit_label?: string;
  guard_name?: string | null;
};

type PassRow = {
  id: string;
  society_id: string;
  unit_id: string;
  created_by: string;
  guest_name: string;
  guest_phone: string;
  kind: string;
  vehicle: string;
  notes: string;
  valid_from: number;
  valid_to: number;
  max_entries: number;
  uses: number;
  status: string;
  created_at: number;
  unit_label?: string;
};

const VISIT_SELECT = `
  SELECT v.*, un.label AS unit_label, gu.name AS guard_name
  FROM visits v
  JOIN units un ON un.id = v.unit_id
  LEFT JOIN users gu ON gu.id = v.guard_id
`;

function serializeVisit(row: VisitRow, nowTs = Date.now()) {
  let flags: unknown[] = [];
  try { flags = JSON.parse(row.flags ?? "[]"); } catch { flags = []; }
  const limit = STAY_LIMIT_MIN[row.purpose] ?? 480;
  const insideMinutes =
    row.status === "approved" && row.entered_at
      ? Math.max(0, Math.floor((nowTs - row.entered_at) / 60_000))
      : 0;
  return {
    id: row.id,
    unitId: row.unit_id,
    unitLabel: row.unit_label ?? "",
    guestName: row.guest_name,
    guestPhone: row.guest_phone,
    guestPhoto: row.guest_photo ?? null,
    purpose: row.purpose,
    vehicle: row.vehicle,
    gate: row.gate,
    status: row.status,
    flags,
    passId: row.pass_id,
    guardName: row.guard_name ?? null,
    enteredAt: row.entered_at,
    exitedAt: row.exited_at,
    decidedAt: row.decided_at,
    decidedNote: row.decided_note,
    createdAt: row.created_at,
    waitedSeconds:
      row.status === "pending" ? Math.max(0, Math.floor((nowTs - row.created_at) / 1000)) : 0,
    insideMinutes,
    overstay: row.status === "approved" && insideMinutes > limit,
    stayLimitMinutes: limit,
  };
}

function getVisit(visitId: string, societyId: string): VisitRow {
  const row = db
    .query(`${VISIT_SELECT} WHERE v.id = ? AND v.society_id = ?`)
    .get(visitId, societyId) as VisitRow | null;
  if (!row) throw new HttpError(404, "Visit not found");
  return row;
}

function getPass(passId: string, societyId: string): PassRow {
  const row = db
    .query("SELECT p.*, un.label AS unit_label FROM passes p JOIN units un ON un.id = p.unit_id WHERE p.id = ? AND p.society_id = ?")
    .get(passId, societyId) as PassRow | null;
  if (!row) throw new HttpError(404, "Pass not found");
  return row;
}

function serializePass(row: PassRow) {
  const activeCodes = db
    .query(
      `SELECT COUNT(*) AS n FROM gate_codes
       WHERE pass_id = ? AND revoked = 0 AND expires_at > ? AND uses < max_uses`,
    )
    .get(row.id, now()) as { n: number };
  const remaining = Math.max(0, row.max_entries - row.uses);
  return {
    id: row.id,
    unitId: row.unit_id,
    unitLabel: row.unit_label ?? "",
    guestName: row.guest_name,
    guestPhone: row.guest_phone,
    kind: row.kind,
    vehicle: row.vehicle,
    notes: row.notes,
    validFrom: row.valid_from,
    validTo: row.valid_to,
    maxEntries: row.max_entries,
    uses: row.uses,
    remaining,
    status: row.status,
    activeCodes: activeCodes.n,
    createdAt: row.created_at,
    expired: row.valid_to < now(),
  };
}

function unitResidents(unitId: string) {
  return db
    .query("SELECT id FROM users WHERE unit_id = ? AND role = 'resident'")
    .all(unitId) as Array<{ id: string }>;
}

function acceptPurpose(value: unknown): Purpose {
  const purpose = str(value, "purpose", { max: 20 }) as Purpose;
  if (!PURPOSES.includes(purpose)) throw new HttpError(400, "purpose is not a valid visitor type");
  return purpose;
}

/* ------------------------------------------------------------- rate limit ---- */

const attempts = new Map<string, { count: number; resetAt: number }>();

function rateLimit(key: string, max: number, windowMs: number) {
  const entry = attempts.get(key);
  const t = now();
  if (!entry || entry.resetAt < t) {
    attempts.set(key, { count: 1, resetAt: t + windowMs });
    return true;
  }
  entry.count += 1;
  if (entry.count > max) return false;
  return true;
}

setInterval(() => {
  const t = now();
  for (const [key, entry] of attempts) if (entry.resetAt < t) attempts.delete(key);
}, 60_000).unref?.();

/* ------------------------------------------------------------------- auth ---- */

route("POST", "/api/auth/login", async (ctx) => {
  const body = await ctx.body<{ phone?: string; password?: string }>();
  const rawPhone = str(body.phone, "phone", { max: 24 });
  const password = str(body.password, "password", { max: 200 });
  const digits = rawPhone.replace(/\D/g, "");
  const phone = digits.length > 10 ? digits.slice(-10) : digits;
  if (phone.length !== 10) throw new HttpError(400, "Enter a 10-digit mobile number");

  const key = `${ctx.req.headers.get("x-forwarded-for") ?? "local"}:${phone}`;
  if (!rateLimit(key, 8, 5 * 60_000)) throw new HttpError(429, "Too many attempts. Wait 5 minutes.");

  const result = await login(phone, password);
  if (!result) throw new HttpError(401, "Wrong number or password");

  audit(result.user, result.user.societyId, "auth.login", "user", result.user.id, {
    role: result.user.role,
  });

  const secure = ctx.url.protocol === "https:" ||
    ctx.req.headers.get("x-forwarded-proto") === "https";
  const headers = new Headers({ "content-type": "application/json; charset=utf-8" });
  headers.append(
    "set-cookie",
    cookie(SESSION_COOKIE, result.token, {
      maxAge: 60 * 60 * 12, secure, sameSite: "Lax",
    }),
  );
  return new Response(
    JSON.stringify({ user: result.user }),
    { status: 200, headers },
  );
});

route("POST", "/api/auth/logout", async (ctx) => {
  const token = ctx.cookies[SESSION_COOKIE] ?? "";
  destroySession(token);
  const headers = new Headers({ "content-type": "application/json; charset=utf-8" });
  headers.append("set-cookie", cookie(SESSION_COOKIE, "", { maxAge: 0 }));
  return new Response(JSON.stringify({ ok: true }), { status: 200, headers });
});

route("GET", "/api/auth/me", (ctx) => {
  const user = requireAuth(ctx);
  return json({ user });
});

/* ------------------------------------------------------------------- meta ---- */

route("GET", "/api/meta", (ctx) => {
  const user = requireAuth(ctx);
  const units = db
    .query("SELECT id, tower, number, label FROM units WHERE society_id = ? ORDER BY label")
    .all(user.societyId);
  return json({
    society: { name: user.societyName },
    units,
    purposes: PURPOSES,
    settings: {
      autoApprove: setting(user.societyId, "auto_approve_enabled", "true") === "true",
      anomalyDetection: setting(user.societyId, "anomaly_detection", "true") === "true",
      retentionDays: Number(setting(user.societyId, "data_retention_days", "30")),
    },
    online: online(user.societyId),
  });
});

/* ----------------------------------------------------------------- visits ---- */

route("POST", "/api/visits", async (ctx) => {
  const guard = requireRole(ctx, "guard", "admin");
  const body = await ctx.body<{
    unitId?: string; guestName?: string; guestPhone?: string; purpose?: string;
    vehicle?: string; gate?: string; clientRef?: string; passId?: string; photo?: string;
  }>();

  const unitId = str(body.unitId, "unitId", { max: 64 });
  const unit = db
    .query("SELECT id, label FROM units WHERE id = ? AND society_id = ?")
    .get(unitId, guard.societyId) as { id: string; label: string } | null;
  if (!unit) throw new HttpError(400, "Unknown flat");

  const guestName = str(body.guestName, "guestName", { min: 2, max: 80 });
  const guestPhone = str(body.guestPhone, "guestPhone", { max: 24, optional: true });
  const purpose = acceptPurpose(body.purpose ?? "guest");
  const vehicle = str(body.vehicle, "vehicle", { max: 20, optional: true }).toUpperCase();
  const gate = str(body.gate, "gate", { max: 40, optional: true }) || "Main gate";
  const clientRef = str(body.clientRef, "clientRef", { max: 64, optional: true });
  const photo = str(body.photo, "photo", { max: 300_000, optional: true });

  const t = now();

  // idempotency: an offline guard device may replay the same entry after reconnect
  if (clientRef) {
    const existing = db
      .query(`${VISIT_SELECT} WHERE v.society_id = ? AND v.client_ref = ?`)
      .get(guard.societyId, clientRef) as VisitRow | null;
    if (existing) return json({ visit: serializeVisit(existing, t), replayed: true });
  }

  const flags = setting(guard.societyId, "anomaly_detection", "true") === "true"
    ? detectFlags({ societyId: guard.societyId, unitId, guestName, guestPhone, purpose, at: t })
    : [];

  let pass: PassRow | null = null;
  const passId = str(body.passId, "passId", { max: 64, optional: true });
  if (passId) {
    pass = getPass(passId, guard.societyId);
    if (pass.unit_id !== unitId) throw new HttpError(400, "That pass belongs to another flat");
    if (pass.status !== "active") throw new HttpError(409, "That pass is no longer active");
    if (pass.valid_to < t) throw new HttpError(409, "That pass has expired");
    if (pass.uses >= pass.max_entries) throw new HttpError(409, "That pass is used up");
  }

  const autoRule = pass
    ? null
    : setting(guard.societyId, "auto_approve_enabled", "true") === "true"
      ? matchAutoRule({ societyId: guard.societyId, unitId, guestName, guestPhone, purpose, at: t })
      : null;

  const approved = Boolean(pass || autoRule);
  const visitId = id();
  const decidedNote = pass ? `pass:${pass.id}` : autoRule ? `auto-rule:${autoRule.id}` : null;

  db.query(
    `INSERT INTO visits (id, society_id, unit_id, pass_id, guard_id, guest_name, guest_phone,
       guest_photo, purpose, vehicle, gate, status, flags, client_ref, entered_at, exited_at,
       decided_by, decided_at, decided_note, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)`,
  ).run(
    visitId, guard.societyId, unitId, pass?.id ?? null, guard.id, guestName, normalizePhone(guestPhone),
    photo || null, purpose, vehicle, gate,
    approved ? "approved" : "pending",
    JSON.stringify(flags), clientRef || null,
    approved ? t : null,
    approved ? "system" : null,
    approved ? t : null,
    decidedNote, t,
  );

  if (pass) {
    db.query("UPDATE passes SET uses = uses + 1 WHERE id = ?").run(pass.id);
  }

  const visit = getVisit(visitId, guard.societyId);

  for (const resident of unitResidents(unitId)) {
    notify(
      guard.societyId, resident.id,
      approved ? "Visitor let in" : "Visitor at the gate",
      approved
        ? `${guestName} was let into ${unit.label}${autoRule ? " automatically" : " on a pass"}`
        : `${guestName} is waiting at ${gate} for ${unit.label}`,
      { level: approved ? "success" : "warn", ref: visitId },
    );
  }

  audit(guard, guard.societyId, "visit.created", "visit", visitId, {
    unit: unit.label, purpose, status: visit.status,
    guest: guestName, phone: maskPhone(guestPhone),
    auto: autoRule ? "rule" : pass ? "pass" : null,
    flags: flags.map((f) => f.code),
  });

  const payload = { visit: serializeVisit(visit) };
  broadcastUnit(guard.societyId, unitId, "visit.created", payload);
  broadcast(guard.societyId, "guard.feed", payload,
    (data) => data.role === "guard" || data.role === "admin");

  return json(payload, { status: 201 });
});

route("GET", "/api/visits", (ctx) => {
  const user = requireAuth(ctx);
  const statuses = (ctx.url.searchParams.get("status") ?? "")
    .split(",").map((s) => s.trim()).filter(Boolean);
  const q = (ctx.url.searchParams.get("q") ?? "").trim();
  const limit = Math.min(100, Math.max(1, Number(ctx.url.searchParams.get("limit") ?? 60)));

  const where = ["v.society_id = ?"];
  const args: Array<string | number> = [user.societyId];

  if (user.role === "resident") {
    if (!user.unitId) return json({ visits: [] });
    where.push("v.unit_id = ?");
    args.push(user.unitId);
  }
  if (statuses.length > 0) {
    where.push(`v.status IN (${statuses.map(() => "?").join(",")})`);
    args.push(...statuses);
  }
  if (q) {
    where.push("(v.guest_name LIKE ? OR v.guest_phone LIKE ? OR v.vehicle LIKE ? OR un.label LIKE ?)");
    const like = `%${q}%`;
    args.push(like, like, like, like);
  }

  const rows = db
    .query(`${VISIT_SELECT} WHERE ${where.join(" AND ")} ORDER BY v.created_at DESC LIMIT ${limit}`)
    .all(...args) as VisitRow[];
  const t = now();
  return json({ visits: rows.map((row) => serializeVisit(row, t)) });
});

route("POST", "/api/visits/:id/decide", async (ctx) => {
  const user = requireRole(ctx, "resident", "admin");
  const body = await ctx.body<{ decision?: string; note?: string }>();
  const decision = str(body.decision, "decision", { max: 10 });
  if (decision !== "approve" && decision !== "deny") {
    throw new HttpError(400, "decision must be approve or deny");
  }
  const note = str(body.note, "note", { max: 200, optional: true });

  const visit = getVisit(ctx.params.id!, user.societyId);
  if (user.role !== "admin" && visit.unit_id !== user.unitId) {
    throw new HttpError(403, "That visitor is not for your flat");
  }
  if (visit.status !== "pending") throw new HttpError(409, "This request was already handled");

  const t = now();
  const approved = decision === "approve";
  db.query(
    `UPDATE visits SET status = ?, decided_by = ?, decided_at = ?, decided_note = ?, entered_at = ?
     WHERE id = ?`,
  ).run(
    approved ? "approved" : "denied", user.id, t, note || null,
    approved ? t : null, visit.id,
  );

  if (visit.guard_id) {
    notify(user.societyId, visit.guard_id,
      approved ? "Resident approved entry" : "Resident denied entry",
      `${visit.guest_name} → ${visit.unit_label} (${visit.gate})`,
      { level: approved ? "success" : "alert", ref: visit.id });
  }
  audit(user, user.societyId, approved ? "visit.approved" : "visit.denied", "visit", visit.id, {
    unit: visit.unit_label, guest: visit.guest_name, note,
  });

  const updated = serializeVisit(getVisit(visit.id, user.societyId), t);
  broadcast(user.societyId, "visit.decided", { visit: updated });
  return json({ visit: updated });
});

route("POST", "/api/visits/:id/exit", async (ctx) => {
  const guard = requireRole(ctx, "guard", "admin");
  const visit = getVisit(ctx.params.id!, guard.societyId);
  if (visit.status !== "approved") throw new HttpError(409, "Only a visitor inside can be checked out");

  const t = now();
  db.query("UPDATE visits SET status = 'exited', exited_at = ? WHERE id = ?").run(t, visit.id);
  for (const resident of unitResidents(visit.unit_id)) {
    notify(guard.societyId, resident.id, "Visitor checked out",
      `${visit.guest_name} left ${visit.unit_label}`,
      { level: "info", ref: visit.id });
  }
  audit(guard, guard.societyId, "visit.exited", "visit", visit.id, {
    unit: visit.unit_label, guest: visit.guest_name,
    insideMinutes: Math.floor(((t - (visit.entered_at ?? t)) / 60_000)),
  });

  const updated = serializeVisit(getVisit(visit.id, guard.societyId), t);
  broadcast(guard.societyId, "visit.exited", { visit: updated });
  return json({ visit: updated });
});

/** Admin override always carries a reason and is visible to the flat. */
route("POST", "/api/visits/:id/override", async (ctx) => {
  const admin = requireRole(ctx, "admin");
  const body = await ctx.body<{ status?: string; reason?: string }>();
  const status = str(body.status, "status", { max: 10 });
  if (!["approved", "denied", "expired"].includes(status)) {
    throw new HttpError(400, "status must be approved, denied or expired");
  }
  const reason = str(body.reason, "reason", { min: 5, max: 200 });
  const visit = getVisit(ctx.params.id!, admin.societyId);
  const t = now();

  db.query(
    `UPDATE visits SET status = ?, decided_by = ?, decided_at = ?, decided_note = ?,
       entered_at = COALESCE(entered_at, ?) WHERE id = ?`,
  ).run(status, admin.id, t, `override: ${reason}`, status === "approved" ? t : null, visit.id);

  for (const resident of unitResidents(visit.unit_id)) {
    notify(admin.societyId, resident.id, "Gate entry overridden by admin",
      `${visit.guest_name} at ${visit.unit_label}: ${reason}`,
      { level: "alert", ref: visit.id });
  }
  audit(admin, admin.societyId, "visit.override", "visit", visit.id, {
    unit: visit.unit_label, guest: visit.guest_name, status, reason,
  });

  const updated = serializeVisit(getVisit(visit.id, admin.societyId), t);
  broadcast(admin.societyId, "visit.decided", { visit: updated });
  return json({ visit: updated });
});

/* ------------------------------------------------------------------ passes ---- */

route("GET", "/api/passes", (ctx) => {
  const user = requireAuth(ctx);
  const where = ["p.society_id = ?"];
  const args: string[] = [user.societyId];
  if (user.role === "resident") {
    if (!user.unitId) return json({ passes: [] });
    where.push("p.unit_id = ?");
    args.push(user.unitId);
  }
  const rows = db
    .query(
      `SELECT p.*, un.label AS unit_label FROM passes p JOIN units un ON un.id = p.unit_id
       WHERE ${where.join(" AND ")} ORDER BY p.created_at DESC LIMIT 60`,
    )
    .all(...args) as PassRow[];
  return json({ passes: rows.map(serializePass) });
});

route("POST", "/api/passes", async (ctx) => {
  const user = requireRole(ctx, "resident", "admin");
  const body = await ctx.body<{
    unitId?: string; guestName?: string; guestPhone?: string; kind?: string;
    vehicle?: string; notes?: string; validFrom?: number; validTo?: number; maxEntries?: number;
  }>();

  const unitId = user.role === "admin"
    ? str(body.unitId, "unitId", { max: 64 })
    : requireUnit(user);
  const unit = db
    .query("SELECT id FROM units WHERE id = ? AND society_id = ?")
    .get(unitId, user.societyId) as { id: string } | null;
  if (!unit) throw new HttpError(400, "Unknown flat");

  const guestName = str(body.guestName, "guestName", { min: 2, max: 80 });
  const guestPhone = str(body.guestPhone, "guestPhone", { max: 24, optional: true });
  const kind = acceptPurpose(body.kind ?? "guest");
  const vehicle = str(body.vehicle, "vehicle", { max: 20, optional: true }).toUpperCase();
  const notes = str(body.notes, "notes", { max: 200, optional: true });
  const maxEntries = Math.round(num(body.maxEntries, "maxEntries", { min: 1, max: 20, fallback: 1 }));

  const t = now();
  const validFrom = body.validFrom ? Number(body.validFrom) : t;
  const validTo = body.validTo ? Number(body.validTo) : t + 12 * 3_600_000;
  if (!Number.isFinite(validFrom) || !Number.isFinite(validTo)) {
    throw new HttpError(400, "validFrom and validTo must be timestamps");
  }
  if (validTo <= validFrom) throw new HttpError(400, "The window must end after it starts");
  if (validTo - validFrom > 30 * 86_400_000) {
    throw new HttpError(400, "A pass can last at most 30 days");
  }

  const passId = id();
  db.query(
    `INSERT INTO passes (id, society_id, unit_id, created_by, guest_name, guest_phone, kind,
       vehicle, notes, valid_from, valid_to, max_entries, uses, status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'active', ?)`,
  ).run(passId, user.societyId, unitId, user.id, guestName, normalizePhone(guestPhone),
    kind, vehicle, notes, validFrom, validTo, maxEntries, t);

  audit(user, user.societyId, "pass.created", "pass", passId, {
    guest: guestName, phone: maskPhone(guestPhone), kind, maxEntries,
  });

  const pass = getPass(passId, user.societyId);
  broadcastUnit(user.societyId, unitId, "pass.created", { pass: serializePass(pass) });
  return json({ pass: serializePass(pass) }, { status: 201 });
});

route("POST", "/api/passes/:id/revoke", (ctx) => {
  const user = requireRole(ctx, "resident", "admin");
  const pass = getPass(ctx.params.id!, user.societyId);
  if (user.role !== "admin" && pass.unit_id !== user.unitId) {
    throw new HttpError(403, "That pass belongs to another flat");
  }
  db.query("UPDATE passes SET status = 'revoked' WHERE id = ?").run(pass.id);
  db.query("UPDATE gate_codes SET revoked = 1 WHERE pass_id = ? AND revoked = 0").run(pass.id);
  audit(user, user.societyId, "pass.revoked", "pass", pass.id, { guest: pass.guest_name });
  broadcast(user.societyId, "pass.revoked", { passId: pass.id });
  return json({ pass: serializePass(getPass(pass.id, user.societyId)) });
});

/** Issue a fresh single-use 6-digit code. The plaintext is shown exactly once. */
route("POST", "/api/passes/:id/code", (ctx) => {
  const user = requireRole(ctx, "resident", "admin");
  const pass = getPass(ctx.params.id!, user.societyId);
  if (user.role !== "admin" && pass.unit_id !== user.unitId) {
    throw new HttpError(403, "That pass belongs to another flat");
  }
  if (pass.status !== "active") throw new HttpError(409, "That pass is no longer active");
  if (pass.valid_to < now()) throw new HttpError(409, "That pass has expired");

  const code = generateCode();
  const expiresAt = Math.min(now() + CODE_TTL_MS, pass.valid_to);

  // Only one live code per pass: revoke anything outstanding first.
  db.query("UPDATE gate_codes SET revoked = 1 WHERE pass_id = ? AND revoked = 0").run(pass.id);
  db.query(
    `INSERT INTO gate_codes (id, society_id, unit_id, pass_id, label, code_hash, expires_at,
       max_uses, uses, revoked, created_by, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 1, 0, 0, ?, ?)`,
  ).run(id(), user.societyId, pass.unit_id, pass.id, pass.guest_name,
    hashCode(code), expiresAt, user.id, now());

  audit(user, user.societyId, "gatecode.issued", "pass", pass.id, {
    guest: pass.guest_name, expiresAt,
  });

  return json({
    code,
    expiresAt,
    qr: signQr(pass.id, expiresAt),
    pass: serializePass(pass),
    hint: "Share this once. It works a single time and then dies.",
  });
});

/* -------------------------------------------------------------- gate entry ---- */

function entryViaPass(
  guard: SessionUser,
  pass: PassRow,
  source: "code" | "qr",
  codeId?: string,
) {
  const t = now();
  const visitId = id();
  db.query(
    `INSERT INTO visits (id, society_id, unit_id, pass_id, guard_id, guest_name, guest_phone,
       purpose, vehicle, gate, status, flags, client_ref, entered_at, exited_at, decided_by,
       decided_at, decided_note, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'Main gate', 'approved', '[]', NULL, ?, NULL,
       'system', ?, ?, ?)`,
  ).run(
    visitId, guard.societyId, pass.unit_id, pass.id, guard.id, pass.guest_name,
    pass.guest_phone, pass.kind, pass.vehicle, t, t,
    codeId ? `code:${codeId}` : `qr:${pass.id}`, t,
  );

  db.query("UPDATE passes SET uses = uses + 1 WHERE id = ?").run(pass.id);
  if (codeId) {
    db.query("UPDATE gate_codes SET uses = uses + 1 WHERE id = ?").run(codeId);
  }

  for (const resident of unitResidents(pass.unit_id)) {
    notify(guard.societyId, resident.id, "Pass used at the gate",
      `${pass.guest_name} entered ${pass.unit_label ?? ""} with ${source === "qr" ? "your QR pass" : "your code"}`,
      { level: "success", ref: visitId });
  }
  audit(guard, guard.societyId, "gate.pass_verified", "pass", pass.id, {
    source, guard: guard.name, guest: pass.guest_name,
  });

  const visit = serializeVisit(getVisit(visitId, guard.societyId), t);
  broadcast(guard.societyId, "visit.created", { visit });
  return json({ visit });
}

route("POST", "/api/gate/verify-code", async (ctx) => {
  const guard = requireRole(ctx, "guard", "admin");
  const body = await ctx.body<{ code?: string }>();
  const raw = str(body.code, "code", { max: 12 }).replace(/\s/g, "");
  if (!/^\d{6}$/.test(raw)) throw new HttpError(400, "Enter the 6-digit code");
  if (!rateLimit(`code:${guard.id}`, 20, 60_000)) {
    throw new HttpError(429, "Too many code attempts. Wait a minute.");
  }

  const t = now();
  const row = db
    .query(
      `SELECT gc.id AS code_id, gc.pass_id, gc.revoked, gc.uses AS code_uses,
              gc.expires_at AS code_expires_at, gc.max_uses,
              p.*, un.label AS unit_label
       FROM gate_codes gc
       JOIN passes p ON p.id = gc.pass_id
       JOIN units un ON un.id = p.unit_id
       WHERE gc.society_id = ? AND gc.code_hash = ?`,
    )
    .get(guard.societyId, hashCode(raw)) as
    | (PassRow & {
        code_id: string;
        pass_id: string;
        revoked: number;
        code_uses: number;
        code_expires_at: number;
        max_uses: number;
      })
    | null;

  // One message either way, so a probe cannot tell "wrong" from "already used".
  if (!row) throw new HttpError(400, "Code is invalid or has expired");
  if (row.revoked || row.code_expires_at < t || row.code_uses >= row.max_uses) {
    throw new HttpError(400, "Code is invalid or has expired");
  }
  if (row.status !== "active" || row.valid_to < t || row.uses >= row.max_entries) {
    throw new HttpError(400, "Code is invalid or has expired");
  }
  const pass = getPass(row.id, guard.societyId);
  return entryViaPass(guard, pass, "code", row.code_id);
});

route("POST", "/api/gate/verify-qr", async (ctx) => {
  const guard = requireRole(ctx, "guard", "admin");
  const body = await ctx.body<{ token?: string }>();
  const token = str(body.token, "token", { max: 200 });
  const parsed = verifyQr(token);
  if (!parsed) throw new HttpError(400, "This QR pass is invalid or has expired");
  if (!rateLimit(`qr:${guard.id}`, 30, 60_000)) {
    throw new HttpError(429, "Too many scans. Wait a minute.");
  }

  const pass = getPass(parsed.passId, guard.societyId);
  if (pass.status !== "active") throw new HttpError(400, "This pass is no longer active");
  if (pass.valid_to < now()) throw new HttpError(400, "This pass has expired");
  if (pass.uses >= pass.max_entries) throw new HttpError(400, "This pass is used up");
  return entryViaPass(guard, pass, "qr");
});

/* ----------------------------------------------------------- notifications ---- */

route("GET", "/api/notifications", (ctx) => {
  const user = requireAuth(ctx);
  const rows = db
    .query(
      `SELECT id, title, body, level, ref, read_at, created_at FROM notifications
       WHERE user_id = ? ORDER BY created_at DESC LIMIT 25`,
    )
    .all(user.id);
  const unread = db
    .query("SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND read_at IS NULL")
    .get(user.id) as { n: number };
  return json({ notifications: rows, unread: unread.n });
});

route("POST", "/api/notifications/read", (ctx) => {
  const user = requireAuth(ctx);
  db.query("UPDATE notifications SET read_at = ? WHERE user_id = ? AND read_at IS NULL")
    .run(now(), user.id);
  return json({ ok: true });
});

/* ------------------------------------------------------------------ admin ---- */

route("GET", "/api/admin/overview", (ctx) => {
  const admin = requireRole(ctx, "admin");
  const societyId = admin.societyId;
  const today = startOfToday();
  const t = now();

  const count = (sql: string, ...args: Array<string | number>) =>
    (db.query(sql).get(...args) as { n: number }).n;

  const inside = count(
    "SELECT COUNT(*) AS n FROM visits WHERE society_id = ? AND status = 'approved'", societyId);
  const pending = count(
    "SELECT COUNT(*) AS n FROM visits WHERE society_id = ? AND status = 'pending'", societyId);
  const approvedToday = count(
    "SELECT COUNT(*) AS n FROM visits WHERE society_id = ? AND entered_at >= ?", societyId, today);
  const autoToday = count(
    `SELECT COUNT(*) AS n FROM visits WHERE society_id = ? AND created_at >= ?
     AND decided_note LIKE 'auto-%'`, societyId, today);
  const deniedToday = count(
    `SELECT COUNT(*) AS n FROM visits WHERE society_id = ? AND status = 'denied'
     AND decided_at >= ?`, societyId, today);
  const residents = count(
    "SELECT COUNT(*) AS n FROM users WHERE society_id = ? AND role = 'resident'", societyId);
  const guards = count(
    "SELECT COUNT(*) AS n FROM users WHERE society_id = ? AND role = 'guard'", societyId);

  const avg = db
    .query(
      `SELECT AVG(decided_at - created_at) AS ms FROM visits
       WHERE society_id = ? AND decided_at IS NOT NULL AND created_at >= ?
         AND status IN ('approved','denied')`,
    )
    .get(societyId, today) as { ms: number | null };

  const feed = db
    .query(`${VISIT_SELECT} WHERE v.society_id = ? ORDER BY v.created_at DESC LIMIT 40`)
    .all(societyId) as VisitRow[];

  const overdue = overstays(societyId);
  const anomalies = recentAnomalies(societyId, 5);
  const candidates = patternCandidates(societyId).filter((c) => !c.covered).slice(0, 3);

  return json({
    counts: {
      inside, pending, approvedToday, autoToday, deniedToday, residents, guards,
      overdue: overdue.length, online: online(societyId),
    },
    avgApprovalSeconds: avg.ms ? Math.round(avg.ms / 1000) : null,
    overdue,
    anomalies,
    candidates,
    feed: feed.map((row) => serializeVisit(row, t)),
  });
});

route("GET", "/api/admin/audit", (ctx) => {
  const admin = requireRole(ctx, "admin");
  const limit = Math.min(200, Math.max(1, Number(ctx.url.searchParams.get("limit") ?? 80)));
  const rows = db
    .query(
      `SELECT id, actor_name, action, entity, entity_id, meta, at FROM audit
       WHERE society_id = ? ORDER BY at DESC LIMIT ${limit}`,
    )
    .all(admin.societyId) as Array<{
      id: string; actor_name: string; action: string; entity: string;
      entity_id: string; meta: string; at: number;
    }>;
  return json({
    audit: rows.map((row) => {
      let meta: unknown = {};
      try { meta = JSON.parse(row.meta); } catch { meta = {}; }
      return { ...row, meta };
    }),
  });
});

function csvCell(value: unknown): string {
  const text = value === null || value === undefined ? "" : String(value);
  return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

route("GET", "/api/admin/export.csv", (ctx) => {
  const admin = requireRole(ctx, "admin");
  const days = Math.min(90, Math.max(1, Number(ctx.url.searchParams.get("days") ?? 7)));
  const since = now() - days * 86_400_000;

  const rows = db
    .query(
      `SELECT v.created_at, v.entered_at, v.exited_at, v.guest_name, v.guest_phone,
              v.purpose, v.vehicle, v.gate, v.status, v.decided_note, un.label AS unit_label,
              gu.name AS guard_name
       FROM visits v JOIN units un ON un.id = v.unit_id
       LEFT JOIN users gu ON gu.id = v.guard_id
       WHERE v.society_id = ? AND v.created_at >= ?
       ORDER BY v.created_at DESC`,
    )
    .all(admin.societyId, since) as Array<Record<string, unknown>>;

  const header = [
    "requested_at", "entered_at", "exited_at", "flat", "guest", "phone", "purpose",
    "vehicle", "gate", "status", "decided_note", "guard",
  ];
  const lines = [header.join(",")];
  for (const row of rows) {
    lines.push([
      row.created_at ? new Date(Number(row.created_at)).toISOString() : "",
      row.entered_at ? new Date(Number(row.entered_at)).toISOString() : "",
      row.exited_at ? new Date(Number(row.exited_at)).toISOString() : "",
      row.unit_label, row.guest_name, maskPhone(String(row.guest_phone ?? "")),
      row.purpose, row.vehicle, row.gate, row.status, row.decided_note, row.guard_name,
    ].map(csvCell).join(","));
  }

  audit(admin, admin.societyId, "report.exported", "visits", "", { days, rows: rows.length });
  return new Response(lines.join("\n"), {
    status: 200,
    headers: {
      "content-type": "text/csv; charset=utf-8",
      "content-disposition": `attachment; filename="manasgate-visits-${days}d.csv"`,
      "cache-control": "no-store",
    },
  });
});

route("GET", "/api/admin/users", (ctx) => {
  const admin = requireRole(ctx, "admin");
  const rows = db
    .query(
      `SELECT u.id, u.name, u.phone, u.role, u.created_at, un.label AS unit_label
       FROM users u LEFT JOIN units un ON un.id = u.unit_id
       WHERE u.society_id = ? ORDER BY u.role, u.name`,
    )
    .all(admin.societyId) as Array<{
      id: string; name: string; phone: string; role: string;
      created_at: number; unit_label: string | null;
    }>;
  return json({
    users: rows.map((row) => ({ ...row, phone: maskPhone(row.phone) })),
  });
});

route("POST", "/api/admin/users", async (ctx) => {
  const admin = requireRole(ctx, "admin");
  const body = await ctx.body<{
    name?: string; phone?: string; role?: string; unitId?: string; password?: string;
  }>();
  const name = str(body.name, "name", { min: 2, max: 60 });
  const rawPhone = str(body.phone, "phone", { max: 24 });
  const digits = rawPhone.replace(/\D/g, "");
  const phone = digits.length > 10 ? digits.slice(-10) : digits;
  if (phone.length !== 10) throw new HttpError(400, "Enter a 10-digit mobile number");
  const role = str(body.role, "role", { max: 10 });
  if (!["admin", "guard", "resident"].includes(role)) throw new HttpError(400, "Unknown role");
  const password = str(body.password, "password", { min: 8, max: 200 });

  const unitId = role === "resident" ? str(body.unitId, "unitId", { max: 64 }) : "";
  if (unitId) {
    const unit = db
      .query("SELECT id FROM units WHERE id = ? AND society_id = ?")
      .get(unitId, admin.societyId) as { id: string } | null;
    if (!unit) throw new HttpError(400, "Unknown flat");
  }

  const existing = db
    .query("SELECT id FROM users WHERE society_id = ? AND phone = ?")
    .get(admin.societyId, phone);
  if (existing) throw new HttpError(409, "That number already has an account");

  const userId = id();
  db.query(
    `INSERT INTO users (id, society_id, unit_id, name, phone, role, password_hash, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(userId, admin.societyId, unitId || null, name, phone, role,
    await Bun.password.hash(password, { algorithm: "argon2id", memoryCost: 8192, timeCost: 2 }),
    now());

  audit(admin, admin.societyId, "user.created", "user", userId, { role, phone: maskPhone(phone) });
  return json({ user: { id: userId, name, phone: maskPhone(phone), role, unitId: unitId || null } }, { status: 201 });
});

route("GET", "/api/admin/insights", (ctx) => {
  const admin = requireRole(ctx, "admin");
  const rules = db
    .query(
      `SELECT r.*, un.label AS unit_label FROM auto_rules r
       LEFT JOIN units un ON un.id = r.unit_id
       WHERE r.society_id = ? ORDER BY r.created_at DESC`,
    )
    .all(admin.societyId);
  return json({
    candidates: patternCandidates(admin.societyId),
    anomalies: recentAnomalies(admin.societyId, 10),
    overstays: overstays(admin.societyId),
    rules,
    settings: {
      autoApprove: setting(admin.societyId, "auto_approve_enabled", "true") === "true",
      anomalyDetection: setting(admin.societyId, "anomaly_detection", "true") === "true",
      retentionDays: Number(setting(admin.societyId, "data_retention_days", "30")),
    },
  });
});

route("POST", "/api/admin/rules", async (ctx) => {
  const admin = requireRole(ctx, "admin");
  const body = await ctx.body<{
    unitId?: string; matchType?: string; matchValue?: string; windowStart?: number;
    windowEnd?: number; maxPerDay?: number;
  }>();
  const matchType = str(body.matchType, "matchType", { max: 10 });
  if (!["phone", "name", "purpose"].includes(matchType)) {
    throw new HttpError(400, "matchType must be phone, name or purpose");
  }
  const matchValue = str(body.matchValue, "matchValue", { max: 80 });
  if (matchType === "purpose" && !PURPOSES.includes(matchValue as Purpose)) {
    throw new HttpError(400, "matchValue must be a visitor type");
  }
  const unitId = str(body.unitId, "unitId", { max: 64, optional: true });
  if (unitId) {
    const unit = db
      .query("SELECT id FROM units WHERE id = ? AND society_id = ?")
      .get(unitId, admin.societyId);
    if (!unit) throw new HttpError(400, "Unknown flat");
  }
  const windowStart = Math.round(num(body.windowStart, "windowStart", { min: 0, max: 1439, fallback: 0 }));
  const windowEnd = Math.round(num(body.windowEnd, "windowEnd", { min: 0, max: 1439, fallback: 1439 }));
  const maxPerDay = Math.round(num(body.maxPerDay, "maxPerDay", { min: 1, max: 20, fallback: 3 }));

  const ruleId = id();
  db.query(
    `INSERT INTO auto_rules (id, society_id, unit_id, match_type, match_value, window_start,
       window_end, max_per_day, enabled, created_by, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
  ).run(ruleId, admin.societyId, unitId || null, matchType,
    matchType === "phone" ? normalizePhone(matchValue) : matchValue, windowStart, windowEnd,
    maxPerDay, admin.id, now());

  audit(admin, admin.societyId, "rule.created", "auto_rule", ruleId, {
    matchType, windowStart, windowEnd, maxPerDay, unitId: unitId || null,
  });
  return json({ ok: true, id: ruleId }, { status: 201 });
});

route("POST", "/api/admin/rules/:id/toggle", (ctx) => {
  const admin = requireRole(ctx, "admin");
  const rule = db
    .query("SELECT id, enabled FROM auto_rules WHERE id = ? AND society_id = ?")
    .get(ctx.params.id!, admin.societyId) as { id: string; enabled: number } | null;
  if (!rule) throw new HttpError(404, "Rule not found");
  db.query("UPDATE auto_rules SET enabled = ? WHERE id = ?").run(rule.enabled ? 0 : 1, rule.id);
  audit(admin, admin.societyId, "rule.toggled", "auto_rule", rule.id, { enabled: !rule.enabled });
  return json({ ok: true, enabled: !rule.enabled });
});

route("POST", "/api/admin/settings", async (ctx) => {
  const admin = requireRole(ctx, "admin");
  const body = await ctx.body<{ key?: string; value?: string }>();
  const key = str(body.key, "key", { max: 40 });
  const value = str(body.value, "value", { max: 40 });

  const allowed = new Set([
    "auto_approve_enabled", "anomaly_detection", "approval_timeout_min", "data_retention_days",
  ]);
  if (!allowed.has(key)) throw new HttpError(400, "Unknown setting");

  if (key === "auto_approve_enabled" || key === "anomaly_detection") {
    if (value !== "true" && value !== "false") throw new HttpError(400, "Use true or false");
  } else if (key === "approval_timeout_min") {
    const n = Number(value);
    if (!Number.isFinite(n) || n < 1 || n > 60) throw new HttpError(400, "Use 1–60 minutes");
    db.query(
      `INSERT INTO settings (society_id, key, value) VALUES (?, ?, ?)
       ON CONFLICT(society_id, key) DO UPDATE SET value = excluded.value`,
    ).run(admin.societyId, key, String(Math.round(n)));
    audit(admin, admin.societyId, "setting.changed", "setting", key, { value });
    return json({ ok: true, key, value: String(Math.round(n)) });
  } else if (key === "data_retention_days") {
    const n = Number(value);
    if (![7, 30, 90, 180].includes(n)) throw new HttpError(400, "Use 7, 30, 90 or 180 days");
  }

  db.query(
    `INSERT INTO settings (society_id, key, value) VALUES (?, ?, ?)
     ON CONFLICT(society_id, key) DO UPDATE SET value = excluded.value`,
  ).run(admin.societyId, key, value);

  audit(admin, admin.societyId, "setting.changed", "setting", key, { value });
  return json({ ok: true, key, value });
});

route("GET", "/api/health", (ctx) => {
  const user = requireAuth(ctx);
  return json({ ok: true, online: online(user.societyId), now: now() });
});
