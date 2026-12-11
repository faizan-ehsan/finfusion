import { Inject, Injectable, Logger } from '@nestjs/common';
import { and, eq, inArray, isNotNull, lte, or, sql } from 'drizzle-orm';
import { DomainError, ErrorCode, parseLimit } from '@finfusion/dto';
import { Topics } from '@finfusion/events';
import { coa, merchantTemplates } from '@finfusion/ledger-kit';
import { DB, type MerchantDb } from '../db/db.module.js';
import { merchants, withdrawals } from '../db/schema.js';
import type { MerchantRow } from '../access/merchant-access.service.js';
import { MoneyClient } from '../clients/money.client.js';
import { PaymentsClient } from '../clients/payments.client.js';
import { MerchantMetrics } from '../metrics/merchant.metrics.js';
import { audit } from '../audit/audit.js';
import { enqueueEvent } from '../events/outbox.js';
import { keysetOrder, keysetPage, keysetWhere, major, parseAmount, recordMerchantEvent, where } from '../acquiring/common.js';
import { checkAsset, type Scope } from './settlement.service.js';
import { withdrawalView, type WithdrawalRow } from './views.js';

const RETRY_BASE_MS = 5_000;
const RETRY_MAX_MS = 10 * 60_000;

/**
 * Withdrawals (S29; screen #25 "withdraw to wallet").
 *
 * ## Only the owner, only to their own wallet, only live money
 *
 * `balance:withdraw` is the owner's alone (rbac.ts says why), the destination
 * is always the owner's own FinFusion wallet — a payout to a bank is then the
 * owner's ordinary wallet payout, one rail for money leaving the platform —
 * and it is step-up confirmed like every other outgoing movement. A test
 * balance is not money, so there is nothing to withdraw in test mode.
 *
 * ## What can be withdrawn
 *
 * Available (`SETTLED`), less what the business owes from lost disputes, less
 * withdrawals already in flight. Debts are repaid by the next settlements
 * (S23) before anything else is paid out; letting the owner withdraw the money
 * that would have repaid them would turn "recovered from the next settlement"
 * into "never recovered". The decision is taken under a lock on the business,
 * so two withdrawals at once cannot both spend the same headroom — and the
 * ledger's I4 guard refuses an overdraft regardless.
 *
 * ## The owner's feed
 *
 * The money arrives in the owner's wallet, so it belongs in their activity:
 * payments is told once S29 has posted, and the job tells it again until it
 * has heard.
 */
@Injectable()
export class WithdrawalsService {
  private readonly logger = new Logger(WithdrawalsService.name);

  constructor(
    @Inject(DB) private readonly handle: MerchantDb,
    private readonly money: MoneyClient,
    private readonly paymentsApi: PaymentsClient,
    private readonly metrics: MerchantMetrics,
  ) {}

  private get db() {
    return this.handle.db;
  }

  async create(merchant: MerchantRow, actor: { userId: string; stepUp: boolean }, input: { asset?: unknown; amount?: unknown }) {
    if (!merchant.liveEnabledAt) {
      throw new DomainError(ErrorCode.CONFLICT, 'Withdrawals move live money, and this business is not live yet. Finish verification first.', [
        { issue: 'live_not_enabled' },
      ]);
    }
    if (!actor.stepUp) {
      throw new DomainError(ErrorCode.STEP_UP_REQUIRED, 'Confirm it is you before withdrawing.');
    }
    const asset = checkAsset(input.asset);
    const scale = await this.money.assetScale(asset);
    const amount = parseAmount(input.amount, scale);
    if (amount <= 0n) {
      throw new DomainError(ErrorCode.VALIDATION_ERROR, 'amount must be more than zero', [{ field: 'amount', issue: 'not_positive' }]);
    }

    const w = await this.db.transaction(async (tx) => {
      // One withdrawal decision at a time per business.
      await tx.select({ id: merchants.id }).from(merchants).where(eq(merchants.id, merchant.id)).for('update');
      const available = await this.money.balance(coa.merchant(merchant.id, asset, 'SETTLED').code);
      const [held] = (await tx.execute(sql`
        SELECT
          (SELECT COALESCE(sum(amount_minor - recovered_minor), 0) FROM merchant.merchant_debts
            WHERE merchant_id = ${merchant.id} AND mode = 'live' AND asset = ${asset} AND recovered_at IS NULL) AS owed,
          (SELECT COALESCE(sum(amount_minor), 0) FROM merchant.withdrawals
            WHERE merchant_id = ${merchant.id} AND mode = 'live' AND asset = ${asset} AND status = 'processing') AS withdrawing,
          -- Dispute money planned against SETTLED and not yet posted (P6.8): a
          -- freeze, or a lost dispute's fee. Withdrawing it first would turn the
          -- freeze into a shortfall the business then owes.
          (SELECT COALESCE(sum(CASE WHEN money_state = 'freezing' THEN frozen_settled_minor ELSE 0 END
                             + CASE WHEN money_state = 'repaying' AND fee_entry_id IS NULL THEN fee_paid_minor ELSE 0 END), 0)
            FROM merchant.disputes
            WHERE merchant_id = ${merchant.id} AND mode = 'live' AND asset = ${asset} AND money_state IN ('freezing', 'repaying')) AS disputing
      `)) as unknown as Array<{ owed: string; withdrawing: string; disputing: string }>;
      const owed = BigInt(held.owed);
      const withdrawable = available - owed - BigInt(held.withdrawing) - BigInt(held.disputing);
      if (amount > withdrawable) {
        const most = withdrawable > 0n ? withdrawable : 0n;
        const why =
          owed > 0n
            ? ` ${major(owed, scale)} ${asset} is held to repay what the business owes from lost disputes; the next settlements repay it.`
            : '';
        throw new DomainError(ErrorCode.INSUFFICIENT_FUNDS, `You can withdraw at most ${major(most, scale)} ${asset} now.${why}`, [
          { field: 'amount', issue: 'exceeds_withdrawable' },
        ]);
      }
      const [row] = await tx
        .insert(withdrawals)
        .values({
          merchantId: merchant.id,
          mode: 'live',
          asset,
          amountMinor: amount.toString(),
          ownerUserId: merchant.ownerUserId,
          requestedBy: actor.userId,
          nextAttemptAt: new Date(),
        })
        .returning();
      await audit(tx, merchant.id, { kind: 'user', id: actor.userId }, 'withdrawal.requested', row.id, {
        asset,
        amount: major(amount, scale),
      });
      return row;
    });

    const out = await this.run(w, merchant);
    if (out.status === 'failed') {
      throw new DomainError(
        out.failureCode === 'insufficient_balance' ? ErrorCode.INSUFFICIENT_FUNDS : ErrorCode.INTERNAL,
        out.failureMessage ?? 'This withdrawal could not be made.',
        [{ issue: out.failureCode ?? 'failed' }],
      );
    }
    return withdrawalView(out, scale);
  }

  /** S29, then the owner's feed — each step resumable by the job. */
  private async run(w: WithdrawalRow, merchant: MerchantRow): Promise<WithdrawalRow> {
    if (w.status === 'processing') {
      try {
        const posted = await this.money.postEntry(
          merchantTemplates.withdraw({
            withdrawalId: w.id,
            merchantId: w.merchantId,
            ownerUserId: w.ownerUserId,
            asset: w.asset,
            amountMinor: BigInt(w.amountMinor),
          }),
        );
        w = await this.succeed(w, posted.entryId, merchant);
      } catch (e) {
        if (e instanceof DomainError) {
          // The ledger said no for good: a balance that moved between the check
          // and the post (a refund drew on it), or an entry it will not take.
          const insufficient = e.code === ErrorCode.INSUFFICIENT_FUNDS;
          if (!insufficient) this.logger.error(`ledger refused S29 for withdrawal ${w.id}: ${e.message}`);
          return this.fail(
            w,
            insufficient ? 'insufficient_balance' : 'ledger_rejected',
            insufficient ? 'Your available balance changed before the withdrawal could be made. Check it and try again.' : 'This withdrawal could not be made.',
          );
        }
        return this.defer(w, `S29: ${(e as Error).message}`);
      }
    }
    if (w.status === 'succeeded' && w.customerSide === 'pending') return this.tellPayments(w, merchant);
    return w;
  }

  private async succeed(w: WithdrawalRow, entryId: string, merchant: MerchantRow): Promise<WithdrawalRow> {
    const scale = await this.money.assetScale(w.asset);
    const done = await this.db.transaction(async (tx) => {
      const [row] = await tx
        .update(withdrawals)
        .set({ status: 'succeeded', entryId, completedAt: new Date(), customerSide: 'pending', nextAttemptAt: new Date() })
        .where(and(eq(withdrawals.id, w.id), eq(withdrawals.status, 'processing')))
        .returning();
      if (!row) return null;
      const view = withdrawalView(row, scale);
      await recordMerchantEvent(tx, { merchantId: row.merchantId, mode: row.mode, type: 'withdrawal.succeeded', objectId: row.id, data: view });
      await enqueueEvent(tx, Topics.merchant.withdrawalCompleted, row.id, {
        withdrawalId: row.id,
        merchantId: row.merchantId,
        merchantName: merchant.displayName,
        ownerUserId: row.ownerUserId,
        asset: row.asset,
        amount: view.amount,
        entryId,
      });
      await audit(tx, row.merchantId, { kind: 'user', id: row.requestedBy }, 'withdrawal.succeeded', row.id, { asset: row.asset, amount: view.amount });
      return row;
    });
    if (done) this.metrics.withdrawals.inc({ outcome: 'succeeded' });
    return done ?? (await this.one(w.id));
  }

  private async fail(w: WithdrawalRow, code: string, message: string): Promise<WithdrawalRow> {
    const scale = await this.money.assetScale(w.asset);
    const done = await this.db.transaction(async (tx) => {
      const [row] = await tx
        .update(withdrawals)
        .set({ status: 'failed', failureCode: code, failureMessage: message.slice(0, 300), customerSide: 'none', nextAttemptAt: null })
        .where(and(eq(withdrawals.id, w.id), eq(withdrawals.status, 'processing')))
        .returning();
      if (!row) return null;
      await recordMerchantEvent(tx, {
        merchantId: row.merchantId,
        mode: row.mode,
        type: 'withdrawal.failed',
        objectId: row.id,
        data: withdrawalView(row, scale),
      });
      await audit(tx, row.merchantId, { kind: 'user', id: row.requestedBy }, 'withdrawal.failed', row.id, { code });
      return row;
    });
    if (done) this.metrics.withdrawals.inc({ outcome: 'failed' });
    return done ?? (await this.one(w.id));
  }

  private async defer(w: WithdrawalRow, reason: string): Promise<WithdrawalRow> {
    const attempts = w.attempts + 1;
    const wait = Math.min(RETRY_BASE_MS * 2 ** Math.min(attempts - 1, 10), RETRY_MAX_MS);
    this.logger.warn(`withdrawal ${w.id} deferred (attempt ${attempts}): ${reason}`);
    const [row] = await this.db
      .update(withdrawals)
      .set({ attempts, nextAttemptAt: new Date(Date.now() + wait) })
      .where(eq(withdrawals.id, w.id))
      .returning();
    return row;
  }

  private async tellPayments(w: WithdrawalRow, merchant: MerchantRow): Promise<WithdrawalRow> {
    try {
      await this.paymentsApi.withdrawal({
        withdrawalId: w.id,
        userId: w.ownerUserId,
        merchantId: w.merchantId,
        merchantName: merchant.displayName,
        asset: w.asset,
        amountMinor: BigInt(w.amountMinor),
        entryId: w.entryId!,
      });
      const [row] = await this.db
        .update(withdrawals)
        .set({ customerSide: 'done', nextAttemptAt: null })
        .where(eq(withdrawals.id, w.id))
        .returning();
      return row;
    } catch (e) {
      this.logger.warn(`could not tell payments about withdrawal ${w.id}: ${(e as Error).message}`);
      return this.defer(w, 'payments feed');
    }
  }

  /** The job: withdrawals whose entry or feed line is still owed (`scope`: some businesses only). */
  async reconcile(now = new Date(), scope?: Scope): Promise<{ resumed: number }> {
    const due = await this.db
      .select({ w: withdrawals, m: merchants })
      .from(withdrawals)
      .innerJoin(merchants, eq(merchants.id, withdrawals.merchantId))
      .where(
        where(
          isNotNull(withdrawals.nextAttemptAt),
          lte(withdrawals.nextAttemptAt, now),
          or(eq(withdrawals.status, 'processing'), eq(withdrawals.customerSide, 'pending')),
          scope ? inArray(withdrawals.merchantId, scope.merchantIds) : undefined,
        ),
      )
      .limit(50);
    let resumed = 0;
    for (const { w, m } of due) {
      try {
        await this.run(w, m);
        resumed++;
      } catch (e) {
        this.logger.warn(`reconcile withdrawal ${w.id}: ${(e as Error).message}`);
      }
    }
    return { resumed };
  }

  async list(merchantId: string, q: { status?: string; limit?: string; cursor?: string }) {
    const limit = parseLimit(q.limit);
    const status = q.status === 'processing' || q.status === 'succeeded' || q.status === 'failed' ? q.status : undefined;
    const rows = await this.db
      .select()
      .from(withdrawals)
      .where(
        where(
          eq(withdrawals.merchantId, merchantId),
          status ? eq(withdrawals.status, status) : undefined,
          keysetWhere(withdrawals.createdAt, withdrawals.id, q.cursor),
        ),
      )
      .orderBy(...keysetOrder(withdrawals.createdAt, withdrawals.id))
      .limit(limit + 1);
    const page = keysetPage(rows, limit);
    const data = [];
    for (const w of page.data) data.push(withdrawalView(w, await this.money.assetScale(w.asset)));
    return { data, meta: page.meta };
  }

  private async one(id: string): Promise<WithdrawalRow> {
    return (await this.db.select().from(withdrawals).where(eq(withdrawals.id, id)))[0];
  }
}
