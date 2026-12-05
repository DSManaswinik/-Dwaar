import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";

const DATA_DIR = join(import.meta.dir, "..", "data");
mkdirSync(DATA_DIR, { recursive: true });

const DB_PATH = process.env.MANASGATE_DB ?? join(DATA_DIR, "manasgate.db");
if (DB_PATH !== ":memory:") mkdirSync(dirname(DB_PATH), { recursive: true });

export const db = new Database(DB_PATH, { create: true });
db.exec("PRAGMA journal_mode = WAL");
db.exec("PRAGMA foreign_keys = ON");
db.exec("PRAGMA busy_timeout = 5000");

export const id = () => randomUUID();
export const now = () => Date.now();

db.exec(`
CREATE TABLE IF NOT EXISTS societies (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  address TEXT NOT NULL DEFAULT '',
  timezone TEXT NOT NULL DEFAULT 'Asia/Kolkata',
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS units (
  id TEXT PRIMARY KEY,
  society_id TEXT NOT NULL REFERENCES societies(id) ON DELETE CASCADE,
  tower TEXT NOT NULL,
  number TEXT NOT NULL,
  label TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS units_society ON units(society_id);

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  society_id TEXT NOT NULL REFERENCES societies(id) ON DELETE CASCADE,
  unit_id TEXT REFERENCES units(id) ON DELETE SET NULL,
  name TEXT NOT NULL,
  phone TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('admin','guard','resident')),
  password_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE (society_id, phone)
);

CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS sessions_user ON sessions(user_id);

CREATE TABLE IF NOT EXISTS passes (
  id TEXT PRIMARY KEY,
  society_id TEXT NOT NULL,
  unit_id TEXT NOT NULL,
  created_by TEXT NOT NULL,
  guest_name TEXT NOT NULL,
  guest_phone TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL DEFAULT 'guest',
  vehicle TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  valid_from INTEGER NOT NULL,
  valid_to INTEGER NOT NULL,
  max_entries INTEGER NOT NULL DEFAULT 1,
  uses INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'active',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS passes_unit ON passes(unit_id);

CREATE TABLE IF NOT EXISTS visits (
  id TEXT PRIMARY KEY,
  society_id TEXT NOT NULL,
  unit_id TEXT NOT NULL,
  pass_id TEXT,
  guard_id TEXT,
  guest_name TEXT NOT NULL,
  guest_phone TEXT NOT NULL DEFAULT '',
  guest_photo TEXT,
  purpose TEXT NOT NULL DEFAULT 'guest',
  vehicle TEXT NOT NULL DEFAULT '',
  gate TEXT NOT NULL DEFAULT 'Main gate',
  status TEXT NOT NULL,
  flags TEXT NOT NULL DEFAULT '[]',
  client_ref TEXT,
  entered_at INTEGER,
  exited_at INTEGER,
  decided_by TEXT,
  decided_at INTEGER,
  decided_note TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS visits_society_status ON visits(society_id, status);
CREATE INDEX IF NOT EXISTS visits_unit ON visits(unit_id);
CREATE UNIQUE INDEX IF NOT EXISTS visits_client_ref ON visits(society_id, client_ref)
  WHERE client_ref IS NOT NULL;

CREATE TABLE IF NOT EXISTS gate_codes (
  id TEXT PRIMARY KEY,
  society_id TEXT NOT NULL,
  unit_id TEXT NOT NULL,
  pass_id TEXT NOT NULL,
  label TEXT NOT NULL DEFAULT '',
  code_hash TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  max_uses INTEGER NOT NULL DEFAULT 1,
  uses INTEGER NOT NULL DEFAULT 0,
  revoked INTEGER NOT NULL DEFAULT 0,
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS auto_rules (
  id TEXT PRIMARY KEY,
  society_id TEXT NOT NULL,
  unit_id TEXT,
  match_type TEXT NOT NULL CHECK (match_type IN ('phone','name','purpose')),
  match_value TEXT NOT NULL,
  window_start INTEGER NOT NULL DEFAULT 0,
  window_end INTEGER NOT NULL DEFAULT 1439,
  max_per_day INTEGER NOT NULL DEFAULT 3,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS notifications (
  id TEXT PRIMARY KEY,
  society_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  level TEXT NOT NULL DEFAULT 'info',
  ref TEXT,
  read_at INTEGER,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS audit (
  id TEXT PRIMARY KEY,
  society_id TEXT NOT NULL,
  actor_id TEXT,
  actor_name TEXT NOT NULL DEFAULT 'system',
  action TEXT NOT NULL,
  entity TEXT NOT NULL,
  entity_id TEXT NOT NULL DEFAULT '',
  meta TEXT NOT NULL DEFAULT '{}',
  at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS audit_society_at ON audit(society_id, at DESC);

CREATE TABLE IF NOT EXISTS settings (
  society_id TEXT NOT NULL,
  key TEXT NOT NULL,
  value TEXT NOT NULL,
  PRIMARY KEY (society_id, key)
);
`);

/* ---------------------------------------------------------------- seed ---- */

const DEMO = {
  admin: { phone: "9000000001", password: "admin123" },
  guard: { phone: "9000000002", password: "guard123" },
  resident: { phone: "9000000003", password: "resident123" },
  resident2: { phone: "9000000004", password: "resident123" },
};

async function hash(pw: string) {
  return Bun.password.hash(pw, { algorithm: "argon2id", memoryCost: 8192, timeCost: 2 });
}

function minutesOfDay(ts: number) {
  const d = new Date(ts);
  return d.getHours() * 60 + d.getMinutes();
}

function atDaysAgo(days: number, hour: number, minute: number) {
  const d = new Date();
  d.setDate(d.getDate() - days);
  d.setHours(hour, minute, 0, 0);
  return d.getTime();
}

export async function ensureSeed() {
  const existing = db.query("SELECT COUNT(*) AS n FROM societies").get() as { n: number };
  if (existing.n > 0) return;

  const societyId = id();
  const t = now();
  db.query(
    "INSERT INTO societies (id, name, address, timezone, created_at) VALUES (?, ?, ?, ?, ?)",
  ).run(societyId, "Palm Meadows", "Sarjapur Road, Bengaluru", "Asia/Kolkata", t);

  const units = [
    ["A", "101"], ["A", "102"], ["A", "103"], ["A", "104"], ["A", "105"], ["A", "106"],
    ["B", "201"], ["B", "202"], ["B", "203"], ["B", "204"],
  ] as const;
  const unitIds: Record<string, string> = {};
  const insertUnit = db.query(
    "INSERT INTO units (id, society_id, tower, number, label) VALUES (?, ?, ?, ?, ?)",
  );
  for (const [tower, number] of units) {
    const uid = id();
    unitIds[`${tower}-${number}`] = uid;
    insertUnit.run(uid, societyId, tower, number, `${tower}-${number}`);
  }

  const insertUser = db.query(
    `INSERT INTO users (id, society_id, unit_id, name, phone, role, password_hash, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );

  const people: Array<[string, string, string, string, string | null]> = [
    ["Asha Rao", DEMO.admin.phone, "admin", DEMO.admin.password, null],
    ["Vikram (Main gate)", DEMO.guard.phone, "guard", DEMO.guard.password, null],
    ["Rohit Menon", DEMO.resident.phone, "resident", DEMO.resident.password, unitIds["A-101"]],
    ["Neha Iyer", DEMO.resident2.phone, "resident", DEMO.resident2.password, unitIds["A-102"]],
    ["Sunita (Tower B)", "9000000005", "resident", "resident123", unitIds["B-201"]],
    ["Ramesh (North gate)", "9000000006", "guard", "guard123", null],
  ];

  const userIds: Record<string, string> = {};
  for (const [name, phone, role, password, unitId] of people) {
    const uid = id();
    userIds[phone] = uid;
    insertUser.run(uid, societyId, unitId, name, phone, role, await hash(password), t);
  }

  const settings = db.query(
    "INSERT INTO settings (society_id, key, value) VALUES (?, ?, ?)",
  );
  settings.run(societyId, "auto_approve_enabled", "true");
  settings.run(societyId, "anomaly_detection", "true");
  settings.run(societyId, "approval_timeout_min", "8");
  settings.run(societyId, "data_retention_days", "30");

  // Auto-approval rule: the A-101 milkman, mornings only, max twice a day.
  db.query(
    `INSERT INTO auto_rules (id, society_id, unit_id, match_type, match_value,
       window_start, window_end, max_per_day, enabled, created_by, created_at)
     VALUES (?, ?, ?, 'phone', '9810011122', 300, 600, 2, 1, ?, ?)`,
  ).run(id(), societyId, unitIds["A-101"], userIds[DEMO.admin.phone], t);

  // A week of realistic history for A-101 so the pattern engine has data.
  const insertVisit = db.query(
    `INSERT INTO visits (id, society_id, unit_id, guard_id, guest_name, guest_phone,
       purpose, vehicle, gate, status, flags, entered_at, exited_at, decided_by,
       decided_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', ?, ?, ?, ?, ?)`,
  );
  const a101 = unitIds["A-101"];
  const guardId = userIds[DEMO.guard.phone];
  const residents = [userIds[DEMO.resident.phone]];

  const history: Array<[string, string, string, number, number, number, number]> = [
    // guestName, phone, purpose, daysAgo, hour, minute, stayMinutes
    ["Milk delivery", "9810011122", "delivery", 6, 6, 40, 6],
    ["Milk delivery", "9810011122", "delivery", 5, 6, 52, 5],
    ["Milk delivery", "9810011122", "delivery", 4, 7, 5, 4],
    ["Amazon courier", "9845098450", "delivery", 4, 14, 20, 9],
    ["Milk delivery", "9810011122", "delivery", 2, 6, 47, 6],
    ["Swiggy", "9700097000", "delivery", 2, 20, 35, 7],
    ["Ramesh (plumber)", "9900099000", "service", 2, 11, 10, 95],
    ["Milk delivery", "9810011122", "delivery", 1, 6, 44, 5],
    ["Priya (friend)", "9342093420", "guest", 1, 19, 5, 120],
    ["Milk delivery", "9810011122", "delivery", 0, 6, 38, 4],
  ];

  for (const [name, phone, purpose, daysAgo, hour, minute, stay] of history) {
    const start = atDaysAgo(daysAgo, hour, minute);
    const vid = id();
    insertVisit.run(
      vid, societyId, a101, guardId, name, phone, purpose, "", "Main gate",
      "exited", start, start + stay * 60_000, residents[0], start, start,
    );
  }

  // One approved, never checked out visitor: shows up as an overstay.
  const stuck = atDaysAgo(0, 9, 15);
  insertVisit.run(
    id(), societyId, a101, guardId, "Ramesh (plumber)", "9900099000", "service", "",
    "Main gate", "approved", stuck, null, residents[0], stuck, stuck,
  );

  db.query(
    `INSERT INTO audit (id, society_id, actor_id, actor_name, action, entity, entity_id, meta, at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(id(), societyId, null, "system", "society.seeded", "society", societyId,
    JSON.stringify({ units: units.length, users: people.length }), t);

  console.log(`[db] seeded society ${societyId} (Palm Meadows)`);
}

export function setting(societyId: string, key: string, fallback: string): string {
  const row = db
    .query("SELECT value FROM settings WHERE society_id = ? AND key = ?")
    .get(societyId, key) as { value: string } | null;
  return row?.value ?? fallback;
}

export { minutesOfDay, atDaysAgo };
