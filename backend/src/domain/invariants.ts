import { phaseOf, isAllRed } from './phases.js';
import { InvariantViolation, type Direction, type SignalMap } from './types.js';

/**
 * Invariant 1 — No conflicting greens.
 *
 * NORTH/SOUTH (axis NS) and EAST/WEST (axis EW) must never be GREEN at the same
 * time. We enforce the stricter form: if any direction of one axis is not RED
 * (GREEN or YELLOW, i.e. traffic may still be moving), no direction of the other
 * axis may be GREEN.
 */
export function assertNoConflictingGreens(signals: SignalMap): void {
  const moving = { NS: false, EW: false };
  const green = { NS: false, EW: false };
  for (const [dir, sig] of Object.entries(signals) as [Direction, string][]) {
    const axis = phaseOf(dir);
    if (sig !== 'RED') moving[axis] = true;
    if (sig === 'GREEN') green[axis] = true;
  }
  if ((green.NS && moving.EW) || (green.EW && moving.NS)) {
    throw new InvariantViolation(
      `Conflicting signals: NS and EW cannot proceed together (${JSON.stringify(signals)})`,
    );
  }
}

/**
 * Invariant 2 — Mandatory clearance sequence GREEN → YELLOW → ALL_RED → GREEN.
 *
 * Per direction:
 *   GREEN  → GREEN | YELLOW         (never straight to RED, never to another green)
 *   YELLOW → YELLOW | RED
 *   RED    → RED | GREEN            (GREEN only if the previous picture was ALL_RED)
 *
 * Together with invariant 1 this makes GREEN → GREEN across phases impossible.
 */
export function assertTransitionAllowed(prev: SignalMap, next: SignalMap): void {
  const dirs = new Set([...Object.keys(prev), ...Object.keys(next)]) as Set<Direction>;
  const prevAllRed = isAllRed(prev);
  for (const d of dirs) {
    const p = prev[d] ?? 'RED';
    const n = next[d] ?? 'RED';
    if (p === n) continue;
    const ok =
      (p === 'GREEN' && n === 'YELLOW') ||
      (p === 'YELLOW' && n === 'RED') ||
      (p === 'RED' && n === 'GREEN' && prevAllRed);
    if (!ok) {
      throw new InvariantViolation(
        `Illegal transition on ${d}: ${p} → ${n}` +
          (p === 'RED' && n === 'GREEN' ? ' (GREEN requires a preceding ALL_RED)' : ''),
      );
    }
  }
}
