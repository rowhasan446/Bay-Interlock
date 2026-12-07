import { useEffect, useRef, useState } from 'react';
import { api, ApiError } from '../lib/api';
import { DIRECTIONS, type Direction, type JunctionView } from '../lib/types';

interface Props {
  open: boolean;
  onClose: () => void;
  onCreated: (view: JunctionView) => void;
}

export function NewJunctionDialog({ open, onClose, onCreated }: Props) {
  const ref = useRef<HTMLDialogElement>(null);
  const [name, setName] = useState('Junction B — Dock 3');
  const [id, setId] = useState('JCT-B');
  const [approaches, setApproaches] = useState<Direction[]>([...DIRECTIONS]);
  const [yellowS, setYellowS] = useState(5);
  const [allRedS, setAllRedS] = useState(2);
  const [ackMs, setAckMs] = useState(3000);
  const [manualS, setManualS] = useState(120);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) d.showModal();
    if (!open && d.open) d.close();
  }, [open]);

  const toggle = (d: Direction) =>
    setApproaches((prev) => (prev.includes(d) ? prev.filter((x) => x !== d) : DIRECTIONS.filter((x) => x === d || prev.includes(x))));

  // Client-side checks mirror the server; the server remains the authority.
  const clientError =
    yellowS < 5
      ? 'Yellow must be at least 5 s (safety minimum).'
      : allRedS < 2
        ? 'All-red must be at least 2 s (safety minimum).'
        : !approaches.some((d) => d === 'NORTH' || d === 'SOUTH') || !approaches.some((d) => d === 'EAST' || d === 'WEST')
          ? 'Pick at least one approach on each axis (N/S and E/W).'
          : null;

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (clientError) return setError(clientError);
    setSaving(true);
    setError(null);
    try {
      const view = await api.createJunction({
        id: id.trim(),
        name: name.trim(),
        approaches,
        yellow_ms: Math.round(yellowS * 1000),
        all_red_ms: Math.round(allRedS * 1000),
        ack_timeout_ms: ackMs,
        manual_expiry_ms: Math.round(manualS * 1000),
      });
      onCreated(view);
    } catch (err) {
      if (err instanceof ApiError) {
        const issues = (err.body as { error?: { details?: { path: string[]; message: string }[] } })?.error?.details;
        setError(
          err.offline
            ? 'Backend unreachable — the junction was not created.'
            : `${err.message}${Array.isArray(issues) ? `: ${issues.map((i) => `${i.path.join('.')} ${i.message}`).join('; ')}` : ''}`,
        );
      } else setError('Unexpected error');
    } finally {
      setSaving(false);
    }
  }

  return (
    <dialog ref={ref} className="modal" onClose={onClose} aria-labelledby="nj-title">
      <form onSubmit={submit}>
        <div className="modal-head">
          <h2 id="nj-title">New junction</h2>
          <button type="button" className="x" aria-label="Close" onClick={onClose} style={{ background: 'none', border: 0, color: 'inherit', fontSize: 20, cursor: 'pointer' }}>
            ×
          </button>
        </div>
        <div className="modal-body">
          <label className="field">
            Name
            <input className="input" required maxLength={80} value={name} onChange={(e) => setName(e.target.value)} />
          </label>
          <label className="field">
            Junction ID
            <input className="input mono" required pattern="[A-Za-z0-9_\-]{1,40}" value={id} onChange={(e) => setId(e.target.value)} />
          </label>
          <fieldset className="group">
            <legend>Approaches</legend>
            <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap' }}>
              {DIRECTIONS.map((d) => (
                <label key={d} className="check">
                  <input type="checkbox" checked={approaches.includes(d)} onChange={() => toggle(d)} />
                  {d}
                </label>
              ))}
            </div>
          </fieldset>
          <div className="grid-2" style={{ gap: 12 }}>
            <label className="field">
              Yellow (s, min 5)
              <input className="input" type="number" min={5} step={0.5} value={yellowS} onChange={(e) => setYellowS(Number(e.target.value))} />
            </label>
            <label className="field">
              All-red (s, min 2)
              <input className="input" type="number" min={2} step={0.5} value={allRedS} onChange={(e) => setAllRedS(Number(e.target.value))} />
            </label>
            <label className="field">
              ACK timeout (ms)
              <input className="input" type="number" min={100} max={60000} step={100} value={ackMs} onChange={(e) => setAckMs(Number(e.target.value))} />
            </label>
            <label className="field">
              Manual expiry (s)
              <input className="input" type="number" min={1} value={manualS} onChange={(e) => setManualS(Number(e.target.value))} />
            </label>
          </div>
          {(error || clientError) && (
            <div className="banner error" role="alert">
              <div className="body">{error ?? clientError}</div>
            </div>
          )}
        </div>
        <div className="modal-foot">
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="btn primary" disabled={saving || !!clientError}>
            {saving ? (
              <>
                <span className="spinner" aria-hidden="true" />
                Creating…
              </>
            ) : (
              'Create junction'
            )}
          </button>
        </div>
      </form>
    </dialog>
  );
}
