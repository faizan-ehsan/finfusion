import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import { and, desc, eq, isNull, sql } from 'drizzle-orm';
import { DomainError, ErrorCode } from '@finfusion/dto';
import { buildEvent, Topics } from '@finfusion/events';
import { toMajor, toMinor } from '@finfusion/ledger-kit';
import { TraceContext } from '@finfusion/platform';
import { DB, type CardDb } from '../db/db.module.js';
import {
  authorizations,
  captures,
  cardControls,
  cardEvents,
  cardPins,
  cards,
  chargebacks,
  outbox,
  physicalOrders,
  refunds,
  simMerchants,
  threeDsChallenges,
} from '../db/schema.js';
import { VaultService } from '../vault/vault.service.js';
import { LimitsService } from '../controls/limits.service.js';
import { MoneyClient } from '../clients/money.client.js';
import { CardMetrics } from '../metrics/card.metrics.js';
import { WalletTokensService, type WalletTokenView } from '../wallet/wallet-tokens.service.js';
import type { ControlsDto, CreateCardDto, LimitDto, OrderPhysicalDto } from './cards.dto.js';

export interface CardView {
  id: string;
  type: 'virtual' | 'disposable' | 'physical';
  scheme: 'visa' | 'mastercard';
  status: 'active' | 'frozen' | 'closed' | 'expired';
  asset: string;
  last4: string;
  expMonth: number;
  expYear: number;
  artKey: string;
  label: string | null;
  merchantLock: string | null;
  merchantLockName: string | null;
  singleUseConsumed: boolean;
  hasPin: boolean;

  /**
   * The network token.
   *
   * In a real system a cardholder never sees this — it is what the *merchant*
   * holds instead of a PAN. It is returned here because in this sandbox the
   * cardholder is also the merchant: the demo purchase, the 3DS screen and the
   * acceptance walk all have to originate an authorization, and the only actor
   * with a session is the person who owns the card.
   *
   * Safe to expose in a way a PAN is not, which is the entire argument for
   * tokenization (ADR-012): the token authorizes nothing on its own — every
   * authorization is still evaluated against the card's controls, limits and
   * balance — and it can be rotated without reissuing the card.
   *
   * It disappears from this view the moment there is a merchant application to
   * hold it, which is M06.
   */
  networkToken: string;
  createdAt: string;
}

/*
 * The rest of the card API's response shapes, declared rather than inferred.
 *
 * ## Why these exist at all
 *
 * `detail()`, `simulatedMerchants()` and `orderView()` returned object literals
 * and let TypeScript infer the type. That is fine inside the service and useless
 * outside it: a client has nothing to read but the implementation, so it writes
 * the shape from intuition — which is precisely how the web app shipped eleven
 * client/server field mismatches in P3.9 and four more in M04, every one of them
 * type-checking perfectly against itself.
 *
 * `scripts/gen-dart-models.mjs` exists to stop the mobile app repeating that, and
 * it can only read a declared `export interface`. So the shapes the clients
 * consume are named here, and the methods below are annotated with them. The
 * annotation is the load-bearing part: an inferred return that drifts from the
 * interface is now a compile error in this file rather than a blank column on a
 * screen.
 */

/** One spend cap. `mcc` null means the cap applies to everything. */
export interface CardLimitView {
  window: 'daily' | 'monthly';
  mcc: string | null;
  /** Major units, decimal string. */
  amount: string;
}

/** The channel toggles, server-enforced. Defaults are applied on read. */
export interface CardControlsView {
  online: boolean;
  pos: boolean;
  atm: boolean;
  contactless: boolean;
  international: boolean;
  blockedMccs: string[];
}

/** What the card has spent in each rolling window, for the limit sliders. */
export interface CardUsageView {
  dailySpent: string;
  monthlySpent: string;
}

/** One authorization as the card screens list it. Major units throughout. */
export interface CardTransactionView {
  id: string;
  merchantName: string;
  merchantCountry: string;
  mcc: string;
  channel: 'online' | 'pos' | 'atm' | 'contactless';
  /*
   * The authorization state machine's own enum, not a paraphrase of it.
   *
   * The first draft of this interface wrote `refunded` and `charged_back`,
   * reasoning from the lifecycle P05 describes. The schema's enum has neither: a
   * refund and a chargeback are rows in their own tables that leave the
   * authorization `captured`, and the state a reversal actually reaches is
   * `reversed`. Annotating `recentAuthorizations` with this interface turned
   * that into a compile error in this file — which is the whole argument for
   * declaring the shape instead of inferring it, made against its own author
   * within a minute of writing it.
   */
  status:
    | 'pending_3ds'
    | 'approved'
    | 'declined'
    | 'captured'
    | 'partially_captured'
    | 'voided'
    | 'expired'
    | 'reversed';
  amount: string;
  captured: string;
  /**
   * Returned to the cardholder against this purchase, by refund and by
   * chargeback. Added in P5.11: a refunded purchase is still `captured` — see
   * the note on `status` — so without these the list could not tell a
   * purchase the cardholder got their money back on from one they did not.
   */
  refunded: string;
  disputed: string;
  /** Paid through a phone wallet rather than the card itself. P5.11. */
  wallet: 'apple_pay' | 'google_pay' | null;
  declineCode: string | null;
  declineReason: string | null;
  createdAt: string;
}

/** One capture against a purchase, with what has been returned against it. */
export interface CardCaptureView {
  id: string;
  amount: string;
  refunded: string;
  disputed: string;
  /** What is left that a refund or chargeback may still return. */
  returnable: string;
  createdAt: string;
}

/**
 * One step in a purchase's life, read from the append-only `card_events`.
 *
 * `kind` is the audit row's own kind (`card.auth_approved`, `card.captured`,
 * `card.refunded`, …) so the clients translate a fixed vocabulary; `detail` is a
 * short machine value where the step has one — a decline code, a chargeback
 * reason code, the 3-D Secure outcome.
 */
export interface CardTimelineEntryView {
  kind: string;
  at: string;
  amount: string | null;
  detail: string | null;
}

/**
 * `GET /cards/:id/transactions/:authorizationId` — the transaction detail P05
 * §Outputs lists among the web screens and M05 §2 describes as "auth→capture
 * status, refund". Added in P5.11; until then the list row was all there was.
 */
export interface CardTransactionDetailView {
  cardId: string;
  asset: string;
  transaction: CardTransactionView;
  captures: CardCaptureView[];
  timeline: CardTimelineEntryView[];
  /** The live 3-D Secure challenge, while the purchase is waiting on one. */
  challengeId: string | null;
}

/**
 * A plastic card on its way. `address` is pre-joined for display.
 *
 * `ordered`, not `placed` — see the note on `CardTransactionView.status`. The
 * same first draft invented both, and the same annotation caught both.
 */
export interface PhysicalOrderView {
  id: string;
  status: 'ordered' | 'printed' | 'shipped' | 'delivered' | 'cancelled';
  trackingRef: string;
  recipientName: string;
  address: string;
  deliveredAt: string | null;
  createdAt: string;
}

/** Everything `/cards/:id` returns, which is what the detail screen renders. */
export interface CardDetailView {
  card: CardView;
  controls: CardControlsView;
  limits: CardLimitView[];
  usage: CardUsageView;
  transactions: CardTransactionView[];
  physicalOrder: PhysicalOrderView | null;
  /** The phones this card is in (P5.11). Removed tokens included, newest first. */
  walletTokens: WalletTokenView[];
}

/**
 * A merchant the sandbox can buy from.
 *
 * `alwaysDeclines` and `alwaysChallenges` are published on purpose: a demo that
 * hides which merchant is rigged makes the declined path look like a bug.
 */
export interface SimMerchantView {
  id: string;
  name: string;
  mcc: string;
  country: string;
  category: string;
  alwaysDeclines: boolean;
  alwaysChallenges: boolean;
}

/**
 * Card lifecycle: issue, list, show, freeze, PIN, order plastic.
 *
 * Everything that moves money lives in `authorizations.service.ts`. The split is
 * the same one M03 drew between a payment and its posting: this service owns
 * what a card *is*, that one owns what a card *does*.
 */
@Injectable()
export class CardsService {
  constructor(
    @Inject(DB) private readonly handle: CardDb,
    private readonly vault: VaultService,
    private readonly limits: LimitsService,
    private readonly money: MoneyClient,
    private readonly metrics: CardMetrics,
    private readonly wallet: WalletTokensService,
  ) {}

  private get db() {
    return this.handle.db;
  }

  // --- Issuing ---------------------------------------------------------------

  /**
   * Issues a card and returns its secrets **once**.
   *
   * The PAN and CVV come back on this response and never again without step-up.
   * That is how a real issuer behaves and it is also the only moment the user
   * has proved possession recently enough for it to mean anything — they just
   * asked for the card.
   */
  async create(
    userId: string,
    dto: CreateCardDto,
  ): Promise<CardView & { pan: string; cvv: string }> {
    const asset = dto.asset.toUpperCase();

    // Fiat only. A card denominated in BTC would authorize in satoshis against
    // merchants priced in dollars, and M05 builds no cross-currency leg to
    // bridge them (posting-schemes §3e). Refusing is honest; pretending would
    // produce a card that declines everything for reasons the user cannot see.
    const fiat = await this.money.fiatAssets();
    if (!fiat.includes(asset)) {
      throw new DomainError(
        ErrorCode.VALIDATION_ERROR,
        `Cards can be issued in ${fiat.join(', ')}. ${asset} is not a supported card currency.`,
        [{ field: 'asset', issue: 'unsupported_card_asset' }],
      );
    }

    if (dto.merchantLock) {
      const [merchant] = await this.db
        .select()
        .from(simMerchants)
        .where(eq(simMerchants.id, dto.merchantLock))
        .limit(1);
      if (!merchant) {
        throw new DomainError(ErrorCode.VALIDATION_ERROR, 'That merchant does not exist.', [
          { field: 'merchantLock', issue: 'unknown_merchant' },
        ]);
      }
    }

    const scheme = dto.scheme ?? 'visa';
    const secrets = this.vault.mint(scheme);

    const row = await this.db.transaction(async (tx) => {
      const [created] = await tx
        .insert(cards)
        .values({
          userId,
          type: dto.type,
          scheme,
          asset,
          last4: secrets.last4,
          expMonth: secrets.expMonth,
          expYear: secrets.expYear,
          networkToken: secrets.networkToken,
          artKey: dto.artKey ?? 'graphite',
          label: dto.label ?? null,
          merchantLock: dto.merchantLock ?? null,
        })
        .returning();

      await this.vault.store(tx, created.id, secrets);

      // Controls exist from the first moment, so the authorization path never
      // has to cope with "no controls row yet" — a branch that would be taken
      // exactly once per card and therefore never tested.
      await tx.insert(cardControls).values({ cardId: created.id });

      await tx.insert(cardEvents).values({
        cardId: created.id,
        userId,
        kind: 'card.created',
        detail: { type: dto.type, scheme, asset, last4: secrets.last4 },
        actor: userId,
        traceId: TraceContext.get()?.traceId ?? null,
      });

      await tx.insert(outbox).values({
        topic: Topics.card.created,
        payload: buildEvent({
          type: Topics.card.created,
          aggregateId: created.id,
          traceId: TraceContext.get()?.traceId ?? created.id,
          actor: userId,
          payload: {
            cardId: created.id,
            userId,
            type: dto.type,
            scheme,
            asset,
            last4: secrets.last4,
            merchantLock: dto.merchantLock ?? null,
          },
        }),
      });

      return created;
    });

    this.metrics.cardsIssued.inc({ type: dto.type });

    return { ...(await this.viewOf(row.id, userId)), pan: secrets.pan, cvv: secrets.cvv };
  }

  // --- Reading ---------------------------------------------------------------

  async list(userId: string): Promise<CardView[]> {
    const rows = await this.db
      .select()
      .from(cards)
      .where(eq(cards.userId, userId))
      .orderBy(desc(cards.createdAt));

    if (!rows.length) return [];

    // One query for every PIN rather than one per card: the carousel shows every
    // card the user owns, and N+1 on a list screen is how a fast page becomes a
    // slow one without anyone changing the page.
    const pinned = new Set(
      (
        await this.db
          .select({ cardId: cardPins.cardId })
          .from(cardPins)
          .where(sql`${cardPins.cardId} IN ${rows.map((r) => r.id)}`)
      ).map((p) => p.cardId),
    );

    const locks = await this.merchantNames(rows.map((r) => r.merchantLock));

    return rows.map((r) => this.toView(r, pinned.has(r.id), locks));
  }

  /** IDOR guard for every card route: not theirs means not found, never 403. */
  async ownedOrThrow(cardId: string, userId: string) {
    const [row] = await this.db
      .select()
      .from(cards)
      .where(and(eq(cards.id, cardId), eq(cards.userId, userId)))
      .limit(1);
    if (!row) throw new NotFoundException('Card not found');
    return row;
  }

  async viewOf(cardId: string, userId: string): Promise<CardView> {
    const row = await this.ownedOrThrow(cardId, userId);
    const [pin] = await this.db.select().from(cardPins).where(eq(cardPins.cardId, cardId)).limit(1);
    const locks = await this.merchantNames([row.merchantLock]);
    return this.toView(row, Boolean(pin), locks);
  }

  /** Card detail: controls, limits, live usage and recent transactions. */
  async detail(cardId: string, userId: string): Promise<CardDetailView> {
    const card = await this.viewOf(cardId, userId);
    const [controls] = await this.db
      .select()
      .from(cardControls)
      .where(eq(cardControls.cardId, cardId))
      .limit(1);

    const scale = await this.money.assetScale(card.asset);
    const [limits, usage, txns, order, walletTokens] = await Promise.all([
      this.limits.listFor(cardId),
      this.limits.usageFor(cardId, new Date()),
      this.recentAuthorizations(cardId, scale),
      this.liveOrder(cardId),
      this.wallet.listFor(cardId),
    ]);

    return {
      card,
      controls: {
        online: controls?.online ?? true,
        pos: controls?.pos ?? true,
        atm: controls?.atm ?? false,
        contactless: controls?.contactless ?? true,
        international: controls?.international ?? false,
        blockedMccs: controls?.blockedMccs ?? [],
      },
      limits: limits.map((l) => ({ ...l, amount: toMajor(BigInt(l.amountMinor), scale) })),
      usage: {
        dailySpent: toMajor(usage.dailyMinor, scale),
        monthlySpent: toMajor(usage.monthlyMinor, scale),
      },
      transactions: txns,
      physicalOrder: order,
      walletTokens,
    };
  }

  private async recentAuthorizations(
    cardId: string,
    scale: number,
  ): Promise<CardTransactionView[]> {
    const rows = await this.db
      .select()
      .from(authorizations)
      .where(eq(authorizations.cardId, cardId))
      .orderBy(desc(authorizations.createdAt))
      .limit(25);

    const returned = await this.returnedByAuthorization(rows.map((r) => r.id));
    return rows.map((a) => this.transactionView(a, scale, returned.get(a.id)));
  }

  /**
   * One purchase, its captures, and every step it went through.
   *
   * Ownership is the card's: an authorization on someone else's card is the
   * same 404 as one that does not exist, and so is a real authorization asked
   * for under the wrong card id — the pair must match, or a caller could read
   * any purchase by pairing its id with a card of their own.
   */
  async transaction(
    cardId: string,
    authorizationId: string,
    userId: string,
  ): Promise<CardTransactionDetailView> {
    const card = await this.ownedOrThrow(cardId, userId);
    const [auth] = await this.db
      .select()
      .from(authorizations)
      .where(and(eq(authorizations.id, authorizationId), eq(authorizations.cardId, cardId)))
      .limit(1);
    if (!auth) throw new NotFoundException('Transaction not found');

    const scale = await this.money.assetScale(card.asset);
    const captureRows = await this.db
      .select()
      .from(captures)
      .where(eq(captures.authorizationId, auth.id))
      .orderBy(captures.createdAt);
    const captureIds = captureRows.map((c) => c.id);

    const [refundRows, chargebackRows, events, challenge] = await Promise.all([
      captureIds.length
        ? this.db.select().from(refunds).where(sql`${refunds.captureId} IN ${captureIds}`)
        : Promise.resolve([] as Array<typeof refunds.$inferSelect>),
      captureIds.length
        ? this.db.select().from(chargebacks).where(sql`${chargebacks.captureId} IN ${captureIds}`)
        : Promise.resolve([] as Array<typeof chargebacks.$inferSelect>),
      this.db
        .select()
        .from(cardEvents)
        .where(
          and(
            eq(cardEvents.cardId, cardId),
            captureIds.length
              ? sql`(${cardEvents.detail}->>'authorizationId' = ${auth.id} OR ${cardEvents.detail}->>'captureId' IN ${captureIds})`
              : sql`${cardEvents.detail}->>'authorizationId' = ${auth.id}`,
          ),
        )
        .orderBy(cardEvents.createdAt),
      auth.status === 'pending_3ds'
        ? this.db
            .select({ id: threeDsChallenges.id })
            .from(threeDsChallenges)
            .where(
              and(
                eq(threeDsChallenges.authorizationId, auth.id),
                eq(threeDsChallenges.status, 'issued'),
              ),
            )
            .limit(1)
        : Promise.resolve([] as Array<{ id: string }>),
    ]);

    const sum = (rows: Array<{ amountMinor: string }>) =>
      rows.reduce((acc, r) => acc + BigInt(r.amountMinor), 0n);

    const captureViews: CardCaptureView[] = captureRows.map((c) => {
      const refunded = sum(refundRows.filter((r) => r.captureId === c.id));
      const disputed = sum(chargebackRows.filter((b) => b.captureId === c.id));
      const amount = BigInt(c.amountMinor);
      return {
        id: c.id,
        amount: toMajor(amount, scale),
        refunded: toMajor(refunded, scale),
        disputed: toMajor(disputed, scale),
        returnable: toMajor(amount - refunded - disputed, scale),
        createdAt: c.createdAt.toISOString(),
      };
    });

    // The request itself has no audit row of its own — the decision is what
    // gets audited — so the timeline starts from the authorization's birth.
    const timeline: CardTimelineEntryView[] = [
      {
        kind: 'card.auth_requested',
        at: auth.createdAt.toISOString(),
        amount: toMajor(BigInt(auth.amountMinor), scale),
        detail: auth.channel,
      },
      ...events.map((e) => {
        const d = (e.detail ?? {}) as Record<string, unknown>;
        const amount = typeof d.amount === 'string' ? d.amount : typeof d.released === 'string' ? d.released : null;
        const detail =
          typeof d.code === 'string'
            ? d.code
            : typeof d.reasonCode === 'string'
              ? d.reasonCode
              : typeof d.threeDs === 'string'
                ? d.threeDs
                : null;
        return { kind: e.kind, at: e.createdAt.toISOString(), amount, detail };
      }),
    ];

    return {
      cardId,
      asset: card.asset,
      transaction: this.transactionView(auth, scale, {
        refunded: sum(refundRows),
        disputed: sum(chargebackRows),
      }),
      captures: captureViews,
      timeline,
      challengeId: challenge[0]?.id ?? null,
    };
  }

  /**
   * Refunded and charged-back totals per authorization, in one query.
   *
   * One query for the whole list, for the reason `list()` gives about PINs: N+1
   * on a list screen is how a fast page becomes a slow one unnoticed.
   */
  private async returnedByAuthorization(
    ids: string[],
  ): Promise<Map<string, { refunded: bigint; disputed: bigint }>> {
    if (!ids.length) return new Map();
    const rows = (await this.db.execute(sql`
      SELECT cap.authorization_id::text AS auth_id,
             COALESCE(SUM(r.total), 0)::text AS refunded,
             COALESCE(SUM(b.total), 0)::text AS disputed
        FROM cards.captures cap
        LEFT JOIN LATERAL (
          SELECT SUM(amount_minor) AS total FROM cards.refunds WHERE capture_id = cap.id
        ) r ON true
        LEFT JOIN LATERAL (
          SELECT SUM(amount_minor) AS total FROM cards.chargebacks WHERE capture_id = cap.id
        ) b ON true
       WHERE cap.authorization_id IN ${ids}
       GROUP BY cap.authorization_id
    `)) as unknown as Array<{ auth_id: string; refunded: string; disputed: string }>;
    return new Map(
      rows.map((r) => [r.auth_id, { refunded: BigInt(r.refunded), disputed: BigInt(r.disputed) }]),
    );
  }

  private transactionView(
    a: typeof authorizations.$inferSelect,
    scale: number,
    returned: { refunded: bigint; disputed: bigint } | undefined,
  ): CardTransactionView {
    return {
      id: a.id,
      merchantName: a.merchantName,
      merchantCountry: a.merchantCountry,
      mcc: a.mcc,
      channel: a.channel,
      status: a.status,
      amount: toMajor(BigInt(a.amountMinor), scale),
      captured: toMajor(BigInt(a.capturedMinor), scale),
      refunded: toMajor(returned?.refunded ?? 0n, scale),
      disputed: toMajor(returned?.disputed ?? 0n, scale),
      wallet: a.wallet,
      declineCode: a.declineCode,
      declineReason: a.declineReason,
      createdAt: a.createdAt.toISOString(),
    };
  }

  // --- Reveal ----------------------------------------------------------------

  /**
   * The PAN and CVV, behind step-up. The route carries `@RequiresStepUp()`; this
   * method is reached only after the guard has passed.
   *
   * Audited unconditionally, and *before* the decrypt: a reveal that threw
   * halfway would otherwise leave no trace of the attempt, and an attempt is
   * exactly what an audit trail is for.
   */
  async reveal(cardId: string, userId: string): Promise<{ pan: string; cvv: string; expMonth: number; expYear: number }> {
    const card = await this.ownedOrThrow(cardId, userId);

    await this.db.insert(cardEvents).values({
      cardId,
      userId,
      kind: 'card.revealed',
      // Never the PAN, not even the last four — the audit records that a reveal
      // happened, not what was revealed.
      detail: {},
      actor: userId,
      traceId: TraceContext.get()?.traceId ?? null,
    });

    this.metrics.reveals.inc();
    const secrets = await this.vault.reveal(cardId);
    return { ...secrets, expMonth: card.expMonth, expYear: card.expYear };
  }

  // --- Freeze ----------------------------------------------------------------

  async setFrozen(cardId: string, userId: string, frozen: boolean): Promise<CardView> {
    const card = await this.ownedOrThrow(cardId, userId);

    if (card.status === 'closed' || card.status === 'expired') {
      throw new DomainError(ErrorCode.CONFLICT, 'This card can no longer be changed.', [
        { issue: 'card_not_active' },
      ]);
    }

    // Already in the requested state: return it rather than writing a second
    // event. A freeze button tapped twice is one freeze.
    if ((card.status === 'frozen') === frozen) return this.viewOf(cardId, userId);

    await this.db.transaction(async (tx) => {
      await tx
        .update(cards)
        .set({
          status: frozen ? 'frozen' : 'active',
          frozenAt: frozen ? new Date() : null,
          updatedAt: new Date(),
        })
        .where(eq(cards.id, cardId));

      await tx.insert(cardEvents).values({
        cardId,
        userId,
        kind: frozen ? 'card.frozen' : 'card.unfrozen',
        detail: { frozen },
        actor: userId,
        traceId: TraceContext.get()?.traceId ?? null,
      });

      await tx.insert(outbox).values({
        topic: Topics.card.frozen,
        payload: buildEvent({
          type: Topics.card.frozen,
          aggregateId: cardId,
          traceId: TraceContext.get()?.traceId ?? cardId,
          actor: userId,
          payload: { cardId, userId, frozen },
        }),
      });
    });

    return this.viewOf(cardId, userId);
  }

  // --- Controls and limits ---------------------------------------------------

  async updateControls(cardId: string, userId: string, dto: ControlsDto) {
    await this.ownedOrThrow(cardId, userId);

    const patch: Record<string, unknown> = { updatedAt: new Date() };
    for (const key of ['online', 'pos', 'atm', 'contactless', 'international'] as const) {
      if (dto[key] !== undefined) patch[key] = dto[key];
    }
    if (dto.blockedMccs !== undefined) patch.blockedMccs = dto.blockedMccs;

    await this.db.transaction(async (tx) => {
      await tx.update(cardControls).set(patch).where(eq(cardControls.cardId, cardId));
      await tx.insert(cardEvents).values({
        cardId,
        userId,
        kind: 'card.controls_changed',
        detail: patch,
        actor: userId,
        traceId: TraceContext.get()?.traceId ?? null,
      });
    });

    return (await this.detail(cardId, userId)).controls;
  }

  async updateLimits(cardId: string, userId: string, limits: LimitDto[]) {
    const card = await this.ownedOrThrow(cardId, userId);
    const scale = await this.money.assetScale(card.asset);

    // Rejected before the write rather than relying on the unique index, so the
    // user gets a sentence instead of a constraint name.
    const seen = new Set<string>();
    for (const l of limits) {
      const key = `${l.window}:${l.mcc ?? '*'}`;
      if (seen.has(key)) {
        throw new DomainError(
          ErrorCode.VALIDATION_ERROR,
          `You have set two ${l.window} limits for the same merchant type.`,
          [{ field: 'limits', issue: 'duplicate_limit' }],
        );
      }
      seen.add(key);
    }

    await this.limits.replace(
      cardId,
      limits.map((l) => ({
        window: l.window,
        mcc: l.mcc ?? null,
        amountMinor: toMinor(l.amount, scale),
      })),
    );

    await this.db.insert(cardEvents).values({
      cardId,
      userId,
      kind: 'card.limits_changed',
      detail: { limits: limits.map((l) => ({ window: l.window, mcc: l.mcc ?? null, amount: l.amount })) },
      actor: userId,
      traceId: TraceContext.get()?.traceId ?? null,
    });

    const saved = await this.limits.listFor(cardId);
    return saved.map((l) => ({ ...l, amount: toMajor(BigInt(l.amountMinor), scale) }));
  }

  // --- PIN -------------------------------------------------------------------

  async setPin(cardId: string, userId: string, pin: string): Promise<{ hasPin: true }> {
    await this.ownedOrThrow(cardId, userId);

    // Four identical digits or a straight run is the PIN equivalent of
    // "password": refused here rather than left to the user to regret.
    if (/^(\d)\1{3}$/.test(pin) || '0123456789'.includes(pin) || '9876543210'.includes(pin)) {
      throw new DomainError(
        ErrorCode.VALIDATION_ERROR,
        'Choose a less predictable PIN — not four of the same digit, and not a run.',
        [{ field: 'pin', issue: 'weak_pin' }],
      );
    }

    const hash = this.vault.hashPin(pin);
    await this.db.transaction(async (tx) => {
      await tx
        .insert(cardPins)
        .values({ cardId, hash })
        .onConflictDoUpdate({ target: cardPins.cardId, set: { hash, updatedAt: new Date() } });

      await tx.insert(cardEvents).values({
        cardId,
        userId,
        kind: 'card.pin_set',
        detail: {},
        actor: userId,
        traceId: TraceContext.get()?.traceId ?? null,
      });
    });

    return { hasPin: true };
  }

  // --- Physical orders -------------------------------------------------------

  async orderPhysical(cardId: string, userId: string, dto: OrderPhysicalDto) {
    const card = await this.ownedOrThrow(cardId, userId);

    if (card.type !== 'physical') {
      throw new DomainError(
        ErrorCode.VALIDATION_ERROR,
        'Only a physical card can be posted. Create one of those to order plastic.',
        [{ issue: 'not_a_physical_card' }],
      );
    }

    const existing = await this.liveOrder(cardId);
    if (existing) {
      throw new DomainError(ErrorCode.CONFLICT, 'This card is already on its way to you.', [
        { issue: 'order_already_live' },
      ]);
    }

    const trackingRef = `FF-TRK-${Date.now().toString(36).toUpperCase()}`;
    const [order] = await this.db
      .insert(physicalOrders)
      .values({
        cardId,
        userId,
        recipientName: dto.recipientName,
        line1: dto.line1,
        line2: dto.line2 ?? null,
        city: dto.city,
        postcode: dto.postcode,
        country: dto.country,
        trackingRef,
        // The simulator advances it; see `orders.jobs.ts`.
        nextAdvanceAt: new Date(Date.now() + 20_000),
      })
      .returning();

    await this.db.insert(cardEvents).values({
      cardId,
      userId,
      kind: 'card.order_placed',
      detail: { orderId: order.id, trackingRef },
      actor: userId,
      traceId: TraceContext.get()?.traceId ?? null,
    });

    return this.orderView(order);
  }

  /** Ownership-checked wrapper for the tracking screen. */
  async orderFor(cardId: string, userId: string) {
    await this.ownedOrThrow(cardId, userId);
    return this.liveOrder(cardId);
  }

  /**
   * The merchants a card can be locked to, and that the demo can buy from.
   *
   * Exposed because the create-card screen needs real ids for its merchant-lock
   * picker, and the 3DS demo needs to know which merchants always challenge.
   * `alwaysDeclines` is included on purpose: a demo that hides which merchant
   * is rigged makes the declined path look like a bug.
   */
  async simulatedMerchants(): Promise<SimMerchantView[]> {
    // The curated demo directory only. FinFusion merchants (M06, `ffm-…`) are
    // real businesses registered by the merchant service; listing every one of
    // them in a demo picker would grow without bound and mix the rigged demo
    // merchants with real ones.
    const rows = await this.db
      .select()
      .from(simMerchants)
      .where(isNull(simMerchants.acquirerMerchantId))
      .orderBy(simMerchants.name);
    return rows.map((m) => ({
      id: m.id,
      name: m.name,
      mcc: m.mcc,
      country: m.country,
      category: m.category,
      alwaysDeclines: m.alwaysDeclines,
      alwaysChallenges: m.alwaysChallenges,
    }));
  }

  async liveOrder(cardId: string): Promise<PhysicalOrderView | null> {
    const [row] = await this.db
      .select()
      .from(physicalOrders)
      .where(eq(physicalOrders.cardId, cardId))
      .orderBy(desc(physicalOrders.createdAt))
      .limit(1);
    if (!row) return null;
    return this.orderView(row);
  }

  private orderView(row: typeof physicalOrders.$inferSelect): PhysicalOrderView {
    return {
      id: row.id,
      status: row.status,
      trackingRef: row.trackingRef,
      recipientName: row.recipientName,
      address: [row.line1, row.line2, row.city, row.postcode, row.country].filter(Boolean).join(', '),
      deliveredAt: row.deliveredAt?.toISOString() ?? null,
      createdAt: row.createdAt.toISOString(),
    };
  }

  // --- Shared ----------------------------------------------------------------

  private async merchantNames(ids: Array<string | null>): Promise<Map<string, string>> {
    const wanted = [...new Set(ids.filter((i): i is string => Boolean(i)))];
    if (!wanted.length) return new Map();
    const rows = await this.db
      .select({ id: simMerchants.id, name: simMerchants.name })
      .from(simMerchants)
      .where(sql`${simMerchants.id} IN ${wanted}`);
    return new Map(rows.map((r) => [r.id, r.name]));
  }

  private toView(
    row: typeof cards.$inferSelect,
    hasPin: boolean,
    locks: Map<string, string>,
  ): CardView {
    return {
      id: row.id,
      type: row.type,
      scheme: row.scheme,
      status: row.status,
      asset: row.asset,
      last4: row.last4,
      expMonth: row.expMonth,
      expYear: row.expYear,
      artKey: row.artKey,
      label: row.label,
      merchantLock: row.merchantLock,
      merchantLockName: row.merchantLock ? (locks.get(row.merchantLock) ?? null) : null,
      singleUseConsumed: row.singleUseConsumedAt !== null,
      hasPin,
      networkToken: row.networkToken,
      createdAt: row.createdAt.toISOString(),
    };
  }
}
