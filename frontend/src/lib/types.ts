// Mirrors the backend's public (snake_case) API representation.

export type Direction = 'NORTH' | 'SOUTH' | 'EAST' | 'WEST';
export type Signal = 'GREEN' | 'YELLOW' | 'RED';
export type Mode = 'AUTOMATIC' | 'MANUAL' | 'EMERGENCY' | 'DEGRADED' | 'FAIL_SAFE';
export type VehicleType = 'EMERGENCY' | 'TRUCK' | 'FORKLIFT' | 'EMPLOYEE_VEHICLE';
export type PhaseId = 'NS' | 'EW';
export type SignalMap = Partial<Record<Direction, Signal>>;

export const DIRECTIONS: Direction[] = ['NORTH', 'SOUTH', 'EAST', 'WEST'];
export const MODES: Mode[] = ['AUTOMATIC', 'MANUAL', 'EMERGENCY', 'DEGRADED', 'FAIL_SAFE'];

export interface JunctionSummary {
  id: string;
  name: string;
  mode: Mode;
  step: string;
  active_phase: PhaseId | null;
  controller_link: 'ONLINE' | 'OFFLINE';
}

export interface JunctionView {
  id: string;
  name: string;
  mode: Mode;
  step: 'GREEN' | 'YELLOW' | 'ALL_RED';
  active_phase: PhaseId | null;
  next_phase: PhaseId | null;
  step_started_at: string;
  step_ends_at: string | null;
  step_remaining_ms: number | null;
  in_transition: boolean;
  phases: { id: PhaseId; directions: Direction[] }[];
  desired_signals: SignalMap;
  actual_signals: SignalMap;
  in_sync: boolean;
  all_red_confirmed: boolean;
  queues: Partial<
    Record<
      Direction,
      {
        count: number;
        vehicles: { vehicle_id: string; vehicle_type: VehicleType; waiting_ms: number; sequence_no: number }[];
      }
    >
  >;
  scores: { phase: PhaseId; queue: number; priority: number; max_wait_s: number; starved: boolean; score: number }[];
  emergencies: { vehicle_id: string; direction: Direction; phase: PhaseId; since: string }[];
  manual: { phase: PhaseId; operator_id: string; requested_at: string; expires_at: string; expires_in_ms: number } | null;
  controller: {
    link: 'ONLINE' | 'OFFLINE';
    pending_command: {
      command_id: string;
      signals: SignalMap;
      sent_at: string;
      age_ms: number;
      timeout_in_ms: number;
    } | null;
    last_ack_at: string | null;
    last_acked_command_id: string | null;
    consecutive_failures: number;
    simulator: { auto_ack: boolean; latency_ms: number };
  };
  config: {
    approaches: Direction[];
    yellow_ms: number;
    all_red_ms: number;
    min_green_ms: number;
    max_green_ms: number;
    ack_timeout_ms: number;
    manual_expiry_ms: number;
    starvation_ms: number;
    emergency_max_ms: number;
  };
  highest_sequence_no: number;
  version: number;
  updated_at: string;
  server_time: string;
}

export interface AuditRow {
  id: number;
  junction_id: string;
  ts: string;
  state_version: number;
  type: string;
  direction: Direction | null;
  phase: PhaseId | null;
  mode: Mode;
  step: string;
  source: string;
  detail: Record<string, unknown>;
}

export interface HistoryResponse {
  items: AuditRow[];
  next_before_id: number | null;
  available_types: string[];
}

export type ConnectionState = 'connecting' | 'live' | 'polling' | 'offline';
