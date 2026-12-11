import { buildEvent, validateEvent } from '@finfusion/events';
import { TraceContext } from '@finfusion/platform';
import { outbox } from '../db/schema.js';
import type { Executor } from '../db/executor.js';

/**
 * Writes an event to the outbox, in the caller's transaction, **after checking
 * it against its published contract**.
 *
 * The check is the difference from card-issuing's inline inserts, and it is
 * there because of M04: `payout.item.completed` shipped minor units where the
 * contract said major, and nothing noticed until a consumer rendered "4250".
 * Validating at the producer turns a contract violation into an exception in
 * the request that caused it — with the field named — instead of a malformed
 * row that the relay delivers faithfully and a consumer misreads later.
 *
 * Two M06 contracts (`merchant.payment.succeeded`, `settlement.completed`) also
 * check their arithmetic, so this catches a fee that does not add up as well.
 */
export async function enqueueEvent(
  tx: Executor,
  topic: string,
  aggregateId: string,
  payload: Record<string, unknown>,
  actor?: string,
): Promise<void> {
  const envelope = buildEvent({
    type: topic,
    aggregateId,
    traceId: TraceContext.get()?.traceId ?? aggregateId,
    ...(actor ? { actor } : {}),
    payload,
  });
  const check = validateEvent(topic, envelope);
  if (!check.ok) {
    throw new Error(`event ${topic} violates its contract (${check.where}): ${check.message}`);
  }
  await tx.insert(outbox).values({ topic, payload: envelope });
}
