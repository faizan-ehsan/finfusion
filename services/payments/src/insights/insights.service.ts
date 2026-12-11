import { Inject, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { and, asc, desc, eq, gte, lt, sql } from 'drizzle-orm';
import { DomainError, ErrorCode } from '@finfusion/dto';
import { toMajor, toMinor } from '@finfusion/ledger-kit';
import { parseLimit, toPage, type Page } from '../common/pagination.js';
import { DB, type PaymentsDb } from '../db/db.module.js';
import { budgets, categories, transactionCategories } from '../db/schema.js';
import { MoneyClient } from '../clients/money.client.js';
import { ActivityService, type ActivityItem } from '../activity/activity.service.js';
import {
  RuleCategorizer,
  REVIEW_THRESHOLD,
  type Categorizer,
  type CategorizableKind,
  type CategorySignal,
} from './categorizer.js';
import type { BudgetDto, RecategorizeDto } from './insights.dto.js';

/**
 * Budgeting analytics (M04 §4, screen 17 and mobile screen 15).
 *
 * ## Everything here reads one table
 *
 * `transaction_categories` carries the movement's amount, direction, asset, USD
 * value, counterparty and date alongside its category. Every query below is a
 * single indexed aggregate over it.
 *
 * The alternative — join the activity feed — was rejected because the feed is a
 * view: a `UNION ALL` over eight tables computed per user, per request. "Spend
 * by category over six months" against that is eight scans and a sort on every
 * render of a donut. `0021_analytics.sql` records why denormalising is safe
 * here and would not be safe for a balance.
 *
 * ## Money is normalised to USD for totals, and shown in its own asset per row
 *
 * A user holds several currencies. "You spent 240 this month" has to be one
 * number, and adding PKR to GBP is meaningless — so totals are `usd_minor`, the
 * same device `payments.outbound_usd` uses for limits. Individual movements keep
 * their own asset, because a row that said "1.40" when the user paid 400 PKR
 * would be a different kind of lie.
 *
 * ## Savings and transfers are not spending
 *
 * `categories.is_spending` is false for both, and the donut sums only spending
 * categories. Money moved into a pocket is still the user's; counting it would
 * report somebody as having spent their savings. The same reasoning ADR-010
 * uses when it refuses to count a savings deposit against an outbound limit.
 */
@Injectable()
export class InsightsService {
  private readonly logger = new Logger(InsightsService.name);

  /**
   * The categoriser, held behind its interface.
   *
   * Typed as `Categorizer` rather than `RuleCategorizer` so M12's swap is one
   * line here and nothing anywhere else — which is what M04 §6's "interface
   * stable" is asking for.
   */
  private readonly categorizer: Categorizer = new RuleCategorizer();

  constructor(
    @Inject(DB) private readonly handle: PaymentsDb,
    private readonly money: MoneyClient,
    private readonly activity: ActivityService,
  ) {}

  private get db() {
    return this.handle.db;
  }

  // --- Categories ------------------------------------------------------------

  /**
   * The seeded list, for a category picker. Ordered as the UI should show it.
   *
   * Returned bare and wrapped by the controller with `wholeList`, like every
   * other complete collection here: the service's job is the rows, and the
   * envelope is an API-standards concern that belongs at the edge.
   */
  async listCategories(): Promise<CategoryView[]> {
    const rows = await this.db.select().from(categories).orderBy(asc(categories.sortOrder));
    return rows.map((r) => ({
      slug: r.slug,
      label: r.labelEn,
      labelUr: r.labelUr,
      parent: r.parent,
      isSpending: r.isSpending,
      isIncome: r.isIncome,
    }));
  }

  // --- Writing a category ----------------------------------------------------

  /**
   * Categorises one movement, unless the user has already said otherwise.
   *
   * The upsert is `ON CONFLICT DO UPDATE`, and the manual-override protection
   * lives in a database trigger rather than here — see `0021_analytics.sql`.
   * There will be three writers before this feature is done (this, a backfill,
   * and M12's model) and "remember not to clobber the user" is not something
   * three code paths reliably remember.
   *
   * Returns the verdict for logging and tests; callers do not need it.
   */
  async categorize(userId: string, movement: Movement): Promise<{ category: string }> {
    const signal: CategorySignal = {
      kind: movement.kind,
      direction: movement.direction,
      subKind: movement.subKind ?? null,
      counterparty: movement.counterparty ?? null,
      note: movement.note ?? null,
      asset: movement.asset,
      amountMinor: movement.amountMinor,
      occurredAt: movement.occurredAt,
    };

    const verdict = await this.categorizer.categorize(signal);

    // USD value for cross-currency totals. Best effort: a categorised movement
    // with a zero USD value is still correct in its own asset and still counted
    // in the per-asset views, whereas failing the whole categorisation because
    // a rate lookup timed out would lose the row entirely.
    const usdMinor = await this.money
      .usdValueMinor(movement.asset, movement.amountMinor)
      .catch(() => 0n);

    await this.db
      .insert(transactionCategories)
      .values({
        userId,
        txKind: movement.kind,
        txId: movement.txId,
        category: verdict.category,
        source: 'rule',
        confidence: verdict.confidence.toFixed(3),
        reason: verdict.reason,
        direction: movement.direction,
        asset: movement.asset,
        amountMinor: movement.amountMinor.toString(),
        usdMinor: usdMinor.toString(),
        counterparty: movement.counterparty ?? null,
        occurredAt: movement.occurredAt,
      })
      .onConflictDoUpdate({
        target: [
          transactionCategories.userId,
          transactionCategories.txKind,
          transactionCategories.txId,
        ],
        set: {
          category: verdict.category,
          source: 'rule',
          confidence: verdict.confidence.toFixed(3),
          reason: verdict.reason,
          usdMinor: usdMinor.toString(),
        },
      });

    return { category: verdict.category };
  }

  /**
   * Categorises one movement, named only by whose it is and what its id is.
   *
   * This is the seam the outbox relay calls, and the shape is deliberate: the
   * relay says "this user's movement changed" and nothing else. Everything about
   * what a movement *is* — its kind, direction, counterparty, amount — comes
   * from the activity feed, which is already the single definition of that.
   *
   * The alternative was to map each event topic to a movement inside the relay.
   * That would have duplicated the feed's understanding of eight movement types
   * in a second place, and the two would have drifted the first time a payload
   * changed. One query per settled movement is a cheap price for having one
   * definition.
   *
   * Never throws. A movement that cannot be categorised is a missing row in a
   * chart; a movement whose *categorisation* failed the outbox row would retry
   * forever and starve every event behind it, which is the failure P4.8's audit
   * traced through the notification throttle.
   */
  async categorizeById(userId: string, txId: string): Promise<void> {
    try {
      const item = await this.activity.one(userId, txId);
      await this.categorizeActivity(userId, item);
    } catch (e) {
      this.logger.warn(`could not categorise ${txId} for ${userId}: ${(e as Error).message}`);
    }
  }

  /** Turns a feed row into a movement and files it. Shared by the relay and the backfill. */
  async categorizeActivity(userId: string, item: ActivityItem): Promise<{ category: string }> {
    const scale = await this.money.assetScale(item.asset).catch(() => 2);
    return this.categorize(userId, {
      kind: item.kind,
      txId: item.id,
      direction: item.direction,
      /*
       * The feed's `category` field is a **sub-kind** — p2p, wire, electricity,
       * prepaid — not a spend category. Two different things wearing one name
       * on the same object, which is exactly why `CategorySignal` calls its
       * version `subKind`: passing `item.category` into a field also called
       * `category` would have looked correct and been wrong.
       */
      subKind: item.category,
      counterparty: item.counterparty,
      note: item.note,
      asset: item.asset,
      amountMinor: toMinor(item.amount, scale),
      occurredAt: new Date(item.occurredAt),
    });
  }

  /**
   * Files a savings movement, which the activity feed does not carry.
   *
   * The feed unions eight tables and `savings_movements` is not one of them, so
   * this is the one movement type the relay describes itself. Taken from the
   * `savings.accrued` payload rather than by querying, because the payload
   * already carries everything needed and a pocket id is not a feed id.
   */
  async categorizeSavings(
    userId: string,
    p: { entryId: string; asset: string; amountMinor: bigint; source: string; occurredAt: Date },
  ): Promise<void> {
    try {
      await this.categorize(userId, {
        kind: 'savings',
        /*
         * The **ledger entry**, not the pocket.
         *
         * A pocket has many movements — a year of daily accruals is 365 of
         * them. Keyed on the pocket id, every accrual would upsert over the
         * last one and a year of profit would show as a single row worth one
         * day. The entry id is unique per posting, which is exactly the
         * granularity a movement has.
         */
        txId: p.entryId,
        // Profit arriving is income; everything else on a pocket is the user
        // moving their own money in, which is not spending either way.
        direction: p.source === 'profit' ? 'in' : 'out',
        subKind: p.source,
        counterparty: 'Savings',
        note: null,
        asset: p.asset,
        amountMinor: p.amountMinor,
        occurredAt: p.occurredAt,
      });
    } catch (e) {
      this.logger.warn(`could not categorise savings entry ${p.entryId}: ${(e as Error).message}`);
    }
  }

  /**
   * Re-runs categorisation over movements this user has that are not yet filed.
   *
   * Needed because the relay only sees movements from the moment the feature
   * exists, and a user who has been paying bills for months would otherwise
   * open screen 17 to an empty donut. In production this runs once at migration
   * time; here it also gives the verification walk something to look at.
   *
   * Reads the activity feed — the one place in this service that does, and the
   * reason `ActivityService` is a constructor dependency. Bounded by `limit`
   * because the feed is the expensive union this table exists to avoid.
   */
  async backfill(userId: string, limit = 500): Promise<{ scanned: number; categorised: number }> {
    const page = await this.activity.list(userId, Math.min(limit, 1_000));
    let categorised = 0;

    for (const item of page.data) {
      try {
        await this.categorizeActivity(userId, item);
        categorised++;
      } catch (e) {
        // Per movement: one row that cannot be filed must not stop the rest.
        this.logger.warn(`backfill skipped ${item.kind}:${item.id}: ${(e as Error).message}`);
      }
    }

    return { scanned: page.data.length, categorised };
  }

  /**
   * A user's correction. Wins permanently.
   *
   * `source = 'manual'` is what the trigger checks, so every later automatic
   * pass leaves this row alone. The failure that protects against is quiet and
   * infuriating: somebody fixes a category, a job runs overnight, and it is
   * wrong again by morning with nothing to explain why.
   */
  async recategorize(
    userId: string,
    kind: string,
    txId: string,
    dto: RecategorizeDto,
  ): Promise<TransactionView> {
    const [known] = await this.db
      .select({ slug: categories.slug })
      .from(categories)
      .where(eq(categories.slug, dto.category))
      .limit(1);
    if (!known) {
      throw new DomainError(ErrorCode.VALIDATION_ERROR, `Unknown category "${dto.category}"`, [
        { field: 'category', issue: 'unknown_category' },
      ]);
    }

    const [row] = await this.db
      .update(transactionCategories)
      .set({
        category: dto.category,
        source: 'manual',
        confidence: '1.000',
        reason: 'Set by the account holder',
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(transactionCategories.userId, userId),
          eq(transactionCategories.txKind, kind),
          eq(transactionCategories.txId, txId),
        ),
      )
      .returning();

    if (!row) throw new NotFoundException('No such transaction');
    return this.toTransactionView(row);
  }

  // --- Reading ---------------------------------------------------------------

  /**
   * Spend by category and by counterparty over a window (screen 17).
   *
   * Both breakdowns come back from one call because they are one screen
   * section, computed over the same filtered set. Two endpoints would mean the
   * client makes two round trips to draw one card, and the second scan would
   * read exactly the rows the first just read.
   *
   * Only outgoing, only `is_spending` categories. A donut that included
   * `savings` would tell somebody they spent money they still have.
   */
  async spend(userId: string, from: Date, to: Date): Promise<SpendView> {
    const window = and(
      eq(transactionCategories.userId, userId),
      eq(transactionCategories.direction, 'out'),
      gte(transactionCategories.occurredAt, from),
      lt(transactionCategories.occurredAt, to),
    );

    const byCategory = await this.db
      .select({
        slug: categories.slug,
        label: categories.labelEn,
        labelUr: categories.labelUr,
        parent: categories.parent,
        isSpending: categories.isSpending,
        sortOrder: categories.sortOrder,
        usd: sql<string>`COALESCE(SUM(${transactionCategories.usdMinor}), 0)::text`,
        count: sql<number>`COUNT(*)::int`,
      })
      .from(transactionCategories)
      .innerJoin(categories, eq(categories.slug, transactionCategories.category))
      .where(window)
      .groupBy(
        categories.slug,
        categories.labelEn,
        categories.labelUr,
        categories.parent,
        categories.isSpending,
        categories.sortOrder,
      )
      .orderBy(asc(categories.sortOrder));

    const spending = byCategory.filter((r) => r.isSpending);
    const totalMinor = spending.reduce((sum, r) => sum + BigInt(r.usd), 0n);

    const byMerchant = await this.db
      .select({
        counterparty: transactionCategories.counterparty,
        usd: sql<string>`COALESCE(SUM(${transactionCategories.usdMinor}), 0)::text`,
        count: sql<number>`COUNT(*)::int`,
      })
      .from(transactionCategories)
      .innerJoin(categories, eq(categories.slug, transactionCategories.category))
      .where(and(window, eq(categories.isSpending, true)))
      .groupBy(transactionCategories.counterparty)
      .orderBy(desc(sql`SUM(${transactionCategories.usdMinor})`))
      .limit(10);

    return {
      from: from.toISOString(),
      to: to.toISOString(),
      currency: 'USD',
      total: toMajor(totalMinor, 2),
      categories: spending.map((r) => ({
        slug: r.slug,
        label: r.label,
        labelUr: r.labelUr,
        parent: r.parent,
        total: toMajor(BigInt(r.usd), 2),
        // Rounded to a tenth of a percent. A donut needs a proportion, not a
        // long division, and every client would otherwise do this arithmetic
        // itself and get it slightly differently.
        share: totalMinor > 0n ? Math.round((Number(r.usd) / Number(totalMinor)) * 1000) / 10 : 0,
        count: r.count,
      })),
      // The excluded ones, reported rather than silently dropped: a user who
      // moved 500 into savings should be able to see that is where it went.
      excluded: byCategory
        .filter((r) => !r.isSpending)
        .map((r) => ({ slug: r.slug, label: r.label, total: toMajor(BigInt(r.usd), 2) })),
      merchants: byMerchant
        .filter((r) => r.counterparty)
        .map((r) => ({
          name: r.counterparty!,
          total: toMajor(BigInt(r.usd), 2),
          count: r.count,
        })),
    };
  }

  /**
   * Money in and out per month, and the spend trend beside it (screen 17).
   *
   * `in`/`out` are everything, `spent` is only the spending categories — the
   * two answer different questions and the difference is where savings and
   * self-transfers live. A chart showing only `out` would make somebody who
   * saved 500 look like they overspent by 500.
   *
   * Grouped in SQL with `date_trunc` rather than in TypeScript, so a user with
   * three years of history transfers 36 rows rather than thirty thousand.
   */
  async cashflow(userId: string, months: number, now = new Date()): Promise<CashflowView> {
    const start = startOfMonthUtc(now, months - 1);

    const rows = await this.db
      .select({
        month: sql<string>`to_char(date_trunc('month', ${transactionCategories.occurredAt} AT TIME ZONE 'UTC'), 'YYYY-MM')`,
        inflow: sql<string>`COALESCE(SUM(${transactionCategories.usdMinor}) FILTER (WHERE ${transactionCategories.direction} = 'in'), 0)::text`,
        outflow: sql<string>`COALESCE(SUM(${transactionCategories.usdMinor}) FILTER (WHERE ${transactionCategories.direction} = 'out'), 0)::text`,
        spent: sql<string>`COALESCE(SUM(${transactionCategories.usdMinor}) FILTER (WHERE ${transactionCategories.direction} = 'out' AND ${categories.isSpending}), 0)::text`,
      })
      .from(transactionCategories)
      .innerJoin(categories, eq(categories.slug, transactionCategories.category))
      .where(
        and(
          eq(transactionCategories.userId, userId),
          gte(transactionCategories.occurredAt, start),
        ),
      )
      .groupBy(sql`date_trunc('month', ${transactionCategories.occurredAt} AT TIME ZONE 'UTC')`)
      .orderBy(sql`date_trunc('month', ${transactionCategories.occurredAt} AT TIME ZONE 'UTC')`);

    /*
     * Months with no movement are filled in as zeroes.
     *
     * A chart that skips empty months draws a line from January to April as
     * though nothing happened in between — it compresses the gap instead of
     * showing it, which is the opposite of what a trend is for. Filling here
     * rather than in the client means every client gets it right.
     */
    const found = new Map(rows.map((r) => [r.month, r]));
    const series: CashflowMonth[] = [];
    for (let i = months - 1; i >= 0; i--) {
      const key = monthKeyUtc(startOfMonthUtc(now, i));
      const r = found.get(key);
      const inflow = BigInt(r?.inflow ?? '0');
      const outflow = BigInt(r?.outflow ?? '0');
      series.push({
        month: key,
        in: toMajor(inflow, 2),
        out: toMajor(outflow, 2),
        spent: toMajor(BigInt(r?.spent ?? '0'), 2),
        // Signed, as a decimal string like every other amount on this bus.
        // Negative is a real answer here — a month that spent more than it
        // earned is the month a person most wants to see.
        net: signedMajor(inflow - outflow, 2),
      });
    }

    return { currency: 'USD', months: series };
  }

  /**
   * Categorised movements, newest first — the list behind "recategorise".
   *
   * `review: true` narrows to what the rules were unsure about, which is the
   * prompt screen 17 shows. That is `source = 'rule' AND confidence < threshold`
   * — a manual choice is never up for review however unsure the rule was, and a
   * confident rule is not worth anybody's attention.
   */
  async transactions(
    userId: string,
    opts: { from?: Date; to?: Date; review?: boolean; limit?: number } = {},
  ): Promise<Page<TransactionView>> {
    const clauses = [eq(transactionCategories.userId, userId)];
    if (opts.from) clauses.push(gte(transactionCategories.occurredAt, opts.from));
    if (opts.to) clauses.push(lt(transactionCategories.occurredAt, opts.to));
    if (opts.review) {
      clauses.push(eq(transactionCategories.source, 'rule'));
      clauses.push(sql`${transactionCategories.confidence} < ${REVIEW_THRESHOLD}`);
    }

    const limit = parseLimit(opts.limit);
    /*
     * `limit + 1`, and the extra row is the whole point.
     *
     * Doc 12 §4 requires `meta.hasMore` on every list, and there are only two
     * ways to produce it: fetch one more than asked for and check whether it
     * came back, or guess from `rows.length === limit` — which is wrong exactly
     * when the count lands on the limit, i.e. the case it exists to answer.
     *
     * A wrong `hasMore` is worse than a missing one. `false` when there is more
     * means a client stops paging and silently shows a truncated list as though
     * it were complete.
     */
    const rows = await this.db
      .select()
      .from(transactionCategories)
      .where(and(...clauses))
      .orderBy(desc(transactionCategories.occurredAt))
      .limit(limit + 1);

    return toPage(
      rows.map((r) => this.toTransactionView(r)),
      limit,
      (r) => r.occurredAt,
    );
  }

  // --- Budgets ---------------------------------------------------------------

  /**
   * Budgets with this month's spend against them (screen 17's "set budgets").
   *
   * The spend figure is in the **budget's own asset**, not USD. A budget is a
   * number a person chose in the currency they think in; showing progress
   * against a converted total would answer a question they did not ask, and
   * would move on its own as rates changed.
   */
  async listBudgets(userId: string, now = new Date()): Promise<BudgetView[]> {
    const rows = await this.db
      .select()
      .from(budgets)
      .where(eq(budgets.userId, userId))
      .orderBy(asc(budgets.category));
    if (rows.length === 0) return [];

    const monthStart = startOfMonthUtc(now, 0);
    const spend = await this.db
      .select({
        category: transactionCategories.category,
        asset: transactionCategories.asset,
        spent: sql<string>`COALESCE(SUM(${transactionCategories.amountMinor}), 0)::text`,
      })
      .from(transactionCategories)
      .where(
        and(
          eq(transactionCategories.userId, userId),
          eq(transactionCategories.direction, 'out'),
          gte(transactionCategories.occurredAt, monthStart),
        ),
      )
      .groupBy(transactionCategories.category, transactionCategories.asset);

    const spentBy = new Map(spend.map((s) => [`${s.category}:${s.asset}`, BigInt(s.spent)]));

    const out: BudgetView[] = [];
    for (const b of rows) {
      const scale = await this.money.assetScale(b.asset).catch(() => 2);
      const cap = BigInt(b.amountMinor);
      const spent = spentBy.get(`${b.category}:${b.asset}`) ?? 0n;
      out.push({
        id: b.id,
        category: b.category,
        period: b.period,
        asset: b.asset,
        amount: toMajor(cap, scale),
        spent: toMajor(spent, scale),
        remaining: signedMajor(cap - spent, scale),
        // Uncapped on purpose: a bar that stops at 100% hides how far over
        // somebody is, which is the number that matters once they are over.
        usedPercent: cap > 0n ? Math.round((Number(spent) / Number(cap)) * 1000) / 10 : 0,
        overBudget: spent > cap,
      });
    }
    return out;
  }

  /** Creates or replaces the budget for a category. */
  async setBudget(userId: string, dto: BudgetDto): Promise<BudgetView> {
    const asset = dto.asset.toUpperCase();
    const scale = await this.money.assetScale(asset);

    const [known] = await this.db
      .select({ slug: categories.slug, isSpending: categories.isSpending })
      .from(categories)
      .where(eq(categories.slug, dto.category))
      .limit(1);
    if (!known) {
      throw new DomainError(ErrorCode.VALIDATION_ERROR, `Unknown category "${dto.category}"`, [
        { field: 'category', issue: 'unknown_category' },
      ]);
    }
    if (!known.isSpending) {
      // Budgeting income, or money you still own, is not a coherent thing to
      // ask for — and a budget on `savings` would read as "spend at most this
      // much on saving", which is the opposite of what anybody means.
      throw new DomainError(
        ErrorCode.VALIDATION_ERROR,
        `"${dto.category}" is not a spending category, so it cannot have a budget`,
        [{ field: 'category', issue: 'not_a_spending_category' }],
      );
    }

    const amountMinor = toMinor(dto.amount, scale);
    if (amountMinor <= 0n) {
      throw new DomainError(ErrorCode.VALIDATION_ERROR, 'A budget must be more than zero', [
        { field: 'amount', issue: 'must_be_positive' },
      ]);
    }

    await this.db
      .insert(budgets)
      .values({
        userId,
        category: dto.category,
        period: 'monthly',
        asset,
        amountMinor: amountMinor.toString(),
      })
      .onConflictDoUpdate({
        target: [budgets.userId, budgets.category, budgets.period],
        set: { asset, amountMinor: amountMinor.toString(), updatedAt: new Date() },
      });

    const all = await this.listBudgets(userId);
    return all.find((b) => b.category === dto.category)!;
  }

  async deleteBudget(userId: string, id: string): Promise<void> {
    const [gone] = await this.db
      .delete(budgets)
      .where(and(eq(budgets.userId, userId), eq(budgets.id, id)))
      .returning({ id: budgets.id });
    if (!gone) throw new NotFoundException('No such budget');
  }

  // --- Shaping ---------------------------------------------------------------

  private toTransactionView(r: TransactionRow): TransactionView {
    return {
      kind: r.txKind,
      id: r.txId,
      category: r.category,
      source: r.source,
      confidence: Number(r.confidence),
      needsReview: r.source === 'rule' && Number(r.confidence) < REVIEW_THRESHOLD,
      reason: r.reason,
      direction: r.direction as 'in' | 'out',
      asset: r.asset,
      // In its own asset at two decimals is wrong for JPY and KWD, so the scale
      // is looked up per row by the caller where it matters. Here the raw minor
      // string is returned alongside, which is what a client that cares uses.
      amountMinor: r.amountMinor,
      counterparty: r.counterparty,
      occurredAt: r.occurredAt.toISOString(),
    };
  }
}

// --- Views -------------------------------------------------------------------

export interface CategoryView {
  slug: string;
  label: string;
  labelUr: string;
  parent: string | null;
  isSpending: boolean;
  isIncome: boolean;
}

export interface SpendView {
  from: string;
  to: string;
  currency: 'USD';
  total: string;
  categories: Array<{
    slug: string;
    label: string;
    labelUr: string;
    parent: string | null;
    total: string;
    share: number;
    count: number;
  }>;
  excluded: Array<{ slug: string; label: string; total: string }>;
  merchants: Array<{ name: string; total: string; count: number }>;
}

export interface CashflowMonth {
  month: string;
  in: string;
  out: string;
  spent: string;
  net: string;
}

export interface CashflowView {
  currency: 'USD';
  months: CashflowMonth[];
}

export interface TransactionView {
  kind: string;
  id: string;
  category: string;
  source: string;
  confidence: number;
  needsReview: boolean;
  reason: string | null;
  direction: 'in' | 'out';
  asset: string;
  amountMinor: string;
  counterparty: string | null;
  occurredAt: string;
}

export interface BudgetView {
  id: string;
  category: string;
  period: string;
  asset: string;
  amount: string;
  spent: string;
  remaining: string;
  usedPercent: number;
  overBudget: boolean;
}

/** One movement, in the shape the categoriser and the table both need. */
export interface Movement {
  kind: CategorizableKind;
  txId: string;
  direction: 'in' | 'out';
  subKind?: string | null;
  counterparty?: string | null;
  note?: string | null;
  asset: string;
  amountMinor: bigint;
  occurredAt: Date;
}

type TransactionRow = typeof transactionCategories.$inferSelect;

// --- Dates -------------------------------------------------------------------

/**
 * The first instant of the month `back` months before `now`, in UTC.
 *
 * UTC throughout, and it is a real decision rather than a default: a month
 * boundary in local time would put the same payment in different months for two
 * users, and "what did I spend in March" would depend on where the server was.
 * The cost is that a payment made at 1am on the 1st in Karachi counts as the
 * previous month, which is a known and stated inaccuracy rather than a
 * surprising one. Per-user timezones are M06's settings work.
 */
function startOfMonthUtc(now: Date, back: number): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - back, 1));
}

function monthKeyUtc(d: Date): string {
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

/**
 * `toMajor` for a value that may be negative.
 *
 * `toMajor` takes a non-negative bigint — every amount elsewhere in this system
 * is a magnitude with a direction beside it. A net cashflow is genuinely signed,
 * so the sign is split off and put back rather than reimplementing the decimal
 * placement, which is the part worth not getting wrong twice.
 */
function signedMajor(value: bigint, scale: number): string {
  return value < 0n ? `-${toMajor(-value, scale)}` : toMajor(value, scale);
}

export { startOfMonthUtc, monthKeyUtc, signedMajor };
