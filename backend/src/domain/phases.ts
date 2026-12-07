import type { Direction, JunctionConfig, Phase, PhaseId, SignalMap, Step } from './types.js';

const AXIS: Record<Direction, PhaseId> = {
  NORTH: 'NS',
  SOUTH: 'NS',
  EAST: 'EW',
  WEST: 'EW',
};

export function phaseOf(direction: Direction): PhaseId {
  return AXIS[direction];
}

/**
 * Phases are derived from the junction's approaches by axis:
 * NS = {NORTH, SOUTH} ∩ approaches, EW = {EAST, WEST} ∩ approaches.
 * Order is stable (NS first) and used as the deterministic tie-breaker.
 */
export function phasesFor(config: Pick<JunctionConfig, 'approaches'>): Phase[] {
  const phases: Phase[] = [];
  for (const id of ['NS', 'EW'] as const) {
    const directions = config.approaches.filter((d) => AXIS[d] === id);
    if (directions.length > 0) phases.push({ id, directions });
  }
  return phases;
}

export function allRed(config: Pick<JunctionConfig, 'approaches'>): SignalMap {
  const map: SignalMap = {};
  for (const d of config.approaches) map[d] = 'RED';
  return map;
}

/** The signal picture the engine wants for a given step. */
export function signalsFor(
  config: Pick<JunctionConfig, 'approaches'>,
  activePhase: PhaseId | null,
  step: Step,
): SignalMap {
  const map = allRed(config);
  if (step === 'ALL_RED' || activePhase === null) return map;
  for (const d of config.approaches) {
    if (AXIS[d] === activePhase) map[d] = step === 'GREEN' ? 'GREEN' : 'YELLOW';
  }
  return map;
}

export function isAllRed(map: SignalMap): boolean {
  return Object.values(map).every((s) => s === 'RED');
}

export function sameSignals(a: SignalMap, b: SignalMap): boolean {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]) as Set<Direction>;
  for (const k of keys) if ((a[k] ?? 'RED') !== (b[k] ?? 'RED')) return false;
  return true;
}
