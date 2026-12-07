import { z } from 'zod';
import { DIRECTIONS, MODES, VEHICLE_TYPES } from '../domain/index.js';

const id = z.string().trim().min(1).max(128);

export const telemetryEventSchema = z
  .object({
    event_id: id,
    junction_id: id,
    direction: z.enum(DIRECTIONS),
    event_type: z.enum(['VEHICLE_ARRIVED', 'VEHICLE_CLEARED']),
    vehicle_id: id,
    vehicle_type: z.enum(VEHICLE_TYPES),
    sequence_no: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    timestamp: z.union([
      z.string().datetime({ offset: true }),
      z.number().int().positive(),
    ]),
  })
  .strict();

export type TelemetryEventBody = z.infer<typeof telemetryEventSchema>;

export const operatorCommandSchema = z.union([
  z
    .object({
      type: z.literal('MANUAL_GREEN_REQUEST'),
      direction: z.enum(DIRECTIONS).optional(),
      phase: z.enum(['NS', 'EW']).optional(),
      operator_id: id.default('operator'),
      request_id: id.optional(),
    })
    .strict()
    .refine((c) => (c.direction ? 1 : 0) + (c.phase ? 1 : 0) === 1, {
      message: 'give exactly one of direction or phase',
    }),
  z
    .object({
      type: z.literal('RETURN_TO_AUTOMATIC'),
      operator_id: id.default('operator'),
      request_id: id.optional(),
    })
    .strict(),
]);

export const createJunctionSchema = z
  .object({
    id: z.string().regex(/^[A-Za-z0-9_-]{1,40}$/, 'letters, digits, _ and - only (max 40)'),
    name: z.string().trim().min(1).max(80),
    approaches: z.array(z.enum(DIRECTIONS)).min(2).max(4).optional(),
    yellow_ms: z.number().int().optional(),
    all_red_ms: z.number().int().optional(),
    min_green_ms: z.number().int().nonnegative().optional(),
    max_green_ms: z.number().int().positive().optional(),
    ack_timeout_ms: z.number().int().positive().max(60_000).optional(),
    manual_expiry_ms: z.number().int().positive().optional(),
    starvation_ms: z.number().int().positive().optional(),
    emergency_max_ms: z.number().int().positive().optional(),
  })
  .strict();

export const controllerAckSchema = z
  .object({
    junction_id: id,
    response: z.enum(['ACK', 'NACK', 'DELAYED_ACK', 'OFFLINE', 'ONLINE']),
    command_id: id.optional(),
    delay_ms: z.number().int().min(0).max(60_000).optional(),
    reason: z.string().max(200).optional(),
  })
  .strict();

export const controllerSettingsSchema = z
  .object({
    auto_ack: z.boolean().optional(),
    latency_ms: z.number().int().min(0).max(10_000).optional(),
  })
  .strict();

export const historyQuerySchema = z.object({
  type: z.string().optional(),
  direction: z.enum(DIRECTIONS).optional(),
  mode: z.enum(MODES).optional(),
  source: z.string().optional(),
  before_id: z.coerce.number().int().positive().optional(),
  limit: z.coerce.number().int().min(1).max(500).optional(),
});
