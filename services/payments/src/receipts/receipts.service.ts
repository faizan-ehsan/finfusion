import { createHash } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { and, eq, isNull, lte, or, sql } from 'drizzle-orm';
import { DomainError, ErrorCode } from '@finfusion/dto';
import { DB, type PaymentsDb } from '../db/db.module.js';
import { receipts } from '../db/schema.js';
import { S3Client } from '../storage/s3.client.js';
import { PaymentsMetrics } from '../metrics/payments.metrics.js';
import { loadPaymentsEnv } from '../config/env.js';
import { ActivityService, type ActivityItem } from '../activity/activity.service.js';
import { renderReceipt } from './receipt.template.js';

export type ReceiptState = 'pending' | 'ready' | 'failed';

export interface ReceiptView {
  status: ReceiptState;
  /** Present only when ready. */
  bytes?: number;
  sha256?: string;
  generatedAt?: string;
  failureReason?: string | null;
}

export interface ReceiptFile {
  body: Buffer;
  bytes: number;
  sha256: string;
  filename: string;
}

/**
 * Receipt generation (M03 §4) and download (§8).
 *
 * ## Why generation is asynchronous
 *
 * M03 §13 budgets "P2P confirm <200 ms; receipt PDF async". Rendering and
 * uploading a PDF inside the send path would put object storage on the critical
 * path of moving money — so a slow or down MinIO would start failing payments
 * that had already succeeded in the ledger. The receipt is a *record* of
 * something that already happened; it must never be able to prevent it.
 *
 * So: the movement completes, a `pending` row is created, and a worker fills it
 * in. The API is honest about the gap — `202` while it is being made.
 *
 * ## Why the row is created rather than generated on demand
 *
 * On-demand generation would mean the first person to ask waits, and a burst of
 * asks for the same payment renders it repeatedly. A row plus a unique index
 * makes "who is generating this?" have exactly one answer.
 */
@Injectable()
export class ReceiptsService {
  private readonly logger = new Logger(ReceiptsService.name);
  private readonly env = loadPaymentsEnv();

  constructor(
    @Inject(DB) private readonly handle: PaymentsDb,
    private readonly s3: S3Client,
    private readonly activity: ActivityService,
    private readonly metrics: PaymentsMetrics,
  ) {}

  private get db() {
    return this.handle.db;
  }

  /**
   * Queues a receipt. Safe to call more than once for the same subject — the
   * unique index makes the second call a no-op rather than a second document.
   */
  async request(
    subjectKind:
      | 'payment'
      | 'transfer'
      | 'link_payment'
      | 'bill'
      | 'topup'
      | 'donation'
      | 'remittance'
      | 'merchant_payment'
      | 'merchant_refund'
      | 'merchant_withdrawal'
      | 'card'
      | 'agent_cash',
    subjectId: string,
    userId: string,
  ): Promise<void> {
    await this.db
      .insert(receipts)
      .values({ subjectKind, subjectId, userId, status: 'pending', nextAttemptAt: new Date() })
      .onConflictDoNothing();
  }

  /**
   * What the user sees at `GET /activity/:id/receipt`.
   *
   * Ownership is checked through the activity feed rather than the receipt row,
   * so a receipt cannot be reachable by anyone the underlying movement is not
   * visible to — one access rule, not two that can drift apart.
   */
  async fetch(userId: string, activityId: string): Promise<ReceiptFile | ReceiptView> {
    const item = await this.activity.one(userId, activityId); // throws 404 if not theirs

    // Scoped to this user: each party has their own document, written from
    // their side of the movement.
    const [row] = await this.db
      .select()
      .from(receipts)
      .where(and(eq(receipts.subjectId, activityId), eq(receipts.userId, userId)))
      .limit(1);

    if (!row) {
      // A voucher has no receipt, on purpose: the document would have to either
      // omit the code and be useless, or carry it and turn a PDF in a downloads
      // folder into a bearer instrument. The masked code in the app is the
      // record. Said here rather than left to fail as a constraint violation.
      if (item.kind === 'voucher') {
        throw new DomainError(
          ErrorCode.VALIDATION_ERROR,
          'Vouchers do not have receipts — the code is the instrument, and a PDF of it would be too.',
          [{ issue: 'no_receipt_for_voucher' }],
        );
      }
      // Nothing has asked for it yet — most likely a movement from before
      // receipts existed. Queue it rather than telling the user "no".
      await this.request(item.kind, activityId, userId);
      return { status: 'pending' };
    }

    if (row.status === 'failed') {
      return { status: 'failed', failureReason: row.failureReason };
    }
    if (row.status !== 'ready' || !row.storageKey) {
      return { status: 'pending' };
    }

    const body = await this.s3.get(row.storageKey);
    if (!body) {
      // The row says ready but the object is gone. Re-queue rather than 500:
      // the receipt is reproducible from the movement, so this is recoverable.
      this.logger.warn(`receipt ${row.id} missing from storage at ${row.storageKey}; re-queueing`);
      await this.db
        .update(receipts)
        .set({ status: 'pending', storageKey: null, sha256: null, nextAttemptAt: new Date() })
        .where(eq(receipts.id, row.id));
      return { status: 'pending' };
    }

    return {
      body,
      bytes: body.length,
      sha256: row.sha256!,
      filename: `finfusion-receipt-${activityId.split('-')[0]}.pdf`,
    };
  }

  /** Generates everything queued whose backoff has elapsed. */
  async generateDue(now = new Date()): Promise<{ generated: number; failed: number }> {
    const due = await this.db
      .select()
      .from(receipts)
      .where(
        and(
          eq(receipts.status, 'pending'),
          or(isNull(receipts.nextAttemptAt), lte(receipts.nextAttemptAt, now)),
        ),
      )
      .limit(25);

    let generated = 0;
    let failed = 0;
    for (const row of due) {
      const ok = await this.generateOne(row.id, row.subjectId, row.userId, row.attempts);
      if (ok) generated++;
      else failed++;
    }
    return { generated, failed };
  }

  /** Generates one receipt end to end: render, upload, record. */
  async generateOne(
    receiptId: string,
    subjectId: string,
    userId: string,
    attempts: number,
  ): Promise<boolean> {
    const stop = this.metrics.receiptDuration.startTimer();
    try {
      const item = await this.activity.one(userId, subjectId);
      const pdf = renderReceipt(toReceiptData(item));
      const sha256 = createHash('sha256').update(pdf).digest('hex');

      // Keyed by user then id: an operator listing the bucket can answer "what
      // does this user have?" without a database, and a stray key cannot be
      // guessed from an id alone.
      const key = `receipts/${userId}/${subjectId}.pdf`;
      await this.s3.put(key, pdf, 'application/pdf');

      await this.db
        .update(receipts)
        .set({
          status: 'ready',
          storageKey: key,
          bytes: pdf.length,
          sha256,
          generatedAt: new Date(),
          attempts: attempts + 1,
          nextAttemptAt: null,
          failureReason: null,
          updatedAt: new Date(),
        })
        .where(eq(receipts.id, receiptId));

      this.metrics.receipts.inc({ outcome: 'ready' });
      return true;
    } catch (e) {
      const message = (e as Error).message.slice(0, 300);
      const next = attempts + 1;
      const exhausted = next >= this.env.RECEIPT_MAX_ATTEMPTS;
      const backoffMs = this.env.RECEIPT_RETRY_BASE_SECONDS * 1000 * 2 ** (next - 1);

      await this.db
        .update(receipts)
        .set({
          attempts: next,
          status: exhausted ? 'failed' : 'pending',
          nextAttemptAt: exhausted ? null : new Date(Date.now() + backoffMs),
          failureReason: message,
          updatedAt: new Date(),
        })
        .where(eq(receipts.id, receiptId));

      this.metrics.receipts.inc({ outcome: exhausted ? 'failed' : 'retry' });
      this.logger.warn(`receipt ${receiptId} attempt ${next} failed: ${message}`);
      return false;
    } finally {
      stop();
    }
  }

  /** Backlog gauge — receipts queued and not yet made. */
  async refreshBacklog(): Promise<void> {
    const [row] = await this.db
      .select({ n: sql<string>`COUNT(*)::text` })
      .from(receipts)
      .where(eq(receipts.status, 'pending'));
    this.metrics.receiptBacklog.set(Number(row?.n ?? 0));
  }
}

/** Maps a feed item onto the document. */
function toReceiptData(item: ActivityItem) {
  const rows: Array<{ label: string; value: string }> = [];
  if (item.kind === 'transfer') {
    rows.push({ label: 'Rail', value: item.category === 'wire' ? 'Wire' : 'Instant transfer' });
  }
  if (item.kind === 'payment' && item.category !== 'p2p') {
    rows.push({ label: 'Type', value: titleCase(item.category) });
  }
  if (item.kind === 'link_payment') {
    rows.push({ label: 'Type', value: 'Payment link' });
  }
  if (item.kind === 'topup') {
    // The number is the whole point of the document: it is what proves *which*
    // phone was recharged, and the payer often was not holding it.
    rows.push({ label: 'Number', value: item.to.name });
    if (item.note) rows.push({ label: 'Bundle', value: item.note });
  }
  if (item.kind === 'donation') {
    rows.push({ label: 'Cause', value: item.to.name });
    // Named even when the donation was anonymous. Anonymity is a promise made
    // to the cause, not a reason to hand somebody a receipt they cannot use.
    rows.push({ label: 'Donor', value: item.from.name });
  }
  if (item.kind === 'remittance') {
    // A remittance receipt is the one people are asked to *produce*: at a cash
    // pickup counter, or to a bank querying an incoming credit. So it carries
    // the corridor, how it was delivered, and the partner reference — the three
    // things somebody on the other end can check against their own records.
    rows.push({ label: 'Corridor', value: item.category });
    if (item.note) rows.push({ label: 'Delivered by', value: deliveryLabel(item.note) });
    rows.push({ label: 'Recipient', value: item.to.name });
  }
  if (item.kind === 'bill') {
    // The category ("electricity") and the consumer number are what make a bill
    // receipt usable: they are what a person checks it against, and what a
    // biller's support desk asks for. The reference travels in `note`, which is
    // where the feed puts it.
    rows.push({ label: 'Bill type', value: titleCase(item.category) });
    if (item.note) rows.push({ label: 'Reference', value: item.note });
  }
  if (item.kind === 'merchant_payment') {
    // What a shop's support desk asks for: which shop, how it was paid, and
    // their own order description if the checkout carried one.
    rows.push({ label: 'Merchant', value: item.to.name });
    rows.push({ label: 'Paid with', value: 'FinFusion wallet' });
    rows.push({ label: 'Channel', value: channelLabel(item.category) });
  }
  if (item.kind === 'merchant_refund') {
    rows.push({ label: 'Refunded by', value: item.from.name });
  }
  if (item.kind === 'merchant_withdrawal') {
    // The document an owner shows their accountant: money moved from the
    // business's settled balance to them, and from which business.
    rows.push({ label: 'Business', value: item.from.name });
    rows.push({ label: 'From', value: 'Settled balance' });
  }
  if (item.kind === 'card') {
    rows.push({ label: 'Merchant', value: item.direction === 'out' ? item.to.name : item.from.name });
    if (item.note) rows.push({ label: 'Card', value: item.note });
  }
  if (item.kind === 'agent_cash') {
    // What a customer checks a counter slip against: which shop, which agent
    // code, and — for a cash-out — the cash handed over versus what left the
    // wallet with the fee.
    rows.push({ label: 'Agent', value: item.direction === 'out' ? item.to.name : item.from.name });
    if (item.note) rows.push({ label: 'Agent code', value: item.note.replace(/^Agent /, '') });
    rows.push({ label: item.direction === 'out' ? 'Cash received' : 'Cash deposited', value: `${item.amount} ${item.asset}` });
  }

  return {
    id: item.id,
    title: titleFor(item),
    status: item.status,
    asset: item.asset,
    amount: item.amount,
    fee: item.fee,
    total: item.total,
    from: { name: item.from.name, detail: item.from.detail },
    to: { name: item.to.name, detail: item.to.detail },
    note: item.note,
    occurredAt: item.occurredAt,
    entryId: item.entryId,
    rows,
  };
}

function titleFor(item: ActivityItem): string {
  if (item.kind === 'transfer') return 'Bank transfer';
  if (item.kind === 'link_payment') return 'Payment received';
  // Not "Payment sent": a bill receipt is the thing people file, forward to a
  // landlord, or take to a biller's office, and it should say what it is.
  if (item.kind === 'bill') return 'Bill payment';
  if (item.kind === 'topup') return 'Mobile top-up';
  if (item.kind === 'donation') return 'Donation receipt';
  if (item.kind === 'remittance') return 'International transfer';
  if (item.kind === 'merchant_payment') return 'Purchase receipt';
  if (item.kind === 'merchant_refund') return 'Refund received';
  if (item.kind === 'merchant_withdrawal') return 'Business withdrawal';
  if (item.kind === 'agent_cash') return item.category === 'cash_out' ? 'Cash-out at an agent' : 'Cash-in at an agent';
  if (item.kind === 'card') {
    if (item.category === 'capture') return 'Card purchase';
    if (item.category === 'refund') return 'Card refund';
    // The merchant won the dispute: the chargeback's money went back to them.
    if (item.category === 'chargeback_reversal') return 'Card dispute reversed';
    // A chargeback credit is provisional until the dispute is decided, and the
    // document says so rather than reading like a settled refund.
    return 'Card dispute credit';
  }
  return item.direction === 'out' ? 'Payment sent' : 'Payment received';
}

/** A checkout source is a database word; a receipt should say what it means. */
function channelLabel(source: string): string {
  return (
    {
      checkout: 'Online checkout',
      api: 'Online checkout',
      link: 'Payment link',
      button: 'Pay button',
      pos: 'In store (QR)',
      invoice: 'Invoice',
      subscription: 'Subscription',
    }[source] ?? titleCase(source)
  );
}

function titleCase(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/** `cash_pickup` is a database value; nobody should read one on a document. */
function deliveryLabel(method: string): string {
  return (
    { wallet: 'Wallet', bank: 'Bank account', cash_pickup: 'Cash pickup' }[method] ??
    titleCase(method)
  );
}
