import { randomUUID } from 'node:crypto';

/**
 * Domain-event envelope (event-catalog §1).
 *
 * Every event on the backbone carries the same wrapper so consumers can dedupe,
 * order and trace without knowing the payload shape:
 *
 *   { id, type, version, occurredAt, traceId, aggregateId, actor, payload }
 *
 * - `id`        consumer idempotency key (dedupe on this, delivery is at-least-once)
 * - `version`   additive changes only within a major; a breaking change bumps it
 * - `aggregateId` partition key — guarantees ordering per aggregate
 * - `actor`     who caused it: a user id, or a system component
 *
 * Producers call `envelope()` rather than hand-rolling the object, so a missing
 * field is impossible by construction.
 */
export interface EventEnvelope<T = Record<string, unknown>> {
  id: string;
  type: string;
  version: number;
  occurredAt: string;
  traceId: string | null;
  aggregateId: string;
  actor: string;
  payload: T;
}

export interface EnvelopeInput<T> {
  type: string;
  aggregateId: string;
  payload: T;
  /** Defaults to 'system' — set it to a user id when a user caused the event. */
  actor?: string;
  traceId?: string | null;
  version?: number;
}

export function envelope<T extends Record<string, unknown>>(
  input: EnvelopeInput<T>,
): EventEnvelope<T> {
  return {
    id: randomUUID(),
    type: input.type,
    version: input.version ?? 1,
    occurredAt: new Date().toISOString(),
    traceId: input.traceId ?? null,
    aggregateId: input.aggregateId,
    actor: input.actor ?? 'system',
    payload: input.payload,
  };
}

/**
 * Topic names owned by Money Core, exactly as registered in the event catalog
 * (`roadmap/13-event-catalog.md` §2). Referencing this constant rather than a
 * string literal is what stops a typo becoming a silently-undelivered event —
 * `fx.alert.fired` shipped for a while before this existed, and no consumer
 * could ever have matched it.
 */
export const TOPICS = {
  ledgerEntryPosted: 'ledger.entry.posted',
  ledgerInvariantBreached: 'ledger.invariant.breached',
  walletOpened: 'wallet.opened',
  walletClosed: 'wallet.closed',
  fxQuoteIssued: 'fx.quote.issued',
  fxConverted: 'fx.converted',
  fxAlertTriggered: 'fx.alert.triggered',

  /**
   * SANDBOX EXTENSION — not in `13-event-catalog.md`.
   *
   * Demo funding exists only in the sandbox build, so the production catalogue
   * has no topic for it. Declared here explicitly (rather than as a loose
   * string) so it is an acknowledged addition rather than a typo, and so the
   * conformance check can allow it deliberately.
   */
  walletDemoFunded: 'wallet.demo_funded',
} as const;

/**
 * Payments topics (M03), from `13-event-catalog.md` §2 "Payments".
 *
 * Declared **before** the services that emit them exist. In M02 the producers
 * came first and shipped two off-catalog names that no consumer could ever have
 * matched; fixing the schema first makes that failure mode impossible.
 */
export const PAYMENT_TOPICS = {
  paymentSent: 'pay.p2p.sent',
  paymentRequestCreated: 'pay.request.created',
  linkPaid: 'pay.link.paid',
  bankTransferInitiated: 'transfer.bank.initiated',
  bankTransferStatusChanged: 'transfer.bank.status_changed',
  scheduledExecuted: 'pay.scheduled.executed',
} as const;

export type MoneyTopic = (typeof TOPICS)[keyof typeof TOPICS];
