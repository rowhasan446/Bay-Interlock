import type { AuditRow, ConnectionState, JunctionSummary, JunctionView } from './types';

export interface Banner {
  id: string;
  kind: 'error' | 'warning' | 'success';
  title: string;
  message: string;
  lines?: string[];
}

export interface AppState {
  junctions: JunctionSummary[] | null;
  selectedId: string | null;
  view: JunctionView | null;
  /** Local time the current view arrived; used to count timers down smoothly. */
  receivedAt: number;
  connection: ConnectionState;
  /** Last time we had a confirmed state from the server. */
  lastGoodAt: number | null;
  liveAudit: AuditRow[];
  banners: Banner[];
  /** Keys of actions waiting for the server (buttons show a busy state). */
  busy: Record<string, boolean>;
}

export type Action =
  | { type: 'junctions'; junctions: JunctionSummary[] }
  | { type: 'select'; id: string }
  | { type: 'snapshot'; view: JunctionView }
  | { type: 'audit'; rows: AuditRow[] }
  | { type: 'connection'; state: ConnectionState }
  | { type: 'banner'; banner: Omit<Banner, 'id'> & { id?: string } }
  | { type: 'dismiss'; id: string }
  | { type: 'busy'; key: string; on: boolean };

export const initialState: AppState = {
  junctions: null,
  selectedId: null,
  view: null,
  receivedAt: 0,
  connection: 'connecting',
  lastGoodAt: null,
  liveAudit: [],
  banners: [],
  busy: {},
};

export function reducer(state: AppState, action: Action): AppState {
  switch (action.type) {
    case 'junctions': {
      const list = Array.isArray(action.junctions) ? action.junctions : [];
      const selectedId = state.selectedId ?? list[0]?.id ?? null;
      return { ...state, junctions: list, selectedId };
    }
    case 'select':
      if (action.id === state.selectedId) return state;
      return { ...state, selectedId: action.id, view: null, liveAudit: [], connection: 'connecting', busy: {} };
    case 'snapshot':
      // Ignore late snapshots of a junction we already navigated away from,
      // and out-of-order ones (polling and SSE can overlap briefly).
      if (action.view.id !== state.selectedId) return state;
      if (state.view && state.view.id === action.view.id && action.view.version < state.view.version) return state;
      return { ...state, view: action.view, receivedAt: Date.now(), lastGoodAt: Date.now() };
    case 'audit': {
      const rows = action.rows.filter((r) => r.junction_id === state.selectedId);
      if (!rows.length) return state;
      return { ...state, liveAudit: [...rows.reverse(), ...state.liveAudit].slice(0, 200) };
    }
    case 'connection':
      return state.connection === action.state ? state : { ...state, connection: action.state };
    case 'banner': {
      const id = action.banner.id ?? crypto.randomUUID();
      const banners = [...state.banners.filter((b) => b.id !== id), { ...action.banner, id }].slice(-4);
      return { ...state, banners };
    }
    case 'dismiss':
      return { ...state, banners: state.banners.filter((b) => b.id !== action.id) };
    case 'busy': {
      const busy = { ...state.busy };
      if (action.on) busy[action.key] = true;
      else delete busy[action.key];
      return { ...state, busy };
    }
  }
}
