import type { AccountRef } from './accounts.js';

/** One leg of a journal entry. Amounts are always integer MINOR units (ADR-006). */
export interface LedgerPosting {
  account: AccountRef;
  direction: 'DR' | 'CR';
  amountMinor: bigint;
}

/**
 * A balanced journal entry, before it reaches the posting engine. Structurally
 * identical to the money service's `PostEntryInput` on purpose: the templates
 * below are consumed both in-process (money) and over HTTP (payments), and the
 * two must not be allowed to describe different things.
 */
export interface LedgerEntryInput {
  type: string;
  idempotencyKey: string;
  postings: LedgerPosting[];
  metadata?: Record<string, unknown>;
}

/** The wire shape accepted by `POST /internal/ledger/entries` on the money service. */
export interface WireEntry {
  type: string;
  metadata?: Record<string, unknown>;
  postings: Array<{ account: string; direction: 'DR' | 'CR'; amountMinor: string }>;
}

/**
 * Flattens an entry for the internal HTTP endpoint.
 *
 * `amountMinor` is serialised as a *string*, never a number: `JSON.stringify`
 * throws on BigInt, and coercing to Number would quietly lose precision above
 * 2^53 — which for JPY (scale 0) is reachable, and for satoshi/wei is routine.
 * The idempotency key is intentionally not part of the body; it travels as the
 * `Idempotency-Key` header, which is where the endpoint reads it from.
 */
export function toWireEntry(entry: LedgerEntryInput): WireEntry {
  return {
    type: entry.type,
    ...(entry.metadata ? { metadata: entry.metadata } : {}),
    postings: entry.postings.map((p) => ({
      account: p.account.code,
      direction: p.direction,
      amountMinor: p.amountMinor.toString(),
    })),
  };
}

/**
 * Asserts an entry balances per asset before it leaves the caller. The ledger
 * re-checks this authoritatively on write; catching it here just turns a 400
 * from a sibling service into a local stack trace pointing at the template.
 */
export function assertBalanced(entry: LedgerEntryInput): void {
  const perAsset = new Map<string, bigint>();
  for (const p of entry.postings) {
    if (p.amountMinor <= 0n) {
      throw new Error(`${entry.type}: posting amounts must be > 0 (got ${p.amountMinor})`);
    }
    const signed = p.direction === 'DR' ? -p.amountMinor : p.amountMinor;
    perAsset.set(p.account.asset, (perAsset.get(p.account.asset) ?? 0n) + signed);
  }
  for (const [asset, net] of perAsset) {
    if (net !== 0n) throw new Error(`${entry.type}: ${asset} legs do not balance (net ${net})`);
  }
}
