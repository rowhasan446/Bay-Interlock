import type { ConnectionState, JunctionSummary, Mode } from '../lib/types';

const CONNECTION_LABEL: Record<ConnectionState, string> = {
  connecting: 'CONNECTING…',
  live: 'LIVE · SSE',
  polling: 'RECONNECTING · POLLING',
  offline: 'OFFLINE',
};

interface Props {
  junctions: JunctionSummary[] | null;
  selectedId: string | null;
  connection: ConnectionState;
  mode: Mode | null;
  onSelect: (id: string) => void;
  onNewJunction: () => void;
}

export function Header({ junctions, selectedId, connection, mode, onSelect, onNewJunction }: Props) {
  return (
    <header className="header">
      <div className="brand">
        <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="#79b8ff" strokeWidth="2" aria-hidden="true">
          <rect x="7" y="2" width="10" height="20" rx="3" />
          <circle cx="12" cy="7" r="1.6" />
          <circle cx="12" cy="12" r="1.6" />
          <circle cx="12" cy="17" r="1.6" />
        </svg>
        <b>Bay Interlock</b>
        <span className="muted">Operator Console</span>
      </div>
      <div className="junction-picker">
        <label htmlFor="junction">Junction</label>
        <select
          id="junction"
          className="select"
          value={selectedId ?? ''}
          disabled={!junctions?.length}
          onChange={(e) => onSelect(e.target.value)}
        >
          {!junctions && <option>Loading…</option>}
          {junctions?.map((j) => (
            <option key={j.id} value={j.id}>
              {j.name} ({j.id})
            </option>
          ))}
        </select>
        <button className="btn ghost" onClick={onNewJunction}>
          + New junction
        </button>
      </div>
      <div className="spacer" />
      <span className={`pill ${connection}`} role="status">
        <span className="dot" />
        {CONNECTION_LABEL[connection]}
      </span>
      {mode && <span className={`mode-badge mode-${mode}`}>MODE: {mode.replace('_', ' ')}</span>}
    </header>
  );
}
