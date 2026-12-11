import { Inject, Injectable } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { coa } from '@finfusion/ledger-kit';
import { DB, type EngagementDb } from '../db/db.module.js';
import { creditScores } from '../db/schema.js';
import { MoneyClient, type LedgerStatement } from '../clients/money.client.js';
import { KycClient } from '../clients/kyc.client.js';
import { SandboxClock } from '../common/sandbox-clock.js';

export type Band = 'ineligible' | 'A' | 'B' | 'C' | 'D' | 'E';

export interface ScoreResult {
  scoreId: string;
  score: number;
  band: Band;
  limitMinor: bigint;
  factors: Array<{ key: string; points: number; detail: string }>;
  /** Why a customer cannot borrow at all, whatever the score: tier 0, or a loan in default. */
  blockers: string[];
  version: 'v0-rules';
}

/** ADR-018 §1: the one interface the loans module asks. M12's model implements it too. */
export interface CreditScorer {
  score(userId: string, at: Date): Promise<ScoreResult>;
}

/** The facts a score is computed from — everything it reads, so a decision can be traced to them. */
export interface ScoreFeatures {
  tier: string;
  accountAgeDays: number;
  movements90d: number;
  avgBalance30dMinor: bigint;
  incomeWeeks12: number;
  loansRepaidOnTime: number;
  lateInstallments: number;
  openDefault: boolean;
  pastDefaultRepaid: boolean;
}

const DAY_MS = 86_400_000;
/** Money that is not income: a loan you were given, your own savings coming back, a hold released. */
const NOT_INCOME = new Set(['loan_disbursed', 'savings_withdraw', 'release']);

/** ADR-018 §2 and §3, exactly: the points, the clamp, the bands. Pure, so every row of the table has a test. */
export function scoreFrom(f: ScoreFeatures): { score: number; band: Band; limitMinor: bigint; factors: ScoreResult['factors']; blockers: string[] } {
  const factors: ScoreResult['factors'] = [];
  const blockers: string[] = [];
  const add = (key: string, points: number, detail: string) => factors.push({ key, points, detail });
  const tierPoints: Record<string, number> = { tier1: 50, tier2: 100, business: 150 };
  if (!(f.tier in tierPoints)) blockers.push('kyc_required');
  add('kyc_tier', tierPoints[f.tier] ?? 0, `Identity verified to ${f.tier}`);
  add('account_age', Math.min(f.accountAgeDays * 2, 100), `${f.accountAgeDays} days since your first money movement`);
  add('activity', Math.min(f.movements90d * 3, 120), `${f.movements90d} money movements in the last 90 days`);
  const thousands = Number(f.avgBalance30dMinor > 0n ? f.avgBalance30dMinor / 100_000n : 0n);
  add('balance', Math.min(thousands, 100), `Average balance Rs ${thousands.toLocaleString('en-US')},000 over 30 days`);
  add('income', Math.min(f.incomeWeeks12 * 5, 60), `Money came in during ${f.incomeWeeks12} of the last 12 weeks`);
  add('repaid_on_time', Math.min(f.loansRepaidOnTime * 30, 90), `${f.loansRepaidOnTime} loans repaid on time`);
  if (f.lateInstallments > 0) add('late_installments', -20 * f.lateInstallments, `${f.lateInstallments} installments paid late`);
  if (f.pastDefaultRepaid) add('past_default', -100, 'A loan that defaulted, since repaid');
  if (f.openDefault) blockers.push('loan_in_default');
  const raw = 300 + factors.reduce((t, x) => t + x.points, 0);
  const score = Math.max(300, Math.min(850, raw));
  const [band, limitMinor] = bandOf(score);
  if (blockers.length > 0) return { score, band: 'ineligible', limitMinor: 0n, factors, blockers };
  return { score, band, limitMinor, factors, blockers };
}

export function bandOf(score: number): [Band, bigint] {
  if (score >= 790) return ['A', 2_500_000n];
  if (score >= 720) return ['B', 1_000_000n];
  if (score >= 650) return ['C', 500_000n];
  if (score >= 580) return ['D', 250_000n];
  if (score >= 500) return ['E', 100_000n];
  return ['ineligible', 0n];
}

/** Average of the end-of-day balances over the statement's days — a balance held a whole day counts a whole day. */
export function averageDailyBalance(st: LedgerStatement, from: Date, to: Date, dayMs = DAY_MS): bigint {
  const days = Math.max(1, Math.round((to.getTime() - from.getTime()) / dayMs));
  let balance = BigInt(st.openingMinor);
  let i = 0;
  let total = 0n;
  for (let d = 1; d <= days; d++) {
    const end = from.getTime() + d * dayMs;
    while (i < st.lines.length && new Date(st.lines[i].createdAt).getTime() < end) {
      const l = st.lines[i];
      balance += l.direction === 'CR' ? BigInt(l.amountMinor) : -BigInt(l.amountMinor);
      i++;
    }
    total += balance > 0n ? balance : 0n;
  }
  return total / BigInt(days);
}

/** Weeks, of the last `weeks`, with any money coming in that is income. */
export function incomeWeeks(st: LedgerStatement, from: Date, weeks: number, dayMs = DAY_MS): number {
  const seen = new Set<number>();
  for (const l of st.lines) {
    if (l.direction !== 'CR' || NOT_INCOME.has(l.type)) continue;
    const w = Math.floor((new Date(l.createdAt).getTime() - from.getTime()) / (7 * dayMs));
    if (w >= 0 && w < weeks) seen.add(w);
  }
  return seen.size;
}

/**
 * Credit score v0 (ADR-018): a transparent rule-based score from what
 * FinFusion itself has seen — the KYC tier, read live; the PKR wallet's
 * history, read from the ledger; and the person's own loans. Computed fresh
 * for every check and every application, and stored with its features.
 *
 * Its "days" are the loan's days (ADR-018 §5, ADR-019 §6): 86,400 seconds in
 * production, 60 in the sandbox — so a sandbox account's 90-day history is its
 * last 90 minutes, and the whole lifecycle, from a new account to a loan, can
 * be shown in one sitting. The average balance is over the days the account
 * has existed inside the window: a new account is not averaged with days
 * before it was opened.
 */
@Injectable()
export class RulesCreditScorer implements CreditScorer {
  constructor(
    @Inject(DB) private readonly handle: EngagementDb,
    private readonly money: MoneyClient,
    private readonly kyc: KycClient,
    private readonly clock: SandboxClock,
  ) {}

  async features(userId: string, at: Date): Promise<ScoreFeatures> {
    const day = this.clock.dayLengthSeconds * 1000;
    const account = coa.user(userId, 'PKR', 'AVAILABLE').code;
    const d90 = new Date(at.getTime() - 90 * day);
    const d84 = new Date(at.getTime() - 84 * day);
    const [tier, summary, last90] = await Promise.all([
      this.kyc.tierOf(userId),
      this.money.walletSummary(userId, 'PKR', new Date(0), at),
      this.money.statement(account, d90, at),
    ]);
    const first = summary.bySub.find((s) => s.sub === 'AVAILABLE')?.firstAt;
    const accountAgeDays = first ? Math.max(0, Math.floor((at.getTime() - new Date(first).getTime()) / day)) : 0;
    const d30 = new Date(Math.max(at.getTime() - 30 * day, first ? new Date(first).getTime() : at.getTime() - 30 * day));
    const last30 = await this.money.statement(account, d30 < at ? d30 : new Date(at.getTime() - day), at);
    const linesSince84 = { ...last90, lines: last90.lines.filter((l) => new Date(l.createdAt) >= d84) };
    const [history] = (await this.handle.db.execute(sql`
      SELECT
        count(*) FILTER (WHERE status = 'repaid' AND closed_at <= due_at)::int AS on_time,
        count(*) FILTER (WHERE status IN ('defaulted'))::int AS open_default,
        count(*) FILTER (WHERE status = 'recovered')::int AS recovered,
        (SELECT count(*)::int FROM engagement.loan_installments i JOIN engagement.loans l2 ON l2.id = i.loan_id
          WHERE l2.user_id = ${userId}::uuid AND i.paid_late) AS late
      FROM engagement.loans WHERE user_id = ${userId}::uuid
    `)) as unknown as Array<{ on_time: number; open_default: number; recovered: number; late: number }>;
    return {
      tier,
      accountAgeDays,
      movements90d: last90.count,
      avgBalance30dMinor: averageDailyBalance(last30, d30 < at ? d30 : new Date(at.getTime() - day), at, day),
      incomeWeeks12: incomeWeeks(linesSince84, d84, 12, day),
      loansRepaidOnTime: history?.on_time ?? 0,
      lateInstallments: history?.late ?? 0,
      openDefault: (history?.open_default ?? 0) > 0,
      pastDefaultRepaid: (history?.recovered ?? 0) > 0,
    };
  }

  async score(userId: string, at = new Date()): Promise<ScoreResult> {
    const f = await this.features(userId, at);
    const r = scoreFrom(f);
    const [row] = await this.handle.db
      .insert(creditScores)
      .values({
        userId,
        score: r.score,
        band: r.band,
        limitMinor: r.limitMinor.toString(),
        features: { ...f, avgBalance30dMinor: f.avgBalance30dMinor.toString() },
        factors: r.factors,
        version: 'v0-rules',
      })
      .returning({ id: creditScores.id });
    return { scoreId: row.id, ...r, version: 'v0-rules' };
  }
}
