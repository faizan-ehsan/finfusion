import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { DomainError, ErrorCode } from '@finfusion/dto';
import { MoneyClient } from '../../clients/money.client.js';
import { ProfileClient } from '../../clients/profile.client.js';
import { ActivityService } from '../../activity/activity.service.js';
import { InsightsService } from '../../insights/insights.service.js';
import { RiskService } from '../../policy/risk.service.js';
import { KycClient } from '../../clients/kyc.client.js';
import { AgentCashService, type AgentCashOperation } from '../agent-cash.service.js';
import { agentCash, transactionCategories } from '../../db/schema.js';
import {
  closePaymentsDb,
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

/**
 * The customer's side of cash at a FinFusion agent (P7.2), against real
 * Postgres: a cash-out is **not a way around** the limits — it counts against
 * them, amount and fee together, from the moment it is pending — and both
 * directions reach the feed, filed as the customer's own money moving rather
 * than spending or income.
 */

let db: PaymentsDb;
let money: FakeMoney;
let profile: FakeProfile;
let kyc: FakeKyc;
let svc: AgentCashService;
let activity: ActivityService;

beforeAll(async () => {
  money = await startFakeMoney();
  // About Rs 280 to the dollar: Rs 5,075 is about $18 — under every tier's limit.
  money.ledger.usdRates.set('PKR', 357_143n);
  profile = await startFakeProfile();
  kyc = await startFakeKyc();
  db = await paymentsDb();
  process.env.MONEY_SERVICE_URL = money.url;
  process.env.USER_PROFILE_SERVICE_URL = profile.url;
  process.env.KYC_SERVICE_URL = kyc.url;
  process.env.INTERNAL_API_KEY = 'dev-internal-key';
  process.env.STEP_UP_USD_THRESHOLD = '500';
  process.env.VELOCITY_MAX_SENDS_PER_HOUR = '500';
  const moneyClient = new MoneyClient();
  const risk = new RiskService(db, moneyClient, paymentsMetrics());
  activity = new ActivityService(db, moneyClient, new ProfileClient());
  svc = new AgentCashService(db, risk, new InsightsService(db, moneyClient, activity), new KycClient());
}, 60_000);

afterAll(async () => {
  await money.close();
  await profile.close();
  await kyc.close();
  await closePaymentsDb();
});

async function refusal(p: Promise<unknown>): Promise<DomainError> {
  try {
    await p;
  } catch (e) {
    if (e instanceof DomainError) return e;
    throw e;
  }
  throw new Error('expected a refusal');
}

function op(over: Partial<AgentCashOperation> = {}): AgentCashOperation {
  return {
    id: randomUUID(),
    userId: newUserId(),
    agentId: randomUUID(),
    agentName: 'Raza General Store',
    agentCode: 'FA123456',
    asset: 'PKR',
    amountMinor: 500_000n,
    feeMinor: 7_500n,
    ...over,
  };
}

async function outboundRow(id: string) {
  const rows = await db.db.execute<{ source: string; usd_minor: string }>(
    sql`SELECT source, usd_minor::text FROM payments.outbound_usd WHERE id = ${id}::uuid`,
  );
  return rows[0];
}

describe('a cash-out', () => {
  it('is pending and counts against the limits at once — the fee with the amount — with no extra step-up', async () => {
    const input = op();
    kyc.tiers.set(input.userId, 'tier1');
    const r = await svc.authorizeCashOut(input);
    expect(r).toMatchObject({ id: input.id, status: 'pending', replayed: false });
    const row = await outboundRow(input.id);
    expect(row?.source).toBe('agent_cash_out');
    expect(BigInt(row?.usd_minor ?? '0')).toBeGreaterThan(0n);

    // A retry answers with the first decision.
    expect((await svc.authorizeCashOut(input)).replayed).toBe(true);
    expect(await db.db.select().from(agentCash).where(eq(agentCash.id, input.id))).toHaveLength(1);
    // The same id for a different customer is somebody else's operation.
    expect((await refusal(svc.authorizeCashOut({ ...input, userId: newUserId() }))).code).toBe(ErrorCode.IDEMPOTENCY_CONFLICT);
  });

  it('is refused over the tier’s per-payment limit, and then nothing counts', async () => {
    const input = op({ amountMinor: 1_000_000_00n }); // Rs 1,000,000 ≈ $3,571, over tier0's $200
    kyc.tiers.set(input.userId, 'tier0');
    const e = await refusal(svc.authorizeCashOut(input));
    expect(e.code).toBe(ErrorCode.LIMIT_EXCEEDED);
    expect(await outboundRow(input.id)).toBeUndefined();
  });

  it('completes into the feed as money out to the shop, with its fee — and fails out of the limits', async () => {
    const input = op();
    kyc.tiers.set(input.userId, 'tier1');
    await svc.authorizeCashOut(input);
    const entryId = randomUUID();
    await svc.complete(input.id, entryId);
    const item = await activity.one(input.userId, input.id);
    expect(item).toMatchObject({ kind: 'agent_cash', category: 'cash_out', direction: 'out', amount: '5000.00', fee: '75.00', note: 'Agent FA123456' });
    expect(item.to.name).toBe('Raza General Store');
    expect(item.entryId).toBe(entryId);
    const [cat] = await db.db.select().from(transactionCategories).where(eq(transactionCategories.txId, input.id));
    expect(cat?.category).toBe('transfer');

    const lost = op();
    kyc.tiers.set(lost.userId, 'tier1');
    await svc.authorizeCashOut(lost);
    await svc.fail(lost.id, 'code_expired');
    expect(await outboundRow(lost.id)).toBeUndefined();
    expect((await refusal(svc.complete(lost.id, randomUUID()))).code).toBe(ErrorCode.CONFLICT);
  });
});

describe('a cash-in', () => {
  it('is recorded once, from the shop, free, and never counts as outbound', async () => {
    const input = op({ feeMinor: 0n });
    const entryId = randomUUID();
    expect(await svc.recordCashIn({ ...input, entryId })).toEqual({ id: input.id, stored: true });
    expect(await svc.recordCashIn({ ...input, entryId })).toEqual({ id: input.id, stored: false });
    expect(await outboundRow(input.id)).toBeUndefined();
    const item = await activity.one(input.userId, input.id);
    expect(item).toMatchObject({ kind: 'agent_cash', category: 'cash_in', direction: 'in', amount: '5000.00' });
    expect(item.from.name).toBe('Raza General Store');
    expect((await refusal(svc.recordCashIn({ ...op(), feeMinor: 100n, entryId })))).toBeInstanceOf(DomainError);
  });
});
