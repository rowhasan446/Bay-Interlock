import type { ControllerCommand, EngineInput } from '../domain/index.js';

/**
 * Controller adapter port. A real deployment would implement this against a PLC
 * (Modbus/OPC-UA/MQTT). The engine only ever sees ACK / NACK / link changes coming
 * back as inputs — sending a command never changes `actual` by itself.
 */
export interface ControllerPort {
  send(command: ControllerCommand): void;
}

export type Deliver = (junctionId: string, input: EngineInput) => void;

export interface SimSettings {
  /** Answer every command with ACK automatically after latencyMs. */
  autoAck: boolean;
  latencyMs: number;
  online: boolean;
}

/**
 * Simulated PLC/signal controller. By default it ACKs every command after a short
 * latency. Faults are injected through POST /api/controller/ack (manual ACK, NACK,
 * delayed ACK, OFFLINE/ONLINE) and PUT /api/controller/:id/settings (auto-ack off).
 * All waiting uses timers — nothing ever blocks a request handler.
 */
export class SimulatedController implements ControllerPort {
  private settings = new Map<string, SimSettings>();
  private timers = new Set<NodeJS.Timeout>();

  constructor(private readonly deliver: Deliver) {}

  register(junctionId: string, online: boolean): void {
    if (!this.settings.has(junctionId)) {
      this.settings.set(junctionId, { autoAck: true, latencyMs: 300, online });
    }
  }

  getSettings(junctionId: string): SimSettings {
    return this.settings.get(junctionId) ?? { autoAck: true, latencyMs: 300, online: true };
  }

  updateSettings(junctionId: string, patch: Partial<Pick<SimSettings, 'autoAck' | 'latencyMs'>>): SimSettings {
    const next = { ...this.getSettings(junctionId), ...patch };
    this.settings.set(junctionId, next);
    return next;
  }

  send(command: ControllerCommand): void {
    const s = this.getSettings(command.junctionId);
    if (!s.online || !s.autoAck) return; // offline: silence; manual mode: operator answers
    this.later(s.latencyMs, () => {
      if (this.getSettings(command.junctionId).online) {
        this.deliver(command.junctionId, { kind: 'CONTROLLER_RESPONSE', commandId: command.commandId, result: 'ACK' });
      }
    });
  }

  respond(junctionId: string, commandId: string, result: 'ACK' | 'NACK', delayMs = 0, reason?: string): void {
    const fire = () =>
      this.deliver(junctionId, { kind: 'CONTROLLER_RESPONSE', commandId, result, reason });
    if (delayMs > 0) this.later(delayMs, fire);
    else fire();
  }

  /** Flip the simulated link. The caller reports it to the engine as a CONTROLLER_LINK input. */
  setOnline(junctionId: string, online: boolean): void {
    this.settings.set(junctionId, { ...this.getSettings(junctionId), online });
  }

  stop(): void {
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
  }

  private later(ms: number, fn: () => void): void {
    const t = setTimeout(() => {
      this.timers.delete(t);
      fn();
    }, ms);
    this.timers.add(t);
  }
}
