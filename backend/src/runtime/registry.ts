import { EventEmitter } from 'node:events';
import { createJunction, type EngineInput, type JunctionConfig } from '../domain/index.js';
import { SimulatedController } from '../controller/simulatedController.js';
import type { Repository } from '../persistence/repository.js';
import { JunctionActor } from './junctionActor.js';

export class JunctionNotFound extends Error {
  constructor(id: string) {
    super(`junction ${id} not found`);
    this.name = 'JunctionNotFound';
  }
}

export class JunctionExists extends Error {
  constructor(id: string) {
    super(`junction ${id} already exists`);
    this.name = 'JunctionExists';
  }
}

/** Composition root for the runtime: actors per junction, the controller adapter, the change bus. */
export class JunctionRegistry {
  readonly bus = new EventEmitter();
  readonly controller: SimulatedController;
  private actors = new Map<string, JunctionActor>();

  constructor(
    private readonly repo: Repository,
    private readonly clock: () => number = Date.now,
  ) {
    this.bus.setMaxListeners(1000);
    this.bus.on('error', (err) => console.error('[runtime]', err));
    this.controller = new SimulatedController((junctionId, input) => this.deliver(junctionId, input));
  }

  /** Load every persisted junction and run crash recovery on each. */
  async boot(): Promise<void> {
    for (const state of this.repo.loadJunctions()) {
      this.controller.register(state.id, state.controller.link === 'ONLINE');
      const actor = new JunctionActor(state, this.repo, this.controller, this.bus, this.clock);
      this.actors.set(state.id, actor);
      await actor.submit({ kind: 'RESYNC', reason: 'RESTART' });
    }
  }

  async create(id: string, name: string, config: Partial<JunctionConfig>): Promise<JunctionActor> {
    if (this.actors.has(id) || this.repo.exists(id)) throw new JunctionExists(id);
    const now = this.clock();
    const state = createJunction(id, name, config, now); // throws on unsafe config
    this.repo.insertJunction(state, now);
    this.controller.register(id, true);
    const actor = new JunctionActor(state, this.repo, this.controller, this.bus, this.clock);
    this.actors.set(id, actor);
    await actor.submit({ kind: 'RESYNC', reason: 'CREATED' });
    return actor;
  }

  get(id: string): JunctionActor {
    const actor = this.actors.get(id);
    if (!actor) throw new JunctionNotFound(id);
    return actor;
  }

  has(id: string): boolean {
    return this.actors.has(id);
  }

  list(): JunctionActor[] {
    return [...this.actors.values()];
  }

  stop(): void {
    this.controller.stop();
    for (const a of this.actors.values()) a.stop();
  }

  private deliver(junctionId: string, input: EngineInput): void {
    const actor = this.actors.get(junctionId);
    if (!actor) return;
    actor.submit(input).catch((err) => this.bus.emit('error', err));
  }
}
