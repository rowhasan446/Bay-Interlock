import { api, ApiError, makeEvent, newId } from './api';
import type { JunctionView, PhaseId } from './types';

export interface StressResult {
  elapsedMs: number;
  lines: string[];
}

/**
 * Fires five conflicting requests at the same time (no awaiting in between):
 *   1. TRUCK arrives on the red axis
 *   2. EMERGENCY vehicle arrives on the red axis           → preemption
 *   3. MANUAL_GREEN_REQUEST for the currently green axis    → accepted then cancelled, or 409
 *   4. the TRUCK event again (same event_id)               → duplicate
 *   5. a CLEARED for a vehicle that never arrived           → ignored, queue stays ≥ 0
 * The backend serialises them per junction; the audit log shows the order applied.
 */
export async function runStressTest(view: JunctionView, operatorId: string): Promise<StressResult> {
  const green: PhaseId = view.active_phase ?? view.phases[0]!.id;
  const red = view.phases.find((p) => p.id !== green) ?? view.phases[0]!;
  const dirA = red.directions[0]!;
  const dirB = red.directions[1] ?? dirA;

  const truck = makeEvent(view.id, dirA, 'VEHICLE_ARRIVED', newId('truck'), 'TRUCK');
  const emergency = makeEvent(view.id, dirB, 'VEHICLE_ARRIVED', newId('amb'), 'EMERGENCY');
  const ghostClear = makeEvent(view.id, dirA, 'VEHICLE_CLEARED', newId('fork'), 'FORKLIFT');

  const tasks: [string, Promise<{ status: number; data: { status: string } }>][] = [
    [`TRUCK arrives ${dirA}`, api.sendEvent(truck)],
    [`EMERGENCY arrives ${dirB}`, api.sendEvent(emergency)],
    [`MANUAL_GREEN ${green} (${operatorId})`, api.sendCommand(view.id, { type: 'MANUAL_GREEN_REQUEST', phase: green, operator_id: operatorId })],
    [`TRUCK event re-sent (same event_id)`, api.sendEvent(truck)],
    [`CLEARED before ARRIVED (forklift ${dirA})`, api.sendEvent(ghostClear)],
  ];

  const started = performance.now();
  const settled = await Promise.allSettled(tasks.map(([, p]) => p));
  const elapsedMs = Math.round(performance.now() - started);

  const lines = settled.map((r, i) => {
    const label = tasks[i]![0];
    if (r.status === 'fulfilled') return `${label} → ${r.value.status} ${r.value.data.status}`;
    const e = r.reason as ApiError;
    return `${label} → ${e.status || 'ERR'} ${e.code}`;
  });
  return { elapsedMs, lines };
}
