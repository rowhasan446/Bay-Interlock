import { DIR_SHORT } from '../lib/format';
import type { JunctionView } from '../lib/types';

interface Props {
  view: JunctionView;
  stepText: { text: string; tone: 'good' | 'warn' | 'bad' };
}

const TONE = { good: 'var(--green-text)', warn: 'var(--yellow)', bad: 'var(--red-text)' };

export function Intersection({ view, stepText }: Props) {
  const emergencyDirs = new Set(view.emergencies.map((e) => e.direction));
  return (
    <section className="panel col-intersection" aria-label="Live intersection">
      <div className="panel-head">
        <h2>{view.name} — live intersection</h2>
        <span className="mono" style={{ fontSize: 12, fontWeight: 600, color: TONE[stepText.tone] }}>
          {stepText.text}
        </span>
      </div>
      <div className="intersection">
        <div className="road-v" />
        <div className="road-h" />
        <div className="box">{view.id}</div>
        {view.config.approaches.map((d) => {
          const desired = view.desired_signals[d] ?? 'RED';
          const actual = view.actual_signals[d] ?? 'RED';
          const pending = desired !== actual;
          return (
            <div
              key={d}
              className={`approach ${d}${emergencyDirs.has(d) ? ' emergency' : ''}`}
              title={`${d}: desired ${desired}, actual ${actual}${pending ? ' (waiting for controller)' : ''}`}
            >
              <b>{DIR_SHORT[d]}</b>
              <div className="lamp-col">
                D<span className={`lamp ${desired}`} aria-label={`desired ${desired}`} />
              </div>
              <div className="lamp-col">
                A<span className={`lamp ${actual}${pending ? ' pending' : ''}`} aria-label={`actual ${actual}`} />
              </div>
              <span className="mono" style={{ fontSize: 12 }}>
                Q {view.queues[d]?.count ?? 0}
              </span>
              {emergencyDirs.has(d) && (
                <span className="mono" style={{ fontSize: 10, color: 'var(--red-text)', fontWeight: 600 }}>
                  EMG
                </span>
              )}
            </div>
          );
        })}
      </div>
      <p className="legend">D = desired (engine) · A = actual (controller-confirmed) · amber ring = awaiting ACK</p>
    </section>
  );
}
