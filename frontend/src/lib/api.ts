import type { Direction, HistoryResponse, JunctionSummary, JunctionView, Mode, VehicleType } from './types';

/**
 * Backend origin. Empty in development (Vite proxies /api to the local API).
 * In production set VITE_API_URL at build time, e.g. https://bay-interlock-api.onrender.com
 */
export const API_BASE = `${(import.meta.env.VITE_API_URL ?? '').replace(/\/+$/, '')}/api`;

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly body?: unknown,
  ) {
    super(message);
  }
  /** True when the backend could not be reached at all. */
  get offline(): boolean {
    return this.status === 0 || this.code === 'BACKEND_OFFLINE';
  }
}

async function request<T>(method: string, path: string, body?: unknown): Promise<{ status: number; data: T }> {
  let res: Response;
  try {
    res = await fetch(`${API_BASE}${path}`, {
      method,
      headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new ApiError(0, 'BACKEND_OFFLINE', 'Backend unreachable');
  }
  const text = await res.text();
  let data: unknown = null;
  let parsed = true;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
    parsed = false;
  }
  // An HTML page instead of JSON means we hit the static host, not the API
  // (VITE_API_URL missing or wrong at build time). Treat it as unreachable.
  if (res.ok && !parsed) {
    throw new ApiError(0, 'BACKEND_OFFLINE', `Expected JSON from ${API_BASE}${path} — check VITE_API_URL`);
  }
  const err = (data as { error?: { code?: string; message?: string } } | null)?.error;
  if (!res.ok) {
    // Our API always answers errors with a JSON { error } body. Anything else came from
    // something in front of it: the dev proxy (5xx while the API is down) or a static
    // host 404 because VITE_API_URL was not set at build time.
    if (!err) {
      throw new ApiError(0, 'BACKEND_OFFLINE', `No API at ${API_BASE} (HTTP ${res.status}) — check VITE_API_URL`);
    }
    throw new ApiError(res.status, err?.code ?? `HTTP_${res.status}`, err?.message ?? res.statusText, data);
  }
  return { status: res.status, data: data as T };
}

export interface TelemetryInput {
  event_id: string;
  junction_id: string;
  direction: Direction;
  event_type: 'VEHICLE_ARRIVED' | 'VEHICLE_CLEARED';
  vehicle_id: string;
  vehicle_type: VehicleType;
  sequence_no: number;
  timestamp: string;
}

export interface CreateJunctionInput {
  id: string;
  name: string;
  approaches: Direction[];
  yellow_ms: number;
  all_red_ms: number;
  ack_timeout_ms: number;
  manual_expiry_ms: number;
}

export type ControllerResponse = 'ACK' | 'NACK' | 'DELAYED_ACK' | 'OFFLINE' | 'ONLINE';

export const api = {
  listJunctions: () =>
    request<JunctionSummary[]>('GET', '/junctions').then((r) => {
      if (!Array.isArray(r.data)) throw new ApiError(0, 'BACKEND_OFFLINE', 'Unexpected junction list response');
      return r.data;
    }),
  getJunction: (id: string) => request<JunctionView>('GET', `/junctions/${encodeURIComponent(id)}`).then((r) => r.data),
  createJunction: (input: CreateJunctionInput) => request<JunctionView>('POST', '/junctions', input).then((r) => r.data),
  sendEvent: (event: TelemetryInput) =>
    request<{ status: string; message?: string; event_id: string }>('POST', '/telemetry/events', event),
  sendCommand: (
    junctionId: string,
    command:
      | { type: 'MANUAL_GREEN_REQUEST'; phase: 'NS' | 'EW'; operator_id: string; request_id?: string }
      | { type: 'RETURN_TO_AUTOMATIC'; operator_id: string; request_id?: string },
  ) =>
    request<{ status: string; message?: string; junction: JunctionView }>(
      'POST',
      `/junctions/${encodeURIComponent(junctionId)}/commands`,
      command,
    ),
  controller: (junctionId: string, response: ControllerResponse, delayMs?: number) =>
    request<{ status: string; command_id?: string; junction?: JunctionView }>('POST', '/controller/ack', {
      junction_id: junctionId,
      response,
      ...(delayMs !== undefined && { delay_ms: delayMs }),
    }),
  controllerSettings: (junctionId: string, settings: { auto_ack?: boolean; latency_ms?: number }) =>
    request<{ auto_ack: boolean; latency_ms: number }>(
      'PUT',
      `/controller/${encodeURIComponent(junctionId)}/settings`,
      settings,
    ).then((r) => r.data),
  history: (
    junctionId: string,
    filters: { type?: string; direction?: Direction | ''; mode?: Mode | ''; beforeId?: number; limit?: number },
  ) => {
    const q = new URLSearchParams();
    if (filters.type) q.set('type', filters.type);
    if (filters.direction) q.set('direction', filters.direction);
    if (filters.mode) q.set('mode', filters.mode);
    if (filters.beforeId) q.set('before_id', String(filters.beforeId));
    q.set('limit', String(filters.limit ?? 50));
    return request<HistoryResponse>('GET', `/junctions/${encodeURIComponent(junctionId)}/history?${q}`).then(
      (r) => r.data,
    );
  },
};

// ------------------------------------------------------------------ helpers for building events

let counter = 0;
/** Monotonic per browser tab: millisecond clock with a sub-counter. */
export function nextSequenceNo(): number {
  counter = (counter + 1) % 1000;
  return Date.now() * 1000 + counter;
}

export function newId(prefix: string): string {
  return `${prefix}-${crypto.randomUUID().slice(0, 8)}`;
}

export function makeEvent(
  junctionId: string,
  direction: Direction,
  eventType: TelemetryInput['event_type'],
  vehicleId: string,
  vehicleType: VehicleType,
): TelemetryInput {
  return {
    event_id: newId('evt'),
    junction_id: junctionId,
    direction,
    event_type: eventType,
    vehicle_id: vehicleId,
    vehicle_type: vehicleType,
    sequence_no: nextSequenceNo(),
    timestamp: new Date().toISOString(),
  };
}
