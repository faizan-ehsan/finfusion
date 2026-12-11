import { describe, expect, it } from 'vitest';
import {
  categorizeSync,
  RuleCategorizer,
  REVIEW_THRESHOLD,
  type CategorySignal,
  type CategorizableKind,
} from '../categorizer.js';
import type { ActivityDirection } from '../../activity/activity.service.js';

/**
 * The rule categoriser, as a table of movements and the verdicts they deserve.
 *
 * No database and no `await`: the rules are pure, which is what lets the relay
 * call them inside a transaction and what lets this file read as the
 * specification rather than as a test harness.
 *
 * These rules are thrown away in M12. What is *not* thrown away is the
 * behaviour asserted at the bottom — confidence that means something, a
 * threshold the UI can act on, and categories that never claim more certainty
 * than they have.
 */

function signal(over: Partial<CategorySignal> = {}): CategorySignal {
  return {
    kind: 'payment',
    direction: 'out',
    subKind: null,
    counterparty: null,
    note: null,
    asset: 'USD',
    amountMinor: 10_00n,
    occurredAt: new Date('2026-03-15T12:00:00Z'),
    ...over,
  };
}

/**
 * Every kind the categoriser can be asked about, typed as a complete record so
 * a new `ActivityKind` fails to compile here until it is listed — the sweeps
 * below then cover it automatically. Three hand-written lists of nine drifted
 * the moment the feed grew to twelve.
 */
const KIND_SET: Record<CategorizableKind, true> = {
  payment: true, transfer: true, link_payment: true, bill: true, topup: true,
  donation: true, voucher: true, remittance: true, savings: true,
  merchant_payment: true, merchant_refund: true, merchant_withdrawal: true, card: true, agent_cash: true,
};
const ALL_KINDS = Object.keys(KIND_SET) as CategorizableKind[];

describe('outgoing money', () => {
  it.each([
    ['bill', 'electricity', 'electricity', 1],
    ['bill', 'gas', 'gas', 1],
    ['bill', 'internet', 'internet', 1],
    ['bill', 'government', 'government', 1],
    ['topup', 'prepaid', 'telecom', 1],
    ['donation', null, 'charity', 1],
    ['voucher', 'purchase', 'gifts', 0.95],
    ['savings', 'deposit', 'savings', 1],
  ] as Array<[CategorizableKind, string | null, string, number]>)(
    'files a %s (%s) as %s',
    (kind, subKind, category, confidence) => {
      const v = categorizeSync(signal({ kind, subKind }));
      expect(v.category).toBe(category);
      expect(v.confidence).toBe(confidence);
      expect(v.reason.length, 'every verdict explains itself').toBeGreaterThan(0);
    },
  );

  it('trusts a biller category completely, because it is a fact and not a guess', () => {
    /*
     * The only 1.0 that is not a definition. A bill carries the biller's own
     * category from the directory, so there is nothing to infer — and it is
     * worth asserting separately from the table above, because if anything here
     * ever drops below certainty it means the directory link is broken rather
     * than the rules being cautious.
     */
    const v = categorizeSync(signal({ kind: 'bill', subKind: 'water' }));
    expect(v).toEqual({
      category: 'water',
      confidence: 1,
      reason: 'Biller category "water"',
    });
  });

  it('falls back to the parent when a biller category is unknown to it', () => {
    // A directory that gains a category before this file does must not produce
    // `uncategorised` — it is still a bill, and `bills` is still true.
    const v = categorizeSync(signal({ kind: 'bill', subKind: 'municipal-levy' }));
    expect(v.category).toBe('bills');
    expect(v.confidence).toBeLessThan(1);
  });

  it('guesses "family" for a remittance, and says it is guessing', () => {
    // A cross-border transfer in this product is usually somebody supporting
    // relatives. Usually is not always, which is what the confidence is for.
    const v = categorizeSync(signal({ kind: 'remittance' }));
    expect(v.category).toBe('family');
    expect(v.confidence).toBeGreaterThan(REVIEW_THRESHOLD);
    expect(v.confidence).toBeLessThan(1);
  });

  it('leaves a bare person-to-person send below the review threshold', () => {
    /*
     * The single most common movement in the product, and the one there is
     * least to say about: a send to a person with no note. Filing it as
     * `people` with high confidence would be the categoriser lying — this is
     * exactly the row screen 17 should ask about.
     */
    const v = categorizeSync(signal({ kind: 'payment' }));
    expect(v.category).toBe('people');
    expect(v.confidence, 'a bare P2P send claimed to be certain').toBeLessThan(REVIEW_THRESHOLD);
  });

  it('reads a note when there is one, and names the word it matched', () => {
    const v = categorizeSync(signal({ kind: 'payment', note: 'March rent' }));
    expect(v.category).toBe('bills');
    expect(v.confidence).toBeGreaterThan(REVIEW_THRESHOLD);
    expect(v.reason).toMatch(/rent/);
  });

  it('does not match a keyword inside a longer word', () => {
    /*
     * `\b` boundaries, and this is why. "Gifted" contains "gift"; a substring
     * match would file "gifted me lunch money" under presents. A keyword list
     * that matches too eagerly produces confident wrong answers, which is worse
     * than the honest `people` fallback.
     */
    expect(categorizeSync(signal({ note: 'ungifted' })).category).toBe('people');
    expect(categorizeSync(signal({ note: 'schooling supplies' })).category).toBe('people');
  });

  it('files a merchant payment as shopping, confidently, unless the order says otherwise', () => {
    const v = categorizeSync(signal({ kind: 'merchant_payment', subKind: 'checkout' }));
    expect(v.category).toBe('shopping');
    expect(v.confidence).toBeGreaterThan(REVIEW_THRESHOLD);
    // The merchant's own description is a better signal than a guess.
    const tuition = categorizeSync(signal({ kind: 'merchant_payment', subKind: 'invoice', note: 'Tuition, spring term' }));
    expect(tuition.category).toBe('education');
    expect(tuition.reason).toMatch(/order mentions/);
  });

  it('files a card purchase as shopping but asks the user to confirm', () => {
    // A card is used everywhere and the network message carries only a name.
    const v = categorizeSync(signal({ kind: 'card', subKind: 'capture', note: '•••• 4242' }));
    expect(v.category).toBe('shopping');
    expect(v.confidence, 'a card purchase claimed a certainty it does not have').toBeLessThan(REVIEW_THRESHOLD);
  });

  it('never counts savings or bank transfers as spending', () => {
    // Both are the user's own money moving, not leaving. The categories they
    // map to are seeded `is_spending = false`, and the donut depends on it.
    expect(categorizeSync(signal({ kind: 'savings' })).category).toBe('savings');
    expect(categorizeSync(signal({ kind: 'transfer' })).category).toBe('transfer');
  });
});

describe('incoming money', () => {
  const incoming = (over: Partial<CategorySignal> = {}) =>
    categorizeSync(signal({ direction: 'in' as ActivityDirection, ...over }));

  it.each([
    ['payment', 'received'],
    ['link_payment', 'received'],
    ['remittance', 'received'],
    ['voucher', 'received'],
  ] as Array<[CategorizableKind, string]>)('files an incoming %s as %s', (kind, category) => {
    expect(incoming({ kind }).category).toBe(category);
  });

  it('separates a refund from a payment received', () => {
    // Money coming back is not income. Counting a refunded bill as money earned
    // would inflate every cashflow chart it appears in.
    expect(incoming({ kind: 'bill', subKind: 'refund' }).category).toBe('refund');
    expect(incoming({ kind: 'transfer', subKind: 'returned' }).category).toBe('refund');
    expect(incoming({ kind: 'merchant_refund', subKind: 'refund' }).category).toBe('refund');
    expect(incoming({ kind: 'card', subKind: 'refund' }).category).toBe('refund');
  });

  it('files a withdrawal from your own business as money received, with certainty', () => {
    // P6.7: the owner's business paying them is income to them — and the
    // platform made the movement, so there is nothing to guess.
    expect(incoming({ kind: 'merchant_withdrawal', subKind: 'withdrawal' })).toMatchObject({ category: 'received', confidence: 1 });
  });

  it('files a card chargeback credit as a refund, not as income', () => {
    // A disputed purchase coming back is the purchase undone. As "received"
    // it would show up as money earned in the cashflow chart.
    expect(incoming({ kind: 'card', subKind: 'chargeback' }).category).toBe('refund');
  });

  it('files savings profit as profit, not as money received', () => {
    expect(incoming({ kind: 'savings' }).category).toBe('profit');
  });

  it('checks direction before kind, so every kind has an inbound answer', () => {
    /*
     * The structural assertion, and the reason the direction branch comes
     * first. Every kind in this system has an inbound form — a received
     * payment, a redeemed voucher, a delivered remittance, a refunded bill. A
     * rule table organised by kind would need an inbound branch inside each of
     * the eight and would eventually be missing one.
     */
    const kinds = ALL_KINDS;
    for (const kind of kinds) {
      const v = incoming({ kind });
      expect(v.category, `${kind} inbound`).not.toBe('uncategorised');
      expect(v.confidence, `${kind} inbound`).toBeGreaterThan(0);
    }
  });
});

describe('the interface M12 replaces', () => {
  it('is asynchronous, so an inference call is a swap and not a rewrite', async () => {
    // Nothing here awaits anything. The signature is async because M12's
    // categoriser will be, and a synchronous one today would mean changing
    // every call site then — which is the coupling "interface stable" forbids.
    const verdict = await new RuleCategorizer().categorize(signal({ kind: 'donation' }));
    expect(verdict.category).toBe('charity');
  });

  it('agrees exactly with the pure function it wraps', async () => {
    // If these ever diverge, the tests above stop describing what production
    // does — the wrapper is meant to be a wrapper.
    const s = signal({ kind: 'payment', note: 'zakat' });
    expect(await new RuleCategorizer().categorize(s)).toEqual(categorizeSync(s));
  });

  it('never returns a confidence outside 0..1', () => {
    /*
     * `transaction_categories.confidence` is `numeric(4,3)` with a CHECK, so a
     * value outside the range is a constraint violation at write time — a
     * failed categorisation rather than a bad number, but still a movement
     * left uncategorised for a reason nobody would guess from the error.
     */
    const kinds = ALL_KINDS;
    for (const kind of kinds) {
      for (const direction of ['in', 'out'] as ActivityDirection[]) {
        for (const note of [null, 'rent', 'zakat', 'groceries']) {
          const v = categorizeSync(signal({ kind, direction, note }));
          expect(v.confidence, `${kind}/${direction}/${note}`).toBeGreaterThanOrEqual(0);
          expect(v.confidence, `${kind}/${direction}/${note}`).toBeLessThanOrEqual(1);
        }
      }
    }
  });

  it('always names a category the seed actually contains', () => {
    /*
     * A verdict naming a slug that is not in `categories` is a foreign-key
     * violation at write time — the movement silently loses its category, and
     * the error names a constraint rather than the rule that caused it.
     *
     * The list is duplicated from `0021_analytics.sql` on purpose: this test
     * fails when the two drift, which is the point. A test that imported the
     * list from the same place the code does would agree with itself.
     */
    const SEEDED = new Set([
      'bills', 'electricity', 'gas', 'water', 'telecom', 'internet', 'tv',
      'education', 'government', 'insurance', 'charity', 'gifts', 'family',
      'people', 'shopping', 'uncategorised', 'savings', 'transfer',
      'received', 'refund', 'profit',
    ]);

    const kinds = ALL_KINDS;
    const subKinds = [null, 'electricity', 'gas', 'water', 'telecom', 'internet', 'tv',
      'education', 'government', 'insurance', 'refund', 'returned', 'chargeback', 'capture',
      'checkout', 'pos', 'subscription', 'unknown-thing'];

    for (const kind of kinds) {
      for (const direction of ['in', 'out'] as ActivityDirection[]) {
        for (const subKind of subKinds) {
          for (const note of [null, 'rent', 'groceries', 'school fees', 'zakat', 'birthday gift']) {
            const v = categorizeSync(signal({ kind, direction, subKind, note }));
            expect(SEEDED.has(v.category), `${kind}/${direction}/${subKind}/${note} → ${v.category}`)
              .toBe(true);
          }
        }
      }
    }
  });
});
