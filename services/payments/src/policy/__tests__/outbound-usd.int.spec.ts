import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { ErrorCode } from '@finfusion/dto';
import { MoneyClient } from '../../clients/money.client.js';
import { RiskService } from '../risk.service.js';
import { billerPseudoUserId } from '../counterparty.js';
import {
  closePaymentsDb,
  newUserId,
  paymentsDb,
  paymentsMetrics,
  startFakeMoney,
  type FakeMoney,
  type PaymentsDb,
} from '../../__tests__/integration/harness.js';

/**
 * The tier limits are only as good as the set of movements they can see.
 *
 * `RiskService` summed `payments.payments` from M02 until P4.3. Bank transfers
 * (M03) and bills (M04) live in their own tables, so neither counted: a tier-0
 * user who had spent their whole daily allowance on P2P was refused the next
 * P2P dollar and could still wire out anything under the rail cap. Nothing
 * failed. Every test passed. The limit simply did not apply to two thirds of
 * the ways money leaves.
 *
 * Migration 0009 replaced the three hand-written queries with one view. This
 * file is what stops the gap reopening: the first test fails if a table
 * carrying `usd_minor` is not in the view, so the *next* outbound movement —
 * top-ups, remittances, payouts, all due in this phase — cannot be added
 * without either joining the view or consciously excluding itself.
 */

let db: PaymentsDb;
let money: FakeMoney;

beforeAll(async () => {
  money = await startFakeMoney();
  db = await paymentsDb();
  process.env.MONEY_SERVICE_URL = money.url;
  process.env.INTERNAL_API_KEY = 'dev-internal-key';
}, 60_000);

afterAll(async () => {
  await money.close();
  await closePaymentsDb();
});

function risk(): RiskService {
  return new RiskService(db, new MoneyClient(), paymentsMetrics());
}

/**
 * Tables that carry a USD value but are **not** outbound movements.
 *
 * Every entry needs a reason, and the reason has to be about what the table
 * means rather than about making this test pass. The bar: adding it to the view
 * would count money that never left, or count the same money twice.
 *
 * This list is reviewed at each phase's closing audit. It should shrink or stay
 * still — a phase that grows it is a phase that added a way to move money and
 * then argued its way out of the limits.
 */
const NOT_OUTBOUND: Record<string, string> = {
  payment_requests:
    'A request asks someone else for money; it moves none. Settling one writes a ' +
    'row in `payments` with kind=request, which the view already counts — so ' +
    'including requests as well would count every settled request twice, and ' +
    'would also charge the *requester* for money they received.',
  remittance_quotes:
    'A quote is a price, not a transfer. It is stored so the rate shown is the rate ' +
    'charged, and most are never funded — counting them would let window-shopping ' +
    'exhaust somebody’s daily limit before they sent anything. The funded ' +
    'remittance is counted, from the `remittances` table.',

  // The two payout tables are the same exclusion as `payment_requests`, for the
  // same reason, and it is worth stating rather than assuming: a payout item is
  // not a new way for money to leave. It *becomes* an ordinary payment (S2) or
  // an ordinary bank transfer (S6/S7), and the view already counts both.
  //
  // This is the direct consequence of §3d's "a batch is a scheduling construct".
  // If that ever stops being true — if a batch starts posting on its own — this
  // entry becomes wrong and should fail loudly rather than being edited to match.
  payout_batches:
    'A batch posts nothing (§3d). Its `usd_minor` is the *intended* total, used ' +
    'to warn before a run starts; the money that actually leaves is counted from ' +
    '`payments` and `transfers` as each item settles. Counting the batch as well ' +
    'would double every payout, and would charge the sender for rows that failed.',
  payout_items:
    'An item becomes a row in `payments` (wallet) or `transfers` (bank), both of ' +
    'which the view already counts. Including items too would count every payout ' +
    'twice. A failed item posts nothing at all, so there is nothing to count.',

  // P4.9. The strongest exclusion in this list, because the table is not a way
  // of moving money at all — it is a *record of movements that already
  // happened*, written after they settled for the budgeting charts.
  transaction_categories:
    'A categorised movement is a note about a payment, bill, transfer or ' +
    'remittance that has already been counted from the table it actually came ' +
    'from. Including it would count every outbound movement in the platform ' +
    'exactly twice and halve everybody’s effective limit. It also files money ' +
    'coming *in*, which has no business in an outbound total at all.',
};

describe('outbound_usd — every way money leaves is in one place', () => {
  it('declares no exclusion for a table that no longer exists', async () => {
    // A stale exclusion is how a real gap hides: the table is renamed, the
    // entry stops matching anything, and the reason stops being read.
    const existing = await db.db.execute<{ table_name: string }>(sql`
      SELECT table_name FROM information_schema.tables
       WHERE table_schema = 'payments' AND table_type = 'BASE TABLE'
    `);
    const names = new Set(existing.map((t) => t.table_name));
    for (const name of Object.keys(NOT_OUTBOUND)) {
      expect(names, `NOT_OUTBOUND lists ${name}, which does not exist`).toContain(name);
    }
  });

  it('includes every table that records a USD value', async () => {
    const tables = await db.db.execute<{ table_name: string }>(sql`
      SELECT c.table_name
        FROM information_schema.columns c
        JOIN information_schema.tables t
          ON t.table_schema = c.table_schema AND t.table_name = c.table_name
       WHERE c.table_schema = 'payments'
         AND c.column_name  = 'usd_minor'
         AND t.table_type   = 'BASE TABLE'
    `);

    // Sanity: if this found nothing, everything below would pass vacuously.
    expect(tables.length, 'no usd_minor columns found — has the schema moved?').toBeGreaterThan(0);

    const [view] = await db.db.execute<{ definition: string }>(sql`
      SELECT definition FROM pg_views WHERE schemaname = 'payments' AND viewname = 'outbound_usd'
    `);
    expect(view?.definition, 'outbound_usd view is missing').toBeTruthy();

    for (const t of tables) {
      if (t.table_name in NOT_OUTBOUND) continue;
      expect(
        view.definition,
        `payments.${t.table_name} records usd_minor but is not in outbound_usd — ` +
          'either union it in (migration) or add it to NOT_OUTBOUND with a reason',
      ).toContain(t.table_name);
    }

    // And the exclusions have to still be *needed*: if a table stops carrying a
    // USD value, its entry here is dead weight that will be read as precedent.
    const carrying = new Set(tables.map((t) => t.table_name));
    for (const name of Object.keys(NOT_OUTBOUND)) {
      expect(carrying, `${name} no longer records usd_minor — drop its exclusion`).toContain(name);
    }
  });

  it('sees a bank transfer when totalling what a user has sent today', async () => {
    // The bug, stated as a test. Written against the view directly rather than
    // through TransfersService so it keeps meaning if that service changes.
    const user = newUserId();
    await db.db.execute(sql`
      INSERT INTO payments.transfers
        (user_id, rail, status, asset, amount_minor, fee_minor, usd_minor,
         settle_entry_id,
         beneficiary_iban, beneficiary_title, idempotency_key, request_hash)
      VALUES (${user}, 'instant', 'settled', 'USD', '40000', '0', '40000',
              gen_random_uuid(),
              ${'GB00TEST' + Date.now()}, 'Test Payee', ${'k' + Date.now()}, 'h')
    `);

    const rows = await db.db.execute<{ total: string }>(sql`
      SELECT COALESCE(SUM(usd_minor), 0)::text AS total
        FROM payments.outbound_usd WHERE user_id = ${user}
    `);
    expect(rows[0]?.total).toBe('40000');
  });

  it('refuses a payment that a bank transfer has already used the allowance for', async () => {
    // End to end through the gate: $400 wired, then a $200 send against a
    // tier-0 daily cap of $500. Before 0009 this was allowed.
    const user = newUserId();
    await db.db.execute(sql`
      INSERT INTO payments.transfers
        (user_id, rail, status, asset, amount_minor, fee_minor, usd_minor,
         settle_entry_id,
         beneficiary_iban, beneficiary_title, idempotency_key, request_hash)
      VALUES (${user}, 'instant', 'settled', 'USD', '40000', '0', '40000',
              gen_random_uuid(),
              ${'GB01TEST' + Date.now()}, 'Test Payee', ${'k2' + Date.now()}, 'h')
    `);

    await expect(
      risk().assess({
        senderId: user,
        tier: 'tier0',
        recipientId: newUserId(),
        asset: 'USD',
        amountMinor: 200_00n,
        hasStepUp: true,
      }),
    ).rejects.toMatchObject({ code: ErrorCode.LIMIT_EXCEEDED });
  });

  it('does not count a returned transfer against the allowance', async () => {
    // Deliberate asymmetry (0009). The money came back; holding it against
    // someone's daily limit would punish them for the bank's decision.
    const user = newUserId();
    await db.db.execute(sql`
      INSERT INTO payments.transfers
        (user_id, rail, status, asset, amount_minor, fee_minor, usd_minor,
         return_entry_id,
         beneficiary_iban, beneficiary_title, idempotency_key, request_hash)
      VALUES (${user}, 'wire', 'returned', 'USD', '40000', '0', '40000',
              gen_random_uuid(),
              ${'GB02TEST' + Date.now()}, 'Test Payee', ${'k3' + Date.now()}, 'h')
    `);

    const rows = await db.db.execute<{ total: string }>(sql`
      SELECT COALESCE(SUM(usd_minor), 0)::text AS total
        FROM payments.outbound_usd WHERE user_id = ${user}
    `);
    expect(rows[0]?.total).toBe('0');
  });

  it('does not count a bill that was only looked at', async () => {
    const user = newUserId();
    await insertBill(user, 'fetched', '5000');
    const rows = await db.db.execute<{ total: string }>(sql`
      SELECT COALESCE(SUM(usd_minor), 0)::text AS total
        FROM payments.outbound_usd WHERE user_id = ${user}
    `);
    expect(rows[0]?.total).toBe('0');
  });

  it('counts a paid bill', async () => {
    const user = newUserId();
    await insertBill(user, 'paid', '5000');
    const rows = await db.db.execute<{ total: string }>(sql`
      SELECT COALESCE(SUM(usd_minor), 0)::text AS total
        FROM payments.outbound_usd WHERE user_id = ${user}
    `);
    expect(rows[0]?.total).toBe('5000');
  });

  it('recognises a biller reference paid before, so step-up is not asked twice', async () => {
    // The other half of the same gap. A counterparty check that only reads
    // `payments` makes every bill payment a first-time one, which means the
    // step-up dialog on every electricity bill, every month, forever — and
    // step-up asked reflexively is the habit phishing relies on.
    const user = newUserId();
    const counterparty = billerPseudoUserId('metro-power', '04001234567890');
    await insertBill(user, 'paid', '1000', counterparty);

    await expect(
      risk().assess({
        senderId: user,
        tier: 'tier1',
        recipientId: counterparty,
        asset: 'USD',
        amountMinor: 10_00n,
        // No step-up token. If the prior payment is invisible this throws
        // STEP_UP_REQUIRED, which is exactly the behaviour being fixed.
        hasStepUp: false,
      }),
    ).resolves.toMatchObject({ firstTimeRecipient: false });
  });

  it('still asks for step-up on a reference never paid before', async () => {
    // The complement, so the test above cannot pass by the check being disabled.
    const user = newUserId();
    await expect(
      risk().assess({
        senderId: user,
        tier: 'tier1',
        recipientId: billerPseudoUserId('metro-power', '99999999999999'),
        asset: 'USD',
        amountMinor: 10_00n,
        hasStepUp: false,
      }),
    ).rejects.toMatchObject({ code: ErrorCode.STEP_UP_REQUIRED });
  });
});

let n = 0;
async function insertBill(
  userId: string,
  status: string,
  usdMinor: string,
  counterpartyId?: string,
): Promise<void> {
  const ref = `0400${Date.now()}${n++}`.slice(0, 14);
  await db.db.execute(sql`
    INSERT INTO payments.bills
      (user_id, biller_id, category, reference, customer_name, period,
       amount_minor, surcharge_minor, fee_minor, usd_minor, counterparty_id,
       asset, due_date, status, idempotency_key)
    VALUES (${userId}, 'metro-power', 'electricity', ${ref}, 'Test Payer', '2026-08',
            ${usdMinor}, '0', '0', ${usdMinor},
            ${counterpartyId ?? null}, 'USD', now(), ${status}::payments.bill_status,
            ${'fetch:' + ref})
  `);
}
