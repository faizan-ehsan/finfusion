import { Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { and, asc, eq, isNull, lt, sql } from 'drizzle-orm';
import { Counter, Gauge, MetricsService } from '@finfusion/platform';
import { Topics, type EventEnvelope } from '@finfusion/events';
import { toMajor, toMinor } from '@finfusion/ledger-kit';
import { DB, type PaymentsDb } from '../db/db.module.js';
import { outbox, payoutBatches, remittances, savingsPockets, transfers } from '../db/schema.js';
import { MoneyClient } from '../clients/money.client.js';
import { ProfileClient } from '../clients/profile.client.js';
import { ReceiptsService } from '../receipts/receipts.service.js';
import { SavingsService } from '../savings/savings.service.js';
import { InsightsService } from '../insights/insights.service.js';
import { loadPaymentsEnv } from '../config/env.js';

const TICK_MS = 5_000;
const BATCH = 50;
const MAX_ATTEMPTS = 8;

/**
 * Which remittance states are worth interrupting somebody about.
 *
 * A named table rather than an inline map, and the reason is not style: the
 * notification-key gate finds keys by reading source for two shapes — an inline
 * `notify(x, 'key')` and a `const …TEMPLATE… = {…}` table. A third shape is
 * invisible to it, and a key it cannot see is a key it cannot check, which is
 * precisely the silent-blank failure that gate exists to prevent.
 *
 * `funded` and `processing` are deliberately absent. Somebody who just tapped
 * Send is looking at the tracking screen; telling them what they can already
 * see is how a notification tray becomes noise people stop reading.
 */
const REMITTANCE_TEMPLATES: Record<string, string> = {
  delivered: 'remittance.delivered',
  compliance_hold: 'remittance.held',
  refunded: 'remittance.refunded',
  failed: 'remittance.failed',
};

/**
 * Payout batches, by the state that reaches a person.
 *
 * A named table for the same reason as the one above: the notification-key gate
 * reads source for this shape, and a key it cannot see is a key it cannot check.
 *
 * `payout.item.completed` is deliberately absent. Ten thousand items would mean
 * ten thousand notifications for one payroll run — the batch-level message says
 * "8,950 of 9,000 sent" once, which is the sentence somebody can act on.
 */
const PAYOUT_TEMPLATES: Record<string, string> = {
  [Topics.payout.batchCompleted]: 'payout.batch.completed',
  [Topics.payout.batchCreated]: 'payout.batch.awaiting_approval',
};

interface OutboxRow {
  id: string;
  topic: string;
  payload: Record<string, unknown>;
  attempts: number;
}

/**
 * A payload value as display text, safely.
 *
 * Every value this file reads comes off an event payload typed
 * `Record<string, unknown>`, and the built-in `String()` on an `unknown`
 * produces `"[object Object]"` for anything that is not a primitive. That is
 * the failure the relay suite asserts against — *"a JS value leaked into
 * user-facing text"* — and it takes only a producer changing a field from a
 * string to an object to cause it.
 *
 * Non-primitives become `''` rather than their stringification. An empty
 * notification variable renders as a gap, which is recoverable and looks like a
 * missing value; `"[object Object]"` in somebody's notification is neither.
 *
 * Introduced when the first `pnpm lint` the repo ever ran reported 104
 * `no-base-to-string` errors in this file. The rule was right: 104 `text(…)`
 * calls over `unknown`, each a place the guard could have been needed.
 */
function text(v: unknown): string {
  if (v === null || v === undefined) return '';
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean' || typeof v === 'bigint') return String(v);
  return '';
}

/**
 * Transactional-outbox relay for the payments service.
 *
 * Mirrors the money service's relay deliberately — same at-least-once contract,
 * same exponential spacing, same dead-letter gauge — because when Redpanda comes
 * online both should be replaceable by the same publisher.
 *
 * The one thing that differs: a P2P payment has *two* interested parties, so one
 * outbox row fans out to two notifications. Delivery is all-or-nothing per row;
 * if the recipient's notification fails, the whole row retries, and the sender
 * may get a duplicate. That is the right trade: a duplicate "you sent money" is
 * mildly annoying, a missing "you received money" is a support ticket.
 */
@Injectable()
export class OutboxRelay implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(OutboxRelay.name);
  private readonly env = loadPaymentsEnv();
  private timer?: NodeJS.Timeout;
  private running = false;

  private readonly delivered: Counter<'topic'>;
  private readonly failed: Counter<'topic'>;
  private readonly pending: Gauge<string>;
  private readonly deadLettered: Gauge<string>;

  constructor(
    @Inject(DB) private readonly handle: PaymentsDb,
    private readonly profiles: ProfileClient,
    metrics: MetricsService,
    private readonly receipts: ReceiptsService,
    // Only for asset scale when formatting a remittance notification. The
    // alternative was widening `remittance.status_changed` to carry display
    // strings, which would make a status event a copy of the record and put a
    // second definition of "the amount" in the event catalogue.
    private readonly money: MoneyClient,
    // The round-up interceptor. Here rather than in the send path so a savings
    // rule can never fail somebody's payment — see `roundUp` below.
    private readonly savings: SavingsService,
    // Budgeting analytics: "consumes payment events" (M04 §4). Here for the same
    // reason as the round-up — a category is the least important thing about a
    // movement and must never be able to hold one up.
    private readonly insights: InsightsService,
  ) {
    const registers = [metrics.registry];
    this.delivered = new Counter({
      name: 'finfusion_payments_outbox_delivered_total',
      help: 'Payments outbox events successfully delivered to a sink.',
      labelNames: ['topic'] as const,
      registers,
    });
    this.failed = new Counter({
      name: 'finfusion_payments_outbox_delivery_failures_total',
      help: 'Payments outbox delivery attempts that failed.',
      labelNames: ['topic'] as const,
      registers,
    });
    this.pending = new Gauge({
      name: 'finfusion_payments_outbox_pending',
      help: 'Undelivered payments outbox rows. A steadily rising value means the sink is down.',
      registers,
    });
    this.deadLettered = new Gauge({
      name: 'finfusion_payments_outbox_dead_lettered',
      help: 'Payments outbox rows that exhausted their retries and need operator attention.',
      registers,
    });
  }

  private get db() {
    return this.handle.db;
  }

  onModuleInit(): void {
    this.timer = setInterval(() => void this.tick(), TICK_MS);
    this.timer.unref?.();
    void this.tick();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  /** Exposed so an integration test can drain deterministically instead of waiting. */
  async drainOnce(): Promise<void> {
    await this.drain();
  }

  /**
   * How many rows are waiting, and how many have given up.
   *
   * Read by the internal drain route so a caller can tell "nothing left to do"
   * from "still working" without guessing at a number of passes. `refreshGauges`
   * already computes this for Prometheus; this returns it rather than
   * duplicating the query.
   */
  async backlog(): Promise<{ pending: number; deadLettered: number }> {
    const [row] = (await this.db.execute(sql`
      SELECT count(*) FILTER (WHERE published_at IS NULL AND attempts < ${MAX_ATTEMPTS})::int AS pending,
             count(*) FILTER (WHERE published_at IS NULL AND attempts >= ${MAX_ATTEMPTS})::int AS dead
        FROM payments.outbox
    `)) as unknown as Array<{ pending: number; dead: number }>;
    return { pending: row?.pending ?? 0, deadLettered: row?.dead ?? 0 };
  }

  private async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      await this.drain();
      await this.refreshGauges();
    } catch (e) {
      this.logger.warn(`payments outbox relay tick failed: ${(e as Error).message}`);
    } finally {
      this.running = false;
    }
  }

  private async drain(): Promise<void> {
    const rows = (await this.db
      .select({
        id: outbox.id,
        topic: outbox.topic,
        payload: outbox.payload,
        attempts: outbox.attempts,
      })
      .from(outbox)
      .where(and(isNull(outbox.publishedAt), lt(outbox.attempts, MAX_ATTEMPTS)))
      .orderBy(asc(outbox.createdAt))
      .limit(BATCH)) as unknown as OutboxRow[];

    for (const row of rows) {
      if (row.attempts > 0 && Math.random() > 1 / 2 ** Math.min(row.attempts, 5)) continue;
      try {
        // Receipts are queued from the same events that drive notifications:
        // this loop already sees every settled movement exactly once, and
        // queueing is idempotent, so a retried row cannot produce a second
        // document. Doing it here rather than inside the send path keeps object
        // storage off the critical path of moving money.
        await this.queueReceipts(row);
        await this.fileForInsights(row);
        await this.deliver(row);
        await this.db
          .update(outbox)
          .set({ publishedAt: new Date(), lastError: null })
          .where(eq(outbox.id, row.id));
        this.delivered.inc({ topic: row.topic });
      } catch (e) {
        const message = (e as Error).message.slice(0, 500);
        await this.db
          .update(outbox)
          .set({ attempts: sql`${outbox.attempts} + 1`, lastError: message })
          .where(eq(outbox.id, row.id));
        this.failed.inc({ topic: row.topic });
        this.logger.warn(
          `outbox ${row.topic} delivery failed (attempt ${row.attempts + 1}): ${message}`,
        );
      }
    }
  }

  /**
   * Queues receipts for the parties to a settled movement (M03 §4).
   *
   * Both sides of a P2P payment get one, because a receipt is written from
   * someone's point of view — "you sent 50.00" and "you received 50.00" are two
   * documents, and one shared PDF would be wrong for one of its readers.
   *
   * Only *settled* movements: a receipt for a transfer that is still in flight
   * would be a document asserting something that has not happened. Transfers
   * therefore queue on `status_changed → settled`, not on `initiated`.
   */
  private async queueReceipts(row: OutboxRow): Promise<void> {
    const p = this.body(row);

    if (row.topic === Topics.pay.p2pSent) {
      const paymentId = text(p.paymentId ?? '');
      if (!paymentId) return;
      for (const party of [p.fromUserId, p.toUserId]) {
        if (party) await this.receipts.request('payment', paymentId, text(party));
      }
      await this.roundUp(row);
      return;
    }

    if (row.topic === Topics.transfer.bankStatusChanged && p.to === 'settled') {
      const transferId = text(p.transferId ?? '');
      if (transferId && p.userId) {
        await this.receipts.request('transfer', transferId, text(p.userId));
      }
      return;
    }

    if (row.topic === Topics.pay.linkPaid) {
      // The payee's copy. A signed-in payer already gets theirs from the
      // ordinary payment their send created; a guest has no account to file it
      // against.
      const linkPaymentId = text(p.linkPaymentId ?? '');
      if (linkPaymentId && p.payeeUserId) {
        await this.receipts.request('link_payment', linkPaymentId, text(p.payeeUserId));
      }
      return;
    }

    if (row.topic === Topics.topup.completed) {
      const topupId = text(p.topupId ?? '');
      if (topupId && p.userId) await this.receipts.request('topup', topupId, text(p.userId));
      return;
    }

    if (row.topic === Topics.topup.donationMade) {
      // The one receipt here with a life outside the app — people keep these.
      const donationId = text(p.donationId ?? '');
      if (donationId && p.userId) {
        await this.receipts.request('donation', donationId, text(p.userId));
      }
      return;
    }

    if (row.topic === Topics.remittance.statusChanged && text(p.to) === 'delivered') {
      // Only on delivery. A receipt for a transfer still in flight would be a
      // document asserting something that has not happened, and the one for a
      // refund is the ledger's release entry, not a proof of payment.
      const remittanceId = text(p.remittanceId ?? '');
      if (remittanceId && p.userId) {
        await this.receipts.request('remittance', remittanceId, text(p.userId));
      }
      return;
    }

    if (row.topic === Topics.bill.paid) {
      // One copy only. The other party is a utility company, which has its own
      // records and no FinFusion account to file anything against.
      //
      // P04 §Backend names the flow "fetch -> details -> pay -> PDF receipt ->
      // history", and a bill receipt is the one in this system people actually
      // need on paper: it is what gets shown to a biller who says they never
      // received the money.
      const billId = text(p.billId ?? '');
      if (billId && p.userId) {
        await this.receipts.request('bill', billId, text(p.userId));
      }
    }
  }

  /**
   * Rounds a settled payment up into a savings pocket (M04, screen 54).
   *
   * Here rather than in the send path, and the reason is the whole design: **a
   * round-up must never fail the payment that triggered it.** By the time this
   * runs the money has reached the recipient and the payment is settled. If the
   * user's wallet is now empty, or their pocket was closed a second ago, or the
   * ledger is briefly unavailable, the right outcome is no round-up — not a
   * rejected rent payment.
   *
   * So it is caught and logged rather than thrown. The relay must also still
   * ack the row: a round-up that failed is not a reason to redeliver a payment
   * notification, and retrying it forever would be worse than skipping one.
   *
   * Idempotency is `roundup:<paymentId>`. The relay is at-least-once, so this
   * *will* be called twice for some payments, and the derived key is what makes
   * the second call free rather than a second deduction.
   */
  private async roundUp(row: OutboxRow): Promise<void> {
    const p = this.body(row);
    const fromUserId = p.fromUserId as string | undefined;
    const paymentId = text(p.paymentId ?? '');
    const asset = text(p.asset ?? '');
    const amount = text(p.amount ?? '');
    if (!fromUserId || !paymentId || !asset || !amount) return;

    try {
      const scale = await this.money.assetScale(asset);
      const amountMinor = toMinor(amount, scale);
      const done = await this.savings.roundUpFor(fromUserId, asset, amountMinor, paymentId);
      if (done) {
        this.logger.log(
          `round-up: ${toMajor(done.moved, scale)} ${asset} into pocket ${done.pocketId}`,
        );
      }
    } catch (e) {
      this.logger.warn(
        `round-up for payment ${paymentId} skipped: ${(e as Error).message}`,
      );
    }
  }

  /** Unwraps the event envelope (doc 13 §1). */
  private body(row: OutboxRow): Record<string, unknown> {
    const p = row.payload as Partial<EventEnvelope> & Record<string, unknown>;
    return p && typeof p === 'object' && 'payload' in p && 'id' in p
      ? (p.payload as Record<string, unknown>)
      : (row.payload);
  }

  private async deliver(row: OutboxRow): Promise<void> {
    switch (row.topic) {
      case Topics.pay.p2pSent:
        return this.deliverP2pSent(row);
      case Topics.pay.requestCreated:
        return this.deliverRequestCreated(row);
      case Topics.pay.requestReminded:
        return this.deliverReminder(row);
      case Topics.pay.linkPaid:
        return this.deliverLinkPaid(row);
      case Topics.transfer.bankInitiated:
        return this.deliverTransferInitiated(row);
      case Topics.transfer.bankStatusChanged:
        return this.deliverTransferStatus(row);
      case Topics.pay.scheduledExecuted:
        return this.deliverScheduledExecuted(row);
      case Topics.pay.scheduledFailed:
        return this.deliverScheduledFailed(row);
      case Topics.bill.paid:
        return this.deliverBillPaid(row);
      case Topics.bill.dueReminder:
        return this.deliverBillReminder(row);
      case Topics.bill.autopayFailed:
        return this.deliverAutopayFailed(row);
      case Topics.topup.completed:
        return this.deliverTopup(row);
      case Topics.topup.donationMade:
        return this.deliverDonation(row);
      case Topics.topup.voucherIssued:
        return this.deliverVoucher(row);
      case Topics.remittance.statusChanged:
        return this.deliverRemittanceStatus(row);
      case Topics.payout.batchCompleted:
      case Topics.payout.batchCreated:
        return this.deliverPayoutBatch(row);
      case Topics.savings.accrued:
        return this.deliverSavingsAccrued(row);
      case Topics.savings.matured:
        return this.deliverSavingsMatured(row);
      default:
        return; // acked; nothing subscribes yet
    }
  }

  /**
   * Files a settled movement for the budgeting analytics (M04 §4).
   *
   * "Consumes payment events", as the module doc puts it, and this is the
   * consumer. It names only *whose* movement changed and *which* one — the
   * activity feed already owns what a movement is, and describing eight of them
   * a second time here is how two definitions drift apart.
   *
   * ## Both parties, and it matters
   *
   * A P2P send is spending for one person and income for the other. Filing only
   * the sender would leave every recipient's cashflow chart showing outgoings
   * with nothing coming in.
   *
   * ## It cannot fail the row
   *
   * Every call swallows its own errors, and this method is called before
   * `deliver` rather than after so a notification failure cannot skip it. A
   * missing category is a gap in a chart; a categorisation that failed the
   * outbox row would retry forever and starve every event behind it — which is
   * exactly the failure P4.8's audit traced through the notification throttle.
   */
  private async fileForInsights(row: OutboxRow): Promise<void> {
    const p = this.body(row);
    const at = (v: unknown) => (v ? new Date(text(v)) : new Date());

    switch (row.topic) {
      case Topics.pay.p2pSent: {
        const paymentId = text(p.paymentId ?? '');
        if (!paymentId) return;
        for (const party of [p.fromUserId, p.toUserId]) {
          if (party) await this.insights.categorizeById(text(party), paymentId);
        }
        return;
      }

      case Topics.transfer.bankStatusChanged: {
        // Only terminal states. A transfer still in flight has not spent
        // anything, and filing it on `initiated` would count money that may
        // still come back.
        if (p.to !== 'settled' && p.to !== 'returned') return;
        const transferId = text(p.transferId ?? '');
        if (transferId && p.userId) {
          await this.insights.categorizeById(text(p.userId), transferId);
        }
        return;
      }

      case Topics.pay.linkPaid: {
        // The payee only. A guest payer has no account to file anything
        // against, and a signed-in payer's own send was filed as a payment.
        const linkPaymentId = text(p.linkPaymentId ?? '');
        if (linkPaymentId && p.payeeUserId) {
          await this.insights.categorizeById(text(p.payeeUserId), linkPaymentId);
        }
        return;
      }

      case Topics.bill.paid: {
        const billId = text(p.billId ?? '');
        if (billId && p.userId) await this.insights.categorizeById(text(p.userId), billId);
        return;
      }

      case Topics.topup.completed: {
        const topupId = text(p.topupId ?? '');
        if (topupId && p.userId) await this.insights.categorizeById(text(p.userId), topupId);
        return;
      }

      case Topics.topup.donationMade: {
        const donationId = text(p.donationId ?? '');
        if (donationId && p.userId) {
          await this.insights.categorizeById(text(p.userId), donationId);
        }
        return;
      }

      case Topics.topup.voucherIssued: {
        const voucherId = text(p.voucherId ?? '');
        if (voucherId && p.userId) await this.insights.categorizeById(text(p.userId), voucherId);
        return;
      }

      case Topics.remittance.statusChanged: {
        // Delivered or refunded: one is money spent, the other is money back.
        if (text(p.to) !== 'delivered' && text(p.to) !== 'refunded') return;
        const remittanceId = text(p.remittanceId ?? '');
        if (remittanceId && p.userId) {
          await this.insights.categorizeById(text(p.userId), remittanceId);
        }
        return;
      }

      case Topics.savings.accrued: {
        /*
         * The one movement the feed does not carry, so its facts come from the
         * payload. Keyed on the **entry id**: a pocket has many movements and a
         * year of daily accruals keyed on the pocket would collapse into one.
         */
        const entryId = text(p.entryId ?? '');
        const userId = text(p.userId ?? '');
        if (!entryId || !userId) return;
        const asset = text(p.asset ?? 'USD');
        const scale = await this.money.assetScale(asset).catch(() => 2);
        await this.insights.categorizeSavings(userId, {
          entryId,
          asset,
          amountMinor: toMinor(text(p.amount ?? '0'), scale),
          source: text(p.source ?? 'manual'),
          occurredAt: at((row.payload as { occurredAt?: unknown }).occurredAt),
        });
        return;
      }

      default:
        // Payout items are deliberately absent. Each one is already a payment
        // or a transfer in its own right and is filed under that topic; filing
        // it again here would count a nine-thousand-row payroll twice.
        return;
    }
  }

  /**
   * Almost always silent, and that is the whole design.
   *
   * `savings.accrued` fires on every arriving movement — each daily accrual on
   * every term deposit, every round-up, every auto-save. Notifying on each
   * would mean several messages a day per pocket saying a number went up by
   * pennies, which is the clearest possible way to teach somebody to swipe this
   * app's notifications away without reading them. The balance is on screen 54
   * whenever they care.
   *
   * The exception is the moment a goal is *met*. That is not a number moving,
   * it is the thing the user set out to do, and it happens on a day they have
   * no reason to look. It is detected from the event alone: this movement
   * crossed the target if the balance is at or above it and the balance before
   * this movement was not. So it fires exactly once, on the crossing, and a
   * later top-up of an already-funded pocket says nothing.
   */
  private async deliverSavingsAccrued(row: OutboxRow): Promise<void> {
    const p = this.body(row);
    const userId = p.userId as string | undefined;
    const pocketId = p.pocketId as string | undefined;
    if (!userId || !pocketId) return;

    const [pocket] = await this.handle.db
      .select()
      .from(savingsPockets)
      .where(eq(savingsPockets.id, pocketId))
      .limit(1);
    if (!pocket || pocket.kind !== 'goal' || !pocket.goalMinor) return;

    const scale = await this.money.assetScale(text(p.asset ?? pocket.asset)).catch(() => 2);
    const target = BigInt(pocket.goalMinor);
    const after = toMinor(text(p.balanceAfter ?? '0'), scale);
    const moved = toMinor(text(p.amount ?? '0'), scale);
    const before = after - moved;

    // The crossing, and only the crossing.
    if (after < target || before >= target) return;

    await this.notify(userId, 'savings.goal.reached', {
      name: pocket.name,
      target: toMajor(target, scale),
      asset: text(p.asset ?? pocket.asset),
    });
  }

  /**
   * Tells a depositor their term is up.
   *
   * The one savings message that has to arrive on its own. Maturity is the day
   * the deposit stops earning: money that was working is now sitting idle, and
   * nobody opens a banking app to check whether something they committed to a
   * year ago has come due. Every other savings signal can wait for them to look.
   *
   * Principal, profit and total are three variables rather than one number
   * because they answer three different questions, and the totals are added in
   * minor units off the pocket row rather than by parsing the decimal strings
   * in the event — ADR-006, and adding "1000.00" to "80.00" as text is exactly
   * the kind of thing that works until an asset has three decimal places.
   */
  private async deliverSavingsMatured(row: OutboxRow): Promise<void> {
    const p = this.body(row);
    const userId = p.userId as string | undefined;
    const pocketId = p.pocketId as string | undefined;
    if (!userId || !pocketId) return;

    const [pocket] = await this.handle.db
      .select()
      .from(savingsPockets)
      .where(eq(savingsPockets.id, pocketId))
      .limit(1);
    if (!pocket) return;

    const asset = text(p.asset ?? pocket.asset);
    const scale = await this.money.assetScale(asset).catch(() => 2);
    const principal = BigInt(pocket.principalMinor ?? '0');
    const profit = BigInt(pocket.accruedMinor ?? '0');

    await this.notify(userId, 'savings.matured', {
      name: pocket.name,
      principal: toMajor(principal, scale),
      profit: toMajor(profit, scale),
      total: toMajor(principal + profit, scale),
      asset,
    });
  }

  /**
   * Tells the uploader how a batch ended, or that it has not started.
   *
   * Two states, and both are about money the sender expects to have moved. A
   * completed batch is often partial — the fifty that failed out of nine
   * thousand are the whole point of the message — and a batch waiting for
   * approval has moved nothing at all, which is the worse surprise: everybody
   * assumes payroll ran.
   */
  private async deliverPayoutBatch(row: OutboxRow): Promise<void> {
    const p = this.body(row);
    const userId = p.userId as string | undefined;
    if (!userId) return;

    const key = PAYOUT_TEMPLATES[row.topic];
    if (!key) return;

    if (row.topic === Topics.payout.batchCreated) {
      // Only when it is actually waiting on somebody. A batch that queued
      // straight away needs no message — the person is looking at the screen
      // that created it.
      const [batch] = await this.handle.db
        .select()
        .from(payoutBatches)
        .where(eq(payoutBatches.id, text(p.batchId ?? '')))
        .limit(1);
      if (!batch || batch.status !== 'awaiting_approval') return;

      await this.notify(userId, key, {
        total: text(p.itemCount ?? 0),
        amount: text(p.totalAmount ?? ''),
        asset: text(p.asset ?? ''),
      });
      return;
    }

    const failed = Number(p.failedCount ?? 0);
    await this.notify(userId, key, {
      paid: text(p.paidCount ?? 0),
      total: text(p.itemCount ?? 0),
      amount: text(p.paidAmount ?? ''),
      asset: text(p.asset ?? ''),
      // Appended rather than given its own template, for the reason
      // `bill.autopay.failed` appends its pause notice: "some did not go" is a
      // different situation from "they all went", and it must not be
      // discoverable only by opening the app and comparing two numbers.
      failedSuffix:
        failed > 0
          ? ` ${failed} could not be sent — open the batch to see which and why.`
          : '',
    });
  }

  /**
   * Tells the sender their transfer moved — but only for the states that
   * warrant interrupting somebody.
   *
   * `funded` and `processing` are deliberately silent. A person who just tapped
   * Send is looking at the tracking screen; telling them what they can already
   * see is how a notification tray becomes noise people stop reading, which is
   * the same argument `bill.fetched` lost. The four that do notify are the ones
   * a person needs to *act* on or has been waiting for.
   */
  private async deliverRemittanceStatus(row: OutboxRow): Promise<void> {
    const p = this.body(row);
    const userId = p.userId as string | undefined;
    if (!userId) return;

    const key = REMITTANCE_TEMPLATES[text(p.to ?? '')];
    if (!key) return;

    // Read from the row rather than carried on the event: the status event is
    // deliberately small, and a notification that needs the amount can afford
    // one read. Carrying every display field on every status change would make
    // the event a copy of the record.
    const [r] = (await this.handle.db
      .select()
      .from(remittances)
      .where(eq(remittances.id, text(p.remittanceId ?? '')))
      .limit(1)) as Array<{
      receiveAsset: string;
      receiveMinor: string;
      sendAsset: string;
      sendMinor: string;
      feeMinor: string;
      recipientName: string;
      complianceReason: string | null;
      failureReason: string | null;
    }>;
    if (!r) return;

    const receiveScale = await this.money.assetScale(r.receiveAsset).catch(() => 2);
    const sendScale = await this.money.assetScale(r.sendAsset).catch(() => 2);

    await this.notify(userId, key, {
      recipient: r.recipientName,
      amount: toMajor(BigInt(r.receiveMinor), receiveScale),
      asset: r.receiveAsset,
      // The refund is the *gross*, and saying so matters: a sender who was
      // quoted a fee wants to see the fee came back too.
      sent: toMajor(BigInt(r.sendMinor) + BigInt(r.feeMinor), sendScale),
      sentAsset: r.sendAsset,
      reason: text(p.reason ?? r.complianceReason ?? r.failureReason ?? ''),
    });
  }

  /**
   * Tells the user their bill went through.
   *
   * `bill.fetched` deliberately gets no notification: the user is looking at
   * the screen that produced it. Notifying someone about something they are
   * currently doing is how a notification tray becomes noise people stop
   * reading — and the one message that matters later, that a bill was paid
   * while they were not watching, is the one that gets lost in it.
   */
  private async deliverBillPaid(row: OutboxRow): Promise<void> {
    const p = this.body(row);
    const userId = p.userId as string | undefined;
    if (!userId) return;

    await this.notify(userId, 'bill.paid', {
      amount: text(p.amount ?? ''),
      asset: text(p.asset ?? ''),
      // The biller's name would read better than its id, but the event carries
      // the id and inventing a lookup here would put the catalogue on the
      // notification path. The template says "your <category> bill", which
      // needs neither.
      category: text(p.category ?? 'utility'),
      reference: text(p.reference ?? ''),
    });
  }

  /** Tells the user a bill is coming that nothing is going to pay for them. */
  private async deliverBillReminder(row: OutboxRow): Promise<void> {
    const p = this.body(row);
    const userId = p.userId as string | undefined;
    if (!userId) return;

    const days = Number(p.daysUntilDue ?? 0);
    await this.notify(userId, 'bill.due_reminder', {
      billerName: text(p.billerName ?? 'Your biller'),
      reference: text(p.reference ?? ''),
      asset: text(p.asset ?? ''),
      amount: text(p.amount ?? ''),
      // Negative days mean it is already late. The producer computed this
      // against the user's day boundary; re-deriving it here from `dueDate`
      // would disagree by one for anybody near midnight.
      days: days < 0 ? '0' : text(days),
      dueDate: text(p.dueDate ?? '').slice(0, 10),
    });
  }

  /**
   * Tells the user auto-pay did **not** pay.
   *
   * The reason becomes a sentence here rather than in the template, because the
   * five cases need five different pieces of advice and a template with five
   * branches in two languages is ten strings that drift.
   */
  private async deliverAutopayFailed(row: OutboxRow): Promise<void> {
    const p = this.body(row);
    const userId = p.userId as string | undefined;
    if (!userId) return;

    const asset = text(p.asset ?? '');
    const amount = p.amount ? `${text(p.amount)} ${asset}`.trim() : 'The bill';
    const cap = `${text(p.cap ?? '')} ${asset}`.trim();

    const reasons: Record<string, string> = {
      over_cap: `${amount} is above your ${cap} auto-pay limit, so it was not paid. Pay it from the app, or raise the limit.`,
      insufficient_funds: 'There was not enough in your wallet. Top up and we will try again.',
      limit_exceeded:
        'It went over your account limits. Completing the next verification tier will raise them.',
      biller_error: 'The biller would not accept the payment. Check the reference on your bill.',
      attempts_exhausted:
        'We tried several times and could not complete it. Please pay this one from the app.',
    };

    await this.notify(userId, 'bill.autopay.failed', {
      billerName: text(p.billerName ?? 'Your biller'),
      reason: reasons[text(p.reason)] ?? 'We could not complete this payment.',
      // Appended rather than given its own template: "it did not pay this
      // month" and "it will not pay again until you act" are different
      // situations, and the second must not be discoverable only by opening the
      // app and noticing a toggle has moved.
      pausedSuffix: p.paused ? ' Auto-pay for this bill is now paused.' : '',
    });
  }

  /** Confirms a recharge, naming the number rather than the operator. */
  private async deliverTopup(row: OutboxRow): Promise<void> {
    const p = this.body(row);
    const userId = p.userId as string | undefined;
    if (!userId) return;

    await this.notify(userId, 'topup.completed', {
      amount: text(p.amount ?? ''),
      asset: text(p.asset ?? ''),
      // The number is what the payer checks, because it is frequently not
      // theirs. The operator is on the receipt if anybody needs it.
      msisdn: text(p.msisdn ?? ''),
      what: p.bundleId ? text(p.bundleId) : 'balance',
    });
  }

  /** Thanks the donor and points at the receipt they will want to keep. */
  private async deliverDonation(row: OutboxRow): Promise<void> {
    const p = this.body(row);
    const userId = p.userId as string | undefined;
    if (!userId) return;

    await this.notify(userId, 'topup.donation.made', {
      amount: text(p.amount ?? ''),
      asset: text(p.asset ?? ''),
      // The name, not the id. The event carries both precisely so this line
      // does not have to reach into the catalogue.
      cause: text(p.causeName ?? p.causeId ?? 'the cause'),
    });
  }

  /**
   * Tells the buyer a voucher is ready, or the redeemer that money arrived.
   *
   * **The code is never in the notification.** It is returned once, in the
   * purchase response, and a notification is stored, pushed and often mirrored
   * to email — putting a bearer instrument in one would undo the entire reason
   * only its hash is in the database.
   */
  private async deliverVoucher(row: OutboxRow): Promise<void> {
    const p = this.body(row);
    const userId = p.userId as string | undefined;
    if (!userId) return;

    const purchase = text(p.action) === 'purchase';
    await this.notify(userId, purchase ? 'voucher.purchased' : 'voucher.redeemed', {
      amount: text(p.amount ?? ''),
      asset: text(p.asset ?? ''),
    });
  }

  /**
   * Tells the payer their standing order went out.
   *
   * The *payee* is deliberately not notified here: the P2P send underneath
   * already emitted `pay.p2p.sent`, which notifies both sides. Adding a second
   * message would tell the recipient twice about one payment.
   *
   * The payer, though, needs this one — the ordinary "you sent" notification is
   * about an action they just took, whereas this one is about money leaving
   * while they were not looking, which is the whole point of telling them.
   */
  private async deliverScheduledExecuted(row: OutboxRow): Promise<void> {
    const p = this.body(row);
    const userId = p.userId as string | undefined;
    if (!userId) return;

    await this.notify(userId, 'pay.scheduled.executed', {
      amount: text(p.amount ?? ''),
      asset: text(p.asset ?? ''),
      // The schedule's own name if it has one — "Rent" is far more use in a
      // notification than a uuid or a bare amount.
      name: text(p.name ?? 'scheduled payment'),
      nextRunAt: p.nextRunAt ? text(p.nextRunAt) : '',
    });
  }

  /**
   * Tells the payer a standing order did *not* go out.
   *
   * This is the most important notification in the phase. Every other one
   * confirms something that already happened; this one is the only signal that
   * something did not. A rent payment that quietly stopped is discovered by the
   * landlord, not the bank.
   */
  private async deliverScheduledFailed(row: OutboxRow): Promise<void> {
    const p = this.body(row);
    const userId = p.userId as string | undefined;
    if (!userId) return;

    await this.notify(userId, 'pay.scheduled.failed', {
      name: text(p.name ?? 'Your scheduled payment'),
      reason: text(p.reason ?? 'the payment could not be completed'),
      // Whether it will try again matters more than why it failed, so the
      // template needs it as its own variable rather than buried in prose.
      paused: p.paused ? 'paused' : 'active',
    });
  }

  /**
   * Tells the payee their link was paid.
   *
   * Only the payee: a guest has no account to notify, and a signed-in payer
   * already gets the ordinary "you sent" notification from the P2P path that
   * moved their money. Sending them a second one about the same payment would
   * be the system talking to itself.
   */
  private async deliverLinkPaid(row: OutboxRow): Promise<void> {
    const p = this.body(row);
    const payeeUserId = p.payeeUserId as string | undefined;
    if (!payeeUserId) return;

    let payer = 'Someone';
    if (!p.guest && p.payerUserId) {
      const names = await this.profiles
        .displayNames([text(p.payerUserId)])
        .catch((): Record<string, string> => ({}));
      payer = names[text(p.payerUserId)] ?? 'Someone';
    }

    await this.notify(payeeUserId, 'pay.link.paid', {
      amount: text(p.amount ?? ''),
      asset: text(p.asset ?? ''),
      payer,
      // A guest's declared name is unverified, so the copy says "someone"
      // rather than repeating a string a stranger typed as if it were a fact.
      via: p.guest ? ' via your payment link' : '',
    });
  }

  private async deliverTransferInitiated(row: OutboxRow): Promise<void> {
    const p = this.body(row);
    const userId = p.userId as string | undefined;
    if (!userId) return;

    await this.notify(userId, 'transfer.bank.initiated', {
      amount: text(p.amount ?? ''),
      asset: text(p.asset ?? ''),
      beneficiary: text(p.beneficiaryTitle ?? 'the beneficiary'),
      rail: p.rail === 'instant' ? 'instant transfer' : 'wire',
    });
  }

  /**
   * Only the outcomes a person cares about.
   *
   * `initiated → processing` is a rail implementation detail; telling someone
   * their wire is "processing" thirty seconds after they sent it is a
   * notification that answers a question nobody asked. Settled and returned are
   * the two states that change what they should do next.
   */
  private async deliverTransferStatus(row: OutboxRow): Promise<void> {
    const p = this.body(row);
    const userId = p.userId as string | undefined;
    const to = text(p.to ?? '');
    if (!userId) return;
    if (to !== 'settled' && to !== 'returned' && to !== 'failed') return;

    const beneficiary = await this.beneficiaryOf(text(p.transferId ?? ''));
    const template = to === 'settled' ? 'transfer.bank.settled' : 'transfer.bank.returned';

    await this.notify(userId, template, {
      amount: text(p.amount ?? ''),
      asset: text(p.asset ?? ''),
      beneficiary,
      reason: p.reason ? text(p.reason) : '',
    });
  }

  /**
   * The beneficiary name is not on the status-changed event (the catalogue does
   * not carry it), so it is read back from the transfer. One query per delivered
   * status change, and only for the two statuses that notify.
   */
  private async beneficiaryOf(transferId: string): Promise<string> {
    if (!transferId) return 'the beneficiary';
    const [row] = await this.db
      .select({ title: transfers.beneficiaryTitle })
      .from(transfers)
      .where(eq(transfers.id, transferId))
      .limit(1);
    return row?.title ?? 'the beneficiary';
  }

  private async deliverP2pSent(row: OutboxRow): Promise<void> {
    const p = this.body(row);
    const fromUserId = p.fromUserId as string | undefined;
    const toUserId = p.toUserId as string | undefined;
    if (!fromUserId || !toUserId) return;

    const amount = text(p.amount ?? '');
    const asset = text(p.asset ?? '');
    const note = p.note ? text(p.note) : '';
    const noteSuffix = note ? ` "${note}"` : '';

    // Names, not raw ids, in a user-facing message. If the lookup fails the
    // notification still goes out with generic wording — knowing money arrived
    // matters more than knowing exactly whose name to print.
    const names = await this.profiles
      .displayNames([fromUserId, toUserId])
      .catch((): Record<string, string> => ({}));
    const fallback = 'a FinFusion user';

    await this.notify(fromUserId, 'pay.p2p.sent', {
      amount,
      asset,
      counterparty: names[toUserId] ?? fallback,
      noteSuffix,
    });
    await this.notify(toUserId, 'pay.p2p.received', {
      amount,
      asset,
      counterparty: names[fromUserId] ?? fallback,
      noteSuffix,
    });
  }

  /**
   * Tells everyone who was asked that they have been asked.
   *
   * One event fans out to N notifications — the request is one thing, but being
   * asked for money is a personal event and each participant owes their own
   * share. Sending the organiser a copy would be telling them what they just
   * did.
   */
  private async deliverRequestCreated(row: OutboxRow): Promise<void> {
    const p = this.body(row);
    const fromUserId = p.fromUserId as string | undefined;
    const toUserIds = Array.isArray(p.toUserIds) ? (p.toUserIds as string[]) : [];
    if (!fromUserId || toUserIds.length === 0) return;

    const names = await this.profiles
      .displayNames([fromUserId])
      .catch((): Record<string, string> => ({}));
    const requester = names[fromUserId] ?? 'Someone';
    const note = p.note ? text(p.note) : '';

    // Each participant is told *their* share, not the whole bill — "you owe
    // 33.34" is actionable, "the bill was 100.00" is trivia.
    const shares = Array.isArray(p.shares) ? (p.shares as Array<{ payeeUserId: string; amount: string }>) : [];
    const shareOf = new Map(shares.map((s) => [s.payeeUserId, s.amount]));

    for (const payee of toUserIds) {
      await this.notify(payee, 'pay.request.created', {
        requester,
        asset: text(p.asset ?? ''),
        amount: shareOf.get(payee) ?? text(p.amount ?? ''),
        noteSuffix: note ? ` "${note}"` : '',
      });
    }
  }

  private async deliverReminder(row: OutboxRow): Promise<void> {
    const p = this.body(row);
    const payeeUserId = p.payeeUserId as string | undefined;
    if (!payeeUserId) return;

    await this.notify(payeeUserId, 'pay.request.reminded', {
      requester: text(p.requesterName ?? 'Someone'),
      asset: text(p.asset ?? ''),
      amount: text(p.amount ?? ''),
    });
  }

  private async notify(
    userId: string,
    templateKey: string,
    vars: Record<string, string>,
  ): Promise<void> {
    const res = await fetch(`${this.env.NOTIFICATION_SERVICE_URL}/api/v1/notifications/send`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-internal-key': this.env.INTERNAL_API_KEY,
      },
      body: JSON.stringify({ userId, templateKey, vars }),
      signal: AbortSignal.timeout(5_000),
    });
    if (!res.ok) {
      throw new Error(`notification service responded ${res.status}: ${await res.text()}`);
    }
  }

  private async refreshGauges(): Promise<void> {
    const [row] = (await this.db.execute(sql`
      SELECT
        count(*) FILTER (WHERE published_at IS NULL AND attempts < ${MAX_ATTEMPTS}) AS pending,
        count(*) FILTER (WHERE published_at IS NULL AND attempts >= ${MAX_ATTEMPTS}) AS dead
      FROM payments.outbox
    `)) as unknown as Array<{ pending: string; dead: string }>;
    this.pending.set(Number(row?.pending ?? 0));
    this.deadLettered.set(Number(row?.dead ?? 0));
  }
}
