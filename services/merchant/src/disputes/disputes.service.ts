import { randomUUID } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { and, asc, desc, eq, inArray, isNotNull, lte, or, sql } from 'drizzle-orm';
import { DomainError, ErrorCode, parseLimit } from '@finfusion/dto';
import { Topics, validateEvent, type EventEnvelope } from '@finfusion/events';
import { coa, merchantTemplates, toMinor } from '@finfusion/ledger-kit';
import { DB, type MerchantDb } from '../db/db.module.js';
import {
  ACTIVE_DISPUTE_STATES,
  disputeItems,
  disputes,
  merchantDebts,
  merchantMembers,
  merchants,
  payments,
  refunds,
  type DisputeDecider,
  type DisputeParty,
  type DisputeState,
  type KeyMode,
} from '../db/schema.js';
import type { Executor } from '../db/executor.js';
import { loadMerchantEnv } from '../config/env.js';
import type { MerchantRow } from '../access/merchant-access.service.js';
import { MoneyClient } from '../clients/money.client.js';
import { CardClient } from '../clients/card.client.js';
import { PaymentsClient } from '../clients/payments.client.js';
import { MerchantMetrics } from '../metrics/merchant.metrics.js';
import { SandboxClock } from '../acquiring/sandbox-clock.js';
import { enqueueEvent } from '../events/outbox.js';
import {
  isUuid,
  keysetOrder,
  keysetOrderOldest,
  keysetPage,
  keysetWhere,
  keysetWhereOldest,
  major,
  parseAmount,
  recordMerchantEvent,
  where,
} from '../acquiring/common.js';
import type { PaymentRow } from '../acquiring/views.js';
import { sandboxAvailable } from '../settlement/sandbox-balance.js';
import { S3Client } from '../storage/s3.client.js';
import {
  CUSTOMER_REASONS,
  DISPUTE_WINDOW_DAYS,
  EVIDENCE_DAYS,
  disputable,
  disputeFeeMinor,
  freezeSplit,
  frozenTotal,
  lossSplit,
  releaseSplit,
  type FreezeSplit,
} from './math.js';
import { disputeItemView, disputeView, type DisputeRow, type DisputeViewer } from './views.js';

const RETRY_BASE_MS = 5_000;
const RETRY_MAX_MS = 10 * 60_000;
/** Evidence files: what a receipt, a delivery note or a screenshot needs, and no more. */
export const MAX_FILE_BYTES = 4 * 1024 * 1024;
export const MAX_FILES_PER_DISPUTE = 20;
export const FILE_TYPES: Record<string, string> = {
  'application/pdf': 'pdf',
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'text/plain': 'txt',
};

export type Outcome = 'won' | 'lost' | 'withdrawn';
export interface UploadedFile {
  originalname: string;
  mimetype: string;
  size: number;
  buffer: Buffer;
}

/** Who acted, in the thread's terms. */
interface Actor {
  party: DisputeParty;
  id: string | null;
}

/**
 * The disputes resolution center (M06 "disputes/chargebacks resolution center
 * (both sides, evidence, ledger reversals)"; P06 "open → evidence → review →
 * resolved, both sides"; ADR-014 §3–§4; posting schemes S26–S28, S30).
 *
 * ## Two ways in
 *
 * A customer disputes a payment from FinFusion; or a cardholder disputes a card
 * purchase at the issuer, and the chargeback (S20, already posted — the
 * cardholder has their money back) arrives from card-issuing. Either way the
 * business's money behind it is frozen at once (S26) and the business answers.
 *
 * ## The freeze is planned under a lock and posted after commit
 *
 * The split is computed with the payment locked — the disputed amount less its
 * proportional fee, drawn from that payment's reserve, then its pending, then
 * `SETTLED` up to what it holds, the rest recorded as unfrozen — stored, and
 * taken off the payment's remainders, so ADR-014 §5's invariant holds and
 * settlement waits for the entry. Then S26 posts. A refusal there means
 * `SETTLED` moved between the read and the post: the plan is recomputed (an
 * entry that was refused was never recorded, so its key is free) and posted
 * again. An outage is retried with the same plan and key.
 *
 * ## Resolved three ways, each the money's exact consequence
 *
 * - **Won** (or withdrawn by the customer): S27 returns the freeze bucket by
 *   bucket — to `SETTLED` for any part whose bucket has since emptied for good —
 *   and a cardholder's chargeback is reversed through the network (S30).
 * - **Lost**: S28 repays the customer in full from the freeze, the proportional
 *   fee from income and any shortfall from platform losses (a debt the business
 *   owes); a card customer's money goes back through the network (S20); and the
 *   15.00 fee is taken from what is available, the rest owed. Each step is
 *   planned and stored before it posts, and each is keyed by the dispute, so
 *   the job can resume any of them without doing one twice.
 *
 * Test mode does all of it but post (ADR-014 §7): the buckets, the thread, the
 * events and the webhooks are real; the money is the sandbox's own books.
 */
@Injectable()
export class DisputesService {
  private readonly logger = new Logger(DisputesService.name);
  private readonly env = loadMerchantEnv();

  constructor(
    @Inject(DB) private readonly handle: MerchantDb,
    private readonly money: MoneyClient,
    private readonly card: CardClient,
    private readonly paymentsApi: PaymentsClient,
    private readonly clock: SandboxClock,
    private readonly s3: S3Client,
    private readonly metrics: MerchantMetrics,
  ) {}

  private get db() {
    return this.handle.db;
  }

  // --- Opening ---------------------------------------------------------------------------

  /** The customer disputes a live payment they made. */
  async openByCustomer(userId: string, paymentId: string, input: { amount?: unknown; reasonCode?: unknown; reason?: unknown }) {
    if (!isUuid(paymentId)) throw new DomainError(ErrorCode.NOT_FOUND, 'Payment not found');
    const [p] = await this.db
      .select()
      .from(payments)
      .where(and(eq(payments.id, paymentId), eq(payments.userId, userId), eq(payments.mode, 'live')))
      .limit(1);
    if (!p) throw new DomainError(ErrorCode.NOT_FOUND, 'Payment not found');
    const { reasonCode, reason } = parseReason(input);
    const opened = await this.open(p, {
      source: 'customer',
      amount: input.amount,
      reasonCode,
      reason,
      customerUserId: userId,
      chargebackId: null,
      actor: { party: 'customer', id: userId },
    });
    return this.forCustomer(opened);
  }

  /** Test mode: the business plays its customer, to see the whole flow without one. */
  async openTest(merchant: MerchantRow, mode: KeyMode, actorId: string, input: { paymentId?: unknown; amount?: unknown; reasonCode?: unknown; reason?: unknown }) {
    if (mode !== 'test') {
      throw new DomainError(ErrorCode.VALIDATION_ERROR, 'Only a test-mode dispute can be simulated; live disputes come from customers.', [
        { field: 'mode', issue: 'test_mode_only' },
      ]);
    }
    if (!isUuid(input.paymentId)) throw new DomainError(ErrorCode.NOT_FOUND, 'Payment not found');
    const [p] = await this.db
      .select()
      .from(payments)
      .where(and(eq(payments.id, input.paymentId), eq(payments.merchantId, merchant.id), eq(payments.mode, 'test')))
      .limit(1);
    if (!p) throw new DomainError(ErrorCode.NOT_FOUND, 'Payment not found');
    const { reasonCode, reason } = parseReason(input);
    const opened = await this.open(p, {
      source: 'customer',
      amount: input.amount,
      reasonCode,
      reason,
      customerUserId: p.userId,
      chargebackId: null,
      actor: { party: 'customer', id: actorId },
    });
    return this.forMerchant(opened);
  }

  /**
   * A cardholder's chargeback against a purchase at a FinFusion merchant,
   * delivered by card-issuing's relay. Idempotent on the chargeback: the relay
   * delivers at least once. A chargeback for a payment that is already in a
   * customer dispute takes that dispute over — the cardholder chose their
   * issuer, the money is already back with them, and the freeze stands.
   */
  async intakeChargeback(envelope: EventEnvelope): Promise<{ disputeId: string | null; opened: boolean }> {
    if (envelope?.type !== Topics.card.chargebackOpened) {
      throw new DomainError(ErrorCode.VALIDATION_ERROR, `Not a chargeback: ${String(envelope?.type)}`);
    }
    const check = validateEvent(envelope.type, envelope);
    if (!check.ok) throw new DomainError(ErrorCode.VALIDATION_ERROR, `Chargeback rejected (${check.where}): ${check.message}`);
    const e = envelope.payload as {
      chargebackId: string;
      captureId: string;
      userId: string;
      asset: string;
      amount: string;
      reasonCode: string;
      reason: string;
      initiatedBy?: string;
    };
    if (e.initiatedBy === 'acquirer') return { disputeId: null, opened: false };

    const [existing] = await this.db.select().from(disputes).where(eq(disputes.chargebackId, e.chargebackId)).limit(1);
    if (existing) return { disputeId: existing.id, opened: false };

    const [p] = await this.db
      .select()
      .from(payments)
      .where(and(eq(payments.cardCaptureId, e.captureId), eq(payments.mode, 'live')))
      .limit(1);
    // Not a payment this service took — the network forwarded it in error. Nothing to freeze.
    if (!p) return { disputeId: null, opened: false };

    const [active] = await this.db
      .select()
      .from(disputes)
      .where(and(eq(disputes.paymentId, p.id), inArray(disputes.state, [...ACTIVE_DISPUTE_STATES])))
      .limit(1);
    if (active) {
      const taken = await this.db.transaction(async (tx) => {
        // The network has already returned the money (S20): that is the card
        // leg a loss would otherwise ask for, so it is done.
        const [row] = await tx
          .update(disputes)
          .set({ source: 'chargeback', chargebackId: e.chargebackId, cardLegDone: true, updatedAt: new Date() })
          .where(and(eq(disputes.id, active.id), eq(disputes.source, 'customer'), eq(disputes.method, 'card'), eq(disputes.mode, 'live')))
          .returning();
        if (!row) return null;
        await this.item(tx, row.id, { party: 'system', id: null }, {
          kind: 'message',
          body: `The customer's card issuer returned ${e.amount} ${e.asset} to them as a chargeback (${e.reasonCode}). The dispute continues as that chargeback.`,
        });
        return row;
      });
      return { disputeId: taken?.id ?? active.id, opened: false };
    }

    const scale = await this.money.assetScale(p.asset);
    try {
      const opened = await this.open(p, {
        source: 'chargeback',
        amount: major(toMinor(e.amount, scale), scale),
        reasonCode: e.reasonCode.slice(0, 20),
        reason: e.reason.slice(0, 500),
        customerUserId: e.userId,
        chargebackId: e.chargebackId,
        actor: { party: 'system', id: null },
      });
      return { disputeId: opened.id, opened: true };
    } catch (err) {
      // A customer opened a dispute on it a moment ago: the relay retries, and
      // the next delivery takes that dispute over.
      if (err instanceof DomainError && err.details?.some((d) => d.issue === 'already_disputed')) {
        throw new Error('a customer dispute was opened concurrently; retry to take it over', { cause: err });
      }
      // Anything else the payment's own state refuses would be refused on
      // every retry, so it is answered — not left to poison the relay — and
      // logged loudly: the cardholder has their money and nothing is frozen.
      if (err instanceof DomainError) {
        this.logger.error(`chargeback ${e.chargebackId} on payment ${p.id} not taken: ${err.message}`);
        return { disputeId: null, opened: false };
      }
      throw err;
    }
  }

  private async open(
    peek: PaymentRow,
    input: {
      source: 'customer' | 'chargeback';
      amount: unknown;
      reasonCode: string;
      reason: string;
      customerUserId: string | null;
      chargebackId: string | null;
      actor: Actor;
    },
  ): Promise<DisputeRow> {
    const scale = await this.money.assetScale(peek.asset);
    const requested = input.amount === undefined || input.amount === null || input.amount === '' ? null : parseAmount(input.amount, scale);
    const now = new Date();
    const live = peek.mode === 'live';
    // SETTLED as the ledger has it, read before the lock (an HTTP call does not
    // belong inside one); a refusal at posting time re-reads it.
    const settledLedger = live ? await this.settledAvailable(peek.merchantId, peek.asset) : null;

    const row = await this.db.transaction(async (tx) => {
      const [p] = await tx.select().from(payments).where(eq(payments.id, peek.id)).for('update');
      if (p.status !== 'succeeded') {
        throw new DomainError(ErrorCode.CONFLICT, 'Only a successful payment can be disputed.', [{ issue: 'payment_not_succeeded' }]);
      }
      if (input.source === 'customer' && p.succeededAt && now.getTime() - p.succeededAt.getTime() > DISPUTE_WINDOW_DAYS * this.clock.dayLengthSeconds * 1000) {
        throw new DomainError(ErrorCode.CONFLICT, `A payment can be disputed for ${DISPUTE_WINDOW_DAYS} days after it was made.`, [
          { issue: 'dispute_window_closed' },
        ]);
      }
      const [active] = await tx
        .select({ id: disputes.id })
        .from(disputes)
        .where(and(eq(disputes.paymentId, p.id), inArray(disputes.state, [...ACTIVE_DISPUTE_STATES])))
        .limit(1);
      if (active) {
        throw new DomainError(ErrorCode.CONFLICT, 'This payment is already being disputed.', [{ issue: 'already_disputed' }]);
      }
      const [inFlight] = await tx
        .select({ id: refunds.id })
        .from(refunds)
        .where(and(eq(refunds.paymentId, p.id), eq(refunds.status, 'processing')))
        .limit(1);
      if (inFlight) {
        // A chargeback cannot be refused, so the relay is told to try again in a moment.
        if (input.source === 'chargeback') throw new Error('a refund of this payment is still in flight');
        throw new DomainError(ErrorCode.CONFLICT, 'A refund of this payment is being made. Dispute it once that has finished.', [
          { issue: 'refund_in_flight' },
        ]);
      }
      const left = disputable({ amountMinor: BigInt(p.amountMinor), refundedMinor: BigInt(p.refundedMinor), disputedMinor: BigInt(p.disputedMinor) });
      const amountMinor = requested ?? left;
      if (amountMinor <= 0n || amountMinor > left) {
        throw new DomainError(ErrorCode.VALIDATION_ERROR, `At most ${major(left, scale)} ${p.asset} of this payment can be disputed.`, [
          { field: 'amount', issue: 'exceeds_disputable' },
        ]);
      }
      const available = live ? settledLedger! : await sandboxAvailable(tx, p.merchantId, p.asset);
      const split = freezeSplit(buckets(p), amountMinor, available);

      await tx
        .update(payments)
        .set({
          reserveRemainingMinor: sql`${payments.reserveRemainingMinor} - ${split.reserveMinor.toString()}::numeric`,
          pendingRemainingMinor: sql`${payments.pendingRemainingMinor} - ${split.pendingMinor.toString()}::numeric`,
          updatedAt: now,
        })
        .where(eq(payments.id, p.id));
      const [d] = await tx
        .insert(disputes)
        .values({
          merchantId: p.merchantId,
          mode: p.mode,
          paymentId: p.id,
          customerUserId: input.customerUserId,
          source: input.source,
          chargebackId: input.chargebackId,
          // The cardholder's chargeback is the network's leg already.
          cardLegDone: input.source === 'chargeback',
          reasonCode: input.reasonCode,
          reason: input.reason,
          method: p.method,
          asset: p.asset,
          amountMinor: amountMinor.toString(),
          feeBackMinor: split.feeBackMinor.toString(),
          frozenReserveMinor: split.reserveMinor.toString(),
          frozenPendingMinor: split.pendingMinor.toString(),
          frozenSettledMinor: split.settledMinor.toString(),
          unfrozenMinor: split.unfrozenMinor.toString(),
          moneyState: live ? 'freezing' : 'frozen',
          nextAttemptAt: live ? now : null,
          evidenceDueAt: this.clock.addDays(now, EVIDENCE_DAYS),
        })
        .returning();
      await this.item(tx, d.id, input.actor, { kind: 'state', stateFrom: null, stateTo: 'open' });
      await this.item(tx, d.id, input.source === 'chargeback' ? { party: 'system', id: null } : input.actor, {
        kind: 'message',
        body: input.source === 'chargeback' ? `Chargeback ${input.reasonCode}: ${input.reason}` : input.reason,
      });
      await this.announce(tx, d, 'opened', { actor: input.actor });
      return d;
    });
    if (row.moneyState === 'freezing') return this.postFreeze(row);
    return row;
  }

  // --- The thread -------------------------------------------------------------------------

  async addMessage(d: DisputeRow, actor: Actor, body: unknown) {
    const text = typeof body === 'string' ? body.trim() : '';
    if (text.length < 1 || text.length > 4_000) {
      throw new DomainError(ErrorCode.VALIDATION_ERROR, 'message must be 1–4000 characters', [{ field: 'message', issue: 'malformed' }]);
    }
    this.assertMayAdd(d, actor.party);
    await this.db.transaction(async (tx) => {
      await this.item(tx, d.id, actor, { kind: 'message', body: text });
      await this.afterContribution(tx, d, actor, 'message');
    });
    return this.reload(d.id);
  }

  async addFile(d: DisputeRow, actor: Actor, file: UploadedFile | undefined, description: unknown) {
    if (!file || !file.buffer || file.size <= 0) {
      throw new DomainError(ErrorCode.VALIDATION_ERROR, 'Attach a file', [{ field: 'file', issue: 'required' }]);
    }
    if (file.size > MAX_FILE_BYTES) {
      throw new DomainError(ErrorCode.VALIDATION_ERROR, `A file can be at most ${MAX_FILE_BYTES / 1024 / 1024} MB`, [{ field: 'file', issue: 'too_large' }]);
    }
    if (!FILE_TYPES[file.mimetype] || !sniffMatches(file.mimetype, file.buffer)) {
      throw new DomainError(ErrorCode.VALIDATION_ERROR, 'Evidence must be a PDF, a PNG or JPEG image, or plain text', [{ field: 'file', issue: 'unsupported_type' }]);
    }
    const note = typeof description === 'string' && description.trim() !== '' ? description.trim().slice(0, 500) : null;
    this.assertMayAdd(d, actor.party);
    const [{ n }] = (await this.db.execute(sql`
      SELECT count(*)::int AS n FROM merchant.dispute_items WHERE dispute_id = ${d.id} AND kind = 'file'
    `)) as unknown as Array<{ n: number }>;
    if (n >= MAX_FILES_PER_DISPUTE) {
      throw new DomainError(ErrorCode.LIMIT_EXCEEDED, `A dispute can hold at most ${MAX_FILES_PER_DISPUTE} files`, [{ issue: 'too_many_files' }]);
    }
    const itemId = randomUUID();
    const key = `merchant/disputes/${d.id}/${itemId}.${FILE_TYPES[file.mimetype]}`;
    await this.s3.put(key, file.buffer, file.mimetype);
    await this.db.transaction(async (tx) => {
      await tx.insert(disputeItems).values({
        id: itemId,
        disputeId: d.id,
        party: actor.party,
        kind: 'file',
        body: note,
        fileKey: key,
        fileName: safeName(file.originalname, FILE_TYPES[file.mimetype]),
        contentType: file.mimetype,
        sizeBytes: file.size,
        actorId: actor.id,
      });
      await this.afterContribution(tx, d, actor, 'evidence');
    });
    return this.reload(d.id);
  }

  /** A file from the thread, for either side or the reviewer. */
  async file(d: DisputeRow, itemId: string): Promise<{ body: Buffer; filename: string; contentType: string }> {
    if (!isUuid(itemId)) throw new DomainError(ErrorCode.NOT_FOUND, 'File not found');
    const [i] = await this.db
      .select()
      .from(disputeItems)
      .where(and(eq(disputeItems.id, itemId), eq(disputeItems.disputeId, d.id), eq(disputeItems.kind, 'file')))
      .limit(1);
    if (!i?.fileKey) throw new DomainError(ErrorCode.NOT_FOUND, 'File not found');
    const body = await this.s3.get(i.fileKey);
    if (!body) throw new DomainError(ErrorCode.NOT_FOUND, 'File not found');
    return { body, filename: i.fileName!, contentType: i.contentType! };
  }

  /** The business has said what it has to say: the reviewer decides. */
  async submit(d: DisputeRow, actorId: string) {
    if (d.state !== 'open' && d.state !== 'evidence') {
      throw new DomainError(ErrorCode.CONFLICT, 'Only a dispute waiting on your response can be submitted.', [{ issue: 'not_awaiting_response' }]);
    }
    const [{ n }] = (await this.db.execute(sql`
      SELECT count(*)::int AS n FROM merchant.dispute_items
      WHERE dispute_id = ${d.id} AND party = 'merchant' AND kind IN ('message', 'file')
    `)) as unknown as Array<{ n: number }>;
    if (n === 0) {
      throw new DomainError(ErrorCode.VALIDATION_ERROR, 'Add your response or evidence before submitting.', [{ issue: 'no_evidence' }]);
    }
    await this.move(d, 'review', { party: 'merchant', id: actorId }, { submittedAt: new Date() });
    return this.reload(d.id);
  }

  /** The business concedes: lost now, without waiting for the reviewer. */
  async accept(d: DisputeRow, actorId: string) {
    return this.resolve(d, 'lost', 'merchant', actorId, 'The business accepted the dispute.');
  }

  /** The customer takes it back. Only a dispute they raised themselves. */
  async withdraw(d: DisputeRow, userId: string) {
    if (d.source !== 'customer') {
      throw new DomainError(ErrorCode.CONFLICT, 'A chargeback is withdrawn at the card issuer, not here.', [{ issue: 'chargeback' }]);
    }
    return this.resolve(d, 'withdrawn', 'customer', userId, null);
  }

  /**
   * May this account act as FinFusion's reviewer — on the queue (no dispute),
   * or on this dispute? Two rules until M13 brings platform roles:
   *
   * - the deployment's reviewer list, when it has one (`PLATFORM_REVIEWER_IDS`);
   * - **never a party**: not the customer, not anyone on the business's team.
   *   A reviewer decides where money goes, and deciding your own case is the
   *   one thing no interim arrangement may allow.
   */
  async assertReviewer(userId: string, d: DisputeRow | null): Promise<void> {
    const allowed = this.env.PLATFORM_REVIEWER_IDS;
    if (allowed.length > 0 && !allowed.includes(userId)) {
      throw new DomainError(ErrorCode.FORBIDDEN, 'Only a FinFusion dispute reviewer can do this.', [{ issue: 'not_a_reviewer' }]);
    }
    if (!d) return;
    const [member] = await this.db
      .select({ userId: merchantMembers.userId })
      .from(merchantMembers)
      .where(and(eq(merchantMembers.merchantId, d.merchantId), eq(merchantMembers.userId, userId)))
      .limit(1);
    if (d.customerUserId === userId || member) {
      throw new DomainError(ErrorCode.FORBIDDEN, 'A party to a dispute cannot review it.', [{ issue: 'party_to_dispute' }]);
    }
  }

  /** The reviewer's decision (screen admin #27), or the sandbox's stand-in for one. */
  async decide(d: DisputeRow, outcome: unknown, actorId: string, note: unknown) {
    if (outcome !== 'won' && outcome !== 'lost') {
      throw new DomainError(ErrorCode.VALIDATION_ERROR, 'outcome must be won or lost — from the business’s side', [{ field: 'outcome', issue: 'malformed' }]);
    }
    const text = typeof note === 'string' && note.trim() !== '' ? note.trim().slice(0, 1_000) : null;
    return this.resolve(d, outcome, 'platform', actorId, text);
  }

  // --- State ------------------------------------------------------------------------------

  private assertMayAdd(d: DisputeRow, party: DisputeParty) {
    const active = ACTIVE_DISPUTE_STATES.includes(d.state);
    // After submitting, the business's case is closed; the customer may still reply.
    const ok = active && (party !== 'merchant' || d.state !== 'review');
    if (!ok) {
      throw new DomainError(
        ErrorCode.CONFLICT,
        active ? 'Your response has been submitted; the reviewer is deciding.' : 'This dispute has been decided.',
        [{ issue: active ? 'submitted' : 'resolved' }],
      );
    }
  }

  /** A message or file: the business's first moves the dispute to `evidence`; either side's is news to the other. */
  private async afterContribution(tx: Executor, d: DisputeRow, actor: Actor, change: 'message' | 'evidence') {
    if (actor.party === 'merchant' && d.state === 'open') {
      await tx.update(disputes).set({ state: 'evidence', updatedAt: new Date() }).where(eq(disputes.id, d.id));
      await this.item(tx, d.id, actor, { kind: 'state', stateFrom: 'open', stateTo: 'evidence' });
      await this.announce(tx, { ...d, state: 'evidence' }, 'updated', { actor, change: 'state', previousState: 'open' });
      return;
    }
    await tx.update(disputes).set({ updatedAt: new Date() }).where(eq(disputes.id, d.id));
    await this.announce(tx, d, 'updated', { actor, change, previousState: d.state });
  }

  private async move(d: DisputeRow, to: DisputeState, actor: Actor, set: Partial<typeof disputes.$inferInsert> = {}) {
    await this.db.transaction(async (tx) => {
      const [row] = await tx
        .update(disputes)
        .set({ ...set, state: to, updatedAt: new Date() })
        .where(and(eq(disputes.id, d.id), eq(disputes.state, d.state)))
        .returning();
      if (!row) throw new DomainError(ErrorCode.CONFLICT, 'This dispute changed meanwhile. Reload it.', [{ issue: 'stale' }]);
      await this.item(tx, d.id, actor, { kind: 'state', stateFrom: d.state, stateTo: to });
      await this.announce(tx, row, 'updated', { actor, change: 'state', previousState: d.state });
    });
  }

  /**
   * The decision. Planned in one transaction — the payment's buckets, the
   * dispute's money plan, the shortfall as a debt — then posted.
   */
  private async resolve(d: DisputeRow, outcome: Outcome, by: DisputeDecider, actorId: string | null, note: string | null): Promise<DisputeRow> {
    if (!ACTIVE_DISPUTE_STATES.includes(d.state)) {
      throw new DomainError(ErrorCode.CONFLICT, 'This dispute has already been decided.', [{ issue: 'resolved' }]);
    }
    if (d.moneyState === 'freezing') {
      throw new DomainError(ErrorCode.CONFLICT, 'The funds for this dispute are still being frozen. Try again in a moment.', [{ issue: 'freeze_pending' }]);
    }
    const scale = await this.money.assetScale(d.asset);
    const live = d.mode === 'live';
    const now = new Date();
    const actor: Actor = { party: by === 'deadline' ? 'system' : by === 'platform' ? 'platform' : by, id: actorId };

    const row = await this.db.transaction(async (tx) => {
      const [cur] = await tx.select().from(disputes).where(eq(disputes.id, d.id)).for('update');
      if (!ACTIVE_DISPUTE_STATES.includes(cur.state)) {
        throw new DomainError(ErrorCode.CONFLICT, 'This dispute has already been decided.', [{ issue: 'resolved' }]);
      }
      const [p] = await tx.select().from(payments).where(eq(payments.id, cur.paymentId)).for('update');
      const set: Partial<typeof disputes.$inferInsert> = {
        state: outcome,
        decidedBy: by,
        decidedByUser: actorId,
        decisionNote: note,
        resolvedAt: now,
        updatedAt: now,
      };
      if (outcome === 'lost') {
        const fee = disputeFeeMinor(scale);
        set.disputeFeeMinor = fee.toString();
        set.moneyState = live ? 'repaying' : 'done';
        set.nextAttemptAt = live ? now : null;
        set.customerSide = live && cur.method === 'wallet' ? 'pending' : 'none';
        await tx
          .update(payments)
          .set({
            feeRemainingMinor: sql`${payments.feeRemainingMinor} - ${cur.feeBackMinor}::numeric`,
            disputedMinor: sql`${payments.disputedMinor} + ${cur.amountMinor}::numeric`,
            updatedAt: now,
          })
          .where(eq(payments.id, p.id));
        if (BigInt(cur.unfrozenMinor) > 0n) {
          await this.debt(tx, cur, 'dispute_loss', BigInt(cur.unfrozenMinor));
        }
        if (!live) {
          // The sandbox's books stand in for SETTLED: pay what they hold, owe the rest.
          const plan = lossSplit(BigInt(cur.amountMinor), splitOf(cur), fee, await sandboxAvailable(tx, cur.merchantId, cur.asset));
          set.feePaidMinor = plan.feePaidMinor.toString();
          if (plan.feeOwedMinor > 0n) await this.debt(tx, cur, 'dispute_fee', plan.feeOwedMinor);
        }
      } else {
        const back = releaseSplit(splitOf(cur), { settled: p.settledAt !== null, reserveReleased: p.reserveReleasedAt !== null });
        set.releasedReserveMinor = back.reserveMinor.toString();
        set.releasedPendingMinor = back.pendingMinor.toString();
        set.releasedSettledMinor = back.settledMinor.toString();
        // Live, something always moves: the freeze comes back (S27), and a
        // cardholder's chargeback the business won is reversed (S30).
        const moves = frozenTotal(splitOf(cur)) > 0n || cur.source === 'chargeback';
        set.moneyState = live && moves ? 'releasing' : 'done';
        set.nextAttemptAt = set.moneyState === 'releasing' ? now : null;
        // `card_leg_done` now tracks S30 — the network's leg of a win — rather than S20.
        if (cur.source === 'chargeback') set.cardLegDone = false;
        await tx
          .update(payments)
          .set({
            reserveRemainingMinor: sql`${payments.reserveRemainingMinor} + ${back.reserveMinor.toString()}::numeric`,
            pendingRemainingMinor: sql`${payments.pendingRemainingMinor} + ${back.pendingMinor.toString()}::numeric`,
            updatedAt: now,
          })
          .where(eq(payments.id, p.id));
      }
      const [row] = await tx.update(disputes).set(set).where(eq(disputes.id, cur.id)).returning();
      await this.item(tx, row.id, actor, { kind: 'state', stateFrom: cur.state, stateTo: outcome, body: note });
      await this.announce(tx, row, 'resolved', { actor });
      return row;
    });
    this.metrics.disputesResolved.inc({ outcome });
    if (row.moneyState === 'repaying') return this.postLoss(row);
    if (row.moneyState === 'releasing') return this.postRelease(row);
    return row;
  }

  // --- Money ----------------------------------------------------------------------------------

  /** S26, with the plan re-made if SETTLED moved between the read and the post. */
  private async postFreeze(d: DisputeRow): Promise<DisputeRow> {
    for (let attempt = 0; attempt < 3; attempt++) {
      const plan = splitOf(d);
      if (frozenTotal(plan) === 0n) {
        return this.patch(d.id, { moneyState: 'frozen', nextAttemptAt: null, lastError: null, attempts: 0 });
      }
      try {
        const posted = await this.money.postEntry(
          merchantTemplates.disputeFreeze({
            disputeId: d.id,
            merchantId: d.merchantId,
            asset: d.asset,
            split: { reserveMinor: plan.reserveMinor, pendingMinor: plan.pendingMinor, settledMinor: plan.settledMinor },
          }),
        );
        return this.patch(d.id, { freezeEntryId: posted.entryId, moneyState: 'frozen', nextAttemptAt: null, lastError: null, attempts: 0 });
      } catch (e) {
        if (!(e instanceof DomainError && e.code === ErrorCode.INSUFFICIENT_FUNDS)) return this.defer(d, e);
        // Refused, so never recorded: re-plan the SETTLED part against what is there now.
        const available = await this.settledAvailable(d.merchantId, d.asset).catch(() => 0n);
        const settled = plan.settledMinor < available ? plan.settledMinor : available > 0n ? available : 0n;
        const moved = plan.settledMinor - settled;
        d = await this.patch(d.id, {
          frozenSettledMinor: settled.toString(),
          unfrozenMinor: (plan.unfrozenMinor + moved).toString(),
        });
        if (moved === 0n) return this.defer(d, e);
      }
    }
    return d;
  }

  /** S27, then — for a cardholder's chargeback the business won — S30 through the network. */
  private async postRelease(d: DisputeRow): Promise<DisputeRow> {
    try {
      if (!d.releaseEntryId && frozenTotal(splitOf(d)) > 0n) {
        const posted = await this.money.postEntry(
          merchantTemplates.disputeRelease({
            disputeId: d.id,
            merchantId: d.merchantId,
            asset: d.asset,
            split: {
              reserveMinor: BigInt(d.releasedReserveMinor ?? '0'),
              pendingMinor: BigInt(d.releasedPendingMinor ?? '0'),
              settledMinor: BigInt(d.releasedSettledMinor ?? '0'),
            },
          }),
        );
        d = await this.patch(d.id, { releaseEntryId: posted.entryId });
      }
      if (d.source === 'chargeback' && d.state === 'won' && !d.cardLegDone) {
        await this.card.reverseChargeback(d.merchantId, d.chargebackId!);
        d = await this.patch(d.id, { cardLegDone: true });
      }
      return this.patch(d.id, { moneyState: 'done', nextAttemptAt: null, lastError: null, attempts: 0 });
    } catch (e) {
      return this.defer(d, e);
    }
  }

  /**
   * S28: the customer repaid (and, for a card, the network's leg), the fee
   * planned then taken, the customer's feed told. Every step is keyed by the
   * dispute and checked off as it lands, so a retry picks up where it stopped.
   */
  private async postLoss(d: DisputeRow): Promise<DisputeRow> {
    try {
      if (!d.lossEntryId) {
        const posted = await this.money.postEntry(
          merchantTemplates.disputeLoss({
            disputeId: d.id,
            merchantId: d.merchantId,
            asset: d.asset,
            frozenMinor: frozenTotal(splitOf(d)),
            feeBackMinor: BigInt(d.feeBackMinor),
            shortfallMinor: BigInt(d.unfrozenMinor),
            to: d.method === 'wallet' ? { kind: 'wallet', userId: d.customerUserId! } : { kind: 'card' },
          }),
        );
        d = await this.patch(d.id, { lossEntryId: posted.entryId });
      }
      if (d.method === 'card' && !d.cardLegDone) {
        const [p] = await this.db.select({ captureId: payments.cardCaptureId }).from(payments).where(eq(payments.id, d.paymentId));
        const scale = await this.money.assetScale(d.asset);
        const cb = await this.card.chargeback(d.merchantId, `dispute:${d.id}`, {
          captureId: p.captureId!,
          amount: major(d.amountMinor, scale)!,
          reasonCode: 'FF-LOST',
          reason: `Dispute ${d.id.slice(0, 8)} decided for the customer`,
        });
        d = await this.patch(d.id, { cardLegDone: true, chargebackId: cb.chargebackId });
      }
      if (!d.feeEntryId && BigInt(d.disputeFeeMinor) > 0n) d = await this.chargeFee(d);
      if (d.customerSide === 'pending') {
        await this.paymentsApi.refund(d.paymentId, { refundId: d.id, amountMinor: BigInt(d.amountMinor), entryId: d.lossEntryId! });
        d = await this.patch(d.id, { customerSide: 'done' });
      }
      return this.patch(d.id, { moneyState: 'done', nextAttemptAt: null, lastError: null, attempts: 0 });
    } catch (e) {
      return this.defer(d, e);
    }
  }

  /**
   * The 15.00, from what is available now; the rest a debt. The amount is
   * stored before it is posted, and only a refusal — never recorded — re-plans
   * it, so a retry after a lost reply cannot record a different amount from
   * the one the ledger took.
   */
  private async chargeFee(d: DisputeRow): Promise<DisputeRow> {
    const fee = BigInt(d.disputeFeeMinor);
    for (let attempt = 0; attempt < 2; attempt++) {
      let planned = BigInt(d.feePaidMinor);
      if (planned === 0n && !(await this.feeDebtExists(d.id))) {
        const available = await this.settledAvailable(d.merchantId, d.asset);
        planned = lossSplit(BigInt(d.amountMinor), splitOf(d), fee, available).feePaidMinor;
        d = await this.patch(d.id, { feePaidMinor: planned.toString() });
      }
      if (planned === 0n) break;
      try {
        const posted = await this.money.postEntry(
          merchantTemplates.disputeFee({ disputeId: d.id, merchantId: d.merchantId, asset: d.asset, amountMinor: planned }),
        );
        d = await this.patch(d.id, { feeEntryId: posted.entryId });
        break;
      } catch (e) {
        if (!(e instanceof DomainError && e.code === ErrorCode.INSUFFICIENT_FUNDS) || attempt === 1) throw e;
        d = await this.patch(d.id, { feePaidMinor: '0' });
      }
    }
    const owed = fee - BigInt(d.feePaidMinor);
    if (owed > 0n) await this.debt(this.db, d, 'dispute_fee', owed);
    return d;
  }

  private async feeDebtExists(disputeId: string): Promise<boolean> {
    const [row] = await this.db
      .select({ id: merchantDebts.id })
      .from(merchantDebts)
      .where(and(eq(merchantDebts.kind, 'dispute_fee'), eq(merchantDebts.sourceId, disputeId)))
      .limit(1);
    return Boolean(row);
  }

  private async debt(tx: Executor, d: DisputeRow, kind: 'dispute_loss' | 'dispute_fee', amountMinor: bigint) {
    await tx
      .insert(merchantDebts)
      .values({ merchantId: d.merchantId, mode: d.mode, asset: d.asset, kind, sourceId: d.id, amountMinor: amountMinor.toString() })
      .onConflictDoNothing();
  }

  /** Available to freeze or charge: SETTLED, less withdrawals that have not posted yet. */
  private async settledAvailable(merchantId: string, asset: string): Promise<bigint> {
    const ledger = await this.money.balance(coa.merchant(merchantId, asset, 'SETTLED').code);
    const [w] = (await this.db.execute(sql`
      SELECT COALESCE(sum(amount_minor), 0) AS n FROM merchant.withdrawals
      WHERE merchant_id = ${merchantId} AND asset = ${asset} AND status = 'processing' AND entry_id IS NULL
    `)) as unknown as Array<{ n: string }>;
    return ledger - BigInt(w.n);
  }

  private async defer(d: DisputeRow, e: unknown): Promise<DisputeRow> {
    const attempts = d.attempts + 1;
    const refused = e instanceof DomainError;
    const wait = refused ? RETRY_MAX_MS : Math.min(RETRY_BASE_MS * 2 ** Math.min(attempts - 1, 10), RETRY_MAX_MS);
    const message = (e as Error).message.slice(0, 300);
    if (refused) this.logger.error(`dispute ${d.id} (${d.moneyState}) refused: ${message}`);
    else this.logger.warn(`dispute ${d.id} (${d.moneyState}) deferred (attempt ${attempts}): ${message}`);
    return this.patch(d.id, { attempts, nextAttemptAt: new Date(Date.now() + wait), lastError: message });
  }

  // --- Events -----------------------------------------------------------------------------------

  /**
   * The integration's event (test and live) and — live — the bus, which the
   * relay turns into notifications for whichever side did not act.
   */
  private async announce(
    tx: Executor,
    d: DisputeRow,
    what: 'opened' | 'updated' | 'resolved',
    ctx: { actor: Actor; change?: 'state' | 'message' | 'evidence'; previousState?: DisputeState },
  ) {
    const scale = await this.money.assetScale(d.asset);
    const view = disputeView(d, scale, 'merchant');
    await recordMerchantEvent(tx, {
      merchantId: d.merchantId,
      mode: d.mode,
      type: `dispute.${what}`,
      objectId: d.id,
      data: { ...view, ...(ctx.change ? { change: ctx.change } : {}) },
    });
    if (d.mode !== 'live' || !d.customerUserId) return;
    const [m] = await tx
      .select({ name: merchants.displayName, owner: merchants.ownerUserId })
      .from(merchants)
      .where(eq(merchants.id, d.merchantId));
    const due = { evidenceDueAt: d.evidenceDueAt.toISOString(), evidenceDueOn: d.evidenceDueAt.toISOString().slice(0, 10) };
    const amount = view.amount;
    if (what === 'opened') {
      await enqueueEvent(tx, Topics.dispute.opened, d.id, {
        disputeId: d.id,
        paymentId: d.paymentId,
        merchantId: d.merchantId,
        merchantName: m.name,
        ownerUserId: m.owner,
        customerUserId: d.customerUserId,
        source: d.source,
        method: d.method,
        reason: d.reason,
        reasonCode: d.reasonCode,
        asset: d.asset,
        amount,
        frozen: major(frozenTotal(splitOf(d)), scale)!,
        ...due,
      });
    } else if (what === 'updated') {
      await enqueueEvent(tx, Topics.dispute.updated, d.id, {
        disputeId: d.id,
        merchantId: d.merchantId,
        merchantName: m.name,
        ownerUserId: m.owner,
        customerUserId: d.customerUserId,
        change: ctx.change ?? 'state',
        actor: ctx.actor.party === 'system' ? 'platform' : ctx.actor.party,
        state: d.state,
        previousState: ctx.previousState ?? d.state,
        evidenceDueAt: ACTIVE_DISPUTE_STATES.includes(d.state) ? due.evidenceDueAt : null,
        evidenceDueOn: due.evidenceDueOn,
        source: d.source,
        asset: d.asset,
        amount,
      });
    } else {
      const lost = d.state === 'lost';
      await enqueueEvent(tx, Topics.dispute.resolved, d.id, {
        disputeId: d.id,
        paymentId: d.paymentId,
        merchantId: d.merchantId,
        merchantName: m.name,
        ownerUserId: m.owner,
        customerUserId: d.customerUserId,
        outcome: d.state,
        source: d.source,
        method: d.method,
        asset: d.asset,
        amount,
        repaid: lost ? amount : major(0n, scale)!,
        disputeFee: major(d.disputeFeeMinor, scale)!,
        shortfall: lost ? major(d.unfrozenMinor, scale)! : major(0n, scale)!,
      });
    }
  }

  private async item(
    tx: Executor,
    disputeId: string,
    actor: Actor,
    i: { kind: 'state' | 'message'; body?: string | null; stateFrom?: DisputeState | null; stateTo?: DisputeState },
  ) {
    await tx.insert(disputeItems).values({
      disputeId,
      party: actor.party,
      kind: i.kind,
      body: i.body ?? null,
      stateFrom: i.stateFrom ?? null,
      stateTo: i.stateTo ?? null,
      actorId: actor.id,
    });
  }

  // --- Reading ------------------------------------------------------------------------------------

  async list(merchantId: string, mode: KeyMode, q: { state?: string; active?: string; limit?: string; cursor?: string }) {
    const limit = parseLimit(q.limit);
    const state = q.state && (['open', 'evidence', 'review', 'won', 'lost', 'withdrawn'] as const).includes(q.state as DisputeState) ? (q.state as DisputeState) : undefined;
    const rows = await this.db
      .select()
      .from(disputes)
      .where(
        where(
          eq(disputes.merchantId, merchantId),
          eq(disputes.mode, mode),
          state ? eq(disputes.state, state) : undefined,
          q.active === 'true' ? inArray(disputes.state, [...ACTIVE_DISPUTE_STATES]) : undefined,
          keysetWhere(disputes.createdAt, disputes.id, q.cursor),
        ),
      )
      .orderBy(...keysetOrder(disputes.createdAt, disputes.id))
      .limit(limit + 1);
    const page = keysetPage(rows, limit);
    const data = [];
    for (const d of page.data) data.push(disputeView(d, await this.money.assetScale(d.asset), 'merchant'));
    return { data, meta: page.meta };
  }

  /** The queue's headline numbers, per currency: open and at risk, due soon, won and lost in 90 days. */
  async summary(merchantId: string, mode: KeyMode, now = new Date()) {
    const soon = this.clock.addDays(now, 2);
    const since = this.clock.addDays(now, -90);
    const rows = (await this.db.execute(sql`
      SELECT asset,
        count(*) FILTER (WHERE state IN ('open', 'evidence', 'review'))::int AS active,
        COALESCE(sum(amount_minor) FILTER (WHERE state IN ('open', 'evidence', 'review')), 0) AS at_risk,
        count(*) FILTER (WHERE state IN ('open', 'evidence') AND evidence_due_at < ${soon.toISOString()}::timestamptz)::int AS due_soon,
        count(*) FILTER (WHERE state = 'won' AND resolved_at >= ${since.toISOString()}::timestamptz)::int AS won,
        count(*) FILTER (WHERE state = 'lost' AND resolved_at >= ${since.toISOString()}::timestamptz)::int AS lost,
        COALESCE(sum(amount_minor) FILTER (WHERE state = 'lost' AND resolved_at >= ${since.toISOString()}::timestamptz), 0) AS lost_amount,
        COALESCE(sum(dispute_fee_minor) FILTER (WHERE state = 'lost' AND resolved_at >= ${since.toISOString()}::timestamptz), 0) AS fees
      FROM merchant.disputes
      WHERE merchant_id = ${merchantId} AND mode = ${mode}
      GROUP BY asset ORDER BY asset
    `)) as unknown as Array<Record<string, string | number>>;
    const data = [];
    for (const r of rows) {
      const scale = await this.money.assetScale(String(r.asset));
      const won = Number(r.won);
      const lost = Number(r.lost);
      data.push({
        asset: r.asset,
        active: Number(r.active),
        atRisk: major(String(r.at_risk), scale),
        dueSoon: Number(r.due_soon),
        last90Days: {
          won,
          lost,
          winRate: won + lost === 0 ? null : Math.round((won / (won + lost)) * 1000) / 10,
          lostAmount: major(String(r.lost_amount), scale),
          disputeFees: major(String(r.fees), scale),
        },
      });
    }
    return { data, meta: { hasMore: false, nextCursor: null }, evidenceDays: EVIDENCE_DAYS, daySeconds: this.clock.dayLengthSeconds };
  }

  async getForMerchant(merchantId: string, mode: KeyMode, id: string) {
    const d = await this.rowFor({ merchantId, mode }, id);
    return this.forMerchant(d);
  }

  async rowFor(scope: { merchantId?: string; mode?: KeyMode; customerUserId?: string }, id: string): Promise<DisputeRow> {
    if (!isUuid(id)) throw new DomainError(ErrorCode.NOT_FOUND, 'Dispute not found');
    const [d] = await this.db
      .select()
      .from(disputes)
      .where(
        where(
          eq(disputes.id, id),
          scope.merchantId ? eq(disputes.merchantId, scope.merchantId) : undefined,
          scope.mode ? eq(disputes.mode, scope.mode) : undefined,
          scope.customerUserId ? and(eq(disputes.customerUserId, scope.customerUserId), eq(disputes.mode, 'live')) : undefined,
        ),
      )
      .limit(1);
    if (!d) throw new DomainError(ErrorCode.NOT_FOUND, 'Dispute not found');
    return d;
  }

  async forMerchant(d: DisputeRow) {
    return this.detail(d, 'merchant');
  }

  async forCustomer(d: DisputeRow) {
    return this.detail(d, 'customer');
  }

  async forPlatform(d: DisputeRow) {
    return this.detail(d, 'platform');
  }

  private async detail(d: DisputeRow, viewer: DisputeViewer) {
    const scale = await this.money.assetScale(d.asset);
    const [m] = await this.db.select({ name: merchants.displayName }).from(merchants).where(eq(merchants.id, d.merchantId));
    const [p] = await this.db.select().from(payments).where(eq(payments.id, d.paymentId));
    const thread = await this.db.select().from(disputeItems).where(eq(disputeItems.disputeId, d.id)).orderBy(asc(disputeItems.seq));
    return {
      ...disputeView(d, scale, viewer, { merchantName: m?.name }),
      payment: {
        id: p.id,
        amount: major(p.amountMinor, scale),
        method: p.method,
        description: p.description,
        orderReference: viewer === 'customer' ? null : p.orderReference,
        paidAt: p.succeededAt?.toISOString() ?? null,
        card: p.cardLast4 ? { last4: p.cardLast4, scheme: p.cardScheme } : null,
      },
      thread: thread.map(disputeItemView),
      /** What the reader may do next — the screens render buttons from this, never from guesses. */
      actions: actionsFor(d, viewer),
    };
  }

  /** The customer's own disputes, at every business. */
  async mine(userId: string, q: { limit?: string; cursor?: string }) {
    const limit = parseLimit(q.limit);
    const rows = await this.db
      .select({ d: disputes, name: merchants.displayName })
      .from(disputes)
      .innerJoin(merchants, eq(merchants.id, disputes.merchantId))
      .where(where(eq(disputes.customerUserId, userId), eq(disputes.mode, 'live'), keysetWhere(disputes.createdAt, disputes.id, q.cursor)))
      .orderBy(...keysetOrder(disputes.createdAt, disputes.id))
      .limit(limit + 1);
    const page = keysetPage(rows.map((r) => ({ ...r, id: r.d.id, createdAt: r.d.createdAt })), limit);
    const data = [];
    for (const r of page.data) data.push(disputeView(r.d, await this.money.assetScale(r.d.asset), 'customer', { merchantName: r.name }));
    return { data, meta: page.meta };
  }

  /** Payments the customer made to FinFusion businesses, with what of each can still be disputed. */
  async myPayments(userId: string, q: { limit?: string; cursor?: string }) {
    const limit = parseLimit(q.limit);
    const rows = await this.db
      .select({ p: payments, name: merchants.displayName })
      .from(payments)
      .innerJoin(merchants, eq(merchants.id, payments.merchantId))
      .where(
        where(
          eq(payments.userId, userId),
          eq(payments.mode, 'live'),
          eq(payments.status, 'succeeded'),
          keysetWhere(payments.createdAt, payments.id, q.cursor),
        ),
      )
      .orderBy(...keysetOrder(payments.createdAt, payments.id))
      .limit(limit + 1);
    const page = keysetPage(rows.map((r) => ({ ...r, id: r.p.id, createdAt: r.p.createdAt })), limit);
    return { data: await this.paymentsForCustomer(page.data), meta: page.meta };
  }

  /**
   * One of the customer's payments to a business, with what of it can still be
   * disputed — what the transaction detail screen asks before it offers the
   * "dispute" action (web #15, mobile #14). Someone else's payment, a test one,
   * or one that did not succeed reads as not found.
   */
  async myPayment(userId: string, paymentId: string) {
    if (!isUuid(paymentId)) throw new DomainError(ErrorCode.NOT_FOUND, 'Payment not found');
    const rows = await this.db
      .select({ p: payments, name: merchants.displayName })
      .from(payments)
      .innerJoin(merchants, eq(merchants.id, payments.merchantId))
      .where(and(eq(payments.id, paymentId), eq(payments.userId, userId), eq(payments.mode, 'live'), eq(payments.status, 'succeeded')))
      .limit(1);
    if (rows.length === 0) throw new DomainError(ErrorCode.NOT_FOUND, 'Payment not found');
    const [one] = await this.paymentsForCustomer(rows);
    return one;
  }

  /** The customer's view of their payments: the shop, the money, and whether — and how much — can be disputed. */
  private async paymentsForCustomer(rows: Array<{ p: PaymentRow; name: string }>) {
    const ids = rows.map((r) => r.p.id);
    const open = ids.length
      ? await this.db
          .select({ paymentId: disputes.paymentId, id: disputes.id, state: disputes.state })
          .from(disputes)
          .where(and(inArray(disputes.paymentId, ids), inArray(disputes.state, [...ACTIVE_DISPUTE_STATES])))
      : [];
    const data = [];
    for (const { p, name } of rows) {
      const scale = await this.money.assetScale(p.asset);
      const active = open.find((o) => o.paymentId === p.id);
      const left = disputable({ amountMinor: BigInt(p.amountMinor), refundedMinor: BigInt(p.refundedMinor), disputedMinor: BigInt(p.disputedMinor) });
      const windowEnds = p.succeededAt ? this.clock.addDays(p.succeededAt, DISPUTE_WINDOW_DAYS) : null;
      data.push({
        id: p.id,
        object: 'payment' as const,
        merchant: { id: p.merchantId, name },
        method: p.method,
        asset: p.asset,
        amount: major(p.amountMinor, scale),
        refunded: major(p.refundedMinor, scale),
        disputed: major(p.disputedMinor, scale),
        description: p.description,
        paidAt: p.succeededAt?.toISOString() ?? null,
        card: p.cardLast4 ? { last4: p.cardLast4 } : null,
        dispute: active ? { id: active.id, state: active.state } : null,
        disputable: active || (windowEnds && windowEnds < new Date()) ? major(0n, scale) : major(left, scale),
        disputeWindowEndsAt: windowEnds?.toISOString() ?? null,
      });
    }
    return data;
  }

  /**
   * The reviewer's queue (admin #27): one state at a time, `review` by default —
   * what waits on a decision. Oldest first while still being decided (what has
   * waited longest is next); newest first once decided (the recent history).
   */
  async adminQueue(q: { state?: string; limit?: string; cursor?: string }) {
    const limit = parseLimit(q.limit);
    const state = q.state && (['open', 'evidence', 'review', 'won', 'lost', 'withdrawn'] as const).includes(q.state as DisputeState) ? (q.state as DisputeState) : 'review';
    const queue = ACTIVE_DISPUTE_STATES.includes(state);
    const rows = await this.db
      .select({ d: disputes, name: merchants.displayName })
      .from(disputes)
      .innerJoin(merchants, eq(merchants.id, disputes.merchantId))
      .where(
        where(
          eq(disputes.state, state),
          // The reviewer decides live money; the sandbox's disputes are the sandbox's own.
          eq(disputes.mode, 'live'),
          (queue ? keysetWhereOldest : keysetWhere)(disputes.createdAt, disputes.id, q.cursor),
        ),
      )
      .orderBy(...(queue ? keysetOrderOldest : keysetOrder)(disputes.createdAt, disputes.id))
      .limit(limit + 1);
    const page = keysetPage(rows.map((r) => ({ ...r, id: r.d.id, createdAt: r.d.createdAt })), limit);
    const data = [];
    for (const r of page.data) data.push(disputeView(r.d, await this.money.assetScale(r.d.asset), 'platform', { merchantName: r.name }));
    return { data, meta: page.meta };
  }

  // --- The clock ----------------------------------------------------------------------------------

  /**
   * The job: a business that never answered loses at its deadline; one that
   * answered and did not submit is submitted for it; money steps that were
   * interrupted resume. `scope` narrows it to some businesses (tests).
   */
  async runDue(now = new Date(), scope?: { merchantIds: string[] }): Promise<{ expired: number; submitted: number; resumed: number }> {
    const inScope = scope ? inArray(disputes.merchantId, scope.merchantIds) : undefined;
    const due = await this.db
      .select()
      .from(disputes)
      .where(where(inArray(disputes.state, ['open', 'evidence']), lte(disputes.evidenceDueAt, now), inScope))
      .orderBy(asc(disputes.evidenceDueAt))
      .limit(50);
    let expired = 0;
    let submitted = 0;
    for (const d of due) {
      try {
        if (d.moneyState === 'freezing') continue;
        if (d.state === 'open') {
          await this.resolve(d, 'lost', 'deadline', null, 'No response before the evidence deadline.');
          expired++;
        } else {
          await this.move(d, 'review', { party: 'system', id: null }, { submittedAt: now });
          submitted++;
        }
      } catch (e) {
        this.logger.warn(`dispute ${d.id} deadline: ${(e as Error).message}`);
      }
    }
    const owed = await this.db
      .select()
      .from(disputes)
      .where(
        where(
          or(inArray(disputes.moneyState, ['freezing', 'releasing', 'repaying']), eq(disputes.customerSide, 'pending')),
          isNotNull(disputes.nextAttemptAt),
          lte(disputes.nextAttemptAt, now),
          inScope,
        ),
      )
      .orderBy(asc(disputes.nextAttemptAt))
      .limit(20);
    let resumed = 0;
    for (const d of owed) {
      const out =
        d.moneyState === 'freezing' ? await this.postFreeze(d) : d.moneyState === 'releasing' ? await this.postRelease(d) : await this.postLoss(d);
      if (out.moneyState !== d.moneyState) resumed++;
    }
    await this.refreshGauges(now);
    return { expired, submitted, resumed };
  }

  /** Dispute aging (M06 §9): open disputes by age on the sandbox clock, and the oldest's age. */
  private async refreshGauges(now: Date) {
    const day = this.clock.dayLengthSeconds;
    const [row] = (await this.db.execute(sql`
      SELECT
        count(*) FILTER (WHERE created_at > ${new Date(now.getTime() - day * 1000).toISOString()}::timestamptz)::int AS under_1d,
        count(*) FILTER (WHERE created_at <= ${new Date(now.getTime() - day * 1000).toISOString()}::timestamptz
                           AND created_at > ${new Date(now.getTime() - 7 * day * 1000).toISOString()}::timestamptz)::int AS d1_7,
        count(*) FILTER (WHERE created_at <= ${new Date(now.getTime() - 7 * day * 1000).toISOString()}::timestamptz)::int AS over_7d,
        COALESCE(EXTRACT(EPOCH FROM (${now.toISOString()}::timestamptz - min(created_at))), 0)::float AS oldest
      FROM merchant.disputes WHERE state IN ('open', 'evidence', 'review') AND mode = 'live'
    `)) as unknown as Array<{ under_1d: number; d1_7: number; over_7d: number; oldest: number }>;
    this.metrics.disputesOpen.set({ age: 'under_1d' }, Number(row?.under_1d ?? 0));
    this.metrics.disputesOpen.set({ age: '1d_to_7d' }, Number(row?.d1_7 ?? 0));
    this.metrics.disputesOpen.set({ age: 'over_7d' }, Number(row?.over_7d ?? 0));
    this.metrics.disputeOldestSeconds.set(Number(row?.oldest ?? 0));
  }

  // --- Plumbing ------------------------------------------------------------------------------------

  private async reload(id: string): Promise<DisputeRow> {
    return (await this.db.select().from(disputes).where(eq(disputes.id, id)))[0];
  }

  private async patch(id: string, set: Partial<typeof disputes.$inferInsert>): Promise<DisputeRow> {
    const [row] = await this.db
      .update(disputes)
      .set({ ...set, updatedAt: new Date() })
      .where(eq(disputes.id, id))
      .returning();
    return row;
  }

  /** The newest first, for "latest" lookups in tests and the walk. */
  async latestForPayment(paymentId: string): Promise<DisputeRow | null> {
    const [d] = await this.db.select().from(disputes).where(eq(disputes.paymentId, paymentId)).orderBy(desc(disputes.createdAt)).limit(1);
    return d ?? null;
  }
}

function parseReason(input: { reasonCode?: unknown; reason?: unknown }): { reasonCode: string; reason: string } {
  const reasonCode = input.reasonCode;
  if (typeof reasonCode !== 'string' || !(CUSTOMER_REASONS as readonly string[]).includes(reasonCode)) {
    throw new DomainError(ErrorCode.VALIDATION_ERROR, `reasonCode must be one of: ${CUSTOMER_REASONS.join(', ')}`, [{ field: 'reasonCode', issue: 'malformed' }]);
  }
  const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
  if (reason.length < 5 || reason.length > 1_000) {
    throw new DomainError(ErrorCode.VALIDATION_ERROR, 'Say what went wrong, in 5–1000 characters', [{ field: 'reason', issue: 'malformed' }]);
  }
  return { reasonCode, reason };
}

function buckets(p: PaymentRow) {
  return {
    amountMinor: BigInt(p.amountMinor),
    feeMinor: BigInt(p.feeMinor),
    reserveMinor: BigInt(p.reserveMinor),
    feeRemainingMinor: BigInt(p.feeRemainingMinor),
    reserveRemainingMinor: BigInt(p.reserveRemainingMinor),
    pendingRemainingMinor: BigInt(p.pendingRemainingMinor),
    // Lost disputes returned money a refund must not return again.
    refundedMinor: BigInt(p.refundedMinor) + BigInt(p.disputedMinor),
  };
}

function splitOf(d: DisputeRow): FreezeSplit {
  return {
    feeBackMinor: BigInt(d.feeBackMinor),
    reserveMinor: BigInt(d.frozenReserveMinor),
    pendingMinor: BigInt(d.frozenPendingMinor),
    settledMinor: BigInt(d.frozenSettledMinor),
    unfrozenMinor: BigInt(d.unfrozenMinor),
  };
}

/** What each reader may do now. */
function actionsFor(d: DisputeRow, viewer: DisputeViewer): string[] {
  const active = ACTIVE_DISPUTE_STATES.includes(d.state);
  if (!active) return [];
  if (viewer === 'merchant') {
    return d.state === 'review' ? ['accept'] : ['respond', 'upload', 'submit', 'accept'];
  }
  if (viewer === 'customer') return d.source === 'customer' ? ['respond', 'upload', 'withdraw'] : ['respond', 'upload'];
  return ['respond', 'decide'];
}

/** A file name a download header and a filesystem can both take. */
function safeName(raw: string, ext: string): string {
  const base = (raw || 'evidence')
    .replace(/\.[^.]*$/, '')
    .replace(/[^A-Za-z0-9 _.-]+/g, '_')
    .trim()
    .slice(0, 80);
  return `${base || 'evidence'}.${ext}`;
}

/** The bytes agree with the type the browser claimed — a PDF starts like a PDF. */
function sniffMatches(type: string, b: Buffer): boolean {
  if (type === 'application/pdf') return b.subarray(0, 5).toString('latin1') === '%PDF-';
  if (type === 'image/png') return b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  if (type === 'image/jpeg') return b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
  // Text: no NUL bytes in the first kilobyte.
  return !b.subarray(0, 1024).includes(0);
}
