import { isAllRed, phasesFor, sameSignals, scorePhases, type JunctionState } from '../domain/index.js';
import type { SimSettings } from '../controller/simulatedController.js';

const iso = (t: number | null | undefined) => (t == null ? null : new Date(t).toISOString());

/** Public (snake_case) representation of a junction, used by REST and SSE. */
export function junctionView(s: JunctionState, sim: SimSettings, now: number) {
  const queues = Object.fromEntries(
    s.config.approaches.map((d) => {
      const q = s.queues[d] ?? [];
      return [
        d,
        {
          count: q.length,
          vehicles: q.map((v) => ({
            vehicle_id: v.vehicleId,
            vehicle_type: v.type,
            waiting_ms: Math.max(0, now - v.arrivedAt),
            sequence_no: v.sequenceNo,
          })),
        },
      ];
    }),
  );
  const pending = s.controller.pending;
  return {
    id: s.id,
    name: s.name,
    mode: s.mode,
    step: s.step,
    active_phase: s.activePhase,
    next_phase: s.nextPhase,
    step_started_at: iso(s.stepStartedAt),
    step_ends_at: iso(s.stepEndsAt),
    step_remaining_ms: s.stepEndsAt == null ? null : Math.max(0, s.stepEndsAt - now),
    in_transition: s.step !== 'GREEN',
    phases: phasesFor(s.config).map((p) => ({ id: p.id, directions: p.directions })),
    desired_signals: s.desired,
    actual_signals: s.actual,
    in_sync: sameSignals(s.desired, s.actual),
    all_red_confirmed: isAllRed(s.actual),
    queues,
    scores: scorePhases(s, now).map((p) => ({
      phase: p.phase,
      queue: p.queue,
      priority: p.priority,
      max_wait_s: p.maxWaitS,
      starved: p.starved,
      score: p.score,
    })),
    emergencies: s.emergencies.map((e) => ({
      vehicle_id: e.vehicleId,
      direction: e.direction,
      phase: e.phase,
      since: iso(e.since),
    })),
    manual: s.manual && {
      phase: s.manual.phase,
      operator_id: s.manual.operatorId,
      requested_at: iso(s.manual.requestedAt),
      expires_at: iso(s.manual.expiresAt),
      expires_in_ms: Math.max(0, s.manual.expiresAt - now),
    },
    controller: {
      link: s.controller.link,
      pending_command: pending && {
        command_id: pending.commandId,
        signals: pending.signals,
        sent_at: iso(pending.sentAt),
        age_ms: now - pending.sentAt,
        timeout_in_ms: Math.max(0, pending.timeoutAt - now),
      },
      last_ack_at: iso(s.controller.lastAckAt),
      last_acked_command_id: s.controller.lastAckedCommandId,
      consecutive_failures: s.controller.failures,
      simulator: { auto_ack: sim.autoAck, latency_ms: sim.latencyMs },
    },
    config: {
      approaches: s.config.approaches,
      yellow_ms: s.config.yellowMs,
      all_red_ms: s.config.allRedMs,
      min_green_ms: s.config.minGreenMs,
      max_green_ms: s.config.maxGreenMs,
      ack_timeout_ms: s.config.ackTimeoutMs,
      manual_expiry_ms: s.config.manualExpiryMs,
      starvation_ms: s.config.starvationMs,
      emergency_max_ms: s.config.emergencyMaxMs,
    },
    highest_sequence_no: s.highestSeq,
    version: s.version,
    updated_at: iso(s.updatedAt),
    server_time: iso(now),
  };
}

export type JunctionView = ReturnType<typeof junctionView>;
