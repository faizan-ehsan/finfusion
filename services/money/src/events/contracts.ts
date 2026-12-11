import { z } from 'zod';
import { TOPICS } from './envelope.js';

/**
 * Published event contracts (doc 14 §4 "contract tests on events").
 *
 * These schemas ARE the contract other services code against. They exist so a
 * change to a producer that would break a consumer fails a test here rather
 * than in M03 at runtime — which is exactly what happened when `fx.alert.fired`
 * shipped under an off-catalog name and no consumer could match it.
 *
 * Rules, mirroring the event catalog's compatibility mode (BACKWARD):
 *  - Adding an OPTIONAL field is allowed and needs no version bump.
 *  - Removing a field, renaming one, or tightening a type is BREAKING: bump
 *    `version` and add a parallel topic. Do not edit a schema in place.
 *  - Payloads are `.passthrough()` so a producer adding a field doesn't fail
 *    the test; the test guards the fields consumers actually depend on.
 */

/** Amounts cross the wire as decimal strings — never JS numbers (ADR-006). */
const decimalString = z.string().regex(/^\d+(\.\d+)?$/, 'must be a decimal string');
const isoDate = z.string().datetime({ offset: true });

export const envelopeSchema = z.object({
  id: z.string().uuid(),
  type: z.string().min(1),
  version: z.number().int().positive(),
  occurredAt: isoDate,
  traceId: z.string().nullable(),
  aggregateId: z.string().min(1),
  actor: z.string().min(1),
  payload: z.record(z.unknown()),
});

export const PAYLOAD_CONTRACTS = {
  [TOPICS.ledgerEntryPosted]: z
    .object({
      entryId: z.string().uuid(),
      type: z.string().min(1),
      userIds: z.array(z.string()),
      assets: z.array(z.string().min(2)),
    })
    .passthrough(),

  [TOPICS.ledgerInvariantBreached]: z
    .object({
      checkedAt: isoDate,
      drift: z.array(z.unknown()),
    })
    .passthrough(),

  [TOPICS.walletOpened]: z
    .object({ userId: z.string().min(1), asset: z.string().min(2) })
    .passthrough(),

  [TOPICS.walletClosed]: z
    .object({ userId: z.string().min(1), asset: z.string().min(2) })
    .passthrough(),

  [TOPICS.fxQuoteIssued]: z
    .object({
      quoteId: z.string().uuid(),
      userId: z.string().min(1),
      pair: z.string().includes('/'),
      rate: decimalString,
      spreadBps: z.number().int().nonnegative(),
      expiresAt: isoDate,
    })
    .passthrough(),

  [TOPICS.fxConverted]: z
    .object({
      // Distinguishes an automatic conversion from a user-initiated one.
      // Consumers rely on this to decide whether to notify.
      auto: z.boolean(),
      quoteId: z.string().uuid(),
      userId: z.string().min(1),
      pair: z.string().includes('/'),
      fromAsset: z.string().min(2),
      toAsset: z.string().min(2),
      fromAmount: decimalString,
      toAmount: decimalString,
      rate: decimalString,
    })
    .passthrough(),

  [TOPICS.fxAlertTriggered]: z
    .object({
      alertId: z.string().uuid(),
      userId: z.string().min(1),
      pair: z.string().includes('/'),
      rate: decimalString,
      threshold: decimalString,
      direction: z.enum(['above', 'below']),
    })
    .passthrough(),

  [TOPICS.walletDemoFunded]: z
    .object({
      userId: z.string().min(1),
      funded: z.array(z.object({ asset: z.string().min(2), amount: decimalString }).passthrough()),
    })
    .passthrough(),
} as const;

export type PublishedTopic = keyof typeof PAYLOAD_CONTRACTS;

/** Validates a whole outbox row against envelope + payload contract. */
export function validateEvent(topic: string, raw: unknown) {
  const env = envelopeSchema.safeParse(raw);
  if (!env.success) return { ok: false as const, where: 'envelope' as const, error: env.error };

  if (env.data.type !== topic) {
    return {
      ok: false as const,
      where: 'envelope' as const,
      error: new Error(`envelope.type "${env.data.type}" does not match topic "${topic}"`),
    };
  }

  const contract = PAYLOAD_CONTRACTS[topic as PublishedTopic];
  if (!contract) return { ok: false as const, where: 'topic' as const, error: new Error(`uncatalogued topic "${topic}"`) };

  const payload = contract.safeParse(env.data.payload);
  if (!payload.success) return { ok: false as const, where: 'payload' as const, error: payload.error };

  return { ok: true as const };
}
