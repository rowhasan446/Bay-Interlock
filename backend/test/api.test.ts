import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildServer } from '../src/http/server.js';
import { Repository } from '../src/persistence/repository.js';
import { JunctionRegistry } from '../src/runtime/registry.js';

let dir: string;
let repo: Repository;
let registry: JunctionRegistry;
let app: FastifyInstance;

async function start() {
  repo = new Repository(join(dir, 'test.db'));
  registry = new JunctionRegistry(repo);
  await registry.boot();
  app = buildServer(registry, repo);
  app.log.level = 'silent';
}

async function stop() {
  registry.stop();
  await app.close();
  repo.close();
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitFor<T>(fn: () => Promise<T | null>, timeoutMs = 5000): Promise<T> {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > until) throw new Error('waitFor timed out');
    await sleep(50);
  }
}
let seq = 0;
function event(over: Record<string, unknown> = {}) {
  seq += 1;
  return {
    event_id: `evt-${seq}-${Math.random().toString(36).slice(2, 8)}`,
    junction_id: 'JA',
    direction: 'EAST',
    event_type: 'VEHICLE_ARRIVED',
    vehicle_id: `veh-${seq}`,
    vehicle_type: 'FORKLIFT',
    sequence_no: seq,
    timestamp: new Date().toISOString(),
    ...over,
  };
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'interlock-'));
  await start();
  const res = await app.inject({ method: 'POST', url: '/api/junctions', payload: { id: 'JA', name: 'Junction A' } });
  expect(res.statusCode).toBe(201);
  registry.controller.updateSettings('JA', { latencyMs: 0 });
});

afterEach(async () => {
  await stop();
  rmSync(dir, { recursive: true, force: true });
});

describe('telemetry API', () => {
  it('rejects malformed payloads', async () => {
    const bad = await app.inject({ method: 'POST', url: '/api/telemetry/events', payload: { event_id: 'x' } });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error.code).toBe('VALIDATION_ERROR');
    const badType = await app.inject({ method: 'POST', url: '/api/telemetry/events', payload: event({ vehicle_type: 'BICYCLE' }) });
    expect(badType.statusCode).toBe(400);
    const negSeq = await app.inject({ method: 'POST', url: '/api/telemetry/events', payload: event({ sequence_no: -1 }) });
    expect(negSeq.statusCode).toBe(400);
    const notJson = await app.inject({
      method: 'POST',
      url: '/api/telemetry/events',
      headers: { 'content-type': 'application/json' },
      payload: '{nope',
    });
    expect(notJson.statusCode).toBe(400);
    const unknownJunction = await app.inject({ method: 'POST', url: '/api/telemetry/events', payload: event({ junction_id: 'NOPE' }) });
    expect(unknownJunction.statusCode).toBe(404);
  });

  it('deduplicates by event_id, also when duplicates race each other', async () => {
    const e = event();
    const responses = await Promise.all(
      Array.from({ length: 5 }, () => app.inject({ method: 'POST', url: '/api/telemetry/events', payload: e })),
    );
    const codes = responses.map((r) => r.statusCode).sort();
    expect(codes).toEqual([200, 200, 200, 200, 202]);
    const j = (await app.inject({ method: 'GET', url: '/api/junctions/JA' })).json();
    expect(j.queues.EAST.count).toBe(1);
    const dupes = (await app.inject({ method: 'GET', url: '/api/junctions/JA/history?type=EVENT_DUPLICATE' })).json();
    expect(dupes.items).toHaveLength(4);
  });

  it('keeps a consistent state under a burst of concurrent events', async () => {
    const events = Array.from({ length: 60 }, (_, i) =>
      event({ direction: ['NORTH', 'SOUTH', 'EAST', 'WEST'][i % 4], vehicle_id: `burst-${i}` }),
    );
    const clears = events.slice(0, 20).map((e, i) =>
      event({ event_type: 'VEHICLE_CLEARED', vehicle_id: e.vehicle_id, direction: e.direction, sequence_no: 10_000 + i }),
    );
    // Clears for vehicles that have not arrived yet (out of order) must never push a queue below zero.
    const res = await Promise.all(
      [...clears, ...events].map((p) => app.inject({ method: 'POST', url: '/api/telemetry/events', payload: p })),
    );
    expect(res.every((r) => r.statusCode === 202)).toBe(true);
    const j = (await app.inject({ method: 'GET', url: '/api/junctions/JA' })).json();
    const total = Object.values(j.queues as Record<string, { count: number }>).reduce((a, q) => a + q.count, 0);
    expect(total).toBeGreaterThanOrEqual(40);
    expect(total).toBeLessThanOrEqual(60);
    for (const q of Object.values(j.queues as Record<string, { count: number }>)) expect(q.count).toBeGreaterThanOrEqual(0);
    // Audit versions are monotonic: every input was applied on top of the previous one.
    const h = (await app.inject({ method: 'GET', url: '/api/junctions/JA/history?limit=500' })).json();
    const versions = (h.items as { state_version: number }[]).map((r) => r.state_version).reverse();
    for (let i = 1; i < versions.length; i++) expect(versions[i]).toBeGreaterThanOrEqual(versions[i - 1]!);
  });

  it('accepts a batch and answers per event', async () => {
    const e = event();
    const res = await app.inject({ method: 'POST', url: '/api/telemetry/events', payload: [e, e, { bad: true }] });
    expect(res.statusCode).toBe(207);
    expect(res.json().results.map((r: { status_code: number }) => r.status_code)).toEqual([202, 200, 400]);
  });
});

describe('commands, controller and history', () => {
  it('rejects a manual override during an emergency with 409', async () => {
    await waitFor(async () => ((await app.inject({ method: 'GET', url: '/api/junctions/JA' })).json().step === 'GREEN' ? true : null));
    await app.inject({ method: 'POST', url: '/api/telemetry/events', payload: event({ vehicle_type: 'EMERGENCY' }) });
    const res = await app.inject({
      method: 'POST',
      url: '/api/junctions/JA/commands',
      payload: { type: 'MANUAL_GREEN_REQUEST', direction: 'NORTH', operator_id: 'alice' },
    });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('EMERGENCY_ACTIVE');
    const raw = await app.inject({
      method: 'POST',
      url: '/api/junctions/JA/commands',
      payload: { type: 'SET_SIGNAL', direction: 'NORTH', signal: 'GREEN' },
    });
    expect(raw.statusCode).toBe(400); // raw state writes are not part of the API
  });

  it('NACK puts the junction in DEGRADED; OFFLINE in FAIL_SAFE', async () => {
    await app.inject({ method: 'PUT', url: '/api/controller/JA/settings', payload: { auto_ack: false } });
    await app.inject({ method: 'POST', url: '/api/telemetry/events', payload: event() });
    // Startup ALL_RED ends ~2 s after its ACK; the GREEN command then waits for a manual answer.
    const j = await waitFor(async () => {
      const v = (await app.inject({ method: 'GET', url: '/api/junctions/JA' })).json();
      return v.step === 'GREEN' && v.controller.pending_command ? v : null;
    });
    expect(j.controller.pending_command).not.toBeNull();
    expect(Object.values(j.actual_signals)).not.toContain('GREEN'); // desired GREEN, actual still RED until ACK
    expect(j.in_sync).toBe(false);
    const nack = await app.inject({ method: 'POST', url: '/api/controller/ack', payload: { junction_id: 'JA', response: 'NACK' } });
    expect(nack.statusCode).toBe(200);
    expect(nack.json().junction.mode).toBe('DEGRADED');
    const off = await app.inject({ method: 'POST', url: '/api/controller/ack', payload: { junction_id: 'JA', response: 'OFFLINE' } });
    expect(off.json().junction.mode).toBe('FAIL_SAFE');
    const reset = await app.inject({ method: 'POST', url: '/api/junctions/JA/commands', payload: { type: 'RETURN_TO_AUTOMATIC' } });
    expect(reset.statusCode).toBe(409);
    expect(reset.json().error.code).toBe('CONTROLLER_OFFLINE');
  });

  it('filters history by type, direction and mode, and the log is immutable', async () => {
    await app.inject({ method: 'POST', url: '/api/telemetry/events', payload: event({ direction: 'WEST' }) });
    const byType = (await app.inject({ method: 'GET', url: '/api/junctions/JA/history?type=VEHICLE_ARRIVED' })).json();
    expect(byType.items.every((r: { type: string }) => r.type === 'VEHICLE_ARRIVED')).toBe(true);
    const byDir = (await app.inject({ method: 'GET', url: '/api/junctions/JA/history?direction=NORTH&type=VEHICLE_ARRIVED' })).json();
    expect(byDir.items).toHaveLength(0);
    const byMode = (await app.inject({ method: 'GET', url: '/api/junctions/JA/history?mode=AUTOMATIC' })).json();
    expect(byMode.items.length).toBeGreaterThan(0);
    expect(() => repo.db.prepare('DELETE FROM audit_log').run()).toThrow(/append-only/);
    expect(() => repo.db.prepare("UPDATE audit_log SET type = 'X'").run()).toThrow(/append-only/);
  });

  it('refuses unsafe junction configs and duplicate ids', async () => {
    const unsafe = await app.inject({ method: 'POST', url: '/api/junctions', payload: { id: 'JB', name: 'B', yellow_ms: 1000 } });
    expect(unsafe.statusCode).toBe(400);
    expect(unsafe.json().error.code).toBe('INVALID_CONFIG');
    const dup = await app.inject({ method: 'POST', url: '/api/junctions', payload: { id: 'JA', name: 'again' } });
    expect(dup.statusCode).toBe(409);
  });
});

describe('crash recovery', () => {
  it('restores queues, mode and audit after a restart and records the recovery', async () => {
    const e = event({ vehicle_id: 'persist-me' });
    await app.inject({ method: 'POST', url: '/api/telemetry/events', payload: e });
    await app.inject({ method: 'POST', url: '/api/controller/ack', payload: { junction_id: 'JA', response: 'OFFLINE' } });
    await stop(); // "kill"
    await start();
    const j = (await app.inject({ method: 'GET', url: '/api/junctions/JA' })).json();
    expect(j.queues.EAST.vehicles.map((v: { vehicle_id: string }) => v.vehicle_id)).toContain('persist-me');
    expect(j.mode).toBe('FAIL_SAFE');
    const h = (await app.inject({ method: 'GET', url: '/api/junctions/JA/history?type=SYSTEM_RECOVERY' })).json();
    expect(h.items).toHaveLength(1);
    // idempotency keys survive the restart too
    const again = await app.inject({ method: 'POST', url: '/api/telemetry/events', payload: e });
    expect(again.statusCode).toBe(200);
    expect(again.json().status).toBe('duplicate');
  });
});
