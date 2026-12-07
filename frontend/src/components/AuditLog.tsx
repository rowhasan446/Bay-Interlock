import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, ApiError } from '../lib/api';
import { clock } from '../lib/format';
import { DIRECTIONS, MODES, type AuditRow, type Direction, type Mode } from '../lib/types';

interface Props {
  junctionId: string;
  liveRows: AuditRow[];
  offline: boolean;
}

const BAD = /REJECTED|NACK|TIMEOUT|VIOLATION|OFFLINE|FAIL_SAFE|UNKNOWN/;
const WARN = /STALE|DUPLICATE|IGNORED|CANCELLED|WITHOUT|EXPIRED|LATE|HELD|COMMAND_SENT|EMERGENCY/;
const GOOD = /ACK|RECOVERED|CLEARED|ONLINE|RESET/;
const INFO = /SIGNAL_STEP|PHASE_SELECTED|MODE_CHANGED|MANUAL/;

function tone(type: string): string {
  if (BAD.test(type)) return 't-bad';
  if (GOOD.test(type)) return 't-good';
  if (WARN.test(type)) return 't-warn';
  if (INFO.test(type)) return 't-info';
  return '';
}

function summarize(detail: Record<string, unknown>): string {
  const parts: string[] = [];
  for (const [k, v] of Object.entries(detail)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'scores' && Array.isArray(v)) {
      parts.push(v.map((s: { phase: string; score: number }) => `${s.phase} ${s.score}`).join(' / '));
    } else if (typeof v === 'object') {
      const entries = Object.entries(v as Record<string, unknown>);
      parts.push(`${k}: ${entries.map(([a, b]) => `${a.slice(0, 1)}=${String(b)}`).join(' ')}`);
    } else {
      parts.push(`${k}=${String(v)}`);
    }
  }
  const s = parts.join(' · ');
  return s.length > 150 ? `${s.slice(0, 147)}…` : s;
}

function matches(row: AuditRow, f: { type: string; direction: string; mode: string }): boolean {
  if (f.type && row.type !== f.type) return false;
  if (f.mode && row.mode !== f.mode) return false;
  if (f.direction) {
    const axis = f.direction === 'NORTH' || f.direction === 'SOUTH' ? 'NS' : 'EW';
    if (row.direction !== f.direction && !(row.direction === null && row.phase === axis)) return false;
  }
  return true;
}

export function AuditLog({ junctionId, liveRows, offline }: Props) {
  const [type, setType] = useState('');
  const [direction, setDirection] = useState<Direction | ''>('');
  const [mode, setMode] = useState<Mode | ''>('');
  const [items, setItems] = useState<AuditRow[]>([]);
  const [types, setTypes] = useState<string[]>([]);
  const [nextBefore, setNextBefore] = useState<number | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const loadedMax = useRef(0);

  const load = useCallback(
    async (beforeId?: number) => {
      setLoading(true);
      setError(null);
      try {
        const res = await api.history(junctionId, { type, direction, mode, beforeId, limit: 50 });
        setTypes(res.available_types);
        setNextBefore(res.next_before_id);
        if (beforeId) setItems((prev) => [...prev, ...res.items]);
        else {
          setItems(res.items);
          loadedMax.current = res.items[0]?.id ?? 0;
        }
      } catch (e) {
        setError(e instanceof ApiError ? e.message : 'Could not load the audit log');
      } finally {
        setLoading(false);
      }
    },
    [junctionId, type, direction, mode],
  );

  useEffect(() => {
    void load();
  }, [load]);

  // Reload when the backend comes back, so nothing written meanwhile is missed.
  const wasOffline = useRef(offline);
  useEffect(() => {
    if (wasOffline.current && !offline) void load();
    wasOffline.current = offline;
  }, [offline, load]);

  const rows = useMemo(() => {
    const filters = { type, direction, mode };
    const seen = new Set<number>();
    const merged: AuditRow[] = [];
    for (const r of [...liveRows.filter((r) => matches(r, filters)), ...items]) {
      if (seen.has(r.id)) continue;
      seen.add(r.id);
      merged.push(r);
    }
    return merged.sort((a, b) => b.id - a.id);
  }, [liveRows, items, type, direction, mode]);

  const typeOptions = useMemo(() => {
    const all = new Set(types);
    for (const r of liveRows) all.add(r.type);
    return [...all].sort();
  }, [types, liveRows]);

  return (
    <section className="panel" aria-label="Audit log">
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 12, alignItems: 'flex-end', marginBottom: 14 }}>
        <h2 style={{ marginRight: 'auto' }}>
          Audit log <span className="muted" style={{ fontWeight: 400 }}>· immutable · newest first</span>
        </h2>
        <label className="field">
          Event type
          <select className="select" style={{ minWidth: 200 }} value={type} onChange={(e) => setType(e.target.value)}>
            <option value="">All events</option>
            {typeOptions.map((t) => (
              <option key={t} value={t}>
                {t}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          Direction
          <select className="select" style={{ minWidth: 120 }} value={direction} onChange={(e) => setDirection(e.target.value as Direction | '')}>
            <option value="">Any</option>
            {DIRECTIONS.map((d) => (
              <option key={d} value={d}>
                {d}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          Mode
          <select className="select" style={{ minWidth: 140 }} value={mode} onChange={(e) => setMode(e.target.value as Mode | '')}>
            <option value="">Any</option>
            {MODES.map((m) => (
              <option key={m} value={m}>
                {m}
              </option>
            ))}
          </select>
        </label>
      </div>
      {error && <p className="hint" style={{ color: 'var(--red-text)', marginBottom: 10 }}>{error}</p>}
      <div className="scroll-x">
        <table className="table audit-table">
          <thead>
            <tr>
              <th>Time</th>
              <th>#</th>
              <th>Event</th>
              <th>Dir</th>
              <th>Mode</th>
              <th>Detail</th>
              <th>Source</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.id} className={r.id > loadedMax.current ? 'fresh' : undefined}>
                <td>{clock(r.ts, true)}</td>
                <td className="t-dim">{r.id}</td>
                <td className={tone(r.type)}>{r.type}</td>
                <td>{r.direction ?? r.phase ?? '—'}</td>
                <td>{r.mode}</td>
                <td title={JSON.stringify(r.detail, null, 2)}>{summarize(r.detail)}</td>
                <td className="t-dim">{r.source}</td>
              </tr>
            ))}
            {loading && rows.length === 0 &&
              [0, 1, 2].map((i) => (
                <tr key={`sk${i}`}>
                  <td colSpan={7}>
                    <div className="skeleton" style={{ width: `${70 - i * 15}%` }} />
                  </td>
                </tr>
              ))}
            {!loading && rows.length === 0 && (
              <tr>
                <td colSpan={7} className="t-dim">
                  No entries match these filters.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      {nextBefore && (
        <button className="btn" style={{ marginTop: 12 }} disabled={loading} onClick={() => void load(nextBefore)}>
          {loading ? 'Loading…' : 'Load older entries'}
        </button>
      )}
    </section>
  );
}
