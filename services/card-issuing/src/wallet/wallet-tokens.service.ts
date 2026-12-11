import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import { and, desc, eq, sql } from 'drizzle-orm';
import { DomainError, ErrorCode } from '@finfusion/dto';
import { buildEvent, Topics } from '@finfusion/events';
import { TraceContext } from '@finfusion/platform';
import { DB, type CardDb } from '../db/db.module.js';
import { cardEvents, cards, cardTokens, outbox } from '../db/schema.js';
import { WalletProvisioningGateway } from './wallet.gateway.js';

export type Wallet = 'apple_pay' | 'google_pay';

/** A card as it lives in a phone's wallet. Never carries the token reference. */
export interface WalletTokenView {
  id: string;
  wallet: Wallet;
  walletName: string;
  deviceName: string;
  dpanLast4: string;
  status: 'active' | 'removed';
  createdAt: string;
}

const WALLET_NAMES: Record<Wallet, string> = { apple_pay: 'Apple Pay', google_pay: 'Google Pay' };

/**
 * Five devices per card. Enough for a phone, a watch and a tablet in each
 * ecosystem; few enough that "twenty devices" — the shape of a card being
 * farmed out — is refused rather than recorded.
 */
const MAX_ACTIVE_TOKENS = 5;

/**
 * Wallet tokens: a card provisioned into Apple Pay or Google Pay.
 *
 * ## Why a token is its own thing
 *
 * The device never holds the PAN. It holds a token reference, the network maps
 * that reference back to the card at authorization, and the two credentials
 * have separate lives: removing the token from a lost phone must not touch the
 * card, and freezing the card must stop every token on it. The second property
 * comes free — an authorization through a token is still an authorization of
 * the card, and the frozen check runs on the card — and is asserted by test
 * rather than assumed.
 *
 * ## Why provisioning is step-up gated
 *
 * A wallet token is a new way to spend the card, created from inside the app.
 * If a session were stolen, adding the card to the attacker's phone is the
 * move that turns a session into money; so the route carries
 * `@RequiresStepUp()`, the same as revealing the number.
 */
@Injectable()
export class WalletTokensService {
  constructor(
    @Inject(DB) private readonly handle: CardDb,
    private readonly gateway: WalletProvisioningGateway,
  ) {}

  private get db() {
    return this.handle.db;
  }

  private async owned(cardId: string, userId: string) {
    const [card] = await this.db
      .select()
      .from(cards)
      .where(and(eq(cards.id, cardId), eq(cards.userId, userId)))
      .limit(1);
    if (!card) throw new NotFoundException('Card not found');
    return card;
  }

  /** Every token on a card, newest first — removed ones too, so the history reads. */
  async listFor(cardId: string): Promise<WalletTokenView[]> {
    const rows = await this.db
      .select()
      .from(cardTokens)
      .where(eq(cardTokens.cardId, cardId))
      .orderBy(desc(cardTokens.createdAt));
    return rows.map((r) => this.view(r));
  }

  async list(cardId: string, userId: string): Promise<WalletTokenView[]> {
    await this.owned(cardId, userId);
    return this.listFor(cardId);
  }

  async provision(
    cardId: string,
    userId: string,
    input: { wallet: Wallet; deviceName: string },
  ): Promise<WalletTokenView> {
    const card = await this.owned(cardId, userId);
    const deviceName = input.deviceName.trim();

    if (card.status !== 'active') {
      throw new DomainError(
        ErrorCode.CONFLICT,
        card.status === 'frozen'
          ? 'Unfreeze the card before adding it to a wallet.'
          : 'This card can no longer be added to a wallet.',
        [{ issue: 'card_not_active' }],
      );
    }
    if (card.type === 'disposable') {
      throw new DomainError(
        ErrorCode.VALIDATION_ERROR,
        'A single-use card cannot be added to a wallet — it would outlive its one purchase.',
        [{ issue: 'disposable_not_walletable' }],
      );
    }

    // Adding the same card to the same phone again is a retry, not a second
    // credential: return what is already there.
    const existing = await this.activeOnDevice(cardId, input.wallet, deviceName);
    if (existing) return this.view(existing);

    const [{ n }] = (await this.db.execute(sql`
      SELECT count(*)::int AS n FROM cards.card_tokens
       WHERE card_id = ${cardId} AND status = 'active'
    `)) as unknown as Array<{ n: number }>;
    if (n >= MAX_ACTIVE_TOKENS) {
      throw new DomainError(
        ErrorCode.CONFLICT,
        `This card is already in ${MAX_ACTIVE_TOKENS} wallets. Remove one before adding another.`,
        [{ issue: 'wallet_token_limit' }],
      );
    }

    const provisioned = await this.gateway.provision({
      wallet: input.wallet,
      scheme: card.scheme,
      cardLast4: card.last4,
      deviceName,
    });

    try {
      const row = await this.db.transaction(async (tx) => {
        const [created] = await tx
          .insert(cardTokens)
          .values({
            cardId,
            userId,
            wallet: input.wallet,
            deviceName,
            tokenRef: provisioned.tokenRef,
            dpanLast4: provisioned.dpanLast4,
          })
          .returning();

        await tx.insert(cardEvents).values({
          cardId,
          userId,
          kind: 'card.wallet_provisioned',
          // The device's last four and name, never the token reference: the
          // audit trail records that a credential was created, not the
          // credential.
          detail: { tokenId: created.id, wallet: input.wallet, deviceName, dpanLast4: provisioned.dpanLast4 },
          actor: userId,
          traceId: TraceContext.get()?.traceId ?? null,
        });

        await tx.insert(outbox).values({
          topic: Topics.card.walletProvisioned,
          payload: buildEvent({
            type: Topics.card.walletProvisioned,
            aggregateId: cardId,
            traceId: TraceContext.get()?.traceId ?? cardId,
            actor: userId,
            payload: {
              tokenId: created.id,
              cardId,
              userId,
              wallet: input.wallet,
              walletName: WALLET_NAMES[input.wallet],
              deviceName,
              dpanLast4: provisioned.dpanLast4,
              cardLast4: card.last4,
            },
          }),
        });

        return created;
      });
      return this.view(row);
    } catch (e) {
      // Two taps racing past the retry check above: the partial unique index
      // decides, and the loser returns the winner's token.
      if ((e as { code?: string }).code === '23505') {
        await this.gateway.remove(provisioned.tokenRef);
        const winner = await this.activeOnDevice(cardId, input.wallet, deviceName);
        if (winner) return this.view(winner);
      }
      throw e;
    }
  }

  async remove(cardId: string, userId: string, tokenId: string): Promise<WalletTokenView> {
    await this.owned(cardId, userId);
    const [token] = await this.db
      .select()
      .from(cardTokens)
      .where(and(eq(cardTokens.id, tokenId), eq(cardTokens.cardId, cardId)))
      .limit(1);
    if (!token) throw new NotFoundException('Wallet token not found');
    if (token.status === 'removed') return this.view(token);

    const [removed] = await this.db.transaction(async (tx) => {
      const rows = await tx
        .update(cardTokens)
        .set({ status: 'removed', removedAt: new Date() })
        .where(and(eq(cardTokens.id, tokenId), eq(cardTokens.status, 'active')))
        .returning();
      await tx.insert(cardEvents).values({
        cardId,
        userId,
        kind: 'card.wallet_removed',
        detail: { tokenId, wallet: token.wallet, deviceName: token.deviceName },
        actor: userId,
        traceId: TraceContext.get()?.traceId ?? null,
      });
      return rows;
    });

    await this.gateway.remove(token.tokenRef);
    return this.view(removed ?? token);
  }

  /**
   * The card a wallet token stands for, if the token is live.
   *
   * Used by the authorization path. A removed token resolves to nothing, which
   * the network answers exactly as it answers an unknown token.
   */
  async resolve(tokenRef: string): Promise<{ cardId: string; wallet: Wallet } | null> {
    const [token] = await this.db
      .select({ cardId: cardTokens.cardId, wallet: cardTokens.wallet })
      .from(cardTokens)
      .where(and(eq(cardTokens.tokenRef, tokenRef), eq(cardTokens.status, 'active')))
      .limit(1);
    return token ?? null;
  }

  /**
   * The token reference for one of the caller's tokens — sandbox tap only.
   *
   * On a real phone the wallet holds this and presents it at the terminal;
   * the issuer never hands it back. The sandbox has no phone, so the simulated
   * tap route resolves it here and authorizes with it server-side — the
   * reference itself is never put on a response. Ownership-checked, and
   * nothing for a removed token.
   */
  async refFor(
    cardId: string,
    userId: string,
    tokenId: string,
  ): Promise<{ tokenRef: string; asset: string }> {
    const card = await this.owned(cardId, userId);
    const [token] = await this.db
      .select({ tokenRef: cardTokens.tokenRef })
      .from(cardTokens)
      .where(
        and(eq(cardTokens.id, tokenId), eq(cardTokens.cardId, cardId), eq(cardTokens.status, 'active')),
      )
      .limit(1);
    if (!token) throw new NotFoundException('Wallet token not found');
    return { tokenRef: token.tokenRef, asset: card.asset };
  }

  private async activeOnDevice(cardId: string, wallet: Wallet, deviceName: string) {
    const [row] = await this.db
      .select()
      .from(cardTokens)
      .where(
        and(
          eq(cardTokens.cardId, cardId),
          eq(cardTokens.wallet, wallet),
          eq(cardTokens.status, 'active'),
          sql`lower(${cardTokens.deviceName}) = lower(${deviceName})`,
        ),
      )
      .limit(1);
    return row ?? null;
  }

  private view(row: typeof cardTokens.$inferSelect): WalletTokenView {
    return {
      id: row.id,
      wallet: row.wallet,
      walletName: WALLET_NAMES[row.wallet],
      deviceName: row.deviceName,
      dpanLast4: row.dpanLast4,
      status: row.status,
      createdAt: row.createdAt.toISOString(),
    };
  }
}
