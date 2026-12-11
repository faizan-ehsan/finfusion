import { describe, expect, it, vi } from 'vitest';
import { SandboxMobileMoneyGateway } from '../agents/mobile-money.gateway.js';
import type { NotifyClient } from '../clients/notify.client.js';
import { bpsOf, toPaisa, toRupees } from '../common/money.js';
import { phone } from '../agents/agents.service.js';
import { agentTxView, maskName } from '../agents/views.js';
import { cashInCommission, cashOutSplit, pktDayStart } from '../agents/cash.service.js';
import { csvCell } from '../agents/agent-reports.service.js';
import { deploymentProblems, engagementEnvSchema } from '../config/env.js';
import { hashCode, hashesMatch, internalKeyMatches, randomDigits } from '../crypto/secrets.js';
import { tierAtLeast } from '../clients/kyc.client.js';
import type { AgentTxRow } from '../db/schema.js';

describe('rupees and paisa (ADR-006: never a float)', () => {
  it('reads major-unit strings exactly and refuses anything else', () => {
    expect(toPaisa('5000')).toBe(500_000n);
    expect(toPaisa('5000.5')).toBe(500_050n);
    expect(toPaisa('0.01')).toBe(1n);
    expect(toPaisa(25)).toBe(2_500n);
    for (const bad of ['5000.001', '-5', '1e3', '', 'abc', null, undefined]) expect(() => toPaisa(bad)).toThrow(/amount/);
  });

  it('writes two decimals, whatever the sign', () => {
    expect(toRupees(500_000n)).toBe('5000.00');
    expect(toRupees('7')).toBe('0.07');
    expect(toRupees(-150n)).toBe('-1.50');
  });

  it('rounds basis points half up, as §3g says', () => {
    expect(bpsOf(500_000n, 50)).toBe(2_500n); // 0.5% of Rs 5,000
    expect(bpsOf(500_000n, 150)).toBe(7_500n); // 1.5%
    expect(bpsOf(7_500n, 6_000)).toBe(4_500n); // 60% of the fee
    expect(bpsOf(101n, 50)).toBe(1n); // 0.505 rounds up
    expect(bpsOf(99n, 50)).toBe(0n); // 0.495 rounds down
  });
});

describe('a Pakistani mobile number', () => {
  it('normalises the shapes people type', () => {
    for (const raw of ['03001234567', '0300 1234567', '+92 300-1234567', '00923001234567', '3001234567']) {
      expect(phone(raw)).toBe('+923001234567');
    }
    expect(phone(undefined)).toBeNull();
    expect(() => phone('021 1234567')).toThrow(/mobile/);
  });
});

describe('an agent operation as each side sees it', () => {
  const row = {
    id: 't1',
    agentId: 'super',
    kind: 'float_distribute',
    status: 'posted',
    amountMinor: '2000000',
    feeMinor: '0',
    commissionMinor: '0',
    superAgentId: null,
    superCommissionMinor: '0',
    counterpartyAgentId: 'sub',
    customerUserId: null,
    entryId: 'e1',
    failureCode: null,
    failureMessage: null,
    createdBy: 'u1',
    createdAt: new Date('2026-10-24T10:00:00Z'),
    completedAt: new Date('2026-10-24T10:00:01Z'),
  } as AgentTxRow;

  it('a distribution is out for the super-agent and in for the sub-agent, each naming the other', () => {
    expect(agentTxView(row, 'super')).toMatchObject({ direction: 'out', counterpartyAgentId: 'sub', amount: '20000.00' });
    expect(agentTxView(row, 'sub')).toMatchObject({ direction: 'in', counterpartyAgentId: 'super' });
  });

  it('a recall is the other way round; cash-out refills the float and cash-in spends it', () => {
    const recall = { ...row, kind: 'float_recall' } as AgentTxRow;
    expect(agentTxView(recall, 'super').direction).toBe('in');
    expect(agentTxView(recall, 'sub').direction).toBe('out');
    expect(agentTxView({ ...row, kind: 'cash_out', counterpartyAgentId: null }, 'super').direction).toBe('in');
    expect(agentTxView({ ...row, kind: 'cash_in', counterpartyAgentId: null }, 'super').direction).toBe('out');
  });
});

describe('deployment guards (the merchant service’s Phase 6 rule, from the start)', () => {
  const base = { DATABASE_URL: 'postgres://u:p@localhost:5432/finfusion', JWT_PUBLIC_KEY: 'x' };
  const env = (over: Record<string, string>) => engagementEnvSchema.parse({ ...base, ...over });

  it('asks nothing of development, and names every unsafe default in production', () => {
    expect(deploymentProblems(env({}))).toEqual([]);
    const problems = deploymentProblems(env({ NODE_ENV: 'production' }));
    expect(problems.map((p) => p.split(' ')[0])).toEqual(['INTERNAL_API_KEY', 'S3_SECRET_KEY', 'PLATFORM_REVIEWER_IDS', 'ENGAGEMENT_SANDBOX_DAY_SECONDS']);
  });

  it('lets staging keep a short day', () => {
    const safe = { INTERNAL_API_KEY: 'a-real-key-from-the-vault', S3_SECRET_KEY: 'real', PLATFORM_REVIEWER_IDS: 'r1' };
    expect(deploymentProblems(env({ NODE_ENV: 'staging', ...safe }))).toEqual([]);
    expect(deploymentProblems(env({ NODE_ENV: 'production', ...safe, ENGAGEMENT_SANDBOX_DAY_SECONDS: '86400' }))).toEqual([]);
  });

  it('carries the owner’s numbers as defaults (ADR-019 §2)', () => {
    const e = env({});
    expect([e.AGENT_CASHIN_COMMISSION_BPS, e.AGENT_CASHOUT_FEE_BPS, e.AGENT_CASHOUT_MIN_FEE_MINOR]).toEqual([50, 150, 1_500]);
    expect([e.AGENT_CASHOUT_AGENT_SHARE_BPS, e.AGENT_CASHOUT_SUPER_SHARE_BPS]).toEqual([6_000, 1_000]);
    expect([e.AGENT_MAX_PER_OPERATION_MINOR, e.AGENT_DAILY_PER_CUSTOMER_MINOR]).toEqual([5_000_000, 10_000_000]);
  });
});

describe('codes and keys', () => {
  it('random digits are digits, of the length asked', () => {
    for (let i = 0; i < 50; i++) expect(randomDigits(6)).toMatch(/^\d{6}$/);
  });

  it('a code is compared by salted hash, in constant time', () => {
    const h = hashCode('123456', 'tx1');
    expect(hashesMatch(h, hashCode('123456', 'tx1'))).toBe(true);
    expect(hashesMatch(h, hashCode('123456', 'tx2'))).toBe(false);
    expect(hashesMatch(h, hashCode('123457', 'tx1'))).toBe(false);
  });

  it('the internal key matches only itself', () => {
    expect(internalKeyMatches('dev-internal-key', 'dev-internal-key')).toBe(true);
    expect(internalKeyMatches('dev-internal-kez', 'dev-internal-key')).toBe(false);
    expect(internalKeyMatches(undefined, 'dev-internal-key')).toBe(false);
  });

  it('tiers compare in order, and an unknown tier is tier0', () => {
    expect(tierAtLeast('tier2', 'tier1')).toBe(true);
    expect(tierAtLeast('tier1', 'tier1')).toBe(true);
    expect(tierAtLeast('tier0', 'tier1')).toBe(false);
    expect(tierAtLeast('platinum', 'tier1')).toBe(false);
    expect(tierAtLeast(undefined, 'tier0')).toBe(true);
  });
});

describe('cash at an agent: the owner’s numbers (ADR-019 §2, §3g)', () => {
  const env = engagementEnvSchema.parse({ DATABASE_URL: 'postgres://u:p@localhost:5432/f', JWT_PUBLIC_KEY: 'x' });

  it('S31: 0.5% of a cash-in to the agent', () => {
    expect(cashInCommission(500_000n, env)).toBe(2_500n); // Rs 5,000 → Rs 25
    expect(cashInCommission(10_000n, env)).toBe(50n); // Rs 100 → 50 paisa
  });

  it('S32: 1.5% with a Rs 15 floor, split 60 / 10 / rest — the parts always add up to the fee', () => {
    expect(cashOutSplit(500_000n, true, env)).toEqual({ fee: 7_500n, agentShare: 4_500n, superShare: 750n, platform: 2_250n });
    // No super-agent: their 10% is FinFusion's, the agent still gets 60%.
    expect(cashOutSplit(500_000n, false, env)).toEqual({ fee: 7_500n, agentShare: 4_500n, superShare: 0n, platform: 3_000n });
    // Rs 500 → 1.5% is Rs 7.50, under the floor.
    expect(cashOutSplit(50_000n, false, env)).toEqual({ fee: 1_500n, agentShare: 900n, superShare: 0n, platform: 600n });
    // Rs 1,000 → exactly the floor.
    expect(cashOutSplit(100_000n, true, env).fee).toBe(1_500n);
    for (const amount of [1n, 99_999n, 123_457n, 5_000_000n]) {
      for (const sup of [true, false]) {
        const s = cashOutSplit(amount, sup, env);
        expect(s.agentShare + s.superShare + s.platform).toBe(s.fee);
        expect(s.platform).toBeGreaterThanOrEqual(0n);
      }
    }
  });

  it('a day is a Pakistan day: midnight at UTC+5', () => {
    expect(pktDayStart(new Date('2026-11-08T18:59:59Z')).toISOString()).toBe('2026-11-07T19:00:00.000Z');
    expect(pktDayStart(new Date('2026-11-08T19:00:00Z')).toISOString()).toBe('2026-11-08T19:00:00.000Z');
    expect(pktDayStart(new Date('2026-11-08T03:00:00Z')).toISOString()).toBe('2026-11-07T19:00:00.000Z');
  });

  it('the agent sees a first name and an initial — never the whole name', () => {
    expect(maskName('Ayesha Khan')).toBe('Ayesha K.');
    expect(maskName('  muhammad   bilal  ahmed ')).toBe('muhammad A.');
    expect(maskName('Zara')).toBe('Zara');
    expect(maskName('')).toBe('FinFusion customer');
    expect(maskName(undefined)).toBe('FinFusion customer');
  });

  it('a CSV cell never starts a formula', () => {
    expect(csvCell('=SUM(A1)')).toBe("'=SUM(A1)");
    expect(csvCell('+92300')).toBe("'+92300");
    expect(csvCell('a,b')).toBe('"a,b"');
    expect(csvCell('5000.00')).toBe('5000.00');
  });
});

describe('rewards arithmetic (ADR-019 §2)', () => {
  it('cashback is a percentage with a cap', async () => {
    const { cashbackFor } = await import('../rewards/rewards.math.js');
    expect(cashbackFor(150_000n, 1000, 20_000n)).toBe(15_000n); // 10% of Rs 1,500
    expect(cashbackFor(500_000n, 1000, 20_000n)).toBe(20_000n); // capped at Rs 200
    expect(cashbackFor(5n, 1000, 20_000n)).toBe(1n); // 0.5 paisa rounds half up
  });

  it('a point per whole Rs 100; ten points are Rs 1', async () => {
    const { pointsFor } = await import('../rewards/rewards.math.js');
    expect(pointsFor(155_000n, 10_000n, 10n)).toEqual({ points: 15n, valueMinor: 150n });
    expect(pointsFor(9_999n, 10_000n, 10n)).toEqual({ points: 0n, valueMinor: 0n });
  });

  it('the inviter’s tiers: 1st–4th Rs 200, 5th–9th Rs 300, 10th on Rs 500', async () => {
    const { referralInviterReward } = await import('../rewards/rewards.math.js');
    const tiers = [20_000n, 30_000n, 50_000n];
    expect([0, 3, 4, 8, 9, 40].map((n) => referralInviterReward(n, tiers))).toEqual([20_000n, 20_000n, 30_000n, 30_000n, 50_000n, 50_000n]);
  });

  it('a Pakistan week starts on Monday at midnight PKT, with its ISO key', async () => {
    const { pktWeek, previousWeek } = await import('../rewards/rewards.math.js');
    // Sunday 8 Nov 2026, 18:59 UTC = 23:59 PKT Sunday — still week 45.
    expect(pktWeek(new Date('2026-11-08T18:59:00Z'))).toEqual({ key: '2026-W45', start: new Date('2026-11-01T19:00:00Z') });
    // 19:00 UTC Sunday is Monday 00:00 PKT — week 46.
    expect(pktWeek(new Date('2026-11-08T19:00:00Z')).key).toBe('2026-W46');
    expect(previousWeek(new Date('2026-11-01T19:00:00Z')).key).toBe('2026-W44');
    expect(pktWeek(new Date('2027-01-01T10:00:00Z')).key).toBe('2026-W53');
  });

  it('codes are read as people type them, and amounts only in rupees', async () => {
    const { normalisePromo, newReferralCode, pkrMinor } = await import('../rewards/rewards.math.js');
    expect(normalisePromo(' welcome-100 ')).toBe('WELCOME100');
    expect(normalisePromo('ab')).toBeNull();
    expect(newReferralCode()).toMatch(/^FF[A-HJ-NP-Z2-9]{6}$/);
    expect(pkrMinor('PKR', '1500.5')).toBe(150_050n);
    expect(pkrMinor('USD', '10.00')).toBe(0n);
    expect(pkrMinor('PKR', '1e3')).toBe(0n);
  });
});

describe('credit score v0 (ADR-018) and the loan schedule', () => {
  const base = {
    tier: 'tier1',
    accountAgeDays: 0,
    movements90d: 0,
    avgBalance30dMinor: 0n,
    incomeWeeks12: 0,
    loansRepaidOnTime: 0,
    lateInstallments: 0,
    openDefault: false,
    pastDefaultRepaid: false,
  };

  it('every factor has its cap, the total is clamped, and the bands are the ADR’s', async () => {
    const { scoreFrom, bandOf } = await import('../loans/credit-score.js');
    const top = scoreFrom({ ...base, tier: 'business', accountAgeDays: 400, movements90d: 500, avgBalance30dMinor: 1_000_000_000n, incomeWeeks12: 12, loansRepaidOnTime: 9 });
    // 300 + 150 + 100 + 120 + 100 + 60 + 90 = 920, clamped to 850.
    expect(top).toMatchObject({ score: 850, band: 'A', limitMinor: 2_500_000n });
    expect(scoreFrom(base)).toMatchObject({ score: 350, band: 'ineligible', limitMinor: 0n });
    expect(scoreFrom({ ...base, tier: 'tier0', accountAgeDays: 400, movements90d: 500 }).blockers).toEqual(['kyc_required']);
    const defaulted = scoreFrom({ ...base, tier: 'tier2', accountAgeDays: 400, movements90d: 500, openDefault: true });
    expect(defaulted).toMatchObject({ band: 'ineligible', blockers: ['loan_in_default'] });
    const late = scoreFrom({ ...base, tier: 'tier2', accountAgeDays: 100, lateInstallments: 2, pastDefaultRepaid: true });
    expect(late.score).toBe(300 + 100 + 100 - 40 - 100);
    expect([499, 500, 579, 580, 649, 650, 719, 720, 789, 790].map((s) => bandOf(s)[0])).toEqual(['ineligible', 'E', 'E', 'D', 'D', 'C', 'C', 'B', 'B', 'A']);
    expect([500, 580, 650, 720, 790].map((s) => bandOf(s)[1])).toEqual([100_000n, 250_000n, 500_000n, 1_000_000n, 2_500_000n]);
  });

  it('an average daily balance counts each day at its closing balance; income weeks ignore loans and your own savings', async () => {
    const { averageDailyBalance, incomeWeeks } = await import('../loans/credit-score.js');
    const from = new Date('2026-10-01T00:00:00Z');
    const to = new Date('2026-10-03T00:00:00Z');
    const st = {
      account: 'a', openingMinor: '100000', closingMinor: '300000', creditsMinor: '200000', debitsMinor: '0', count: 1, truncated: false,
      lines: [{ entryId: 'e', direction: 'CR' as const, amountMinor: '200000', type: 'p2p_transfer', metadata: {}, createdAt: '2026-10-02T12:00:00Z' }],
    };
    expect(averageDailyBalance(st, from, to)).toBe(200_000n); // (100,000 + 300,000) / 2
    const lines = [
      { entryId: '1', direction: 'CR' as const, amountMinor: '1', type: 'loan_disbursed', metadata: {}, createdAt: '2026-10-01T01:00:00Z' },
      { entryId: '2', direction: 'CR' as const, amountMinor: '1', type: 'savings_withdraw', metadata: {}, createdAt: '2026-10-09T01:00:00Z' },
      { entryId: '3', direction: 'CR' as const, amountMinor: '1', type: 'p2p_transfer', metadata: {}, createdAt: '2026-10-16T01:00:00Z' },
      { entryId: '4', direction: 'DR' as const, amountMinor: '1', type: 'p2p_transfer', metadata: {}, createdAt: '2026-10-23T01:00:00Z' },
    ];
    expect(incomeWeeks({ ...st, lines }, from, 12)).toBe(1);
  });

  it('two installments: half and half, the odd paisa on the last', async () => {
    const { splitInstallments } = await import('../loans/loans.service.js');
    expect(splitInstallments(1_000_000n, 50_000n)).toEqual([
      { principal: 500_000n, charge: 25_000n },
      { principal: 500_000n, charge: 25_000n },
    ]);
    expect(splitInstallments(100_001n, 5_001n)).toEqual([
      { principal: 50_000n, charge: 2_500n },
      { principal: 50_001n, charge: 2_501n },
    ]);
  });

  it('statements: Pakistan months, the July tax year, amounts in the asset’s places', async () => {
    const { formatMinor, taxYearOf, recentMonths, describeEntry, taxBucket } = await import('../statements/statements.math.js');
    expect(formatMinor(123_456_789n, 2)).toBe('1,234,567.89');
    expect(formatMinor(-5n, 2)).toBe('-0.05');
    expect(formatMinor(150_000_000n, 8)).toBe('1.50000000');
    expect(taxYearOf(new Date('2026-06-30T18:59:00Z'))).toBe(2025);
    expect(taxYearOf(new Date('2026-06-30T19:00:00Z'))).toBe(2026);
    expect(recentMonths(new Date('2026-01-15T00:00:00Z'), 3)).toEqual(['2026-01', '2025-12', '2025-11']);
    expect(describeEntry('p2p_transfer', 'CR')).toBe('Payment received');
    expect(describeEntry('something_new', 'DR')).toBe('Something new');
    expect(taxBucket('savings_accrual', 'CR')).toBe('Profit on savings');
  });
});

describe('the mobile-money gateway (M07 §1: agents behind MobileMoneyGateway)', () => {
  it('the sandbox adapter delivers the code through the notification service, word for word', async () => {
    const sendCashCode = vi.fn().mockResolvedValue(undefined);
    const gw = new SandboxMobileMoneyGateway({ sendCashCode } as unknown as NotifyClient);
    expect(gw.channel).toBe('sandbox-inbox');
    await gw.deliverCode({
      customerUserId: 'u-1',
      kind: 'cash_out',
      code: '482913',
      amount: '5000.00',
      fee: '75.00',
      total: '5075.00',
      agentName: 'Raza General Store',
      agentCode: 'FA123456',
      minutes: '5',
    });
    expect(sendCashCode).toHaveBeenCalledWith('u-1', 'cash_out', {
      code: '482913',
      amount: '5000.00',
      fee: '75.00',
      total: '5075.00',
      agentName: 'Raza General Store',
      agentCode: 'FA123456',
      minutes: '5',
    });
  });
});
