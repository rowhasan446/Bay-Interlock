import { phasesFor } from './phases.js';
import type { JunctionState, PhaseId, VehicleType } from './types.js';

/**
 * Phase scoring (documented in README § Scheduling):
 *
 *   score(P) = 10 · queue(P)
 *            + Σ priority(v)            for every waiting vehicle v of P
 *            + 0.5 · maxWaitSeconds(P)
 *            + 1000                     if starved (oldest vehicle waited ≥ starvationMs)
 *
 * priority: EMERGENCY 50 · TRUCK 6 · FORKLIFT 4 · EMPLOYEE_VEHICLE 2
 * (EMERGENCY normally bypasses scoring through preemption; the weight only
 * matters while preemption is held, e.g. in DEGRADED.)
 *
 * Ties are broken by phase order (NS before EW), so decisions are deterministic.
 */
export const QUEUE_WEIGHT = 10;
export const WAIT_WEIGHT_PER_SECOND = 0.5;
export const STARVATION_BOOST = 1000;
export const SWITCH_HYSTERESIS = 10;

export const PRIORITY_WEIGHT: Record<VehicleType, number> = {
  EMERGENCY: 50,
  TRUCK: 6,
  FORKLIFT: 4,
  EMPLOYEE_VEHICLE: 2,
};

export interface PhaseScore {
  phase: PhaseId;
  queue: number;
  priority: number;
  maxWaitS: number;
  starved: boolean;
  score: number;
}

export function scorePhases(state: JunctionState, now: number): PhaseScore[] {
  return phasesFor(state.config).map((p) => {
    const vehicles = p.directions.flatMap((d) => state.queues[d] ?? []);
    const queue = vehicles.length;
    const priority = vehicles.reduce((sum, v) => sum + PRIORITY_WEIGHT[v.type], 0);
    const oldest = vehicles.reduce((min, v) => Math.min(min, v.arrivedAt), Infinity);
    const maxWaitMs = queue > 0 ? Math.max(0, now - oldest) : 0;
    const maxWaitS = Math.round(maxWaitMs / 100) / 10;
    // A phase that is currently green is being served, so it cannot be starving.
    const isServed = state.step === 'GREEN' && state.activePhase === p.id;
    const starved = queue > 0 && !isServed && maxWaitMs >= state.config.starvationMs;
    const score =
      QUEUE_WEIGHT * queue +
      priority +
      WAIT_WEIGHT_PER_SECOND * maxWaitS +
      (starved ? STARVATION_BOOST : 0);
    return { phase: p.id, queue, priority, maxWaitS, starved, score: Math.round(score * 10) / 10 };
  });
}

export type SwitchReason = 'NO_DEMAND_ON_CURRENT' | 'STARVATION' | 'MAX_GREEN' | 'HIGHER_SCORE';

export interface SwitchDecision {
  to: PhaseId;
  reason: SwitchReason;
  scores: PhaseScore[];
}

/** Best phase with demand, or null. Deterministic: score desc, then phase order. */
export function bestPhase(scores: PhaseScore[], exclude?: PhaseId | null): PhaseScore | null {
  let best: PhaseScore | null = null;
  for (const s of scores) {
    if (s.phase === exclude || s.queue === 0) continue;
    if (!best || s.score > best.score) best = s;
  }
  return best;
}

/** AUTOMATIC mode, step GREEN: should we start clearing towards another phase? */
export function decideSwitch(state: JunctionState, now: number): SwitchDecision | null {
  if (state.step !== 'GREEN' || state.activePhase === null) return null;
  const scores = scorePhases(state, now);
  const current = scores.find((s) => s.phase === state.activePhase);
  const other = bestPhase(scores, state.activePhase);
  if (!current || !other) return null;

  const greenFor = now - state.stepStartedAt;
  if (greenFor < state.config.minGreenMs) return null;

  if (current.queue === 0) return { to: other.phase, reason: 'NO_DEMAND_ON_CURRENT', scores };
  if (other.starved) return { to: other.phase, reason: 'STARVATION', scores };
  if (greenFor >= state.config.maxGreenMs) return { to: other.phase, reason: 'MAX_GREEN', scores };
  if (other.score > current.score + SWITCH_HYSTERESIS) {
    return { to: other.phase, reason: 'HIGHER_SCORE', scores };
  }
  return null;
}
