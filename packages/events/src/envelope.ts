import { randomUUID } from 'node:crypto';
import { z } from 'zod';

/**
 * Versioned event envelope carried on every Kafka message (per event-catalog §1).
 * `id` is used for consumer idempotency; `aggregateId` is the partition key.
 */
export const eventEnvelopeSchema = z.object({
  id: z.string().uuid(),
  type: z.string().min(1),
  version: z.number().int().positive().default(1),
  occurredAt: z.string().datetime(),
  traceId: z.string(),
  aggregateId: z.string(),
  actor: z.string().optional(),
  payload: z.unknown(),
});

export type EventEnvelope<TPayload = unknown> = Omit<
  z.infer<typeof eventEnvelopeSchema>,
  'payload'
> & { payload: TPayload };

export interface BuildEventInput<TPayload> {
  type: string;
  aggregateId: string;
  traceId: string;
  payload: TPayload;
  actor?: string;
  version?: number;
  id?: string;
  occurredAt?: string;
}

/** Construct a well-formed envelope (generates id/time if not provided). */
export function buildEvent<TPayload>(input: BuildEventInput<TPayload>): EventEnvelope<TPayload> {
  return {
    id: input.id ?? randomUUID(),
    type: input.type,
    version: input.version ?? 1,
    occurredAt: input.occurredAt ?? new Date().toISOString(),
    traceId: input.traceId,
    aggregateId: input.aggregateId,
    ...(input.actor ? { actor: input.actor } : {}),
    payload: input.payload,
  };
}
