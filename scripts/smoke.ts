/**
 * API smoke test. Runs against a server you start yourself, on its own database,
 * so the seeded demo data is never disturbed:
 *
 *   MANASGATE_DB=data/smoke.db PORT=8788 bun run src/server.ts &
 *   BASE=http://127.0.0.1:8788 bun run smoke
 *
 * It checks the paths that are easy to break: sign-in for every role, a pending
 * visitor, a replayed offline entry, cross-flat blocking, a single-use code,
 * an override without a reason, a cross-origin write, CSV phone masking and
 * sign-out. It mutates data, so never point it at a database you care about.
 */

type Session = { cookie: string | null };

const BASE = (process.env.BASE ?? "http://127.0.0.1:8787").replace(/\/$/, "");
const SESSION_COOKIE = "mg_session";

let passed = 0;
let failed = 0;

function check(name: string, condition: boolean, detail?: unknown) {
  if (condition) {
    passed += 1;
    console.log(`  ok    ${name}`);
    return;
  }
  failed += 1;
  console.log(`  FAIL  ${name}`);
  if (detail !== undefined) {
    console.log(`        ${JSON.stringify(detail).slice(0, 300)}`);
  }
}

type Reply = { status: number; data: any; text: string; setCookie: string[] };

async function call(
  session: Session,
  method: string,
  path: string,
  body?: unknown,
  origin: string = BASE,
): Promise<Reply> {
  const headers: Record<string, string> = { origin };
  if (session.cookie) headers.cookie = session.cookie;
  if (body !== undefined) headers["content-type"] = "application/json";

  const res = await fetch(BASE + path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let data: any = null;
  try {
    data = JSON.parse(text);
  } catch {
    data = null;
  }

  const jar = res.headers.getSetCookie?.() ?? [];
  const raw = (jar.length > 0 ? jar : [res.headers.get("set-cookie") ?? ""])
    .find((entry) => entry.startsWith(`${SESSION_COOKIE}=`));
  if (raw) {
    const value = raw.split(";")[0] ?? `${SESSION_COOKIE}=`;
    session.cookie = value.endsWith("=") ? null : value;
  }

  return { status: res.status, data, text, setCookie: jar };
}

async function signIn(phone: string, password: string): Promise<Session> {
  const session: Session = { cookie: null };
  const reply = await call(session, "POST", "/api/auth/login", { phone, password });
  check(
    `sign in ${phone}`,
    reply.status === 200 && session.cookie !== null,
    reply.data ?? reply.status,
  );
  return session;
}

const health = await fetch(`${BASE}/healthz`);
check("healthz answers 200", health.status === 200, health.status);

const admin = await signIn("9000000001", "admin123");
const adminMe = await call(admin, "GET", "/api/auth/me");
check("the admin session reads back as admin", adminMe.data?.user?.role === "admin", adminMe.data);

const guard = await signIn("9000000002", "guard123");
const resident101 = await signIn("9000000003", "resident123");

const me101 = await call(resident101, "GET", "/api/auth/me");
check("a resident is scoped to flat A-101", me101.data?.user?.unitLabel === "A-101", me101.data);

const wrong = await call({ cookie: null }, "POST", "/api/auth/login", {
  phone: "9000000003",
  password: "definitely-not-it",
});
check("a wrong password is rejected with 401", wrong.status === 401, wrong.data);

const meta = await call(admin, "GET", "/api/meta");
const units: Array<{ id: string; label: string }> = meta.data?.units ?? [];
const a102 = units.find((unit) => unit.label === "A-102");
check("meta lists the flats", Boolean(a102), units.map((unit) => unit.label));

if (!a102) {
  console.log(`\n  ${passed} passed, ${failed} failed\n`);
  process.exit(1);
}

const guestPhone = String(Math.floor(1_000_000_000 + Math.random() * 8_999_999_999)).slice(0, 10);
const clientRef = `smoke-${Math.random().toString(36).slice(2, 10)}`;
const entry = {
  unitId: a102.id,
  guestName: "Smoke Guest",
  guestPhone,
  purpose: "guest",
  clientRef,
};

const created = await call(guard, "POST", "/api/visits", entry);
const visitId: string | undefined = created.data?.visit?.id;
check(
  "a visitor for A-102 waits for approval",
  created.status === 201 && created.data?.visit?.status === "pending",
  created.data,
);

const replayed = await call(guard, "POST", "/api/visits", entry);
check(
  "a replayed entry returns the same visit",
  replayed.status === 200 &&
    replayed.data?.replayed === true &&
    replayed.data?.visit?.id === visitId,
  replayed.data,
);

if (visitId) {
  const neighbour = await call(resident101, "POST", `/api/visits/${visitId}/decide`, {
    decision: "approve",
  });
  check("a neighbour cannot decide that visitor", neighbour.status === 403, neighbour.data);

  const resident102 = await signIn("9000000004", "resident123");
  const approved = await call(resident102, "POST", `/api/visits/${visitId}/decide`, {
    decision: "approve",
    note: "Come in",
  });
  check(
    "A-102 approves the visitor",
    approved.status === 200 && approved.data?.visit?.status === "approved",
    approved.data,
  );

  const again = await call(resident102, "POST", `/api/visits/${visitId}/decide`, {
    decision: "deny",
  });
  check("deciding twice is refused with 409", again.status === 409, again.data);

  const checkout = await call(guard, "POST", `/api/visits/${visitId}/exit`, {});
  check(
    "the guard checks the visitor out",
    checkout.status === 200 && checkout.data?.visit?.status === "exited",
    checkout.data,
  );

  const noReason = await call(admin, "POST", `/api/visits/${visitId}/override`, {
    status: "denied",
  });
  check("an override without a reason is refused", noReason.status === 400, noReason.data);
}

const crossOrigin = await call(
  guard,
  "POST",
  "/api/visits",
  { unitId: a102.id, guestName: "Heartbleed", guestPhone: "9999999999" },
  "http://evil.example",
);
check("a cross-origin write is blocked", crossOrigin.status === 403, crossOrigin.data);

const pass = await call(resident101, "POST", "/api/passes", {
  guestName: "Smoke Guest",
  kind: "guest",
});
check("a pass is created", pass.status === 201 && pass.data?.pass?.status === "active", pass.data);

const passId: string | undefined = pass.data?.pass?.id;
if (passId) {
  const issued = await call(resident101, "POST", `/api/passes/${passId}/code`, {});
  const code: string = issued.data?.code ?? "";
  check("a 6-digit code is issued", issued.status === 200 && /^\d{6}$/.test(code), issued.data);

  const first = await call(guard, "POST", "/api/gate/verify-code", { code });
  const second = await call(guard, "POST", "/api/gate/verify-code", { code });
  check(
    "the code is accepted once and then dead",
    first.status === 200 && second.status === 400,
    { first: first.status, second: second.data },
  );

  const wrongCode = await call(guard, "POST", "/api/gate/verify-code", { code: "000000" });
  check("a wrong code is refused", wrongCode.status === 400, wrongCode.data);
}

const csv = await call(admin, "GET", "/api/admin/export.csv?days=7");
check(
  "the CSV export masks the guest phone",
  csv.status === 200 && csv.text.length > 0 && !csv.text.includes(guestPhone),
  csv.text.slice(0, 120),
);

const logout = await call(resident101, "POST", "/api/auth/logout", {});
const afterLogout = await call(resident101, "GET", "/api/auth/me");
check(
  "sign-out ends the session",
  logout.status === 200 && afterLogout.status === 401,
  afterLogout.data,
);

console.log(`\n  ${passed} passed, ${failed} failed  (against ${BASE})\n`);
process.exit(failed === 0 ? 0 : 1);
