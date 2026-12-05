# Dwaar

A society gate console in the spirit of MyGate — built around the three people who
actually touch a gate: **the guard**, **the resident**, and **the committee admin**.

The guard logs a visitor in under ten seconds. The resident approves with one tap.
The admin sees what's stuck, what's unusual, and who let it through.

There is no framework, no ORM, no auth SaaS, and no build step. The HTTP router,
sessions, websocket fan-out and gzip are written directly on `Bun.serve`, and the
data lives in SQLite through the built-in `bun:sqlite` driver.

## Why this exists

MyGate is a private-community app with resident approvals, guard entry logging,
visitor pre-approvals, a community feed, billing, amenities, staff management and
more. Before writing a line of code, the whole product surface was taken apart —
what exists, what's weak, and what's actually worth building for a 200-flat society.
That teardown is in [`docs/mygate-reverse-engineering.md`](docs/mygate-reverse-engineering.md).

It's worth reading because it explains every decision below: the visitor state
machine, why the guard console is the only screen that has to work offline, and why
half the features in MyGate were deliberately left out.

---

## What this does differently

These are the four things the reverse engineering said were missing or weak, plus
the fixes for the complaints residents actually file.

| # | MyGate today | Here |
| --- | --- | --- |
| 1 | The gate console needs a live connection; a dead network means a paper register | **Offline-first guard console.** A failed entry is queued in `localStorage` with a `clientRef`, and replayed on reconnect. The server dedupes on `clientRef`, so a flaky network never double-logs a visitor. |
| 2 | Pre-approval passes are long-lived and screenshot-able | **Single-use codes.** A 6-digit code is hashed at rest, works once, expires in 15 minutes (capped to the pass), and issuing a new one kills the old one. The QR is an HMAC-signed token (`mg1.<pass>.<exp>.<sig>`), so it can't be forged or replayed. |
| 3 | "Always approve my milkman" is a manual toggle, with no limits | **Learned auto-approval.** Rules are learned per flat + phone + time window, with a per-day cap. The gate matches the rule at entry time; the meter clears at local midnight. |
| 4 | The admin learns about a problem when a resident complains | **Anomaly flags on every entry**: odd-hour visitor (against the median for that flat), visitor to multiple flats, first-time visitor, late-night entry. The admin sees them in one list instead of scrolling the log. |
| 5 | Staff can override the gate with no trace | **Overrides need a written reason** (min 5 chars), are stored on the visit, audited, and pushed to the flat as a notification. |
| 6 | Phone numbers are visible all over the log and exports | **Phones are masked** in the audit trail and in the CSV export; residents only see their own flat's history; retention is a setting (30 days by default), not a promise. |
| 7 | Community feed, ads, upsells, "offers" | **Nothing but the gate.** No promotions, no feed, no cross-sell. |

The underlying claim: MyGate optimises for *the app*, this optimises for *the
twenty seconds at the barrier*.

---

## Tools and tech

| Choice | Why |
| --- | --- |
| **Bun 1.4.2** as the runtime | One binary gives HTTP server, SQLite, Argon2id password hashing, websockets and the bundler. No `node_modules`, no build step, no TS config gymnastics. |
| **`Bun.serve`** instead of Express/Fastify/Hono | ~120 lines and you own the whole request lifecycle: routing, cookies, static files, gzip, errors, websockets. Nothing is hidden behind middleware you didn't write. |
| **`bun:sqlite`** with WAL | A single file, prepared statements, real transactions — no ORM, no migrations table, no docker. WAL means reads don't block behind a gate write. |
| **Hand-written router** (`src/http.ts`) | `:param` matching, path params, JSON/CSV responses, `HttpError`, validators (`str`, `num`), gzip and ETag static serving. About 200 lines, all testable. |
| **`Bun.password` (Argon2id)** | Real password hashing without a dependency. Sessions are random 32-byte tokens in an HttpOnly, SameSite=Lax cookie. |
| **`node:zlib` gzip** | Responses over 1 KB are compressed when the client asks; the static handler sends a weak ETag and answers `304` on `If-None-Match`. |
| **`node:crypto` HMAC** | QR tokens are signed with a key persisted at `data/secret.key`; numeric codes are hashed, never stored in plaintext. |
| **Vanilla SPA** (`public/app.js`) | No React, no bundler, no hydration. One module, template strings, one render function per role, and the same code path on a cheap Android phone. |
| **Service worker + manifest** | Installable PWA that caches the shell (never the API), so the guard console opens offline. |
| **Git + Codebuff (Buffy)** | The whole app was written and verified through the agent: build, smoke test, browser preview, then commit. |

Total: **~3,900 lines**, zero runtime dependencies.

---

## How it was coded

Module by module, bottom-up, verifying as each layer landed. Each file owns one
problem so you can explain any one of them alone.

| Step | File | Lines | Job |
| --- | --- | --- | --- |
| 1 | `src/db.ts` | 308 | Schema (societies, units, users, sessions, passes, visits, gate_codes, auto_rules, notifications, audit, settings) and the async seed. |
| 2 | `src/http.ts` | 200 | Router, cookie parsing, JSON/CSV helpers, validators, gzip, static files + ETag. |
| 3 | `src/auth.ts` | 145 | Argon2id login, sessions, role/unit guards, phone masking, audit, notifications. |
| 4 | `src/codes.ts` | 69 | Persisted HMAC key, 6-digit codes, hashing, signed QR tokens. |
| 5 | `src/insights.ts` | 313 | Auto-rule matching, anomaly flags, learned candidates, overstays. |
| 6 | `src/realtime.ts` | 66 | Society-scoped websocket rooms and broadcast helpers. |
| 7 | `src/api.ts` | 1017 | Every route, in one place, grouped by domain. |
| 8 | `src/server.ts` | 127 | Boot, `/ws` upgrade, `/healthz`, same-origin enforcement, gzip, shutdown. |
| 9 | `public/index.html`, `styles.css` | 1.1 KB / 13.5 KB | The shell and the design system (dark, one accent, mobile-first). |
| 10 | `public/app.js` | 1173 | The SPA: login, guard, resident, admin, toasts, live timers, WS reconnect, offline queue. |
| 11 | `public/sw.js`, `manifest.webmanifest` | 55 / 733 B | PWA shell cache and install metadata. |
| 12 | `README.md`, `docs/` | — | Quick start, API reference, and the teardown that justified the build. |

The order matters: schema first, routes last. Every layer below the routes was
verifiable in isolation (password hashing, a code round-trip, a rule match, a
websocket broadcast) before any screen existed to call it.

---

## How the prompts shaped the build

This was not one prompt. The request sequence did the design work:

1. **"How do I set this up, and what tools should I use?"** → stack decision:
   Bun-only, no framework, no ORM, no external services. That constraint is why
   every layer had to be written by hand, and why it's explainable line by line.
2. **"First, reverse engineer MyGate."** → the teardown doc. Before that, the plan
   was "a gate app"; after it, the plan was "the guard console, offline-first".
3. **"What features exist today?"** → the inventory, which is what made the gaps
   obvious.
4. **"What more can I add, what's novel?"** → the novelty backlog: learned
   rules, anomaly flags, signed single-use codes, offline idempotency.
5. **"What's missing, where can I add on?"** → the resident/admin split and the
   privacy defaults.
6. **"What problems does it have, and how do we fix them?"** → the criticism →
   fix table above. The pasted review complaints (clutter, phone dependence,
   ads, dead when the committee is inactive) each mapped to one decision: no feed,
   offline-first, **no promotions**, and auto-approval that works without a
   committee member awake at 7 am.
7. **"Push it to git, and write a README."** → this file, plus a committed smoke
   test so the next person can check the app instead of trusting it.

The useful pattern: every prompt asked *why* before *what*. The build followed.

---

## Errors we hit, and how we fixed them

Real ones, kept here because they're the useful part of the story.

| Symptom | Cause | Fix |
| --- | --- | --- |
| `fatal: not a git repository` | The project was never initialised; every file was created but nothing tracked. | `git init`, `.gitignore` first (database, `data/secret.key`, `node_modules`), then one commit. |
| The insights code landed in `src/realtime.ts` | Wrong file was open while writing the module. It was overwritten, then the realtime hub was gone. | `src/realtime.ts` was rewritten as the websocket hub only, and the whole insights module was written to `src/insights.ts`. Verified with `bun build src/server.ts --target bun`. |
| The preview URL went nowhere | The dev harness injects its own random `PORT`, so the server bound somewhere the preview wasn't pointed. | Always start with `PORT=8787 bun run start` and register `http://127.0.0.1:8787`. The server also prints the URL it actually bound. |
| A red `401` in the browser console on every load | `/api/auth/me` returns `401` when nobody is signed in. | **Not a bug.** It's the sign-out path: the SPA treats `401` as "no session" and renders the login screen. The fix was to stop misreading it as a crash, not to weaken the endpoint. |
| Gzip and `ETag` disagreed | A compressed body no longer matches the ETag computed from the original bytes, so a `304` could serve a stale-tagged response. | `gzipBody` deletes the `etag` header when it compresses; `304` handling stays on the identity response. |
| `bun run reset` failed on Windows while the server was up | SQLite holds the database file open; Windows won't delete an open file. | Stop the server, `bun run reset`, start again. The reset only deletes the database, never the signing secret. |
| The smoke test passed once, then failed on rerun | It asserted the exact seeded counts, but its own requests added visits and passes. | Run it against a separate database (`MANASGATE_DB=data/smoke.db`, second port) so the demo data is never disturbed, and assert on ids and statuses instead of totals. |
| Service worker served an old shell after an update | The cache was populated with the first version of `app.js` and never invalidated. | The SW cache name is versioned (`mg-shell-v1`) and `activate` deletes every other cache; `skipWaiting` + `clients.claim` make the new shell take over on reload. |

Two of these are lessons rather than bugs: **a random port is a deployment
decision**, and **a test that mutates what it asserts will lie on the second run.**

---

## Data and caching

What is stored, what is cached, and where it stops.

**On disk** — one SQLite file, `data/manasgate.db`, in WAL mode (override with
`MANASGATE_DB`). The HMAC key for QR tokens lives next to it in
`data/secret.key` and is generated once. Both are git-ignored: the database
contains people's phone numbers and the key signs gate passes.

**What is never stored in the clear**
- Passwords: Argon2id hashes only.
- Gate codes: a hash of the 6 digits. The plaintext is shown to the resident once
  and is not recoverable from the database.
- Phones: masked (`98•••••122`) in the audit trail and in the CSV export.

**Retention** — `data_retention_days` is a setting (30 by default) that the admin
can lower. It is a real setting used by the admin views, not a claim.

**HTTP caching**
- Static files: `cache-control: no-cache` plus a weak ETag (`size-mtime`), so the
  browser revalidates and gets a cheap `304`. Assets are gzipped over 1 KB.
- JSON API: never cached. Personal gate data is not safe to sit in a shared cache.
- CSV export: `cache-control: no-store`.

**Service worker** — caches the shell only: `/`, `styles.css`, `app.js`,
`manifest.webmanifest`. `/api/*` and `/ws` are explicitly bypassed. Navigations are
network-first with a cached `/` fallback, so a guard with no signal still gets the
console instead of the browser's error page.

**Client-side data** — a failed guard entry is kept in `localStorage` (a small
queue, not the whole log) and replayed on `online`. The entry carries a
`clientRef`; the server looks it up before inserting, so a replay after a flaky
connection returns the original visit instead of creating a twin.

The rule behind all of it: **cache what is public and immutable, never cache what
identifies a person, and make every retry idempotent.**

---

## Quick start

Nothing to install. Bun 1.2+ is the only requirement.

```bash
bun run start              # http://127.0.0.1:8787
bun run dev                # same, with --watch
bun run smoke              # 23 API checks against a running server
bun run reset              # delete the local database; stop the server first
```

The database is created and seeded on first boot at `data/manasgate.db`
(override with `MANASGATE_DB`). One society, **Palm Meadows**, with towers A and B.

### Demo logins

| Role | Mobile | Password | Flat |
| --- | --- | --- | --- |
| Admin | `9000000001` | `admin123` | — |
| Guard | `9000000002` | `guard123` | Main gate |
| Resident | `9000000003` | `resident123` | A-101 |
| Resident | `9000000004` | `resident123` | A-102 |
| Guard | `9000000006` | `guard123` | North gate |
| Resident | `9000000005` | `resident123` | B-201 |

The sign-in screen has one-tap demo buttons for each role, so you never type these.

Safe defaults worth knowing: login is limited to 8 attempts per 5 minutes per
phone; sign-in lasts 12 hours; a single-use code lasts 15 minutes; a pass is valid
for at most 30 days; stay limits are delivery 45 min, cab 60 min, service 4 h,
staff and guests 8 h.

---

## Deploy on Render

This is one Bun process with one SQLite file, so it deploys as a **Docker web
service with a persistent disk**. Both files are already in the repo: `Dockerfile`
and `render.yaml`.

1. Push the repo to GitHub (done: `DSManaswinik/-Dwaar`).
2. In Render: **New → Blueprint**, pick the repo, and Render reads `render.yaml`.
3. That creates one service, generates `MANASGATE_SECRET` once, and mounts a 1 GB
   disk at `/app/data`. The first boot seeds Palm Meadows, so the demo logins above
   work on the deployed URL.

The health check is `/healthz` (the blueprint sets it).

Why Docker rather than a Node runtime: the app needs `Bun.serve`, `bun:sqlite` and
`Bun.password`, and Render has no Bun runtime. The image is `oven/bun:1.4.2` with no
install and no build step.

Things that bite on Render:

- **Bind to `0.0.0.0`.** The server defaults to `127.0.0.1`, which Render's proxy
  cannot reach. `render.yaml` sets `HOST=0.0.0.0`; `PORT` is Render's to choose,
  and the server reads it.
- **One instance only.** SQLite is one file on one disk, so do not scale the
  service past a single instance.
- **The disk is what makes the data survive a deploy.** On the free plan there is
  no disk, so every deploy starts from an empty, freshly seeded database.
- **Set `MANASGATE_SECRET`.** Without it the signing key is generated on first
  boot and written to the disk. That is fine until the disk is replaced, at which
  point every QR pass issued before stops verifying. The blueprint generates one
  and keeps it.
- **Sign-in cookies are `Secure` behind Render's TLS** because the server reads
  `x-forwarded-proto`; a plain `http://` browser request is not given the cookie.
  Render serves HTTPS on `*.onrender.com`.
- **Free instances spin down** when idle; the first request afterwards takes a few
  seconds while Bun starts and SQLite reopens.

## Try the interesting paths

1. **Guard**, log a visitor for `A-101` with phone `9810011122`. A learned rule
   approves it instantly (the seed learns that number for mornings).
2. **Guard**, log a visitor for `A-102`. It goes to `pending`. Sign in as A-102,
   and the request is waiting with one-tap **Approve** / **Deny**.
3. **Resident A-101**, create a pass and tap **Get code**. Enter the 6 digits in
   the guard console (Gate tab): accepted once, then dead.
4. **Admin**, open **Insights**: learned candidates from the seeded history,
   anomaly flags, and the toggles for auto-approval and anomaly detection.
5. **Offline**, in the guard console (DevTools → Network → Offline), log a visitor.
   It queues on the device; go back online and it replays with its `clientRef`, so
   there is no duplicate.
6. **Open two windows** (guard + resident sign-in): approve in one, watch the
   guard console update from the websocket without a refresh.

---

## Verification

- `node --check public/app.js` — the SPA parses.
- `bun build src/server.ts --target bun` — all 8 server modules bundle.
- `bun run smoke` — 23 checks: sign-in for all three roles, a pending visitor,
  a replayed `clientRef`, a cross-flat `403`, a single-use code redeemed twice,
  an override without a reason, a blocked cross-origin write, phone masking in the
  CSV, and sign-out.
- gzip confirmed on the wire (`Content-Encoding: gzip`, `Vary: Accept-Encoding`;
  10,547 bytes uncompressed on `/app.js`).
- The Preview tab loads the sign-in screen; the only console line when signed out
  is the expected `401` from `/api/auth/me`.

Not covered: no automated browser test. The guard form, approve buttons, and
offline toggle are wired but were not clicked through by a human or a driver.

---

## API

All routes are JSON. Every mutation requires a same-origin request and a session
cookie (`SameSite=Lax`, HttpOnly, 12 h).

| Method | Path | Who | Purpose |
| --- | --- | --- | --- |
| `POST` | `/api/auth/login` | — | Phone + password → session cookie |
| `POST` | `/api/auth/logout` | any | Clear session |
| `GET` | `/api/auth/me` | any | Current user (`401` when signed out) |
| `GET` | `/api/meta` | any | Society, flats, visitor types, settings |
| `POST` | `/api/visits` | guard/admin | Log an entry (idempotent via `clientRef`) |
| `GET` | `/api/visits` | any | Gate log, scoped by role |
| `POST` | `/api/visits/:id/decide` | resident/admin | Approve or deny |
| `POST` | `/api/visits/:id/exit` | guard/admin | Check out |
| `POST` | `/api/visits/:id/override` | admin | Override, with a mandatory reason |
| `GET` | `/api/passes` | resident/admin | List passes |
| `POST` | `/api/passes` | resident/admin | Create a pre-approval |
| `POST` | `/api/passes/:id/revoke` | owner/admin | Revoke a pass |
| `POST` | `/api/passes/:id/code` | owner/admin | Issue a single-use code + signed QR |
| `POST` | `/api/gate/verify-code` | guard/admin | Redeem a numeric code |
| `POST` | `/api/gate/verify-qr` | guard/admin | Redeem a signed QR token |
| `GET` | `/api/notifications` | any | Latest 25 notifications |
| `POST` | `/api/notifications/read` | any | Mark all read |
| `GET` | `/api/admin/overview` | admin | KPIs, feed, overstays, anomalies, candidates |
| `GET` | `/api/admin/insights` | admin | Rules, candidates, anomalies, settings |
| `POST` | `/api/admin/rules` | admin | Add an auto-approval rule |
| `POST` | `/api/admin/rules/:id/toggle` | admin | Enable/disable a rule |
| `GET` | `/api/admin/users` | admin | List people |
| `POST` | `/api/admin/users` | admin | Create a person |
| `GET` | `/api/admin/audit` | admin | Audit trail |
| `GET` | `/api/admin/export.csv?days=7` | admin | Visitor log export (masked phones) |
| `POST` | `/api/admin/settings` | admin | Automation, anomaly and retention settings |
| `GET` | `/healthz` | — | Liveness |

Realtime: `/ws`, one room per society, events `visit.created`, `visit.decided`,
`visit.exited`, `pass.created`, `pass.revoked`, `guard.feed`.

---

## Layout

```
src/
  server.ts    Bun.serve, /ws upgrade, same-origin gate, gzip, shutdown
  http.ts      router, cookies, JSON/CSV, validators, static files + ETag
  db.ts        schema, seed data, settings helpers
  auth.ts      Argon2id login, sessions, role guards, audit, notifications
  codes.ts     HMAC-signed QR tokens, single-use numeric codes
  insights.ts  auto-approval matching, anomaly flags, learning, overstays
  realtime.ts  society-scoped websocket rooms
  api.ts       every route
scripts/
  smoke.ts     the 15-check API harness
public/
  index.html, styles.css, app.js, manifest.webmanifest, sw.js
docs/
  mygate-reverse-engineering.md
```

---

## Limits and deliberate omissions

- Time and stay limits are computed from `entered_at` on read, so there is no cron.
- The service worker caches the shell only; API calls are never cached.
- Approval timeouts are stored as a setting, but the "expired" transition is not
  automated yet.
- No billing, payments, amenity booking, guard patrols, native apps or telephony.
  The reasoning for each is in the "not built" section of the analysis doc.
