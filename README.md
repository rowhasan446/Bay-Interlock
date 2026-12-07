# Factory Floor Traffic & Bay Interlock System

Event-driven backend and operator console for an industrial junction interlock: forklifts, AGVs, trucks
and emergency vehicles share narrow corridors at Junction A (and B–D, created at runtime).

- **Backend** — Node 22 + TypeScript, Fastify (REST + Server-Sent Events), SQLite (better-sqlite3)
- **Domain engine** — pure TypeScript state machine, no framework, no I/O, no clock (`backend/src/domain`)
- **Frontend** — React 19 + Vite operator console (`frontend/`)
- **Tests** — Vitest: 25 domain tests (incl. a randomised invariant check) + 9 HTTP/persistence tests

```
npm install
npm run dev            # API on :4000, console on http://localhost:5173
npm test               # backend test suite
npm run typecheck
```

`API_PORT`, `API_HOST`, `DB_FILE` (default `backend/data/interlock.db`) and `CORS_ORIGIN` (comma-separated
allowed origins; unset = any) configure the backend. Junction `JCT-A` is created automatically on first start.
The API collection is in [`docs/api.postman_collection.json`](docs/api.postman_collection.json)
(Postman / Bruno / Insomnia import).

### Deployment: backend on Render, frontend on Vercel

The API must run as **one long-lived process**: per-junction actors, signal timers and SSE streams live in
memory. That rules out serverless functions for the backend, so it runs on Render and only the static console
runs on Vercel.

**1. Backend → Render** (uses [`render.yaml`](render.yaml))
1. Render dashboard → **New → Blueprint** → connect this GitHub repo → apply.
2. When asked for `CORS_ORIGIN`, enter the Vercel URL (you can fill it in after step 2 and redeploy).
3. Note the service URL, e.g. `https://bay-interlock-api.onrender.com`, and check `…/api/health`.

The blueprint uses the **free plan**: the SQLite file is on an ephemeral disk, so state and audit log reset
on each redeploy/restart, and the service sleeps after ~15 min idle (the first request then takes ~30–60 s).
For persistence across restarts use a paid plan with the disk block in `render.yaml` and
`DB_FILE=/var/data/interlock.db`. Keep the service at **one instance**.

**2. Frontend → Vercel** (uses [`frontend/vercel.json`](frontend/vercel.json))
1. Vercel → **Add New → Project** → import this repo → set **Root Directory** to `frontend`.
2. Add the environment variable `VITE_API_URL` = the Render URL from step 1 (no `/api` suffix).
3. Deploy, then put the Vercel URL into Render's `CORS_ORIGIN` and redeploy the API.

Both installs use `npm ci --ignore-scripts`: `better-sqlite3` ships prebuilt binaries for Linux/macOS/Windows,
so the node-gyp fallback compile is skipped.

---

## 1. Architecture & Concurrency Strategy

```
 HTTP (Fastify)            Runtime                         Domain (pure)
 ─────────────────         ───────────────────────         ─────────────────────────────
 POST /telemetry/events ─┐                                 processInput(state, input, now)
 POST /junctions/:id/... ├─► JunctionActor (1 per junction) ─►   → { state, audit[],
 POST /controller/ack ───┘     mailbox (promise chain)              commands[], outcome }
 GET  /…/stream (SSE) ◄──── change bus ◄─┐                   nextDeadline(state, now)
                                          │                   invariants · scheduler
                               SQLite tx: state + audit + idempotency key (version-guarded)
                                          │
                               ControllerPort ──► SimulatedController (PLC stand-in)
                                                     └─ ACK / NACK / link → back into the mailbox
```

| Layer | Where | Responsibility |
|---|---|---|
| Transport | `backend/src/http` | Validation (zod), status codes, SSE. Translates requests into engine *inputs*; never writes signal state. |
| Domain engine | `backend/src/domain` | State machine, clearance sequence, scheduling, preemption, manual arbitration, desired/actual tracking, safety invariants. Pure function of `(state, input, now)`; unit-tested without HTTP, DB or browser. |
| Runtime | `backend/src/runtime` | Per-junction actor, timers, persistence orchestration, change bus, crash-recovery boot. |
| Persistence | `backend/src/persistence` | SQLite: `junctions` (state JSON + version), append-only `audit_log`, `processed_requests` (idempotency). |
| Controller adapter | `backend/src/controller` | `ControllerPort` interface + `SimulatedController` (auto-ACK with latency; manual ACK / NACK / delayed ACK / OFFLINE). |

**Junctions are data, not code.** Nothing refers to Junction A: approaches, timings and phases come from each
junction's config (`POST /api/junctions`), and the UI renders whatever approaches a junction has.

### Concurrency strategy: one actor (mailbox) per junction

Every input to a junction — telemetry, operator command, controller ACK/NACK/link change, timer tick — goes
through `JunctionActor.submit()`, which appends it to a per-junction promise chain. So inputs are applied
**strictly one at a time, in arrival order**, however close together the HTTP requests arrive. One step:

1. look up the idempotency key (`event_id` / `request_id`) — a duplicate returns the stored response;
2. run the pure engine on the current state;
3. commit the new state, its audit rows and the idempotency key in **one SQLite transaction**;
4. only after the commit: send controller commands, publish to SSE, re-arm the junction's single timer.

Why this is race-free:
- The dedup check and the insert of the key happen inside the same serialized step, so two copies of an event
  racing each other cannot both pass (tested: 5 identical requests in parallel → exactly one 202).
- Controller callbacks and timers are inputs like any other, so an ACK can never interleave with a half-applied
  telemetry event.
- **Defence in depth — optimistic locking:** the state row is updated with `WHERE version = ?`. If a second
  process ever wrote the same DB, the stale writer fails with `503 CONCURRENT_MODIFICATION`, reloads and the
  client retries, instead of silently overwriting.
- Junctions don't block each other (one actor each).
- **No blocking sleeps anywhere.** The YELLOW/ALL_RED intervals, ACK timeouts, manual expiry and delayed ACKs are
  absolute timestamps in state. The actor keeps one `setTimeout` aimed at `nextDeadline(state)` and feeds a
  `TICK` input when it fires.

The UI's **Concurrent stress test** fires 5 conflicting requests at once (truck arrival, emergency arrival,
manual green for the conflicting axis, a duplicate event, a clear-before-arrival). The audit log then shows them
applied in a single order, with no invariant ever broken.

### Hard safety invariants — how each one is enforced

| Invariant | Enforcement |
|---|---|
| 1. No conflicting greens | `assertNoConflictingGreens` runs on every desired picture before it is sent and on every ACKed actual picture. It is stricter than required: an axis may not be GREEN while any direction of the other axis is not RED (so YELLOW counts as conflicting too). |
| 2. GREEN → YELLOW (5 s) → ALL_RED (2 s) → GREEN | `assertTransitionAllowed` checks each direction: GREEN→YELLOW, YELLOW→RED, and RED→GREEN *only if the previous picture was all red*. So GREEN→GREEN and skipping a step can't happen. The minimum timings are validated when a junction is configured (yellow ≥ 5000 ms, all-red ≥ 2000 ms). |
| 3. No direct state writes | The API has no endpoint that accepts signal colours. Clients send intents (`MANUAL_GREEN_REQUEST`, `RETURN_TO_AUTOMATIC`, telemetry). A payload such as `{type:"SET_SIGNAL"}` is rejected with 400 (tested). |
| 4. Desired vs actual | `desired` changes only inside the engine. `actual` changes **only** when the controller ACKs a specific command id. A new green additionally requires a *confirmed* ALL_RED (`actual` all red, nothing pending). A NACK or an ACK timeout puts the junction in DEGRADED; repeated failures or OFFLINE put it in FAIL_SAFE. |

A randomised test runs 20 × 400 random inputs (arrivals, clears, emergencies, manual requests, NACKs, link
flaps, restarts, time jumps) and checks invariants 1 and 2 after every single input.

---

## 2. Scheduling & State Machine

### States

`mode` ∈ `AUTOMATIC | MANUAL | EMERGENCY | DEGRADED | FAIL_SAFE`, and per junction the signal step:

```
            ┌───────────── decision (scheduler / emergency / manual / safe-state) ─────────────┐
            │                                                                                    ▼
   GREEN(P) ──► YELLOW(P) ──(yellowMs from ACK)──► ALL_RED ──(allRedMs ∧ ALL_RED confirmed ∧ mode healthy)──► GREEN(Q)
```

- Phases come from the approaches, by axis: **NS** = {NORTH, SOUTH}, **EW** = {EAST, WEST}.
- Clearance times are guaranteed *as seen on the street*. When the controller ACKs the YELLOW/ALL_RED
  command, the step end moves to `ACK time + duration`, so a slow ACK never shortens the yellow.
- **ALL_RED → GREEN is gated**: the timer must have elapsed, no command may be pending, the controller must have
  confirmed all-red, the link must be ONLINE and the mode must not be DEGRADED/FAIL_SAFE. If any of these fail,
  the junction stays all-red.

### Scoring formula (AUTOMATIC mode)

```
score(P) = 10 · queue(P)
         + Σ priority(v)           over vehicles waiting on P's approaches
         + 0.5 · maxWaitSeconds(P)
         + 1000                    if starved: oldest vehicle has waited ≥ starvationMs (60 s) and P is not green

priority: EMERGENCY 50 · TRUCK 6 · FORKLIFT 4 · EMPLOYEE_VEHICLE 2
```

While phase P is green, the scheduler looks at the best *other* phase Q that has demand:
- never before `minGreenMs` (8 s);
- then switch if P has no demand, **or** Q is starved, **or** P has been green ≥ `maxGreenMs` (45 s), **or**
  `score(Q) > score(P) + 10` (hysteresis, so the phases don't flap).
- Ties go to phase order (NS first), so decisions are deterministic. With no demand anywhere, the current green
  stays (rest-in-green).
- Wait time uses the **server's** receive time; device timestamps are kept in the audit for reference.
- Scores are recomputed on every event, and at least once a second while another phase is waiting.

### Emergency preemption
- An `EMERGENCY` arrival puts the junction in EMERGENCY at once. If its phase is not green, the clearance starts
  **immediately, ignoring min-green**, but never skipping YELLOW → ALL_RED. Its phase then stays green until
  the vehicle's `VEHICLE_CLEARED` arrives.
- Several emergencies are served first come, first served. Safety valve: `emergencyMaxMs` (180 s) per vehicle,
  in case the clear event is lost.
- If the controller is DEGRADED/FAIL_SAFE, the emergency is **held at ALL_RED** (`EMERGENCY_HELD`). The engine
  can't trust the controller to show a green, and all-red stops cross-traffic for the emergency vehicle too.
  It is served as soon as the junction recovers.

### Manual override policy
| Situation | Policy |
|---|---|
| `MANUAL_GREEN_REQUEST` while AUTOMATIC/MANUAL and the junction is in a stable GREEN | Accepted (202). Mode MANUAL; a safe transition to the requested phase starts if needed, ignoring min-green. |
| Same phase requested again (retry, or a second operator agreeing) | Idempotent: 202 `refreshed`, the expiry is extended. `request_id` also dedups exact retries. |
| **Conflicting operator commands** (different phase while a clearance is running) | **Rejected 409 `TRANSITION_IN_PROGRESS`.** The first command wins; the second operator sees the rejection and can retry once the junction is stable. A new request in stable MANUAL is accepted (latest intent wins) and recorded with `supersedes` in the audit. |
| Request during EMERGENCY | Rejected 409 `EMERGENCY_ACTIVE`. |
| **EMERGENCY arriving during MANUAL** | Emergency wins: the manual override is cancelled (`MANUAL_CANCELLED`) and **not** restored afterwards; the junction returns to AUTOMATIC. The operator re-issues it if still needed. |
| Request while DEGRADED / FAIL_SAFE | Rejected 409 `CONTROLLER_UNSAFE`. |
| **Expiration** | `manualExpiryMs` (default 120 s, configurable per junction). On expiry → AUTOMATIC (`MANUAL_EXPIRED`). |
| `RETURN_TO_AUTOMATIC` | MANUAL → AUTOMATIC. During EMERGENCY: 409. In DEGRADED/FAIL_SAFE it is the **operator reset**: refused with 409 while the controller is OFFLINE; otherwise it re-sends the current safe picture, and green resumes only after the ACK. |

### Controller faults
- **ACK timeout** (`ackTimeoutMs`, 3 s) or **NACK** → DEGRADED. The manual override is cancelled, the junction
  heads for ALL_RED through the normal sequence, and the command is retried.
- **Recovery from DEGRADED** is automatic once an ACK confirms `actual == desired` with nothing pending.
- **3 consecutive failures**, or **OFFLINE** → FAIL_SAFE. Desired is held at ALL_RED and retries stop (no endless
  retry loop or audit spam). Coming back ONLINE re-sends the picture, but **FAIL_SAFE persists until an
  operator reset**.
- A **late ACK** for a superseded command still updates `actual` (the controller *is* showing that picture) but
  does not clear the newer pending command. ACKs older than the last applied one are ignored.

---

## 3. Crash Recovery Protocol

**What is persisted:** after every input, in one transaction, the full junction state (mode, step, active/next
phase, absolute step deadline, desired, last confirmed actual, queues with arrival times, per-vehicle sequence
numbers, emergencies, manual override with absolute expiry, controller pending/failure counters), the audit rows
and the idempotency key. SQLite runs in WAL mode with `synchronous = FULL`, so a committed transition survives a
power cut, not just a process crash. The audit log is protected by `BEFORE UPDATE/DELETE` triggers that abort.

**On boot** (`JunctionRegistry.boot()` → `RESYNC {reason: RESTART}` per junction):
1. Load the last committed state. Anything not committed never happened: the HTTP caller got no 2xx, so
   telemetry is safe to retry (and deduplicated if it did commit).
2. Clear the in-flight command. We can't know whether the controller executed it.
3. **Re-enter the current step from its beginning.** Killed mid-YELLOW → a full 5 s YELLOW again; killed
   mid-ALL_RED → a full 2 s ALL_RED. A crash can only *lengthen* a clearance, never shorten it. A stable GREEN
   keeps its timing.
4. Re-send the current desired picture as a new command. GREEN for the next phase still needs a **confirmed
   ALL_RED**, so the system can't move on until the controller has confirmed where it actually is.
5. Mode, emergencies and manual overrides are restored. Expiries are absolute timestamps, so an override that
   lapsed during the downtime expires on the first tick. FAIL_SAFE stays FAIL_SAFE.
6. A `SYSTEM_RECOVERY` audit row records what was recovered.

**Killed between the engine decision and the commit:** nothing was persisted and no command was sent (commands
go out only after the commit), so the system resumes from the previous consistent state.
**Killed after the commit, before the command was sent:** step 4 re-sends it.

Verified manually by killing the API process mid-operation (the console showed OFFLINE with the last known
state, then recovered automatically), and by `test/api.test.ts › crash recovery`. A real deployment would also
rely on the PLC's own hardware conflict monitor and flash-red fallback when it loses the supervisor; that is
outside this software.

---

## 4. Assumptions / Questions / Requirement Issues

| # | Topic | Decision / assumption |
|---|---|---|
| 1 | "NORTH+SOUTH and EAST+WEST must never be GREEN simultaneously" is ambiguous: no N+S together, or the two axes never together? | **Confirmed with the stakeholder:** axis phases. N+S share a green, E+W share a green, and the axes never overlap. Enforced in the stricter "no movement on the crossing axis" form. |
| 2 | The telemetry payload in the brief has no junction or direction | Added the required fields `junction_id` and `direction`. Without them a queue can't be attributed. |
| 3 | Scope of `sequence_no` | Ordered **per vehicle**: an event whose `sequence_no` is ≤ the last applied one for that `vehicle_id` is *stale* and ignored (202 `stale`). A CLEARED that arrives before its ARRIVED is recorded (202 `ignored`), the queue is not touched, and the late ARRIVED is then stale. The junction-wide highest sequence is tracked to flag out-of-order events in the audit. |
| 4 | Duplicate with the same `event_id` but a different body | Treated as a duplicate (first write wins) and audited as `EVENT_DUPLICATE`. |
| 5 | Response codes | 202 applied/ignored/stale, 200 duplicate, 400 malformed, 404 unknown junction, 409 rejected command, 422 unknown approach, 207 for batches (arrays of up to 100 events). |
| 6 | Controller ACK API | `POST /api/controller/ack {junction_id, response: ACK\|NACK\|DELAYED_ACK\|OFFLINE\|ONLINE, command_id?, delay_ms?}`. `command_id` defaults to the pending command. OFFLINE/ONLINE stand in for a real heartbeat. Auto-ACK (300 ms) is on by default so the demo runs by itself; turn it off to answer commands by hand. |
| 7 | Controller power-up state | Assumed ALL_RED. It is confirmed by the first ACK before any green anyway. |
| 8 | Emergency vehicle direction | Preempts the phase of the approach it arrives on. The UI has an "Emergency vehicle passed" button (sends its CLEARED). |
| 9 | Audit `mode` column | The mode **after** the input was applied. |
| 10 | Rest state with no demand | Rest-in-green on the current phase (fewer needless clearances). Rest-in-red would be a config flag. |
| 11 | Junction reconfiguration | `POST /api/junctions` creates; config is immutable after creation (changing timings mid-operation is a safety review item). |
| 12 | Clock skew | Wait times use the server's receive time; device timestamps are only for the audit. |
| 13 | Operator identity | `operator_id` is free text from the console. There is no authentication or authorisation (see next steps). |

---

## 5. Implementation Status & Next Steps

**Complete**
- Domain engine: invariants, clearance sequence, scoring with starvation protection, emergency preemption
  (queued, held when unsafe, time-boxed), manual override arbitration and expiry, desired/actual tracking,
  DEGRADED/FAIL_SAFE with bounded retries, crash resync.
- Idempotent telemetry ingestion (validation, dedup, out-of-order handling, non-negative queues, batch).
- Per-junction actor concurrency, version-guarded transactional persistence, append-only audit enforced in
  SQL, filterable history API (`type`, `direction`, `mode`, `source`, cursor paging).
- Dynamic junction creation, simulated controller (ACK/NACK/delayed/OFFLINE/auto-ACK).
- Operator console: live intersection (desired vs actual lamps, queues, mode, controller), SSE with polling
  fallback and a heartbeat watchdog, controls for every scenario, 1-click concurrent stress test, live
  filterable audit log, junction switcher + creation form, loading/disabled/busy states, offline and
  rejection banners.
- 34 automated tests, plus a manual end-to-end check (stress test, NACK/timeout → DEGRADED → FAIL_SAFE → reset,
  junction creation, backend kill/restart).

**Partial / known limitations**
- Single API process. The optimistic version check detects a second writer, but there is no leader election or
  distributed lock for running several instances against one database.
- The controller link is simulated through the API; there is no real heartbeat protocol.
- No frontend unit tests (behaviour verified manually in the browser).
- The junction list refreshes every 10 s instead of being pushed.

**Next**
1. MQTT transport (telemetry in, PLC commands out) behind the same `ControllerPort`, with heartbeats for link
   detection.
2. AuthN/AuthZ for operator commands (roles, signed operator ids) and an audit of who viewed or reset what.
3. PostgreSQL with row-level `SELECT … FOR UPDATE` or advisory locks for multi-instance deployments.
4. Configurable phase plans (protected turns, pedestrian/AGV-only phases) with a static conflict matrix.
5. Metrics (time in each mode, ACK latency, starvation events) and alerting on FAIL_SAFE.
6. Playwright tests for the console, including the stress-test scenario.

---

## 6. AI / Tool Usage

- **Claude Code (Anthropic Claude):** used as a pair programmer to analyse the brief, draft the UI mockups
  that were reviewed before building, and write the domain engine, persistence/runtime layers, the React
  console, the tests and this README. The ambiguous invariant (#1 in section 4) and the visual direction were
  decided by the human developer. Every safety rule is covered by automated tests, and the console was
  exercised end to end in a browser, including killing the backend.
- **Libraries:** Fastify, zod, better-sqlite3, React, Vite, Vitest.

---

### API summary

| Method | Path | Purpose |
|---|---|---|
| POST | `/api/telemetry/events` | Ingest `VEHICLE_ARRIVED` / `VEHICLE_CLEARED` (object or array ≤ 100) |
| GET | `/api/junctions` | List junctions |
| POST | `/api/junctions` | Create/configure a junction (`id`, `name`, `approaches`, `yellow_ms`, `all_red_ms`, …) |
| GET | `/api/junctions/:id` | Current state: desired/actual signals, queues, scores, mode, controller |
| POST | `/api/junctions/:id/commands` | `MANUAL_GREEN_REQUEST {direction \| phase}`, `RETURN_TO_AUTOMATIC`; optional `operator_id`, `request_id` |
| GET | `/api/junctions/:id/history` | Immutable audit log; `?type=A,B&direction=&mode=&source=&before_id=&limit=` |
| GET | `/api/junctions/:id/stream` | SSE: `snapshot` (on change and every 1 s), `audit` (new rows) |
| POST | `/api/controller/ack` | Simulate `ACK`, `NACK`, `DELAYED_ACK`, `OFFLINE`, `ONLINE` |
| PUT | `/api/controller/:junctionId/settings` | Simulator `auto_ack`, `latency_ms` |
| GET | `/api/health` | Liveness |

Errors always have the shape `{ "error": { "code": "…", "message": "…", "details"?: … } }`.
