import { Topics } from '@finfusion/events';
import { AGENT_ASSET } from '@finfusion/ledger-kit';
import type { AgentRow, AgentTxRow } from '../db/schema.js';
import type { Executor } from '../db/executor.js';
import { enqueueEvent } from '../events/outbox.js';
import { toRupees } from '../common/money.js';

/**
 * The completion events of a cash operation and a settlement, written in the
 * transaction that marks the row posted — by the request path and by the job
 * that finishes an operation an outage interrupted, so both write the same
 * event. A separate file so `AgentsService` (the job's path) and `CashService`
 * (the request path) share it without importing each other.
 */
export async function enqueueCashCompleted(exec: Executor, agent: AgentRow, posted: AgentTxRow): Promise<void> {
  if (posted.kind !== 'cash_in' && posted.kind !== 'cash_out') return;
  await enqueueEvent(exec, posted.kind === 'cash_in' ? Topics.agent.cashInCompleted : Topics.agent.cashOutCompleted, posted.id, {
    agentTxId: posted.id,
    agentId: agent.id,
    agentCode: agent.agentCode,
    agentName: agent.businessName ?? agent.agentCode,
    ownerUserId: agent.ownerUserId,
    customerUserId: posted.customerUserId!,
    asset: AGENT_ASSET,
    amount: toRupees(posted.amountMinor),
    fee: toRupees(posted.feeMinor),
    commission: toRupees(posted.commissionMinor),
    entryId: posted.entryId!,
  });
}

export async function enqueueSettled(exec: Executor, agent: AgentRow, posted: AgentTxRow): Promise<void> {
  if (posted.kind !== 'settlement') return;
  const commission = BigInt(posted.commissionMinor);
  const total = BigInt(posted.amountMinor);
  await enqueueEvent(exec, Topics.agent.settled, posted.id, {
    settlementId: posted.id,
    agentId: agent.id,
    agentCode: agent.agentCode,
    ownerUserId: agent.ownerUserId,
    asset: AGENT_ASSET,
    commission: toRupees(commission),
    float: toRupees(total - commission),
    total: toRupees(total),
    entryId: posted.entryId!,
  });
}
