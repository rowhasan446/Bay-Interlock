import { describe, expect, it } from 'vitest';
import {
  assertNoConflictingGreens,
  assertTransitionAllowed,
  createJunction,
  InvariantViolation,
  processInput,
  scorePhases,
} from '../src/domain/index.js';
import { Harness } from './harness.js';

describe('safety invariants', () => {
  it('rejects conflicting greens', () => {
    expect(() => assertNoConflictingGreens({ NORTH: 'GREEN', EAST: 'GREEN' })).toThrow(InvariantViolation);
    expect(() => assertNoConflictingGreens({ NORTH: 'YELLOW', WEST: 'GREEN' })).toThrow(InvariantViolation);
    expect(() => assertNoConflictingGreens({ NORTH: 'GREEN', SOUTH: 'GREEN', EAST: 'RED', WEST: 'RED' })).not.toThrow();
  });

  it('forbids GREEN → GREEN and skipping the clearance sequence', () => {
    const nsGreen = { NORTH: 'GREEN', SOUTH: 'GREEN', EAST: 'RED', WEST: 'RED' } as const;
    const ewGreen = { NORTH: 'RED', SOUTH: 'RED', EAST: 'GREEN', WEST: 'GREEN' } as const;
    const nsYellow = { NORTH: 'YELLOW', SOUTH: 'YELLOW', EAST: 'RED', WEST: 'RED' } as const;
    const allRed = { NORTH: 'RED', SOUTH: 'RED', EAST: 'RED', WEST: 'RED' } as const;
    expect(() => assertTransitionAllowed(nsGreen, ewGreen)).toThrow(InvariantViolation);
    expect(() => assertTransitionAllowed(nsGreen, allRed)).toThrow(InvariantViolation);
    expect(() => assertTransitionAllowed(nsYellow, ewGreen)).toThrow(InvariantViolation);
    expect(() => assertTransitionAllowed(nsYellow, nsGreen)).toThrow(InvariantViolation);
    expect(() => assertTransitionAllowed(nsGreen, nsYellow)).not.toThrow();
    expect(() => assertTransitionAllowed(nsYellow, allRed)).not.toThrow();
    expect(() => assertTransitionAllowed(allRed, ewGreen)).not.toThrow();
  });

  it('refuses unsafe clearance timings at configuration time', () => {
    expect(() => createJunction('X', 'X', { yellowMs: 3000 }, 0)).toThrow(/yellowMs/);
    expect(() => createJunction('X', 'X', { allRedMs: 500 }, 0)).toThrow(/allRedMs/);
    expect(() => createJunction('X', 'X', { approaches: ['NORTH', 'SOUTH'] }, 0)).toThrow(/each axis/);
  });

  it('is pure: never mutates the input state', () => {
    const s = createJunction('JA', 'A', {}, 0);
    const before = JSON.stringify(s);
    processInput(s, { kind: 'RESYNC', reason: 'CREATED' }, 10);
    expect(JSON.stringify(s)).toBe(before);
  });
});

describe('startup and clearance sequence', () => {
  it('starts ALL_RED and only goes green after the controller confirmed ALL_RED', () => {
    const h = new Harness();
    h.autoAck = false;
    h.inbox = [];
    // Re-send without ACK: green must not start even after the all-red time.
    h.state = { ...h.state, controller: { ...h.state.controller, pending: null } };
    h.run({ kind: 'RESYNC', reason: 'RESTART' });
    h.advance(2500);
    expect(h.greenOn()).toBeNull();
    h.ackAll();
    h.advance(2100);
    expect(h.greenOn()).toBe('NORTH+SOUTH');
  });

  it('switches phases via GREEN → YELLOW (5s) → ALL_RED (2s) → GREEN', () => {
    const h = new Harness();
    h.advance(2000);
    expect(h.greenOn()).toBe('NORTH+SOUTH');
    h.arrive('EAST', 'f1');
    h.advance(8000); // min green
    expect(h.state.step).toBe('YELLOW');
    const yellowAt = h.state.stepStartedAt;
    expect(h.state.desired).toMatchObject({ NORTH: 'YELLOW', SOUTH: 'YELLOW', EAST: 'RED', WEST: 'RED' });
    h.advance(4999);
    expect(h.state.step).toBe('YELLOW');
    h.advance(1);
    expect(h.state.step).toBe('ALL_RED');
    expect(h.now - yellowAt).toBe(5000);
    h.advance(1999);
    expect(h.greenOn()).toBeNull();
    h.advance(1);
    expect(h.greenOn()).toBe('EAST+WEST');
  });
});

describe('telemetry ingestion', () => {
  it('ignores stale (out-of-order) events per vehicle and never goes below zero', () => {
    const h = new Harness();
    // CLEARED arrives before ARRIVED (seq 11 before seq 10).
    const clear = h.clear('NORTH', 'v1', 'TRUCK', 11);
    expect(clear.outcome).toMatchObject({ ok: true, status: 'ignored' });
    expect(h.state.queues.NORTH).toHaveLength(0);
    const lateArrive = h.arrive('NORTH', 'v1', 'TRUCK', 10);
    expect(lateArrive.outcome).toMatchObject({ ok: true, status: 'stale' });
    expect(h.state.queues.NORTH).toHaveLength(0);
    expect(h.types()).toContain('CLEAR_WITHOUT_ARRIVAL');
    expect(h.types()).toContain('EVENT_STALE');
  });

  it('applies in-order arrival/clear and ignores a second arrival of a queued vehicle', () => {
    const h = new Harness();
    h.arrive('WEST', 'v2', 'FORKLIFT', 20);
    expect(h.arrive('WEST', 'v2', 'FORKLIFT', 21).outcome).toMatchObject({ status: 'ignored' });
    expect(h.state.queues.WEST).toHaveLength(1);
    h.clear('WEST', 'v2', 'FORKLIFT', 22);
    expect(h.state.queues.WEST).toHaveLength(0);
    expect(h.clear('WEST', 'v2', 'FORKLIFT', 23).outcome).toMatchObject({ status: 'ignored' });
    expect(h.state.queues.WEST).toHaveLength(0);
  });

  it('rejects a direction the junction does not have', () => {
    const h = new Harness({ approaches: ['NORTH', 'SOUTH', 'EAST'] });
    expect(h.arrive('WEST', 'v1').outcome).toMatchObject({ ok: false, code: 'UNKNOWN_DIRECTION' });
  });
});

describe('scheduling', () => {
  it('scores queue + priority + wait time + starvation', () => {
    const h = new Harness();
    h.advance(2000); // NS green
    h.arrive('EAST', 't1', 'TRUCK');
    h.arrive('EAST', 'f1', 'FORKLIFT');
    h.now += 10_000;
    const ew = scorePhases(h.state, h.now).find((p) => p.phase === 'EW')!;
    // 10*2 + (6+4) + 0.5*10 = 35
    expect(ew).toMatchObject({ queue: 2, priority: 10, maxWaitS: 10, starved: false, score: 35 });
  });

  it('starvation protection eventually serves a low-demand phase', () => {
    const h = new Harness({ maxGreenMs: 600_000 });
    h.advance(2000); // NS green
    h.arrive('EAST', 'lonely', 'EMPLOYEE_VEHICLE');
    // Heavy, constantly refreshed NS demand outscores EW on queue/priority...
    for (let i = 0; i < 30; i++) h.arrive('NORTH', `n${i}`, 'TRUCK');
    h.advance(59_000);
    expect(h.greenOn()).toBe('NORTH+SOUTH');
    // ...until the EW vehicle has waited starvationMs (60 s).
    h.advance(1_000 + 5_000 + 2_000);
    expect(h.greenOn()).toBe('EAST+WEST');
    expect(h.audit.some((a) => a.type === 'PHASE_SELECTED' && a.detail.reason === 'STARVATION')).toBe(true);
  });
});

describe('emergency preemption', () => {
  it('preempts immediately (ignoring min-green) but never skips YELLOW/ALL_RED', () => {
    const h = new Harness();
    h.advance(2000);
    expect(h.greenOn()).toBe('NORTH+SOUTH');
    h.advance(1000); // well inside min-green
    h.arrive('EAST', 'amb1', 'EMERGENCY');
    expect(h.state.mode).toBe('EMERGENCY');
    expect(h.state.step).toBe('YELLOW');
    h.advance(5000);
    expect(h.state.step).toBe('ALL_RED');
    h.advance(2000);
    expect(h.greenOn()).toBe('EAST+WEST');
    // Holds green while the emergency vehicle is present, even with NS demand.
    for (let i = 0; i < 10; i++) h.arrive('NORTH', `n${i}`, 'TRUCK');
    h.advance(60_000);
    expect(h.greenOn()).toBe('EAST+WEST');
    h.clear('EAST', 'amb1', 'EMERGENCY');
    expect(h.state.mode).toBe('AUTOMATIC');
  });

  it('cancels a manual override and refuses new ones while active', () => {
    const h = new Harness();
    h.advance(2000);
    expect(h.manualGreen('NS').outcome).toMatchObject({ ok: true });
    expect(h.state.mode).toBe('MANUAL');
    h.arrive('WEST', 'amb', 'EMERGENCY');
    expect(h.state.mode).toBe('EMERGENCY');
    expect(h.state.manual).toBeNull();
    expect(h.types()).toContain('MANUAL_CANCELLED');
    h.advance(7000);
    expect(h.manualGreen('NS').outcome).toMatchObject({ ok: false, code: 'EMERGENCY_ACTIVE' });
    expect(h.returnToAuto().outcome).toMatchObject({ ok: false, code: 'EMERGENCY_ACTIVE' });
  });

  it('holds an emergency at ALL_RED when the controller is degraded', () => {
    const h = new Harness();
    h.advance(2000);
    h.run({ kind: 'CONTROLLER_LINK', link: 'OFFLINE' });
    h.arrive('EAST', 'amb', 'EMERGENCY');
    expect(h.state.mode).toBe('FAIL_SAFE');
    expect(h.types()).toContain('EMERGENCY_HELD');
    h.advance(10_000);
    expect(h.greenOn()).toBeNull();
  });
});

describe('manual override arbitration', () => {
  it('rejects a conflicting request while a clearance is running', () => {
    const h = new Harness();
    h.advance(2000); // NS green
    expect(h.manualGreen('EW', 'alice').outcome).toMatchObject({ ok: true, status: 'accepted' });
    expect(h.state.step).toBe('YELLOW');
    expect(h.manualGreen('NS', 'bob').outcome).toMatchObject({ ok: false, code: 'TRANSITION_IN_PROGRESS' });
    expect(h.manualGreen('EW', 'carol').outcome).toMatchObject({ ok: true, status: 'refreshed' });
    h.advance(7000);
    expect(h.greenOn()).toBe('EAST+WEST');
    expect(h.state.manual?.phase).toBe('EW');
  });

  it('expires back to AUTOMATIC', () => {
    const h = new Harness({ manualExpiryMs: 30_000 });
    h.advance(2000);
    h.manualGreen('NS');
    h.advance(29_999);
    expect(h.state.mode).toBe('MANUAL');
    h.advance(1);
    expect(h.state.mode).toBe('AUTOMATIC');
    expect(h.types()).toContain('MANUAL_EXPIRED');
  });

  it('RETURN_TO_AUTOMATIC releases manual', () => {
    const h = new Harness();
    h.advance(2000);
    h.manualGreen('NS');
    expect(h.returnToAuto().outcome).toMatchObject({ ok: true, status: 'accepted' });
    expect(h.state.mode).toBe('AUTOMATIC');
  });
});

describe('desired vs actual / controller faults', () => {
  it('tracks desired and actual separately until ACK', () => {
    const h = new Harness();
    h.advance(2000);
    h.autoAck = false;
    h.arrive('EAST', 'f1');
    h.advance(8000);
    expect(h.state.desired.NORTH).toBe('YELLOW');
    expect(h.state.actual.NORTH).toBe('GREEN');
    h.ackAll();
    expect(h.state.actual.NORTH).toBe('YELLOW');
  });

  it('enters DEGRADED on ACK timeout, drives to ALL_RED and recovers on ACK', () => {
    const h = new Harness();
    h.advance(2000);
    h.autoAck = false;
    h.arrive('EAST', 'f1');
    h.advance(8000); // YELLOW command sent, never ACKed
    h.advance(3000);
    expect(h.state.mode).toBe('DEGRADED');
    expect(h.types()).toContain('CONTROLLER_TIMEOUT');
    h.advance(2500);
    expect(h.greenOn()).toBeNull(); // no green while degraded
    h.autoAck = true;
    h.ackAll();
    expect(h.state.mode).toBe('AUTOMATIC');
    h.advance(2000);
    expect(h.greenOn()).toBe('EAST+WEST');
  });

  it('escalates to FAIL_SAFE when timeouts keep repeating, without retrying forever', () => {
    const h = new Harness();
    h.advance(2000);
    h.autoAck = false;
    h.arrive('EAST', 'f1');
    h.advance(8000 + 30_000);
    expect(h.state.mode).toBe('FAIL_SAFE');
    expect(h.greenOn()).toBeNull();
    const sent = h.types().filter((t) => t === 'COMMAND_SENT').length;
    h.advance(60_000);
    expect(h.types().filter((t) => t === 'COMMAND_SENT').length).toBe(sent);
  });

  it('enters DEGRADED on NACK and FAIL_SAFE after repeated failures', () => {
    const h = new Harness();
    h.advance(2000);
    h.autoAck = false;
    h.arrive('EAST', 'f1');
    h.advance(8000);
    const nack = () => h.run({ kind: 'CONTROLLER_RESPONSE', commandId: h.inbox.pop()!, result: 'NACK' });
    nack();
    expect(h.state.mode).toBe('DEGRADED');
    nack();
    nack();
    expect(h.state.mode).toBe('FAIL_SAFE');
  });

  it('FAIL_SAFE on OFFLINE; reset requires the controller back online', () => {
    const h = new Harness();
    h.advance(2000);
    h.run({ kind: 'CONTROLLER_LINK', link: 'OFFLINE' });
    expect(h.state.mode).toBe('FAIL_SAFE');
    h.advance(10_000);
    expect(h.state.desired).toMatchObject({ NORTH: 'RED', SOUTH: 'RED', EAST: 'RED', WEST: 'RED' });
    expect(h.returnToAuto().outcome).toMatchObject({ ok: false, code: 'CONTROLLER_OFFLINE' });
    h.run({ kind: 'CONTROLLER_LINK', link: 'ONLINE' });
    expect(h.state.mode).toBe('FAIL_SAFE');
    expect(h.returnToAuto().outcome).toMatchObject({ ok: true });
    h.arrive('EAST', 'f1');
    h.advance(2000);
    expect(h.greenOn()).not.toBeNull();
  });

  it('a late ACK of a superseded command updates actual but does not clear the current pending command', () => {
    const h = new Harness();
    h.advance(2000);
    h.autoAck = false;
    h.arrive('EAST', 'f1');
    h.advance(8000); // YELLOW sent
    const yellowCmd = h.inbox.shift()!;
    h.advance(3000); // timeout -> DEGRADED, retry sent
    expect(h.state.controller.pending).not.toBeNull();
    h.run({ kind: 'CONTROLLER_RESPONSE', commandId: yellowCmd, result: 'ACK' });
    expect(h.types()).toContain('CONTROLLER_LATE_ACK');
    expect(h.state.actual.NORTH).toBe('YELLOW');
  });
});

describe('crash recovery', () => {
  it('restarts a YELLOW interrupted by a crash from the beginning', () => {
    const h = new Harness();
    h.advance(2000);
    h.arrive('EAST', 'f1');
    h.advance(8000 + 4000); // 4 s into YELLOW
    expect(h.state.step).toBe('YELLOW');
    // "crash": persisted state reloaded 30 s later
    h.now += 30_000;
    h.run({ kind: 'RESYNC', reason: 'RESTART' });
    expect(h.state.step).toBe('YELLOW');
    expect(h.state.stepEndsAt! - h.now).toBe(5000);
    h.advance(4999);
    expect(h.state.step).toBe('YELLOW');
    h.advance(1 + 2000);
    expect(h.greenOn()).toBe('EAST+WEST');
  });
});

describe('randomised invariant check', () => {
  it('never violates an invariant under random inputs', () => {
    const dirs = ['NORTH', 'SOUTH', 'EAST', 'WEST'] as const;
    const types = ['EMERGENCY', 'TRUCK', 'FORKLIFT', 'EMPLOYEE_VEHICLE'] as const;
    let seed = 42;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
    const pick = <T,>(xs: readonly T[]) => xs[Math.floor(rnd() * xs.length)]!;
    for (let run = 0; run < 20; run++) {
      const h = new Harness();
      for (let i = 0; i < 400; i++) {
        const r = rnd();
        h.autoAck = rnd() > 0.1;
        if (r < 0.35) h.arrive(pick(dirs), `v${Math.floor(rnd() * 40)}`, rnd() < 0.05 ? 'EMERGENCY' : pick(types.slice(1)));
        else if (r < 0.6) h.clear(pick(dirs), `v${Math.floor(rnd() * 40)}`, pick(types));
        else if (r < 0.65) h.manualGreen(pick(['NS', 'EW'] as const));
        else if (r < 0.68) h.returnToAuto();
        else if (r < 0.7) h.run({ kind: 'CONTROLLER_LINK', link: rnd() < 0.5 ? 'OFFLINE' : 'ONLINE' });
        else if (r < 0.72 && h.inbox.length) h.run({ kind: 'CONTROLLER_RESPONSE', commandId: h.inbox.pop()!, result: 'NACK' });
        else if (r < 0.74) h.run({ kind: 'RESYNC', reason: 'RESTART' });
        else h.advance(Math.floor(rnd() * 6000));
      }
      // Harness.run already asserted invariants after every input.
      expect(h.audit.some((a) => a.type === 'INVARIANT_VIOLATION')).toBe(false);
    }
  });
});
