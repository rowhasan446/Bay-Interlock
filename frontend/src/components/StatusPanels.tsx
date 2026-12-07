import { ago, secs, signalsText, VEHICLE_LABEL } from '../lib/format';
import type { JunctionView, VehicleType } from '../lib/types';

export function SignalTable({ view }: { view: JunctionView }) {
  return (
    <div className="panel">
      <h2 style={{ marginBottom: 12 }}>Signals — desired vs actual</h2>
      <div className="scroll-x">
        <table className="table">
          <thead>
            <tr>
              <th>Approach</th>
              <th>Desired</th>
              <th>Actual</th>
              <th>Queue</th>
              <th>Max wait</th>
            </tr>
          </thead>
          <tbody className="mono">
            {view.config.approaches.map((d) => {
              const desired = view.desired_signals[d] ?? 'RED';
              const actual = view.actual_signals[d] ?? 'RED';
              const q = view.queues[d];
              const counts = new Map<VehicleType, number>();
              for (const v of q?.vehicles ?? []) counts.set(v.vehicle_type, (counts.get(v.vehicle_type) ?? 0) + 1);
              const breakdown = [...counts.entries()].map(([t, n]) => `${n} ${VEHICLE_LABEL[t]}`).join(', ');
              const maxWait = Math.max(0, ...(q?.vehicles ?? []).map((v) => v.waiting_ms));
              return (
                <tr key={d}>
                  <td>{d}</td>
                  <td className={`sig-${desired}`}>{desired}</td>
                  <td className={`sig-${actual}`} title={desired !== actual ? 'waiting for controller ACK' : undefined}>
                    {actual}
                    {desired !== actual && ' ⟳'}
                  </td>
                  <td>
                    {q?.count ?? 0}
                    {breakdown && <span className="muted"> · {breakdown}</span>}
                  </td>
                  <td>{q?.count ? secs(maxWait) : '—'}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}

export function ControllerCard({ view, now, receivedAt }: { view: JunctionView; now: number; receivedAt: number }) {
  const c = view.controller;
  const p = c.pending_command;
  const online = c.link === 'ONLINE';
  const elapsed = p ? p.age_ms + (now - receivedAt) : 0;
  const pct = p ? Math.min(100, (elapsed / view.config.ack_timeout_ms) * 100) : 0;
  return (
    <div className="panel">
      <h2 style={{ marginBottom: 10 }}>Controller</h2>
      <div className="status-line">
        <span className="dot" style={{ background: online ? 'var(--green-text)' : 'var(--red)' }} />
        <b>{c.link}</b>
        <span className="muted" style={{ fontSize: 12 }}>
          simulated PLC · auto-ACK {c.simulator.auto_ack ? `on (${c.simulator.latency_ms} ms)` : 'off'}
        </span>
      </div>
      <p className="kv">
        {p ? (
          <>
            cmd <b>{p.command_id}</b>
            <br />
            {signalsText(p.signals)}
            <br />
            sent {secs(elapsed)} ago · timeout {secs(view.config.ack_timeout_ms)}
          </>
        ) : (
          <>no command waiting</>
        )}
        <br />
        last ACK {ago(c.last_ack_at, now)}
        {c.consecutive_failures > 0 && (
          <>
            <br />
            <span style={{ color: 'var(--red-text)' }}>consecutive failures: {c.consecutive_failures}</span>
          </>
        )}
      </p>
      {p && (
        <div className="bar" aria-label="time until ACK timeout">
          <div style={{ width: `${pct}%`, background: pct > 80 ? 'var(--red)' : 'var(--yellow)' }} />
        </div>
      )}
    </div>
  );
}

export function ScoringCard({ view }: { view: JunctionView }) {
  const best = [...view.scores].filter((s) => s.queue > 0).sort((a, b) => b.score - a.score)[0];
  const next = view.next_phase ?? (best && best.phase !== view.active_phase ? best.phase : null);
  return (
    <div className="panel">
      <h2 style={{ marginBottom: 10 }}>Phase scoring</h2>
      {view.scores.map((s) => (
        <div key={s.phase} className={`score-row${s.phase === next ? ' next' : ''}`} title={`queue ${s.queue}, priority ${s.priority}, oldest wait ${s.max_wait_s}s${s.starved ? ', STARVED' : ''}`}>
          <span>
            {s.phase}
            {s.phase === view.active_phase && view.step === 'GREEN' ? ' ● green' : ''}
            {s.phase === next ? ' ▸ next' : ''}
            {s.starved ? ' (starved)' : ''}
          </span>
          <span>{s.score.toFixed(1)}</span>
        </div>
      ))}
      <p className="hint" style={{ marginTop: 8, fontSize: 11, lineHeight: 1.5 }}>
        score = 10·queue + Σpriority + 0.5·maxWait(s) + 1000 if starved (≥{view.config.starvation_ms / 1000}s)
      </p>
    </div>
  );
}
