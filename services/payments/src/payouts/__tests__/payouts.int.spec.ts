import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { and, eq, sql } from 'drizzle-orm';
import { ErrorCode } from '@finfusion/dto';
import { Topics, validateEvent } from '@finfusion/events';
import { MoneyClient } from '../../clients/money.client.js';
import { ProfileClient } from '../../clients/profile.client.js';
import { ActivityService } from '../../activity/activity.service.js';
import { RiskService } from '../../policy/risk.service.js';
import { NoopFraudScorer } from '../../policy/fraud.js';
import { P2pService } from '../../p2p/p2p.service.js';
import { TransfersService } from '../../transfers/transfers.service.js';
import { BankRailGateway } from '../../bankrail/rail.gateway.js';
import { PayoutsService } from '../payouts.service.js';
import { parseCsv } from '../csv.js';
import { outbox, payoutBatches, payoutItems } from '../../db/schema.js';
import {
  closePaymentsDb,
  fakeBalance,
  fundFake,
  newUserId,
  paymentsDb,
  paymentsMetrics,
  startFakeKyc,
  startFakeMoney,
  startFakeProfile,
  type FakeKyc,
  type FakeMoney,
  type FakeProfile,
  type PaymentsDb,
} from '../../__tests__/integration/harness.js';
import { KycClient } from '../../clients/kyc.client.js';

/**
 * Mass payouts, end to end against real Postgres and a real ledger model.
 *
 * The unit specs next door prove the parser and the validator. This proves what
 * they cannot: that an item really becomes an ordinary payment, that a batch
 * with failures in it reports them accurately, and — the one P04 §Testing names
 * by name — that **the reconciliation report agrees with the ledger** when some
 * rows did not pay.
 */

let db: PaymentsDb;
let money: FakeMoney;
let profile: FakeProfile;
let svc: PayoutsService;
let activity: ActivityService;
let kyc: FakeKyc;

beforeAll(async () => {
  money = await startFakeMoney();
  profile = await startFakeProfile();
  db = await paymentsDb();

  process.env.MONEY_SERVICE_URL = money.url;
  process.env.USER_PROFILE_SERVICE_URL = profile.url;
  process.env.INTERNAL_API_KEY = 'dev-internal-key';
  process.env.STEP_UP_USD_THRESHOLD = '100000000';
  process.env.VELOCITY_MAX_SENDS_PER_HOUR = '5000';

  const moneyClient = new MoneyClient();
  const profiles = new ProfileClient();
  const metrics = paymentsMetrics();
  /*
   * The argument lists here are load-bearing and unchecked by any compiler.
   *
   * `tsconfig.json` excludes `__tests__`, and vitest strips types without
   * checking them, so a wrong constructor call is a runtime surprise rather
   * than a build error. The first draft of this file passed a `FraudScorer` to
   * `P2pService` — which takes five arguments, not six — so `metrics` fell off
   * the end and every payout failed with "this.metrics.timeSend is not a
   * function", recorded in `payout_items.error` and nowhere else.
   *
   * That is the known gap in `docs/known-gaps.md` biting the very next chunk
   * after it was written down.
   */
  const risk = new RiskService(db, moneyClient, metrics, new NoopFraudScorer());
  const p2p = new P2pService(db, moneyClient, profiles, risk, metrics);
  const transfers = new TransfersService(
    db,
    moneyClient,
    profiles,
    risk,
    new BankRailGateway(),
    metrics,
  );

  // A real KycClient pointed at the fake, so the tier lookup the worker depends
  // on is exercised rather than stubbed — see the tier test at the bottom.
  kyc = await startFakeKyc();
  process.env.KYC_SERVICE_URL = kyc.url;

  svc = new PayoutsService(db, moneyClient, profiles, p2p, transfers, new KycClient(), metrics);

  /*
   * Clear batches left queued by an earlier run.
   *
   * `runDue` claims the **five oldest** queued or processing batches, which is
   * right in production — a batch uploaded first should be paid first — and
   * hostile to a shared test database. Leftovers from a previous run or from
   * `verify-payouts.mjs` sit at the head of that queue forever, because their
   * recipients belong to a profile fake that is no longer listening, so every
   * `drain()` here spends its passes on them and the batch under test is never
   * reached. It surfaces as "expected 'queued' to be 'completed'", which points
   * at the wrong thing entirely.
   *
   * Safe to do: the suite refuses to run at all unless the services are stopped
   * (`assertServicesStopped`), so no live worker owns these rows.
   *
   * Cancelled rather than deleted. Deleting cascades into `payout_item_events`,
   * which is append-only and refuses — correctly. Taking a batch out of the
   * queue is the operation actually wanted here, and it leaves the history
   * intact, which is what an append-only table is for.
   */
  await db.db.execute(sql`
    UPDATE payments.payout_items SET status = 'skipped'
     WHERE status = 'pending'
       AND batch_id IN (
         SELECT id FROM payments.payout_batches WHERE status IN ('queued', 'processing')
       )
  `);
  await db.db.execute(sql`
    UPDATE payments.payout_batches
       SET status = 'cancelled', failure_reason = 'Cleared by the payout test suite.',
           completed_at = now()
     WHERE status IN ('queued', 'processing')
  `);
  activity = new ActivityService(db, new MoneyClient(), new ProfileClient());
}, 60_000);

afterAll(async () => {
  await money.close();
  await profile.close();
  await kyc.close();
  await closePaymentsDb();
});

let n = 0;
const key = () => `po-${Date.now()}-${n++}-${Math.random().toString(36).slice(2)}`;

function payer(fund = 1_000_000_00n): string {
  const id = newUserId();
  fundFake(money, id, 'USD', fund);
  return id;
}

/** A recipient the profile fake will resolve. */
function recipient(handle: string): string {
  const id = newUserId();
  profile.handles.set(handle.toLowerCase(), id);
  profile.names.set(id, handle.replace('@', ''));
  return id;
}

/** Registers a recipient and returns the handle, for use inline in a row list. */
function recipientHandle(handle: string): string {
  recipient(handle);
  return handle;
}

const ctx = (userId: string) => ({
  userId,
  tier: 'tier2',
  hasStepUp: true,
  idempotencyKey: key(),
});

/**
 * Runs the worker until a batch is finished, or until nothing moves.
 *
 * The `batchId` argument is not optional decoration. `runDue` claims the **five
 * oldest** queued batches per pass, and this file creates batches in `intake`
 * that it never runs — so by the time a later test wants its own batch paid,
 * five older ones are ahead of it in the queue.
 *
 * The first version stopped as soon as a pass reported nothing paid or failed,
 * which is exactly what a pass looks like when it spends itself *finishing*
 * those five and never reaches the sixth. The test then failed with "expected
 * 'queued' to be 'completed'", which reads like a broken worker and is actually
 * a broken helper.
 */
async function drain(batchId?: string, times = 60): Promise<void> {
  for (let i = 0; i < times; i++) {
    await svc.runDue();

    if (batchId) {
      const [b] = await db.db
        .select({ status: payoutBatches.status })
        .from(payoutBatches)
        .where(eq(payoutBatches.id, batchId));
      if (b && b.status !== 'queued' && b.status !== 'processing') return;
      continue;
    }

    // No id given: keep going until *nothing* is outstanding. Stopping on a
    // pass that moved nothing is the bug described above — that is precisely
    // what finishing five batches and never reaching the sixth looks like.
    const [{ n }] = (await db.db.execute<{ n: string }>(sql`
      SELECT count(*)::text AS n FROM payments.payout_batches
       WHERE status IN ('queued', 'processing')
    `)) as unknown as Array<{ n: string }>;
    if (Number(n) === 0) return;
  }
}

// ---------------------------------------------------------------------------

describe('intake', () => {
  it('accepts good rows and reports the bad ones against their line numbers', async () => {
    const user = payer();
    recipient('@alpha');
    recipient('@beta');

    const batch = await svc.createFromRows(ctx(user), {
      asset: 'USD',
      rows: [
        { recipient: '@alpha', amount: '10.00' },
        { recipient: '@beta', amount: 'not a number' },
        { recipient: '@nobody-at-all', amount: '5.00' },
      ],
    });

    expect(batch.itemCount).toBe(1);
    expect(batch.rejected).toHaveLength(2);
    // Row 3 is the bad amount, row 4 the unresolvable handle — both offset by
    // one so the number matches a spreadsheet's own line.
    expect(batch.rejected.map((r) => r.rowNumber)).toEqual([3, 4]);
    expect(batch.rejected[1].error).toMatch(/No FinFusion account/i);
    expect(batch.status).toBe('queued');
  });

  it('answers 422 with per-row details when nothing can be paid', async () => {
    /*
     * M04 §APIs: "422 validation w/ per-row payout details".
     *
     * The first version created the batch with status `invalid` and answered
     * 201 — telling a client something was created when nothing was, and
     * leaving a row in the batch list that could never do anything. Found in
     * the P4.7 audit by re-reading the API line rather than the module doc.
     */
    const user = payer();
    await expect(
      svc.createFromRows(ctx(user), {
        asset: 'USD',
        rows: [
          { recipient: '@ghost', amount: '10.00' },
          { recipient: '@also-nobody', amount: 'nope' },
        ],
      }),
    ).rejects.toMatchObject({ code: ErrorCode.UNPROCESSABLE_ROWS });

    // And nothing was created.
    const all = await db.db.select().from(payoutBatches).where(eq(payoutBatches.userId, user));
    expect(all, 'a batch was created for rows that can never be paid').toHaveLength(0);
  });

  it('puts a row number on every detail, so a 10,000-row file is fixable', async () => {
    // The half that makes the 422 usable. "Invalid batch" is not something
    // anybody can act on.
    const user = payer();
    try {
      await svc.createFromRows(ctx(user), {
        asset: 'USD',
        rows: [
          { recipient: '@ghost', amount: '10.00' },
          { recipient: '@nobody', amount: '5.00' },
        ],
      });
      throw new Error('should have thrown');
    } catch (e) {
      const details = (e as { details?: Array<{ row?: number; issue: string }> }).details ?? [];
      expect(details).toHaveLength(2);
      // Rows 2 and 3: the header is line 1.
      expect(details.map((d) => d.row)).toEqual([2, 3]);
      expect(details.every((d) => (d.issue ?? '').length > 10)).toBe(true);
    }
  });

  it('caps the details rather than returning ten thousand of them', async () => {
    // A file of nothing but errors would otherwise produce an error body larger
    // than the upload. The count is in the message; the first hundred are
    // enough to see the pattern.
    const user = payer();
    const rows = Array.from({ length: 250 }, (_, i) => ({
      recipient: `@nobody-${i}`,
      amount: '1.00',
    }));
    try {
      await svc.createFromRows(ctx(user), { asset: 'USD', rows });
      throw new Error('should have thrown');
    } catch (e) {
      const err = e as { details?: unknown[]; message: string };
      expect(err.details).toHaveLength(100);
      expect(err.message).toContain('250');
    }
  });

  it('still accepts a batch where only some rows were rejected', async () => {
    // The complement, and the reason this is not simply "422 on any rejection":
    // discarding a 10,000-row payroll over three typos would be worse than the
    // problem it solves.
    const user = payer();
    recipient('@partial-ok');
    const batch = await svc.createFromRows(ctx(user), {
      asset: 'USD',
      rows: [
        { recipient: '@partial-ok', amount: '1.00' },
        { recipient: '@ghost', amount: '1.00' },
      ],
    });
    expect(batch.status).toBe('queued');
    expect(batch.itemCount).toBe(1);
    expect(batch.rejected).toHaveLength(1);
  });

  it('refuses to pay the uploader themselves, before anything runs', async () => {
    // Caught at validation rather than mid-run: `sendResolved` would refuse it
    // anyway, but by then 9,999 other people have been paid and the failure is
    // buried in a reconciliation report.
    const user = payer();
    profile.handles.set('@me', user);
    profile.names.set(user, 'Me');

    // The only row, so this is now the 422 path rather than a batch with an
    // empty item list.
    await expect(
      svc.createFromRows(ctx(user), {
        asset: 'USD',
        rows: [{ recipient: '@me', amount: '10.00' }],
      }),
    ).rejects.toMatchObject({ code: ErrorCode.UNPROCESSABLE_ROWS });

    const withOthers = await svc.createFromRows(ctx(user), {
      asset: 'USD',
      rows: [
        { recipient: '@me', amount: '10.00' },
        { recipient: recipientHandle('@not-me'), amount: '1.00' },
      ],
    });
    expect(withOthers.itemCount).toBe(1);
    expect(withOthers.rejected[0].error).toMatch(/your own account/i);
  });

  it('returns the same batch for a replayed idempotency key', async () => {
    const user = payer();
    recipient('@gamma');
    const c = ctx(user);
    const body = { asset: 'USD', rows: [{ recipient: '@gamma', amount: '10.00' }] };

    const first = await svc.createFromRows(c, body);
    const second = await svc.createFromRows(c, body);
    expect(second.id).toBe(first.id);

    const all = await db.db.select().from(payoutBatches).where(eq(payoutBatches.userId, user));
    expect(all).toHaveLength(1);
  });

  it('parses a CSV with a column mapping', async () => {
    const user = payer();
    recipient('@delta');
    const batch = await svc.createFromCsv(ctx(user), {
      asset: 'USD',
      csv: 'employee,handle,net pay\r\n"Khan, Ayesha",@delta,250.00\r\n',
      mapping: { recipient: 'handle', amount: 'net pay', name: 'employee' },
      filename: 'march-payroll.csv',
    });
    expect(batch.itemCount).toBe(1);
    expect(batch.total).toBe('250.00');
  });

  it('emits a valid batch-created event', async () => {
    const user = payer();
    recipient('@epsilon');
    const batch = await svc.createFromRows(ctx(user), {
      asset: 'USD',
      rows: [{ recipient: '@epsilon', amount: '10.00' }],
    });

    const rows = await db.db
      .select()
      .from(outbox)
      .where(
        and(
          eq(outbox.topic, Topics.payout.batchCreated),
          sql`${outbox.payload}->'payload'->>'batchId' = ${batch.id}`,
        ),
      );
    const mine = rows.filter(
      (r) => (r.payload as { payload?: { batchId?: string } }).payload?.batchId === batch.id,
    );
    expect(mine).toHaveLength(1);
    /*
     * `validateEvent(topic, raw)` — two arguments, and it *returns* a result
     * rather than throwing.
     *
     * This line used to read `expect(() => validateEvent(x)).not.toThrow()`,
     * which asserted precisely nothing: the call could not throw, and the
     * missing argument was invisible because `__tests__` was excluded from
     * typecheck. Seven sites across three specs claimed to check contract
     * conformance and checked none. Found the day `tsconfig.typecheck.json`
     * started covering test files.
     */
    expect(validateEvent(Topics.payout.batchCreated, mine[0].payload)).toEqual({ ok: true });
  });
});

describe('execution', () => {
  it('pays every item as an ordinary payment', async () => {
    const user = payer();
    const a = recipient('@pay-a');
    const b = recipient('@pay-b');

    const batch = await svc.createFromRows(ctx(user), {
      asset: 'USD',
      rows: [
        { recipient: '@pay-a', amount: '10.00' },
        { recipient: '@pay-b', amount: '15.00' },
      ],
    });
    await drain(batch.id);

    const done = await svc.get(user, batch.id);
    expect(done.status).toBe('completed');
    expect(done.paidCount).toBe(2);
    expect(done.paid).toBe('25.00');

    // The money really moved, in the ledger the rest of the service uses.
    expect(fakeBalance(money, a, 'USD')).toBe(10_00n);
    expect(fakeBalance(money, b, 'USD')).toBe(15_00n);
  });

  it('gives every paid item a ledger entry', async () => {
    // The property the reconciliation report depends on, and the one the schema
    // enforces: a `paid` row with no entry behind it cannot exist.
    const user = payer();
    recipient('@entry-check');
    const batch = await svc.createFromRows(ctx(user), {
      asset: 'USD',
      rows: [{ recipient: '@entry-check', amount: '7.00' }],
    });
    await drain(batch.id);

    const items = await db.db.select().from(payoutItems).where(eq(payoutItems.batchId, batch.id));
    expect(items[0].status).toBe('paid');
    expect(items[0].entryId).toBeTruthy();
    expect(items[0].paymentId).toBeTruthy();
  });

  it('shows each item in the sender’s activity feed', async () => {
    // Because an item is an ordinary payment, this works with no code in the
    // payout service to arrange it — which is the argument in ADR-011.
    const user = payer();
    recipient('@feed-check');
    const batch = await svc.createFromRows(ctx(user), {
      asset: 'USD',
      rows: [{ recipient: '@feed-check', amount: '3.00' }],
    });
    await drain(batch.id);

    const feed = await activity.list(user, 20);
    const row = feed.data.find((i) => i.kind === 'payment' && i.amount === '3.00');
    expect(row, 'a payout item never reached the feed').toBeDefined();
    expect(row!.direction).toBe('out');
  });

  it('pays each row exactly once, however many times the worker runs', async () => {
    /*
     * The property everything else rests on. `payout:<batchId>:<rowNumber>` is
     * derived from the uploaded row, so a worker that ran twice — two
     * instances, a restart mid-chunk, a retry — cannot pay anybody twice.
     */
    const user = payer();
    const a = recipient('@once-only');
    const batch = await svc.createFromRows(ctx(user), {
      asset: 'USD',
      rows: [{ recipient: '@once-only', amount: '20.00' }],
    });

    await drain(batch.id);
    // Force the item back to pending, as a crashed mid-write would leave it,
    // and run again. The ledger key is unchanged, so the second attempt must
    // replay rather than send.
    await db.db
      .update(payoutItems)
      .set({ status: 'pending', entryId: null })
      .where(eq(payoutItems.batchId, batch.id));
    await drain(batch.id);

    expect(fakeBalance(money, a, 'USD')).toBe(20_00n);
  });
});

describe('partial failure and reconciliation', () => {
  /**
   * P04 §Testing names this: "payout batch w/ injected failures → reconciliation
   * correct". The failure is injected by giving the payer enough for the first
   * two rows and not the third.
   */
  async function partialBatch() {
    const user = payer(25_00n); // enough for 10 + 10, not for the third
    recipient('@p1');
    recipient('@p2');
    recipient('@p3');

    const batch = await svc.createFromRows(ctx(user), {
      asset: 'USD',
      rows: [
        { recipient: '@p1', amount: '10.00' },
        { recipient: '@p2', amount: '10.00' },
        { recipient: '@p3', amount: '10.00' },
      ],
    });
    await drain(batch.id);
    return { user, batch: await svc.get(user, batch.id) };
  }

  it('completes with an honest count when some rows could not pay', async () => {
    const { batch } = await partialBatch();
    expect(batch.status).toBe('completed');
    expect(batch.paidCount).toBe(2);
    expect(batch.failedCount).toBe(1);
    // What was asked for, and what actually left. Both, because "you asked to
    // send 30 and 20 went" is the sentence a partial batch has to be able to say.
    expect(batch.total).toBe('30.00');
    expect(batch.paid).toBe('20.00');
  });

  it('gives the failed row a reason a person could act on', async () => {
    const { user, batch } = await partialBatch();
    const items = (await svc.items(user, batch.id)).data;
    const failed = items.find((i) => i.status === 'failed')!;
    expect(failed.error).toBeTruthy();
    expect(failed.error!.length).toBeGreaterThan(10);
    // §3d: "a failure with an entry id would be claiming money moved."
    expect(failed.entryId).toBeNull();
  });

  it('produces a reconciliation report that agrees with the ledger', async () => {
    const { user, batch } = await partialBatch();
    const report = await svc.reconciliation(user, batch.id);

    expect(report.summary.paid).toBe('2');
    expect(report.summary.failed).toBe('1');
    expect(report.summary.paidTotal).toBe('20.00');
    expect(report.summary.requestedTotal).toBe('30.00');

    /*
     * Parsed with the real parser rather than split on commas.
     *
     * The first version of this test did `line.split(',')`, which worked until
     * a failure reason contained a comma — "Insufficient funds in
     * LIABILITY:USER:…, needs 1000" — and then the columns shifted and the
     * assertion failed against a message rather than an entry id. A test that
     * cannot read its own output format is testing the wrong thing.
     */
    const parsed = parseCsv(report.csv);
    const col = (name: string) => parsed.header.indexOf(name);
    const rows = parsed.rows.map((r) => r.cells);

    const paidRows = rows.filter((c) => c[col('status')] === 'paid');
    const failedRows = rows.filter((c) => c[col('status')] === 'failed');
    expect(paidRows).toHaveLength(2);
    expect(failedRows).toHaveLength(1);

    // Every paid line names an entry; no failed line does. That is what makes
    // the report checkable against the ledger rather than against itself.
    for (const cells of paidRows) {
      expect(cells[col('entry_id')], 'a paid row with no entry id').toMatch(/[0-9a-f-]{36}/);
    }
    expect(failedRows[0][col('entry_id')]).toBe('');
    expect(failedRows[0][col('error')].length).toBeGreaterThan(10);
  });

  it('computes the report’s total from the rows, not the batch counter', async () => {
    /*
     * Deliberate redundancy. If the denormalised counter and the items ever
     * disagree, the rows are the copy that can be checked against the ledger —
     * so a report that quoted the counter would hide exactly the bug worth
     * finding.
     */
    const { user, batch } = await partialBatch();
    await db.db
      .update(payoutBatches)
      .set({ paidMinor: '999999' })
      .where(eq(payoutBatches.id, batch.id));

    const report = await svc.reconciliation(user, batch.id);
    expect(report.summary.paidTotal).toBe('20.00');
  });

  it('neutralises a formula hidden in an uploaded name', async () => {
    // The report is opened in Excel by somebody who trusts it because it came
    // from us. The name came from an upload.
    const user = payer();
    recipient('@evil');
    const batch = await svc.createFromRows(ctx(user), {
      asset: 'USD',
      rows: [{ recipient: '@evil', amount: '1.00', name: "=cmd|'/c calc'!A1" }],
    });
    await drain(batch.id);

    const report = await svc.reconciliation(user, batch.id);
    expect(report.csv).not.toMatch(/(^|,|")=cmd/);
    expect(report.csv).toContain("'=cmd");
  });

  it('re-queues only the failed rows on retry', async () => {
    const { user, batch } = await partialBatch();
    // Top the payer up so the retry can succeed.
    fundFake(money, user, 'USD', 50_00n);

    const requeued = await svc.retryFailed(user, batch.id);
    expect(requeued.status).toBe('queued');
    expect(requeued.failedCount).toBe(0);

    await drain(batch.id);
    const after = await svc.get(user, batch.id);
    expect(after.paidCount).toBe(3);
    expect(after.paid).toBe('30.00');
  });

  it('refuses a retry when nothing failed', async () => {
    const user = payer();
    recipient('@all-good');
    const batch = await svc.createFromRows(ctx(user), {
      asset: 'USD',
      rows: [{ recipient: '@all-good', amount: '1.00' }],
    });
    await drain(batch.id);
    await expect(svc.retryFailed(user, batch.id)).rejects.toMatchObject({
      code: ErrorCode.CONFLICT,
    });
  });

  it('emits item amounts in major units, which no schema can check', async () => {
    /*
     * A real defect, found in P4.7's second audit.
     *
     * `payout.item.completed` was emitting `item.amountMinor` — minor units —
     * while the contract declares `decimalString` and every other event on this
     * bus carries major units. The schema is `/^\d+(\.\d+)?$/`, and `"1000"`
     * satisfies it perfectly while meaning a thousand dollars where ten moved.
     * `validateEvent` passed. The conformance suite passed. A consumer would
     * have been out by a factor of a hundred.
     *
     * So this asserts the **value**, not the shape. A schema can only say the
     * field looks like money; it cannot say whether it is the right money.
     */
    const user = payer();
    recipient('@units-check');
    const batch = await svc.createFromRows(ctx(user), {
      asset: 'USD',
      rows: [{ recipient: '@units-check', amount: '10.00' }],
    });
    await drain(batch.id);

    const rows = await db.db
      .select()
      .from(outbox)
      .where(
        and(
          eq(outbox.topic, Topics.payout.itemCompleted),
          sql`${outbox.payload}->'payload'->>'batchId' = ${batch.id}`,
        ),
      );
    const mine = rows.filter(
      (r) => (r.payload as { payload?: { batchId?: string } }).payload?.batchId === batch.id,
    );
    expect(mine).toHaveLength(1);

    const p = (mine[0].payload as { payload: Record<string, unknown> }).payload;
    expect(p.amount, 'minor units leaked onto the bus').toBe('10.00');
    expect(p.amount).not.toBe('1000');
    expect(validateEvent(Topics.payout.itemCompleted, mine[0].payload)).toEqual({ ok: true });
  });

  it('emits a valid completion event carrying the partial counts', async () => {
    const { batch } = await partialBatch();
    const rows = await db.db
      .select()
      .from(outbox)
      .where(
        and(
          eq(outbox.topic, Topics.payout.batchCompleted),
          sql`${outbox.payload}->'payload'->>'batchId' = ${batch.id}`,
        ),
      );
    const mine = rows.filter(
      (r) => (r.payload as { payload?: { batchId?: string } }).payload?.batchId === batch.id,
    );
    expect(mine).toHaveLength(1);
    expect(validateEvent(Topics.payout.batchCompleted, mine[0].payload)).toEqual({ ok: true });
    const p = (mine[0].payload as { payload: Record<string, unknown> }).payload;
    expect(p.paidCount).toBe(2);
    expect(p.failedCount).toBe(1);
  });
});

describe('approval and cancellation', () => {
  it('holds a batch that asked for a second pair of eyes', async () => {
    const user = payer();
    recipient('@approve-me');
    const batch = await svc.createFromRows(ctx(user), {
      asset: 'USD',
      rows: [{ recipient: '@approve-me', amount: '10.00' }],
      requireApproval: true,
    });
    expect(batch.status).toBe('awaiting_approval');

    // And stays held. An approval a worker eventually shrugs off is not a
    // control.
    await drain(batch.id);
    expect((await svc.get(user, batch.id)).status).toBe('awaiting_approval');
  });

  it('will not let the creator approve their own batch', async () => {
    // The whole point of dual approval. Enforced in the database too — see
    // `payout_approver_is_not_the_creator`.
    const user = payer();
    recipient('@self-approve');
    const batch = await svc.createFromRows(ctx(user), {
      asset: 'USD',
      rows: [{ recipient: '@self-approve', amount: '10.00' }],
      requireApproval: true,
    });
    await expect(svc.decide(user, batch.id, { decision: 'approve' })).rejects.toMatchObject({
      code: ErrorCode.FORBIDDEN,
    });
  });

  it('runs once a second person approves', async () => {
    const user = payer();
    const target = recipient('@approved-run');
    const batch = await svc.createFromRows(ctx(user), {
      asset: 'USD',
      rows: [{ recipient: '@approved-run', amount: '10.00' }],
      requireApproval: true,
    });

    await svc.decide(newUserId(), batch.id, { decision: 'approve', note: 'Checked' });
    await drain(batch.id);

    expect((await svc.get(user, batch.id)).paidCount).toBe(1);
    expect(fakeBalance(money, target, 'USD')).toBe(10_00n);
  });

  it('cancels an unrun batch without paying anybody', async () => {
    const user = payer();
    const target = recipient('@cancelled');
    const batch = await svc.createFromRows(ctx(user), {
      asset: 'USD',
      rows: [{ recipient: '@cancelled', amount: '10.00' }],
      requireApproval: true,
    });

    const cancelled = await svc.cancel(user, batch.id);
    expect(cancelled.status).toBe('cancelled');
    expect(cancelled.skippedCount).toBe(1);

    await drain(batch.id);
    expect(fakeBalance(money, target, 'USD')).toBe(0n);
  });

  it('does not un-pay what a cancelled batch already sent', async () => {
    // A cancel is "stop", not "undo". Money that has left cannot be recalled by
    // changing a status, and pretending otherwise would make the feed and the
    // ledger disagree.
    const user = payer();
    const first = recipient('@half-1');
    const batch = await svc.createFromRows(ctx(user), {
      asset: 'USD',
      rows: [
        { recipient: '@half-1', amount: '10.00' },
        { recipient: '@half-2', amount: '10.00' },
      ],
    });
    recipient('@half-2');

    await svc.runDue(); // pays what it can
    await svc.cancel(user, batch.id);

    const after = await svc.get(user, batch.id);
    expect(after.status).toBe('cancelled');
    expect(fakeBalance(money, first, 'USD')).toBe(10_00n);
  });

  it('will not read or cancel somebody else’s batch', async () => {
    const owner = payer();
    recipient('@theirs');
    const batch = await svc.createFromRows(ctx(owner), {
      asset: 'USD',
      rows: [{ recipient: '@theirs', amount: '1.00' }],
    });
    const stranger = newUserId();
    await expect(svc.get(stranger, batch.id)).rejects.toThrow(/not found/i);
    await expect(svc.cancel(stranger, batch.id)).rejects.toThrow(/not found/i);
    await expect(svc.reconciliation(stranger, batch.id)).rejects.toThrow(/not found/i);
  });
});

describe('at scale — the 1,000-row batch P04 asks for', () => {
  /**
   * M04 §Testing names this: "E2E: upload 1k payout CSV".
   *
   * Everything else in this file uses one to three rows, which exercises the
   * logic and says nothing about the parts that only exist because of scale:
   * the 500-row insert chunks, the 50-item execution chunks, the counters
   * incremented once per item, and the claim in P04 §Performance that a 10,000
   * row batch processes "within SLA w/ progress".
   *
   * A thousand rows is a tenth of the cap and runs in a few seconds, which is
   * the right trade for a suite that has to stay fast. The properties it checks
   * do not get easier at ten thousand.
   */
  const SIZE = 1_000;

  /**
   * Parks the outbox rows a thousand-row batch leaves behind.
   *
   * These tests pay a thousand people, so they write a thousand `pay.p2p.sent`
   * rows plus a thousand `payout.item.completed` rows. This suite shares a
   * database with the running stack, so the next time services come up the
   * relay drains all of them and asks for a receipt per party — two thousand
   * receipt requests pointing at test data that no activity query resolves.
   *
   * `generateDue()` claims twenty-five at a time, so those sit `pending`
   * forever and starve the receipts suite, which then fails with "expected
   * 'pending' to be 'ready'" for reasons that have nothing to do with receipts.
   * It happened: 651 pending rows, and three red tests in a file this chunk
   * never touched.
   *
   * Parked rather than deleted, and scoped to this batch's own payments, so
   * nothing another suite is asserting on is disturbed.
   */
  async function parkOutbox(batchId: string): Promise<void> {
    await db.db.execute(sql`
      UPDATE payments.outbox
         SET published_at = now(), last_error = 'parked by the payout scale test'
       WHERE published_at IS NULL
         AND (
           payload->'payload'->>'batchId' = ${batchId}
           OR payload->'payload'->>'paymentId' IN (
             SELECT payment_id::text FROM payments.payout_items
              WHERE batch_id = ${batchId}::uuid AND payment_id IS NOT NULL
           )
         )
    `);
  }

  it('accepts, pays and reconciles a thousand rows', async () => {
    const user = payer(10_000_000_00n);
    kyc.tiers.set(user, 'business');

    // Distinct recipients, because duplicates are refused by design.
    const rows = Array.from({ length: SIZE }, (_, i) => {
      const handle = `@bulk-${Date.now().toString(36)}-${i}`;
      recipient(handle);
      return { recipient: handle, amount: '1.00' };
    });

    const started = Date.now();
    const batch = await svc.createFromRows(ctx(user), { asset: 'USD', rows });
    const validated = Date.now() - started;

    expect(batch.itemCount).toBe(SIZE);
    expect(batch.rejected).toHaveLength(0);
    expect(batch.total).toBe('1000.00');

    // Every row became exactly one item, with a distinct row number. A 500-row
    // insert chunk that dropped or duplicated a slice would show up here and
    // nowhere else.
    const stored = await db.db.select().from(payoutItems).where(eq(payoutItems.batchId, batch.id));
    expect(stored).toHaveLength(SIZE);
    expect(new Set(stored.map((i) => i.rowNumber)).size).toBe(SIZE);
    expect(new Set(stored.map((i) => i.idempotencyKey)).size).toBe(SIZE);

    // Progress is visible while it runs, which is the point of chunking. One
    // pass must move some but not all of a thousand items.
    await svc.runDue();
    const midway = await svc.get(user, batch.id);
    expect(midway.status).toBe('processing');
    expect(midway.paidCount).toBeGreaterThan(0);
    expect(midway.paidCount).toBeLessThan(SIZE);

    // 1000 items at 50 a chunk is 20 passes; the budget is generous so a slow
    // machine does not fail the assertion that matters.
    for (let i = 0; i < 40; i++) {
      const { paid, failed } = await svc.runDue();
      if (!paid && !failed) break;
    }

    const done = await svc.get(user, batch.id);
    expect(done.status, done.failureReason ?? '').toBe('completed');
    expect(done.paidCount).toBe(SIZE);
    expect(done.paid).toBe('1000.00');

    // The counters agree with the rows. They are denormalised for screen 47's
    // progress bar, so a drift between them would be invisible until somebody
    // quoted the wrong number at a finance team.
    const paidRows = await db.db
      .select()
      .from(payoutItems)
      .where(and(eq(payoutItems.batchId, batch.id), eq(payoutItems.status, 'paid')));
    expect(paidRows).toHaveLength(done.paidCount);

    // And the report covers every row, with an entry id on each.
    const report = await svc.reconciliation(user, batch.id);
    expect(report.summary.paid).toBe(String(SIZE));
    expect(report.summary.paidTotal).toBe('1000.00');
    const lines = report.csv.trim().split('\r\n');
    expect(lines).toHaveLength(SIZE + 1); // + header
    expect(lines.slice(1).every((l) => /[0-9a-f-]{36}/.test(l))).toBe(true);

    // Not an SLA assertion — a CI machine's timing is not a product guarantee —
    // but a canary: validation resolving a thousand handles through one bulk
    // call should be seconds, and a regression to per-handle lookups would show
    // as minutes.
    expect(validated, `validation took ${validated}ms`).toBeLessThan(30_000);

    await parkOutbox(batch.id);
  }, 180_000);

  it('parses a thousand-row CSV without losing a row', async () => {
    // The parser at size, including a name with a comma every tenth row so the
    // quoting path is exercised in bulk rather than once.
    const user = payer(10_000_000_00n);
    kyc.tiers.set(user, 'business');

    const header = 'recipient,amount,name\r\n';
    const body = Array.from({ length: SIZE }, (_, i) => {
      const handle = `@csv-${Date.now().toString(36)}-${i}`;
      recipient(handle);
      const name = i % 10 === 0 ? '"Khan, Ayesha"' : `Person ${i}`;
      return `${handle},2.00,${name}`;
    }).join('\r\n');

    const batch = await svc.createFromCsv(ctx(user), {
      asset: 'USD',
      csv: `${header}${body}\r\n`,
      filename: 'thousand.csv',
    });

    expect(batch.rejected).toHaveLength(0);
    expect(batch.itemCount).toBe(SIZE);
    expect(batch.total).toBe('2000.00');

    const withComma = await db.db
      .select()
      .from(payoutItems)
      .where(and(eq(payoutItems.batchId, batch.id), eq(payoutItems.recipientName, 'Khan, Ayesha')));
    expect(withComma).toHaveLength(SIZE / 10);

    // Never run, so only the batch-created event exists — parked anyway, since
    // "this test happens not to pay anybody today" is not a property to rely on.
    await parkOutbox(batch.id);
  }, 180_000);
});

describe('limits', () => {
  it('judges items against the payer’s real tier, not tier0', async () => {
    /*
     * The defect the live walk found, as a test.
     *
     * The worker has no JWT, so the first version passed `tier: undefined` into
     * the send path — and `RiskService` reads an absent tier as `tier0`. Every
     * payout item was therefore judged against a $500 daily and $2,000 monthly
     * cap regardless of who sent it, so a verified business running payroll
     * would have had it refused after a few rows, with the reconciliation
     * report blaming the recipients.
     *
     * Nothing in this suite caught it, because every other test builds a tier-2
     * context by hand. This one asserts the *lookup*: a payer the KYC service
     * calls tier2 must be able to send more than a tier0 allowance in one batch.
     */
    const user = payer(100_000_00n);
    kyc.tiers.set(user, 'tier2');
    recipient('@tier-check');

    // $900 in one item — over tier0's $500 daily cap, inside tier2's $100,000.
    const batch = await svc.createFromRows(ctx(user), {
      asset: 'USD',
      rows: [{ recipient: '@tier-check', amount: '900.00' }],
    });
    await drain(batch.id);

    const done = await svc.get(user, batch.id);
    const items = (await svc.items(user, batch.id)).data;
    expect(done.paidCount, items[0]?.error ?? 'no error recorded').toBe(1);
  }, 60_000);

  it('falls back to tier0 when KYC cannot be reached, rather than guessing high', async () => {
    // `tierOf` fails closed. That is the right direction: an unreachable KYC
    // service should make a batch stall on limits, not pay out at a tier
    // nobody confirmed.
    const user = payer(100_000_00n);
    kyc.tiers.set(user, 'tier2');
    recipient('@kyc-down');

    const batch = await svc.createFromRows(ctx(user), {
      asset: 'USD',
      rows: [{ recipient: '@kyc-down', amount: '900.00' }],
    });

    kyc.down.value = true;
    try {
      await drain(batch.id);
    } finally {
      kyc.down.value = false;
    }

    const items = (await svc.items(user, batch.id)).data;
    expect(items[0].status).toBe('failed');
    expect(items[0].error).toMatch(/limit/i);
  }, 60_000);

  it('counts each item once, not the batch as well', async () => {
    /*
     * ADR-010 and ADR-011 together. An item becomes a `payments` row, which the
     * outbound view already counts; counting the batch or the items too would
     * double every payout.
     */
    const user = payer();
    recipient('@limit-1');
    recipient('@limit-2');
    const batch = await svc.createFromRows(ctx(user), {
      asset: 'USD',
      rows: [
        { recipient: '@limit-1', amount: '10.00' },
        { recipient: '@limit-2', amount: '15.00' },
      ],
    });
    await drain(batch.id);

    const rows = await db.db.execute<{ total: string }>(sql`
      SELECT COALESCE(SUM(usd_minor), 0)::text AS total
        FROM payments.outbound_usd WHERE user_id = ${user}
    `);
    // Exactly the 25.00 that moved — not 50.00.
    expect(rows[0].total).toBe('2500');
    void batch;
  });
});
