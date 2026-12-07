import { EventEmitter } from 'node:events';
import {
  nextDeadline,
  processInput,
  type AuditDraft,
  type EngineInput,
  type JunctionState,
  type Outcome,
} from '../domain/index.js';
import type { ControllerPort } from '../controller/simulatedController.js';
import { ConcurrencyConflict, type AuditRow, type Repository } from '../persistence/repository.js';

export interface SubmitOptions {
  /** Idempotency key (telemetry event_id / operator request_id). */
  idempotencyKey?: string;
  /** Audit entry to record if the key was already processed. */
  duplicateAudit?: AuditDraft;
}

export type SubmitResult =
  | { duplicate: false; outcome: Outcome; state: JunctionState }
  | { duplicate: true; original: unknown; state: JunctionState };

export interface JunctionChange {
  junctionId: string;
  state: JunctionState;
  audit: AuditRow[];
}

/**
 * Concurrency strategy: one actor (mailbox) per junction.
 *
 * Every input for a junction — telemetry, operator command, controller ACK, timer
 * tick — goes through submit(), which appends it to a promise chain. Inputs are
 * therefore applied strictly one after another, in arrival order, even when HTTP
 * requests arrive milliseconds apart. Inside one step we:
 *   1. check the idempotency key,
 *   2. run the pure engine,
 *   3. commit state + audit + key in one SQLite transaction (version-guarded),
 *   4. only then dispatch controller commands and publish the change.
 * Different junctions never block each other.
 */
export class JunctionActor {
  private chain: Promise<unknown> = Promise.resolve();
  private timer: NodeJS.Timeout | null = null;
  private stopped = false;

  constructor(
    private state: JunctionState,
    private readonly repo: Repository,
    private readonly controller: ControllerPort,
    private readonly bus: EventEmitter,
    private readonly clock: () => number = Date.now,
  ) {}

  get id(): string {
    return this.state.id;
  }

  snapshot(): JunctionState {
    return this.state;
  }

  submit(input: EngineInput, opts: SubmitOptions = {}): Promise<SubmitResult> {
    const run = () => this.apply(input, opts);
    const result = this.chain.then(run, run);
    this.chain = result.catch(() => undefined);
    return result;
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
  }

  private apply(input: EngineInput, opts: SubmitOptions): SubmitResult {
    if (this.stopped) throw new Error('junction actor stopped');
    const now = this.clock();

    if (opts.idempotencyKey) {
      const original = this.repo.getProcessed(opts.idempotencyKey);
      if (original !== undefined) {
        const rows = opts.duplicateAudit ? [this.repo.appendAudit(this.state, opts.duplicateAudit, now)] : [];
        if (rows.length) this.publish(rows);
        return { duplicate: true, original, state: this.state };
      }
    }

    const result = processInput(this.state, input, now);
    let rows: AuditRow[] = [];
    if (result.state.version !== this.state.version || result.audit.length || opts.idempotencyKey) {
      try {
        rows = this.repo.commit({
          previousVersion: this.state.version,
          state: result.state,
          audit: result.audit,
          now,
          idempotency: opts.idempotencyKey ? { key: opts.idempotencyKey, response: result.outcome } : undefined,
        });
      } catch (err) {
        if (err instanceof ConcurrencyConflict) {
          // Another writer won: reload the authoritative state; the caller may retry.
          const fresh = this.repo.loadJunction(this.state.id);
          if (fresh) this.state = fresh;
          this.schedule();
        }
        throw err;
      }
    }
    this.state = result.state;
    for (const cmd of result.commands) this.controller.send(cmd);
    this.publish(rows);
    this.schedule();
    return { duplicate: false, outcome: result.outcome, state: this.state };
  }

  private publish(audit: AuditRow[]): void {
    const change: JunctionChange = { junctionId: this.state.id, state: this.state, audit };
    this.bus.emit('change', change);
  }

  /** Single non-blocking timer per junction, aimed at the engine's next deadline. */
  private schedule(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (this.stopped) return;
    const now = this.clock();
    const deadline = nextDeadline(this.state, now);
    if (deadline === null) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.submit({ kind: 'TICK' }).catch((err) => this.bus.emit('error', err));
    }, Math.max(0, deadline - now));
  }
}
