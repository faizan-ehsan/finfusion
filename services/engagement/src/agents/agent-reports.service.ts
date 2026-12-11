import { Inject, Injectable } from '@nestjs/common';
import { and, desc, eq, inArray, or, sql } from 'drizzle-orm';
import { DomainError, ErrorCode, limitedList, parseLimit } from '@finfusion/dto';
import { DB, type EngagementDb } from '../db/db.module.js';
import { agentTransactions, agents, type AgentRow } from '../db/schema.js';
import { ProfileClient } from '../clients/profile.client.js';
import { toRupees } from '../common/money.js';
import { keysetOrder, keysetPage, keysetWhere, where } from '../common/query.js';
import { AgentsService, LOW_FLOAT_MINOR } from './agents.service.js';
import { agentTxView, maskName, type AgentTxView } from './views.js';
import { pktDayStart } from './cash.service.js';

/** Every sum a report or a reconciliation needs, from posted rows only, in one pass. */
interface Sums {
  cash_in_n: string;
  cash_in: string;
  cash_out_n: string;
  cash_out: string;
  fees: string;
  commission_own: string;
  commission_network: string;
  topups: string;
  received: string;
  given: string;
  recalled_in: string;
  recalled_out: string;
  settled_commission: string;
  settled_float: string;
  settlements_n: string;
}

export interface CommissionView {
  id: string;
  kind: 'cash_in' | 'cash_out';
  /** `own`: this agent served the customer. `network`: a sub-agent did, and this super-agent earns its share. */
  source: 'own' | 'network';
  earned: string;
  amount: string;
  fee: string;
  servedBy: { agentId: string; agentCode: string; businessName: string | null } | null;
  createdAt: string;
}

/**
 * What an agent reads about their own business (agent #2, #7, #8, #9, #12) and
 * what a reviewer reads to check one (admin #51): totals, commission, the
 * customers served, and the **reconciliation** — the float and commission the
 * agent's own operations say they should have, beside what the ledger holds.
 *
 * Every figure comes from posted rows and the ledger; nothing is cached, so a
 * report is never staler than the request.
 */
@Injectable()
export class AgentReportsService {
  constructor(
    @Inject(DB) private readonly handle: EngagementDb,
    private readonly agents: AgentsService,
    private readonly profile: ProfileClient,
  ) {}

  private get db() {
    return this.handle.db;
  }

  private async mine(userId: string): Promise<AgentRow> {
    const me = await this.agents.rowOfOwner(userId);
    if (!me || !['approved', 'suspended'].includes(me.status)) {
      throw new DomainError(ErrorCode.NOT_FOUND, 'You are not an agent yet.', [{ issue: 'not_an_agent' }]);
    }
    return me;
  }

  /** The one query behind every total here. `from`/`to` bound the period; omit them for all time. */
  private async sums(agentId: string, from?: Date, to?: Date): Promise<Sums> {
    // Dates go in as ISO strings: postgres.js binds a raw parameter by its type, and a Date is not one it takes here.
    const f = from?.toISOString() ?? null;
    const u = to?.toISOString() ?? null;
    const inPeriod = sql`(${f}::timestamptz IS NULL OR t.completed_at >= ${f}::timestamptz)
      AND (${u}::timestamptz IS NULL OR t.completed_at < ${u}::timestamptz)`;
    const [row] = (await this.db.execute(sql`
      SELECT
        count(*) FILTER (WHERE t.agent_id = ${agentId}::uuid AND t.kind = 'cash_in')::text AS cash_in_n,
        coalesce(sum(t.amount_minor) FILTER (WHERE t.agent_id = ${agentId}::uuid AND t.kind = 'cash_in'), 0)::text AS cash_in,
        count(*) FILTER (WHERE t.agent_id = ${agentId}::uuid AND t.kind = 'cash_out')::text AS cash_out_n,
        coalesce(sum(t.amount_minor) FILTER (WHERE t.agent_id = ${agentId}::uuid AND t.kind = 'cash_out'), 0)::text AS cash_out,
        coalesce(sum(t.fee_minor) FILTER (WHERE t.agent_id = ${agentId}::uuid AND t.kind = 'cash_out'), 0)::text AS fees,
        coalesce(sum(t.commission_minor) FILTER (WHERE t.agent_id = ${agentId}::uuid AND t.kind IN ('cash_in','cash_out')), 0)::text AS commission_own,
        coalesce(sum(t.super_commission_minor) FILTER (WHERE t.super_agent_id = ${agentId}::uuid AND t.kind = 'cash_out'), 0)::text AS commission_network,
        coalesce(sum(t.amount_minor) FILTER (WHERE t.agent_id = ${agentId}::uuid AND t.kind = 'float_topup'), 0)::text AS topups,
        coalesce(sum(t.amount_minor) FILTER (WHERE t.counterparty_agent_id = ${agentId}::uuid AND t.kind = 'float_distribute'), 0)::text AS received,
        coalesce(sum(t.amount_minor) FILTER (WHERE t.agent_id = ${agentId}::uuid AND t.kind = 'float_distribute'), 0)::text AS given,
        coalesce(sum(t.amount_minor) FILTER (WHERE t.agent_id = ${agentId}::uuid AND t.kind = 'float_recall'), 0)::text AS recalled_in,
        coalesce(sum(t.amount_minor) FILTER (WHERE t.counterparty_agent_id = ${agentId}::uuid AND t.kind = 'float_recall'), 0)::text AS recalled_out,
        coalesce(sum(t.commission_minor) FILTER (WHERE t.agent_id = ${agentId}::uuid AND t.kind = 'settlement'), 0)::text AS settled_commission,
        coalesce(sum(t.amount_minor - t.commission_minor) FILTER (WHERE t.agent_id = ${agentId}::uuid AND t.kind = 'settlement'), 0)::text AS settled_float,
        count(*) FILTER (WHERE t.agent_id = ${agentId}::uuid AND t.kind = 'settlement')::text AS settlements_n
      FROM engagement.agent_transactions t
      WHERE t.status = 'posted'
        AND (t.agent_id = ${agentId}::uuid OR t.counterparty_agent_id = ${agentId}::uuid OR t.super_agent_id = ${agentId}::uuid)
        AND ${inPeriod}
    `)) as unknown as Sums[];
    return row;
  }

  /** `GET /agents/dashboard` — agent #2: the float, today's cash, today's commission, alerts. */
  async dashboard(userId: string, now = new Date()) {
    const me = await this.mine(userId);
    const [balances, today, waiting, recent] = await Promise.all([
      this.agents.balances(me.id),
      this.sums(me.id, pktDayStart(now)),
      this.db.execute(sql`
        SELECT count(*)::int AS n FROM engagement.agent_transactions
        WHERE agent_id = ${me.id}::uuid AND status IN ('awaiting_otp','pending')
      `) as unknown as Promise<Array<{ n: number }>>,
      this.db
        .select()
        .from(agentTransactions)
        .where(or(eq(agentTransactions.agentId, me.id), eq(agentTransactions.counterpartyAgentId, me.id)))
        .orderBy(desc(agentTransactions.createdAt))
        .limit(5),
    ]);
    const lowFloat = balances.floatMinor < LOW_FLOAT_MINOR;
    const alerts: Array<{ kind: string; message: string }> = [];
    if (me.status === 'suspended') alerts.push({ kind: 'suspended', message: 'Your agent account is suspended. You cannot serve customers.' });
    if (lowFloat) alerts.push({ kind: 'low_float', message: `Your float is under Rs ${toRupees(LOW_FLOAT_MINOR)}. Top it up to serve cash-ins.` });
    if ((waiting[0]?.n ?? 0) > 0) alerts.push({ kind: 'waiting', message: `${waiting[0].n} operation(s) are waiting for a customer's code.` });
    return {
      agentCode: me.agentCode,
      status: me.status,
      asset: 'PKR' as const,
      float: toRupees(balances.floatMinor),
      commission: toRupees(balances.commissionMinor),
      lowFloat,
      today: {
        cashIn: { count: Number(today.cash_in_n), amount: toRupees(today.cash_in) },
        cashOut: { count: Number(today.cash_out_n), amount: toRupees(today.cash_out) },
        commission: toRupees(BigInt(today.commission_own) + BigInt(today.commission_network)),
      },
      alerts,
      recent: recent.map((t) => agentTxView(t, me.id)),
    };
  }

  /**
   * `GET /agents/settlement` — agent #9. The period since the last settlement
   * (or `from`–`to`), what was earned and paid in it, and the reconciliation:
   * every posted operation the agent ever had, summed into the float and
   * commission they imply, against the ledger's balances. They match unless an
   * operation is still in flight — which the report counts, so a difference
   * is never unexplained.
   */
  async settlement(userId: string, q: { from?: string; to?: string }) {
    return this.settlementOf(await this.mine(userId), q);
  }

  async settlementOf(me: AgentRow, q: { from?: string; to?: string }) {
    const [last] = await this.db
      .select()
      .from(agentTransactions)
      .where(and(eq(agentTransactions.agentId, me.id), eq(agentTransactions.kind, 'settlement'), eq(agentTransactions.status, 'posted')))
      .orderBy(desc(agentTransactions.completedAt))
      .limit(1);
    const from = date(q.from, 'from') ?? last?.completedAt ?? me.decidedAt ?? me.createdAt;
    const to = date(q.to, 'to') ?? undefined;
    const [period, all, balances, inFlight, settlements] = await Promise.all([
      this.sums(me.id, from, to),
      this.sums(me.id),
      this.agents.balances(me.id),
      this.db.execute(sql`
        SELECT count(*)::int AS n FROM engagement.agent_transactions
        WHERE status = 'pending' AND (agent_id = ${me.id}::uuid OR counterparty_agent_id = ${me.id}::uuid OR super_agent_id = ${me.id}::uuid)
      `) as unknown as Promise<Array<{ n: number }>>,
      this.db
        .select()
        .from(agentTransactions)
        .where(and(eq(agentTransactions.agentId, me.id), eq(agentTransactions.kind, 'settlement')))
        .orderBy(desc(agentTransactions.createdAt))
        .limit(10),
    ]);
    const b = (v: string) => BigInt(v);
    const expectedFloat =
      b(all.topups) + b(all.cash_out) + b(all.received) + b(all.recalled_in) - b(all.cash_in) - b(all.given) - b(all.recalled_out) - b(all.settled_float);
    const expectedCommission = b(all.commission_own) + b(all.commission_network) - b(all.settled_commission);
    const floatDiff = balances.floatMinor - expectedFloat;
    const commissionDiff = balances.commissionMinor - expectedCommission;
    return {
      agentId: me.id,
      agentCode: me.agentCode,
      asset: 'PKR' as const,
      period: { from: from.toISOString(), to: to?.toISOString() ?? null, lastSettlementAt: last?.completedAt?.toISOString() ?? null },
      activity: {
        cashIn: { count: Number(period.cash_in_n), amount: toRupees(period.cash_in) },
        cashOut: { count: Number(period.cash_out_n), amount: toRupees(period.cash_out), fees: toRupees(period.fees) },
        floatTopUps: toRupees(period.topups),
        floatReceived: toRupees(period.received),
        floatGiven: toRupees(period.given),
      },
      commission: {
        own: toRupees(period.commission_own),
        network: toRupees(period.commission_network),
        total: toRupees(b(period.commission_own) + b(period.commission_network)),
      },
      /** What `POST /agents/settlement` would pay now: all of it. */
      settleable: { commission: toRupees(balances.commissionMinor > 0n ? balances.commissionMinor : 0n), float: toRupees(balances.floatMinor) },
      reconciliation: {
        float: { ledger: toRupees(balances.floatMinor), expected: toRupees(expectedFloat), difference: toRupees(floatDiff) },
        commission: { ledger: toRupees(balances.commissionMinor), expected: toRupees(expectedCommission), difference: toRupees(commissionDiff) },
        inFlight: inFlight[0]?.n ?? 0,
        matches: floatDiff === 0n && commissionDiff === 0n,
      },
      settlements: settlements.map((s) => ({
        ...agentTxView(s, me.id),
        commissionPart: toRupees(s.commissionMinor),
        floatPart: toRupees(BigInt(s.amountMinor) - BigInt(s.commissionMinor)),
      })),
    };
  }

  /** `GET /agents/commissions` — agent #7: every commission earned, newest first, with totals and a 30-day projection. */
  async commissions(userId: string, q: { limit?: string; cursor?: string }, now = new Date()) {
    const me = await this.mine(userId);
    const limit = parseLimit(q.limit);
    const rows = await this.db
      .select()
      .from(agentTransactions)
      .where(
        where(
          eq(agentTransactions.status, 'posted'),
          or(
            and(eq(agentTransactions.agentId, me.id), inArray(agentTransactions.kind, ['cash_in', 'cash_out'])),
            eq(agentTransactions.superAgentId, me.id),
          ),
          keysetWhere(agentTransactions.createdAt, agentTransactions.id, q.cursor),
        ),
      )
      .orderBy(...keysetOrder(agentTransactions.createdAt, agentTransactions.id))
      .limit(limit + 1);
    const page = keysetPage(rows, limit);
    const subIds = [...new Set(page.data.filter((r) => r.agentId !== me.id).map((r) => r.agentId))];
    const subs = subIds.length ? await this.db.select().from(agents).where(inArray(agents.id, subIds)) : [];
    const byId = new Map(subs.map((s) => [s.id, s]));
    const data: CommissionView[] = page.data.map((r) => {
      const network = r.agentId !== me.id;
      const sub = network ? byId.get(r.agentId) : undefined;
      return {
        id: r.id,
        kind: r.kind as 'cash_in' | 'cash_out',
        source: network ? 'network' : 'own',
        earned: toRupees(network ? r.superCommissionMinor : r.commissionMinor),
        amount: toRupees(r.amountMinor),
        fee: toRupees(r.feeMinor),
        servedBy: sub ? { agentId: sub.id, agentCode: sub.agentCode, businessName: sub.businessName } : null,
        createdAt: r.createdAt.toISOString(),
      };
    });
    const week = await this.sums(me.id, new Date(now.getTime() - 7 * 86_400_000));
    const all = await this.sums(me.id);
    const weekTotal = BigInt(week.commission_own) + BigInt(week.commission_network);
    return {
      data,
      meta: page.meta,
      summary: {
        asset: 'PKR' as const,
        allTime: toRupees(BigInt(all.commission_own) + BigInt(all.commission_network)),
        breakdown: { cashIn: toRupees(await this.ownBy(me.id, 'cash_in')), cashOut: toRupees(await this.ownBy(me.id, 'cash_out')), network: toRupees(all.commission_network) },
        last7Days: toRupees(weekTotal),
        /** The last seven days' pace, held for thirty: a projection, labelled as one. */
        projected30Days: toRupees((weekTotal * 30n) / 7n),
      },
    };
  }

  private async ownBy(agentId: string, kind: 'cash_in' | 'cash_out'): Promise<bigint> {
    const [r] = (await this.db.execute(sql`
      SELECT coalesce(sum(commission_minor), 0)::text AS v FROM engagement.agent_transactions
      WHERE agent_id = ${agentId}::uuid AND kind = ${kind} AND status = 'posted'
    `)) as unknown as Array<{ v: string }>;
    return BigInt(r?.v ?? '0');
  }

  /** `GET /agents/customers` — agent #8: who this agent has served, most recent first, by masked name. */
  async customers(userId: string, q: { limit?: string }) {
    const me = await this.mine(userId);
    const limit = Math.min(parseLimit(q.limit), 100);
    const rows = (await this.db.execute(sql`
      SELECT customer_user_id AS "userId",
             (array_agg(customer_label ORDER BY created_at DESC))[1] AS label,
             count(*) FILTER (WHERE kind = 'cash_in')::int AS "cashIns",
             count(*) FILTER (WHERE kind = 'cash_out')::int AS "cashOuts",
             coalesce(sum(amount_minor) FILTER (WHERE kind = 'cash_in'), 0)::text AS "inMinor",
             coalesce(sum(amount_minor) FILTER (WHERE kind = 'cash_out'), 0)::text AS "outMinor",
             max(completed_at) AS "lastServedAt"
      FROM engagement.agent_transactions
      WHERE agent_id = ${me.id}::uuid AND status = 'posted' AND kind IN ('cash_in','cash_out')
      GROUP BY customer_user_id
      ORDER BY max(completed_at) DESC
      LIMIT ${limit + 1}
    `)) as unknown as Array<{ userId: string; label: string | null; cashIns: number; cashOuts: number; inMinor: string; outMinor: string; lastServedAt: Date | string }>;
    // Doc 12 §4: `{ data, meta }`, with `hasMore` measured by the extra row.
    const page = limitedList(rows, limit);
    const missing = page.data.filter((r) => !r.label).map((r) => r.userId);
    const names = missing.length ? await this.profile.displayNames(missing) : {};
    return {
      meta: page.meta,
      data: page.data.map((r) => ({
        customerUserId: r.userId,
        customerLabel: r.label ?? maskName(names[r.userId]),
        cashIns: r.cashIns,
        cashOuts: r.cashOuts,
        cashedIn: toRupees(r.inMinor),
        cashedOut: toRupees(r.outMinor),
        lastServedAt: new Date(r.lastServedAt).toISOString(),
      })),
    };
  }

  /** `GET /agents/reports` — agent #12: a day-by-day series (Pakistan days) of volume and commission. */
  async reports(userId: string, q: { days?: string }, now = new Date()) {
    const me = await this.mine(userId);
    const days = Math.min(Math.max(Number.parseInt(q.days ?? '30', 10) || 30, 1), 90);
    const start = new Date(pktDayStart(now).getTime() - (days - 1) * 86_400_000);
    const rows = (await this.db.execute(sql`
      SELECT to_char(t.completed_at AT TIME ZONE 'Asia/Karachi', 'YYYY-MM-DD') AS day,
        coalesce(sum(t.amount_minor) FILTER (WHERE t.agent_id = ${me.id}::uuid AND t.kind = 'cash_in'), 0)::text AS cash_in,
        coalesce(sum(t.amount_minor) FILTER (WHERE t.agent_id = ${me.id}::uuid AND t.kind = 'cash_out'), 0)::text AS cash_out,
        count(*) FILTER (WHERE t.agent_id = ${me.id}::uuid AND t.kind IN ('cash_in','cash_out'))::int AS operations,
        (coalesce(sum(t.commission_minor) FILTER (WHERE t.agent_id = ${me.id}::uuid AND t.kind IN ('cash_in','cash_out')), 0)
          + coalesce(sum(t.super_commission_minor) FILTER (WHERE t.super_agent_id = ${me.id}::uuid AND t.kind = 'cash_out'), 0))::text AS commission
      FROM engagement.agent_transactions t
      WHERE t.status = 'posted' AND t.completed_at >= ${start.toISOString()}::timestamptz
        AND (t.agent_id = ${me.id}::uuid OR t.super_agent_id = ${me.id}::uuid)
      GROUP BY 1 ORDER BY 1
    `)) as unknown as Array<{ day: string; cash_in: string; cash_out: string; operations: number; commission: string }>;
    const byDay = new Map(rows.map((r) => [r.day, r]));
    const series = [];
    let totalIn = 0n;
    let totalOut = 0n;
    let totalCommission = 0n;
    let totalOps = 0;
    for (let i = 0; i < days; i++) {
      const day = new Date(start.getTime() + i * 86_400_000 + 5 * 3_600_000).toISOString().slice(0, 10);
      const r = byDay.get(day);
      totalIn += BigInt(r?.cash_in ?? '0');
      totalOut += BigInt(r?.cash_out ?? '0');
      totalCommission += BigInt(r?.commission ?? '0');
      totalOps += r?.operations ?? 0;
      series.push({ day, cashIn: toRupees(r?.cash_in ?? '0'), cashOut: toRupees(r?.cash_out ?? '0'), operations: r?.operations ?? 0, commission: toRupees(r?.commission ?? '0') });
    }
    return {
      asset: 'PKR' as const,
      days,
      series,
      totals: { cashIn: toRupees(totalIn), cashOut: toRupees(totalOut), operations: totalOps, commission: toRupees(totalCommission) },
    };
  }

  /** `GET /agents/transactions/export` — agent #12 "export": every operation as CSV. */
  async exportCsv(userId: string): Promise<string> {
    const me = await this.mine(userId);
    const rows = await this.db
      .select()
      .from(agentTransactions)
      .where(or(eq(agentTransactions.agentId, me.id), eq(agentTransactions.counterpartyAgentId, me.id)))
      .orderBy(desc(agentTransactions.createdAt))
      .limit(5_000);
    const head = ['id', 'created_at', 'completed_at', 'kind', 'status', 'direction', 'amount_pkr', 'fee_pkr', 'commission_pkr', 'customer', 'failure'];
    const lines = rows.map((r) => {
      const v: AgentTxView = agentTxView(r, me.id);
      return [v.id, v.createdAt, v.completedAt ?? '', v.kind, v.status, v.direction, v.amount, v.fee, v.commission, v.customerLabel ?? '', v.failureCode ?? '']
        .map(csvCell)
        .join(',');
    });
    return [head.join(','), ...lines].join('\r\n') + '\r\n';
  }
}

function date(raw: string | undefined, field: string): Date | null {
  if (!raw) return null;
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) throw new DomainError(ErrorCode.VALIDATION_ERROR, `${field} must be a date`, [{ field, issue: 'malformed' }]);
  return d;
}

/** A CSV cell that a spreadsheet will not run as a formula (OWASP CSV injection). */
export function csvCell(value: string): string {
  const safe = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}
