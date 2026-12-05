import { db, minutesOfDay } from "./db";

export type Flag = { code: string; severity: "low" | "medium" | "high"; detail: string };

export type VisitLite = {
  unit_id: string;
  guest_phone: string;
  guest_name: string;
  purpose: string;
  entered_at: number | null;
};

export type AutoRule = {
  id: string;
  society_id: string;
  unit_id: string | null;
  match_type: "phone" | "name" | "purpose";
  match_value: string;
  window_start: number;
  window_end: number;
  max_per_day: number;
  enabled: number;
};

/** Stay limit per visitor type, in minutes. Past this the guard sees an overstay. */
export const STAY_LIMIT_MIN: Record<string, number> = {
  delivery: 45,
  cab: 60,
  service: 240,
  staff: 480,
  guest: 480,
};

export function normalizePhone(phone: string): string {
  const digits = (phone ?? "").replace(/\D/g, "");
  return digits.length > 10 ? digits.slice(-10) : digits;
}

export function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid]! : Math.round((sorted[mid - 1]! + sorted[mid]!) / 2);
}

function minuteDistance(a: number, b: number): number {
  const d = Math.abs(a - b);
  return Math.min(d, 1440 - d);
}

export function startOfToday(ts = Date.now()): number {
  const d = new Date(ts);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

function inWindow(minute: number, start: number, end: number): boolean {
  if (start === end) return true;
  if (start < end) return minute >= start && minute <= end;
  return minute >= start || minute <= end; // window crosses midnight
}

/* ------------------------------------------------------------ anomalies ---- */

export function detectFlags(input: {
  societyId: string;
  unitId: string;
  guestName: string;
  guestPhone: string;
  purpose: string;
  at: number;
}): Flag[] {
  const flags: Flag[] = [];
  const since = input.at - 90 * 86_400_000;

  const history = db
    .query(
      `SELECT unit_id, guest_phone, guest_name, purpose, entered_at
       FROM visits
       WHERE unit_id = ? AND entered_at IS NOT NULL AND entered_at >= ?
         AND status IN ('approved','exited')`,
    )
    .all(input.unitId, since) as VisitLite[];

  const minute = minutesOfDay(input.at);

  if (history.length >= 5) {
    const usual = median(history.map((v) => minutesOfDay(v.entered_at!)));
    if (usual !== null && minuteDistance(minute, usual) > 120) {
      const hh = String(Math.floor(usual / 60)).padStart(2, "0");
      const mm = String(usual % 60).padStart(2, "0");
      flags.push({
        code: "odd-hour",
        severity: "medium",
        detail: `This flat usually gets visitors around ${hh}:${mm}`,
      });
    }
  }

  const phone = normalizePhone(input.guestPhone);
  if (phone.length >= 6) {
    const spread = db
      .query(
        `SELECT COUNT(DISTINCT unit_id) AS units, COUNT(*) AS hits
         FROM visits
         WHERE society_id = ? AND guest_phone = ? AND entered_at >= ?
           AND status IN ('approved','exited')`,
      )
      .get(input.societyId, phone, input.at - 7 * 86_400_000) as { units: number; hits: number };
    if (spread.units >= 3 && spread.hits >= 4) {
      flags.push({
        code: "multi-unit",
        severity: "high",
        detail: `Same number reached ${spread.units} flats this week`,
      });
    }
    const seen = history.some((v) => normalizePhone(v.guest_phone) === phone);
    if (!seen && history.length > 0) {
      flags.push({ code: "first-time", severity: "low", detail: "First visit by this number" });
    }
  }

  if (minute < 5 * 60 || minute > 23 * 60 + 30) {
    flags.push({ code: "late-night", severity: "medium", detail: "Entry outside 05:00–23:30" });
  }

  return flags;
}

/* ------------------------------------------------------- auto approvals ---- */

export function matchAutoRule(input: {
  societyId: string;
  unitId: string;
  guestName: string;
  guestPhone: string;
  purpose: string;
  at: number;
}): AutoRule | null {
  const rules = db
    .query("SELECT * FROM auto_rules WHERE society_id = ? AND enabled = 1")
    .all(input.societyId) as AutoRule[];
  const minute = minutesOfDay(input.at);
  const phone = normalizePhone(input.guestPhone);
  const name = input.guestName.toLowerCase();

  for (const rule of rules) {
    if (rule.unit_id && rule.unit_id !== input.unitId) continue;
    if (!inWindow(minute, rule.window_start, rule.window_end)) continue;

    const matches =
      rule.match_type === "phone"
        ? phone.length >= 6 && phone === normalizePhone(rule.match_value)
        : rule.match_type === "name"
          ? name.includes(rule.match_value.toLowerCase())
          : input.purpose === rule.match_value;
    if (!matches) continue;

    const used = db
      .query(
        `SELECT COUNT(*) AS n FROM visits
         WHERE unit_id = ? AND decided_note = ? AND created_at >= ?`,
      )
      .get(input.unitId, `auto-rule:${rule.id}`, startOfToday(input.at)) as { n: number };
    if (used.n >= rule.max_per_day) continue;
    return rule;
  }
  return null;
}

/* --------------------------------------------------------------- insights ---- */

export type Candidate = {
  unitId: string;
  unitLabel: string;
  guestName: string;
  guestPhone: string;
  guestPhoneMasked: string;
  visits: number;
  usualHour: number;
  usualPurpose: string;
  covered: boolean;
};

export function patternCandidates(societyId: string): Candidate[] {
  const since = Date.now() - 120 * 86_400_000;
  const groups = db
    .query(
      `SELECT v.unit_id, v.guest_phone, COUNT(*) AS n, MIN(un.label) AS unit_label,
              MIN(v.guest_name) AS guest_name
       FROM visits v JOIN units un ON un.id = v.unit_id
       WHERE v.society_id = ? AND v.entered_at IS NOT NULL AND v.guest_phone <> ''
         AND v.status IN ('approved','exited') AND v.entered_at >= ?
       GROUP BY v.unit_id, v.guest_phone
       HAVING n >= 3
       ORDER BY n DESC LIMIT 8`,
    )
    .all(societyId, since) as Array<{
      unit_id: string; guest_phone: string; n: number; unit_label: string; guest_name: string;
    }>;

  const out: Candidate[] = [];
  for (const group of groups) {
    const rows = db
      .query(
        `SELECT entered_at, purpose FROM visits
         WHERE unit_id = ? AND guest_phone = ? AND entered_at IS NOT NULL
           AND entered_at >= ? AND status IN ('approved','exited')`,
      )
      .all(group.unit_id, group.guest_phone, since) as Array<{ entered_at: number; purpose: string }>;
    const usualHour = median(rows.map((r) => minutesOfDay(r.entered_at)));
    if (usualHour === null) continue;

    const counts = new Map<string, number>();
    for (const row of rows) counts.set(row.purpose, (counts.get(row.purpose) ?? 0) + 1);
    const usualPurpose = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? "guest";

    const covered = db
      .query(
        `SELECT COUNT(*) AS n FROM auto_rules
         WHERE society_id = ? AND enabled = 1 AND match_type = 'phone'
           AND match_value = ? AND (unit_id IS NULL OR unit_id = ?)`,
      )
      .get(societyId, normalizePhone(group.guest_phone), group.unit_id) as { n: number };

    out.push({
      unitId: group.unit_id,
      unitLabel: group.unit_label,
      guestName: group.guest_name,
      guestPhone: normalizePhone(group.guest_phone),
      guestPhoneMasked: `••••••${normalizePhone(group.guest_phone).slice(-4)}`,
      visits: group.n,
      usualHour,
      usualPurpose,
      covered: covered.n > 0,
    });
  }
  return out;
}

export type Overstay = {
  id: string;
  unitLabel: string;
  guestName: string;
  purpose: string;
  insideMinutes: number;
  limitMinutes: number;
};

export function overstays(societyId: string): Overstay[] {
  const rows = db
    .query(
      `SELECT v.id, v.guest_name, v.purpose, v.entered_at, un.label AS unit_label
       FROM visits v JOIN units un ON un.id = v.unit_id
       WHERE v.society_id = ? AND v.status = 'approved' AND v.entered_at IS NOT NULL`,
    )
    .all(societyId) as Array<{
      id: string; guest_name: string; purpose: string; entered_at: number; unit_label: string;
    }>;

  const nowTs = Date.now();
  const out: Overstay[] = [];
  for (const row of rows) {
    const limit = STAY_LIMIT_MIN[row.purpose] ?? 480;
    const inside = Math.floor((nowTs - row.entered_at) / 60_000);
    if (inside > limit) {
      out.push({
        id: row.id,
        unitLabel: row.unit_label,
        guestName: row.guest_name,
        purpose: row.purpose,
        insideMinutes: inside,
        limitMinutes: limit,
      });
    }
  }
  return out.sort((a, b) => b.insideMinutes - a.insideMinutes);
}

export function recentAnomalies(societyId: string, limit = 6) {
  const rows = db
    .query(
      `SELECT v.id, v.guest_name, v.purpose, v.flags, v.created_at, v.status, un.label AS unit_label
       FROM visits v JOIN units un ON un.id = v.unit_id
       WHERE v.society_id = ? AND v.flags <> '[]'
       ORDER BY v.created_at DESC LIMIT 40`,
    )
    .all(societyId) as Array<{
      id: string; guest_name: string; purpose: string; flags: string;
      created_at: number; status: string; unit_label: string;
    }>;

  const out: Array<{
    id: string; unitLabel: string; guestName: string; purpose: string;
    status: string; at: number; flags: Flag[];
  }> = [];
  for (const row of rows) {
    let flags: Flag[] = [];
    try { flags = JSON.parse(row.flags) as Flag[]; } catch { flags = []; }
    if (flags.length === 0) continue;
    out.push({
      id: row.id,
      unitLabel: row.unit_label,
      guestName: row.guest_name,
      purpose: row.purpose,
      status: row.status,
      at: row.created_at,
      flags,
    });
    if (out.length >= limit) break;
  }
  return out;
}
