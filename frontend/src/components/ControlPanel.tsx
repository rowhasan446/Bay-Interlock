import { useState } from 'react';
import { mmss, secs } from '../lib/format';
import type { Direction, JunctionView, PhaseId, VehicleType } from '../lib/types';

export interface ControlActions {
  arrive: (direction: Direction, type: VehicleType) => void;
  clear: (direction: Direction) => void;
  clearEmergency: () => void;
  manualGreen: (phase: PhaseId, operatorId: string) => void;
  returnToAuto: (operatorId: string) => void;
  controller: (response: 'ACK' | 'NACK' | 'DELAYED_ACK' | 'OFFLINE' | 'ONLINE') => void;
  setAutoAck: (on: boolean) => void;
  stressTest: (operatorId: string) => void;
}

interface Props {
  view: JunctionView;
  busy: Record<string, boolean>;
  disabled: boolean;
  remainingMs: number | null;
  now: number;
  receivedAt: number;
  actions: ControlActions;
}

function Busy({ on, children }: { on: boolean; children: React.ReactNode }) {
  return on ? (
    <>
      <span className="spinner" aria-hidden="true" />
      Sending…
    </>
  ) : (
    <>{children}</>
  );
}

export function ControlPanel({ view, busy, disabled, remainingMs, now, receivedAt, actions }: Props) {
  const approaches = view.config.approaches;
  const [direction, setDirection] = useState<Direction>(approaches[0]!);
  const [type, setType] = useState<VehicleType>('TRUCK');
  const [operator, setOperator] = useState('operator-1');
  const dir = approaches.includes(direction) ? direction : approaches[0]!;

  const pending = view.controller.pending_command;
  const online = view.controller.link === 'ONLINE';
  const queueEmpty = (view.queues[dir]?.count ?? 0) === 0;
  const unsafe = view.mode === 'DEGRADED' || view.mode === 'FAIL_SAFE';
  const manualLocked = disabled || view.in_transition || !!busy.manual;
  // Time left until the whole clearance (yellow + all-red) is done.
  const clearanceLeft =
    view.step === 'YELLOW' ? (remainingMs ?? 0) + view.config.all_red_ms : view.step === 'ALL_RED' ? remainingMs ?? 0 : 0;
  const manualLeft = view.manual ? Math.max(0, view.manual.expires_in_ms - (now - receivedAt)) : 0;

  return (
    <section className="panel col-controls" aria-label="Control and simulation">
      <h2>Control &amp; simulation</h2>

      <button className="btn stress" disabled={disabled || !!busy.stress} onClick={() => actions.stressTest(operator)}>
        <Busy on={!!busy.stress}>
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" aria-hidden="true">
            <path d="M13 2 4 14h7l-1 8 9-12h-7z" />
          </svg>
          Concurrent stress test (5 events)
        </Busy>
      </button>

      <fieldset className="group">
        <legend>Telemetry</legend>
        <div className="grid-2" style={{ gap: 8 }}>
          <label className="field">
            Direction
            <select className="select" value={dir} onChange={(e) => setDirection(e.target.value as Direction)}>
              {approaches.map((d) => (
                <option key={d} value={d}>
                  {d}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            Vehicle
            <select className="select" value={type} onChange={(e) => setType(e.target.value as VehicleType)}>
              <option value="TRUCK">TRUCK</option>
              <option value="FORKLIFT">FORKLIFT</option>
              <option value="EMPLOYEE_VEHICLE">EMPLOYEE VEHICLE</option>
            </select>
          </label>
        </div>
        <div className="btn-row">
          <button className="btn" disabled={disabled || !!busy.arrive} onClick={() => actions.arrive(dir, type)}>
            <Busy on={!!busy.arrive}>Arrive</Busy>
          </button>
          <button
            className="btn"
            disabled={disabled || queueEmpty || !!busy.clear}
            title={queueEmpty ? `No vehicle waiting on ${dir}` : `Clears the first vehicle waiting on ${dir}`}
            onClick={() => actions.clear(dir)}
          >
            <Busy on={!!busy.clear}>Clear</Busy>
          </button>
          <button className="btn danger" disabled={disabled || !!busy.emergency} onClick={() => actions.arrive(dir, 'EMERGENCY')}>
            <Busy on={!!busy.emergency}>Emergency</Busy>
          </button>
        </div>
        {view.emergencies.length > 0 && (
          <button className="btn" disabled={disabled || !!busy.clearEmergency} onClick={actions.clearEmergency}>
            <Busy on={!!busy.clearEmergency}>
              Emergency vehicle passed ({view.emergencies[0]!.direction})
            </Busy>
          </button>
        )}
      </fieldset>

      <fieldset className="group">
        <legend>Manual override</legend>
        <label className="field">
          Operator
          <input className="input" value={operator} maxLength={40} onChange={(e) => setOperator(e.target.value || 'operator')} />
        </label>
        <div className="btn-row">
          {view.phases.map((p) => (
            <button
              key={p.id}
              className="btn"
              disabled={manualLocked}
              onClick={() => actions.manualGreen(p.id, operator)}
              aria-pressed={view.manual?.phase === p.id}
            >
              Green {p.id}
            </button>
          ))}
          <button className="btn" disabled={disabled || !!busy.auto} onClick={() => actions.returnToAuto(operator)}>
            <Busy on={!!busy.auto}>{unsafe ? 'Reset to auto' : 'Return to auto'}</Busy>
          </button>
        </div>
        {view.in_transition && !unsafe && (
          <p className="hint warn">Locked while the clearance runs (≈ {secs(clearanceLeft)} left)</p>
        )}
        {busy.manual && <p className="hint">Sending manual request…</p>}
        {view.manual && (
          <p className="hint">
            MANUAL {view.manual.phase} held by <b>{view.manual.operator_id}</b> · expires in {mmss(manualLeft)}
          </p>
        )}
        {unsafe && (
          <p className="hint warn">
            Junction is {view.mode.replace('_', ' ')}. Manual green is refused; reset once the controller is healthy.
          </p>
        )}
      </fieldset>

      <fieldset className="group">
        <legend>Controller response{pending ? ` (${pending.command_id})` : ''}</legend>
        <label className="check">
          <input
            type="checkbox"
            checked={view.controller.simulator.auto_ack}
            disabled={disabled || !!busy.autoAck}
            onChange={(e) => actions.setAutoAck(e.target.checked)}
          />
          Auto-ACK every command ({view.controller.simulator.latency_ms} ms)
        </label>
        <div className="grid-4">
          <button className="btn ack" disabled={disabled || !pending || !online} onClick={() => actions.controller('ACK')}>
            ACK
          </button>
          <button className="btn nack" disabled={disabled || !pending || !online} onClick={() => actions.controller('NACK')}>
            NACK
          </button>
          <button
            className="btn"
            disabled={disabled || !!busy.link}
            onClick={() => actions.controller(online ? 'OFFLINE' : 'ONLINE')}
          >
            {online ? 'OFFLINE' : 'ONLINE'}
          </button>
          <button className="btn" disabled={disabled || !pending || !online} onClick={() => actions.controller('DELAYED_ACK')} title="ACK after 4 s (beyond the 3 s timeout)">
            ACK +4s
          </button>
        </div>
        <p className="hint">
          {view.controller.simulator.auto_ack
            ? 'Turn auto-ACK off to answer commands by hand, or let them time out.'
            : pending
              ? `Waiting for your answer — times out in ${secs(Math.max(0, pending.timeout_in_ms - (now - receivedAt)))}.`
              : 'No command waiting.'}
        </p>
      </fieldset>
    </section>
  );
}
