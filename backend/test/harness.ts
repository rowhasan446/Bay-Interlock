import {
  assertNoConflictingGreens,
  assertTransitionAllowed,
  createJunction,
  nextDeadline,
  processInput,
  type AuditDraft,
  type Direction,
  type EngineInput,
  type EngineResult,
  type JunctionConfig,
  type JunctionState,
  type SignalMap,
  type VehicleType,
} from '../src/domain/index.js';

/**
 * Drives the pure engine with a fake clock and an in-memory controller.
 * Every result is checked against the hard safety invariants.
 */
export class Harness {
  now = 1_700_000_000_000;
  state: JunctionState;
  audit: AuditDraft[] = [];
  /** Commands the fake controller has received but not answered. */
  inbox: string[] = [];
  autoAck = true;
  desiredHistory: SignalMap[] = [];
  private seq = 0;
  private eventSeq = 0;

  constructor(config: Partial<JunctionConfig> = {}) {
    this.state = createJunction('JA', 'Junction A', config, this.now);
    this.desiredHistory.push(this.state.desired);
    this.run({ kind: 'RESYNC', reason: 'CREATED' });
  }

  run(input: EngineInput): EngineResult {
    const r = processInput(this.state, input, this.now);
    // Safety invariants hold after every single input.
    assertNoConflictingGreens(r.state.desired);
    assertNoConflictingGreens(r.state.actual);
    const prev = this.desiredHistory[this.desiredHistory.length - 1]!;
    if (JSON.stringify(prev) !== JSON.stringify(r.state.desired)) {
      if (!this.audit.concat(r.audit).some((a) => a.type === 'INVARIANT_VIOLATION')) {
        assertTransitionAllowed(prev, r.state.desired);
      }
      this.desiredHistory.push(r.state.desired);
    }
    for (const q of Object.values(r.state.queues)) if (q!.length < 0) throw new Error('negative queue');
    this.state = r.state;
    this.audit.push(...r.audit);
    for (const c of r.commands) this.inbox.push(c.commandId);
    if (this.autoAck) this.ackAll();
    return r;
  }

  ackAll(): void {
    while (this.inbox.length) {
      const id = this.inbox.shift()!;
      this.run({ kind: 'CONTROLLER_RESPONSE', commandId: id, result: 'ACK' });
    }
  }

  /** Move the clock forward, firing every engine deadline on the way (like the runtime does). */
  advance(ms: number): void {
    const target = this.now + ms;
    for (let guard = 0; guard < 10_000; guard++) {
      const d = nextDeadline(this.state, this.now);
      if (d === null || d > target) break;
      this.now = d;
      this.run({ kind: 'TICK' });
    }
    this.now = target;
    this.run({ kind: 'TICK' });
  }

  telemetry(
    eventType: 'VEHICLE_ARRIVED' | 'VEHICLE_CLEARED',
    direction: Direction,
    vehicleId: string,
    vehicleType: VehicleType = 'FORKLIFT',
    sequenceNo?: number,
  ): EngineResult {
    this.eventSeq += 1;
    return this.run({
      kind: 'TELEMETRY',
      event: {
        eventId: `evt-${this.eventSeq}`,
        junctionId: 'JA',
        direction,
        eventType,
        vehicleId,
        vehicleType,
        sequenceNo: sequenceNo ?? ++this.seq,
        timestamp: this.now,
      },
    });
  }

  arrive(direction: Direction, vehicleId: string, type: VehicleType = 'FORKLIFT', seq?: number) {
    return this.telemetry('VEHICLE_ARRIVED', direction, vehicleId, type, seq);
  }

  clear(direction: Direction, vehicleId: string, type: VehicleType = 'FORKLIFT', seq?: number) {
    return this.telemetry('VEHICLE_CLEARED', direction, vehicleId, type, seq);
  }

  manualGreen(phase: 'NS' | 'EW', operatorId = 'op-1') {
    return this.run({ kind: 'OPERATOR_COMMAND', command: { type: 'MANUAL_GREEN_REQUEST', phase, operatorId } });
  }

  returnToAuto(operatorId = 'op-1') {
    return this.run({ kind: 'OPERATOR_COMMAND', command: { type: 'RETURN_TO_AUTOMATIC', operatorId } });
  }

  types(): string[] {
    return this.audit.map((a) => a.type);
  }

  greenOn(): string | null {
    const g = Object.entries(this.state.desired).filter(([, s]) => s === 'GREEN').map(([d]) => d);
    return g.length ? g.sort().join('+') : null;
  }
}
