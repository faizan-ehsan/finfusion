import { coa, type AccountRef } from './accounts.js';
import type { LedgerEntryInput, LedgerPosting } from './entry.js';

/**
 * Agents and engagement posting schemes S31–S42 (M07), specified with worked
 * numbers in `docs/posting-schemes.md` §3g — written in P7.0, before the
 * engagement service existed — and decided in ADR-019.
 *
 * As with the merchant templates, these take amounts and do not compute them:
 * the commission, the fee split, a reward's size and an installment's parts are
 * decisions that live in the engagement service beside the rows they come from.
 * What lives here is the shape of each movement and the checks that make a
 * malformed one impossible to post.
 */

/** Stable keys, derived from the row, so a replay can never post twice. */
export const engagementIdem = {
  cashIn: (agentTxId: string) => `agent-cashin:${agentTxId}`,
  cashOut: (agentTxId: string) => `agent-cashout:${agentTxId}`,
  floatTopUp: (topUpId: string) => `agent-float-topup:${topUpId}`,
  floatTransfer: (transferId: string) => `agent-float-transfer:${transferId}`,
  settle: (settlementId: string) => `agent-settle:${settlementId}`,
  reward: (grantId: string) => `reward-grant:${grantId}`,
  pointsEarn: (pointsTxId: string) => `points-earn:${pointsTxId}`,
  pointsRedeem: (pointsTxId: string) => `points-redeem:${pointsTxId}`,
  loanDisburse: (loanId: string) => `loan-disburse:${loanId}`,
  loanRepay: (repaymentId: string) => `loan-repay:${repaymentId}`,
  loanWriteOff: (loanId: string) => `loan-writeoff:${loanId}`,
};

/** Agent cash is local currency only (ADR-019 §2). */
export const AGENT_ASSET = 'PKR';
const AGENT_FEE_DOMAIN = 'AGENT';
const LOAN_FEE_DOMAIN = 'LOAN';
/** The campaign that loyalty points are booked to (S37). */
export const LOYALTY_CAMPAIGN = 'LOYALTY';

function legs(...candidates: Array<[AccountRef, 'DR' | 'CR', bigint]>): LedgerPosting[] {
  return candidates
    .filter(([, , amount]) => {
      if (amount < 0n) throw new Error('engagement template: a leg cannot be negative');
      return amount > 0n;
    })
    .map(([account, direction, amountMinor]) => ({ account, direction, amountMinor }));
}

function positive(name: string, amount: bigint): void {
  if (amount <= 0n) throw new Error(`${name}: amount must be positive`);
}

export const engagementTemplates = {
  /** S31 — cash-in: the agent's float pays the customer; FinFusion pays the agent's commission. */
  cashIn(input: { agentTxId: string; agentId: string; customerId: string; amountMinor: bigint; commissionMinor: bigint }): LedgerEntryInput {
    positive('cash-in', input.amountMinor);
    if (input.commissionMinor < 0n) throw new Error('cash-in: commission cannot be negative');
    return {
      type: 'agent_cash_in',
      idempotencyKey: engagementIdem.cashIn(input.agentTxId),
      metadata: {
        agentTxId: input.agentTxId,
        agentId: input.agentId,
        customerId: input.customerId,
        amountMinor: input.amountMinor.toString(),
        commissionMinor: input.commissionMinor.toString(),
      },
      postings: legs(
        [coa.agent(input.agentId, AGENT_ASSET, 'FLOAT'), 'DR', input.amountMinor],
        [coa.user(input.customerId, AGENT_ASSET, 'AVAILABLE'), 'CR', input.amountMinor],
        [coa.agentCommissionExpense(AGENT_ASSET), 'DR', input.commissionMinor],
        [coa.agent(input.agentId, AGENT_ASSET, 'COMMISSION'), 'CR', input.commissionMinor],
      ),
    };
  },

  /**
   * S32 — cash-out: the customer pays the amount plus the fee; the float is
   * refilled by the amount and the fee is split three ways.
   */
  cashOut(input: {
    agentTxId: string;
    agentId: string;
    customerId: string;
    amountMinor: bigint;
    feeMinor: bigint;
    agentShareMinor: bigint;
    /** The super-agent and their share; omitted when the agent has none. */
    superAgent?: { agentId: string; shareMinor: bigint };
  }): LedgerEntryInput {
    positive('cash-out', input.amountMinor);
    const superShare = input.superAgent?.shareMinor ?? 0n;
    const platform = input.feeMinor - input.agentShareMinor - superShare;
    if (input.feeMinor < 0n || input.agentShareMinor < 0n || superShare < 0n) throw new Error('cash-out: fee and shares cannot be negative');
    if (platform < 0n) throw new Error('cash-out: the shares exceed the fee');
    if (input.superAgent && input.superAgent.agentId === input.agentId) throw new Error('cash-out: an agent is not their own super-agent');
    return {
      type: 'agent_cash_out',
      idempotencyKey: engagementIdem.cashOut(input.agentTxId),
      metadata: {
        agentTxId: input.agentTxId,
        agentId: input.agentId,
        customerId: input.customerId,
        amountMinor: input.amountMinor.toString(),
        feeMinor: input.feeMinor.toString(),
        agentShareMinor: input.agentShareMinor.toString(),
        superAgentId: input.superAgent?.agentId ?? null,
        superAgentShareMinor: superShare.toString(),
      },
      postings: legs(
        [coa.user(input.customerId, AGENT_ASSET, 'AVAILABLE'), 'DR', input.amountMinor + input.feeMinor],
        [coa.agent(input.agentId, AGENT_ASSET, 'FLOAT'), 'CR', input.amountMinor],
        [coa.agent(input.agentId, AGENT_ASSET, 'COMMISSION'), 'CR', input.agentShareMinor],
        ...(input.superAgent
          ? ([[coa.agent(input.superAgent.agentId, AGENT_ASSET, 'COMMISSION'), 'CR', superShare]] as Array<[AccountRef, 'DR' | 'CR', bigint]>)
          : []),
        [coa.fees(AGENT_FEE_DOMAIN, AGENT_ASSET), 'CR', platform],
      ),
    };
  },

  /** S33 — float top-up from the agent owner's own wallet. */
  floatTopUp(input: { topUpId: string; agentId: string; ownerId: string; amountMinor: bigint }): LedgerEntryInput {
    positive('float top-up', input.amountMinor);
    return {
      type: 'agent_float_topup',
      idempotencyKey: engagementIdem.floatTopUp(input.topUpId),
      metadata: { topUpId: input.topUpId, agentId: input.agentId, ownerId: input.ownerId, amountMinor: input.amountMinor.toString() },
      postings: legs(
        [coa.user(input.ownerId, AGENT_ASSET, 'AVAILABLE'), 'DR', input.amountMinor],
        [coa.agent(input.agentId, AGENT_ASSET, 'FLOAT'), 'CR', input.amountMinor],
      ),
    };
  },

  /** S34 — float moved between a super-agent and one of their sub-agents (either way). */
  floatTransfer(input: { transferId: string; fromAgentId: string; toAgentId: string; amountMinor: bigint }): LedgerEntryInput {
    positive('float transfer', input.amountMinor);
    if (input.fromAgentId === input.toAgentId) throw new Error('float transfer: from and to are the same agent');
    return {
      type: 'agent_float_transfer',
      idempotencyKey: engagementIdem.floatTransfer(input.transferId),
      metadata: {
        transferId: input.transferId,
        fromAgentId: input.fromAgentId,
        toAgentId: input.toAgentId,
        amountMinor: input.amountMinor.toString(),
      },
      postings: legs(
        [coa.agent(input.fromAgentId, AGENT_ASSET, 'FLOAT'), 'DR', input.amountMinor],
        [coa.agent(input.toAgentId, AGENT_ASSET, 'FLOAT'), 'CR', input.amountMinor],
      ),
    };
  },

  /** S35 — settlement: commission (and any float the agent returns) to the owner's wallet. */
  settle(input: { settlementId: string; agentId: string; ownerId: string; commissionMinor: bigint; floatMinor: bigint }): LedgerEntryInput {
    const total = input.commissionMinor + input.floatMinor;
    positive('agent settlement', total);
    return {
      type: 'agent_settlement',
      idempotencyKey: engagementIdem.settle(input.settlementId),
      metadata: {
        settlementId: input.settlementId,
        agentId: input.agentId,
        ownerId: input.ownerId,
        commissionMinor: input.commissionMinor.toString(),
        floatMinor: input.floatMinor.toString(),
      },
      postings: legs(
        [coa.agent(input.agentId, AGENT_ASSET, 'COMMISSION'), 'DR', input.commissionMinor],
        [coa.agent(input.agentId, AGENT_ASSET, 'FLOAT'), 'DR', input.floatMinor],
        [coa.user(input.ownerId, AGENT_ASSET, 'AVAILABLE'), 'CR', total],
      ),
    };
  },

  /** S36 — a reward paid in money: cashback, referral, promo or a mission's cash prize. */
  reward(input: { grantId: string; campaign: string; userId: string; asset: string; amountMinor: bigint; kind: string }): LedgerEntryInput {
    positive('reward', input.amountMinor);
    return {
      type: 'reward_grant',
      idempotencyKey: engagementIdem.reward(input.grantId),
      metadata: {
        grantId: input.grantId,
        campaign: input.campaign,
        kind: input.kind,
        userId: input.userId,
        amountMinor: input.amountMinor.toString(),
      },
      postings: legs(
        [coa.rewards(input.campaign, input.asset), 'DR', input.amountMinor],
        [coa.user(input.userId, input.asset, 'AVAILABLE'), 'CR', input.amountMinor],
      ),
    };
  },

  /** S37 — loyalty points earned: their money value becomes a liability. */
  pointsEarned(input: { pointsTxId: string; userId: string; points: bigint; valueMinor: bigint }): LedgerEntryInput {
    positive('points earned', input.valueMinor);
    return {
      type: 'loyalty_points_earned',
      idempotencyKey: engagementIdem.pointsEarn(input.pointsTxId),
      metadata: { pointsTxId: input.pointsTxId, userId: input.userId, points: input.points.toString(), valueMinor: input.valueMinor.toString() },
      postings: legs(
        [coa.rewards(LOYALTY_CAMPAIGN, AGENT_ASSET), 'DR', input.valueMinor],
        [coa.loyaltyPoints(AGENT_ASSET), 'CR', input.valueMinor],
      ),
    };
  },

  /** S38 — loyalty points redeemed for money. */
  pointsRedeemed(input: { pointsTxId: string; userId: string; points: bigint; valueMinor: bigint }): LedgerEntryInput {
    positive('points redeemed', input.valueMinor);
    return {
      type: 'loyalty_points_redeemed',
      idempotencyKey: engagementIdem.pointsRedeem(input.pointsTxId),
      metadata: { pointsTxId: input.pointsTxId, userId: input.userId, points: input.points.toString(), valueMinor: input.valueMinor.toString() },
      postings: legs(
        [coa.loyaltyPoints(AGENT_ASSET), 'DR', input.valueMinor],
        [coa.user(input.userId, AGENT_ASSET, 'AVAILABLE'), 'CR', input.valueMinor],
      ),
    };
  },

  /** S39 — a nano-loan paid out: principal becomes a receivable. */
  loanDisbursed(input: { loanId: string; userId: string; principalMinor: bigint }): LedgerEntryInput {
    positive('loan disbursement', input.principalMinor);
    return {
      type: 'loan_disbursed',
      idempotencyKey: engagementIdem.loanDisburse(input.loanId),
      metadata: { loanId: input.loanId, userId: input.userId, principalMinor: input.principalMinor.toString() },
      postings: legs(
        [coa.loansReceivable(AGENT_ASSET), 'DR', input.principalMinor],
        [coa.user(input.userId, AGENT_ASSET, 'AVAILABLE'), 'CR', input.principalMinor],
      ),
    };
  },

  /**
   * S40 / S42 — a repayment. Principal goes to the receivable, or — after the
   * loan was written off — back to the loss account; the charge and any late
   * fee are income when collected.
   */
  loanRepaid(input: {
    repaymentId: string;
    loanId: string;
    userId: string;
    principalMinor: bigint;
    chargeMinor: bigint;
    lateFeeMinor: bigint;
    writtenOff: boolean;
  }): LedgerEntryInput {
    const total = input.principalMinor + input.chargeMinor + input.lateFeeMinor;
    positive('loan repayment', total);
    if (input.principalMinor < 0n || input.chargeMinor < 0n || input.lateFeeMinor < 0n) throw new Error('loan repayment: parts cannot be negative');
    const principalTo = input.writtenOff ? coa.losses('LOANS', AGENT_ASSET) : coa.loansReceivable(AGENT_ASSET);
    return {
      type: input.writtenOff ? 'loan_recovered' : 'loan_repaid',
      idempotencyKey: engagementIdem.loanRepay(input.repaymentId),
      metadata: {
        repaymentId: input.repaymentId,
        loanId: input.loanId,
        userId: input.userId,
        principalMinor: input.principalMinor.toString(),
        chargeMinor: input.chargeMinor.toString(),
        lateFeeMinor: input.lateFeeMinor.toString(),
      },
      postings: legs(
        [coa.user(input.userId, AGENT_ASSET, 'AVAILABLE'), 'DR', total],
        [principalTo, 'CR', input.principalMinor],
        [coa.fees(LOAN_FEE_DOMAIN, AGENT_ASSET), 'CR', input.chargeMinor + input.lateFeeMinor],
      ),
    };
  },

  /** S41 — default: the remaining principal is written off. */
  loanWrittenOff(input: { loanId: string; userId: string; principalMinor: bigint }): LedgerEntryInput {
    positive('loan write-off', input.principalMinor);
    return {
      type: 'loan_written_off',
      idempotencyKey: engagementIdem.loanWriteOff(input.loanId),
      metadata: { loanId: input.loanId, userId: input.userId, principalMinor: input.principalMinor.toString() },
      postings: legs(
        [coa.losses('LOANS', AGENT_ASSET), 'DR', input.principalMinor],
        [coa.loansReceivable(AGENT_ASSET), 'CR', input.principalMinor],
      ),
    };
  },
};
