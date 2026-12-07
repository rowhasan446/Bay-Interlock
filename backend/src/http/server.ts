import Fastify, { type FastifyInstance, type FastifyReply } from 'fastify';
import cors from '@fastify/cors';
import { ZodError } from 'zod';
import { phaseOf, type JunctionState, type OperatorCommand } from '../domain/index.js';
import { ConcurrencyConflict, type Repository } from '../persistence/repository.js';
import type { JunctionChange } from '../runtime/junctionActor.js';
import { JunctionExists, JunctionNotFound, type JunctionRegistry } from '../runtime/registry.js';
import { junctionView } from '../runtime/view.js';
import {
  controllerAckSchema,
  controllerSettingsSchema,
  createJunctionSchema,
  historyQuerySchema,
  operatorCommandSchema,
  telemetryEventSchema,
} from './schemas.js';

class ApiError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
  }
}

const MAX_BATCH = 100;

/**
 * CORS_ORIGIN: comma-separated list of allowed browser origins (e.g. the Vercel URL).
 * Unset = allow any origin (fine for local development and demos).
 */
const ALLOWED_ORIGINS = (process.env.CORS_ORIGIN ?? '')
  .split(',')
  .map((o) => o.trim().replace(/\/+$/, ''))
  .filter(Boolean);

function isAllowedOrigin(origin: string | undefined): boolean {
  if (!origin) return true; // same-origin / curl
  return ALLOWED_ORIGINS.length === 0 || ALLOWED_ORIGINS.includes(origin);
}

export function buildServer(registry: JunctionRegistry, repo: Repository, clock: () => number = Date.now): FastifyInstance {
  const app = Fastify({ logger: { level: process.env.LOG_LEVEL ?? 'info' } });
  app.register(cors, { origin: (origin, cb) => cb(null, isAllowedOrigin(origin)) });

  const view = (s: JunctionState) => junctionView(s, registry.controller.getSettings(s.id), clock());
  const actorFor = (id: string) => registry.get(id);

  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof ApiError) {
      return sendError(reply, err.statusCode, err.code, err.message, err.details);
    }
    if (err instanceof ZodError) {
      return sendError(reply, 400, 'VALIDATION_ERROR', 'request body/query is invalid', err.issues);
    }
    if (err instanceof JunctionNotFound) return sendError(reply, 404, 'JUNCTION_NOT_FOUND', err.message);
    if (err instanceof JunctionExists) return sendError(reply, 409, 'JUNCTION_EXISTS', err.message);
    if (err instanceof ConcurrencyConflict) {
      return sendError(reply, 503, 'CONCURRENT_MODIFICATION', `${err.message}; retry the request`);
    }
    const e = err as { statusCode?: number; message?: string };
    if (e.statusCode && e.statusCode < 500) {
      // e.g. malformed JSON body from Fastify's parser
      return sendError(reply, e.statusCode, 'MALFORMED_REQUEST', e.message ?? 'bad request');
    }
    app.log.error(err);
    return sendError(reply, 500, 'INTERNAL_ERROR', 'unexpected server error');
  });

  // ------------------------------------------------------------------ health

  app.get('/api/health', async () => ({ status: 'ok', time: new Date(clock()).toISOString(), junctions: registry.list().length }));

  // ------------------------------------------------------------------ telemetry

  async function ingest(raw: unknown): Promise<{ code: number; body: Record<string, unknown> }> {
    const parsed = telemetryEventSchema.safeParse(raw);
    if (!parsed.success) {
      const eventId = (raw as { event_id?: unknown } | null)?.event_id;
      return {
        code: 400,
        body: { error: { code: 'VALIDATION_ERROR', message: 'malformed telemetry event', details: parsed.error.issues }, event_id: eventId ?? null },
      };
    }
    const ev = parsed.data;
    if (!registry.has(ev.junction_id)) {
      return { code: 404, body: { error: { code: 'JUNCTION_NOT_FOUND', message: `junction ${ev.junction_id} not found` }, event_id: ev.event_id } };
    }
    const actor = actorFor(ev.junction_id);
    const timestamp = typeof ev.timestamp === 'number' ? ev.timestamp : Date.parse(ev.timestamp);
    const result = await actor.submit(
      {
        kind: 'TELEMETRY',
        event: {
          eventId: ev.event_id,
          junctionId: ev.junction_id,
          direction: ev.direction,
          eventType: ev.event_type,
          vehicleId: ev.vehicle_id,
          vehicleType: ev.vehicle_type,
          sequenceNo: ev.sequence_no,
          timestamp,
        },
      },
      {
        idempotencyKey: `event:${ev.event_id}`,
        duplicateAudit: {
          type: 'EVENT_DUPLICATE',
          source: 'telemetry',
          direction: ev.direction,
          detail: { eventId: ev.event_id, vehicleId: ev.vehicle_id, sequenceNo: ev.sequence_no, note: 'already processed; ignored' },
        },
      },
    );
    if (result.duplicate) {
      return { code: 200, body: { status: 'duplicate', event_id: ev.event_id, original: result.original } };
    }
    const o = result.outcome;
    if (!o.ok) return { code: 422, body: { error: { code: o.code, message: o.message }, event_id: ev.event_id } };
    return { code: 202, body: { status: o.status, message: o.message, event_id: ev.event_id, junction_version: result.state.version } };
  }

  app.post('/api/telemetry/events', async (req, reply) => {
    if (Array.isArray(req.body)) {
      if (req.body.length === 0 || req.body.length > MAX_BATCH) {
        throw new ApiError(400, 'VALIDATION_ERROR', `a batch must contain 1–${MAX_BATCH} events`);
      }
      const results = [];
      for (const item of req.body) results.push(await ingest(item)); // in order
      return reply.code(207).send({ results: results.map((r) => ({ status_code: r.code, ...r.body })) });
    }
    const r = await ingest(req.body);
    return reply.code(r.code).send(r.body);
  });

  // ------------------------------------------------------------------ junctions

  app.get('/api/junctions', async () =>
    registry.list().map((a) => {
      const s = a.snapshot();
      return { id: s.id, name: s.name, mode: s.mode, step: s.step, active_phase: s.activePhase, controller_link: s.controller.link };
    }),
  );

  app.post('/api/junctions', async (req, reply) => {
    const b = createJunctionSchema.parse(req.body);
    const config = Object.fromEntries(
      Object.entries({
        approaches: b.approaches,
        yellowMs: b.yellow_ms,
        allRedMs: b.all_red_ms,
        minGreenMs: b.min_green_ms,
        maxGreenMs: b.max_green_ms,
        ackTimeoutMs: b.ack_timeout_ms,
        manualExpiryMs: b.manual_expiry_ms,
        starvationMs: b.starvation_ms,
        emergencyMaxMs: b.emergency_max_ms,
      }).filter(([, v]) => v !== undefined),
    );
    let actor;
    try {
      actor = await registry.create(b.id, b.name, config);
    } catch (err) {
      if (err instanceof JunctionExists) throw err;
      throw new ApiError(400, 'INVALID_CONFIG', (err as Error).message);
    }
    return reply.code(201).send(view(actor.snapshot()));
  });

  app.get<{ Params: { id: string } }>('/api/junctions/:id', async (req) => view(actorFor(req.params.id).snapshot()));

  app.post<{ Params: { id: string } }>('/api/junctions/:id/commands', async (req, reply) => {
    const actor = actorFor(req.params.id);
    const c = operatorCommandSchema.parse(req.body);
    const command: OperatorCommand =
      c.type === 'MANUAL_GREEN_REQUEST'
        ? { type: 'MANUAL_GREEN_REQUEST', phase: c.phase ?? phaseOf(c.direction!), operatorId: c.operator_id }
        : { type: 'RETURN_TO_AUTOMATIC', operatorId: c.operator_id };
    const result = await actor.submit(
      { kind: 'OPERATOR_COMMAND', command },
      c.request_id ? { idempotencyKey: `command:${actor.id}:${c.request_id}` } : {},
    );
    if (result.duplicate) {
      return reply.code(200).send({ status: 'duplicate', original: result.original, junction: view(result.state) });
    }
    const o = result.outcome;
    if (!o.ok) return sendError(reply, 409, o.code, o.message, { junction: view(result.state) });
    return reply.code(202).send({ status: o.status, message: o.message, junction: view(result.state) });
  });

  app.get<{ Params: { id: string }; Querystring: Record<string, string> }>('/api/junctions/:id/history', async (req) => {
    actorFor(req.params.id);
    const q = historyQuerySchema.parse(req.query);
    const items = repo.history(req.params.id, {
      types: q.type?.split(',').map((t) => t.trim()).filter(Boolean),
      direction: q.direction,
      mode: q.mode,
      source: q.source,
      beforeId: q.before_id,
      limit: q.limit,
    });
    const limit = q.limit ?? 100;
    return {
      items,
      next_before_id: items.length === limit ? items[items.length - 1]!.id : null,
      available_types: repo.historyTypes(req.params.id),
    };
  });

  // Server-Sent Events: a snapshot on every change (plus once a second for timers) and new audit rows.
  app.get<{ Params: { id: string } }>('/api/junctions/:id/stream', (req, reply) => {
    const actor = actorFor(req.params.id);
    const origin = req.headers.origin;
    if (!isAllowedOrigin(origin)) throw new ApiError(403, 'ORIGIN_NOT_ALLOWED', `origin ${origin} is not allowed`);
    // Hijacked replies bypass Fastify hooks, so the CORS header is set by hand here.
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
      ...(origin ? { 'Access-Control-Allow-Origin': origin, Vary: 'Origin' } : {}),
    });
    const send = (event: string, data: unknown) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    res.write('retry: 2000\n\n');
    send('snapshot', view(actor.snapshot()));
    const onChange = (c: JunctionChange) => {
      if (c.junctionId !== actor.id) return;
      send('snapshot', view(c.state));
      if (c.audit.length) send('audit', c.audit);
    };
    registry.bus.on('change', onChange);
    const tick = setInterval(() => send('snapshot', view(actor.snapshot())), 1000);
    req.raw.on('close', () => {
      clearInterval(tick);
      registry.bus.off('change', onChange);
    });
  });

  // ------------------------------------------------------------------ controller simulation

  app.post('/api/controller/ack', async (req, reply) => {
    const b = controllerAckSchema.parse(req.body);
    const actor = actorFor(b.junction_id);
    const sim = registry.controller;

    if (b.response === 'OFFLINE' || b.response === 'ONLINE') {
      sim.setOnline(actor.id, b.response === 'ONLINE');
      const r = await actor.submit({ kind: 'CONTROLLER_LINK', link: b.response });
      return reply.code(202).send({ status: b.response === 'ONLINE' ? 'online' : 'offline', junction: view(r.state) });
    }
    if (!sim.getSettings(actor.id).online) {
      throw new ApiError(409, 'CONTROLLER_OFFLINE', 'an offline controller cannot answer; send ONLINE first');
    }
    const commandId = b.command_id ?? actor.snapshot().controller.pending?.commandId;
    if (!commandId) throw new ApiError(409, 'NO_PENDING_COMMAND', 'no command is waiting for a controller response');

    if (b.response === 'DELAYED_ACK') {
      const delay = b.delay_ms ?? 4000;
      sim.respond(actor.id, commandId, 'ACK', delay);
      return reply.code(202).send({ status: 'scheduled', command_id: commandId, delay_ms: delay });
    }
    const r = await actor.submit({ kind: 'CONTROLLER_RESPONSE', commandId, result: b.response, reason: b.reason });
    if (r.duplicate) throw new Error('unexpected duplicate');
    if (!r.outcome.ok) return sendError(reply, 409, r.outcome.code, r.outcome.message);
    return reply.code(200).send({ status: r.outcome.status, command_id: commandId, junction: view(r.state) });
  });

  app.put<{ Params: { junctionId: string } }>('/api/controller/:junctionId/settings', async (req) => {
    const actor = actorFor(req.params.junctionId);
    const b = controllerSettingsSchema.parse(req.body);
    const settings = registry.controller.updateSettings(actor.id, {
      ...(b.auto_ack !== undefined && { autoAck: b.auto_ack }),
      ...(b.latency_ms !== undefined && { latencyMs: b.latency_ms }),
    });
    // Turning auto-ACK back on answers a command that is still waiting.
    const pending = actor.snapshot().controller.pending;
    if (b.auto_ack && pending && settings.online) {
      registry.controller.respond(actor.id, pending.commandId, 'ACK', settings.latencyMs);
    }
    return { auto_ack: settings.autoAck, latency_ms: settings.latencyMs, online: settings.online };
  });

  return app;
}

function sendError(reply: FastifyReply, status: number, code: string, message: string, details?: unknown) {
  return reply.code(status).send({ error: { code, message, ...(details !== undefined && { details }) } });
}
