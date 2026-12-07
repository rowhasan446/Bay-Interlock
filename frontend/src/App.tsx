import { useCallback, useEffect, useReducer, useState } from 'react';
import { AuditLog } from './components/AuditLog';
import { Banners } from './components/Banners';
import { ControlPanel, type ControlActions } from './components/ControlPanel';
import { Header } from './components/Header';
import { Intersection } from './components/Intersection';
import { NewJunctionDialog } from './components/NewJunctionDialog';
import { ControllerCard, ScoringCard, SignalTable } from './components/StatusPanels';
import { useJunctionStream } from './hooks/useJunctionStream';
import { api, ApiError, makeEvent, newId } from './lib/api';
import { remaining, stepLabel } from './lib/format';
import { initialState, reducer } from './lib/store';
import { runStressTest } from './lib/stress';

function useNow(intervalMs: number): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(t);
  }, [intervalMs]);
  return now;
}

const STATUS_TEXT: Record<string, string> = {
  applied: 'applied',
  duplicate: 'duplicate — ignored',
  stale: 'stale (out of order) — ignored',
  ignored: 'ignored',
};

export default function App() {
  const [state, dispatch] = useReducer(reducer, initialState);
  const [dialogOpen, setDialogOpen] = useState(false);
  const now = useNow(250);
  const { view, selectedId, busy } = state;
  const offline = state.connection === 'offline';

  const loadJunctions = useCallback(async () => {
    try {
      dispatch({ type: 'junctions', junctions: await api.listJunctions() });
    } catch (e) {
      // Without a junction there is no stream to report the outage, so report it here.
      if (e instanceof ApiError && e.offline) dispatch({ type: 'connection', state: 'offline' });
    }
  }, []);

  useEffect(() => {
    void loadJunctions();
    const t = setInterval(loadJunctions, 10_000);
    return () => clearInterval(t);
  }, [loadJunctions]);

  useJunctionStream(selectedId, {
    onSnapshot: (v) => dispatch({ type: 'snapshot', view: v }),
    onAudit: (rows) => dispatch({ type: 'audit', rows }),
    onConnection: (c) => dispatch({ type: 'connection', state: c }),
  });

  const dismiss = useCallback((id: string) => dispatch({ type: 'dismiss', id }), []);

  /** Runs a backend call with a busy flag and turns failures into banners. */
  const run = useCallback(async (key: string, label: string, fn: () => Promise<unknown>) => {
    dispatch({ type: 'busy', key, on: true });
    try {
      return await fn();
    } catch (e) {
      if (e instanceof ApiError && e.offline) {
        dispatch({ type: 'connection', state: 'offline' });
      } else if (e instanceof ApiError) {
        dispatch({
          type: 'banner',
          banner: {
            kind: e.status === 409 ? 'warning' : 'error',
            title: `${label} rejected (${e.status} ${e.code})`,
            message: e.message,
          },
        });
      } else {
        dispatch({ type: 'banner', banner: { kind: 'error', title: `${label} failed`, message: String(e) } });
      }
    } finally {
      dispatch({ type: 'busy', key, on: false });
    }
  }, []);

  const actions: ControlActions | null = view && {
    arrive: (direction, type) =>
      void run(type === 'EMERGENCY' ? 'emergency' : 'arrive', 'Vehicle arrival', async () => {
        const res = await api.sendEvent(makeEvent(view.id, direction, 'VEHICLE_ARRIVED', newId(type.slice(0, 3).toLowerCase()), type));
        if (res.data.status !== 'applied') {
          dispatch({ type: 'banner', banner: { kind: 'warning', title: 'Event not applied', message: STATUS_TEXT[res.data.status] ?? res.data.status } });
        }
      }),
    clear: (direction) =>
      void run('clear', 'Vehicle clearance', async () => {
        const v = view.queues[direction]?.vehicles[0];
        if (!v) return;
        await api.sendEvent(makeEvent(view.id, direction, 'VEHICLE_CLEARED', v.vehicle_id, v.vehicle_type));
      }),
    clearEmergency: () =>
      void run('clearEmergency', 'Emergency clearance', async () => {
        const e = view.emergencies[0];
        if (!e) return;
        await api.sendEvent(makeEvent(view.id, e.direction, 'VEHICLE_CLEARED', e.vehicle_id, 'EMERGENCY'));
      }),
    manualGreen: (phase, operatorId) =>
      void run('manual', 'Manual green', () =>
        api.sendCommand(view.id, { type: 'MANUAL_GREEN_REQUEST', phase, operator_id: operatorId, request_id: newId('req') }),
      ),
    returnToAuto: (operatorId) =>
      void run('auto', 'Return to automatic', () =>
        api.sendCommand(view.id, { type: 'RETURN_TO_AUTOMATIC', operator_id: operatorId, request_id: newId('req') }),
      ),
    controller: (response) =>
      void run(response === 'OFFLINE' || response === 'ONLINE' ? 'link' : 'ack', `Controller ${response}`, async () => {
        const res = await api.controller(view.id, response, response === 'DELAYED_ACK' ? 4000 : undefined);
        if (response === 'DELAYED_ACK') {
          dispatch({ type: 'banner', banner: { kind: 'success', title: 'Delayed ACK scheduled', message: `${res.data.command_id} will be acknowledged in 4 s.` } });
        }
      }),
    setAutoAck: (on) => void run('autoAck', 'Controller settings', () => api.controllerSettings(view.id, { auto_ack: on })),
    stressTest: (operatorId) =>
      void run('stress', 'Stress test', async () => {
        const r = await runStressTest(view, operatorId);
        dispatch({
          type: 'banner',
          banner: {
            id: 'stress',
            kind: 'success',
            title: `Stress test: 5 requests answered in ${r.elapsedMs} ms`,
            message: 'Each was applied one at a time by the junction actor; see the audit log for the order.',
            lines: r.lines,
          },
        });
      }),
  };

  const remainingMs = view ? remaining(view.step_remaining_ms, state.receivedAt, now) : null;

  return (
    <>
      <Header
        junctions={state.junctions}
        selectedId={selectedId}
        connection={state.connection}
        mode={view?.mode ?? null}
        onSelect={(id) => dispatch({ type: 'select', id })}
        onNewJunction={() => setDialogOpen(true)}
      />
      <main>
        <Banners banners={state.banners} offline={offline} lastGoodAt={state.lastGoodAt} onDismiss={dismiss} />

        {!view && (
          <div className="panel empty" aria-busy="true">
            {state.junctions && state.junctions.length === 0 ? (
              'No junctions yet — create one with “+ New junction”.'
            ) : (
              <>
                Loading junction{selectedId ? ` ${selectedId}` : 's'}…
                <div style={{ display: 'grid', gap: 8, maxWidth: 420, margin: '16px auto 0' }}>
                  <div className="skeleton" style={{ width: '70%' }} />
                  <div className="skeleton" style={{ width: '90%' }} />
                  <div className="skeleton" style={{ width: '55%' }} />
                </div>
              </>
            )}
          </div>
        )}

        {view && actions && (
          <>
            <div className="row">
              <Intersection view={view} stepText={stepLabel(view, remainingMs)} />
              <section className="col-status">
                <SignalTable view={view} />
                <div className="grid-2">
                  <ControllerCard view={view} now={now} receivedAt={state.receivedAt} />
                  <ScoringCard view={view} />
                </div>
              </section>
              <ControlPanel
                view={view}
                busy={busy}
                disabled={offline}
                remainingMs={remainingMs}
                now={now}
                receivedAt={state.receivedAt}
                actions={actions}
              />
            </div>
            <AuditLog key={view.id} junctionId={view.id} liveRows={state.liveAudit} offline={offline} />
          </>
        )}
      </main>
      <NewJunctionDialog
        open={dialogOpen}
        onClose={() => setDialogOpen(false)}
        onCreated={(v) => {
          setDialogOpen(false);
          void loadJunctions().then(() => dispatch({ type: 'select', id: v.id }));
          dispatch({ type: 'banner', banner: { kind: 'success', title: `Junction ${v.id} created`, message: `${v.name} is starting in ALL RED.` } });
        }}
      />
    </>
  );
}
