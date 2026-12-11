import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import { and, asc, eq } from 'drizzle-orm';
import { DomainError, ErrorCode } from '@finfusion/dto';
import { toMajor } from '@finfusion/ledger-kit';
import { DB, type CardDb } from '../db/db.module.js';
import { authorizations, captures, cardControls, cards, simMerchants, threeDsChallenges } from '../db/schema.js';
import { MoneyClient } from '../clients/money.client.js';
import { evaluateControls } from '../controls/decision.js';

/** The network id a FinFusion merchant charges as. */
export function networkMerchantId(merchantUuid: string): string {
  return `ffm-${merchantUuid}`;
}

/**
 * FinFusion as the acquirer (M06): the merchant service registering its
 * merchants on the network, and reading back what happened to the
 * authorizations made at them.
 *
 * Money movements go through `AuthorizationsService` with an `Acquirer`
 * caller, so capture, void and refund keep exactly one implementation and the
 * acquirer is held to the same rules — and to the same ownership check — as
 * everyone else.
 */
@Injectable()
export class AcquirerService {
  constructor(
    @Inject(DB) private readonly handle: CardDb,
    private readonly money: MoneyClient,
  ) {}

  private get db() {
    return this.handle.db;
  }

  /**
   * Registers (or updates) a FinFusion merchant on the network. Idempotent: the
   * merchant service calls it before every card charge, so a renamed business
   * shows its new name on the very next cardholder statement.
   */
  async registerMerchant(merchantUuid: string, input: { name: string; mcc: string; country: string }) {
    const id = networkMerchantId(merchantUuid);
    await this.db
      .insert(simMerchants)
      .values({
        id,
        name: input.name,
        mcc: input.mcc,
        country: input.country,
        category: 'merchant',
        acquirerMerchantId: merchantUuid,
      })
      .onConflictDoUpdate({
        target: simMerchants.id,
        set: { name: input.name, mcc: input.mcc, country: input.country },
      });
    return { networkMerchantId: id, name: input.name, mcc: input.mcc, country: input.country };
  }

  /**
   * The card a signed-in cardholder chose at a FinFusion checkout — theirs, or
   * the same 404 as a card that does not exist.
   *
   * The checkout sends the card's **id**, never its network token: the token
   * is a credential that moves money, and the customer's browser has no reason
   * to hold one. It is resolved here, inside the service that issued it.
   */
  async cardholderCard(userId: string, cardId: string) {
    const [card] = await this.db
      .select({
        id: cards.id,
        userId: cards.userId,
        networkToken: cards.networkToken,
        last4: cards.last4,
        scheme: cards.scheme,
        expMonth: cards.expMonth,
        expYear: cards.expYear,
      })
      .from(cards)
      .where(eq(cards.id, cardId))
      .limit(1);
    if (!card || card.userId !== userId) throw new NotFoundException('Unknown card');
    return card;
  }

  /**
   * A zero-amount account check (M06, P6.6): may this cardholder's card be kept
   * on file at this merchant to be charged later — a free trial's card, with
   * nothing to charge today.
   *
   * The same rules as a real authorization, from the same pure function, with
   * an amount of zero: a frozen, closed or expired card is refused, as is one
   * with online payments switched off, a lock to another merchant, the wrong
   * currency, or this merchant's category blocked. A zero amount cannot exceed a
   * limit and moves nothing, so there is no hold, no authorization row and no
   * ledger entry — a real network's account-status inquiry is not a purchase
   * either. A single-use card is refused outright: keeping one on file for
   * repeat charges is a promise it cannot keep.
   *
   * The cardholder authenticated at the merchant service — signed in, under a
   * fresh step-up — which is why this is not challenged with 3-D Secure.
   */
  async verifyCardholderCard(merchantUuid: string, input: { userId: string; cardId: string; asset: string }) {
    const [card] = await this.db.select().from(cards).where(eq(cards.id, input.cardId)).limit(1);
    if (!card || card.userId !== input.userId) throw new NotFoundException('Unknown card');
    if (card.type === 'disposable') {
      throw new DomainError(ErrorCode.VALIDATION_ERROR, 'A single-use card cannot be saved for repeat payments. Choose another card.', [
        { field: 'cardId', issue: 'single_use_card' },
      ]);
    }
    const [[merchant], [controls]] = await Promise.all([
      this.db.select().from(simMerchants).where(eq(simMerchants.id, networkMerchantId(merchantUuid))).limit(1),
      this.db.select().from(cardControls).where(eq(cardControls.cardId, card.id)).limit(1),
    ]);
    if (!merchant) {
      throw new DomainError(ErrorCode.VALIDATION_ERROR, 'Unknown merchant.', [{ field: 'merchantId', issue: 'unknown_merchant' }]);
    }
    const decision = evaluateControls(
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
      [],
      {
        amountMinor: 0n,
        asset: input.asset.toUpperCase(),
        mcc: merchant.mcc,
        channel: 'online',
        merchantId: merchant.id,
        merchantCountry: merchant.country,
      },
      new Date(),
    );
    if (!decision.approved) {
      throw new DomainError(ErrorCode.DECLINED, decision.reason ?? 'This card cannot be saved here.', [{ issue: decision.code ?? 'declined' }]);
    }
    return {
      verified: true as const,
      card: { last4: card.last4, scheme: card.scheme },
      credential: { token: card.networkToken, last4: card.last4, scheme: card.scheme, expMonth: card.expMonth, expYear: card.expYear },
    };
  }

  /** One authorization made at this merchant, with its captures — or the same 404 as a stranger's. */
  async authorization(merchantUuid: string, authorizationId: string) {
    const [row] = await this.db
      .select({ auth: authorizations, last4: cards.last4, scheme: cards.scheme })
      .from(authorizations)
      .innerJoin(cards, eq(cards.id, authorizations.cardId))
      .where(and(eq(authorizations.id, authorizationId), eq(authorizations.merchantId, networkMerchantId(merchantUuid))))
      .limit(1);
    if (!row) throw new NotFoundException('Authorization not found');
    const { auth } = row;

    const scale = await this.money.assetScale(auth.asset);
    const [caps, challenge] = await Promise.all([
      this.db
        .select({ id: captures.id, amountMinor: captures.amountMinor, createdAt: captures.createdAt })
        .from(captures)
        .where(eq(captures.authorizationId, auth.id))
        .orderBy(asc(captures.createdAt)),
      auth.status === 'pending_3ds'
        ? this.db
            .select({ id: threeDsChallenges.id, expiresAt: threeDsChallenges.expiresAt })
            .from(threeDsChallenges)
            .where(and(eq(threeDsChallenges.authorizationId, auth.id), eq(threeDsChallenges.status, 'issued')))
            .limit(1)
        : Promise.resolve([]),
    ]);

    return {
      authorizationId: auth.id,
      status: auth.status,
      initiatedBy: auth.initiatedBy,
      asset: auth.asset,
      amount: toMajor(BigInt(auth.amountMinor), scale),
      captured: toMajor(BigInt(auth.capturedMinor), scale),
      declineCode: auth.declineCode,
      declineReason: auth.declineReason,
      card: { last4: row.last4, scheme: row.scheme },
      challenge: challenge[0] ? { challengeId: challenge[0].id, expiresAt: challenge[0].expiresAt } : null,
      captures: caps.map((c) => ({ captureId: c.id, amount: toMajor(BigInt(c.amountMinor), scale), at: c.createdAt })),
    };
  }
}
