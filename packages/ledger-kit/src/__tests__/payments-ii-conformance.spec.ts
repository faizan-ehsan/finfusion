import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseAccountCode } from '../accounts.js';
import type { LedgerEntryInput } from '../entry.js';
import { paymentsIiTemplates as t } from '../payments-ii-templates.js';

/**
 * Checks the S10–S15 templates against the worked examples in
 * `docs/posting-schemes.md` §3c — the document, not a copy of it typed into
 * this file.
 *
 * ## Why it is written this way
 *
 * P4.2 wrote six schemes before any service existed, on the argument that the
 * code would then be implementing a decision rather than the document
 * describing whatever the code turned out to do. That argument only holds while
 * the two agree, and nothing was making them agree — `verify-posting-schemes.mjs`
 * checks that the document's own arithmetic balances, which would stay green if
 * the templates posted to entirely different accounts.
 *
 * The same lesson as the event catalogue conformance check, which found a topic
 * uncatalogued since Phase 2 within a minute of first being run: a claim that
 * two artefacts agree is worth nothing until something fails when they do not.
 *
 * ## How the account codes line up without substitution
 *
 * The document writes users as `u1`/`u2` and the savings pocket as
 * `<pocketId>`. Passing those exact strings as arguments makes the generated
 * codes literally equal to the document's, so the comparison needs no
 * placeholder mapping — one less thing to get subtly wrong.
 */

const DOC = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  '..',
  '..',
  'docs',
  'posting-schemes.md',
);

interface DocPosting {
  direction: 'DR' | 'CR';
  code: string;
  amountMinor: bigint;
}

/** One fenced example, split at the `#` comment lines into separate entries. */
interface DocScheme {
  id: string;
  heading: string;
  entries: DocPosting[][];
}

/**
 * Pulls every `### S<n> — ...` block in §3c together with the postings in the
 * fenced example beneath it.
 */
function parseSchemes(markdown: string): DocScheme[] {
  const section = markdown.slice(markdown.indexOf('## 3c.'), markdown.indexOf('## 3d.'));
  expect(section.length, '§3c not found in posting-schemes.md').toBeGreaterThan(0);

  const schemes: DocScheme[] = [];
  // Split on the scheme headings, keeping the heading text with its body.
  const parts = section.split(/^### /m).slice(1);

  for (const part of parts) {
    const heading = part.split('\n', 1)[0]!.trim();
    const id = heading.split(/\s|—/)[0]!;
    const fence = /```([\s\S]*?)```/.exec(part);
    if (!fence) continue;

    const entries: DocPosting[][] = [];
    let current: DocPosting[] = [];
    for (const raw of fence[1]!.split('\n')) {
      const line = raw.trim();
      // A `#` line starts a new entry within the same example — S11 and S15
      // both show two entries under one heading.
      if (line.startsWith('#')) {
        if (current.length) entries.push(current);
        current = [];
        continue;
      }
      const m = /^(DR|CR)\s+(\S+)\s+([\d,]+)/.exec(line);
      if (!m) continue;
      current.push({
        direction: m[1] as 'DR' | 'CR',
        code: m[2]!,
        amountMinor: BigInt(m[3]!.replace(/,/g, '')),
      });
    }
    if (current.length) entries.push(current);
    if (entries.length) schemes.push({ id, heading, entries });
  }
  return schemes;
}

/**
 * What this test claims each documented scheme is implemented by. This mapping
 * is the assertion — if S12 is quietly reimplemented as something else, the
 * comparison below is what says so.
 *
 * Arguments use the document's own figures.
 */
const IMPLEMENTATIONS: Record<string, LedgerEntryInput[]> = {
  S10: [t.providerPayment('bill', 'u1', 'USD', 4_250n, 25n, 'bill-1')],
  S11: [
    t.voucherPurchase('u1', 'USD', 2_000n, 'v1'),
    t.voucherRedeem('u2', 'USD', 2_000n, 'v1'),
  ],
  S12: [t.savingsDeposit('u1', 'USD', '<pocketId>', 37n, 'm1')],
  S13: [t.savingsAccrual('u1', 'USD', '<pocketId>', 124n, '2026-08-01')],
  S14: [t.remittanceFund('u1', 'GBP', 10_000n, 250n, 'r1')],
  S15: [
    t.remittanceDeliverOut('u1', 'GBP', 10_000n, 250n, 'r1'),
    t.remittanceDeliverIn('PKR', 3_500_000n, 'r1'),
  ],
};

const schemes = parseSchemes(readFileSync(DOC, 'utf8'));

describe('S10–S15 conformance with docs/posting-schemes.md §3c', () => {
  it('finds all six documented schemes', () => {
    // Guards against the parser silently matching nothing and every assertion
    // below vacuously passing — the failure mode that made an earlier surcharge
    // test green while testing nothing.
    expect(schemes.map((s) => s.id)).toEqual(['S10', 'S11', 'S12', 'S13', 'S14', 'S15']);
  });

  it('has an implementation for every documented scheme', () => {
    // Adding a scheme to the document without a template fails here rather than
    // being discovered by whichever service needed it three chunks later.
    for (const s of schemes) {
      expect(IMPLEMENTATIONS[s.id], `${s.heading} has no template`).toBeDefined();
    }
  });

  for (const scheme of schemes) {
    describe(scheme.heading, () => {
      scheme.entries.forEach((docEntry, i) => {
        const label = scheme.entries.length > 1 ? ` (entry ${i + 1})` : '';

        it(`posts exactly what the document says${label}`, () => {
          const built = IMPLEMENTATIONS[scheme.id]?.[i];
          expect(built, `${scheme.id} entry ${i + 1} unimplemented`).toBeDefined();

          const actual = built!.postings.map((p) => ({
            direction: p.direction,
            code: p.account.code,
            amountMinor: p.amountMinor,
          }));

          // Order-insensitive: the document lists debits first for readability,
          // which is a presentation choice, not part of the scheme.
          const key = (p: DocPosting) => `${p.direction} ${p.code} ${p.amountMinor}`;
          expect(actual.map(key).sort()).toEqual(docEntry.map(key).sort());
        });

        it(`balances, moves one asset, and touches two accounts${label}`, () => {
          // I1 and I2 restated against the built entry. The ledger re-validates
          // on write, so this is not the last line of defence — but a template
          // that cannot satisfy them should fail here, not at 3am in a service.
          const built = IMPLEMENTATIONS[scheme.id]![i]!;
          const dr = built.postings
            .filter((p) => p.direction === 'DR')
            .reduce((a, p) => a + p.amountMinor, 0n);
          const cr = built.postings
            .filter((p) => p.direction === 'CR')
            .reduce((a, p) => a + p.amountMinor, 0n);

          expect(dr).toBe(cr);
          expect(built.postings.length).toBeGreaterThanOrEqual(2);
          for (const p of built.postings) expect(p.amountMinor).toBeGreaterThan(0n);
          expect(new Set(built.postings.map((p) => p.account.asset)).size).toBe(1);
        });

        it(`uses account codes the posting endpoint will accept${label}`, () => {
          // The money service parses the code string on the write path, so a
          // template can generate a perfectly reasonable account that the
          // ledger then refuses. That is exactly what the six-segment savings
          // account did until `parseAccountCode` learned the shape.
          const built = IMPLEMENTATIONS[scheme.id]![i]!;
          for (const p of built.postings) {
            expect(() => parseAccountCode(p.account.code), p.account.code).not.toThrow();
            expect(parseAccountCode(p.account.code).asset, p.account.code).toBe(p.account.asset);
          }
        });
      });
    });
  }
});

describe('S10 — the routing table is the only thing that varies', () => {
  it('sends each provider kind to its own settlement and fee account', () => {
    const bill = t.providerPayment('bill', 'u1', 'USD', 1_000n, 10n, 'b');
    const topup = t.providerPayment('topup', 'u1', 'USD', 1_000n, 10n, 't');

    expect(bill.postings.map((p) => p.account.code)).toContain(
      'ASSET:SYSTEM:SETTLEMENT:BILLER:USD',
    );
    expect(topup.postings.map((p) => p.account.code)).toContain(
      'ASSET:SYSTEM:SETTLEMENT:OPERATOR:USD',
    );
    expect(bill.postings.map((p) => p.account.code)).toContain('INCOME:SYSTEM:FEES:BILL:USD');
    expect(topup.postings.map((p) => p.account.code)).toContain('INCOME:SYSTEM:FEES:TOPUP:USD');

    // Same movement, same shape — only the two accounts differ.
    expect(bill.postings.length).toBe(topup.postings.length);
  });

  it('refuses to charge a fee on a donation', () => {
    // The product decision from §3c, enforced where it cannot be bypassed.
    // Dropping the fee silently would post an entry short by the fee amount.
    expect(() => t.providerPayment('donation', 'u1', 'USD', 1_000n, 10n, 'd')).toThrow(/no fee/i);
  });

  it('lets a donation through with no fee', () => {
    const d = t.providerPayment('donation', 'u1', 'USD', 1_000n, 0n, 'd');
    expect(d.postings).toHaveLength(2);
    expect(d.postings.map((p) => p.account.code)).toContain('ASSET:SYSTEM:SETTLEMENT:CAUSE:USD');
  });

  it('debits the gross, not the amount', () => {
    // If this ever reverts to debiting the amount, a user holding exactly the
    // bill's value could pay it and leave the fee uncollectable.
    const e = t.providerPayment('bill', 'u1', 'USD', 4_250n, 25n, 'b');
    const debit = e.postings.find((p) => p.direction === 'DR')!;
    expect(debit.amountMinor).toBe(4_275n);
  });

  it('derives the idempotency key from the bill, not the request', () => {
    expect(t.providerPayment('bill', 'u1', 'USD', 100n, 0n, 'abc').idempotencyKey).toBe('bill:abc');
    // Two calls describing the same bill must produce the same key, or the
    // unique index has nothing to refuse.
    expect(t.providerPayment('bill', 'u1', 'USD', 100n, 0n, 'abc').idempotencyKey).toBe(
      t.providerPayment('bill', 'u1', 'USD', 100n, 5n, 'abc').idempotencyKey,
    );
  });

  it('rejects a non-positive amount', () => {
    expect(() => t.providerPayment('bill', 'u1', 'USD', 0n, 0n, 'b')).toThrow(/positive/i);
    expect(() => t.providerPayment('bill', 'u1', 'USD', -1n, 0n, 'b')).toThrow(/positive/i);
  });
});

describe('S11–S15 — properties the worked examples cannot show', () => {
  it('round-trips a voucher without creating or destroying value', () => {
    const buy = t.voucherPurchase('u1', 'USD', 2_000n, 'v1');
    const redeem = t.voucherRedeem('u2', 'USD', 2_000n, 'v1');
    // The outstanding liability must return to where it started, or unredeemed
    // voucher value stops being a number the business can trust.
    const net = (e: LedgerEntryInput) =>
      e.postings
        .filter((p) => p.account.code.includes('VOUCHERS_OUTSTANDING'))
        .reduce((a, p) => a + (p.direction === 'CR' ? p.amountMinor : -p.amountMinor), 0n);
    expect(net(buy) + net(redeem)).toBe(0n);
    expect(buy.idempotencyKey).not.toBe(redeem.idempotencyKey);
  });

  it('gives each savings pocket its own account', () => {
    const a = t.savingsDeposit('u1', 'USD', 'pocket-a', 100n, 'm1');
    const b = t.savingsDeposit('u1', 'USD', 'pocket-b', 100n, 'm2');
    const codeOf = (e: LedgerEntryInput) =>
      e.postings.find((p) => p.account.code.includes('SAVINGS'))!.account.code;
    expect(codeOf(a)).not.toBe(codeOf(b));
  });

  it('makes a savings round-trip cost nothing', () => {
    const inn = t.savingsDeposit('u1', 'USD', 'p', 37n, 'm1');
    const out = t.savingsWithdraw('u1', 'USD', 'p', 37n, 'm2');
    const available = (e: LedgerEntryInput) =>
      e.postings
        .filter((p) => p.account.code.endsWith(':AVAILABLE'))
        .reduce((a, p) => a + (p.direction === 'CR' ? p.amountMinor : -p.amountMinor), 0n);
    // A fee in either direction would make a round-up quietly lossy.
    expect(available(inn) + available(out)).toBe(0n);
  });

  it('credits accrual against an expense, never the demo treasury', () => {
    const e = t.savingsAccrual('u1', 'USD', 'p', 124n, '2026-08-01');
    expect(e.postings.map((p) => p.account.code)).toContain('EXPENSE:SYSTEM:PROFIT_PAID:USD');
    expect(e.postings.map((p) => p.account.code).join()).not.toContain('DEMO_TREASURY');
  });

  it('keys accrual by pocket and period, so a retried job credits once', () => {
    expect(t.savingsAccrual('u1', 'USD', 'p', 124n, '2026-08-01').idempotencyKey).toBe(
      t.savingsAccrual('u1', 'USD', 'p', 999n, '2026-08-01').idempotencyKey,
    );
    expect(t.savingsAccrual('u1', 'USD', 'p', 124n, '2026-08-01').idempotencyKey).not.toBe(
      t.savingsAccrual('u1', 'USD', 'p', 124n, '2026-08-02').idempotencyKey,
    );
  });

  it('holds the fee with the amount, so a failed remittance refunds in full', () => {
    const fund = t.remittanceFund('u1', 'GBP', 10_000n, 250n, 'r1');
    const held = fund.postings.find((p) => p.account.code.endsWith(':HELD'))!;
    expect(held.amountMinor).toBe(10_250n);
  });

  it('releases exactly what funding reserved', () => {
    // If out debited less than fund held, the difference is stranded in HELD
    // where no screen shows it and no job returns it.
    const fund = t.remittanceFund('u1', 'GBP', 10_000n, 250n, 'r1');
    const out = t.remittanceDeliverOut('u1', 'GBP', 10_000n, 250n, 'r1');
    const held = (e: LedgerEntryInput) =>
      e.postings
        .filter((p) => p.account.code.endsWith(':HELD'))
        .reduce((a, p) => a + (p.direction === 'CR' ? p.amountMinor : -p.amountMinor), 0n);
    expect(held(fund) + held(out)).toBe(0n);
  });

  it('takes the remittance fee in the send currency only', () => {
    const out = t.remittanceDeliverOut('u1', 'GBP', 10_000n, 250n, 'r1');
    const inn = t.remittanceDeliverIn('PKR', 3_500_000n, 'r1');
    expect(out.postings.some((p) => p.account.code === 'INCOME:SYSTEM:FEES:REMIT:GBP')).toBe(true);
    // Nothing on the receive leg may be a fee: the recipient gets what was
    // quoted, which is the whole point of the transparency P04 asks for.
    expect(inn.postings.some((p) => p.account.code.includes(':FEES:'))).toBe(false);
  });

  it('credits a wallet recipient directly instead of the payable', () => {
    const toWallet = t.remittanceDeliverIn('PKR', 3_500_000n, 'r1', 'u2');
    const codes = toWallet.postings.map((p) => p.account.code);
    expect(codes).toContain('LIABILITY:USER:u2:PKR:AVAILABLE');
    expect(codes.join()).not.toContain('REMIT_PAYABLE');
  });

  it('keeps the two remittance legs on separate idempotency keys', () => {
    // One key for both legs would mean the second leg is refused as a duplicate
    // and the receive currency is never owed to anyone.
    const out = t.remittanceDeliverOut('u1', 'GBP', 10_000n, 250n, 'r1');
    const inn = t.remittanceDeliverIn('PKR', 3_500_000n, 'r1');
    const fund = t.remittanceFund('u1', 'GBP', 10_000n, 250n, 'r1');
    expect(new Set([out.idempotencyKey, inn.idempotencyKey, fund.idempotencyKey]).size).toBe(3);
  });
});
