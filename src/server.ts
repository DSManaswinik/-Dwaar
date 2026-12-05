import "./api";
import { db, ensureSeed } from "./db";
import {
  HttpError, fail, gzipBody, json, matchRoute, parseCookies, serveStatic, type Ctx,
} from "./http";
import { SESSION_COOKIE, readSession } from "./auth";
import * as realtime from "./realtime";

await ensureSeed();

const PORT = Number(process.env.PORT ?? 8787);
const HOST = process.env.HOST ?? "127.0.0.1";

const MUTATING = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/**
 * Cookie auth plus a same-origin check on writes. The session cookie is
 * SameSite=Lax, and any state-changing call must come from this origin.
 */
function assertSameOrigin(req: Request, url: URL) {
  const origin = req.headers.get("origin");
  if (origin) {
    let originUrl: URL;
    try { originUrl = new URL(origin); } catch { throw new HttpError(403, "Bad origin"); }
    if (originUrl.host !== url.host) throw new HttpError(403, "Cross-origin request blocked");
  }
  const site = req.headers.get("sec-fetch-site");
  if (site && site !== "same-origin" && site !== "same-site" && site !== "none") {
    throw new HttpError(403, "Cross-site request blocked");
  }
}

function makeBodyReader(req: Request) {
  return async <T = unknown>(): Promise<T> => {
    const type = req.headers.get("content-type") ?? "";
    if (!type.includes("application/json")) {
      throw new HttpError(415, "Send a JSON body");
    }
    const text = await req.text();
    if (text.length > 400_000) throw new HttpError(413, "Request body too large");
    if (!text.trim()) return {} as T;
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new HttpError(400, "Body is not valid JSON");
    }
  };
}

const server = Bun.serve({
  port: PORT,
  hostname: HOST,
  maxRequestBodySize: 1_000_000,
  websocket: {
    open: realtime.open,
    message: realtime.message,
    close: realtime.close,
    idleTimeout: 120,
    maxPayloadLength: 4 * 1024,
  },
  async fetch(req, srv) {
    const url = new URL(req.url);
    const cookies = parseCookies(req.headers.get("cookie"));
    const auth = readSession(cookies[SESSION_COOKIE] ?? "");

    try {
      if (url.pathname === "/ws") {
        if (!auth) return fail(401, "Sign in to open a live connection");
        const ok = srv.upgrade(req, {
          data: {
            userId: auth.id,
            societyId: auth.societyId,
            role: auth.role,
            unitId: auth.unitId,
          },
        });
        if (!ok) return fail(400, "WebSocket upgrade failed");
        return undefined as unknown as Response;
      }

      if (url.pathname === "/healthz") {
        return json({ ok: true, uptime: Math.round(process.uptime()) });
      }

      if (url.pathname.startsWith("/api/")) {
        if (MUTATING.has(req.method)) assertSameOrigin(req, url);
        const found = matchRoute(req.method, url.pathname);
        if (!found) return fail(404, "Not found");

        const ctx: Ctx = {
          req, url, params: found.params, cookies, auth,
          body: makeBodyReader(req),
        };

        const res = await found.handler(ctx);
        return await gzipBody(req, res);
      }

      const file = await serveStatic(req, url);
      if (file) return file;

      if (req.method === "GET" && !url.pathname.includes(".")) {
        const index = await serveStatic(req, new URL("/index.html", url));
        if (index) return index;
      }

      return fail(404, "Not found");
    } catch (err) {
      if (err instanceof HttpError) return fail(err.status, err.message);
      console.error("[server] unhandled:", err);
      return fail(500, "Something went wrong on our side");
    }
  },
});

console.log(`\n  ManasGate  →  http://${HOST}:${server.port}`);
console.log(`  guard / resident / admin demo logins are in the README\n`);

function shutdown(signal: string) {
  console.log(`\n[server] ${signal} received, closing`);
  try { server.stop(true); } catch { /* already closed */ }
  try { db.close(); } catch { /* already closed */ }
  process.exit(0);
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
