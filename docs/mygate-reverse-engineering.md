# MyGate, taken apart

What the product is made of, where it actually hurts, and what is worth building instead
of another tutorial clone. Written from the public product surface (feature pages, FAQ,
store listings, changelogs) plus gate-review complaints — so treat the internals as
inference and validate with a guard and two residents before betting the year on it.

---

## 1. Method

1. **Split the product by surface, not by feature.** MyGate is really four products sharing
   a database: resident app, guard app, admin web/ERP console, and a visitor web pass.
2. **Follow one visitor end to end.** The gate is the only flow that touches every surface
   and every persona, so it is the best place to see the architecture.
3. **Read the complaints as design feedback.** "Cluttered", "needs a smartphone",
   "cloud-dependent" are not bugs, they are product decisions that leaked.
4. **Separate the moat from the modules.** The moat is the guard workflow and the data
   network effect. Accounting and community modules are adjacency, not defence.

---

## 2. Surfaces

| Surface | Who | Job | Real constraint |
| --- | --- | --- | --- |
| Resident app (Android/iOS) | Flat owner, tenant, family | Approve/deny, passes, dues, community | Works only with data + a smartphone |
| Guard app ("Gatekeeper") | Security staff, 12h shifts | Log, scan, call, check out | Low-tech users, gloves, night glare, dead zones |
| Admin / ERP console | RWA committee, facility manager | Billing, staff, reports, configuration | Part-time, unpaid, high churn |
| Visitor web pass | Guest, delivery, cab | Show QR / code at the gate | No account, one-shot use |
| IVR / voice | Anyone without the app | Approve by keypress when push fails | Costs money per call, needs a phone number on file |
| Gate hardware | Scanner, tablet, boom barrier | Read QR, open barrier | Often just an Android tablet |

The architectural tell: **the guard surface is the product, and it is the weakest surface.**
Every other module assumes the guard app got the data in correctly.

---

## 3. Module inventory (as shipped)

**Gate / security**
- Visitor management: spot approval (guard raises a request, resident taps), pre-approval
  (guest gets a QR or 6-digit passcode), recurring visitors (maid, driver, cook) with
  allowed days and windows, group entry for labour crews, visitor photo + timestamp.
- Multi-tier check-in (gate and tower), resident-to-resident calling, emergency contacts
  with security escalation, leave-at-gate with collection OTP, move in / move out flow.
- Overstay alerts (delivery/cab by number of flats visited, acknowledged by guards),
  guard patrolling with checkpoints, vehicle management.

**Community**
- Notice board (society-wide / tower / flat targeting), polls, classifieds, documents,
  local services directory (maids, drivers with ratings), amenities booking with payment.

**Accounting / ERP**
- Maintenance billing and dues, e-invoicing, vendor and expense management, general
  ledger, bank reconciliation, audit trail, budgets, prepaid meter integrations,
  staff attendance and payroll, statutory compliance.

**Admin**
- Dashboards, reports, role management, society configuration, data migration.

That is roughly 220 features. The inventory matters for one reason: **nothing in it is
deep.** The breadth is the product's strength in a sales meeting and its weakness in daily
use.

---

## 4. The visitor flow (the heart)

```
                    ┌── pass exists & in window ──► APPROVED (no human)
guard logs guest ───┼── auto-rule matches ───────► APPROVED (no human)
                    └── otherwise ──────────────► PENDING ──► APPROVED ──► EXITED
                                                        └──► DENIED
                                                        └──► EXPIRED (timeout)
```

States: `pending`, `approved`, `denied`, `expired`, `exited`.

| Transition | Actor | Side effects |
| --- | --- | --- |
| create | guard | push + IVR to flat, photo, timestamp, gate |
| approve | resident (or pass/rule) | entry time starts, guard notified |
| deny | resident (or admin override) | guard told, reason logged |
| expire | time | no entry allowed, resident still notified |
| exit | guard | duration recorded, overstay resolved |

Failure modes that matter, and where each one lives:

| Failure | Where it bites | What good looks like |
| --- | --- | --- |
| Push doesn't arrive | resident at work, guest waiting | IVR/landline fallback, guard can call |
| No signal at gate | basement, lift lobby, night | offline queue, replay with idempotency |
| Approval is slow at 8am | delivery peak, 20 riders | auto-rules for known numbers, batch approval |
| Wrong flat | tower mix-up, common with A/B towers | unit picker with tower first, recent flats |
| Fake QR screenshot | shared pass | single-use, short TTL, signed and bound |
| Phone number leaks | staff, resale, ex-resident | masking, retention windows, access log |

---

## 5. The data model (as it must be)

| Entity | Scope | Key fields |
| --- | --- | --- |
| `society` | tenant | name, address, timezone, settings |
| `tower` / `flat` | tenant | label, floor |
| `person` | tenant | phone (unique per society), role, flat, password |
| `pass` | flat | guest, type, window, max entries, uses, status |
| `gate_code` | flat | hash, expiry, single use |
| `visit` | flat + guard | guest, photo, purpose, gate, state, timestamps, flags, `client_ref` |
| `auto_rule` | flat or society | match on phone/name/type, window, per-day cap |
| `audit` | tenant | actor, action, entity, meta, time |
| `notification` | person | title, body, level, read_at |

Two rules fall out of this:

1. **Everything is tenant-scoped.** A society is the isolation boundary; a flat is the
   privacy boundary. Guards see their society, residents see their flat.
2. **Every write carries an idempotency key.** The guard device retries; the server must
   return the same visit rather than a duplicate.

---

## 6. Fair criticisms, and the fix

These are the gate-review complaints, turned into design decisions.

| Complaint | Root cause | The fix worth building |
| --- | --- | --- |
| Cluttered, overwhelming | 220 features flat, same visual weight | Role-first information architecture: a guard home has 4 actions, not 40 modules |
| Needs a smartphone | Approvals assume an app install and a logged-in session | Offline-first guard app, IVR/landline approval, SMS code fallback, family delegate |
| Cloud-dependent | Each approval is a server round trip | Optimistic local state, queued writes, local rules evaluated on device |
| Promotions are distracting | One notification channel for everything | Strict priority tiers; commercial messages never enter the gate channel |
| Feature-rich, thin in niches | Horizontal breadth, vertical depth missing | Open API + webhooks so a 40-flat society can integrate their own workflow |
| Unused when the committee is passive | Everything needs configuration by an admin | Sensible defaults, learned auto-rules, auto-reminders, a weekly digest |

### The ones reviews under-report

Reviews skew to admins and finance users, because that is who writes reviews about
software. The resident and guard pain points are inferred:

- **Guard usability.** Low-tech users, 12-hour shifts, rotating staff, gloves, night
  glare, one hand, languages, no signal in basements. A guard screen is a *field* UI, not
  a consumer app.
- **Trust.** Residents cannot see who looked at their phone number, or when a photo will
  be deleted. Photo + phone retention is the sharpest privacy edge in the product.
- **Elderly and non-app residents.** No smartphone, no English, no patience. Without a
  landline/IVR path they are effectively locked behind a family member's phone.
- **Alert burial.** A gate alert sits in the same stream as a dues reminder and a
  classifieds promo.
- **Peak latency.** At 8am a guard queues 20 riders. One-at-a-time approvals are a
  throughput problem, not a UX problem.

---

## 7. Novelty backlog, ranked by how much it would stand out

| Idea | Why it's novel | Effort | Uses |
| --- | --- | --- | --- |
| **Predictive gate flow** — learn each flat's visitor patterns (usual hour, usual number, usual type) and propose auto-approval rules with a per-day cap | Turns the gate from a queue into a policy engine; nobody does this well | Medium | ML/basic stats |
| **Anomaly detection** — odd hour vs the flat's baseline, first-time numbers, one number hitting many flats | Security value buyers feel immediately, and it is cheap to compute | Low | Security |
| **Offline-first guard console** — queue locally, replay with idempotent keys, show sync state | The one thing guards actually need and apps do badly | Medium | Infra/systems |
| **Signed single-use codes** — short TTL, HMAC-signed QR, hashed numeric code, one redemption | Kills the screenshot-QR and shared-code problem | Low | Security |
| **Privacy-first log** — masked numbers, retention windows, resident-visible access log | Makes privacy a feature instead of a policy page | Low | Product design |
| **Open API + webhooks** for small societies and townships | Sells to the long tail that finds a full ERP too heavy | Medium | Backend |
| **Realtime latency dashboard** — approval time per gate, p95, escalation | The infrastructure project from the video, with a reason to exist | Medium | Realtime |
| **Vehicle/parking intelligence** — visitor slots, overstay alerts | Adjacent, high perceived value | Medium | Product |
| **Family delegation** — approve on behalf of an elderly parent | Removes the biggest adoption blocker | Low | Product |
| **Landline/IVR approval path** | Access for non-app residents | High (telephony) | Backend |

The two best combinations for a portfolio:

- **Predictive gate flow + anomaly detection** = an ML story with a real product surface.
- **Offline-first guard + signed codes + realtime** = an infrastructure story with a demo
  anyone can feel in ten seconds.

---

## 8. What this repo builds

Implemented end to end, no stubs:

- guard console: entry, pass code redemption, inside/overstay, checkout, search
- resident: one-tap approve/deny with reason, passes, single-use codes, own log
- admin: live KPIs and feed, overstay and anomaly lists, learned auto-approval rules,
  people, audit, CSV export, automation and retention settings
- **predictive gate flow** (rules learned from history, suggested as candidates)
- **anomaly detection** (odd hour, first-time, multi-flat number, late night)
- **offline-first guard** (local queue, `clientRef` replay, sync banner)
- **signed single-use codes** (HMAC QR token, hashed numeric code, one redemption)
- **privacy-first log** (masked numbers in audit/CSV, per-flat scoping, retention window)
- realtime over a hand-rolled websocket room layer

## 9. Deliberately not built

Billing/ERP, amenity booking,-native apps, actual telephony, guard patrols, staff
payroll, documents. Not because they are hard to sketch, but because faking them would
make the demo dishonest. The analysis above says where they fit and why they are adjacency,
not moat.

## 10. Next 90 days, if this were a real product

1. **Weeks 1–3:** native-free guard PWA hardening — offline queue, camera QR scan,
   large-tap UI, Hindi/Kannada strings, sync-state screen.
2. **Weeks 4–6:** approval latency work — p95 per gate, batch approval for delivery
   peaks, IVR fallback as a channel.
3. **Weeks 7–10:** pilot at one society, measure approval time, overstays, and how many
   entries needed a human. That number is the product's real success metric.
4. **Weeks 11–13:** open API + webhooks, then publish the privacy model as a feature page.
