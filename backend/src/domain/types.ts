/**
 * Domain types for the bay interlock engine.
 *
 * This module (and everything under src/domain) is framework-agnostic: no HTTP,
 * no database, no timers, no Date.now(). Time is always passed in explicitly,
 * which keeps the engine deterministic and unit-testable.
 */

export const DIRECTIONS = ['NORTH', 'SOUTH', 'EAST', 'WEST'] as const;
export type Direction = (typeof DIRECTIONS)[number];

export const SIGNALS = ['GREEN', 'YELLOW', 'RED'] as const;
export type Signal = (typeof SIGNALS)[number];

/** Partial because a junction may not have all four approaches. */
export type SignalMap = Partial<Record<Direction, Signal>>;

export const VEHICLE_TYPES = ['EMERGENCY', 'TRUCK', 'FORKLIFT', 'EMPLOYEE_VEHICLE'] as const;
export type VehicleType = (typeof VEHICLE_TYPES)[number];

export const MODES = ['AUTOMATIC', 'MANUAL', 'EMERGENCY', 'DEGRADED', 'FAIL_SAFE'] as const;
export type Mode = (typeof MODES)[number];

/** Phase ids. Phases are derived from approaches by axis (see phases.ts). */
export type PhaseId = 'NS' | 'EW';

export interface Phase {
  id: PhaseId;
  directions: Direction[];
}

export type Step = 'GREEN' | 'YELLOW' | 'ALL_RED';

export interface JunctionConfig {
  approaches: Direction[];
  /** GREEN -> YELLOW duration. Safety minimum 5000 ms. */
  yellowMs: number;
  /** YELLOW -> ALL_RED duration. Safety minimum 2000 ms. */
  allRedMs: number;
  /** A phase keeps green at least this long before automatic scheduling may switch. */
  minGreenMs: number;
  /** After this long, a phase yields to any other phase with waiting vehicles. */
  maxGreenMs: number;
  /** A controller command not ACKed within this window puts the junction in DEGRADED. */
  ackTimeoutMs: number;
  /** Manual override lapses back to AUTOMATIC after this long. */
  manualExpiryMs: number;
  /** A phase with waiting vehicles not served for this long gets the starvation boost. */
  starvationMs: number;
  /** Safety valve: an emergency preemption never lasts longer than this. */
  emergencyMaxMs: number;
}

export const SAFETY_MIN_YELLOW_MS = 5000;
export const SAFETY_MIN_ALL_RED_MS = 2000;

export const DEFAULT_CONFIG: JunctionConfig = {
  approaches: [...DIRECTIONS],
  yellowMs: 5000,
  allRedMs: 2000,
  minGreenMs: 8000,
  maxGreenMs: 45000,
  ackTimeoutMs: 3000,
  manualExpiryMs: 120000,
  starvationMs: 60000,
  emergencyMaxMs: 180000,
};

export interface QueuedVehicle {
  vehicleId: string;
  type: VehicleType;
  arrivedAt: number;
  eventId: string;
  sequenceNo: number;
}

export interface EmergencyRequest {
  vehicleId: string;
  direction: Direction;
  phase: PhaseId;
  since: number;
}

export interface ManualOverride {
  phase: PhaseId;
  operatorId: string;
  requestedAt: number;
  expiresAt: number;
}

export type ControllerLink = 'ONLINE' | 'OFFLINE';

export interface PendingCommand {
  commandId: string;
  signals: SignalMap;
  sentAt: number;
  timeoutAt: number;
}

export interface ControllerState {
  link: ControllerLink;
  pending: PendingCommand | null;
  lastAckAt: number | null;
  lastAckedCommandId: string | null;
  /** Consecutive NACKs/timeouts; resets on ACK. */
  failures: number;
  /** Monotonic counter used to build command ids. */
  commandSeq: number;
  /** Last few commands sent, so a late ACK of a superseded command can still update actual. */
  recent: { commandId: string; seq: number; signals: SignalMap }[];
  lastAckedSeq: number;
}

export interface JunctionState {
  id: string;
  name: string;
  config: JunctionConfig;
  mode: Mode;
  /** Phase that is green (step GREEN) or being cleared (YELLOW). null = none (ALL_RED). */
  activePhase: PhaseId | null;
  step: Step;
  /** Phase that gets green after the current clearance finishes. */
  nextPhase: PhaseId | null;
  stepStartedAt: number;
  /** When the current YELLOW/ALL_RED step may end. null while GREEN. */
  stepEndsAt: number | null;
  desired: SignalMap;
  actual: SignalMap;
  queues: Partial<Record<Direction, QueuedVehicle[]>>;
  /** Highest sequence_no applied per vehicle; used for out-of-order protection. */
  vehicleSeq: Record<string, number>;
  /** Highest sequence_no seen on this junction (informational, gap detection). */
  highestSeq: number;
  emergencies: EmergencyRequest[];
  manual: ManualOverride | null;
  controller: ControllerState;
  phaseLastGreenAt: Partial<Record<PhaseId, number>>;
  /** Optimistic concurrency token; increments on every mutation. */
  version: number;
  updatedAt: number;
}

// ---------------------------------------------------------------- inputs

export interface TelemetryEvent {
  eventId: string;
  junctionId: string;
  direction: Direction;
  eventType: 'VEHICLE_ARRIVED' | 'VEHICLE_CLEARED';
  vehicleId: string;
  vehicleType: VehicleType;
  sequenceNo: number;
  timestamp: number;
}

export type OperatorCommand =
  | { type: 'MANUAL_GREEN_REQUEST'; phase: PhaseId; operatorId: string }
  | { type: 'RETURN_TO_AUTOMATIC'; operatorId: string };

export type EngineInput =
  | { kind: 'TELEMETRY'; event: TelemetryEvent }
  | { kind: 'OPERATOR_COMMAND'; command: OperatorCommand }
  | { kind: 'CONTROLLER_RESPONSE'; commandId: string; result: 'ACK' | 'NACK'; reason?: string }
  | { kind: 'CONTROLLER_LINK'; link: ControllerLink }
  | { kind: 'TICK' }
  /** Re-send the current picture to the controller: after creation or after a restart. */
  | { kind: 'RESYNC'; reason: 'CREATED' | 'RESTART' };

// ---------------------------------------------------------------- outputs

export interface AuditDraft {
  type: string;
  direction?: Direction | null;
  phase?: PhaseId | null;
  detail: Record<string, unknown>;
  source: 'telemetry' | 'operator' | 'engine' | 'scheduler' | 'controller' | 'system';
}

export interface ControllerCommand {
  junctionId: string;
  commandId: string;
  signals: SignalMap;
}

export type RejectCode =
  | 'EMERGENCY_ACTIVE'
  | 'TRANSITION_IN_PROGRESS'
  | 'CONTROLLER_UNSAFE'
  | 'CONTROLLER_OFFLINE'
  | 'UNKNOWN_DIRECTION'
  | 'NOT_APPLICABLE'
  | 'NO_PENDING_COMMAND';

export type Outcome =
  | { ok: true; status: string; message?: string }
  | { ok: false; code: RejectCode; message: string };

export interface EngineResult {
  state: JunctionState;
  audit: AuditDraft[];
  commands: ControllerCommand[];
  outcome: Outcome;
}

export class InvariantViolation extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvariantViolation';
  }
}
