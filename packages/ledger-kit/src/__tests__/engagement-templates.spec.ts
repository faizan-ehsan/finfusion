import { describe, expect, it } from 'vitest';
import {
  assertBalanced,
  coa,
  engagementIdem,
  engagementTemplates,
  parseAccountCode,
  type LedgerEntryInput,
} from '../index.js';

/**
 * The agents and engagement schemes S31–S42, checked against the worked
 * numbers in `docs/posting-schemes.md` §3g — to the paisa, leg by leg.
 *
 * §3g was written before these templates and before the engagement service,
 * so this file is the proof that the code describes the money the document
 * describes.
 */

const A = 'a1';
const S = 's1';
const C = '11111111-1111-4111-8111-111111111111';
const OWNER = '22222222-2222-4222-8222-222222222222';

function legsOf(entry: LedgerEntryInput): Record<string, string> {
  const out: Record<string, string> = {};
  for (const p of entry.postings) out[p.account.code] = `${p.direction} ${p.amountMinor}`;
  return out;
}

const float = (a = A) => coa.agent(a, 'PKR', 'FLOAT').code;
const commission = (a = A) => coa.agent(a, 'PKR', 'COMMISSION').code;
const customer = coa.user(C, 'PKR', 'AVAILABLE').code;
const owner = coa.user(OWNER, 'PKR', 'AVAILABLE').code;

describe('§3g worked numbers', () => {
  it('S31 — Rs 5,000 cash-in pays the customer from the float, and the agent Rs 25', () => {
    const e = engagementTemplates.cashIn({ agentTxId: 't1', agentId: A, customerId: C, amountMinor: 500_000n, commissionMinor: 2_500n });
    expect(legsOf(e)).toEqual({
      [float()]: 'DR 500000',
      [customer]: 'CR 500000',
      'EXPENSE:SYSTEM:AGENT_COMMISSION:PKR': 'DR 2500',
      [commission()]: 'CR 2500',
    });
    expect(e.idempotencyKey).toBe(engagementIdem.cashIn('t1'));
    assertBalanced(e);
  });

  it('S32 — Rs 5,000 cash-out: Rs 75 fee split 45 / 7.50 / 22.50', () => {
    const e = engagementTemplates.cashOut({
      agentTxId: 't2',
      agentId: A,
      customerId: C,
      amountMinor: 500_000n,
      feeMinor: 7_500n,
      agentShareMinor: 4_500n,
      superAgent: { agentId: S, shareMinor: 750n },
    });
    expect(legsOf(e)).toEqual({
      [customer]: 'DR 507500',
      [float()]: 'CR 500000',
      [commission()]: 'CR 4500',
      [commission(S)]: 'CR 750',
      'INCOME:SYSTEM:FEES:AGENT:PKR': 'CR 2250',
    });
    assertBalanced(e);
  });

  it('S32 — with no super-agent, their 10% stays with FinFusion', () => {
    const e = engagementTemplates.cashOut({ agentTxId: 't3', agentId: A, customerId: C, amountMinor: 500_000n, feeMinor: 7_500n, agentShareMinor: 4_500n });
    expect(legsOf(e)['INCOME:SYSTEM:FEES:AGENT:PKR']).toBe('CR 3000');
    expect(Object.keys(legsOf(e))).not.toContain(commission(S));
    assertBalanced(e);
  });

  it('S33 — float top-up from the owner’s wallet', () => {
    const e = engagementTemplates.floatTopUp({ topUpId: 'u1', agentId: A, ownerId: OWNER, amountMinor: 10_000_000n });
    expect(legsOf(e)).toEqual({ [owner]: 'DR 10000000', [float()]: 'CR 10000000' });
  });

  it('S34 — super-agent to sub-agent', () => {
    const e = engagementTemplates.floatTransfer({ transferId: 'f1', fromAgentId: S, toAgentId: A, amountMinor: 2_000_000n });
    expect(legsOf(e)).toEqual({ [float(S)]: 'DR 2000000', [float()]: 'CR 2000000' });
  });

  it('S35 — settlement: Rs 70 commission and Rs 10,000 of float to the owner', () => {
    const e = engagementTemplates.settle({ settlementId: 'st1', agentId: A, ownerId: OWNER, commissionMinor: 7_000n, floatMinor: 1_000_000n });
    expect(legsOf(e)).toEqual({ [commission()]: 'DR 7000', [float()]: 'DR 1000000', [owner]: 'CR 1007000' });
  });

  it('S36 — 10% cashback on a Rs 1,500 bill', () => {
    const e = engagementTemplates.reward({ grantId: 'g1', campaign: 'BILLS10', userId: C, asset: 'PKR', amountMinor: 15_000n, kind: 'cashback' });
    expect(legsOf(e)).toEqual({ 'EXPENSE:SYSTEM:REWARDS:BILLS10:PKR': 'DR 15000', [customer]: 'CR 15000' });
  });

  it('S37 / S38 — 15 points earned are worth Rs 1.50; 500 redeemed are Rs 50', () => {
    const earn = engagementTemplates.pointsEarned({ pointsTxId: 'p1', userId: C, points: 15n, valueMinor: 150n });
    expect(legsOf(earn)).toEqual({ 'EXPENSE:SYSTEM:REWARDS:LOYALTY:PKR': 'DR 150', 'LIABILITY:SYSTEM:LOYALTY_POINTS:PKR': 'CR 150' });
    const redeem = engagementTemplates.pointsRedeemed({ pointsTxId: 'p2', userId: C, points: 500n, valueMinor: 5_000n });
    expect(legsOf(redeem)).toEqual({ 'LIABILITY:SYSTEM:LOYALTY_POINTS:PKR': 'DR 5000', [customer]: 'CR 5000' });
  });

  it('S39–S42 — a Rs 10,000 loan: disbursed, one installment repaid late, the rest written off, then recovered', () => {
    const out = engagementTemplates.loanDisbursed({ loanId: 'l1', userId: C, principalMinor: 1_000_000n });
    expect(legsOf(out)).toEqual({ 'ASSET:SYSTEM:LOANS_RECEIVABLE:PKR': 'DR 1000000', [customer]: 'CR 1000000' });

    const late = engagementTemplates.loanRepaid({
      repaymentId: 'r1', loanId: 'l1', userId: C, principalMinor: 500_000n, chargeMinor: 25_000n, lateFeeMinor: 10_000n, writtenOff: false,
    });
    expect(legsOf(late)).toEqual({
      [customer]: 'DR 535000',
      'ASSET:SYSTEM:LOANS_RECEIVABLE:PKR': 'CR 500000',
      'INCOME:SYSTEM:FEES:LOAN:PKR': 'CR 35000',
    });

    const off = engagementTemplates.loanWrittenOff({ loanId: 'l1', userId: C, principalMinor: 500_000n });
    expect(legsOf(off)).toEqual({ 'EXPENSE:SYSTEM:LOSSES:LOANS:PKR': 'DR 500000', 'ASSET:SYSTEM:LOANS_RECEIVABLE:PKR': 'CR 500000' });

    const back = engagementTemplates.loanRepaid({
      repaymentId: 'r2', loanId: 'l1', userId: C, principalMinor: 500_000n, chargeMinor: 25_000n, lateFeeMinor: 10_000n, writtenOff: true,
    });
    expect(back.type).toBe('loan_recovered');
    expect(legsOf(back)).toEqual({
      [customer]: 'DR 535000',
      'EXPENSE:SYSTEM:LOSSES:LOANS:PKR': 'CR 500000',
      'INCOME:SYSTEM:FEES:LOAN:PKR': 'CR 35000',
    });
    for (const e of [out, late, off, back]) assertBalanced(e);
  });
});

describe('what the templates refuse', () => {
  it('a fee split that does not add up, or an agent who is their own super-agent', () => {
    expect(() =>
      engagementTemplates.cashOut({ agentTxId: 'x', agentId: A, customerId: C, amountMinor: 100n, feeMinor: 10n, agentShareMinor: 9n, superAgent: { agentId: S, shareMinor: 2n } }),
    ).toThrow(/exceed the fee/);
    expect(() =>
      engagementTemplates.cashOut({ agentTxId: 'x', agentId: A, customerId: C, amountMinor: 100n, feeMinor: 10n, agentShareMinor: 6n, superAgent: { agentId: A, shareMinor: 1n } }),
    ).toThrow(/own super-agent/);
  });

  it('zero or negative amounts, a float moved to itself, an empty settlement', () => {
    expect(() => engagementTemplates.cashIn({ agentTxId: 'x', agentId: A, customerId: C, amountMinor: 0n, commissionMinor: 0n })).toThrow(/positive/);
    expect(() => engagementTemplates.floatTransfer({ transferId: 'x', fromAgentId: A, toAgentId: A, amountMinor: 1n })).toThrow(/same agent/);
    expect(() => engagementTemplates.settle({ settlementId: 'x', agentId: A, ownerId: OWNER, commissionMinor: 0n, floatMinor: 0n })).toThrow(/positive/);
  });

  it('a campaign code that would break the account grammar', () => {
    expect(() => coa.rewards('bills:10', 'PKR')).toThrow(/campaign code/);
    expect(() => coa.agent('a:1', 'PKR', 'FLOAT')).toThrow(/invalid agent id/);
  });

  it('a zero commission leg is omitted, not posted as zero (I2)', () => {
    const e = engagementTemplates.cashIn({ agentTxId: 'x', agentId: A, customerId: C, amountMinor: 100n, commissionMinor: 0n });
    expect(e.postings).toHaveLength(2);
  });
});

describe('the account grammar on the posting write path', () => {
  it('parses an agent account exactly, and refuses anything near it', () => {
    expect(parseAccountCode('LIABILITY:AGENT:a1:PKR:FLOAT')).toEqual({ code: 'LIABILITY:AGENT:a1:PKR:FLOAT', type: 'LIABILITY', ownerRef: 'a1', asset: 'PKR' });
    expect(parseAccountCode('LIABILITY:AGENT:a1:PKR:COMMISSION').asset).toBe('PKR');
    expect(() => parseAccountCode('LIABILITY:AGENT:a1:PKR:CASH')).toThrow(/unknown agent sub-account/);
    expect(() => parseAccountCode('ASSET:AGENT:a1:PKR:FLOAT')).toThrow(/liabilities/);
    expect(() => parseAccountCode('LIABILITY:AGENT:a1:PKR:FLOAT:x')).toThrow(/five segments|LIABILITY:AGENT/);
  });

  it('parses the new system accounts with their asset last', () => {
    for (const code of [
      'EXPENSE:SYSTEM:AGENT_COMMISSION:PKR',
      'INCOME:SYSTEM:FEES:AGENT:PKR',
      'EXPENSE:SYSTEM:REWARDS:BILLS10:PKR',
      'LIABILITY:SYSTEM:LOYALTY_POINTS:PKR',
      'ASSET:SYSTEM:LOANS_RECEIVABLE:PKR',
      'EXPENSE:SYSTEM:LOSSES:LOANS:PKR',
    ]) {
      expect(parseAccountCode(code).asset).toBe('PKR');
    }
  });
});
