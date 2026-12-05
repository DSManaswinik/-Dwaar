import { gzipSync } from "node:zlib";
import { readFile, stat } from "node:fs/promises";
import { extname, join, resolve, sep } from "node:path";
import type { SessionUser } from "./auth";

export class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export type Ctx = {
  req: Request;
  url: URL;
  params: Record<string, string>;
  cookies: Record<string, string>;
  auth: SessionUser | null;
  body: <T = unknown>() => Promise<T>;
};

type Handler = (ctx: Ctx) => Response | Promise<Response>;
type Route = { method: string; parts: string[]; handler: Handler };

const routes: Route[] = [];

export function route(method: string, path: string, handler: Handler) {
  routes.push({ method, parts: path.split("/").filter(Boolean), handler });
}

export function matchRoute(method: string, pathname: string) {
  const parts = pathname.split("/").filter(Boolean);
  const allowed: string[] = [];
  for (const r of routes) {
    if (r.parts.length !== parts.length) continue;
    if (r.method !== method) {
      if (r.method !== "GET") continue;
      allowed.push(r.method);
      continue;
    }
    const params: Record<string, string> = {};
    let ok = true;
    for (let i = 0; i < r.parts.length; i++) {
      const seg = r.parts[i]!;
      if (seg.startsWith(":")) params[seg.slice(1)] = decodeURIComponent(parts[i]!);
      else if (seg !== parts[i]) { ok = false; break; }
    }
    if (ok) return { handler: r.handler, params };
  }
  return null;
}

/* ------------------------------------------------------------- cookies ---- */

export function parseCookies(header: string | null): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const chunk of header.split(";")) {
    const idx = chunk.indexOf("=");
    if (idx < 0) continue;
    const k = chunk.slice(0, idx).trim();
    if (!k) continue;
    let v = chunk.slice(idx + 1).trim();
    if (v.startsWith('"') && v.endsWith('"')) v = v.slice(1, -1);
    try { out[k] = decodeURIComponent(v); } catch { out[k] = v; }
  }
  return out;
}

export function cookie(name: string, value: string, opts: {
  maxAge?: number; httpOnly?: boolean; secure?: boolean; sameSite?: string; path?: string;
} = {}) {
  const bits = [`${name}=${encodeURIComponent(value)}`];
  bits.push(`Path=${opts.path ?? "/"}`);
  if (opts.maxAge !== undefined) bits.push(`Max-Age=${opts.maxAge}`);
  if (opts.httpOnly !== false) bits.push("HttpOnly");
  bits.push(`SameSite=${opts.sameSite ?? "Lax"}`);
  if (opts.secure) bits.push("Secure");
  return bits.join("; ");
}

/* ------------------------------------------------------------ responses ---- */

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8",
  ".woff2": "font/woff2",
};

export function json(data: unknown, init: ResponseInit = {}) {
  const headers = new Headers(init.headers);
  headers.set("content-type", "application/json; charset=utf-8");
  headers.set("x-content-type-options", "nosniff");
  return new Response(JSON.stringify(data), { ...init, headers });
}

export function fail(status: number, message: string) {
  return json({ error: message }, { status });
}

export async function gzipBody(req: Request, res: Response): Promise<Response> {
  if (res.headers.has("content-encoding") || !res.body) return res;
  const accepts = (req.headers.get("accept-encoding") ?? "").includes("gzip");
  if (!accepts) return res;
  const type = res.headers.get("content-type") ?? "";
  if (!/text\/|application\/json|javascript|manifest|svg/.test(type)) return res;
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.byteLength < 1024) {
    const headers = new Headers(res.headers);
    headers.set("content-length", String(buf.byteLength));
    return new Response(buf, { status: res.status, headers });
  }
  const zipped = gzipSync(buf, { level: 6 });
  const headers = new Headers(res.headers);
  headers.set("content-encoding", "gzip");
  headers.set("vary", "Accept-Encoding");
  headers.delete("etag");
  headers.set("content-length", String(zipped.byteLength));
  return new Response(zipped, { status: res.status, headers });
}

const PUBLIC_DIR = resolve(join(import.meta.dir, "..", "public"));

export async function serveStatic(req: Request, url: URL): Promise<Response | null> {
  if (req.method !== "GET" && req.method !== "HEAD") return null;
  let rel = url.pathname;
  if (rel === "/" || rel === "") rel = "/index.html";
  let filePath: string;
  try {
    filePath = resolve(join(PUBLIC_DIR, decodeURIComponent(rel)));
  } catch {
    return null;
  }
  if (filePath !== PUBLIC_DIR && !filePath.startsWith(PUBLIC_DIR + sep)) return null;

  let info;
  try {
    info = await stat(filePath);
  } catch {
    return null;
  }
  if (!info.isFile()) return null;

  const etag = `W/"${info.size.toString(16)}-${Math.floor(info.mtimeMs).toString(16)}"`;
  const headers = new Headers({
    "content-type": MIME[extname(filePath).toLowerCase()] ?? "application/octet-stream",
    "cache-control": "no-cache",
    etag,
    "x-content-type-options": "nosniff",
  });
  if (req.headers.get("if-none-match") === etag) {
    return new Response(null, { status: 304, headers });
  }
  if (req.method === "HEAD") return new Response(null, { status: 200, headers });

  const body = await readFile(filePath);
  headers.set("content-length", String(body.byteLength));
  return new Response(body, { status: 200, headers });
}

/* ------------------------------------------------------------- helpers ---- */

export function str(value: unknown, field: string, opts: { max?: number; min?: number; optional?: boolean } = {}) {
  if (value === undefined || value === null || value === "") {
    if (opts.optional) return "";
    throw new HttpError(400, `${field} is required`);
  }
  if (typeof value !== "string") throw new HttpError(400, `${field} must be a string`);
  const trimmed = value.trim();
  if (opts.min && trimmed.length < opts.min) {
    throw new HttpError(400, `${field} must be at least ${opts.min} characters`);
  }
  if (opts.max && trimmed.length > opts.max) {
    throw new HttpError(400, `${field} must be at most ${opts.max} characters`);
  }
  return trimmed;
}

export function num(value: unknown, field: string, opts: { min?: number; max?: number; fallback?: number } = {}) {
  if (value === undefined || value === null || value === "") {
    if (opts.fallback !== undefined) return opts.fallback;
    throw new HttpError(400, `${field} is required`);
  }
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n)) throw new HttpError(400, `${field} must be a number`);
  if (opts.min !== undefined && n < opts.min) throw new HttpError(400, `${field} must be >= ${opts.min}`);
  if (opts.max !== undefined && n > opts.max) throw new HttpError(400, `${field} must be <= ${opts.max}`);
  return n;
}

