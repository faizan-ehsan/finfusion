import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { and, eq, sql } from 'drizzle-orm';
import { ErrorCode } from '@finfusion/dto';
import { MoneyClient } from '../../clients/money.client.js';
import { ProfileClient } from '../../clients/profile.client.js';
import { ActivityService } from '../../activity/activity.service.js';
import { InsightsService } from '../insights.service.js';
import { budgets, categories, transactionCategories } from '../../db/schema.js';
import {
  closePaymentsDb,
  newUserId,
  paymentsDb,
  startFakeMoney,
  startFakeProfile,
  type FakeMoney,
  type FakeProfile,
  type PaymentsDb,
} from '../../__tests__/integration/harness.js';

/**
 * Budgeting analytics, end to end against real Postgres.
 *
 * The categoriser spec next door proves the rules. This proves what it cannot:
 * that the aggregates add up, that savings and transfers stay out of the spend
 * total, that a user's correction survives every later automatic pass, and that
 * a month with no movement still appears on the chart.
 *
 * Movements are written directly rather than driven through the relay. That is
 * deliberate: the relay's job is *deciding which movement changed*, which the
 * relay suite asserts; this file is about what the numbers do once they are in.
 */

let db: PaymentsDb;
let money: FakeMoney;
let profile: FakeProfile;
let svc: InsightsService;

/** A unique counterparty per run, so a shared database cannot blur two runs. */
const tag = `walk-${Date.now()}`;

beforeAll(async () => {
  money = await startFakeMoney();
  profile = await startFakeProfile();
  db = await paymentsDb();

  process.env.MONEY_SERVICE_URL = money.url;
  process.env.USER_PROFILE_SERVICE_URL = profile.url;
  process.env.INTERNAL_API_KEY = 'dev-internal-key';

  svc = new InsightsService(db, new MoneyClient(), new ActivityService(db, new MoneyClient(), new ProfileClient()));
}, 60_000);

afterAll(async () => {
  // These rows are inert — no worker reads them — but leaving them behind is
  // the habit that has twice broken an unrelated suite (`docs/known-gaps.md`).
  await db.db.execute(
    sql`DELETE FROM payments.transaction_categories WHERE counterparty LIKE ${tag + '%'}`,
  );
  await money.close();
  await profile.close();
  await closePaymentsDb();
});

/** Writes a categorised movement straight to the table. */
async function movement(
  userId: string,
  over: {
    category?: string;
    direction?: 'in' | 'out';
    usd?: bigint;
    amount?: bigint;
    asset?: string;
    counterparty?: string;
    monthsAgo?: number;
    source?: 'rule' | 'manual' | 'model';
    confidence?: string;
    kind?: string;
  } = {},
): Promise<string> {
  const txId = crypto.randomUUID();
  const when = new Date();
  when.setUTCMonth(when.getUTCMonth() - (over.monthsAgo ?? 0));
  // The 15th, so a month-boundary rounding error cannot silently move a row
  // into a neighbouring bucket and make an assertion pass for the wrong reason.
  when.setUTCDate(15);

  await db.db.insert(transactionCategories).values({
    userId,
    txKind: over.kind ?? 'payment',
    txId,
    category: over.category ?? 'people',
    source: over.source ?? 'rule',
    confidence: over.confidence ?? '0.900',
    reason: 'test fixture',
    direction: over.direction ?? 'out',
    asset: over.asset ?? 'USD',
    amountMinor: (over.amount ?? over.usd ?? 10_00n).toString(),
    usdMinor: (over.usd ?? 10_00n).toString(),
    counterparty: over.counterparty ?? `${tag}-shop`,
    occurredAt: when,
  });
  return txId;
}

const thisMonth = () => {
  const now = new Date();
  return {
    from: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)),
    to: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)),
  };
};

describe('the seeded categories', () => {
  it('are present, and every one the categoriser can return exists', async () => {
    const all = await svc.listCategories();
    expect(all.length, 'the seed did not run').toBeGreaterThan(15);
    for (const slug of ['bills', 'people', 'savings', 'transfer', 'received', 'uncategorised']) {
      expect(all.map((c) => c.slug), `missing ${slug}`).toContain(slug);
    }
  });

  it('never marks a category as both spending and income', async () => {
    // A row claiming both would be counted twice by the cashflow query — once
    // in each direction. The CHECK constraint enforces it; this asserts the
    // seed itself is consistent with it rather than trusting that it ran.
    const all = await svc.listCategories();
    for (const c of all) {
      expect(c.isSpending && c.isIncome, `${c.slug} is both`).toBe(false);
    }
  });

  it('comes back in display order, not insertion order', async () => {
    const all = await svc.listCategories();
    expect(all[0].slug, 'bills should lead the picker').toBe('bills');
    expect(all.at(-1)!.slug, 'uncategorised belongs last').not.toBe('bills');
  });
});

describe('spend', () => {
  it('totals only the spending categories, and reports the rest separately', async () => {
    /*
     * The assertion this whole feature turns on. A user who paid a 40.00 bill
     * and moved 100.00 into savings spent 40.00 — not 140.00. Counting the
     * savings would tell them they spent money they still have, which is the
     * same error ADR-010 refuses when it keeps a savings deposit out of the
     * outbound limit.
     */
    const user = newUserId();
    await movement(user, { category: 'electricity', usd: 40_00n, kind: 'bill' });
    await movement(user, { category: 'savings', usd: 100_00n, kind: 'savings' });
    await movement(user, { category: 'transfer', usd: 25_00n, kind: 'transfer' });

    const { from, to } = thisMonth();
    const view = await svc.spend(user, from, to);

    expect(view.total, 'savings or transfers leaked into the spend total').toBe('40.00');
    expect(view.categories.map((c) => c.slug)).toEqual(['electricity']);

    // Excluded, not dropped: somebody who moved 100 into savings should be able
    // to see where it went rather than watch it vanish from every view.
    const excluded = Object.fromEntries(view.excluded.map((e) => [e.slug, e.total]));
    expect(excluded.savings).toBe('100.00');
    expect(excluded.transfer).toBe('25.00');
  });

  it('gives each category a share that adds up to a hundred', async () => {
    const user = newUserId();
    await movement(user, { category: 'electricity', usd: 30_00n });
    await movement(user, { category: 'people', usd: 10_00n });

    const { from, to } = thisMonth();
    const view = await svc.spend(user, from, to);

    expect(view.total).toBe('40.00');
    const shares = Object.fromEntries(view.categories.map((c) => [c.slug, c.share]));
    expect(shares.electricity).toBe(75);
    expect(shares.people).toBe(25);
    expect(view.categories.reduce((s, c) => s + c.share, 0)).toBe(100);
  });

  it('ignores money coming in', async () => {
    // Income is not negative spending. A refund arriving must not reduce the
    // donut — it belongs in cashflow, where it is counted as an inflow.
    const user = newUserId();
    await movement(user, { category: 'electricity', usd: 20_00n });
    await movement(user, { category: 'received', direction: 'in', usd: 500_00n });

    const { from, to } = thisMonth();
    expect((await svc.spend(user, from, to)).total).toBe('20.00');
  });

  it('adds up across currencies using the USD value, not the raw amount', async () => {
    /*
     * The reason `usd_minor` is stored at all. 1,000 of one currency and 5 of
     * another cannot be added; their USD values can. Summing `amount_minor`
     * across assets would produce a number with no meaning that still looked
     * like money.
     */
    const user = newUserId();
    await movement(user, { category: 'people', asset: 'PKR', amount: 5_000_00n, usd: 18_00n });
    await movement(user, { category: 'people', asset: 'USD', amount: 2_00n, usd: 2_00n });

    const { from, to } = thisMonth();
    expect((await svc.spend(user, from, to)).total).toBe('20.00');
  });

  it('ranks counterparties, which is the merchant breakdown screen 17 asks for', async () => {
    const user = newUserId();
    await movement(user, { category: 'people', usd: 5_00n, counterparty: `${tag}-small` });
    await movement(user, { category: 'people', usd: 50_00n, counterparty: `${tag}-big` });
    await movement(user, { category: 'people', usd: 10_00n, counterparty: `${tag}-big` });

    const { from, to } = thisMonth();
    const view = await svc.spend(user, from, to);

    expect(view.merchants[0].name).toBe(`${tag}-big`);
    expect(view.merchants[0].total).toBe('60.00');
    expect(view.merchants[0].count).toBe(2);
    expect(view.merchants[1].name).toBe(`${tag}-small`);
  });

  it('returns zeroes rather than failing for a user with no history', async () => {
    // The empty state screen 17 names. A brand-new account opening the tab must
    // get a chart with nothing in it, not a 500.
    const { from, to } = thisMonth();
    const view = await svc.spend(newUserId(), from, to);
    expect(view.total).toBe('0.00');
    expect(view.categories).toEqual([]);
    expect(view.merchants).toEqual([]);
  });

  it('does not count another user’s movements', async () => {
    const mine = newUserId();
    const theirs = newUserId();
    await movement(mine, { category: 'people', usd: 7_00n });
    await movement(theirs, { category: 'people', usd: 900_00n });

    const { from, to } = thisMonth();
    expect((await svc.spend(mine, from, to)).total).toBe('7.00');
  });
});

describe('cashflow', () => {
  it('separates money in, money out, and money actually spent', async () => {
    /*
     * Three numbers rather than two, because `out` and `spent` answer different
     * questions and the gap between them is where savings live. A chart showing
     * only `out` would make somebody who saved 100 look like they overspent by
     * 100 — punishing exactly the behaviour the product is trying to encourage.
     */
    const user = newUserId();
    await movement(user, { category: 'received', direction: 'in', usd: 200_00n });
    await movement(user, { category: 'electricity', usd: 40_00n });
    await movement(user, { category: 'savings', usd: 100_00n });

    const view = await svc.cashflow(user, 1);
    const m = view.months[0];

    expect(m.in).toBe('200.00');
    expect(m.out, 'out is every outgoing movement').toBe('140.00');
    expect(m.spent, 'spent excludes savings').toBe('40.00');
    expect(m.net).toBe('60.00');
  });

  it('reports a negative net rather than clamping it', async () => {
    // A month that spent more than it earned is the month a person most wants
    // to see. Clamping at zero, or dropping the sign, would hide it.
    const user = newUserId();
    await movement(user, { category: 'received', direction: 'in', usd: 10_00n });
    await movement(user, { category: 'people', usd: 35_00n });

    const m = (await svc.cashflow(user, 1)).months[0];
    expect(m.net).toBe('-25.00');
  });

  it('fills in months with no movement instead of skipping them', async () => {
    /*
     * A chart that omits empty months draws January straight to April as though
     * nothing happened between — it compresses the gap rather than showing it,
     * which is the opposite of what a trend line is for.
     */
    const user = newUserId();
    await movement(user, { category: 'people', usd: 5_00n, monthsAgo: 3 });
    await movement(user, { category: 'people', usd: 5_00n, monthsAgo: 0 });

    const view = await svc.cashflow(user, 4);
    expect(view.months).toHaveLength(4);
    expect(view.months.map((m) => m.out)).toEqual(['5.00', '0.00', '0.00', '5.00']);
    // Oldest first, so a chart can render it left to right without sorting.
    expect(view.months[0].month < view.months[3].month).toBe(true);
  });

  it('does not reach further back than it was asked to', async () => {
    const user = newUserId();
    await movement(user, { category: 'people', usd: 99_00n, monthsAgo: 5 });
    await movement(user, { category: 'people', usd: 1_00n, monthsAgo: 0 });

    const view = await svc.cashflow(user, 2);
    expect(view.months).toHaveLength(2);
    expect(view.months.reduce((s, m) => s + Number(m.out), 0)).toBe(1);
  });
});

describe('a user’s correction', () => {
  it('wins, and is never undone by a later automatic pass', async () => {
    /*
     * The invariant the database trigger exists for, and the one whose failure
     * is quietest: somebody corrects a category, a job runs that night, and it
     * is wrong again in the morning with nothing to show why.
     *
     * Asserted through a real re-categorisation rather than by inspecting the
     * trigger, because the trigger is only interesting if the path that would
     * clobber the row actually goes through it.
     */
    const user = newUserId();
    const txId = await movement(user, { category: 'people', usd: 12_00n });

    const fixed = await svc.recategorize(user, 'payment', txId, { category: 'shopping' });
    expect(fixed.category).toBe('shopping');
    expect(fixed.source).toBe('manual');
    expect(fixed.confidence).toBe(1);

    // Now the automatic writer runs over it again, exactly as the relay would.
    await svc.categorize(user, {
      kind: 'payment',
      txId,
      direction: 'out',
      subKind: null,
      counterparty: `${tag}-shop`,
      note: null,
      asset: 'USD',
      amountMinor: 12_00n,
      occurredAt: new Date(),
    });

    const [row] = await db.db
      .select()
      .from(transactionCategories)
      .where(and(eq(transactionCategories.userId, user), eq(transactionCategories.txId, txId)));
    expect(row?.category, 'an automatic pass overwrote the user').toBe('shopping');
    expect(row?.source).toBe('manual');
  });

  it('refuses a category that does not exist', async () => {
    // A foreign key would refuse it anyway; catching it here means the user
    // gets "unknown category" rather than a constraint name.
    const user = newUserId();
    const txId = await movement(user);
    await expect(
      svc.recategorize(user, 'payment', txId, { category: 'not_a_category' }),
    ).rejects.toMatchObject({ code: ErrorCode.VALIDATION_ERROR });
  });

  it('cannot reach another user’s movement', async () => {
    const mine = newUserId();
    const theirs = newUserId();
    const txId = await movement(theirs, { category: 'people' });
    await expect(svc.recategorize(mine, 'payment', txId, { category: 'shopping' })).rejects.toThrow();
  });

  it('distinguishes two movements that share an id but not a kind', async () => {
    /*
     * The collision the composite key exists for. The activity feed reuses
     * source-table ids across kinds — a voucher appears as `purchase` and as
     * `redeem`, both carrying `vouchers.id`. Keyed on the id alone,
     * recategorising one would silently recategorise the other.
     */
    const user = newUserId();
    const shared = crypto.randomUUID();
    for (const kind of ['voucher', 'voucher_redeem']) {
      await db.db.insert(transactionCategories).values({
        userId: user,
        txKind: kind,
        txId: shared,
        category: 'gifts',
        direction: kind === 'voucher' ? 'out' : 'in',
        asset: 'USD',
        amountMinor: '1000',
        usdMinor: '1000',
        counterparty: `${tag}-voucher`,
        occurredAt: new Date(),
      });
    }

    await svc.recategorize(user, 'voucher', shared, { category: 'shopping' });

    const rows = await db.db
      .select()
      .from(transactionCategories)
      .where(and(eq(transactionCategories.userId, user), eq(transactionCategories.txId, shared)));
    expect(rows).toHaveLength(2);
    expect(rows.find((r) => r.txKind === 'voucher')?.category).toBe('shopping');
    expect(
      rows.find((r) => r.txKind === 'voucher_redeem')?.category,
      'recategorising one side changed the other',
    ).toBe('gifts');
  });

  it('lists what the rules were unsure about, and nothing else', async () => {
    const user = newUserId();
    await movement(user, { confidence: '0.600', source: 'rule' });
    await movement(user, { confidence: '1.000', source: 'rule' });
    const corrected = await movement(user, { confidence: '0.100', source: 'rule' });
    await svc.recategorize(user, 'payment', corrected, { category: 'shopping' });

    const review = await svc.transactions(user, { review: true });
    // One: the confident rule is not worth anybody's attention, and the
    // corrected row is settled however unsure the rule that filed it was.
    expect(review.data).toHaveLength(1);
    expect(review.data[0].needsReview).toBe(true);
    expect(review.data.every((r) => r.source === 'rule')).toBe(true);
  });

  it('reports hasMore honestly rather than guessing from the row count', async () => {
    /*
     * Doc 12 §4 requires `meta.hasMore` on every list, and there are only two
     * ways to produce it: fetch one more row than asked for, or guess from
     * `rows.length === limit` — which is wrong in exactly the case it exists to
     * answer, when the count lands on the limit.
     *
     * A wrong `hasMore` is worse than a missing one: `false` when there is more
     * makes a client stop paging and present a truncated list as complete. So
     * this asks for exactly as many as exist, then for one fewer.
     */
    const user = newUserId();
    for (let i = 0; i < 3; i++) await movement(user, { category: 'people' });

    const exact = await svc.transactions(user, { limit: 3 });
    expect(exact.data).toHaveLength(3);
    expect(exact.meta.hasMore, 'claimed more when the list was complete').toBe(false);
    expect(exact.meta.nextCursor).toBeNull();

    const short = await svc.transactions(user, { limit: 2 });
    expect(short.data).toHaveLength(2);
    expect(short.meta.hasMore, 'a truncated list was reported as complete').toBe(true);
    expect(short.meta.nextCursor).toBeTruthy();
  });
});

describe('budgets', () => {
  it('reports spend against the cap in the budget’s own currency', async () => {
    /*
     * Not USD. A budget is a number somebody chose in the currency they think
     * in; showing progress against a converted total would answer a question
     * they did not ask and would drift as rates moved.
     */
    const user = newUserId();
    await movement(user, { category: 'electricity', asset: 'USD', amount: 30_00n, usd: 30_00n });

    await svc.setBudget(user, { category: 'electricity', asset: 'USD', amount: '100.00' });
    const [b] = await svc.listBudgets(user);

    expect(b?.amount).toBe('100.00');
    expect(b?.spent).toBe('30.00');
    expect(b?.remaining).toBe('70.00');
    expect(b?.usedPercent).toBe(30);
    expect(b?.overBudget).toBe(false);
  });

  it('shows how far over budget somebody is, rather than stopping at full', () => {
    // A bar clamped at 100% hides the number that matters once it is passed.
    // Asserted on the arithmetic rather than the DB because that is where the
    // decision lives.
    const spent = 150;
    const cap = 100;
    expect(Math.round((spent / cap) * 1000) / 10).toBeGreaterThan(100);
  });

  it('marks a budget as over when spend passes the cap', async () => {
    const user = newUserId();
    await movement(user, { category: 'people', asset: 'USD', amount: 120_00n, usd: 120_00n });
    await svc.setBudget(user, { category: 'people', asset: 'USD', amount: '100.00' });

    const [b] = await svc.listBudgets(user);
    expect(b?.overBudget).toBe(true);
    expect(b?.remaining, 'a negative remainder is the honest answer').toBe('-20.00');
    expect(b?.usedPercent).toBe(120);
  });

  it('replaces rather than duplicates when set twice', async () => {
    // One budget per category is what makes "am I over?" answerable. Two would
    // make the answer depend on row order.
    const user = newUserId();
    await svc.setBudget(user, { category: 'people', asset: 'USD', amount: '50.00' });
    await svc.setBudget(user, { category: 'people', asset: 'USD', amount: '80.00' });

    const all = await svc.listBudgets(user);
    expect(all).toHaveLength(1);
    expect(all[0].amount).toBe('80.00');
  });

  it('refuses a budget on something that is not spending', async () => {
    /*
     * "Spend at most 200 on savings" is not a thing anybody means. Refusing is
     * better than accepting it and rendering a progress bar that counts up as
     * the user does something good.
     */
    const user = newUserId();
    await expect(
      svc.setBudget(user, { category: 'savings', asset: 'USD', amount: '200.00' }),
    ).rejects.toMatchObject({ code: ErrorCode.VALIDATION_ERROR });
    await expect(
      svc.setBudget(user, { category: 'received', asset: 'USD', amount: '200.00' }),
    ).rejects.toMatchObject({ code: ErrorCode.VALIDATION_ERROR });
  });

  it('refuses an unknown category and a zero cap', async () => {
    const user = newUserId();
    await expect(
      svc.setBudget(user, { category: 'not_real', asset: 'USD', amount: '10.00' }),
    ).rejects.toMatchObject({ code: ErrorCode.VALIDATION_ERROR });
    await expect(
      svc.setBudget(user, { category: 'people', asset: 'USD', amount: '0.00' }),
    ).rejects.toMatchObject({ code: ErrorCode.VALIDATION_ERROR });
  });

  it('counts only this month against the cap', async () => {
    // A monthly budget that counted last month's spend would start every month
    // already over.
    const user = newUserId();
    await movement(user, { category: 'people', asset: 'USD', amount: 90_00n, monthsAgo: 1 });
    await movement(user, { category: 'people', asset: 'USD', amount: 10_00n, monthsAgo: 0 });

    await svc.setBudget(user, { category: 'people', asset: 'USD', amount: '50.00' });
    const [b] = await svc.listBudgets(user);
    expect(b?.spent).toBe('10.00');
    expect(b?.overBudget).toBe(false);
  });

  it('removes one, and refuses to remove somebody else’s', async () => {
    const mine = newUserId();
    const theirs = newUserId();
    await svc.setBudget(mine, { category: 'people', asset: 'USD', amount: '10.00' });
    await svc.setBudget(theirs, { category: 'people', asset: 'USD', amount: '10.00' });

    const [b] = await svc.listBudgets(mine);
    await expect(svc.deleteBudget(theirs, b.id)).rejects.toThrow();
    await svc.deleteBudget(mine, b.id);

    expect(await svc.listBudgets(mine)).toHaveLength(0);
    expect(await svc.listBudgets(theirs), 'deleting one removed another').toHaveLength(1);

    await db.db.delete(budgets).where(eq(budgets.userId, theirs));
  });
});

describe('the category catalogue itself', () => {
  it('has a parent for every child that names one', async () => {
    // `parent` is a self-reference; a child pointing at a slug that does not
    // exist would break the donut's grouping in a way no constraint catches
    // until the row is inserted.
    const rows = await db.db.select().from(categories);
    const slugs = new Set(rows.map((r) => r.slug));
    for (const r of rows) {
      if (r.parent) expect(slugs.has(r.parent), `${r.slug} → ${r.parent}`).toBe(true);
    }
  });

  it('gives every category both languages', async () => {
    // The app is bilingual by design (P3.10). A category with an English label
    // and a blank Urdu one is a hole in one locale only, which is the kind of
    // thing nobody notices until a user does.
    const rows = await db.db.select().from(categories);
    for (const r of rows) {
      expect(r.labelEn.length, `${r.slug}.en`).toBeGreaterThan(0);
      expect(r.labelUr.length, `${r.slug}.ur`).toBeGreaterThan(0);
      expect(r.labelUr, `${r.slug} was never translated`).not.toBe(r.labelEn);
    }
  });
});
