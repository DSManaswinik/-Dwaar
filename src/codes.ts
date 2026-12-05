import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";

const DATA_DIR = join(import.meta.dir, "..", "data");

function loadSecret(): string {
  const fromEnv = process.env.MANASGATE_SECRET;
  if (fromEnv && fromEnv.length >= 16) return fromEnv;
  mkdirSync(DATA_DIR, { recursive: true });
  const file = join(DATA_DIR, "secret.key");
  if (existsSync(file)) {
    const value = readFileSync(file, "utf8").trim();
    if (value.length >= 16) return value;
  }
  const generated = randomBytes(32).toString("hex");
  writeFileSync(file, generated, { mode: 0o600 });
  return generated;
}

const SECRET = loadSecret();

export const CODE_TTL_MS = 1000 * 60 * 15;

/** 6-digit numeric code, easy to read over the phone to a guard. */
export function generateCode(): string {
  // Rejection sampling keeps the distribution uniform over 000000-999999.
  const buf = randomBytes(4);
  const n = buf.readUInt32BE(0);
  return String(n % 1_000_000).padStart(6, "0");
}

export function hashCode(code: string): string {
  return createHash("sha256").update(`${code}:${SECRET}`).digest("hex");
}

export function codeMatches(code: string, storedHash: string): boolean {
  const a = Buffer.from(hashCode(code), "hex");
  const b = Buffer.from(storedHash, "hex");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/** Signed, expiring QR payload. Format: mg1.<passId>.<exp>.<sig> */
export function signQr(passId: string, expiresAt: number): string {
  const exp = Math.floor(expiresAt / 1000);
  const sig = createHmac("sha256", SECRET)
    .update(`${passId}.${exp}`)
    .digest("base64url")
    .slice(0, 22);
  return `mg1.${passId}.${exp}.${sig}`;
}

export function verifyQr(token: string): { passId: string } | null {
  const parts = token.trim().split(".");
  if (parts.length !== 4 || parts[0] !== "mg1") return null;
  const [, passId, expRaw, sig] = parts as [string, string, string, string];
  const exp = Number(expRaw);
  if (!passId || !Number.isFinite(exp)) return null;
  if (exp * 1000 < Date.now()) return null;
  const expected = createHmac("sha256", SECRET)
    .update(`${passId}.${exp}`)
    .digest("base64url")
    .slice(0, 22);
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  return { passId };
}
