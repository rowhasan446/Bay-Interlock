import type { Direction, JunctionView, VehicleType } from './types';

export const DIR_SHORT: Record<Direction, string> = { NORTH: 'N', SOUTH: 'S', EAST: 'E', WEST: 'W' };
export const VEHICLE_LABEL: Record<VehicleType, string> = {
  EMERGENCY: 'EMERGENCY',
  TRUCK: 'TRUCK',
  FORKLIFT: 'FORKLIFT',
  EMPLOYEE_VEHICLE: 'EMPLOYEE',
};

export function secs(ms: number | null | undefined): string {
  if (ms == null) return '—';
  return `${(Math.max(0, ms) / 1000).toFixed(1)}s`;
}

export function clock(iso: string | null | undefined, withMs = false): string {
  if (!iso) return '—';
  const d = new Date(iso);
  const base = d.toLocaleTimeString([], { hour12: false });
  return withMs ? `${base}.${String(d.getMilliseconds()).padStart(3, '0')}` : base;
}

export function mmss(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

export function ago(iso: string | null | undefined, now: number): string {
  if (!iso) return 'never';
  return `${secs(now - new Date(iso).getTime())} ago`;
}

/** Remaining time of a server-provided countdown, advanced locally between snapshots. */
export function remaining(ms: number | null | undefined, receivedAt: number, now: number): number | null {
  if (ms == null) return null;
  return Math.max(0, ms - (now - receivedAt));
}

export function stepLabel(v: JunctionView, remainingMs: number | null): { text: string; tone: 'good' | 'warn' | 'bad' } {
  if (v.step === 'GREEN') return { text: `GREEN · ${v.active_phase}`, tone: 'good' };
  if (v.step === 'YELLOW') {
    return { text: `YELLOW · ${v.active_phase} clearing${v.next_phase ? ` → ${v.next_phase}` : ''} · ${secs(remainingMs)}`, tone: 'warn' };
  }
  const blocked = (remainingMs ?? 0) === 0 && (!v.all_red_confirmed || v.controller.pending_command || v.mode === 'DEGRADED' || v.mode === 'FAIL_SAFE');
  if (blocked) {
    const why = v.mode === 'FAIL_SAFE' || v.mode === 'DEGRADED' ? v.mode : 'waiting for controller ACK';
    return { text: `ALL RED · held (${why})`, tone: 'bad' };
  }
  return { text: `ALL RED${v.next_phase ? ` → ${v.next_phase}` : ''} · ${secs(remainingMs)}`, tone: 'warn' };
}

export function signalsText(map: Partial<Record<Direction, string>>): string {
  return Object.entries(map)
    .map(([d, s]) => `${DIR_SHORT[d as Direction]}=${s}`)
    .join(' ');
}
