import { Inject, Injectable, Logger } from '@nestjs/common';
import { and, desc, eq, inArray, isNotNull, lte, or, sql } from 'drizzle-orm';
import { DomainError, ErrorCode } from '@finfusion/dto';
import { Topics } from '@finfusion/events';
import { merchantTemplates } from '@finfusion/ledger-kit';
import { DB, type MerchantDb } from '../db/db.module.js';
import type { Executor } from '../db/executor.js';
import {
  checkoutSessions,
  customers,
  merchants,
  orders,
  paymentLinks,
  paymentMandates,
  payments,
  subscriptions,
  type KeyMode,
  type PaymentMethod,
  type PaymentSource,
} from '../db/schema.js';
import type { MerchantRow } from '../access/merchant-access.service.js';
import { MoneyClient } from '../clients/money.client.js';
import { PaymentsClient } from '../clients/payments.client.js';
import { CardClient, type CardAuthorization } from '../clients/card.client.js';
import { MerchantMetrics } from '../metrics/merchant.metrics.js';
import { enqueueEvent } from '../events/outbox.js';
import { keyFromHex, open, seal } from '../crypto/secrets.js';
import { loadMerchantEnv } from '../config/env.js';
import { CustomersService, mandateView } from './customers.service.js';
import { assertCanTakePayments, assertChargeable, CheckoutSessionsService, type SessionRow } from './sessions.service.js';
import { SandboxClock } from './sandbox-clock.js';
import { price, type Price } from './pricing.js';
import { checkMetadata, isUuid, major, parseAmount, recordMerchantEvent } from './common.js';
import { attemptView, paymentView, type PaymentRow } from './views.js';
import { applyInvoicePayment } from '../invoicing/apply-payment.js';
import { applySubscriptionFailure, applySubscriptionPayment } from '../subscriptions/apply-outcome.js';
import type { BillingClock } from '../subscriptions/billing.js';

/** What the hosted page must do next to finish a payment. */
export interface NextAction {
  type: 'three_ds';
  challengeId: string;
  expiresAt: string | null;
  /**
   * The card network's authorization, so the page can ask the card service for
   * a fresh code (`POST /3ds/challenge`) — the cardholder's own route. Live only.
   */
  authorizationId?: string;
  /** Sandbox only — there is no phone to send the code to. */
  demoCode?: string;
  /** True for a test-mode challenge, answered with the fixed sandbox code. */
  test?: boolean;
}

export interface AttemptResult {
  payment: ReturnType<typeof attemptView>;
  session: { id: string; status: string; successUrl: string | null };
  nextAction: NextAction | null;
}

export interface PayRequest {
  method: PaymentMethod;
  cardId?: string;
  savePaymentMethod?: boolean;
  /** `tap` at a point-of-sale session: the card's contactless control decides. */
  presentment?: 'online' | 'tap';
}

export interface Payer {
  userId: string;
  tier?: string;
  stepUp: boolean;
}

export type TestOutcome = 'succeed' | 'decline' | 'three_ds';
export const TEST_OUTCOMES: readonly TestOutcome[] = ['succeed', 'decline', 'three_ds'];

/** The fixed code that answers a test-mode 3-D Secure challenge. Printed on the test checkout. */
export const TEST_THREE_DS_CODE = '424242';

/** An outcome inside the engine: the row as it now stands, and why it failed if it did. */
interface Outcome {
  payment: PaymentRow;
  error?: DomainError;
  nextAction?: NextAction;
}

const RETRY_BASE_MS = 5_000;
const RETRY_MAX_MS = 10 * 60_000;

/**
 * The acquiring engine (M06): a customer's payment at a checkout, and a
 * merchant's charge on a saved method, from the first check to the money in
 * the merchant's buckets.
 *
 * ## The order is the design
 *
 * **Wallet (S21).** Payments is asked first — the customer's limits, velocity
 * and step-up, the same gate every outgoing movement passes (ADR-010) — and
 * records the payment pending, so it counts from that moment. Then S21 posts.
 * Then payments is told the outcome, for the customer's feed.
 *
 * **Card (S22).** The card network authorizes (3-D Secure if the issuer asks),
 * the acquirer captures, and only then does S22 post. Posting S22 before a
 * capture would be money created from nothing; a capture with no S22 is a
 * reconciliation break the job below repairs.
 *
 * ## Uncertainty is a state, not an error
 *
 * Every call after the first can time out *after* succeeding. Each one carries
 * an idempotency key derived from the payment id (`merchant-pay:`, `cit:`,
 * `capture:`), so the answer to "did that happen?" is always "ask again with
 * the same key". A payment in that state stays `processing` with a
 * `next_attempt_at`, the checkout page keeps polling, and `reconcile()` asks
 * again — rather than guessing, and rather than telling a customer "failed"
 * about money that moved.
 */
@Injectable()
export class AcquiringService {
  private readonly logger = new Logger(AcquiringService.name);
  private readonly key = keyFromHex(loadMerchantEnv().MERCHANT_SECRET_KEY);

  constructor(
    @Inject(DB) private readonly handle: MerchantDb,
    private readonly money: MoneyClient,
    private readonly paymentsApi: PaymentsClient,
    private readonly card: CardClient,
    private readonly customers: CustomersService,
    private readonly sessions: CheckoutSessionsService,
    private readonly clock: SandboxClock,
    private readonly metrics: MerchantMetrics,
  ) {}

  private get db() {
    return this.handle.db;
  }

  private get billingClock(): BillingClock {
    return { dayMs: this.clock.dayLengthSeconds * 1000, accelerated: this.clock.accelerated };
  }

  // --- The hosted checkout, live ------------------------------------------------------------

  /**
   * A signed-in customer pays a live checkout session.
   *
   * Failures are recorded on the attempt and the session reopens, then the
   * reason is thrown with its own code — `step_up_required`, `declined` with
   * the card's issue, `limit_exceeded` — so the page can offer the right next
   * step, not a generic error.
   */
  async pay(sessionId: string, payer: Payer, req: PayRequest): Promise<AttemptResult> {
    const session = await this.sessionById(sessionId);
    if (session.mode === 'test') {
      throw new DomainError(ErrorCode.VALIDATION_ERROR, 'This is a test checkout — choose a test outcome instead.', [
        { issue: 'test_session' },
      ]);
    }
    const merchant = await this.merchant(session.merchantId);
    assertCanTakePayments(merchant, 'live');
    this.assertPayable(session);
    this.assertMethod(session, req);
    if (session.source === 'subscription' && session.sourceRef) {
      // A subscription is paid by its subscriber: whoever starts it becomes
      // that, and nobody else can pay it with their own saved method after.
      const [sub] = await this.db.select({ userId: subscriptions.userId }).from(subscriptions).where(eq(subscriptions.id, session.sourceRef));
      if (sub?.userId && sub.userId !== payer.userId) {
        throw new DomainError(ErrorCode.FORBIDDEN, 'This subscription belongs to another FinFusion account. Sign in as its subscriber to pay it.', [
          { issue: 'other_subscriber' },
        ]);
      }
    }

    const save = session.savePaymentMethod || req.savePaymentMethod === true;
    // A saved wallet is a standing permission to move the customer's money
    // without them present; it is granted under a fresh confirmation of who
    // they are, as the card network asks for 3-D Secure before saving a card.
    if (save && req.method === 'wallet' && !payer.stepUp) {
      throw new DomainError(
        ErrorCode.STEP_UP_REQUIRED,
        'Letting this business charge your FinFusion wallet later needs you to confirm it is you.',
        [{ issue: 'mandate_consent' }],
      );
    }

    const customerId = session.customerId ?? (await this.customers.ensureForUser(merchant.id, 'live', payer.userId));
    const payment = await this.startAttempt(session, { method: req.method, userId: payer.userId, customerId, save });

    const outcome =
      req.method === 'wallet'
        ? await this.runWallet(payment, merchant, { tier: payer.tier, stepUp: payer.stepUp })
        : await this.runCard(payment, merchant, {
            userId: payer.userId,
            cardId: req.cardId!,
            channel: req.presentment === 'tap' ? 'contactless' : 'online',
          });
    return this.answer(outcome);
  }

  /**
   * After the customer answered 3-D Secure on the card's own route, the page
   * asks the merchant side to finish: capture and post if the issuer approved.
   */
  async confirm(sessionId: string, userId: string | null): Promise<AttemptResult> {
    const session = await this.sessionById(sessionId);
    const [p] = await this.db
      .select()
      .from(payments)
      .where(and(eq(payments.sessionId, session.id), inArray(payments.status, ['requires_action', 'processing', 'succeeded'])))
      .orderBy(desc(payments.createdAt))
      .limit(1);
    // A stranger's session, or someone else's attempt on it, reads as nothing to confirm.
    if (!p || (session.mode === 'live' && p.userId !== userId)) {
      throw new DomainError(ErrorCode.NOT_FOUND, 'No payment is waiting on this checkout');
    }
    if (p.status !== 'requires_action') return this.answer({ payment: p });
    if (session.mode === 'test') {
      throw new DomainError(ErrorCode.VALIDATION_ERROR, 'Answer a test challenge with the test code.', [{ issue: 'test_session' }]);
    }
    const merchant = await this.merchant(p.merchantId);
    return this.answer(await this.resumeChallenge(p, merchant));
  }

  // --- The hosted checkout, test mode ----------------------------------------------------------

  /**
   * A test-mode checkout, paid with a chosen outcome and no money (ADR-014 §7).
   * No FinFusion sign-in: a merchant testing their integration should not need
   * a funded account, and nothing here reaches one.
   */
  async testPay(sessionId: string, req: PayRequest & { outcome: TestOutcome; email?: string | null }): Promise<AttemptResult> {
    const session = await this.sessionById(sessionId);
    if (session.mode !== 'test') {
      throw new DomainError(ErrorCode.VALIDATION_ERROR, 'Only a test checkout can be paid with a test outcome.', [
        { issue: 'live_session' },
      ]);
    }
    const merchant = await this.merchant(session.merchantId);
    assertCanTakePayments(merchant, 'test');
    this.assertPayable(session);
    this.assertMethod(session, { ...req, cardId: req.method === 'card' ? (req.cardId ?? '00000000-0000-4000-8000-000000004242') : undefined });
    if (req.outcome === 'three_ds' && req.method !== 'card') {
      throw new DomainError(ErrorCode.VALIDATION_ERROR, '3-D Secure applies to cards only.', [{ field: 'outcome', issue: 'card_only' }]);
    }

    const customerId = session.customerId ?? (req.email ? await this.testCustomer(merchant.id, req.email) : null);
    const save = session.savePaymentMethod || req.savePaymentMethod === true;
    let p = await this.startAttempt(session, { method: req.method, userId: null, customerId, save });
    if (req.method === 'card') p = await this.patch(p.id, { cardLast4: '4242', cardScheme: 'visa' });

    if (req.outcome === 'decline') {
      const code = req.method === 'card' ? 'card_declined' : 'insufficient_funds';
      const message = req.method === 'card' ? 'The test card was declined.' : 'The test wallet has too little money.';
      return this.answer(await this.fail(p, code, message, { error: ErrorCode.DECLINED }));
    }
    if (req.outcome === 'three_ds') {
      const challengeId = crypto.randomUUID();
      const next = await this.requireAction(p, {
        challengeId,
        expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
      });
      return this.answer({ payment: next, nextAction: { type: 'three_ds', challengeId, expiresAt: null, demoCode: TEST_THREE_DS_CODE, test: true } });
    }
    return this.answer(await this.succeed(p, merchant, { entryId: null }));
  }

  /** Answers a test-mode challenge: the fixed code approves, `deny` declines, anything else is wrong. */
  async testConfirm(sessionId: string, answer: { code?: string; decision?: 'approve' | 'deny' }): Promise<AttemptResult> {
    const session = await this.sessionById(sessionId);
    if (session.mode !== 'test') throw new DomainError(ErrorCode.NOT_FOUND, 'No payment is waiting on this checkout');
    const [p] = await this.db
      .select()
      .from(payments)
      .where(and(eq(payments.sessionId, session.id), eq(payments.status, 'requires_action')))
      .limit(1);
    if (!p) throw new DomainError(ErrorCode.NOT_FOUND, 'No payment is waiting on this checkout');
    const merchant = await this.merchant(p.merchantId);
    if (answer.decision === 'deny') {
      return this.answer(await this.fail(p, 'cardholder_declined', 'You declined the payment.', { error: ErrorCode.DECLINED }));
    }
    if (answer.code !== TEST_THREE_DS_CODE) {
      throw new DomainError(ErrorCode.VALIDATION_ERROR, `That is not the test code. Use ${TEST_THREE_DS_CODE}.`, [
        { field: 'code', issue: 'wrong_code' },
      ]);
    }
    const approved = await this.patch(p.id, { threeDs: true });
    return this.answer(await this.succeed(approved, merchant, { entryId: null }));
  }

  // --- Merchant-initiated: a charge on a saved method -----------------------------------------

  /**
   * `POST /merchant-api/payments/charge`: charge a customer's saved method with
   * no customer present (a subscription cycle, an account top-up).
   *
   * Answers with the payment whatever happened — a server integration wants the
   * object with `status: failed` and a reason, not an exception to parse.
   */
  async charge(
    merchant: MerchantRow,
    mode: KeyMode,
    input: {
      mandateId?: unknown;
      amount?: unknown;
      asset?: unknown;
      description?: unknown;
      orderReference?: unknown;
      metadata?: unknown;
      testOutcome?: unknown;
    },
    source: PaymentSource = 'api',
  ) {
    assertCanTakePayments(merchant, mode);
    if (!isUuid(input.mandateId)) throw new DomainError(ErrorCode.NOT_FOUND, 'Saved payment method not found');
    const asset = typeof input.asset === 'string' && input.asset ? input.asset.toUpperCase() : merchant.defaultAsset;
    if (!(await this.money.fiatAssets()).includes(asset)) {
      throw new DomainError(ErrorCode.VALIDATION_ERROR, `${asset} is not a currency this merchant can charge`, [
        { field: 'asset', issue: 'unsupported' },
      ]);
    }
    const scale = await this.money.assetScale(asset);
    const amountMinor = parseAmount(input.amount, scale);
    assertChargeable(amountMinor, scale, asset);
    if (mode === 'live' && input.testOutcome !== undefined) {
      throw new DomainError(ErrorCode.VALIDATION_ERROR, 'testOutcome is for test mode only', [{ field: 'testOutcome', issue: 'test_only' }]);
    }
    const row = await this.chargeMandate(merchant, mode, input.mandateId, {
      amountMinor,
      asset,
      description: textOrNull(input.description, 'description', 200),
      orderReference: textOrNull(input.orderReference, 'orderReference', 100),
      metadata: checkMetadata(input.metadata),
      testOutcome: input.testOutcome,
      source,
    });
    return paymentView(row, scale);
  }

  /**
   * The engine's merchant-initiated charge on a saved method, for callers that
   * have already validated what they ask for — the server API above, and the
   * subscription billing job, which passes `subscription` to tie the payment
   * to the period it pays (P6.6). Answers with the payment row as it stands:
   * `succeeded`, `failed` with a reason, or `processing` if the outcome is not
   * known yet (the reconciliation job finishes it, and the subscription hears
   * then, inside that transaction).
   *
   * A mandate that is missing or revoked is refused *before* a payment exists.
   */
  async chargeMandate(
    merchant: MerchantRow,
    mode: KeyMode,
    mandateId: string,
    input: {
      amountMinor: bigint;
      asset: string;
      description: string | null;
      orderReference?: string | null;
      metadata?: Record<string, string>;
      testOutcome?: unknown;
      source: PaymentSource;
      subscription?: { id: string; cycleId: string };
    },
  ): Promise<PaymentRow> {
    assertCanTakePayments(merchant, mode);
    const mandate = await this.customers.mandate(merchant.id, mode, mandateId);
    if (mandate.status !== 'active') {
      throw new DomainError(ErrorCode.CONFLICT, 'This saved payment method was revoked and cannot be charged.', [
        { field: 'mandateId', issue: 'mandate_revoked' },
      ]);
    }
    const outcome: TestOutcome = mode === 'test' && TEST_OUTCOMES.includes(input.testOutcome as TestOutcome) ? (input.testOutcome as TestOutcome) : 'succeed';

    const [p] = await this.db
      .insert(payments)
      .values({
        merchantId: merchant.id,
        mode,
        customerId: mandate.customerId,
        userId: mandate.userId,
        mandateId: mandate.id,
        subscriptionId: input.subscription?.id ?? null,
        subscriptionCycleId: input.subscription?.cycleId ?? null,
        method: mandate.method,
        source: input.source,
        initiatedBy: 'merchant',
        asset: input.asset,
        amountMinor: input.amountMinor.toString(),
        description: input.description,
        orderReference: input.orderReference ?? null,
        metadata: input.metadata ?? {},
        cardLast4: mandate.cardLast4,
        cardScheme: mandate.cardScheme,
      })
      .returning();

    let result: Outcome;
    if (mode === 'test') {
      result =
        outcome === 'succeed'
          ? await this.succeed(p, merchant, { entryId: null })
          : await this.fail(p, mandate.method === 'card' ? 'card_declined' : 'insufficient_funds', 'Declined (test outcome).');
    } else if (mandate.method === 'wallet') {
      // No customer present, so no token and no fresh step-up: the tier is
      // looked up by payments, and the mandate is the consent (it was granted
      // under a step-up, above). Limits and velocity still apply in full.
      result = await this.runWallet(p, merchant, { tier: undefined, stepUp: true });
    } else {
      const token = open({ ciphertext: mandate.cardTokenEnc!, iv: mandate.cardTokenIv!, tag: mandate.cardTokenTag! }, this.key);
      result = await this.runMerchantInitiatedCard(p, merchant, token);
    }
    return result.payment;
  }

  // --- The engine -----------------------------------------------------------------------------------

  private async runWallet(p: PaymentRow, merchant: MerchantRow, ctx: { tier: string | undefined; stepUp: boolean }): Promise<Outcome> {
    try {
      await this.paymentsApi.authorize({
        paymentId: p.id,
        userId: p.userId!,
        tier: ctx.tier,
        hasStepUp: ctx.stepUp,
        merchantId: merchant.id,
        merchantName: merchant.displayName,
        source: p.source,
        description: p.description,
        asset: p.asset,
        amountMinor: BigInt(p.amountMinor),
      });
    } catch (e) {
      if (e instanceof DomainError) {
        // Refused by the customer's own limits: nothing was recorded there.
        return this.fail(p, issueOf(e), e.message, { error: e.code, details: e.details });
      }
      // Payments may or may not have recorded it pending. Failing it here and
      // telling payments "failed" later (customer_side = pending) is the one
      // order in which the customer's limits are never left holding money that
      // did not move.
      this.logger.warn(`payments unreachable authorizing ${p.id}: ${(e as Error).message}`);
      return this.fail(p, 'service_unavailable', 'We could not check this payment. Nothing was charged — please try again.', {
        error: ErrorCode.SERVICE_UNAVAILABLE,
        customerSide: 'pending',
      });
    }
    return this.postWallet(p, merchant);
  }

  /** S21. Safe to call again for the same payment: the idempotency key makes a repeat a replay. */
  private async postWallet(p: PaymentRow, merchant: MerchantRow): Promise<Outcome> {
    const scale = await this.money.assetScale(p.asset);
    const priced = price('wallet', BigInt(p.amountMinor), scale);
    try {
      const posted = await this.money.postEntry(
        merchantTemplates.paymentFromWallet({
          paymentId: p.id,
          merchantId: merchant.id,
          customerId: p.userId!,
          asset: p.asset,
          grossMinor: BigInt(p.amountMinor),
          feeMinor: priced.feeMinor,
          reserveMinor: priced.reserveMinor,
        }),
      );
      return this.succeed(p, merchant, { entryId: posted.entryId, priced });
    } catch (e) {
      if (e instanceof DomainError && e.code === ErrorCode.INSUFFICIENT_FUNDS) {
        return this.fail(p, 'insufficient_funds', 'Your FinFusion balance is too low for this payment.', {
          error: ErrorCode.INSUFFICIENT_FUNDS,
          customerSide: 'pending',
        });
      }
      if (e instanceof DomainError) {
        this.logger.error(`ledger refused S21 for payment ${p.id}: ${e.message}`);
        return this.fail(p, 'ledger_rejected', 'This payment could not be completed.', { error: ErrorCode.INTERNAL, customerSide: 'pending' });
      }
      return this.defer(p, `S21: ${(e as Error).message}`);
    }
  }

  private async runCard(p: PaymentRow, merchant: MerchantRow, ctx: { userId: string; cardId: string; channel: 'online' | 'contactless' }): Promise<Outcome> {
    let auth: CardAuthorization;
    try {
      await this.card.register(merchant.id, networkProfile(merchant));
      auth = await this.card.cardholderAuthorize(merchant.id, `cit:${p.id}`, {
        userId: ctx.userId,
        cardId: ctx.cardId,
        amount: major(p.amountMinor, await this.money.assetScale(p.asset))!,
        asset: p.asset,
        storeCredential: p.saveMandate,
        channel: ctx.channel,
      });
    } catch (e) {
      if (e instanceof DomainError) return this.fail(p, issueOf(e), e.message, { error: e.code, details: e.details });
      // Before an authorization id exists there is nothing to ask again about:
      // a hold the network placed after we stopped listening expires by itself
      // (the card service's expiry job), and the customer can simply retry.
      this.logger.warn(`card network unreachable authorizing ${p.id}: ${(e as Error).message}`);
      return this.fail(p, 'card_network_unavailable', 'The card network did not answer. Nothing was charged — please try again.', {
        error: ErrorCode.SERVICE_UNAVAILABLE,
      });
    }
    const credential = auth.credential ? seal(auth.credential.token, this.key) : null;
    const withAuth = await this.patch(p.id, {
      cardAuthorizationId: auth.authorizationId,
      cardLast4: auth.card?.last4 ?? null,
      cardScheme: auth.card?.scheme ?? null,
      ...(credential
        ? {
            credentialEnc: credential.ciphertext,
            credentialIv: credential.iv,
            credentialTag: credential.tag,
            cardExpMonth: auth.credential!.expMonth,
            cardExpYear: auth.credential!.expYear,
          }
        : {}),
    });
    if (auth.status === 'pending_3ds') {
      const next = await this.requireAction(withAuth, { challengeId: auth.challengeId!, expiresAt: auth.expiresAt ?? null });
      return {
        payment: next,
        nextAction: {
          type: 'three_ds',
          challengeId: auth.challengeId!,
          expiresAt: auth.expiresAt ?? null,
          authorizationId: auth.authorizationId,
          demoCode: auth.demoCode,
        },
      };
    }
    return this.captureAndPost(withAuth, merchant);
  }

  private async runMerchantInitiatedCard(p: PaymentRow, merchant: MerchantRow, token: string): Promise<Outcome> {
    let auth: CardAuthorization;
    try {
      await this.card.register(merchant.id, networkProfile(merchant));
      auth = await this.card.merchantAuthorize(merchant.id, `mit:${p.id}`, {
        token,
        amount: major(p.amountMinor, await this.money.assetScale(p.asset))!,
        asset: p.asset,
      });
    } catch (e) {
      if (e instanceof DomainError) return this.fail(p, issueOf(e), e.message, { error: e.code, details: e.details });
      return this.fail(p, 'card_network_unavailable', 'The card network did not answer. Nothing was charged.', {
        error: ErrorCode.SERVICE_UNAVAILABLE,
      });
    }
    const withAuth = await this.patch(p.id, { cardAuthorizationId: auth.authorizationId });
    return this.captureAndPost(withAuth, merchant);
  }

  /** Where a 3-D Secure payment stands on the network, acted on. */
  private async resumeChallenge(p: PaymentRow, merchant: MerchantRow): Promise<Outcome> {
    const view = await this.card.read(merchant.id, p.cardAuthorizationId!);
    if (view.status === 'pending_3ds') {
      return {
        payment: p,
        nextAction: view.challenge
          ? { type: 'three_ds', challengeId: view.challenge.challengeId, expiresAt: view.challenge.expiresAt, authorizationId: p.cardAuthorizationId! }
          : undefined,
      };
    }
    if (['approved', 'captured', 'partially_captured'].includes(view.status)) {
      const approved = await this.patch(p.id, { status: 'processing', threeDs: true });
      return this.captureAndPost(approved, merchant);
    }
    return this.fail(p, view.declineCode ?? 'three_ds_failed', view.declineReason ?? 'The card payment was not approved.', {
      error: ErrorCode.DECLINED,
    });
  }

  /** Capture (idempotent on the payment), then S22. */
  private async captureAndPost(p: PaymentRow, merchant: MerchantRow): Promise<Outcome> {
    let captureId = p.cardCaptureId;
    if (!captureId) {
      try {
        const cap = await this.card.capture(merchant.id, `capture:${p.id}`, p.cardAuthorizationId!);
        captureId = cap.captureId;
        p = await this.patch(p.id, { cardCaptureId: captureId });
      } catch (e) {
        if (e instanceof DomainError) {
          return this.fail(p, 'capture_failed', `The card payment could not be completed: ${e.message}`, { error: ErrorCode.DECLINED });
        }
        return this.defer(p, `capture: ${(e as Error).message}`);
      }
    }
    const scale = await this.money.assetScale(p.asset);
    const priced = price('card', BigInt(p.amountMinor), scale);
    try {
      const posted = await this.money.postEntry(
        merchantTemplates.paymentByCard({
          paymentId: p.id,
          merchantId: merchant.id,
          captureId,
          asset: p.asset,
          grossMinor: BigInt(p.amountMinor),
          feeMinor: priced.feeMinor,
          reserveMinor: priced.reserveMinor,
        }),
      );
      return this.succeed(p, merchant, { entryId: posted.entryId, priced });
    } catch (e) {
      // Captured, not yet posted: the one state that must never be abandoned.
      // Every path retries it; a ledger refusal here is a bug and is logged loud.
      if (e instanceof DomainError) this.logger.error(`ledger refused S22 for captured payment ${p.id}: ${e.message}`);
      return this.defer(p, `S22: ${(e as Error).message}`);
    }
  }

  // --- State changes ------------------------------------------------------------------------------------

  private async startAttempt(
    session: SessionRow,
    input: { method: PaymentMethod; userId: string | null; customerId: string | null; save: boolean },
  ): Promise<PaymentRow> {
    try {
      return await this.db.transaction(async (tx) => {
        const [moved] = await tx
          .update(checkoutSessions)
          .set({ status: 'processing', lastErrorCode: null, lastErrorMessage: null, updatedAt: new Date() })
          .where(and(eq(checkoutSessions.id, session.id), eq(checkoutSessions.status, 'open')))
          .returning();
        if (!moved) throw inProgress();
        const [p] = await tx
          .insert(payments)
          .values({
            merchantId: session.merchantId,
            mode: session.mode,
            sessionId: session.id,
            customerId: input.customerId,
            userId: input.userId,
            method: input.method,
            source: session.source,
            asset: session.asset,
            amountMinor: session.amountMinor,
            description: session.description,
            orderReference: session.orderReference,
            metadata: session.metadata,
            saveMandate: input.save,
          })
          .returning();
        return p;
      });
    } catch (e) {
      if ((e as { code?: string }).code === '23505') throw inProgress();
      throw e;
    }
  }

  private async requireAction(p: PaymentRow, challenge: { challengeId: string; expiresAt: string | null }): Promise<PaymentRow> {
    return this.db.transaction(async (tx) => {
      const [updated] = await tx
        .update(payments)
        .set({
          status: 'requires_action',
          challengeId: challenge.challengeId,
          threeDs: true,
          nextAttemptAt: new Date(Date.now() + 15_000),
          updatedAt: new Date(),
        })
        .where(eq(payments.id, p.id))
        .returning();
      if (p.sessionId) {
        await tx
          .update(checkoutSessions)
          .set({ status: 'requires_action', updatedAt: new Date() })
          .where(eq(checkoutSessions.id, p.sessionId));
      }
      await recordMerchantEvent(tx, {
        merchantId: p.merchantId,
        mode: p.mode,
        type: 'payment.requires_action',
        objectId: p.id,
        data: { id: p.id, sessionId: p.sessionId, action: 'three_ds' },
      });
      return updated;
    });
  }

  /**
   * The payment succeeded: price it, fill its buckets, date its settlement and
   * reserve release, complete the session, open the order, save the method if
   * asked — and tell the merchant, the bus and (for a wallet) payments. One
   * transaction for everything in this schema, so a crash leaves either all of
   * it or none of it; the calls to other services come after, and are retried.
   */
  private async succeed(p: PaymentRow, merchant: MerchantRow, input: { entryId: string | null; priced?: Price }): Promise<Outcome> {
    const scale = await this.money.assetScale(p.asset);
    const priced = input.priced ?? price(p.method, BigInt(p.amountMinor), scale);
    const now = new Date();
    const liveWallet = p.mode === 'live' && p.method === 'wallet';

    const result = await this.db.transaction(async (tx) => {
      const [done] = await tx
        .update(payments)
        .set({
          status: 'succeeded',
          feeMinor: priced.feeMinor.toString(),
          reserveMinor: priced.reserveMinor.toString(),
          netMinor: priced.netMinor.toString(),
          feeRemainingMinor: priced.feeMinor.toString(),
          reserveRemainingMinor: priced.reserveMinor.toString(),
          pendingRemainingMinor: priced.netMinor.toString(),
          entryId: input.entryId,
          customerSide: liveWallet ? 'pending' : 'none',
          settleAfter: this.clock.settleAfter(now),
          reserveReleaseAfter: this.clock.reserveReleaseAfter(now),
          succeededAt: now,
          nextAttemptAt: liveWallet ? now : null,
          credentialEnc: null,
          credentialIv: null,
          credentialTag: null,
          failureCode: null,
          failureMessage: null,
          updatedAt: now,
        })
        .where(and(eq(payments.id, p.id), inArray(payments.status, ['processing', 'requires_action'])))
        .returning();
      // Someone else finished it first (the job and the page, racing): theirs stands.
      if (!done) return null;

      let session: SessionRow | null = null;
      if (done.sessionId) {
        [session] = await tx
          .update(checkoutSessions)
          .set({ status: 'completed', paymentId: done.id, completedAt: now, updatedAt: now })
          .where(eq(checkoutSessions.id, done.sessionId))
          .returning();
        if (session.sourceRef && (session.source === 'link' || session.source === 'pos')) {
          // Counted on success, not on opening: a link with five uses is five
          // sales. Capped rather than checked, so a race past the limit is
          // absorbed instead of rolling back a payment that already moved money.
          await tx
            .update(paymentLinks)
            .set({
              uses: sql`LEAST(${paymentLinks.uses} + 1, COALESCE(${paymentLinks.maxUses}, ${paymentLinks.uses} + 1))`,
              active: sql`CASE WHEN ${paymentLinks.maxUses} IS NOT NULL AND ${paymentLinks.uses} + 1 >= ${paymentLinks.maxUses} THEN false ELSE ${paymentLinks.active} END`,
              updatedAt: now,
            })
            .where(eq(paymentLinks.id, session.sourceRef));
        }
        if (session.sourceRef && session.source === 'invoice') {
          // In this transaction: the invoice is paid exactly when its money moved.
          await applyInvoicePayment(tx, {
            invoiceId: session.sourceRef,
            paymentId: done.id,
            amountMinor: BigInt(done.amountMinor),
            merchant,
            mode: done.mode,
            scale,
            now,
          });
        }
      }

      const [order] = await tx
        .insert(orders)
        .values({
          merchantId: done.merchantId,
          mode: done.mode,
          paymentId: done.id,
          sessionId: done.sessionId,
          customerId: done.customerId,
          reference: done.orderReference,
          asset: done.asset,
          amountMinor: done.amountMinor,
          lineItems: session?.lineItems ?? [],
        })
        .onConflictDoNothing()
        .returning();

      let mandateId: string | null = null;
      if (done.saveMandate && done.customerId) {
        mandateId = await this.createMandate(tx, done, p);
      }

      if (done.subscriptionCycleId || (session?.source === 'subscription' && session.sourceRef)) {
        // In this transaction, after the method is saved: a period is paid
        // exactly when its money moved, and the method it was paid with becomes
        // the subscription's (P6.6).
        await applySubscriptionPayment(tx, {
          payment: done,
          session: session ? { source: session.source, sourceRef: session.sourceRef } : null,
          mandateId,
          merchant,
          scale,
          now,
          clock: this.billingClock,
        });
      }

      const view = paymentView(done, scale);
      await recordMerchantEvent(tx, { merchantId: done.merchantId, mode: done.mode, type: 'payment.succeeded', objectId: done.id, data: { ...view, orderId: order?.id ?? null, mandateId } });
      if (session) {
        await recordMerchantEvent(tx, {
          merchantId: done.merchantId,
          mode: done.mode,
          type: 'checkout.session.completed',
          objectId: session.id,
          data: { id: session.id, paymentId: done.id, orderId: order?.id ?? null, orderReference: session.orderReference, amount: view.amount, asset: done.asset },
        });
      }
      if (done.mode === 'live') {
        await enqueueEvent(
          tx,
          Topics.merchant.paymentSucceeded,
          done.id,
          {
            paymentId: done.id,
            merchantId: done.merchantId,
            merchantName: merchant.displayName,
            ownerUserId: merchant.ownerUserId,
            customerUserId: done.userId!,
            method: done.method,
            source: done.source,
            asset: done.asset,
            amount: view.amount,
            fee: view.fee,
            reserve: view.reserve,
            net: view.net,
            entryId: done.entryId!,
            checkoutSessionId: done.sessionId,
            orderReference: done.orderReference,
          },
          done.userId ?? undefined,
        );
      }
      return done;
    });

    if (!result) {
      const [current] = await this.db.select().from(payments).where(eq(payments.id, p.id));
      return { payment: current };
    }
    this.metrics.payments.inc({ method: result.method, outcome: 'succeeded', mode: result.mode });
    if (result.mode === 'live') this.metrics.tpv.inc({ asset: result.asset, method: result.method }, Number(major(result.amountMinor, scale)));
    if (liveWallet) await this.tellCustomerSide(result);
    const [current] = await this.db.select().from(payments).where(eq(payments.id, p.id));
    return { payment: current };
  }

  /** A saved method, from the payment that proved the customer could use it. */
  private async createMandate(tx: Executor, done: PaymentRow, before: PaymentRow): Promise<string | null> {
    // The sealed credential lived on the row until now; `done` has it cleared.
    const [withCredential] = before.credentialEnc
      ? [before]
      : await tx.select().from(payments).where(eq(payments.id, done.id));
    const card = done.method === 'card';
    if (card && done.mode === 'live' && !withCredential?.credentialEnc) {
      // Nothing to save: the network returned no credential. Not an error for
      // the payment, which succeeded — logged, and the customer can save later.
      this.logger.warn(`payment ${done.id} asked to save the card but the network returned no credential`);
      return null;
    }
    const [m] = await tx
      .insert(paymentMandates)
      .values({
        merchantId: done.merchantId,
        mode: done.mode,
        customerId: done.customerId!,
        userId: done.userId,
        method: done.method,
        cardTokenEnc: card && done.mode === 'live' ? withCredential.credentialEnc : null,
        cardTokenIv: card && done.mode === 'live' ? withCredential.credentialIv : null,
        cardTokenTag: card && done.mode === 'live' ? withCredential.credentialTag : null,
        cardLast4: card ? done.cardLast4 : null,
        cardScheme: card ? done.cardScheme : null,
        cardExpMonth: card ? (withCredential?.cardExpMonth ?? null) : null,
        cardExpYear: card ? (withCredential?.cardExpYear ?? null) : null,
        createdFromPaymentId: done.id,
      })
      .returning();
    await recordMerchantEvent(tx, { merchantId: done.merchantId, mode: done.mode, type: 'mandate.created', objectId: m.id, data: mandateView(m) });
    return m.id;
  }

  private async fail(
    p: PaymentRow,
    code: string,
    message: string,
    opts: { error?: string; details?: Array<{ field?: string; issue: string }>; customerSide?: 'none' | 'pending' } = {},
  ): Promise<Outcome> {
    const now = new Date();
    const customerSide = opts.customerSide ?? 'none';
    const failed = await this.db.transaction(async (tx) => {
      const [row] = await tx
        .update(payments)
        .set({
          status: 'failed',
          failureCode: code.slice(0, 60),
          failureMessage: message.slice(0, 300),
          customerSide,
          nextAttemptAt: customerSide === 'pending' ? now : null,
          credentialEnc: null,
          credentialIv: null,
          credentialTag: null,
          updatedAt: now,
        })
        .where(and(eq(payments.id, p.id), inArray(payments.status, ['processing', 'requires_action'])))
        .returning();
      if (!row) return null;
      if (row.sessionId) {
        // The session reopens for another try — another card, the wallet — and
        // says why the last one failed.
        await tx
          .update(checkoutSessions)
          .set({ status: 'open', lastErrorCode: row.failureCode, lastErrorMessage: row.failureMessage, updatedAt: now })
          .where(and(eq(checkoutSessions.id, row.sessionId), inArray(checkoutSessions.status, ['processing', 'requires_action'])));
      }
      await recordMerchantEvent(tx, {
        merchantId: row.merchantId,
        mode: row.mode,
        type: 'payment.failed',
        objectId: row.id,
        data: { id: row.id, sessionId: row.sessionId, method: row.method, failure: { code: row.failureCode, message: row.failureMessage } },
      });
      if (row.subscriptionCycleId) {
        // A charge on a subscription's saved method: its bill takes the failure
        // and the retry is scheduled in this same commit (P6.6).
        await applySubscriptionFailure(tx, { payment: row, now, clock: this.billingClock, scaleOf: (a) => this.money.assetScale(a) });
      }
      return row;
    });
    const current = failed ?? (await this.db.select().from(payments).where(eq(payments.id, p.id)))[0];
    if (failed) {
      this.metrics.payments.inc({ method: failed.method, outcome: 'failed', mode: failed.mode });
      if (customerSide === 'pending') await this.tellCustomerSide(failed);
    }
    const error = new DomainError(
      (opts.error ?? ErrorCode.DECLINED) as typeof ErrorCode.DECLINED,
      current.failureMessage ?? message,
      opts.details ?? [{ issue: current.failureCode ?? code }],
    );
    return { payment: current, error };
  }

  /** Not known yet: keep the payment in flight and ask again later with the same keys. */
  private async defer(p: PaymentRow, reason: string): Promise<Outcome> {
    const attempts = p.attempts + 1;
    const wait = Math.min(RETRY_BASE_MS * 2 ** Math.min(attempts - 1, 10), RETRY_MAX_MS);
    this.logger.warn(`payment ${p.id} deferred (attempt ${attempts}): ${reason}`);
    const [row] = await this.db
      .update(payments)
      .set({ status: 'processing', attempts, nextAttemptAt: new Date(Date.now() + wait), updatedAt: new Date() })
      .where(and(eq(payments.id, p.id), inArray(payments.status, ['processing', 'requires_action'])))
      .returning();
    return { payment: row ?? p };
  }

  /**
   * Tells payments how a wallet payment ended — `complete` for its feed, `fail`
   * to release it from the customer's limits. Never throws: a failure leaves
   * `customer_side = pending` for the job.
   */
  private async tellCustomerSide(p: PaymentRow): Promise<void> {
    try {
      if (p.status === 'succeeded') await this.paymentsApi.complete(p.id, p.entryId!);
      else await this.paymentsApi.fail(p.id, p.failureCode ?? 'failed');
    } catch (e) {
      // Payments never heard of it (it refused before recording): nothing to release.
      if (!(e instanceof DomainError && e.code === ErrorCode.NOT_FOUND)) {
        this.logger.warn(`could not tell payments about ${p.id} (${p.status}): ${(e as Error).message}`);
        await this.db
          .update(payments)
          .set({ attempts: p.attempts + 1, nextAttemptAt: new Date(Date.now() + RETRY_BASE_MS), updatedAt: new Date() })
          .where(eq(payments.id, p.id));
        return;
      }
    }
    await this.db
      .update(payments)
      .set({ customerSide: 'done', nextAttemptAt: null, updatedAt: new Date() })
      .where(eq(payments.id, p.id));
  }

  // --- The reconciliation job -------------------------------------------------------------------------------

  /**
   * Finishes whatever was left uncertain: S21 or S22 not yet confirmed, a
   * capture not yet confirmed, a 3-D Secure challenge the customer walked away
   * from, and payments not yet told the outcome. Each step repeats its
   * idempotency key, so asking again is always safe.
   */
  async reconcile(now = new Date()): Promise<{ resumed: number }> {
    const due = await this.db
      .select()
      .from(payments)
      .where(
        and(
          isNotNull(payments.nextAttemptAt),
          lte(payments.nextAttemptAt, now),
          or(inArray(payments.status, ['processing', 'requires_action']), eq(payments.customerSide, 'pending')),
        ),
      )
      .limit(50);
    let resumed = 0;
    for (const p of due) {
      try {
        await this.resume(p);
        resumed++;
      } catch (e) {
        this.logger.warn(`reconcile ${p.id}: ${(e as Error).message}`);
        await this.defer(p, (e as Error).message);
      }
    }
    return { resumed };
  }

  private async resume(p: PaymentRow): Promise<void> {
    if (p.status === 'succeeded' || p.status === 'failed') {
      if (p.customerSide === 'pending') await this.tellCustomerSide(p);
      return;
    }
    if (p.mode === 'test') {
      // A test challenge nobody answered lapses like a real one.
      if (p.status === 'requires_action' && p.createdAt.getTime() < Date.now() - 15 * 60_000) {
        await this.fail(p, 'three_ds_expired', 'The test challenge was not answered in time.');
      }
      return;
    }
    const merchant = await this.merchant(p.merchantId);
    if (p.status === 'requires_action') {
      await this.resumeChallenge(p, merchant);
      return;
    }
    if (p.method === 'wallet') {
      await this.postWallet(p, merchant);
      return;
    }
    if (!p.cardAuthorizationId) {
      await this.fail(p, 'card_network_unavailable', 'The card network did not answer. Nothing was charged.');
      return;
    }
    await this.captureAndPost(p, merchant);
  }

  // --- Reads and small helpers ---------------------------------------------------------------------------------

  async payment(merchantId: string, mode: KeyMode, id: string) {
    if (!isUuid(id)) throw new DomainError(ErrorCode.NOT_FOUND, 'Payment not found');
    const [p] = await this.db
      .select()
      .from(payments)
      .where(and(eq(payments.id, id), eq(payments.merchantId, merchantId), eq(payments.mode, mode)))
      .limit(1);
    if (!p) throw new DomainError(ErrorCode.NOT_FOUND, 'Payment not found');
    return p;
  }

  private async sessionById(id: string): Promise<SessionRow> {
    if (!isUuid(id)) throw new DomainError(ErrorCode.NOT_FOUND, 'Checkout session not found');
    const [row] = await this.db.select().from(checkoutSessions).where(eq(checkoutSessions.id, id)).limit(1);
    if (!row) throw new DomainError(ErrorCode.NOT_FOUND, 'Checkout session not found');
    return this.sessions.expireIfDue(row);
  }

  private async merchant(id: string): Promise<MerchantRow> {
    const [m] = await this.db.select().from(merchants).where(eq(merchants.id, id)).limit(1);
    if (!m) throw new DomainError(ErrorCode.NOT_FOUND, 'Merchant not found');
    return m;
  }

  private assertPayable(session: SessionRow): void {
    if (session.status === 'open') return;
    const messages: Record<string, string> = {
      completed: 'This checkout has already been paid.',
      expired: 'This checkout has expired. Ask the business for a new link.',
      canceled: 'This checkout was cancelled by the business.',
      processing: 'A payment on this checkout is already in progress.',
      requires_action: 'A payment on this checkout is waiting for you to confirm it.',
    };
    throw new DomainError(ErrorCode.CONFLICT, messages[session.status] ?? 'This checkout cannot be paid.', [
      { issue: `session_${session.status}` },
    ]);
  }

  private assertMethod(session: SessionRow, req: PayRequest): void {
    if (!session.allowedMethods.includes(req.method)) {
      throw new DomainError(ErrorCode.VALIDATION_ERROR, `This checkout does not take ${req.method} payments.`, [
        { field: 'method', issue: 'method_not_allowed' },
      ]);
    }
    if (req.method === 'card' && !isUuid(req.cardId)) {
      throw new DomainError(ErrorCode.VALIDATION_ERROR, 'Choose a card to pay with.', [{ field: 'cardId', issue: 'required' }]);
    }
    if (req.presentment === 'tap' && session.source !== 'pos') {
      throw new DomainError(ErrorCode.VALIDATION_ERROR, 'Tap to pay is for in-store checkouts.', [
        { field: 'presentment', issue: 'pos_only' },
      ]);
    }
  }

  private async testCustomer(merchantId: string, email: string): Promise<string> {
    const trimmed = email.trim().toLowerCase();
    const [existing] = await this.db
      .select({ id: customers.id })
      .from(customers)
      .where(and(eq(customers.merchantId, merchantId), eq(customers.mode, 'test'), sql`lower(${customers.email}) = ${trimmed}`))
      .limit(1);
    if (existing) return existing.id;
    const created = await this.customers.create(merchantId, 'test', { email: trimmed });
    return created.id;
  }

  private async patch(id: string, set: Partial<typeof payments.$inferInsert>): Promise<PaymentRow> {
    const [row] = await this.db
      .update(payments)
      .set({ ...set, updatedAt: new Date() })
      .where(eq(payments.id, id))
      .returning();
    return row;
  }

  /** Turns an engine outcome into what the hosted page gets — or the error it should show. */
  private async answer(o: Outcome): Promise<AttemptResult> {
    if (o.error && o.payment.status === 'failed') throw o.error;
    const [session] = o.payment.sessionId
      ? await this.db.select().from(checkoutSessions).where(eq(checkoutSessions.id, o.payment.sessionId))
      : [];
    return {
      payment: attemptView(o.payment),
      session: {
        id: session?.id ?? '',
        status: session?.status ?? 'open',
        successUrl: session?.status === 'completed' ? withSessionId(session.successUrl, session.id) : null,
      },
      nextAction: o.nextAction ?? null,
    };
  }
}

/** The name, category and country a merchant charges cards as. */
export function networkProfile(m: MerchantRow) {
  const name = (m.statementDescriptor ?? m.displayName).slice(0, 60);
  return { name: name.length >= 2 ? name : m.displayName, mcc: m.mcc && /^[0-9]{4}$/.test(m.mcc) ? m.mcc : '5999', country: m.country };
}

/** The card network's or payments' issue code for a refusal, falling back to the error code. */
function issueOf(e: DomainError): string {
  return e.details?.[0]?.issue ?? e.code;
}

function inProgress(): DomainError {
  return new DomainError(ErrorCode.CONFLICT, 'A payment on this checkout is already in progress.', [{ issue: 'session_processing' }]);
}

function withSessionId(url: string | null, sessionId: string): string | null {
  if (!url) return null;
  const u = new URL(url);
  u.searchParams.set('session_id', sessionId);
  return u.toString();
}

function textOrNull(raw: unknown, field: string, max: number): string | null {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw !== 'string' || raw.length > max) {
    throw new DomainError(ErrorCode.VALIDATION_ERROR, `${field} must be at most ${max} characters`, [{ field, issue: 'malformed' }]);
  }
  return raw;
}

