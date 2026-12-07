/**
 * Junction state machine.
 *
 *   processInput(state, input, now) -> { state, audit, commands, outcome }
 *
 * A pure function of its arguments: it never reads the clock, never touches I/O
 * and never mutates the state it is given. The runtime layer (JunctionActor)
 * feeds inputs one at a time, persists the result atomically and dispatches the
 * controller commands. That separation is what makes the safety rules testable
 * without HTTP, a database or a browser.
 */
import { assertNoConflictingGreens, assertTransitionAllowed } from './invariants.js';
import { allRed, isAllRed, phaseOf, phasesFor, sameSignals, signalsFor } from './phases.js';
import { bestPhase, decideSwitch, scorePhases } from './scheduler.js';
import {
  DEFAULT_CONFIG,
  InvariantViolation,
  SAFETY_MIN_ALL_RED_MS,
  SAFETY_MIN_YELLOW_MS,
  type AuditDraft,
  type ControllerCommand,
  type EngineInput,
  type EngineResult,
  type JunctionConfig,
  type JunctionState,
  type Mode,
  type OperatorCommand,
  type Outcome,
  type PhaseId,
  type RejectCode,
  type Step,
  type TelemetryEvent,
} from './types.js';

/** After this many consecutive NACKs / timeouts, DEGRADED escalates to FAIL_SAFE. */
export const MAX_CONTROLLER_FAILURES = 3;
const MAX_TRACKED_VEHICLES = 5000;
const MAX_ADVANCE_ITERATIONS = 20;

interface Ctx {
  s: JunctionState;
  now: number;
  audit: AuditDraft[];
  commands: ControllerCommand[];
}

// ------------------------------------------------------------------ creation

export function validateConfig(config: JunctionConfig): string[] {
  const errors: string[] = [];
  if (config.yellowMs < SAFETY_MIN_YELLOW_MS) errors.push(`yellowMs must be ≥ ${SAFETY_MIN_YELLOW_MS}`);
  if (config.allRedMs < SAFETY_MIN_ALL_RED_MS) errors.push(`allRedMs must be ≥ ${SAFETY_MIN_ALL_RED_MS}`);
  if (new Set(config.approaches).size !== config.approaches.length) errors.push('approaches must be unique');
  if (phasesFor(config).length < 2) {
    errors.push('a junction needs at least one approach on each axis (NORTH/SOUTH and EAST/WEST)');
  }
  if (config.minGreenMs < 0 || config.maxGreenMs < config.minGreenMs) {
    errors.push('maxGreenMs must be ≥ minGreenMs ≥ 0');
  }
  if (config.ackTimeoutMs <= 0) errors.push('ackTimeoutMs must be > 0');
  if (config.manualExpiryMs <= 0) errors.push('manualExpiryMs must be > 0');
  return errors;
}

/** A new junction starts in ALL_RED; the first green needs a confirmed ALL_RED from the controller. */
export function createJunction(
  id: string,
  name: string,
  partial: Partial<JunctionConfig>,
  now: number,
): JunctionState {
  const config: JunctionConfig = { ...DEFAULT_CONFIG, ...partial };
  const errors = validateConfig(config);
  if (errors.length) throw new Error(errors.join('; '));
  const red = allRed(config);
  const queues: JunctionState['queues'] = {};
  for (const d of config.approaches) queues[d] = [];
  return {
    id,
    name,
    config,
    mode: 'AUTOMATIC',
    activePhase: null,
    step: 'ALL_RED',
    nextPhase: null,
    stepStartedAt: now,
    stepEndsAt: now + config.allRedMs,
    desired: red,
    // Assumption: a controller powers up in ALL_RED (it is confirmed by the first ACK anyway).
    actual: { ...red },
    queues,
    vehicleSeq: {},
    highestSeq: 0,
    emergencies: [],
    manual: null,
    controller: {
      link: 'ONLINE',
      pending: null,
      lastAckAt: null,
      lastAckedCommandId: null,
      failures: 0,
      commandSeq: 0,
      recent: [],
      lastAckedSeq: 0,
    },
    phaseLastGreenAt: {},
    version: 0,
    updatedAt: now,
  };
}

// ------------------------------------------------------------------ main entry

export function processInput(state: JunctionState, input: EngineInput, now: number): EngineResult {
  const ctx: Ctx = { s: structuredClone(state), now, audit: [], commands: [] };
  let outcome: Outcome;
  try {
    outcome = handle(ctx, input);
    advance(ctx);
  } catch (err) {
    if (!(err instanceof InvariantViolation)) throw err;
    // Defensive last resort: the engine is designed never to get here.
    outcome = { ok: false, code: 'CONTROLLER_UNSAFE', message: err.message };
    emergencyStop(ctx, err.message);
  }
  const changed = JSON.stringify(ctx.s) !== JSON.stringify(state);
  if (changed) {
    ctx.s.version = state.version + 1;
    ctx.s.updatedAt = now;
  }
  return { state: ctx.s, audit: ctx.audit, commands: ctx.commands, outcome };
}

function handle(ctx: Ctx, input: EngineInput): Outcome {
  switch (input.kind) {
    case 'TELEMETRY':
      return handleTelemetry(ctx, input.event);
    case 'OPERATOR_COMMAND':
      return handleOperator(ctx, input.command);
    case 'CONTROLLER_RESPONSE':
      return handleControllerResponse(ctx, input.commandId, input.result, input.reason);
    case 'CONTROLLER_LINK':
      return handleLink(ctx, input.link);
    case 'RESYNC':
      return handleResync(ctx, input.reason);
    case 'TICK':
      return { ok: true, status: 'tick' };
  }
}

// ------------------------------------------------------------------ telemetry

function handleTelemetry(ctx: Ctx, ev: TelemetryEvent): Outcome {
  const { s } = ctx;
  if (!s.config.approaches.includes(ev.direction)) {
    return { ok: false, code: 'UNKNOWN_DIRECTION', message: `${s.id} has no ${ev.direction} approach` };
  }
  const outOfOrder = ev.sequenceNo < s.highestSeq;
  s.highestSeq = Math.max(s.highestSeq, ev.sequenceNo);

  const lastSeq = s.vehicleSeq[ev.vehicleId];
  if (lastSeq !== undefined && ev.sequenceNo <= lastSeq) {
    audit(ctx, 'EVENT_STALE', 'telemetry', {
      eventId: ev.eventId,
      eventType: ev.eventType,
      vehicleId: ev.vehicleId,
      sequenceNo: ev.sequenceNo,
      lastAppliedSequenceNo: lastSeq,
    }, ev.direction);
    return { ok: true, status: 'stale', message: 'older than an already-applied event for this vehicle' };
  }
  trackVehicleSeq(s, ev.vehicleId, ev.sequenceNo);

  const located = findVehicle(s, ev.vehicleId);
  const base = {
    eventId: ev.eventId,
    vehicleId: ev.vehicleId,
    vehicleType: ev.vehicleType,
    sequenceNo: ev.sequenceNo,
    sourceTimestamp: new Date(ev.timestamp).toISOString(),
    outOfOrder,
  };

  if (ev.eventType === 'VEHICLE_ARRIVED') {
    if (located) {
      audit(ctx, 'ARRIVAL_IGNORED', 'telemetry', { ...base, reason: 'vehicle already queued' }, ev.direction);
      return { ok: true, status: 'ignored', message: 'vehicle already queued' };
    }
    const queue = (s.queues[ev.direction] ??= []);
    queue.push({
      vehicleId: ev.vehicleId,
      type: ev.vehicleType,
      // Wait time is measured with the server clock; device clocks may drift.
      arrivedAt: ctx.now,
      eventId: ev.eventId,
      sequenceNo: ev.sequenceNo,
    });
    audit(ctx, 'VEHICLE_ARRIVED', 'telemetry', { ...base, queueLength: queue.length }, ev.direction);
    if (ev.vehicleType === 'EMERGENCY') registerEmergency(ctx, ev);
    return { ok: true, status: 'applied' };
  }

  // VEHICLE_CLEARED
  if (!located) {
    // Out-of-order clear (or a clear for a vehicle we never saw). The queue is not
    // touched, so it can never go below zero; the recorded sequence number makes a
    // late ARRIVED for this vehicle stale.
    audit(ctx, 'CLEAR_WITHOUT_ARRIVAL', 'telemetry', base, ev.direction);
    return { ok: true, status: 'ignored', message: 'vehicle not in queue' };
  }
  const queue = s.queues[located.direction]!;
  queue.splice(located.index, 1);
  audit(ctx, 'VEHICLE_CLEARED', 'telemetry', { ...base, queueLength: queue.length }, located.direction);
  if (s.emergencies.some((e) => e.vehicleId === ev.vehicleId)) clearEmergency(ctx, ev.vehicleId, 'VEHICLE_CLEARED');
  return { ok: true, status: 'applied' };
}

function trackVehicleSeq(s: JunctionState, vehicleId: string, seq: number): void {
  delete s.vehicleSeq[vehicleId]; // re-insert so key order = recency
  s.vehicleSeq[vehicleId] = seq;
  const keys = Object.keys(s.vehicleSeq);
  for (let i = 0; i < keys.length - MAX_TRACKED_VEHICLES; i++) delete s.vehicleSeq[keys[i]!];
}

function findVehicle(s: JunctionState, vehicleId: string) {
  for (const d of s.config.approaches) {
    const index = (s.queues[d] ?? []).findIndex((v) => v.vehicleId === vehicleId);
    if (index >= 0) return { direction: d, index };
  }
  return null;
}

// ------------------------------------------------------------------ emergency

function registerEmergency(ctx: Ctx, ev: TelemetryEvent): void {
  const { s } = ctx;
  const phase = phaseOf(ev.direction);
  s.emergencies.push({ vehicleId: ev.vehicleId, direction: ev.direction, phase, since: ctx.now });
  audit(ctx, 'EMERGENCY_PREEMPTION_REQUESTED', 'engine', {
    vehicleId: ev.vehicleId,
    position: s.emergencies.length,
  }, ev.direction, phase);

  if (s.mode === 'DEGRADED' || s.mode === 'FAIL_SAFE') {
    // We cannot trust the controller to show green; ALL_RED is the safest picture
    // for an emergency vehicle too. Served once the junction recovers.
    audit(ctx, 'EMERGENCY_HELD', 'engine', { reason: `controller ${s.mode}` }, ev.direction, phase);
    return;
  }
  if (s.mode === 'MANUAL') {
    audit(ctx, 'MANUAL_CANCELLED', 'engine', { reason: 'EMERGENCY_PREEMPTION', operatorId: s.manual?.operatorId });
    s.manual = null;
  }
  setMode(ctx, 'EMERGENCY', 'emergency vehicle arrived');
}

function clearEmergency(ctx: Ctx, vehicleId: string, reason: string): void {
  const { s } = ctx;
  const e = s.emergencies.find((x) => x.vehicleId === vehicleId);
  s.emergencies = s.emergencies.filter((x) => x.vehicleId !== vehicleId);
  audit(ctx, 'EMERGENCY_CLEARED', 'engine', { vehicleId, reason }, e?.direction, e?.phase);
  if (s.mode === 'EMERGENCY' && s.emergencies.length === 0) {
    setMode(ctx, 'AUTOMATIC', 'no emergency vehicles left');
  }
}

// ------------------------------------------------------------------ operator commands

function handleOperator(ctx: Ctx, cmd: OperatorCommand): Outcome {
  const { s } = ctx;
  if (cmd.type === 'MANUAL_GREEN_REQUEST') {
    if (!phasesFor(s.config).some((p) => p.id === cmd.phase)) {
      return { ok: false, code: 'UNKNOWN_DIRECTION', message: `${s.id} has no ${cmd.phase} phase` };
    }
    if (s.mode === 'EMERGENCY') {
      return reject(ctx, cmd, 'EMERGENCY_ACTIVE', 'Emergency preemption is active; manual override refused');
    }
    if (s.mode === 'DEGRADED' || s.mode === 'FAIL_SAFE') {
      return reject(ctx, cmd, 'CONTROLLER_UNSAFE', `Junction is ${s.mode}; reset it before requesting green`);
    }
    if (s.mode === 'MANUAL' && s.manual?.phase === cmd.phase) {
      // Same intent again (retry / second operator agreeing): idempotent, refresh the expiry.
      s.manual = { ...s.manual, operatorId: cmd.operatorId, expiresAt: ctx.now + s.config.manualExpiryMs };
      audit(ctx, 'MANUAL_OVERRIDE_REFRESHED', 'operator', { operatorId: cmd.operatorId }, null, cmd.phase);
      return { ok: true, status: 'refreshed' };
    }
    if (s.step !== 'GREEN') {
      return reject(ctx, cmd, 'TRANSITION_IN_PROGRESS', `Clearance in progress (${s.step}); try again when it completes`);
    }
    const previous = s.manual;
    s.manual = {
      phase: cmd.phase,
      operatorId: cmd.operatorId,
      requestedAt: ctx.now,
      expiresAt: ctx.now + s.config.manualExpiryMs,
    };
    audit(ctx, 'MANUAL_OVERRIDE_ACCEPTED', 'operator', {
      operatorId: cmd.operatorId,
      expiresAt: new Date(s.manual.expiresAt).toISOString(),
      supersedes: previous ? { phase: previous.phase, operatorId: previous.operatorId } : null,
    }, null, cmd.phase);
    setMode(ctx, 'MANUAL', `operator ${cmd.operatorId}`);
    if (s.activePhase !== cmd.phase) startClearance(ctx, cmd.phase, 'MANUAL_OVERRIDE');
    return { ok: true, status: 'accepted' };
  }

  // RETURN_TO_AUTOMATIC
  switch (s.mode) {
    case 'AUTOMATIC':
      return { ok: true, status: 'noop', message: 'already AUTOMATIC' };
    case 'MANUAL':
      audit(ctx, 'MANUAL_RELEASED', 'operator', { operatorId: cmd.operatorId }, null, s.manual?.phase);
      s.manual = null;
      setMode(ctx, 'AUTOMATIC', `operator ${cmd.operatorId}`);
      return { ok: true, status: 'accepted' };
    case 'EMERGENCY':
      return reject(ctx, cmd, 'EMERGENCY_ACTIVE', 'Emergency preemption cannot be cancelled by an operator');
    case 'DEGRADED':
    case 'FAIL_SAFE': {
      if (s.controller.link === 'OFFLINE') {
        return reject(ctx, cmd, 'CONTROLLER_OFFLINE', 'Controller is offline; it must be back online before reset');
      }
      audit(ctx, 'OPERATOR_RESET', 'operator', { operatorId: cmd.operatorId, from: s.mode });
      s.controller.failures = 0;
      setMode(ctx, s.emergencies.length ? 'EMERGENCY' : 'AUTOMATIC', 'operator reset');
      // Re-confirm the current (safe) picture. Green still requires an ACKed ALL_RED.
      issueCommand(ctx, 'RESYNC');
      return { ok: true, status: 'accepted' };
    }
  }
}

function reject(ctx: Ctx, cmd: OperatorCommand, code: RejectCode, message: string): Outcome {
  audit(ctx, 'COMMAND_REJECTED', 'operator', {
    command: cmd.type,
    phase: cmd.type === 'MANUAL_GREEN_REQUEST' ? cmd.phase : undefined,
    operatorId: cmd.operatorId,
    code,
    message,
  });
  return { ok: false, code, message };
}

// ------------------------------------------------------------------ controller

function handleControllerResponse(ctx: Ctx, commandId: string, result: 'ACK' | 'NACK', reason?: string): Outcome {
  const { s } = ctx;
  const c = s.controller;
  const known = c.recent.find((r) => r.commandId === commandId);
  if (!known) {
    audit(ctx, 'CONTROLLER_RESPONSE_UNKNOWN', 'controller', { commandId, result });
    return { ok: false, code: 'NO_PENDING_COMMAND', message: `unknown command ${commandId}` };
  }
  const isPending = c.pending?.commandId === commandId;

  if (result === 'NACK') {
    if (!isPending) {
      audit(ctx, 'CONTROLLER_LATE_NACK', 'controller', { commandId, reason });
      return { ok: true, status: 'ignored', message: 'NACK for a superseded command' };
    }
    c.pending = null;
    c.failures += 1;
    audit(ctx, 'CONTROLLER_NACK', 'controller', { commandId, reason: reason ?? 'unspecified', failures: c.failures });
    enterDegraded(ctx, 'CONTROLLER_NACK');
    return { ok: true, status: 'nack-recorded' };
  }

  // ACK: the controller is physically showing this command's picture.
  if (known.seq <= c.lastAckedSeq) {
    audit(ctx, 'CONTROLLER_ACK_STALE', 'controller', { commandId });
    return { ok: true, status: 'ignored', message: 'older than the last acknowledged command' };
  }
  assertNoConflictingGreens(known.signals);
  s.actual = { ...known.signals };
  c.lastAckedSeq = known.seq;
  c.lastAckedCommandId = commandId;
  c.lastAckAt = ctx.now;
  const latencyMs = c.pending && isPending ? ctx.now - c.pending.sentAt : null;
  if (isPending) {
    c.pending = null;
    c.failures = 0;
    audit(ctx, 'CONTROLLER_ACK', 'controller', { commandId, latencyMs, actual: s.actual });
  } else {
    audit(ctx, 'CONTROLLER_LATE_ACK', 'controller', { commandId, actual: s.actual, note: 'superseded command; actual updated' });
  }

  // Clearance intervals are guaranteed as *seen on the street*: they run from the ACK.
  if (sameSignals(s.actual, s.desired) && s.stepEndsAt !== null) {
    const duration = s.step === 'YELLOW' ? s.config.yellowMs : s.config.allRedMs;
    s.stepEndsAt = Math.max(s.stepEndsAt, ctx.now + duration);
  }

  if (s.mode === 'DEGRADED' && !c.pending && sameSignals(s.actual, s.desired)) {
    audit(ctx, 'DEGRADED_RECOVERED', 'engine', { actual: s.actual });
    setMode(ctx, s.emergencies.length ? 'EMERGENCY' : 'AUTOMATIC', 'controller confirmed desired state');
  }
  return { ok: true, status: isPending ? 'acked' : 'late-ack' };
}

function handleLink(ctx: Ctx, link: 'ONLINE' | 'OFFLINE'): Outcome {
  const { s } = ctx;
  if (s.controller.link === link) return { ok: true, status: 'noop' };
  s.controller.link = link;
  if (link === 'OFFLINE') {
    s.controller.pending = null;
    audit(ctx, 'CONTROLLER_OFFLINE', 'controller', {});
    enterFailSafe(ctx, 'CONTROLLER_OFFLINE');
  } else {
    audit(ctx, 'CONTROLLER_ONLINE', 'controller', { note: 'FAIL_SAFE persists until operator reset' });
    issueCommand(ctx, 'RESYNC');
  }
  return { ok: true, status: link.toLowerCase() };
}

function enterDegraded(ctx: Ctx, reason: string): void {
  const { s } = ctx;
  if (s.controller.failures >= MAX_CONTROLLER_FAILURES) {
    enterFailSafe(ctx, `${reason} x${s.controller.failures}`);
    return;
  }
  if (s.mode !== 'FAIL_SAFE' && s.mode !== 'DEGRADED') {
    if (s.manual) {
      audit(ctx, 'MANUAL_CANCELLED', 'engine', { reason, operatorId: s.manual.operatorId });
      s.manual = null;
    }
    setMode(ctx, 'DEGRADED', reason);
  }
  driveToSafeState(ctx);
}

function enterFailSafe(ctx: Ctx, reason: string): void {
  const { s } = ctx;
  if (s.manual) {
    audit(ctx, 'MANUAL_CANCELLED', 'engine', { reason, operatorId: s.manual.operatorId });
    s.manual = null;
  }
  if (s.mode === 'FAIL_SAFE') {
    // Already failed safe: no endless retry loop. The clearance (if any) keeps
    // running; the controller coming ONLINE or an operator reset re-sends.
    audit(ctx, 'FAIL_SAFE_HOLD', 'engine', { reason });
    return;
  }
  setMode(ctx, 'FAIL_SAFE', reason);
  driveToSafeState(ctx);
}

/** Head for ALL_RED through the normal clearance sequence, retrying the command. */
function driveToSafeState(ctx: Ctx): void {
  const { s } = ctx;
  s.nextPhase = null;
  if (s.step === 'GREEN') startClearance(ctx, null, 'SAFE_STATE');
  else issueCommand(ctx, 'RETRY');
}

/** Only used if an invariant check throws. Cuts straight to ALL_RED. */
function emergencyStop(ctx: Ctx, message: string): void {
  const { s } = ctx;
  audit(ctx, 'INVARIANT_VIOLATION', 'engine', { message });
  s.mode = 'FAIL_SAFE';
  s.manual = null;
  s.step = 'ALL_RED';
  s.activePhase = null;
  s.nextPhase = null;
  s.stepStartedAt = ctx.now;
  s.stepEndsAt = ctx.now + s.config.allRedMs;
  s.desired = allRed(s.config);
  issueCommand(ctx, 'EMERGENCY_STOP');
}

function issueCommand(ctx: Ctx, reason: string): void {
  const { s } = ctx;
  const c = s.controller;
  if (c.link === 'OFFLINE') {
    c.pending = null;
    return;
  }
  c.commandSeq += 1;
  const commandId = `${s.id}-${String(c.commandSeq).padStart(6, '0')}`;
  const signals = { ...s.desired };
  c.pending = { commandId, signals, sentAt: ctx.now, timeoutAt: ctx.now + s.config.ackTimeoutMs };
  c.recent = [...c.recent, { commandId, seq: c.commandSeq, signals }].slice(-10);
  ctx.commands.push({ junctionId: s.id, commandId, signals });
  audit(ctx, 'COMMAND_SENT', 'engine', { commandId, signals, reason });
}

// ------------------------------------------------------------------ resync / recovery

function handleResync(ctx: Ctx, reason: 'CREATED' | 'RESTART'): Outcome {
  const { s } = ctx;
  if (reason === 'CREATED') {
    audit(ctx, 'JUNCTION_CREATED', 'system', { name: s.name, config: s.config });
  } else {
    audit(ctx, 'SYSTEM_RECOVERY', 'system', {
      recoveredStep: s.step,
      activePhase: s.activePhase,
      mode: s.mode,
      hadPendingCommand: s.controller.pending?.commandId ?? null,
    });
    // We cannot know whether the last command executed. Re-enter the current
    // step from its beginning so no clearance interval is ever shortened by a
    // crash, and re-send the picture; GREEN still needs an ACKed ALL_RED.
    s.controller.pending = null;
    if (s.step !== 'GREEN') {
      s.stepStartedAt = ctx.now;
      s.stepEndsAt = ctx.now + (s.step === 'YELLOW' ? s.config.yellowMs : s.config.allRedMs);
    }
  }
  issueCommand(ctx, reason);
  return { ok: true, status: 'resynced' };
}

// ------------------------------------------------------------------ the step machine

function setMode(ctx: Ctx, mode: Mode, reason: string): void {
  if (ctx.s.mode === mode) return;
  audit(ctx, 'MODE_CHANGED', 'engine', { from: ctx.s.mode, to: mode, reason });
  ctx.s.mode = mode;
}

function enterStep(ctx: Ctx, step: Step, activePhase: PhaseId | null, nextPhase: PhaseId | null, reason: string): void {
  const { s } = ctx;
  const desired = signalsFor(s.config, activePhase, step);
  assertTransitionAllowed(s.desired, desired);
  assertNoConflictingGreens(desired);
  s.step = step;
  s.activePhase = activePhase;
  s.nextPhase = nextPhase;
  s.stepStartedAt = ctx.now;
  s.stepEndsAt = step === 'YELLOW' ? ctx.now + s.config.yellowMs : step === 'ALL_RED' ? ctx.now + s.config.allRedMs : null;
  if (step === 'GREEN' && activePhase) s.phaseLastGreenAt[activePhase] = ctx.now;
  s.desired = desired;
  audit(ctx, 'SIGNAL_STEP', 'engine', { step, desired, nextPhase, reason }, null, activePhase ?? nextPhase);
  issueCommand(ctx, `STEP_${step}`);
}

/** From a stable GREEN: GREEN → YELLOW (then ALL_RED → target). Elsewhere: just retarget. */
function startClearance(ctx: Ctx, target: PhaseId | null, reason: string): void {
  const { s } = ctx;
  if (s.step === 'GREEN' && s.activePhase !== null) {
    enterStep(ctx, 'YELLOW', s.activePhase, target, reason);
  } else {
    s.nextPhase = target;
  }
}

/** Phase the junction should be serving right now, given its mode. */
function wantedPhase(ctx: Ctx): PhaseId | null {
  const { s } = ctx;
  if (s.mode === 'EMERGENCY') return s.emergencies[0]?.phase ?? null;
  if (s.mode === 'MANUAL') return s.manual?.phase ?? null;
  return null;
}

function canGoGreen(s: JunctionState): boolean {
  return (
    s.mode !== 'DEGRADED' &&
    s.mode !== 'FAIL_SAFE' &&
    s.controller.link === 'ONLINE' &&
    s.controller.pending === null &&
    isAllRed(s.actual) &&
    isAllRed(s.desired)
  );
}

/** Apply every timer and scheduling rule that is due at ctx.now, until nothing changes. */
function advance(ctx: Ctx): void {
  const { s } = ctx;
  for (let i = 0; i < MAX_ADVANCE_ITERATIONS; i++) {
    const now = ctx.now;
    const c = s.controller;

    if (c.pending && now >= c.pending.timeoutAt) {
      const timedOut = c.pending;
      c.pending = null;
      c.failures += 1;
      audit(ctx, 'CONTROLLER_TIMEOUT', 'controller', {
        commandId: timedOut.commandId,
        waitedMs: now - timedOut.sentAt,
        failures: c.failures,
      });
      enterDegraded(ctx, 'ACK_TIMEOUT');
      continue;
    }

    if (s.manual && now >= s.manual.expiresAt) {
      audit(ctx, 'MANUAL_EXPIRED', 'engine', { operatorId: s.manual.operatorId }, null, s.manual.phase);
      s.manual = null;
      if (s.mode === 'MANUAL') setMode(ctx, 'AUTOMATIC', 'manual override expired');
      continue;
    }

    const head = s.emergencies[0];
    if (head && now - head.since >= s.config.emergencyMaxMs) {
      audit(ctx, 'EMERGENCY_TIMEOUT', 'engine', { vehicleId: head.vehicleId, heldMs: now - head.since }, head.direction, head.phase);
      clearEmergency(ctx, head.vehicleId, 'EMERGENCY_TIMEOUT');
      continue;
    }

    if (s.step === 'YELLOW' && s.stepEndsAt !== null && now >= s.stepEndsAt) {
      enterStep(ctx, 'ALL_RED', null, s.nextPhase, 'YELLOW_ELAPSED');
      continue;
    }

    if (s.step === 'ALL_RED' && s.stepEndsAt !== null && now >= s.stepEndsAt && canGoGreen(s)) {
      const target =
        wantedPhase(ctx) ??
        s.nextPhase ??
        bestPhase(scorePhases(s, now))?.phase ??
        phasesFor(s.config)[0]!.id;
      enterStep(ctx, 'GREEN', target, null, s.mode === 'EMERGENCY' ? 'EMERGENCY_PREEMPTION' : 'ALL_RED_ELAPSED');
      continue;
    }

    if (s.step === 'GREEN') {
      if (s.mode === 'DEGRADED' || s.mode === 'FAIL_SAFE') {
        startClearance(ctx, null, 'SAFE_STATE');
        continue;
      }
      const wanted = wantedPhase(ctx);
      if (wanted && wanted !== s.activePhase) {
        // Emergency / manual: ignore min-green, but never skip the clearance sequence.
        startClearance(ctx, wanted, s.mode === 'EMERGENCY' ? 'EMERGENCY_PREEMPTION' : 'MANUAL_OVERRIDE');
        continue;
      }
      if (s.mode === 'AUTOMATIC') {
        const decision = decideSwitch(s, now);
        if (decision) {
          audit(ctx, 'PHASE_SELECTED', 'scheduler', { reason: decision.reason, scores: decision.scores }, null, decision.to);
          startClearance(ctx, decision.to, decision.reason);
          continue;
        }
      }
    }
    return;
  }
}

/** When the runtime must call process(TICK) next, or null if only an external input can change anything. */
export function nextDeadline(s: JunctionState, now: number): number | null {
  const candidates: number[] = [];
  if (s.controller.pending) candidates.push(s.controller.pending.timeoutAt);
  if (s.manual) candidates.push(s.manual.expiresAt);
  if (s.emergencies[0]) candidates.push(s.emergencies[0].since + s.config.emergencyMaxMs);
  if (s.step === 'YELLOW' && s.stepEndsAt !== null) candidates.push(s.stepEndsAt);
  // ALL_RED only ends on its timer when green is allowed; otherwise an ACK/reset input wakes us.
  if (s.step === 'ALL_RED' && s.stepEndsAt !== null && canGoGreen(s)) candidates.push(s.stepEndsAt);
  if (s.step === 'GREEN' && s.mode === 'AUTOMATIC') {
    const minGreenAt = s.stepStartedAt + s.config.minGreenMs;
    const othersWaiting = scorePhases(s, now).some((p) => p.phase !== s.activePhase && p.queue > 0);
    if (othersWaiting) {
      // Scores grow with waiting time, so re-evaluate at least once a second.
      candidates.push(Math.max(minGreenAt, now + 1000));
      candidates.push(s.stepStartedAt + s.config.maxGreenMs);
    }
  }
  const future = candidates.filter((t) => t > now);
  if (future.length === 0) return null;
  return Math.min(...future);
}

function audit(
  ctx: Ctx,
  type: string,
  source: AuditDraft['source'],
  detail: Record<string, unknown>,
  direction?: AuditDraft['direction'],
  phase?: AuditDraft['phase'],
): void {
  ctx.audit.push({ type, source, detail, direction: direction ?? null, phase: phase ?? null });
}
