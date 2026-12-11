import { Inject, Injectable } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import { DomainError, ErrorCode } from '@finfusion/dto';
import { DB, type PaymentsDb } from '../db/db.module.js';
import { agentCash } from '../db/schema.js';
import { RiskService } from '../policy/risk.service.js';
import { InsightsService } from '../insights/insights.service.js';
import { KycClient } from '../clients/kyc.client.js';

export interface AgentCashOperation {
  /** The engagement service's operation id: one movement, one id, on both sides. */
  id: string;
  userId: string;
  agentId: string;
  agentName: string;
  agentCode: string;
  asset: string;
  amountMinor: bigint;
  feeMinor: bigint;
}

export interface CashOutDecision {
  id: string;
  status: string;
  usdMinor: string;
  replayed: boolean;
}

/**
 * The customer's side of cash at a FinFusion agent (P7.2, S31/S32).
 *
 * The engagement service runs the operation and posts it; this service answers
 * what only it can — **may this customer take this much cash out right now?**
 * (`RiskService`, the single gate every outgoing movement passes, ADR-010) —
 * and keeps the line in their feed. The shape is the merchant payments' one
 * (`merchant-payments.service.ts`): authorize records the row pending so it
 * counts against the limits at once, then complete or fail.
 */
@Injectable()
export class AgentCashService {
  constructor(
    @Inject(DB) private readonly handle: PaymentsDb,
    private readonly risk: RiskService,
    private readonly insights: InsightsService,
    private readonly kyc: KycClient,
  ) {}

  private get db() {
    return this.handle.db;
  }

  /**
   * A cash-out: the limits, then the row, pending. What leaves the wallet is
   * the amount and the fee together, so that is what is assessed.
   *
   * `hasStepUp: true` because the customer has just proved it is them: they
   * read the agent the one-time code the platform sent to their phone. That
   * code *is* the second factor, and asking for another at a shop counter
   * would be a step-up nobody present can complete. A first cash-out at a new
   * agent is not the push-payment risk the new-recipient step-up exists for —
   * the agent is reviewed and approved, like a verified merchant.
   */
  async authorizeCashOut(op: AgentCashOperation): Promise<CashOutDecision> {
    const [existing] = await this.db.select().from(agentCash).where(eq(agentCash.id, op.id)).limit(1);
    if (existing) return this.replay(existing, op, 'cash_out');
    const tier = await this.kyc.tierOf(op.userId);
    const decision = await this.risk.assess({
      senderId: op.userId,
      tier,
      recipientId: op.agentId,
      asset: op.asset,
      amountMinor: op.amountMinor + op.feeMinor,
      hasStepUp: true,
      channel: 'agent',
      kind: 'agent_cash',
    });
    const [row] = await this.db
      .insert(agentCash)
      .values({ ...this.values(op, 'cash_out'), usdMinor: decision.usdMinor.toString() })
      .onConflictDoNothing()
      .returning();
    if (!row) return this.authorizeCashOut(op);
    return { id: row.id, status: row.status, usdMinor: row.usdMinor, replayed: false };
  }

  /** A cash-in, recorded once the ledger has moved — money arriving, so no limits to check. */
  async recordCashIn(op: AgentCashOperation & { entryId: string }) {
    if (op.feeMinor !== 0n) throw new DomainError(ErrorCode.VALIDATION_ERROR, 'A cash-in has no fee (ADR-019 §2)');
    const now = new Date();
    const rows = await this.db
      .insert(agentCash)
      .values({ ...this.values(op, 'cash_in'), status: 'completed', entryId: op.entryId, completedAt: now })
      .onConflictDoNothing()
      .returning({ id: agentCash.id });
    if (rows.length === 0) {
      const [existing] = await this.db.select().from(agentCash).where(eq(agentCash.id, op.id)).limit(1);
      if (existing) this.assertSame(existing, op, 'cash_in');
      return { id: op.id, stored: false };
    }
    await this.insights.categorizeById(op.userId, op.id);
    return { id: op.id, stored: true };
  }

  async complete(id: string, entryId: string) {
    const [row] = await this.db
      .update(agentCash)
      .set({ status: 'completed', entryId, completedAt: new Date(), updatedAt: new Date() })
      .where(and(eq(agentCash.id, id), eq(agentCash.status, 'pending')))
      .returning();
    if (!row) return this.settledAs(id, 'completed');
    await this.insights.categorizeById(row.userId, row.id);
    return { id, status: row.status };
  }

  /** It did not happen: it stops counting against the customer's limits. */
  async fail(id: string, reason: string) {
    const [row] = await this.db
      .update(agentCash)
      .set({ status: 'failed', failureReason: reason.slice(0, 300), updatedAt: new Date() })
      .where(and(eq(agentCash.id, id), eq(agentCash.status, 'pending')))
      .returning();
    if (row) return { id, status: row.status };
    return this.settledAs(id, 'failed');
  }

  private values(op: AgentCashOperation, kind: 'cash_in' | 'cash_out') {
    return {
      id: op.id,
      userId: op.userId,
      kind,
      agentId: op.agentId,
      agentName: op.agentName,
      agentCode: op.agentCode,
      asset: op.asset,
      amountMinor: op.amountMinor.toString(),
      feeMinor: op.feeMinor.toString(),
    };
  }

  private replay(existing: typeof agentCash.$inferSelect, op: AgentCashOperation, kind: 'cash_in' | 'cash_out'): CashOutDecision {
    this.assertSame(existing, op, kind);
    if (existing.status === 'failed') throw new DomainError(ErrorCode.CONFLICT, `This cash-out already failed: ${existing.failureReason}`);
    return { id: existing.id, status: existing.status, usdMinor: existing.usdMinor, replayed: true };
  }

  private assertSame(existing: typeof agentCash.$inferSelect, op: AgentCashOperation, kind: 'cash_in' | 'cash_out') {
    if (existing.userId !== op.userId || existing.kind !== kind || existing.amountMinor !== op.amountMinor.toString()) {
      throw new DomainError(ErrorCode.IDEMPOTENCY_CONFLICT, 'This operation id belongs to a different operation.');
    }
  }

  private async settledAs(id: string, wanted: 'completed' | 'failed') {
    const [row] = await this.db.select().from(agentCash).where(eq(agentCash.id, id)).limit(1);
    if (!row) throw new DomainError(ErrorCode.NOT_FOUND, 'Agent cash operation not found');
    if (row.status !== wanted) throw new DomainError(ErrorCode.CONFLICT, `This operation is already ${row.status}.`);
    return { id, status: row.status };
  }
}
