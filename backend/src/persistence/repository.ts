import Database from 'better-sqlite3';
import { phaseOf, type AuditDraft, type Direction, type JunctionState } from '../domain/index.js';

export class ConcurrencyConflict extends Error {
  constructor(junctionId: string, expected: number) {
    super(`junction ${junctionId} was modified concurrently (expected version ${expected})`);
    this.name = 'ConcurrencyConflict';
  }
}

export interface AuditRow {
  id: number;
  junction_id: string;
  ts: string;
  state_version: number;
  type: string;
  direction: string | null;
  phase: string | null;
  mode: string;
  step: string;
  source: string;
  detail: Record<string, unknown>;
}

export interface HistoryQuery {
  types?: string[];
  direction?: Direction;
  mode?: string;
  source?: string;
  beforeId?: number;
  limit?: number;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS junctions (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  state       TEXT NOT NULL,          -- full JunctionState as JSON
  version     INTEGER NOT NULL,       -- optimistic concurrency token
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS audit_log (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  junction_id   TEXT NOT NULL REFERENCES junctions(id),
  ts            INTEGER NOT NULL,
  state_version INTEGER NOT NULL,
  type          TEXT NOT NULL,
  direction     TEXT,
  phase         TEXT,
  mode          TEXT NOT NULL,
  step          TEXT NOT NULL,
  source        TEXT NOT NULL,
  detail        TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS audit_by_junction ON audit_log (junction_id, id);

-- The audit log is immutable: the database itself refuses changes.
CREATE TRIGGER IF NOT EXISTS audit_log_no_update BEFORE UPDATE ON audit_log
BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END;
CREATE TRIGGER IF NOT EXISTS audit_log_no_delete BEFORE DELETE ON audit_log
BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END;

-- Idempotency keys (telemetry event_id, operator request_id) with the original response.
CREATE TABLE IF NOT EXISTS processed_requests (
  key          TEXT PRIMARY KEY,
  junction_id  TEXT NOT NULL,
  received_at  INTEGER NOT NULL,
  response     TEXT NOT NULL
);
`;

export class Repository {
  readonly db: Database.Database;

  constructor(file: string) {
    this.db = new Database(file);
    this.db.pragma('journal_mode = WAL');
    // FULL: a committed transition/audit entry survives power loss, not just a process crash.
    this.db.pragma('synchronous = FULL');
    this.db.pragma('foreign_keys = ON');
    this.db.exec(SCHEMA);
  }

  close(): void {
    this.db.close();
  }

  loadJunctions(): JunctionState[] {
    const rows = this.db.prepare('SELECT state FROM junctions ORDER BY created_at, id').all() as { state: string }[];
    return rows.map((r) => JSON.parse(r.state) as JunctionState);
  }

  loadJunction(id: string): JunctionState | null {
    const row = this.db.prepare('SELECT state FROM junctions WHERE id = ?').get(id) as { state: string } | undefined;
    return row ? (JSON.parse(row.state) as JunctionState) : null;
  }

  exists(id: string): boolean {
    return !!this.db.prepare('SELECT 1 FROM junctions WHERE id = ?').get(id);
  }

  insertJunction(state: JunctionState, now: number): void {
    this.db
      .prepare('INSERT INTO junctions (id, name, state, version, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(state.id, state.name, JSON.stringify(state), state.version, now, now);
  }

  /**
   * Persist a state transition, its audit entries and (optionally) an idempotency
   * key in ONE transaction. The UPDATE is guarded by the previous version, so a
   * second writer working from a stale copy fails instead of overwriting.
   */
  commit(args: {
    previousVersion: number;
    state: JunctionState;
    audit: AuditDraft[];
    now: number;
    idempotency?: { key: string; response: unknown };
  }): AuditRow[] {
    const { previousVersion, state, audit, now, idempotency } = args;
    const tx = this.db.transaction(() => {
      if (state.version !== previousVersion) {
        const res = this.db
          .prepare('UPDATE junctions SET state = ?, version = ?, updated_at = ? WHERE id = ? AND version = ?')
          .run(JSON.stringify(state), state.version, now, state.id, previousVersion);
        if (res.changes !== 1) throw new ConcurrencyConflict(state.id, previousVersion);
      }
      const rows = audit.map((a) => this.insertAudit(state, a, now));
      if (idempotency) {
        this.db
          .prepare('INSERT INTO processed_requests (key, junction_id, received_at, response) VALUES (?, ?, ?, ?)')
          .run(idempotency.key, state.id, now, JSON.stringify(idempotency.response));
      }
      return rows;
    });
    return tx();
  }

  /** Audit entry that does not come with a state change (e.g. a rejected duplicate). */
  appendAudit(state: JunctionState, draft: AuditDraft, now: number): AuditRow {
    return this.insertAudit(state, draft, now);
  }

  private insertAudit(state: JunctionState, a: AuditDraft, now: number): AuditRow {
    const detail = JSON.stringify(a.detail);
    const res = this.db
      .prepare(
        `INSERT INTO audit_log (junction_id, ts, state_version, type, direction, phase, mode, step, source, detail)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(state.id, now, state.version, a.type, a.direction ?? null, a.phase ?? null, state.mode, state.step, a.source, detail);
    return {
      id: Number(res.lastInsertRowid),
      junction_id: state.id,
      ts: new Date(now).toISOString(),
      state_version: state.version,
      type: a.type,
      direction: a.direction ?? null,
      phase: a.phase ?? null,
      mode: state.mode,
      step: state.step,
      source: a.source,
      detail: a.detail,
    };
  }

  getProcessed(key: string): unknown | undefined {
    const row = this.db.prepare('SELECT response FROM processed_requests WHERE key = ?').get(key) as
      | { response: string }
      | undefined;
    return row ? JSON.parse(row.response) : undefined;
  }

  history(junctionId: string, q: HistoryQuery): AuditRow[] {
    const where = ['junction_id = ?'];
    const params: unknown[] = [junctionId];
    if (q.types?.length) {
      where.push(`type IN (${q.types.map(() => '?').join(',')})`);
      params.push(...q.types);
    }
    if (q.direction) {
      // Entries about a whole phase (e.g. SIGNAL_STEP for NS) match each of its directions.
      where.push('(direction = ? OR (direction IS NULL AND phase = ?))');
      params.push(q.direction, phaseOf(q.direction));
    }
    if (q.mode) {
      where.push('mode = ?');
      params.push(q.mode);
    }
    if (q.source) {
      where.push('source = ?');
      params.push(q.source);
    }
    if (q.beforeId) {
      where.push('id < ?');
      params.push(q.beforeId);
    }
    const limit = Math.min(Math.max(q.limit ?? 100, 1), 500);
    const rows = this.db
      .prepare(`SELECT * FROM audit_log WHERE ${where.join(' AND ')} ORDER BY id DESC LIMIT ${limit}`)
      .all(...params) as (Omit<AuditRow, 'detail' | 'ts'> & { detail: string; ts: number })[];
    return rows.map((r) => ({ ...r, ts: new Date(r.ts).toISOString(), detail: JSON.parse(r.detail) }));
  }

  historyTypes(junctionId: string): string[] {
    const rows = this.db
      .prepare('SELECT DISTINCT type FROM audit_log WHERE junction_id = ? ORDER BY type')
      .all(junctionId) as { type: string }[];
    return rows.map((r) => r.type);
  }
}
