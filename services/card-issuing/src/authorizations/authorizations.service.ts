import { Inject, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { and, asc, eq, isNull, lt, lte, sql } from 'drizzle-orm';
import { createHash, randomInt, timingSafeEqual } from 'node:crypto';
import { DomainError, ErrorCode } from '@finfusion/dto';
import { buildEvent, Topics } from '@finfusion/events';
import { cardTemplates, coa, toMajor, toMinor } from '@finfusion/ledger-kit';
import { TraceContext } from '@finfusion/platform';
import { DB, type CardDb } from '../db/db.module.js';
import {
  authorizations,
  captures,
  cardControls,
  cardEvents,
  cards,
  cardTokens,
  chargebacks,
  outbox,
  refunds,
  simMerchants,
  threeDsChallenges,
} from '../db/schema.js';
import {
  evaluateControls,
  type Channel,
  type Decision,
  type DeclineCode,
} from '../controls/decision.js';
import { LimitsService } from '../controls/limits.service.js';
import { MoneyClient } from '../clients/money.client.js';
import { CardMetrics } from '../metrics/card.metrics.js';
import { loadCardEnv } from '../config/env.js';

/**
 * What `POST /card-network/authorize` answers with.
 *
 * One interface rather than a discriminated union of two, because the clients
 * branch on `status` and read whichever fields that implies — and a Dart model
 * generated from a union would have to be two classes the caller chooses between
 * before it knows which it has.
 *
 * So the branch-specific fields are optional and the two code paths each
 * satisfy it. `holdEntryId` exists only on an approval (a challenge holds no
 * money — the CHECK constraint enforces that); `challengeId`, `expiresAt` and
 * `demoCode` exist only while a challenge is open.
 */
export interface AuthorizationResultView {
  authorizationId: string;
  status: 'approved' | 'pending_3ds';
  amount: string;
  asset: string;
  merchantName: string;
  /** The ledger entry holding the money. Approvals only. */
  holdEntryId?: string;
  /** Whether this approval came through a challenge. */
  threeDs?: boolean;
  challengeId?: string;
  expiresAt?: string;
  /**
   * The challenge code, returned because this is a simulator with no phone to
   * send it to. Sandbox only; a real deployment sends it out of band and this
   * field does not exist.
   */
  demoCode?: string;
}

/**
 * Who is asking — a cardholder's user id, or the service itself.
 *
 * Every money method takes one, **required**, and that is the point. Until
 * P5.10 the network controller checked that *someone* was signed in and then
 * acted on whatever authorization or capture id it was handed: any user could
 * capture, void, refund or dispute any other user's card transactions given an
 * id. P05 §Security asks for IDOR protection by name, and only the 3DS route had
 * it.
 *
 * An optional parameter was the obvious fix and the wrong one. The same pass
 * found every service's readiness probe checking nothing because an `@Optional()`
 * injection silently fell back to `[]`; an optional caller would silently fall
 * back to "anyone" the first time a new route forgot to pass it. Required means
 * forgetting is a compile error. The expiry job, which genuinely acts for nobody,
 * says so with `SYSTEM` rather than by omission.
 */
export const SYSTEM = Symbol('card-issuing:system');

/**
 * Failed release attempts before the expiry job parks an authorization.
 * The outbox's dead-letter threshold, for the same reason: past this, retrying
 * is not recovery, it is a batch slot taken from a hold that could be released.
 */
export const MAX_RELEASE_ATTEMPTS = 8;

/**
 * Codes a single purchase may be sent: the first, and two reissues. See
 * `reissueChallenge` for why there is a ceiling at all.
 */
export const MAX_CHALLENGES_PER_AUTH = 3;

/**
 * A FinFusion merchant acting as the acquirer (M06): the network merchant id it
 * charges as, `ffm-<uuid>`. It may act on authorizations made **at itself** and
 * nothing else — ADR-013 §2 named `owns()` as the one place this rule belongs.
 */
export interface Acquirer {
  acquirer: string;
}

export type Caller = string | typeof SYSTEM | Acquirer;

export function isAcquirer(caller: Caller): caller is Acquirer {
  return typeof caller === 'object' && caller !== null && 'acquirer' in caller;
}

/** The answer to "send a new code" for a purchase that is not waiting for one. */
function notPending(status: string): DomainError {
  return new DomainError(
    ErrorCode.CONFLICT,
    status === 'declined'
      ? 'This purchase has already been declined.'
      : 'This purchase is not waiting for a security check.',
    [{ issue: 'three_ds_not_pending' }],
  );
}

/**
 * Whether `caller` may act on something `ownerId` owns.
 *
 * A stranger is answered exactly as a missing id is — 404, not 403 — for the
 * reason `verifyThreeDs` gives: a 403 confirms the thing exists.
 */
function owns(caller: Caller, ownerId: string): boolean {
  return caller === SYSTEM || caller === ownerId;
}

/**
 * Whether `caller` may act on this authorization: its cardholder, the service
 * itself, or the acquirer it was made at. An acquirer asking about another
 * merchant's authorization gets the same 404 as a stranger (M06).
 */
function mayAct(caller: Caller, row: { userId: string; merchantId: string | null }): boolean {
  if (isAcquirer(caller)) return row.merchantId !== null && row.merchantId === caller.acquirer;
  return owns(caller, row.userId);
}

/**
 * A card's whole money life: authorize → capture / void → refund → chargeback.
 *
 * ## Declined is a 402 and control-blocked is a 403
 *
 * P05 §API is specific about this and the distinction is worth keeping. A 402
 * means "the card cannot pay for this" — no money, expired, consumed. A 403
 * means "this card is not allowed to do this" — a control the cardholder set,
 * or one they can change. The merchant treats them differently and so does the
 * app: one offers another card, the other offers a settings screen.
 *
 * ## Nothing here trusts the caller
 *
 * The network simulator hands over a token, an amount and a merchant id. The
 * card, its controls, its limits, the MCC and the merchant's country are all
 * read from the database. A simulator that could assert its own MCC could
 * authorize a gambling transaction as a grocery one, and the control engine
 * would be evaluating fiction.
 */
@Injectable()
export class AuthorizationsService {
  private readonly logger = new Logger(AuthorizationsService.name);
  private readonly env = loadCardEnv();

  constructor(
    @Inject(DB) private readonly handle: CardDb,
    private readonly limits: LimitsService,
    private readonly money: MoneyClient,
    private readonly metrics: CardMetrics,
  ) {}

  private get db() {
    return this.handle.db;
  }

  // --- Authorize -------------------------------------------------------------

  async authorize(
    input: {
      token: string;
      merchantId: string;
      amount: string;
      asset: string;
      channel: Channel;
      /**
       * `merchant` for a charge on a card the cardholder saved with the
       * merchant (M06) — only an acquirer may start one, only at itself, and it
       * is never challenged.
       */
      initiatedBy?: 'cardholder' | 'merchant';
    },
    caller: Caller,
  ): Promise<AuthorizationResultView> {
    /*
     * The end-to-end timer. The *decision* timer lives inside `decide()`, and
     * stops before the ledger hold — see the note on `CardMetrics`.
     *
     * Both, because they are two claims: P05 budgets the decision at 50 ms, and
     * a card network waits for the whole thing. Timing only the outer span and
     * calling it the decision is what this code did until `k6/card-authorize.js`
     * reported a subset larger than its superset.
     */
    const stop = this.metrics.authorizeLatency.startTimer();
    try {
      return await this.decide(input, caller);
    } finally {
      stop();
    }
  }

  private async decide(
    input: {
      token: string;
      merchantId: string;
      amount: string;
      asset: string;
      channel: Channel;
      initiatedBy?: 'cardholder' | 'merchant';
    },
    caller: Caller,
  ) {
    const initiatedBy = input.initiatedBy ?? 'cardholder';
    // A merchant-initiated charge is the acquirer's alone, at itself; a
    // cardholder-initiated one is never the acquirer's to start — the
    // cardholder presents their own card. Both mismatches are the ordinary 404.
    if ((initiatedBy === 'merchant') !== isAcquirer(caller)) {
      throw new NotFoundException('Unknown card token');
    }
    const now = new Date();

    /*
     * Two marks rather than `startTimer()`, so the span is exactly what P05
     * budgets and nothing else.
     *
     * The budgeted work is "evaluating controls + balance": load the card, its
     * controls and its limits, then decide. `emitRequested` sits between those
     * two halves — it writes the request row and an outbox event, which is real
     * work but is not deciding anything — and the ledger hold comes after, over
     * HTTP. A single timer around the whole method would include both, which is
     * exactly the bug this replaces.
     *
     * `startTimer()` cannot be paused, so the two halves are measured and added.
     */
    const decisionStart = performance.now();

    /*
     * The card, by whichever credential was presented: its network token, or a
     * live Apple Pay / Google Pay token that stands for it (P5.11).
     *
     * A wallet token resolves to the *card*, and everything after this point —
     * status, controls, limits, the hold — is the card's. That is what makes
     * freezing the card stop every phone it is in without the token table
     * knowing anything about freezing; a removed token resolves to nothing and
     * is answered exactly like an unknown one.
     */
    let wallet: 'apple_pay' | 'google_pay' | null = null;
    let [card] = await this.db
      .select()
      .from(cards)
      .where(eq(cards.networkToken, input.token))
      .limit(1);
    if (!card) {
      const [token] = await this.db
        .select({ cardId: cardTokens.cardId, wallet: cardTokens.wallet })
        .from(cardTokens)
        .where(and(eq(cardTokens.tokenRef, input.token), eq(cardTokens.status, 'active')))
        .limit(1);
      if (token) {
        [card] = await this.db.select().from(cards).where(eq(cards.id, token.cardId)).limit(1);
        wallet = token.wallet;
      }
    }
    // An unknown token is not a decline — there is no card to decline. Same
    // shape as an unknown IBAN: the network is asking about something that does
    // not exist here. Someone else's token gets the identical answer, so the
    // response is no oracle for which tokens are live.
    const allowed = isAcquirer(caller) ? input.merchantId === caller.acquirer : owns(caller, card?.userId ?? '');
    if (!card || !allowed) throw new NotFoundException('Unknown card token');

    /*
     * The rest of the facts, **in parallel** (P5.11).
     *
     * The merchant, the asset's scale, the card's controls and its limit usage
     * are independent once the card is known, and were read one after another —
     * five sequential round trips before the decision could start. Under k6 at
     * ten a second, with the ledger queueing holds for a single hot cardholder,
     * every one of those round trips waited its turn on a busy Postgres, and the
     * decision p95 read 65–74 ms against a 50 ms budget while a sequential probe
     * of the same code read under 25. Reading them together makes the decision
     * cost the *slowest* read rather than the sum of them.
     */
    const [[merchant], scale, [controls], limitFacts] = await Promise.all([
      this.db.select().from(simMerchants).where(eq(simMerchants.id, input.merchantId)).limit(1),
      this.money.assetScale(input.asset.toUpperCase()),
      this.db.select().from(cardControls).where(eq(cardControls.cardId, card.id)).limit(1),
      this.limits.factsFor(card.id, now),
    ]);
    if (!merchant) {
      throw new DomainError(ErrorCode.VALIDATION_ERROR, 'Unknown merchant.', [
        { field: 'merchantId', issue: 'unknown_merchant' },
      ]);
    }

    const amountMinor = toMinor(input.amount, scale);
    if (amountMinor <= 0n) {
      throw new DomainError(ErrorCode.VALIDATION_ERROR, 'Amount must be positive.');
    }

    const request = {
      amountMinor,
      asset: input.asset.toUpperCase(),
      mcc: merchant.mcc,
      channel: input.channel,
      merchantId: merchant.id,
      merchantCountry: merchant.country,
      wallet,
      initiatedBy,
    };

    // Everything the decision needs is now loaded. The write below is not part
    // of deciding, so the clock stops here and restarts after it.
    const loadedMs = performance.now() - decisionStart;

    // The request is recorded before the decision, so the request/approval ratio
    // M12 wants is answerable even for requests that fail downstream.
    const authId = crypto.randomUUID();
    await this.emitRequested(authId, card, { ...request, merchantName: merchant.name }, scale);

    const evaluateStart = performance.now();
    let decision: Decision = evaluateControls(
      {
        status: card.status,
        type: card.type,
        asset: card.asset,
        expMonth: card.expMonth,
        expYear: card.expYear,
        merchantLock: card.merchantLock,
        singleUseConsumed: card.singleUseConsumedAt !== null,
      },
      {
        online: controls?.online ?? true,
        pos: controls?.pos ?? true,
        atm: controls?.atm ?? false,
        contactless: controls?.contactless ?? true,
        international: controls?.international ?? false,
        blockedMccs: controls?.blockedMccs ?? [],
      },
      limitFacts,
      request,
      now,
    );

    // The simulator's forced decline is applied *after* the real controls, so a
    // card that would have been blocked anyway reports the real reason. A demo
    // merchant should not mask a genuine control.
    if (decision.approved && merchant.alwaysDeclines) {
      decision = {
        approved: false,
        code: 'merchant_declined',
        reason: 'The merchant’s bank did not accept this payment.',
      };
    }

    /*
     * Observed here, on every path — approved, declined, or challenged below.
     *
     * A decline is still a decision, and it is the *fast* one: timing only
     * approvals would drop every sub-millisecond refusal out of the histogram
     * and make the p95 a measurement of the happy path alone.
     */
    this.metrics.decisionLatency.observe((loadedMs + (performance.now() - evaluateStart)) / 1000);

    if (!decision.approved) {
      return this.recordDecline(authId, card, request, decision, scale);
    }

    // 3DS before the hold. A challenge that is never answered must not leave
    // money held — `auth_hold_matches_status` refuses `pending_3ds` with a hold
    // precisely so this ordering cannot be got wrong later.
    // A merchant-initiated charge is out of 3DS scope, as MIT is in the real
    // schemes: the cardholder authenticated when they saved the card, and is
    // not present to answer a challenge now.
    if (initiatedBy === 'cardholder' && this.needsThreeDs(merchant.alwaysChallenges, request)) {
      return this.openChallenge(authId, card, request, scale);
    }

    return this.approve(authId, card, request, scale, false);
  }

  /**
   * When a purchase must be challenged.
   *
   * Card-absent above a floor, or a merchant flagged to always challenge. A
   * contactless tap in a shop is the case 3DS deliberately does not cover —
   * the card is present and the friction would buy nothing.
   */
  private needsThreeDs(
    forced: boolean,
    request: { channel: Channel; amountMinor: bigint },
  ): boolean {
    if (forced) return true;
    if (request.channel !== 'online') return false;
    // 50.00 in the card's own currency, in minor units at scale 2. Expressed as
    // a constant rather than configuration because it is a product decision, and
    // a configurable fraud threshold is one nobody ever tunes.
    return request.amountMinor >= 50_00n;
  }

  private async emitRequested(
    authId: string,
    card: typeof cards.$inferSelect,
    request: {
      amountMinor: bigint;
      asset: string;
      mcc: string;
      channel: Channel;
      merchantCountry: string;
      wallet?: 'apple_pay' | 'google_pay' | null;
      merchantName: string;
    },
    scale: number,
  ) {
    /*
     * The merchant's name is passed in (P5.11). This used to look the merchant
     * up again — *by MCC*, not by id — which was a second round trip on every
     * purchase and could name the wrong merchant whenever two share a category
     * code. The decision already has the merchant row.
     */
    await this.db.insert(outbox).values({
      topic: Topics.card.authRequested,
      payload: buildEvent({
        type: Topics.card.authRequested,
        aggregateId: authId,
        traceId: TraceContext.get()?.traceId ?? authId,
        actor: card.userId,
        payload: {
          authorizationId: authId,
          cardId: card.id,
          userId: card.userId,
          asset: request.asset,
          amount: toMajor(request.amountMinor, scale),
          merchantName: request.merchantName,
          merchantCountry: request.merchantCountry,
          mcc: request.mcc,
          channel: request.channel,
        },
      }),
    });
  }

  /**
   * Records the decline and then throws it. Never returns.
   *
   * `Promise<never>` rather than an inferred `Promise<void>`, and the difference
   * is not cosmetic. `decide()` ends with `return this.recordDecline(...)`, so an
   * inferred `void` joined the union of what `authorize()` can answer with —
   * making the method's type say it might resolve to `undefined`. It cannot; the
   * last statement is a `throw`. Annotating it `never` says so, removes the
   * phantom branch from the caller's type, and means a future edit that adds a
   * `return` here is a compile error rather than an endpoint that silently
   * answers `undefined` to a card network.
   */
  private async recordDecline(
    authId: string,
    card: typeof cards.$inferSelect,
    request: {
      amountMinor: bigint;
      asset: string;
      mcc: string;
      channel: Channel;
      merchantId: string;
      merchantCountry: string;
      wallet?: 'apple_pay' | 'google_pay' | null;
      /** Passed by the 3-D Secure path, which has a name and no id — see `approve`. */
      merchantName?: string;
      initiatedBy?: 'cardholder' | 'merchant';
    },
    decision: Decision,
    scale: number,
  ): Promise<never> {
    const merchantName = request.merchantName ?? (await this.merchantName(request.merchantId));

    await this.db.transaction(async (tx) => {
      /*
       * An upsert, not an insert (P5.11).
       *
       * Every other decline happens before any row exists. One does not: a
       * purchase that passed 3-D Secure and then found the wallet empty at hold
       * time. Its row was written as `pending_3ds` when the challenge opened, so
       * the plain insert this used to be failed on the primary key and the
       * cardholder got a 500 — for a decline, the most ordinary outcome a card
       * has. The same path also looked the merchant up by an id it does not
       * have and would have called it "Merchant", the defect `approve` fixed a
       * phase-close earlier. Found by reading this method while adding the
       * deny path beside it; now covered by a test.
       */
      await tx
        .insert(authorizations)
        .values({
          id: authId,
          cardId: card.id,
          userId: card.userId,
          asset: request.asset,
          amountMinor: request.amountMinor.toString(),
          merchantName,
          merchantCountry: request.merchantCountry,
          mcc: request.mcc,
          channel: request.channel,
          wallet: request.wallet ?? null,
          // Written only by the first insert: the 3-D Secure path reaches here
          // through the conflict branch, with the row already saying where.
          merchantId: request.merchantId || null,
          initiatedBy: request.initiatedBy ?? 'cardholder',
          status: 'declined',
          declineCode: decision.code!,
          declineReason: decision.reason!,
          networkRef: `net_${authId}`,
        })
        .onConflictDoUpdate({
          target: authorizations.id,
          set: {
            status: 'declined',
            declineCode: decision.code!,
            declineReason: decision.reason!,
            updatedAt: new Date(),
          },
        });

      await tx.insert(cardEvents).values({
        cardId: card.id,
        userId: card.userId,
        kind: 'card.auth_declined',
        detail: { authorizationId: authId, code: decision.code, merchantName },
        actor: 'card-network',
        traceId: TraceContext.get()?.traceId ?? null,
      });

      await tx.insert(outbox).values({
        topic: Topics.card.authDeclined,
        payload: buildEvent({
          type: Topics.card.authDeclined,
          aggregateId: authId,
          traceId: TraceContext.get()?.traceId ?? authId,
          actor: card.userId,
          payload: {
            authorizationId: authId,
            cardId: card.id,
            userId: card.userId,
            asset: request.asset,
            amount: toMajor(request.amountMinor, scale),
            merchantName,
            mcc: request.mcc,
            channel: request.channel,
            declineCode: decision.code!,
            declineReason: decision.reason!,
          },
        }),
      });
    });

    this.metrics.authorizations.inc({
      outcome: 'declined',
      decline_code: decision.code!,
      channel: request.channel,
    });

    // Thrown, not returned. P05 §API asks for "402 declined (reason), 403
    // control-blocked", and the platform already maps `DECLINED` to 402 and
    // `FORBIDDEN` to 403 — so the split is expressed in the error code and the
    // status follows, rather than being asserted at the controller where it
    // could drift from the reason.
    throw new DomainError(
      controlBlocked(decision.code!) ? ErrorCode.FORBIDDEN : ErrorCode.DECLINED,
      decision.reason!,
      [{ issue: decision.code! }],
    );
  }

  private async approve(
    authId: string,
    card: typeof cards.$inferSelect,
    request: {
      amountMinor: bigint;
      asset: string;
      mcc: string;
      channel: Channel;
      merchantId: string;
      merchantCountry: string;
      wallet?: 'apple_pay' | 'google_pay' | null;
      /**
       * Supplied when the caller already knows it and the id cannot resolve it.
       *
       * Only the 3-D Secure path needs this — see the comment where it calls
       * in. Declared here rather than defaulted silently so the two callers are
       * visibly different: one has an id, the other has a name.
       */
      merchantName?: string;
      initiatedBy?: 'cardholder' | 'merchant';
    },
    scale: number,
    viaThreeDs: boolean,
  ) {
    const merchantName = request.merchantName ?? (await this.merchantName(request.merchantId));

    // S16 first. If the hold fails the cardholder has no money, and that is a
    // decline rather than an error — recorded as one so the statement and the
    // fraud signals see it like any other.
    let holdEntryId: string;
    try {
      const posted = await this.money.postEntry(
        cardTemplates.authorize(card.userId, request.asset, request.amountMinor, authId),
      );
      holdEntryId = posted.entryId;
    } catch (e) {
      if (e instanceof DomainError && e.code === ErrorCode.INSUFFICIENT_FUNDS) {
        return this.recordDecline(
          authId,
          card,
          request,
          {
            approved: false,
            code: 'insufficient_funds',
            reason: 'There was not enough in the wallet this card spends from.',
          },
          scale,
        );
      }
      throw e;
    }

    const expiresAt = new Date(Date.now() + this.env.CARD_AUTH_EXPIRY_HOURS * 3600 * 1000);

    await this.db.transaction(async (tx) => {
      // `onConflictDoUpdate` rather than insert: the 3DS path has already
      // written this row as `pending_3ds`, and the un-challenged path has not.
      await tx
        .insert(authorizations)
        .values({
          id: authId,
          cardId: card.id,
          userId: card.userId,
          asset: request.asset,
          amountMinor: request.amountMinor.toString(),
          merchantName,
          merchantCountry: request.merchantCountry,
          mcc: request.mcc,
          channel: request.channel,
          wallet: request.wallet ?? null,
          merchantId: request.merchantId || null,
          initiatedBy: request.initiatedBy ?? 'cardholder',
          status: 'approved',
          holdEntryId,
          expiresAt,
          networkRef: `net_${authId}`,
        })
        .onConflictDoUpdate({
          target: authorizations.id,
          set: { status: 'approved', holdEntryId, expiresAt, updatedAt: new Date() },
        });

      // A single-use card is spent by its first *approval*, not by its capture:
      // the hold is what stops it being used again, and waiting for a capture
      // that may never come would leave it usable indefinitely.
      if (card.type === 'disposable') {
        await tx
          .update(cards)
          .set({ singleUseConsumedAt: new Date(), updatedAt: new Date() })
          .where(eq(cards.id, card.id));
      }

      await tx.insert(cardEvents).values({
        cardId: card.id,
        userId: card.userId,
        kind: 'card.auth_approved',
        detail: { authorizationId: authId, merchantName, threeDs: viaThreeDs },
        actor: 'card-network',
        traceId: TraceContext.get()?.traceId ?? null,
      });

      await tx.insert(outbox).values({
        topic: Topics.card.authApproved,
        payload: buildEvent({
          type: Topics.card.authApproved,
          aggregateId: authId,
          traceId: TraceContext.get()?.traceId ?? authId,
          actor: card.userId,
          payload: {
            authorizationId: authId,
            cardId: card.id,
            userId: card.userId,
            asset: request.asset,
            amount: toMajor(request.amountMinor, scale),
            merchantName,
            mcc: request.mcc,
            channel: request.channel,
            holdEntryId,
            threeDs: viaThreeDs,
          },
        }),
      });
    });

    this.metrics.authorizations.inc({
      outcome: 'approved',
      decline_code: 'none',
      channel: request.channel,
    });

    return {
      authorizationId: authId,
      status: 'approved' as const,
      amount: toMajor(request.amountMinor, scale),
      asset: request.asset,
      merchantName,
      holdEntryId,
      threeDs: viaThreeDs,
    };
  }

  // --- 3-D Secure ------------------------------------------------------------

  private async openChallenge(
    authId: string,
    card: typeof cards.$inferSelect,
    request: {
      amountMinor: bigint;
      asset: string;
      mcc: string;
      channel: Channel;
      merchantId: string;
      merchantCountry: string;
      wallet?: 'apple_pay' | 'google_pay' | null;
    },
    scale: number,
  ) {
    const merchantName = await this.merchantName(request.merchantId);

    const { challengeId, code, expiresAt } = await this.db.transaction(async (tx) => {
      await tx.insert(authorizations).values({
        id: authId,
        cardId: card.id,
        userId: card.userId,
        asset: request.asset,
        amountMinor: request.amountMinor.toString(),
        merchantName,
        merchantCountry: request.merchantCountry,
        mcc: request.mcc,
        channel: request.channel,
        wallet: request.wallet ?? null,
        merchantId: request.merchantId || null,
        // No hold yet, and the constraint enforces that.
        status: 'pending_3ds',
        networkRef: `net_${authId}`,
      });

      return this.writeChallenge(
        tx,
        {
          id: authId,
          cardId: card.id,
          userId: card.userId,
          asset: request.asset,
          amountMinor: request.amountMinor,
          merchantName,
        },
        scale,
      );
    });

    this.metrics.threeDs.inc({ outcome: 'issued' });

    return {
      authorizationId: authId,
      status: 'pending_3ds' as const,
      challengeId,
      expiresAt: expiresAt.toISOString(),
      amount: toMajor(request.amountMinor, scale),
      asset: request.asset,
      merchantName,
      /**
       * The code is returned because this is a simulator and there is no phone
       * to send it to. It is the one place in the system where a credential is
       * handed back to its own challenger, and it is confined to the sandbox:
       * a real deployment sends it out of band and this field disappears.
       */
      demoCode: this.env.CARD_NETWORK_SIMULATOR_ENABLED ? code : undefined,
    };
  }

  /**
   * One challenge: the hashed code, the audit row, and the push.
   *
   * Shared by the first challenge and every reissue so the two cannot drift —
   * a reissued code that skipped the audit row, or the push, would be a code
   * nobody could account for afterwards.
   *
   * ## The push carries no code (P5.11)
   *
   * `card.3ds.challenged` is what lets the phone open the challenge screen when
   * a purchase is made somewhere else — M05 §4's "3DS challenge via push". It
   * carries the challenge id, the merchant and the amount, which is what a
   * person needs to decide "that was me" or "that was not". It never carries
   * the code: an event is copied into an outbox, a relay, a notification inbox
   * and a log, and a one-time code in any of those is a one-time code anyone
   * with read access can use.
   */
  private async writeChallenge(
    tx: { insert: CardDb['db']['insert'] },
    auth: {
      id: string;
      cardId: string;
      userId: string;
      asset: string;
      amountMinor: bigint;
      merchantName: string;
    },
    scale: number,
  ): Promise<{ challengeId: string; code: string; expiresAt: Date }> {
    const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
    const expiresAt = new Date(Date.now() + this.env.CARD_3DS_TTL_SECONDS * 1000);

    const [challenge] = await tx
      .insert(threeDsChallenges)
      .values({ authorizationId: auth.id, codeHash: hashCode(code), expiresAt })
      .returning();

    await tx.insert(cardEvents).values({
      cardId: auth.cardId,
      userId: auth.userId,
      kind: 'card.3ds_issued',
      detail: { authorizationId: auth.id, challengeId: challenge.id, merchantName: auth.merchantName },
      actor: 'card-network',
      traceId: TraceContext.get()?.traceId ?? null,
    });

    await tx.insert(outbox).values({
      topic: Topics.card.threeDsChallenged,
      payload: buildEvent({
        type: Topics.card.threeDsChallenged,
        aggregateId: auth.id,
        traceId: TraceContext.get()?.traceId ?? auth.id,
        actor: auth.userId,
        payload: {
          challengeId: challenge.id,
          authorizationId: auth.id,
          cardId: auth.cardId,
          userId: auth.userId,
          asset: auth.asset,
          amount: toMajor(auth.amountMinor, scale),
          merchantName: auth.merchantName,
          expiresAt: expiresAt.toISOString(),
        },
      }),
    });

    return { challengeId: challenge.id, code, expiresAt };
  }

  /**
   * `POST /3ds/challenge` — a fresh code for a purchase that is waiting on one.
   *
   * Named in P05 §API and M05 §8 and missing until P5.11. It is the "send me a
   * new code" of every issuer's 3-D Secure page, and it is what the phone calls
   * when the push opens the challenge screen: the push carries no code, so the
   * screen asks for one.
   *
   * ## Why reissue rather than fetch
   *
   * Codes are stored hashed, so there is nothing to fetch. Reissuing supersedes
   * the live challenge — the old code stops working the moment the new one
   * exists — so there is never more than one code that can approve a purchase.
   *
   * ## What it will not do
   *
   * It will not revive a purchase whose challenge has run out: that is closed
   * as expired, exactly as answering it late would be. And it will not reissue
   * without end — three codes per purchase, then the cardholder has to try the
   * purchase again. A challenge that can be refreshed forever is a code that
   * can be guessed forever, three attempts at a time.
   *
   * ## Concurrency
   *
   * The authorization row is locked for the length of the reissue, so two
   * reissues on one purchase serialise, and the supersede-then-insert pair can
   * never leave two live codes. `verifyThreeDs` claims its challenge with a
   * conditional update, so a verify racing a reissue either wins — and the
   * reissue finds nothing live — or loses and is told a newer code exists.
   */
  async reissueChallenge(authorizationId: string, userId: string): Promise<AuthorizationResultView> {
    const auth = await this.liveAuth(authorizationId, userId);
    if (auth.status !== 'pending_3ds') throw notPending(auth.status);

    const scale = await this.money.assetScale(auth.asset);

    const outcome = await this.db.transaction(async (tx) => {
      const locked = (await tx.execute(sql`
        SELECT status FROM cards.authorizations WHERE id = ${auth.id} FOR UPDATE
      `)) as unknown as Array<{ status: string }>;
      if (locked[0]?.status !== 'pending_3ds') {
        return { kind: 'not_pending' as const, status: locked[0]?.status ?? 'declined' };
      }

      const history = await tx
        .select()
        .from(threeDsChallenges)
        .where(eq(threeDsChallenges.authorizationId, auth.id));
      const live = history.find((c) => c.status === 'issued');
      if (!live) return { kind: 'not_pending' as const, status: 'declined' };
      if (live.expiresAt.getTime() < Date.now()) {
        return { kind: 'expired' as const, challengeId: live.id };
      }
      if (history.length >= MAX_CHALLENGES_PER_AUTH) return { kind: 'limit' as const };

      await tx
        .update(threeDsChallenges)
        .set({ status: 'superseded' })
        .where(
          and(eq(threeDsChallenges.authorizationId, auth.id), eq(threeDsChallenges.status, 'issued')),
        );

      const written = await this.writeChallenge(
        tx,
        {
          id: auth.id,
          cardId: auth.cardId,
          userId: auth.userId,
          asset: auth.asset,
          amountMinor: BigInt(auth.amountMinor),
          merchantName: auth.merchantName,
        },
        scale,
      );
      return { kind: 'issued' as const, ...written };
    });

    switch (outcome.kind) {
      case 'not_pending':
        throw notPending(outcome.status);
      case 'expired':
        await this.failChallenge(outcome.challengeId, auth, 'expired');
        throw new DomainError(
          ErrorCode.CONFLICT,
          'This challenge has expired. Try the purchase again.',
          [{ issue: 'three_ds_expired' }],
        );
      case 'limit':
        throw new DomainError(
          ErrorCode.RATE_LIMITED,
          `No more codes can be sent for this purchase. Use the last one, or try the purchase again.`,
          [{ issue: 'three_ds_reissue_limit' }],
        );
    }

    this.metrics.threeDs.inc({ outcome: 'reissued' });

    return {
      authorizationId: auth.id,
      status: 'pending_3ds',
      challengeId: outcome.challengeId,
      expiresAt: outcome.expiresAt.toISOString(),
      amount: toMajor(BigInt(auth.amountMinor), scale),
      asset: auth.asset,
      merchantName: auth.merchantName,
      // Sandbox only, for the reason `openChallenge` gives.
      demoCode: this.env.CARD_NETWORK_SIMULATOR_ENABLED ? outcome.code : undefined,
    };
  }

  /**
   * A challenge the caller may answer right now, or the reason they cannot.
   *
   * Shared by approve and deny. A stranger's challenge is a 404, not a 403: a
   * 403 would confirm that the id is a live challenge on somebody's card.
   */
  private async answerable(challengeId: string, userId: string) {
    const [challenge] = await this.db
      .select()
      .from(threeDsChallenges)
      .where(eq(threeDsChallenges.id, challengeId))
      .limit(1);
    if (!challenge) throw new NotFoundException('Challenge not found');

    const [auth] = await this.db
      .select()
      .from(authorizations)
      .where(eq(authorizations.id, challenge.authorizationId))
      .limit(1);
    if (!auth || auth.userId !== userId) throw new NotFoundException('Challenge not found');

    if (challenge.status === 'superseded') {
      throw new DomainError(
        ErrorCode.CONFLICT,
        'A newer code was sent for this purchase. Use that one.',
        [{ issue: 'three_ds_superseded' }],
      );
    }
    if (challenge.status !== 'issued') {
      throw new DomainError(ErrorCode.CONFLICT, 'This challenge has already been answered.', [
        { issue: `three_ds_${challenge.status}` },
      ]);
    }

    if (challenge.expiresAt.getTime() < Date.now()) {
      await this.failChallenge(challenge.id, auth, 'expired');
      throw new DomainError(
        ErrorCode.CONFLICT,
        'This challenge has expired. Try the purchase again.',
        [{ issue: 'three_ds_expired' }],
      );
    }

    return { challenge, auth };
  }

  async verifyThreeDs(challengeId: string, code: string, userId: string) {
    const { challenge, auth } = await this.answerable(challengeId, userId);

    const attempts = challenge.attempts + 1;
    if (!codeMatches(code, challenge.codeHash)) {
      if (attempts >= this.env.CARD_3DS_MAX_ATTEMPTS) {
        await this.failChallenge(challenge.id, auth, 'failed');
        throw new DomainError(
          ErrorCode.FORBIDDEN,
          'Too many incorrect codes. The payment has been cancelled.',
          [{ issue: 'three_ds_attempts_exhausted' }],
        );
      }
      await this.db
        .update(threeDsChallenges)
        .set({ attempts })
        .where(eq(threeDsChallenges.id, challenge.id));
      throw new DomainError(ErrorCode.VALIDATION_ERROR, 'That code is not right.', [
        { field: 'code', issue: 'three_ds_wrong_code' },
      ]);
    }

    /*
     * Claimed conditionally (P5.11). This used to be an unconditional update,
     * so two correct answers arriving together — a double tap, or the web and
     * the phone answering the same push — both passed the `issued` check above
     * and both went on to approve. The first to flip the row wins; the second
     * is told the challenge has been answered, and never reaches the ledger.
     */
    const claimed = await this.db
      .update(threeDsChallenges)
      .set({ status: 'verified', attempts, verifiedAt: new Date() })
      .where(and(eq(threeDsChallenges.id, challenge.id), eq(threeDsChallenges.status, 'issued')))
      .returning({ id: threeDsChallenges.id });
    if (claimed.length === 0) {
      throw new DomainError(ErrorCode.CONFLICT, 'This challenge has already been answered.', [
        { issue: 'three_ds_answered' },
      ]);
    }
    this.metrics.threeDs.inc({ outcome: 'verified' });

    const [card] = await this.db.select().from(cards).where(eq(cards.id, auth.cardId)).limit(1);
    const scale = await this.money.assetScale(auth.asset);

    /*
     * `merchantName` is passed, not looked up.
     *
     * By the time a challenge is answered there is no merchant *id* to look up
     * by: `authorizations` records the merchant's **name**, resolved when the
     * purchase was first presented, because that is what the statement and the
     * notification need. So this path used to pass `merchantId: ''`, and
     * `merchantName('')` returns the fallback — which meant every 3-D Secure
     * purchase told the cardholder it had been approved at "Merchant".
     *
     * Nothing failed. The approval was correct, the money was correct, the
     * notification arrived and rendered every variable it was given. It was
     * found by reading the acceptance walk's own output:
     *
     *     ok  push fired for card.authorized — "Merchant — 42.50 USD"
     *
     * A green check with the wrong noun in it. The template's comment argues
     * that the merchant belongs in the title because it is what makes a
     * legitimate purchase recognisable at a glance and an illegitimate one
     * alarming — and "Merchant" is exactly the word that makes both
     * unrecognisable.
     */
    return this.approve(
      auth.id,
      card,
      {
        amountMinor: BigInt(auth.amountMinor),
        asset: auth.asset,
        mcc: auth.mcc,
        channel: auth.channel,
        merchantId: '',
        merchantName: auth.merchantName,
        merchantCountry: auth.merchantCountry,
        wallet: auth.wallet,
      },
      scale,
      true,
    );
  }

  /**
   * "That was not me." (P5.11)
   *
   * The screens docs give the challenge screen approve *and* deny, and a
   * `denied` state. Before this the only way to refuse was to leave the page
   * and let the code expire — five minutes during which a purchase the
   * cardholder had just disowned was still one correct guess from approval.
   *
   * Deny needs no code. The code proves the answerer is the cardholder, which
   * matters for "yes" because "yes" spends money; "no" spends nothing, and
   * making someone type a code to stop a fraud in progress is friction pointed
   * the wrong way. The caller is still the signed-in owner — a stranger gets
   * the same 404 as for any challenge that is not theirs.
   *
   * The purchase is declined with `cardholder_declined`, which the statement,
   * the metrics and the `card.auth.declined` push all read.
   */
  async denyThreeDs(challengeId: string, userId: string) {
    const { challenge, auth } = await this.answerable(challengeId, userId);
    const closed = await this.failChallenge(challenge.id, auth, 'denied');
    if (!closed) {
      throw new DomainError(ErrorCode.CONFLICT, 'This challenge has already been answered.', [
        { issue: 'three_ds_answered' },
      ]);
    }
    const scale = await this.money.assetScale(auth.asset);
    return {
      authorizationId: auth.id,
      challengeId: challenge.id,
      status: 'denied' as const,
      amount: toMajor(BigInt(auth.amountMinor), scale),
      asset: auth.asset,
      merchantName: auth.merchantName,
    };
  }

  /**
   * Closes stale challenges nobody answered. Called by the card tick.
   *
   * Until P5.11 a challenge only ever expired when somebody tried to answer it
   * late — so a purchase abandoned at the challenge sat in `pending_3ds`
   * forever, on the statement as "waiting" and in no metric at all. Public for
   * test, like `releaseExpired`.
   */
  async closeStaleChallenges(now = new Date()): Promise<number> {
    const stale = await this.db
      .select({ challengeId: threeDsChallenges.id, auth: authorizations })
      .from(threeDsChallenges)
      .innerJoin(authorizations, eq(authorizations.id, threeDsChallenges.authorizationId))
      .where(and(eq(threeDsChallenges.status, 'issued'), lt(threeDsChallenges.expiresAt, now)))
      // Oldest first, so a backlog drains in order. Every row taken is closed
      // (or found already answered) — nothing here is retried — so unlike the
      // hold release there is no row that can occupy a batch slot forever.
      .orderBy(asc(threeDsChallenges.expiresAt))
      .limit(50);

    let closed = 0;
    for (const row of stale) {
      // One bad row must not stop the rest of the batch closing.
      try {
        if (await this.failChallenge(row.challengeId, row.auth, 'expired')) closed++;
      } catch (e) {
        this.logger.warn(
          `could not close 3-D Secure challenge ${row.challengeId}: ${(e as Error).message}`,
        );
      }
    }
    return closed;
  }

  /**
   * Ends a challenge that will not be approved, and the purchase with it.
   *
   * ## Conditional on both rows, and an event when it lands (P5.11)
   *
   * This used to update the challenge and the authorization unconditionally
   * and emit nothing. Two consequences: a deny racing a correct code could
   * decline a purchase that had just been approved; and a purchase that died at
   * the challenge never produced `card.auth.declined`, so the cardholder got no
   * notification, the activity feed never heard of it, and the decline metric
   * counted only the declines that happened before 3-D Secure.
   *
   * Returns whether this call closed the challenge — `false` means someone else
   * already answered it.
   */
  private async failChallenge(
    challengeId: string,
    auth: typeof authorizations.$inferSelect,
    outcome: 'failed' | 'expired' | 'denied',
  ): Promise<boolean> {
    const declineCode: DeclineCode =
      outcome === 'denied' ? 'cardholder_declined' : 'authentication_failed';
    const declineReason =
      outcome === 'denied'
        ? 'You told us this purchase was not you.'
        : outcome === 'expired'
          ? 'The security check expired before it was completed.'
          : 'The security check was not passed.';
    const scale = await this.money.assetScale(auth.asset);

    const result = await this.db.transaction(async (tx) => {
      const closedRows = await tx
        .update(threeDsChallenges)
        .set({ status: outcome })
        .where(and(eq(threeDsChallenges.id, challengeId), eq(threeDsChallenges.status, 'issued')))
        .returning({ id: threeDsChallenges.id });
      if (closedRows.length === 0) return 'already_answered' as const;

      // The authorization dies with the challenge. It never held money, so
      // there is nothing to release — `declined` with a reason is the whole of
      // the cleanup, and the constraint makes sure the reason is there.
      const moved = await tx
        .update(authorizations)
        .set({ status: 'declined', declineCode, declineReason, updatedAt: new Date() })
        .where(and(eq(authorizations.id, auth.id), eq(authorizations.status, 'pending_3ds')))
        .returning({ id: authorizations.id });
      if (moved.length === 0) return 'closed' as const;

      await tx.insert(cardEvents).values({
        cardId: auth.cardId,
        userId: auth.userId,
        kind: 'card.auth_declined',
        detail: {
          authorizationId: auth.id,
          code: declineCode,
          merchantName: auth.merchantName,
          threeDs: outcome,
        },
        actor: outcome === 'denied' ? auth.userId : 'card-network',
        traceId: TraceContext.get()?.traceId ?? null,
      });

      await tx.insert(outbox).values({
        topic: Topics.card.authDeclined,
        payload: buildEvent({
          type: Topics.card.authDeclined,
          aggregateId: auth.id,
          traceId: TraceContext.get()?.traceId ?? auth.id,
          actor: auth.userId,
          payload: {
            authorizationId: auth.id,
            cardId: auth.cardId,
            userId: auth.userId,
            asset: auth.asset,
            amount: toMajor(BigInt(auth.amountMinor), scale),
            merchantName: auth.merchantName,
            mcc: auth.mcc,
            channel: auth.channel,
            declineCode,
            declineReason,
          },
        }),
      });
      return 'declined' as const;
    });

    if (result === 'already_answered') return false;
    this.metrics.threeDs.inc({ outcome });
    if (result === 'declined') {
      this.metrics.authorizations.inc({
        outcome: 'declined',
        decline_code: declineCode,
        channel: auth.channel,
      });
    }
    return true;
  }

  // --- Capture, void, refund, chargeback -------------------------------------

  async capture(authorizationId: string, amount: string | undefined, caller: Caller) {
    const auth = await this.liveAuth(authorizationId, caller);

    if (auth.status !== 'approved' && auth.status !== 'partially_captured') {
      throw new DomainError(ErrorCode.CONFLICT, `This authorization is ${auth.status}.`, [
        { issue: `auth_${auth.status}` },
      ]);
    }

    const scale = await this.money.assetScale(auth.asset);
    const authorized = BigInt(auth.amountMinor);
    const already = BigInt(auth.capturedMinor);
    const remaining = authorized - already;

    const amountMinor = amount ? toMinor(amount, scale) : remaining;
    if (amountMinor <= 0n) {
      throw new DomainError(ErrorCode.VALIDATION_ERROR, 'Capture amount must be positive.');
    }
    if (amountMinor > remaining) {
      throw new DomainError(
        ErrorCode.VALIDATION_ERROR,
        `Only ${toMajor(remaining, scale)} ${auth.asset} remains authorized.`,
        [{ issue: 'capture_exceeds_authorization' }],
      );
    }

    const captureId = crypto.randomUUID();
    const posted = await this.money.postEntry(
      cardTemplates.capture(auth.userId, auth.asset, amountMinor, captureId, auth.id),
    );

    const nowCaptured = already + amountMinor;
    const fullyCaptured = nowCaptured === authorized;

    await this.db.transaction(async (tx) => {
      await tx.insert(captures).values({
        id: captureId,
        authorizationId: auth.id,
        amountMinor: amountMinor.toString(),
        entryId: posted.entryId,
      });

      await tx
        .update(authorizations)
        .set({
          capturedMinor: nowCaptured.toString(),
          status: fullyCaptured ? 'captured' : 'partially_captured',
          updatedAt: new Date(),
        })
        .where(eq(authorizations.id, auth.id));

      await tx.insert(cardEvents).values({
        cardId: auth.cardId,
        userId: auth.userId,
        kind: 'card.captured',
        detail: { authorizationId: auth.id, captureId, amount: toMajor(amountMinor, scale) },
        actor: 'card-network',
        traceId: TraceContext.get()?.traceId ?? null,
      });

      await tx.insert(outbox).values({
        topic: Topics.card.captured,
        payload: buildEvent({
          type: Topics.card.captured,
          aggregateId: captureId,
          traceId: TraceContext.get()?.traceId ?? captureId,
          actor: auth.userId,
          payload: {
            captureId,
            authorizationId: auth.id,
            cardId: auth.cardId,
            userId: auth.userId,
            asset: auth.asset,
            amount: toMajor(amountMinor, scale),
            remainingAuthorized: toMajor(authorized - nowCaptured, scale),
            entryId: posted.entryId,
            // Optional additions (M06, BACKWARD-compatible): what the activity
            // feed needs to say "Card •••• 4242 at Chai & Co" without asking.
            merchantName: auth.merchantName,
            cardLast4: await this.last4(auth.cardId),
          },
        }),
      });
    });

    this.metrics.captureLatency.observe((Date.now() - auth.createdAt.getTime()) / 1000);

    return {
      captureId,
      authorizationId: auth.id,
      amount: toMajor(amountMinor, scale),
      remainingAuthorized: toMajor(authorized - nowCaptured, scale),
      entryId: posted.entryId,
    };
  }

  /** S18. Releases whatever is still held, from any of the three arrivals. */
  async void(authorizationId: string, caller: Caller, reason: 'voided' | 'expired' = 'voided') {
    const auth = await this.liveAuth(authorizationId, caller);

    if (auth.status !== 'approved' && auth.status !== 'partially_captured') {
      throw new DomainError(ErrorCode.CONFLICT, `This authorization is ${auth.status}.`, [
        { issue: `auth_${auth.status}` },
      ]);
    }

    const scale = await this.money.assetScale(auth.asset);
    const remaining = BigInt(auth.amountMinor) - BigInt(auth.capturedMinor);

    // A fully-captured authorization has nothing to release. Marked terminal
    // rather than posting a zero-amount entry, which I2 refuses anyway.
    let releaseEntryId: string | null = null;
    if (remaining > 0n) {
      const posted = await this.money.postEntry(
        cardTemplates.release(auth.userId, auth.asset, remaining, auth.id),
      );
      releaseEntryId = posted.entryId;
    }

    await this.db.transaction(async (tx) => {
      await tx
        .update(authorizations)
        .set({ status: reason, releaseEntryId, updatedAt: new Date() })
        .where(eq(authorizations.id, auth.id));

      await tx.insert(cardEvents).values({
        cardId: auth.cardId,
        userId: auth.userId,
        kind: reason === 'expired' ? 'card.auth_expired' : 'card.auth_voided',
        detail: { authorizationId: auth.id, released: toMajor(remaining, scale) },
        actor: reason === 'expired' ? 'system' : 'card-network',
        traceId: TraceContext.get()?.traceId ?? null,
      });
    });

    return {
      authorizationId: auth.id,
      status: reason,
      released: toMajor(remaining, scale),
      releaseEntryId,
    };
  }

  async refund(
    captureId: string,
    amount: string | undefined,
    reason: string | undefined,
    caller: Caller,
  ) {
    const { capture, auth } = await this.captureWithAuth(captureId, caller);
    const scale = await this.money.assetScale(auth.asset);

    const captured = BigInt(capture.amountMinor);
    const returned = await this.returnedAgainst(captureId);
    const remaining = captured - returned;

    const amountMinor = amount ? toMinor(amount, scale) : remaining;
    if (amountMinor <= 0n) {
      throw new DomainError(ErrorCode.VALIDATION_ERROR, 'Refund amount must be positive.');
    }
    if (amountMinor > remaining) {
      throw new DomainError(
        ErrorCode.VALIDATION_ERROR,
        `Only ${toMajor(remaining, scale)} ${auth.asset} of this payment can still be returned.`,
        [{ issue: 'refund_exceeds_capture' }],
      );
    }

    const refundId = crypto.randomUUID();
    const posted = await this.money.postEntry(
      cardTemplates.refund(auth.userId, auth.asset, amountMinor, refundId, captureId),
    );

    await this.db.transaction(async (tx) => {
      await tx.insert(refunds).values({
        id: refundId,
        captureId,
        amountMinor: amountMinor.toString(),
        reason: reason ?? null,
        entryId: posted.entryId,
      });

      await tx.insert(cardEvents).values({
        cardId: auth.cardId,
        userId: auth.userId,
        kind: 'card.refunded',
        detail: { captureId, refundId, amount: toMajor(amountMinor, scale) },
        actor: 'card-network',
        traceId: TraceContext.get()?.traceId ?? null,
      });

      await tx.insert(outbox).values({
        topic: Topics.card.refunded,
        payload: buildEvent({
          type: Topics.card.refunded,
          aggregateId: refundId,
          traceId: TraceContext.get()?.traceId ?? refundId,
          actor: auth.userId,
          payload: {
            refundId,
            captureId,
            cardId: auth.cardId,
            userId: auth.userId,
            asset: auth.asset,
            amount: toMajor(amountMinor, scale),
            reason: reason ?? null,
            entryId: posted.entryId,
            merchantName: auth.merchantName,
            cardLast4: await this.last4(auth.cardId),
          },
        }),
      });
    });

    return { refundId, captureId, amount: toMajor(amountMinor, scale), entryId: posted.entryId };
  }

  async chargeback(
    captureId: string,
    amount: string | undefined,
    reasonCode: string,
    reason: string,
    caller: Caller,
  ) {
    const { capture, auth } = await this.captureWithAuth(captureId, caller);
    const scale = await this.money.assetScale(auth.asset);

    const captured = BigInt(capture.amountMinor);
    const returned = await this.returnedAgainst(captureId);
    const remaining = captured - returned;

    const amountMinor = amount ? toMinor(amount, scale) : remaining;
    if (amountMinor <= 0n || amountMinor > remaining) {
      throw new DomainError(
        ErrorCode.VALIDATION_ERROR,
        `Only ${toMajor(remaining, scale)} ${auth.asset} of this payment can still be disputed.`,
        [{ issue: 'chargeback_exceeds_capture' }],
      );
    }

    const chargebackId = crypto.randomUUID();
    // A cardholder disputing at the issuer, or a FinFusion merchant's lost
    // dispute returned through the network (P6.8). Only the first opens a
    // dispute at the merchant, and only the first can be reversed.
    const initiatedBy = isAcquirer(caller) ? ('acquirer' as const) : ('cardholder' as const);
    const posted = await this.money.postEntry(
      cardTemplates.chargeback(auth.userId, auth.asset, amountMinor, chargebackId, captureId),
    );

    await this.db.transaction(async (tx) => {
      await tx.insert(chargebacks).values({
        id: chargebackId,
        captureId,
        amountMinor: amountMinor.toString(),
        reasonCode,
        reason,
        entryId: posted.entryId,
        initiatedBy,
      });

      await tx.insert(cardEvents).values({
        cardId: auth.cardId,
        userId: auth.userId,
        kind: 'card.charged_back',
        detail: { captureId, chargebackId, reasonCode, amount: toMajor(amountMinor, scale) },
        actor: 'card-network',
        traceId: TraceContext.get()?.traceId ?? null,
      });

      await tx.insert(outbox).values({
        topic: Topics.card.chargebackOpened,
        payload: buildEvent({
          type: Topics.card.chargebackOpened,
          aggregateId: chargebackId,
          traceId: TraceContext.get()?.traceId ?? chargebackId,
          actor: auth.userId,
          payload: {
            chargebackId,
            captureId,
            cardId: auth.cardId,
            userId: auth.userId,
            asset: auth.asset,
            amount: toMajor(amountMinor, scale),
            reasonCode,
            reason,
            entryId: posted.entryId,
            merchantName: auth.merchantName,
            cardLast4: await this.last4(auth.cardId),
            ...(auth.merchantId ? { networkMerchantId: auth.merchantId } : {}),
            initiatedBy,
          },
        }),
      });
    });

    return {
      chargebackId,
      captureId,
      amount: toMajor(amountMinor, scale),
      entryId: posted.entryId,
    };
  }

  /**
   * S30 — the FinFusion merchant won the dispute behind a cardholder's
   * chargeback, so the money S20 returned goes back to the network (P6.8).
   *
   * Only the acquirer the purchase was made at may ask, and only for a
   * chargeback the cardholder started. What the cardholder still has comes back
   * from their wallet; what they have since spent is the issuer's loss
   * (`LOSSES:CHARGEBACKS`) — never a negative balance (I4). Keyed by the
   * chargeback, so asking twice answers the first reversal.
   */
  async reverseChargeback(chargebackId: string, caller: Acquirer) {
    const [cb] = await this.db.select().from(chargebacks).where(eq(chargebacks.id, chargebackId)).limit(1);
    if (!cb) throw new NotFoundException('Chargeback not found');
    const { auth } = await this.captureWithAuth(cb.captureId, caller).catch(() => {
      throw new NotFoundException('Chargeback not found');
    });
    const scale = await this.money.assetScale(auth.asset);
    const view = (row: typeof cb) => ({
      chargebackId: row.id,
      captureId: row.captureId,
      amount: toMajor(BigInt(row.amountMinor), scale),
      collected: toMajor(BigInt(row.reversalCollectedMinor ?? '0'), scale),
      uncollected: toMajor(BigInt(row.reversalUncollectedMinor ?? '0'), scale),
      entryId: row.reversalEntryId,
      reversedAt: row.reversedAt?.toISOString() ?? null,
    });
    if (cb.reversedAt) return view(cb);
    if (cb.initiatedBy !== 'cardholder') {
      throw new DomainError(ErrorCode.CONFLICT, 'Only a chargeback the cardholder started can be reversed.', [
        { issue: 'chargeback_not_reversible' },
      ]);
    }

    const amountMinor = BigInt(cb.amountMinor);
    const account = coa.user(auth.userId, auth.asset, 'AVAILABLE').code;
    let posted: { entryId: string } | null = null;
    // The split is stored before it is posted. A retry after a lost reply then
    // posts the same split under the same key, and the ledger's replay answers
    // the entry it already holds — re-reading the balance instead (lower now, by
    // what the first attempt took) would record a split the ledger never posted.
    let collected: bigint | null = cb.reversalCollectedMinor === null ? null : BigInt(cb.reversalCollectedMinor);
    // Twice at most: the cardholder may spend between the read and the post,
    // and the ledger's I4 guard then refuses — never recorded, so re-planned.
    for (let attempt = 0; attempt < 2 && !posted; attempt++) {
      if (collected === null) {
        const available = await this.money.balance(account);
        collected = available <= 0n ? 0n : available < amountMinor ? available : amountMinor;
        await this.db
          .update(chargebacks)
          .set({ reversalCollectedMinor: collected.toString(), reversalUncollectedMinor: (amountMinor - collected).toString() })
          .where(and(eq(chargebacks.id, chargebackId), isNull(chargebacks.reversedAt)));
      }
      try {
        posted = await this.money.postEntry(
          cardTemplates.chargebackReversal(auth.userId, auth.asset, collected, amountMinor - collected, chargebackId),
        );
      } catch (e) {
        if (!(e instanceof DomainError && e.code === ErrorCode.INSUFFICIENT_FUNDS) || attempt === 1) throw e;
        collected = null;
      }
    }
    if (collected === null) throw new Error('chargeback reversal was not planned');
    const uncollected = amountMinor - collected;

    const done = await this.db.transaction(async (tx) => {
      const [row] = await tx
        .update(chargebacks)
        .set({
          reversedAt: new Date(),
          reversalEntryId: posted!.entryId,
          reversalCollectedMinor: collected.toString(),
          reversalUncollectedMinor: uncollected.toString(),
        })
        .where(and(eq(chargebacks.id, chargebackId), isNull(chargebacks.reversedAt)))
        .returning();
      if (!row) return null;
      await tx.insert(cardEvents).values({
        cardId: auth.cardId,
        userId: auth.userId,
        kind: 'card.chargeback_reversed',
        detail: { captureId: cb.captureId, chargebackId, amount: toMajor(amountMinor, scale), collected: toMajor(collected, scale) },
        actor: 'card-network',
        traceId: TraceContext.get()?.traceId ?? null,
      });
      await tx.insert(outbox).values({
        topic: Topics.card.chargebackReversed,
        payload: buildEvent({
          type: Topics.card.chargebackReversed,
          aggregateId: chargebackId,
          traceId: TraceContext.get()?.traceId ?? chargebackId,
          actor: auth.userId,
          payload: {
            chargebackId,
            captureId: cb.captureId,
            cardId: auth.cardId,
            userId: auth.userId,
            asset: auth.asset,
            amount: toMajor(amountMinor, scale),
            collected: toMajor(collected, scale),
            uncollected: toMajor(uncollected, scale),
            entryId: posted!.entryId,
            merchantName: auth.merchantName,
            cardLast4: await this.last4(auth.cardId),
          },
        }),
      });
      return row;
    });
    if (done) return view(done);
    // Reversed by a concurrent call between our read and our write: theirs stands.
    const [again] = await this.db.select().from(chargebacks).where(eq(chargebacks.id, chargebackId));
    return view(again);
  }

  // --- Expiry worker ---------------------------------------------------------

  /**
   * Releases authorizations nobody captured.
   *
   * The seven-day default is a promise to the cardholder, not housekeeping:
   * their money is held until this runs.
   *
   * ## Fresh rows first, and a cap on the ones that keep failing
   *
   * This used to take any fifty due rows, unordered, and only log a failure —
   * so a row that could not be released came back next tick, and fifty of them
   * filled every batch permanently. From then on nothing else expired. P5.10
   * found exactly that on the live stack: 83 rows failing every 15 seconds for
   * up to five days, 1,950 warnings in one log, and no way to tell from outside
   * whether a real cardholder's hold was stuck behind them.
   *
   * Now: least-tried first (so a row that has never failed always gets a slot
   * ahead of one that has), oldest first within that, and a failed release
   * records its attempt and its error. After `MAX_RELEASE_ATTEMPTS` the row is
   * parked — no longer selected — and counted by
   * `finfusion_card_expiry_stuck`, because a hold the system cannot release is
   * money a person has to look at.
   */
  async releaseExpired(now = new Date()): Promise<number> {
    const due = await this.db
      .select()
      .from(authorizations)
      .where(
        and(
          sql`${authorizations.status} IN ('approved','partially_captured')`,
          lte(authorizations.expiresAt, now),
          lt(authorizations.releaseAttempts, MAX_RELEASE_ATTEMPTS),
        ),
      )
      .orderBy(asc(authorizations.releaseAttempts), asc(authorizations.expiresAt))
      .limit(50);

    let released = 0;
    for (const auth of due) {
      try {
        // SYSTEM, said out loud: nobody asked for this, the clock did.
        await this.void(auth.id, SYSTEM, 'expired');
        released++;
      } catch (e) {
        const message = (e as Error).message.slice(0, 300);
        await this.db
          .update(authorizations)
          .set({
            releaseAttempts: sql`${authorizations.releaseAttempts} + 1`,
            releaseError: message,
          })
          .where(eq(authorizations.id, auth.id));
        const parked = auth.releaseAttempts + 1 >= MAX_RELEASE_ATTEMPTS;
        this.logger.warn(
          `could not expire authorization ${auth.id} (attempt ${auth.releaseAttempts + 1}/${MAX_RELEASE_ATTEMPTS}` +
            `${parked ? ' — parked, needs a person' : ''}): ${message}`,
        );
      }
    }
    return released;
  }

  /** Open authorizations the expiry job has given up on. Feeds the stuck gauge. */
  async stuckExpiries(): Promise<number> {
    const rows = (await this.db.execute(sql`
      SELECT count(*)::int AS n
        FROM cards.authorizations
       WHERE status IN ('approved','partially_captured')
         AND release_attempts >= ${MAX_RELEASE_ATTEMPTS}
    `)) as unknown as Array<{ n: number }>;
    return Number(rows[0]?.n ?? 0);
  }

  // --- Shared ----------------------------------------------------------------

  /** A card's last four, for event payloads. Never the PAN — that lives only in the vault. */
  private async last4(cardId: string): Promise<string> {
    const [row] = await this.db.select({ last4: cards.last4 }).from(cards).where(eq(cards.id, cardId)).limit(1);
    return row?.last4 ?? '0000';
  }

  /** The authorization, if `caller` may act on it; otherwise the same 404 as a missing one. */
  private async liveAuth(id: string, caller: Caller) {
    const [row] = await this.db
      .select()
      .from(authorizations)
      .where(eq(authorizations.id, id))
      .limit(1);
    if (!row || !mayAct(caller, row)) throw new NotFoundException('Authorization not found');
    return row;
  }

  private async captureWithAuth(captureId: string, caller: Caller) {
    const [capture] = await this.db
      .select()
      .from(captures)
      .where(eq(captures.id, captureId))
      .limit(1);
    if (!capture) throw new NotFoundException('Capture not found');
    // A capture someone else owns reads as a capture that does not exist.
    const auth = await this.liveAuth(capture.authorizationId, caller).catch(() => {
      throw new NotFoundException('Capture not found');
    });
    return { capture, auth };
  }

  /** Refunds plus chargebacks — they draw on the same pot. */
  private async returnedAgainst(captureId: string): Promise<bigint> {
    const rows = (await this.db.execute(sql`
      SELECT
        COALESCE((SELECT SUM(amount_minor) FROM cards.refunds WHERE capture_id = ${captureId}), 0)::text AS refunded,
        COALESCE((SELECT SUM(amount_minor) FROM cards.chargebacks WHERE capture_id = ${captureId}), 0)::text AS disputed
    `)) as unknown as Array<{ refunded: string; disputed: string }>;
    const row = rows[0];
    return BigInt(row.refunded) + BigInt(row.disputed);
  }

  private async merchantName(merchantId: string): Promise<string> {
    if (!merchantId) return 'Merchant';
    const [row] = await this.db
      .select({ name: simMerchants.name })
      .from(simMerchants)
      .where(eq(simMerchants.id, merchantId))
      .limit(1);
    return row?.name ?? 'Merchant';
  }
}

/**
 * Which decline codes are "the card is not allowed to", i.e. a 403 not a 402.
 *
 * Exported for `__tests__/lifecycle.spec.ts`, which drives `evaluateControls`
 * through every decline it can produce and checks each one is classified. The
 * failure this guards against is silent: a decline code added to the engine and
 * not added here becomes a 402, the app offers "try another card" for something
 * the user could fix in settings, and nothing anywhere reports an error.
 */
export function controlBlocked(code: string): boolean {
  return [
    'channel_blocked',
    'international_blocked',
    'merchant_locked',
    'mcc_blocked',
    'limit_exceeded',
    'card_frozen',
  ].includes(code);
}

function hashCode(code: string): string {
  return `sha256$${createHash('sha256').update(code).digest('hex')}`;
}

/**
 * Constant-time comparison of a 3-D Secure code against its stored hash.
 *
 * Exported for test. Comparing hashes rather than codes is what makes the
 * timing-safe part meaningful: both sides are fixed-length hex, so a length
 * mismatch cannot leak anything about the code itself.
 */
export function codeMatches(code: string, stored: string): boolean {
  const candidate = Buffer.from(hashCode(code));
  const expected = Buffer.from(stored);
  if (candidate.length !== expected.length) return false;
  return timingSafeEqual(candidate, expected);
}
