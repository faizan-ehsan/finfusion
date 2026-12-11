import { describe, expect, it } from 'vitest';
import {
  BillerGateway,
  BillerNotFoundError,
  BillerOutageError,
} from '../biller.gateway.js';

const g = new BillerGateway();

/** Mid-month, so a due date can fall either side of it. */
const NOW = new Date(Date.UTC(2026, 7, 15, 12, 0, 0));

/** A reference of the right length that ends in no trigger. */
const plain = (suffix = '1234') => `04001234${suffix}`;

describe('BillerGateway — determinism', () => {
  it('returns the identical bill for the same reference, every time', () => {
    // The property P04 §Backend actually asks for. Without it a demo cannot be
    // rehearsed and a test cannot assert an amount.
    const runs = Array.from({ length: 20 }, () => g.fetch('metro-power', plain(), NOW));
    const first = runs[0];
    for (const r of runs) {
      expect(r.amountMinor).toBe(first.amountMinor);
      expect(r.customerName).toBe(first.customerName);
      expect(r.dueDate.toISOString()).toBe(first.dueDate.toISOString());
    }
  });

  it('gives different references different bills', () => {
    // A generator that returns one amount for everything is deterministic and
    // useless. Consecutive references especially, since a naive hash makes those
    // consecutive too.
    const amounts = new Set(
      ['040012340001', '040012340002', '040012340003', '040012340004', '040012340005'].map(
        (r) => g.fetch('metro-power', r, NOW).amountMinor,
      ),
    );
    expect(amounts.size).toBeGreaterThan(1);
  });

  it('gives the same reference at different billers different bills', () => {
    const a = g.fetch('metro-power', plain(), NOW).amountMinor;
    const b = g.fetch('northern-electric', plain(), NOW).amountMinor;
    expect(a).not.toBe(b);
  });

  it('issues a new bill each billing period', () => {
    // Last month's electricity bill is not this month's. If the period were not
    // in the seed, a user would fetch the same bill forever.
    const aug = g.fetch('metro-power', plain(), NOW);
    const sep = g.fetch('metro-power', plain(), new Date(Date.UTC(2026, 8, 15)));
    expect(aug.period).toBe('2026-08');
    expect(sep.period).toBe('2026-09');
    expect(aug.amountMinor).not.toBe(sep.amountMinor);
  });
});

describe('BillerGateway — amounts are plausible', () => {
  it('keeps every category inside its own range', () => {
    // A 40,000 electricity bill beside a 40 mobile bill is what the product
    // looks like; one generator producing both from one range is not.
    for (const biller of g.list()) {
      const bill = g.fetch(biller.id, plain(), NOW);
      expect(bill.amountMinor).toBeGreaterThan(0n);
      // Education is the expensive category; telecom the cheap one. Assert the
      // shape rather than exact bounds, so tuning a range does not break this.
      if (biller.category === 'telecom') expect(bill.amountMinor).toBeLessThan(1_000_00n);
      if (biller.category === 'education') expect(bill.amountMinor).toBeGreaterThan(1_000_00n);
    }
  });

  it('names the customer, so a mistyped digit is visible before paying', () => {
    // The whole point of a title on a bill fetch: you check the name before the
    // money goes. Same reasoning as the bank transfer's title fetch.
    const bill = g.fetch('metro-power', plain(), NOW);
    expect(bill.customerName).toMatch(/^\S+ \S+$/);
  });
});

describe('BillerGateway — triggers', () => {
  it('reports an already-paid bill', () => {
    const bill = g.fetch('metro-power', `0400123${BillerGateway.TRIGGERS.ALREADY_PAID}`, NOW);
    expect(bill.alreadyPaid).toBe(true);
  });

  it('refuses an unknown consumer number', () => {
    expect(() => g.fetch('metro-power', `0400123${BillerGateway.TRIGGERS.NOT_FOUND}`, NOW)).toThrow(
      BillerNotFoundError,
    );
  });

  it('refuses an unknown biller', () => {
    expect(() => g.fetch('no-such-biller', plain(), NOW)).toThrow(BillerNotFoundError);
  });

  it('simulates an outage distinctly from a missing bill', () => {
    // These must not collapse into one error. "The biller is down, try later" and
    // "that reference does not exist" lead a user to do opposite things.
    expect(() => g.fetch('metro-power', `0400123${BillerGateway.TRIGGERS.OUTAGE}`, NOW)).toThrow(
      BillerOutageError,
    );
  });

  it('publishes its triggers rather than hiding them in the source', () => {
    const t = g.triggers();
    expect(Object.keys(t)).toContain(BillerGateway.TRIGGERS.OVERDUE);
    for (const description of Object.values(t)) expect(description.length).toBeGreaterThan(10);
  });
});

describe('BillerGateway — surcharge', () => {
  it('charges a surcharge on an overdue bill at a biller that levies one', () => {
    const bill = g.fetch('metro-power', `0400123${BillerGateway.TRIGGERS.OVERDUE}`, NOW);
    expect(bill.dueDate.getTime()).toBeLessThan(NOW.getTime());
    expect(bill.surchargeMinor).toBeGreaterThan(0n);
    expect(g.totalMinor(bill)).toBe(bill.amountMinor + bill.surchargeMinor);
  });

  it('charges nothing extra at a biller that does not levy one, even when overdue', () => {
    // Metro Water has `chargesSurcharge: false`. Being late must not invent a fee
    // the biller does not charge — a simulator that over-charges is teaching the
    // UI to display something that will never happen in production.
    const bill = g.fetch('metro-water', `04001${BillerGateway.TRIGGERS.OVERDUE}`, NOW);
    expect(bill.dueDate.getTime()).toBeLessThan(NOW.getTime());
    expect(bill.surchargeMinor).toBe(0n);
  });

  it('leaves a bill that is not yet due free of surcharge', () => {
    // Asserted unconditionally, on purpose.
    //
    // The first version of this test guarded the assertion with
    // `if (dueDate >= now)`, which meant that on any reference whose due date
    // happened to land earlier it asserted nothing at all and still went green.
    // A test that can quietly stop testing is worse than a missing one, because
    // the count says it is covered.
    //
    // Fixed by choosing a `now` where the answer cannot vary: due days are 1–28,
    // so at 00:00 on the 1st nothing is yet past due, whatever the reference.
    const firstOfMonth = new Date(Date.UTC(2026, 7, 1, 0, 0, 0));
    const references = ['040012340001', '040012340042', '040012341234', '040012349876'];

    for (const ref of references) {
      const bill = g.fetch('metro-power', ref, firstOfMonth);
      expect(bill.dueDate.getTime(), `${ref} due before the 1st`).toBeGreaterThanOrEqual(
        firstOfMonth.getTime(),
      );
      expect(bill.surchargeMinor, `${ref} charged early`).toBe(0n);
    }
  });

  it('caps the surcharge, so a large bill does not attract an unbounded fee', () => {
    // Percentage fees on large bills are how a late payment becomes a crisis.
    // Crescent University is the expensive category.
    const bill = g.fetch('crescent-university', `0400${BillerGateway.TRIGGERS.OVERDUE}`, NOW);
    expect(bill.surchargeMinor).toBeLessThanOrEqual(1_500_00n);
  });
});

describe('BillerGateway — catalogue', () => {
  it('covers all nine categories M04 names', () => {
    const covered = new Set(g.list().map((b) => b.category));
    for (const c of [
      'electricity',
      'gas',
      'water',
      'telecom',
      'internet',
      'tv',
      'education',
      'government',
      'insurance',
    ]) {
      expect(covered, `missing category: ${c}`).toContain(c);
    }
  });

  it('gives every biller a reference hint, since the format differs per biller', () => {
    for (const b of g.list()) {
      expect(b.referenceHint.length, `${b.id} has no hint`).toBeGreaterThan(5);
    }
  });

  it('has no duplicate biller ids', () => {
    const ids = g.list().map((b) => b.id);
    expect(new Set(ids).size).toBe(ids.length);
  });
});
