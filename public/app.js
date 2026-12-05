const app = document.querySelector("#app");
const toasts = document.querySelector("#toasts");

const PURPOSES = { guest: "Guest", delivery: "Delivery", service: "Service", cab: "Cab", staff: "Staff" };
const FLAG_LABELS = { "odd-hour": "Odd hour", "multi-unit": "Multiple flats", "first-time": "First visit", "late-night": "Late night" };
const QUEUE_KEY = "mg_queue_v1";
const DEMO = {
  guard: ["9000000002", "guard123"],
  resident: ["9000000003", "resident123"],
  admin: ["9000000001", "admin123"],
};
const TABS = {
  guard: [["entry", "Gate"], ["inside", "Inside now"], ["log", "Log"]],
  resident: [["home", "Home"], ["history", "History"]],
  admin: [["overview", "Overview"], ["insights", "Insights"], ["people", "People"], ["audit", "Audit"]],
};

const state = {
  user: null,
  meta: null,
  tab: null,
  visits: [],
  passes: [],
  notifications: [],
  overview: null,
  insights: null,
  users: [],
  audit: [],
  queue: [],
  panel: null,
  search: "",
  busy: false,
  wsOnline: false,
  ws: null,
};

/* ------------------------------------------------------------------ utils ---- */

const pad = (n) => String(n).padStart(2, "0");
const uuid = () => (crypto.randomUUID ? crypto.randomUUID() : `q-${Date.now()}-${Math.random().toString(16).slice(2)}`);

function esc(value) {
  return String(value ?? "").replace(/[&<>"']/g, (c) => (
    { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]
  ));
}

function timeLabel(ts) {
  if (!ts) return "";
  const d = new Date(ts);
  return `${d.getDate()} ${d.toLocaleString(undefined, { month: "short" })} · ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function clockLabel(ts) {
  const d = new Date(ts);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function clockFromMinutes(mins) {
  const m = ((Math.round(mins) % 1440) + 1440) % 1440;
  return `${pad(Math.floor(m / 60))}:${pad(m % 60)}`;
}

function fmtMinutes(mins) {
  if (mins < 60) return `${mins}m`;
  return `${Math.floor(mins / 60)}h ${mins % 60}m`;
}

function localInput(ts) {
  const d = new Date(ts - new Date(ts).getTimezoneOffset() * 60000);
  return d.toISOString().slice(0, 16);
}

function timeToMinutes(value) {
  const [h, m] = String(value || "0:0").split(":").map(Number);
  if (!Number.isFinite(h)) return 0;
  return Math.max(0, Math.min(1439, (h || 0) * 60 + (m || 0)));
}

function roleLabel(role) {
  return role === "admin" ? "Admin" : role === "guard" ? "Guard" : "Resident";
}

function statusLabel(status) {
  return { pending: "Waiting", approved: "Inside", denied: "Denied", exited: "Left", expired: "Expired" }[status] || status;
}

function isNetworkError(err) {
  return Boolean(err) && (err.name === "TypeError" || /fetch|network|failed to load/i.test(err.message || ""));
}

function toast(message, kind = "info") {
  const el = document.createElement("div");
  el.className = `toast ${kind}`;
  el.textContent = message;
  toasts.appendChild(el);
  setTimeout(() => el.remove(), 4200);
}

async function api(path, opts = {}) {
  const init = { method: opts.method || "GET", credentials: "same-origin", headers: {} };
  if (opts.body !== undefined) {
    init.headers["content-type"] = "application/json";
    init.body = JSON.stringify(opts.body);
  }
  const res = await fetch(path, init);
  if (res.status === 401 && path !== "/api/auth/login") {
    state.user = null;
    render();
    throw new Error("Session ended — sign in again");
  }
  if (!res.ok) {
    let message = `Request failed (${res.status})`;
    try {
      const data = await res.json();
      if (data && data.error) message = data.error;
    } catch { /* keep the generic message */ }
    throw new Error(message);
  }
  return res.json();
}

async function run(action) {
  if (state.busy) return;
  state.busy = true;
  try {
    await action();
  } catch (err) {
    toast(err.message || "Something went wrong", "bad");
  } finally {
    state.busy = false;
  }
}

/* ------------------------------------------------------------- offline queue -- */

function loadQueue() {
  try {
    const raw = JSON.parse(localStorage.getItem(QUEUE_KEY) || "[]");
    return Array.isArray(raw) ? raw : [];
  } catch {
    return [];
  }
}

function saveQueue(items) {
  localStorage.setItem(QUEUE_KEY, JSON.stringify(items));
  state.queue = items;
}

async function syncQueue() {
  const pending = loadQueue();
  if (!pending.length || !state.user) return;
  const kept = [];
  let sent = 0;
  for (let i = 0; i < pending.length; i++) {
    try {
      await api("/api/visits", { method: "POST", body: pending[i] });
      sent += 1;
    } catch (err) {
      if (isNetworkError(err)) {
        kept.push(...pending.slice(i));
        break;
      }
      // The server rejected this one for good (bad flat, duplicate key, ...).
    }
  }
  saveQueue(kept);
  if (sent) {
    toast(`${sent} saved entr${sent === 1 ? "y" : "ies"} synced`, "ok");
    await refreshScope();
    render();
  }
}

/* --------------------------------------------------------------------- data -- */

async function boot() {
  try {
    const me = await api("/api/auth/me");
    state.user = me.user;
    await loadAll();
    connectWs();
  } catch {
    state.user = null;
  }
  render();
}

async function loadAll() {
  const [meta, notifications] = await Promise.all([api("/api/meta"), api("/api/notifications")]);
  state.meta = meta;
  state.notifications = notifications.notifications;
  await refreshScope();
  if (!state.tab) state.tab = TABS[state.user.role][0][0];
}

async function refreshScope() {
  if (!state.user) return;
  if (state.user.role === "admin") {
    state.overview = await api("/api/admin/overview");
    if (state.tab === "insights") state.insights = await api("/api/admin/insights");
    if (state.tab === "people") state.users = (await api("/api/admin/users")).users;
    if (state.tab === "audit") state.audit = (await api("/api/admin/audit")).audit;
  } else {
    state.visits = (await api("/api/visits?limit=80")).visits;
    state.passes = (await api("/api/passes")).passes;
    state.notifications = (await api("/api/notifications")).notifications;
  }
}

/* ------------------------------------------------------------------ realtime -- */

let refreshTimer = null;

function scheduleRefresh() {
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(async () => {
    if (!state.user) return;
    try {
      await refreshScope();
      render();
    } catch { /* a transient blip; the next event retries */ }
  }, 350);
}

function connectWs() {
  if (!state.user) return;
  if (state.ws) {
    try { state.ws.onclose = null; state.ws.close(); } catch { /* already closed */ }
  }
  const proto = location.protocol === "https:" ? "wss" : "ws";
  let ws;
  try {
    ws = new WebSocket(`${proto}://${location.host}/ws`);
  } catch {
    return;
  }
  state.ws = ws;
  ws.onopen = () => {
    state.wsOnline = true;
    render();
  };
  ws.onclose = () => {
    state.wsOnline = false;
    render();
    if (state.user) setTimeout(connectWs, 4000);
  };
  ws.onmessage = (event) => {
    let frame;
    try { frame = JSON.parse(event.data); } catch { return; }
    if (!frame || frame.event === "hello" || frame.event === "pong") return;
    const visit = frame.payload && frame.payload.visit;
    if (frame.event === "visit.created" && state.user.role === "resident" && visit && visit.unitId === state.user.unitId) {
      toast("Someone is at the gate — approve or deny", "warn");
    }
    if (frame.event === "visit.decided" && state.user.role !== "resident" && visit) {
      toast(`${visit.guestName} · ${statusLabel(visit.status)}`, visit.status === "approved" ? "ok" : "warn");
    }
    scheduleRefresh();
  };
}

/* ------------------------------------------------------------------- render -- */

function render() {
  if (!state.user) {
    app.innerHTML = loginScreen();
    tick();
    return;
  }
  app.innerHTML = shell();
  const panel = panelHtml();
  if (panel) app.insertAdjacentHTML("beforeend", panel);
  tick();
}

function loginScreen() {
  return `
  <main class="auth">
    <div class="auth-card">
      <div class="brand"><span class="logo">MG</span> ManasGate</div>
      <h1>Your society gate, <em>without the clipboard</em></h1>
      <p class="lede">Guards log visitors, residents approve in one tap, admins watch it all live.</p>
      <form data-form="login">
        <label>Mobile number<input name="phone" inputmode="numeric" autocomplete="username" placeholder="9000000003" maxlength="14" required></label>
        <label>Password<input name="password" type="password" autocomplete="current-password" placeholder="••••••••" required></label>
        <p class="err" data-role="login-error"></p>
        <button class="btn primary wide" type="submit">Sign in</button>
      </form>
      <div class="demo">
        <span>Demo:</span>
        <button class="chip" data-act="demo" data-role="guard">Guard</button>
        <button class="chip" data-act="demo" data-role="resident">Resident</button>
        <button class="chip" data-act="demo" data-role="admin">Admin</button>
      </div>
      <p class="fine">Entries queue on the guard device when the gate has no signal. Pass codes are single-use.</p>
    </div>
  </main>`;
}

function shell() {
  const role = state.user.role;
  const tab = state.tab || TABS[role][0][0];
  const body = role === "guard" ? guardBody(tab) : role === "resident" ? residentBody(tab) : adminBody(tab);
  return `<div class="shell">${header()}${tabsBar(role, tab)}<main class="body">${body}</main></div>`;
}

function header() {
  const user = state.user;
  const unread = state.notifications.filter((n) => !n.read_at).length;
  return `
  <header class="top">
    <span class="logo">MG</span>
    <div>
      <div style="font-weight:700;letter-spacing:-0.01em">${esc(state.meta?.society?.name ?? "ManasGate")}</div>
      <div class="mini">${roleLabel(user.role)} console</div>
    </div>
    <div class="who">
      <b>${esc(user.name)}</b>
      ${user.unitLabel ? `${esc(user.unitLabel)} · ` : ""}<i class="dot ${state.wsOnline ? "on" : ""}"></i> ${state.wsOnline ? "live" : "reconnecting"}
    </div>
    <button class="bell" data-act="panel-notifications" aria-label="Notifications">🔔${unread ? `<span class="count">${unread}</span>` : ""}</button>
    <button class="btn small ghost" data-act="logout">Sign out</button>
  </header>`;
}

function tabsBar(role, tab) {
  return `<nav class="tabs" aria-label="Sections">${TABS[role].map(([key, label]) => (
    `<button class="tab" data-act="tab" data-tab="${key}" aria-current="${key === tab ? "page" : "false"}">${label}</button>`
  )).join("")}</nav>`;
}

/* -------------------------------------------------------------------- guard -- */

function guardBody(tab) {
  if (tab === "inside") return insidePanel();
  if (tab === "log") return logPanel();
  return entryPanel();
}

function entryPanel() {
  const units = state.meta?.units ?? [];
  const queued = state.queue.length;
  return `
  ${queued ? `<div class="banner"><span>${queued} entr${queued === 1 ? "y" : "ies"} stored on this device — no signal needed.</span><button class="btn small" data-act="sync">Sync now</button></div>` : ""}
  <div class="split two">
    <section class="card">
      <h2>Log a visitor</h2>
      <form data-form="entry" class="grid-form">
        <label class="span-2">Flat<select name="unitId" required>${units.map((u) => `<option value="${esc(u.id)}">${esc(u.label)}</option>`).join("")}</select></label>
        <label>Name<input name="guestName" placeholder="Ramesh (plumber)" maxlength="80" required></label>
        <label>Phone<input name="guestPhone" inputmode="numeric" placeholder="98xxxxxxxx" maxlength="20"></label>
        <label>Type<select name="purpose">${Object.entries(PURPOSES).map(([value, label]) => `<option value="${value}">${label}</option>`).join("")}</select></label>
        <label>Vehicle<input name="vehicle" placeholder="KA01AB1234" maxlength="16"></label>
        <label class="span-2">Gate<input name="gate" value="Main gate" maxlength="30"></label>
        <button class="btn primary wide span-2" type="submit">Ask the flat for approval</button>
      </form>
    </section>
    <div style="display:grid;gap:16px;align-content:start">
      <section class="card">
        <h2>Pre-approved pass</h2>
        <p class="mini" style="margin-top:-4px">The flat sent a code. Type it and the visitor walks in.</p>
        <form data-form="code" class="code-box">
          <input name="code" inputmode="numeric" autocomplete="one-time-code" maxlength="6" placeholder="000000" aria-label="6-digit pass code" required>
          <button class="btn primary" type="submit">Verify</button>
        </form>
      </section>
      <section class="card">
        <h2>Waiting for a resident</h2>
        <div class="rows">${state.visits.filter((v) => v.status === "pending").map((v) => visitRow(v)).join("") || `<p class="empty">Nobody is waiting.</p>`}</div>
      </section>
    </div>
  </div>`;
}

function insidePanel() {
  const inside = state.visits
    .filter((v) => v.status === "approved")
    .sort((a, b) => b.insideMinutes - a.insideMinutes);
  return `
  <section class="card">
    <div class="card-head"><h2>Inside now · ${inside.length}</h2><button class="btn small ghost" data-act="refresh">Refresh</button></div>
    <div class="rows">${inside.map((v) => visitRow(v)).join("") || `<p class="empty">Nobody is inside. Log an entry from the Gate tab.</p>`}</div>
  </section>`;
}

function logPanel() {
  return `
  <section class="card">
    <div class="card-head"><h2>Gate log</h2><span class="mini">${state.visits.length} records</span></div>
    <input class="search" data-input="search" placeholder="Search name, phone, flat or vehicle" value="${esc(state.search)}" aria-label="Search the gate log">
    <div class="rows" id="log-list">${logRows()}</div>
  </section>`;
}

function logRows() {
  const query = state.search.trim().toLowerCase();
  const items = state.visits
    .filter((v) => !query || [v.guestName, v.guestPhone, v.unitLabel, v.vehicle].join(" ").toLowerCase().includes(query))
    .slice(0, 60);
  return items.map((v) => visitRow(v, { exit: false })).join("")
    || `<p class="empty">Nothing matches “${esc(state.search)}”.</p>`;
}

function visitRow(visit, opts = {}) {
  const canExit = opts.exit !== false && visit.status === "approved";
  return `
  <article class="row">
    <div class="row-main">
      <div class="row-title">${esc(visit.guestName)} <span class="tag">${esc(PURPOSES[visit.purpose] ?? visit.purpose)}</span></div>
      <div class="row-sub">${esc(visit.unitLabel)} · ${esc(visit.gate)}${visit.vehicle ? ` · ${esc(visit.vehicle)}` : ""} · ${timeLabel(visit.createdAt)}</div>
      ${flagsHtml(visit.flags)}
    </div>
    <div class="row-side">
      <span class="tag status-${esc(visit.status)}">${statusLabel(visit.status)}</span>
      ${visit.status === "pending" ? `<span class="mono" data-since="${visit.createdAt}" data-kind="wait"></span>` : ""}
      ${visit.status === "approved" ? `<span class="mono" data-since="${visit.enteredAt}" data-kind="inside" data-limit="${visit.stayLimitMinutes}"></span>` : ""}
      ${canExit ? `<button class="btn small" data-act="exit" data-id="${esc(visit.id)}">Check out</button>` : ""}
    </div>
  </article>`;
}

function flagsHtml(flags) {
  if (!Array.isArray(flags) || flags.length === 0) return "";
  return flags.map((flag) => (
    `<span class="flag ${esc(flag.severity)}" title="${esc(flag.detail)}">${esc(FLAG_LABELS[flag.code] ?? flag.code)}</span>`
  )).join("");
}

/* ----------------------------------------------------------------- resident -- */

function residentBody(tab) {
  return tab === "history" ? residentHistory() : residentHome();
}

function residentHome() {
  const pending = state.visits.filter((v) => v.status === "pending");
  const passes = state.passes;
  return `
  <section class="card hero">
    <h2>${pending.length ? `${pending.length} visitor${pending.length > 1 ? "s" : ""} at the gate` : "Nobody is waiting"}</h2>
    <p>${pending.length ? "Approve to let them in. Nothing enters without your tap." : "Guards log visitors here and you see them the moment they arrive."}</p>
  </section>
  <div class="approvals">${pending.map(approvalCard).join("")}</div>
  <section class="card">
    <div class="card-head"><h2>Pre-approved passes</h2><span class="mini">${passes.length} saved</span></div>
    <details class="form-block"><summary>New pass for a regular visitor</summary>${passForm()}</details>
    <div class="rowlist" style="margin-top:12px">${passes.map(passCard).join("") || `<p class="empty">No passes yet. Make one for your maid, driver or a guest.</p>`}</div>
  </section>`;
}

function approvalCard(visit) {
  return `
  <article class="approval">
    <div class="approval-head"><b>${esc(visit.guestName)}</b><span class="mono">${esc(visit.unitLabel)}</span></div>
    <p class="approval-meta">${esc(visit.gate)} · ${esc(PURPOSES[visit.purpose] ?? visit.purpose)}${visit.vehicle ? ` · ${esc(visit.vehicle)}` : ""} · <span data-since="${visit.createdAt}" data-kind="wait"></span></p>
    ${flagsHtml(visit.flags)}
    <div class="approval-actions" style="margin-top:12px">
      <button class="btn ok" data-act="approve" data-id="${esc(visit.id)}">Approve</button>
      <button class="btn ghost" data-act="deny" data-id="${esc(visit.id)}">Deny</button>
    </div>
  </article>`;
}

function passForm() {
  return `
  <form data-form="pass" class="grid-form">
    <label class="span-2">Name<input name="guestName" placeholder="Lakshmi (maid)" maxlength="80" required></label>
    <label>Phone<input name="guestPhone" inputmode="numeric" placeholder="98xxxxxxxx" maxlength="20"></label>
    <label>Type<select name="kind">${Object.entries(PURPOSES).map(([value, label]) => `<option value="${value}">${label}</option>`).join("")}</select></label>
    <label>Vehicle<input name="vehicle" placeholder="KA01AB1234" maxlength="16"></label>
    <label>Valid until<input name="validTo" type="datetime-local" value="${localInput(Date.now() + 4 * 3600000)}" required></label>
    <label>Entries allowed<input name="maxEntries" type="number" min="1" max="20" value="1" required></label>
    <label class="span-2">Note<input name="notes" maxlength="120" placeholder="Comes on weekdays"></label>
    <button class="btn primary wide span-2" type="submit">Create pass</button>
  </form>`;
}

function passCard(pass) {
  const stale = pass.status !== "active" || pass.expired || pass.remaining <= 0;
  return `
  <article class="pass${stale ? " stale" : ""}">
    <div class="pass-head"><b>${esc(pass.guestName)}</b><span class="tag">${esc(PURPOSES[pass.kind] ?? pass.kind)}</span></div>
    <div class="pass-meta">${esc(pass.unitLabel)} · until ${timeLabel(pass.validTo)} · ${pass.remaining} of ${pass.maxEntries} entr${pass.maxEntries === 1 ? "y" : "ies"} left</div>
    ${pass.vehicle ? `<div class="pass-meta">Vehicle ${esc(pass.vehicle)}</div>` : ""}
    <div class="pass-actions">
      ${stale
        ? `<span class="mini">Not usable${pass.status === "revoked" ? " · revoked" : pass.expired ? " · expired" : " · used up"}</span>`
        : `<button class="btn small primary" data-act="share" data-id="${esc(pass.id)}">Get code</button>`}
      ${pass.status === "active" ? `<button class="btn small ghost" data-act="revoke" data-id="${esc(pass.id)}">Revoke</button>` : ""}
    </div>
  </article>`;
}

function residentHistory() {
  return `
  <section class="card">
    <div class="card-head"><h2>Your gate log</h2><span class="mini">only your flat sees this</span></div>
    <div class="rows">${state.visits.map((v) => visitRow(v, { exit: false })).join("") || `<p class="empty">No visitors recorded yet.</p>`}</div>
  </section>`;
}

/* -------------------------------------------------------------------- admin -- */

function adminBody(tab) {
  if (tab === "insights") return adminInsights();
  if (tab === "people") return adminPeople();
  if (tab === "audit") return adminAudit();
  return adminOverview();
}

function adminOverview() {
  const overview = state.overview;
  if (!overview) return `<section class="card"><p class="empty">Loading the dashboard…</p></section>`;
  const c = overview.counts;
  return `
  <div class="stats">
    <div class="stat"><b>${c.inside}</b><span>inside now</span></div>
    <div class="stat ${c.pending ? "warn" : ""}"><b>${c.pending}</b><span>waiting on a flat</span></div>
    <div class="stat ${c.overdue ? "bad" : ""}"><b>${c.overdue}</b><span>overstays</span></div>
    <div class="stat ok"><b>${c.autoToday}</b><span>auto-approved today</span></div>
  </div>
  <div class="split two">
    <section class="card">
      <div class="card-head"><h2>Live gate feed</h2><button class="btn small ghost" data-act="export">Export CSV</button></div>
      <div>${overview.feed.map(feedRow).join("") || `<p class="empty">No activity yet.</p>`}</div>
    </section>
    <section class="card">
      <h2>Needs attention</h2>
      <div class="rows">
        ${overview.overdue.slice(0, 4).map((row) => `
          <div class="row"><div class="row-main">
            <div class="row-title">${esc(row.guestName)}</div>
            <div class="row-sub">${esc(row.unitLabel)} · ${fmtMinutes(row.insideMinutes)} inside, limit ${fmtMinutes(row.limitMinutes)}</div>
          </div></div>`).join("")}
        ${overview.anomalies.slice(0, 3).map((row) => `
          <div class="row"><div class="row-main">
            <div class="row-title">${esc(row.guestName)} <span class="tag">${esc(row.unitLabel)}</span></div>
            <div class="row-sub">${row.flags.map((f) => esc(f.detail)).join(" · ")}</div>
          </div></div>`).join("")}
        ${!overview.overdue.length && !overview.anomalies.length ? `<p class="empty">Nothing unusual right now.</p>` : ""}
      </div>
      <div class="sep"></div>
      <p class="mini">Average approval ${overview.avgApprovalSeconds !== null ? `${overview.avgApprovalSeconds}s` : "—"} today · ${c.residents} residents · ${c.guards} guards · ${c.online} online</p>
    </section>
  </div>`;
}

function feedRow(visit) {
  const auto = visit.decidedNote && visit.decidedNote.startsWith("auto-");
  return `
  <div class="feed-item">
    <time>${clockLabel(visit.createdAt)}</time>
    <span><b>${esc(visit.guestName)}</b> → ${esc(visit.unitLabel)} <span class="tag status-${esc(visit.status)}">${statusLabel(visit.status)}</span>${auto ? ` <span class="mini">auto</span>` : ""}</span>
  </div>`;
}

function adminInsights() {
  const data = state.insights;
  if (!data) return `<section class="card"><p class="empty">Reading the gate history…</p></section>`;
  const activeRules = data.rules.filter((rule) => rule.enabled).length;
  return `
  <section class="card">
    <div class="card-head"><h2>Auto-approval</h2><span class="mini">${activeRules} active rules</span></div>
    <p class="mini" style="margin-top:-4px">Learned from this society's own log. A match walks in without buzzing the flat.</p>
    <div class="rows">${data.candidates.map(candidateRow).join("") || `<p class="empty">Not enough history yet to suggest a rule.</p>`}</div>
    <div class="sep"></div>
    <details class="form-block"><summary>Add a rule by hand</summary>${ruleForm()}</details>
    <div class="rows" style="margin-top:12px">${data.rules.map(ruleRow).join("")}</div>
  </section>
  <section class="card">
    <h2>Anomalies</h2>
    <div class="rows">${data.anomalies.map((row) => `
      <div class="row">
        <div class="row-main">
          <div class="row-title">${esc(row.guestName)} <span class="tag">${esc(row.unitLabel)}</span></div>
          <div class="row-sub">${row.flags.map((f) => `<span class="flag ${esc(f.severity)}">${esc(f.detail)}</span>`).join(" ")}</div>
        </div>
        <span class="mono">${timeLabel(row.at)}</span>
      </div>`).join("") || `<p class="empty">No anomalies detected.</p>`}</div>
  </section>
  <section class="card">
    <h2>Privacy &amp; automation</h2>
    <div class="rows">
      <div class="row">
        <div class="row-main">
          <div class="row-title">Auto-approve matching visitors</div>
          <div class="row-sub">Known numbers inside their usual window</div>
        </div>
        <button class="btn small ${data.settings.autoApprove ? "ok" : "ghost"}" data-act="toggle-setting" data-key="auto_approve_enabled">${data.settings.autoApprove ? "On" : "Off"}</button>
      </div>
      <div class="row">
        <div class="row-main">
          <div class="row-title">Flag unusual entries</div>
          <div class="row-sub">Odd hours, first visits, numbers hitting many flats</div>
        </div>
        <button class="btn small ${data.settings.anomalyDetection ? "ok" : "ghost"}" data-act="toggle-setting" data-key="anomaly_detection">${data.settings.anomalyDetection ? "On" : "Off"}</button>
      </div>
      <div class="row">
        <div class="row-main">
          <div class="row-title">Keep visitor data</div>
          <div class="row-sub">Older logs are purged automatically</div>
        </div>
        <select data-input="retention" style="width:auto">${[7, 30, 90, 180].map((days) => `<option value="${days}" ${days === data.settings.retentionDays ? "selected" : ""}>${days} days</option>`).join("")}</select>
      </div>
    </div>
  </section>`;
}

function candidateRow(candidate) {
  return `
  <div class="row">
    <div class="row-main">
      <div class="row-title">${esc(candidate.guestName)} <span class="tag">${esc(candidate.unitLabel)}</span></div>
      <div class="row-sub">${candidate.visits} visits · usually ${clockFromMinutes(candidate.usualHour)} · ${esc(candidate.guestPhoneMasked)}</div>
    </div>
    ${candidate.covered
      ? `<span class="mini">covered</span>`
      : `<button class="btn small primary" data-act="accept-candidate" data-unit="${esc(candidate.unitId)}" data-phone="${esc(candidate.guestPhone)}" data-hour="${candidate.usualHour}">Auto-approve</button>`}
  </div>`;
}

function ruleRow(rule) {
  return `
  <div class="row">
    <div class="row-main">
      <div class="row-title">${esc(rule.match_value)} <span class="tag">${esc(rule.match_type)}</span></div>
      <div class="row-sub">${rule.unit_label ? esc(rule.unit_label) : "All flats"} · ${clockFromMinutes(rule.window_start)}–${clockFromMinutes(rule.window_end)} · max ${rule.max_per_day}/day</div>
    </div>
    <button class="btn small ${rule.enabled ? "ok" : "ghost"}" data-act="toggle-rule" data-id="${esc(rule.id)}">${rule.enabled ? "On" : "Off"}</button>
  </div>`;
}

function ruleForm() {
  const units = state.meta?.units ?? [];
  return `
  <form data-form="rule" class="grid-form">
    <label>Flat<select name="unitId"><option value="">Any flat</option>${units.map((u) => `<option value="${esc(u.id)}">${esc(u.label)}</option>`).join("")}</select></label>
    <label>Match on<select name="matchType"><option value="phone">Phone</option><option value="name">Name</option><option value="purpose">Type</option></select></label>
    <label class="span-2">Value<input name="matchValue" maxlength="80" placeholder="9810011122" required></label>
    <label>From<input name="windowStart" type="time" value="06:00" required></label>
    <label>To<input name="windowEnd" type="time" value="10:00" required></label>
    <label>Max per day<input name="maxPerDay" type="number" min="1" max="20" value="2" required></label>
    <button class="btn primary span-2" type="submit">Add rule</button>
  </form>`;
}

function adminPeople() {
  const units = state.meta?.units ?? [];
  return `
  <div class="split two">
    <section class="card">
      <h2>People · ${state.users.length}</h2>
      <table class="table">
        <thead><tr><th>Name</th><th>Role</th><th>Flat</th><th>Phone</th></tr></thead>
        <tbody>${state.users.map((row) => `
          <tr><td>${esc(row.name)}</td><td>${esc(roleLabel(row.role))}</td><td>${esc(row.unit_label ?? "—")}</td><td class="mono">${esc(row.phone)}</td></tr>`).join("")}
        </tbody>
      </table>
    </section>
    <section class="card">
      <h2>Add someone</h2>
      <form data-form="user" class="grid-form">
        <label class="span-2">Name<input name="name" maxlength="60" required></label>
        <label>Phone<input name="phone" inputmode="numeric" maxlength="10" placeholder="10 digits" required></label>
        <label>Role<select name="role"><option value="resident">Resident</option><option value="guard">Guard</option><option value="admin">Admin</option></select></label>
        <label class="span-2">Flat (residents)<select name="unitId"><option value="">—</option>${units.map((u) => `<option value="${esc(u.id)}">${esc(u.label)}</option>`).join("")}</select></label>
        <label class="span-2">Temporary password<input name="password" type="password" minlength="8" placeholder="8+ characters" required></label>
        <button class="btn primary wide span-2" type="submit">Create account</button>
      </form>
    </section>
  </div>`;
}

function adminAudit() {
  return `
  <section class="card">
    <div class="card-head"><h2>Audit log</h2><span class="mini">every override is recorded</span></div>
    <table class="table">
      <thead><tr><th>When</th><th>Who</th><th>What</th><th>Detail</th></tr></thead>
      <tbody>${state.audit.map((row) => `
        <tr>
          <td class="mono">${timeLabel(row.at)}</td>
          <td>${esc(row.actor_name)}</td>
          <td>${esc(row.action)}</td>
          <td class="mini">${esc(Object.entries(row.meta || {}).map(([k, v]) => `${k}: ${v}`).join(", "))}</td>
        </tr>`).join("")}
      </tbody>
    </table>
  </section>`;
}

/* ------------------------------------------------------------------- modals -- */

function panelHtml() {
  const panel = state.panel;
  if (!panel) return "";
  if (panel.kind === "code") {
    return `
    <div class="overlay" data-act="close-panel">
      <div class="modal" role="dialog" aria-modal="true" aria-label="Pass code">
        <h3>Share this with ${esc(panel.guestName)}</h3>
        <p>Works once, then it dies. The guard types it at the gate.</p>
        <div class="big-code">${esc(panel.code)}</div>
        <p class="mini" style="text-align:center" data-expires="${panel.expiresAt}"></p>
        <div class="pass-actions" style="margin-top:12px;justify-content:center">
          <button class="btn primary" data-act="copy-code" data-code="${esc(panel.code)}">Copy code</button>
          <button class="btn ghost" data-act="close-panel">Done</button>
        </div>
      </div>
    </div>`;
  }
  if (panel.kind === "deny") {
    return `
    <div class="overlay" data-act="close-panel">
      <div class="modal" role="dialog" aria-modal="true" aria-label="Deny visitor">
        <h3>Deny ${esc(panel.guestName)}?</h3>
        <p>The guard sees the reason, and it lands in the log.</p>
        <div class="reasons">${["Not expecting anyone", "Wrong flat", "Not allowed today", "Suspicious"].map((reason) => (
          `<button class="chip" data-act="deny-reason" data-id="${esc(panel.id)}" data-reason="${esc(reason)}">${reason}</button>`
        )).join("")}</div>
        <form data-form="deny">
          <input type="hidden" name="id" value="${esc(panel.id)}">
          <label>Or type a reason<input name="reason" maxlength="120" placeholder="Out of town till Sunday"></label>
          <button class="btn primary wide" type="submit">Deny entry</button>
        </form>
        <div style="margin-top:8px"><button class="btn ghost wide" data-act="close-panel">Keep waiting</button></div>
      </div>
    </div>`;
  }
  const items = state.notifications;
  return `
  <div class="overlay" data-act="close-panel">
    <div class="modal" role="dialog" aria-modal="true" aria-label="Notifications">
      <div class="card-head"><h3>Notifications</h3><button class="btn small ghost" data-act="close-panel">Close</button></div>
      <div class="rows" style="max-height:52vh;overflow:auto">
        ${items.map((note) => `
          <div class="row">
            <div class="row-main">
              <div class="row-title">${esc(note.title)}</div>
              <div class="row-sub">${esc(note.body)}</div>
            </div>
            <span class="mono">${timeLabel(note.created_at)}</span>
          </div>`).join("") || `<p class="empty">Nothing yet.</p>`}
      </div>
      <div class="pass-actions" style="margin-top:12px"><button class="btn small ghost" data-act="notif-read">Mark all read</button></div>
    </div>
  </div>`;
}

/* --------------------------------------------------------------------- tick -- */

function tick() {
  const nowTs = Date.now();
  document.querySelectorAll("[data-since]").forEach((el) => {
    const since = Number(el.dataset.since || 0);
    if (!since) return;
    const mins = Math.max(0, Math.floor((nowTs - since) / 60000));
    if (el.dataset.kind === "wait") {
      el.textContent = mins < 1 ? "waiting · just now" : `waiting · ${fmtMinutes(mins)}`;
      return;
    }
    const limit = Number(el.dataset.limit || 0);
    const over = limit > 0 && mins > limit;
    el.textContent = `inside · ${mins < 1 ? "just now" : fmtMinutes(mins)}${over ? ` · over ${fmtMinutes(limit)}` : ""}`;
    el.classList.toggle("over", over);
  });
  document.querySelectorAll("[data-expires]").forEach((el) => {
    const end = Number(el.dataset.expires || 0);
    if (!end) return;
    const left = end - nowTs;
    if (left <= 0) {
      el.textContent = "This code has expired.";
      return;
    }
    const total = Math.floor(left / 1000);
    el.textContent = `Expires in ${Math.floor(total / 60)}:${pad(total % 60)}`;
  });
}

/* ------------------------------------------------------------------ actions -- */

function values(form) {
  const out = {};
  for (const el of form.elements) {
    if (!el.name) continue;
    out[el.name] = el.type === "checkbox" ? el.checked : String(el.value || "").trim();
  }
  return out;
}

async function doLogin(form, input) {
  const data = await api("/api/auth/login", {
    method: "POST",
    body: { phone: input.phone, password: input.password },
  });
  state.user = data.user;
  state.tab = null;
  state.search = "";
  await loadAll();
  connectWs();
  render();
  toast(`Signed in as ${data.user.name.split(" ")[0]}`, "ok");
}

async function doEntry(form, input) {
  const payload = {
    unitId: input.unitId,
    guestName: input.guestName,
    guestPhone: input.guestPhone,
    purpose: input.purpose || "guest",
    vehicle: input.vehicle,
    gate: input.gate || "Main gate",
    clientRef: uuid(),
  };
  try {
    const data = await api("/api/visits", { method: "POST", body: payload });
    form.reset();
    await refreshScope();
    render();
    if (data.visit.status === "approved") toast(`Let in to ${data.visit.unitLabel}`, "ok");
    else toast("Sent to the flat for approval", "info");
  } catch (err) {
    if (isNetworkError(err)) {
      saveQueue([...loadQueue(), payload]);
      form.reset();
      render();
      toast("No signal — stored on this device, will sync", "warn");
      return;
    }
    throw err;
  }
}

async function doCode(form, input) {
  const data = await api("/api/gate/verify-code", { method: "POST", body: { code: input.code } });
  form.reset();
  await refreshScope();
  render();
  toast(`${data.visit.guestName} let in to ${data.visit.unitLabel}`, "ok");
}

async function doPass(form, input) {
  const validTo = input.validTo ? new Date(input.validTo).getTime() : Date.now() + 4 * 3600000;
  await api("/api/passes", {
    method: "POST",
    body: {
      guestName: input.guestName,
      guestPhone: input.guestPhone,
      kind: input.kind || "guest",
      vehicle: input.vehicle,
      notes: input.notes,
      validTo,
      maxEntries: Number(input.maxEntries || 1),
    },
  });
  await refreshScope();
  render();
  toast("Pass created", "ok");
}

async function doUser(form, input) {
  await api("/api/admin/users", {
    method: "POST",
    body: {
      name: input.name,
      phone: input.phone,
      role: input.role,
      unitId: input.role === "resident" ? input.unitId : "",
      password: input.password,
    },
  });
  form.reset();
  state.users = (await api("/api/admin/users")).users;
  render();
  toast("Account created", "ok");
}

async function doRule(form, input) {
  await api("/api/admin/rules", {
    method: "POST",
    body: {
      unitId: input.unitId || "",
      matchType: input.matchType,
      matchValue: input.matchValue,
      windowStart: timeToMinutes(input.windowStart),
      windowEnd: timeToMinutes(input.windowEnd),
      maxPerDay: Number(input.maxPerDay || 3),
    },
  });
  form.reset();
  state.insights = await api("/api/admin/insights");
  render();
  toast("Rule added", "ok");
}

async function decide(id, decision, note) {
  await api(`/api/visits/${id}/decide`, { method: "POST", body: { decision, note: note || "" } });
  state.panel = null;
  await refreshScope();
  render();
  toast(decision === "approve" ? "Approved — the guard will let them in" : "Denied — the guard will turn them away",
    decision === "approve" ? "ok" : "warn");
}

async function checkout(id) {
  await api(`/api/visits/${id}/exit`, { method: "POST" });
  await refreshScope();
  render();
  toast("Checked out", "ok");
}

async function shareCode(id) {
  const data = await api(`/api/passes/${id}/code`, { method: "POST" });
  state.panel = { kind: "code", code: data.code, expiresAt: data.expiresAt, guestName: data.pass.guestName };
  await refreshScope();
  render();
}

async function toggleSetting(key) {
  const settings = state.insights.settings;
  const current = key === "auto_approve_enabled" ? settings.autoApprove : settings.anomalyDetection;
  await api("/api/admin/settings", { method: "POST", body: { key, value: current ? "false" : "true" } });
  state.insights = await api("/api/admin/insights");
  render();
  toast("Setting saved", "ok");
}

async function acceptCandidate(button) {
  const hour = Number(button.dataset.hour);
  await api("/api/admin/rules", {
    method: "POST",
    body: {
      unitId: button.dataset.unit,
      matchType: "phone",
      matchValue: button.dataset.phone,
      windowStart: Math.max(0, hour - 60),
      windowEnd: Math.min(1439, hour + 120),
      maxPerDay: 2,
    },
  });
  state.insights = await api("/api/admin/insights");
  render();
  toast("Auto-approval rule added", "ok");
}

/* ------------------------------------------------------------------- events -- */

document.addEventListener("click", async (event) => {
  const target = event.target.closest("[data-act]");
  if (!target) return;
  const act = target.dataset.act;

  if (act === "close-panel") {
    if (event.target.closest(".modal") && !target.matches("button")) return;
    state.panel = null;
    render();
    return;
  }

  if (act === "demo") {
    const creds = DEMO[target.dataset.role];
    const form = app.querySelector('form[data-form="login"]');
    if (!form || !creds) return;
    form.phone.value = creds[0];
    form.password.value = creds[1];
    form.requestSubmit();
    return;
  }

  if (act === "tab") {
    state.tab = target.dataset.tab;
    state.panel = null;
    render();
    if (state.user.role === "admin" && ["insights", "people", "audit"].includes(state.tab)) {
      try {
        await refreshScope();
      } catch (err) {
        toast(err.message, "bad");
      }
      render();
    }
    return;
  }

  if (act === "logout") {
    await run(async () => {
      try { await api("/api/auth/logout", { method: "POST" }); } catch { /* session already gone */ }
      if (state.ws) {
        try { state.ws.onclose = null; state.ws.close(); } catch { /* already closed */ }
        state.ws = null;
      }
      state.user = null;
      state.meta = null;
      state.tab = null;
      state.wsOnline = false;
      render();
    });
    return;
  }

  if (act === "refresh") {
    await run(async () => {
      await refreshScope();
      render();
    });
    return;
  }

  if (act === "sync") {
    await run(() => syncQueue());
    return;
  }

  if (act === "approve") {
    await run(() => decide(target.dataset.id, "approve"));
    return;
  }

  if (act === "deny") {
    const visit = state.visits.find((v) => v.id === target.dataset.id);
    state.panel = { kind: "deny", id: target.dataset.id, guestName: visit ? visit.guestName : "this visitor" };
    render();
    return;
  }

  if (act === "deny-reason") {
    await run(() => decide(target.dataset.id, "deny", target.dataset.reason));
    return;
  }

  if (act === "exit") {
    await run(() => checkout(target.dataset.id));
    return;
  }

  if (act === "share") {
    await run(() => shareCode(target.dataset.id));
    return;
  }

  if (act === "copy-code") {
    try {
      await navigator.clipboard.writeText(target.dataset.code || "");
      toast("Code copied", "ok");
    } catch {
      toast("Select the code and copy it", "warn");
    }
    return;
  }

  if (act === "revoke") {
    const ok = window.confirm("Revoke this pass? Existing codes stop working.");
    if (!ok) return;
    await run(async () => {
      await api(`/api/passes/${target.dataset.id}/revoke`, { method: "POST" });
      await refreshScope();
      render();
      toast("Pass revoked", "warn");
    });
    return;
  }

  if (act === "panel-notifications") {
    state.panel = { kind: "notifications" };
    render();
    try {
      await api("/api/notifications/read", { method: "POST" });
      state.notifications = (await api("/api/notifications")).notifications;
      render();
    } catch { /* the list still works without marking read */ }
    return;
  }

  if (act === "notif-read") {
    await run(async () => {
      await api("/api/notifications/read", { method: "POST" });
      state.notifications = (await api("/api/notifications")).notifications;
      render();
      toast("Marked as read", "ok");
    });
    return;
  }

  if (act === "export") {
    location.href = "/api/admin/export.csv?days=7";
    return;
  }

  if (act === "toggle-setting") {
    await run(() => toggleSetting(target.dataset.key));
    return;
  }

  if (act === "toggle-rule") {
    await run(async () => {
      await api(`/api/admin/rules/${target.dataset.id}/toggle`, { method: "POST" });
      state.insights = await api("/api/admin/insights");
      render();
    });
    return;
  }

  if (act === "accept-candidate") {
    await run(() => acceptCandidate(target));
  }
});

document.addEventListener("submit", async (event) => {
  const form = event.target.closest("form[data-form]");
  if (!form) return;
  event.preventDefault();
  const kind = form.dataset.form;
  const input = values(form);
  await run(async () => {
    if (kind === "login") {
      const error = app.querySelector('[data-role="login-error"]');
      if (error) error.textContent = "";
      try {
        await doLogin(form, input);
      } catch (err) {
        if (error) error.textContent = err.message;
        throw err;
      }
      return;
    }
    if (kind === "entry") return doEntry(form, input);
    if (kind === "code") return doCode(form, input);
    if (kind === "pass") return doPass(form, input);
    if (kind === "deny") return decide(input.id, "deny", input.reason);
    if (kind === "user") return doUser(form, input);
    if (kind === "rule") return doRule(form, input);
  });
});

document.addEventListener("input", async (event) => {
  const target = event.target.closest("[data-input]");
  if (!target) return;
  if (target.dataset.input === "search") {
    state.search = target.value;
    const list = document.querySelector("#log-list");
    if (list) list.innerHTML = logRows();
    return;
  }
  if (target.dataset.input === "retention") {
    await run(async () => {
      await api("/api/admin/settings", { method: "POST", body: { key: "data_retention_days", value: target.value } });
      state.insights = await api("/api/admin/insights");
      render();
      toast(`Logs kept for ${target.value} days`, "ok");
    });
  }
});

window.addEventListener("online", () => {
  toast("Back online", "ok");
  if (state.user && state.user.role === "guard") syncQueue();
});

/* --------------------------------------------------------------------- init -- */

state.queue = loadQueue();
setInterval(tick, 1000);
setInterval(() => {
  if (state.user && state.user.role === "guard" && loadQueue().length) syncQueue();
}, 20000);

if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("/sw.js").catch(() => { /* offline shell is a bonus, not a requirement */ });
}

boot();
