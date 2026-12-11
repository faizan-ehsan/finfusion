import { ForbiddenException, Inject, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { and, desc, eq, gte, sql } from 'drizzle-orm';
import { DomainError, ErrorCode } from '@finfusion/dto';
import { buildEvent, Topics } from '@finfusion/events';
import { paymentTemplates, toMajor, toMinor } from '@finfusion/ledger-kit';
import { TraceContext } from '@finfusion/platform';
import { DB, type PaymentsDb } from '../db/db.module.js';
import { linkPayments, outbox, paymentLinks } from '../db/schema.js';
import { MoneyClient } from '../clients/money.client.js';
import { ProfileClient } from '../clients/profile.client.js';
import { P2pService, type SendContext } from '../p2p/p2p.service.js';
import { PaymentsMetrics } from '../metrics/payments.metrics.js';
import { loadPaymentsEnv } from '../config/env.js';
import { decodeCursor, toPage, type Page } from '../common/pagination.js';
import { mintLinkToken, newGuestPaymentId, verifyLinkToken } from './token.js';
import type { CreateLinkDto, PayLinkDto } from './links.dto.js';

export type LinkStatus = 'active' | 'paid' | 'cancelled' | 'expired';

/** What an unauthenticated visitor is allowed to see about a link. */
export interface PublicLinkView {
  linkId: string;
  payeeName: string;
  asset: string;
  /** Null when the payer chooses the amount. */
  amount: string | null;
  title: string | null;
  note: string | null;
  reusable: boolean;
  status: LinkStatus;
  expiresAt: string;
  /** Ceiling a guest may pay, so the page can validate before submitting. */
  guestMaxAmount: string;
}

/** Everything the owner sees, including who has paid. */
export interface OwnerLinkView extends PublicLinkView {
  url: string;
  token: string;
  paidCount: number;
  paidTotal: string;
  createdAt: string;
}

@Injectable()
export class LinksService {
  private readonly logger = new Logger(LinksService.name);
  private readonly env = loadPaymentsEnv();

  constructor(
    @Inject(DB) private readonly handle: PaymentsDb,
    private readonly money: MoneyClient,
    private readonly profiles: ProfileClient,
    private readonly p2p: P2pService,
    private readonly metrics: PaymentsMetrics,
  ) {}

  private get db() {
    return this.handle.db;
  }

  // --- Creation -------------------------------------------------------------

  async create(userId: string, idempotencyKey: string, dto: CreateLinkDto): Promise<OwnerLinkView> {
    const asset = dto.asset.toUpperCase();
    const scale = await this.money.assetScale(asset);

    const amountMinor = dto.amount === undefined ? null : toMinor(dto.amount, scale);
    if (amountMinor !== null && amountMinor <= 0n) {
      throw new DomainError(ErrorCode.VALIDATION_ERROR, 'Amount must be greater than zero', [
        { field: 'amount', issue: 'must_be_positive' },
      ]);
    }

    const existing = await this.findByKey(userId, idempotencyKey);
    if (existing) return this.ownerView(existing.id, userId);

    const expiresAt = new Date(
      Date.now() + (dto.expiresInDays ?? this.env.LINK_DEFAULT_EXPIRY_DAYS) * 86_400_000,
    );

    const [created] = await this.db
      .insert(paymentLinks)
      .values({
        payeeUserId: userId,
        asset,
        amountMinor: amountMinor === null ? null : amountMinor.toString(),
        reusable: dto.reusable ?? false,
        title: dto.title ?? null,
        note: dto.note ?? null,
        expiresAt,
        idempotencyKey,
        traceId: TraceContext.get()?.traceId ?? null,
      })
      .returning();

    return this.ownerView(created.id, userId);
  }

  async cancel(userId: string, linkId: string): Promise<OwnerLinkView> {
    const link = await this.load(linkId);
    if (link.payeeUserId !== userId) throw new NotFoundException('Link not found');
    if (link.status === 'cancelled') return this.ownerView(linkId, userId);

    await this.db
      .update(paymentLinks)
      .set({ status: 'cancelled', cancelledAt: new Date(), updatedAt: new Date() })
      .where(and(eq(paymentLinks.id, linkId), eq(paymentLinks.payeeUserId, userId)));
    return this.ownerView(linkId, userId);
  }

  // --- Public view ----------------------------------------------------------

  /**
   * What a visitor holding the token sees.
   *
   * The signature is checked before any query, so a forged or expired token
   * costs a few microseconds rather than a database round-trip — this endpoint
   * is unauthenticated and therefore the one a stranger can hammer.
   *
   * Every failure — bad signature, unknown link, cancelled, expired, one-time
   * link already paid — is the same 404. A visitor holding a link either can
   * pay it or cannot; which of five reasons applies is information they have no
   * business being able to enumerate.
   */
  async publicView(token: string): Promise<PublicLinkView> {
    const link = await this.resolvePayable(token);
    const names = await this.profiles
      .displayNames([link.payeeUserId])
      .catch((): Record<string, string> => ({}));
    const scale = await this.money.assetScale(link.asset);

    return {
      linkId: link.id,
      payeeName: names[link.payeeUserId] ?? 'a FinFusion user',
      asset: link.asset,
      amount: link.amountMinor === null ? null : toMajor(BigInt(link.amountMinor), scale),
      title: link.title,
      note: link.note,
      reusable: link.reusable,
      status: link.status as LinkStatus,
      expiresAt: link.expiresAt.toISOString(),
      guestMaxAmount: toMajor(this.guestCapMinor(scale), scale),
    };
  }

  // --- Payment --------------------------------------------------------------

  /**
   * Pays a link, as a guest or as a signed-in user.
   *
   * The two paths post different schemes on purpose:
   *
   * - a **registered** payer is an ordinary transfer between two accounts, so it
   *   runs S2 through the normal send path and inherits its risk checks,
   *   idempotency and crash recovery;
   * - a **guest** has no account to debit, so funds enter through the GUEST
   *   clearing account (S9).
   *
   * `docs/posting-schemes.md` §3b settled this before either path existed.
   */
  async pay(
    token: string,
    dto: PayLinkDto,
    payer: { ctx: SendContext } | { guest: true },
  ): Promise<{ paymentId: string; amount: string; asset: string; guest: boolean }> {
    const link = await this.resolveLink(token);
    const scale = await this.money.assetScale(link.asset);

    /**
     * Replay **before** the payability check.
     *
     * A one-time link closes the moment it is paid, so if the status check came
     * first, a retry of the payment that closed it would get a 404 — the
     * idempotency guarantee would be unreachable in exactly the case where a
     * double charge is most confusing. Retrying an already-made payment must
     * succeed regardless of what that payment did to the link.
     *
     * This leaks nothing: replaying requires the key, which for a guest is 128
     * bits minted server-side, and for a signed-in user is scoped to a payment
     * they made.
     */
    const key = 'guest' in payer ? dto.paymentId : payer.ctx.idempotencyKey;
    if (key) {
      const already = await this.findPaymentByKey(link.id, key);
      if (already) {
        return {
          paymentId: key,
          amount: toMajor(BigInt(already.amountMinor), scale),
          asset: link.asset,
          guest: already.guest,
        };
      }
    }

    this.assertPayable(link);

    // A fixed-amount link is not negotiable; an open one requires a figure.
    let amountMinor: bigint;
    if (link.amountMinor !== null) {
      amountMinor = BigInt(link.amountMinor);
      if (dto.amount !== undefined && toMinor(dto.amount, scale) !== amountMinor) {
        throw new DomainError(
          ErrorCode.VALIDATION_ERROR,
          'This link is for a fixed amount and cannot be changed.',
          [{ field: 'amount', issue: 'amount_is_fixed' }],
        );
      }
    } else {
      if (dto.amount === undefined) {
        throw new DomainError(ErrorCode.VALIDATION_ERROR, 'Enter an amount to pay', [
          { field: 'amount', issue: 'required_for_open_link' },
        ]);
      }
      amountMinor = toMinor(dto.amount, scale);
      if (amountMinor <= 0n) {
        throw new DomainError(ErrorCode.VALIDATION_ERROR, 'Amount must be greater than zero', [
          { field: 'amount', issue: 'must_be_positive' },
        ]);
      }
    }

    return 'guest' in payer
      ? this.payAsGuest(link, amountMinor, scale, dto)
      : this.payAsUser(link, amountMinor, scale, payer.ctx);
  }

  /**
   * A signed-in payer. Runs the ordinary send path, so this inherits tier
   * limits, velocity, step-up and the retry-safe settlement machinery rather
   * than reimplementing any of it.
   */
  private async payAsUser(link: LinkRow, amountMinor: bigint, scale: number, ctx: SendContext) {
    if (link.payeeUserId === ctx.userId) {
      throw new DomainError(ErrorCode.VALIDATION_ERROR, 'You cannot pay your own link', [
        { field: 'link', issue: 'self_payment' },
      ]);
    }

    const names = await this.profiles
      .displayNames([link.payeeUserId])
      .catch((): Record<string, string> => ({}));

    const payment = await this.p2p.sendResolved(
      ctx,
      {
        userId: link.payeeUserId,
        displayName: names[link.payeeUserId] ?? 'a FinFusion user',
        tag: null,
        avatarKey: null,
        matchedOn: 'direct',
      },
      {
        asset: link.asset,
        amountMinor,
        note: link.title ?? undefined,
        channel: 'link',
        kind: 'link',
      },
    );

    if (payment.status === 'settled') {
      await this.recordPayment(link, {
        payerUserId: ctx.userId,
        guest: false,
        amountMinor,
        feeMinor: 0n,
        entryId: payment.entryId,
        paymentId: payment.id,
        idempotencyKey: ctx.idempotencyKey,
        scale,
      });
    }

    return {
      paymentId: payment.id,
      amount: toMajor(amountMinor, scale),
      asset: link.asset,
      guest: false,
    };
  }

  /**
   * An unauthenticated guest.
   *
   * **This is the only path in the system where value enters without a
   * corresponding debit from an existing account.** S9 sources it from
   * `ASSET:SYSTEM:CLEARING:GUEST:<asset>`, which stands for "received from
   * outside" and in production would be settled against real card or bank
   * receipts. In the sandbox nothing settles it, so the clearing account grows
   * without bound — which is exactly why the guest path is capped per payment
   * and per link per hour. A sandbox that lets a stranger mint unlimited
   * balance is not a sandbox, it is a bug with a URL.
   */
  private async payAsGuest(link: LinkRow, amountMinor: bigint, scale: number, dto: PayLinkDto) {
    const cap = this.guestCapMinor(scale);
    if (amountMinor > cap) {
      throw new DomainError(
        ErrorCode.LIMIT_EXCEEDED,
        `Guest payments are capped at ${toMajor(cap, scale)} ${link.asset}. Sign in to send more.`,
        [{ field: 'amount', issue: 'guest_cap_exceeded' }],
      );
    }

    const sinceHour = new Date(Date.now() - 3_600_000);
    const [{ count } = { count: '0' }] = await this.db
      .select({ count: sql<string>`COUNT(*)::text` })
      .from(linkPayments)
      .where(and(eq(linkPayments.linkId, link.id), gte(linkPayments.createdAt, sinceHour)));
    if (Number(count) >= this.env.LINK_GUEST_MAX_PER_HOUR) {
      throw new DomainError(
        ErrorCode.RATE_LIMITED,
        'This link has taken too many payments in the last hour. Please try again later.',
        [{ issue: 'guest_velocity' }],
      );
    }

    // Minted server-side: a guest cannot be relied on to send a key, and two
    // strangers paying the same reusable link must not collide.
    const paymentId = dto.paymentId ?? newGuestPaymentId();

    const already = await this.findPaymentByKey(link.id, paymentId);
    if (already) {
      return {
        paymentId,
        amount: toMajor(BigInt(already.amountMinor), scale),
        asset: link.asset,
        guest: true,
      };
    }

    const posted = await this.money.postEntry(
      paymentTemplates.linkPaidByGuest(link.payeeUserId, link.asset, amountMinor, 0n, link.id, paymentId),
    );

    await this.recordPayment(link, {
      payerUserId: null,
      guest: true,
      amountMinor,
      feeMinor: 0n,
      entryId: posted.entryId,
      paymentId: null,
      idempotencyKey: paymentId,
      guestName: dto.guestName,
      guestEmail: dto.guestEmail,
      scale,
    });

    return { paymentId, amount: toMajor(amountMinor, scale), asset: link.asset, guest: true };
  }

  /**
   * Writes the payment row, advances the link, and emits the event — all in one
   * transaction, so a link can never show as paid without the payment that paid
   * it, and no event escapes without both.
   */
  private async recordPayment(
    link: LinkRow,
    input: {
      payerUserId: string | null;
      guest: boolean;
      amountMinor: bigint;
      feeMinor: bigint;
      entryId: string | null;
      paymentId: string | null;
      idempotencyKey: string;
      guestName?: string | undefined;
      guestEmail?: string | undefined;
      scale: number;
    },
  ): Promise<void> {
    await this.db.transaction(async (tx) => {
      let linkPaymentId: string;
      try {
        const [inserted] = await tx.insert(linkPayments).values({
          linkId: link.id,
          payerUserId: input.payerUserId,
          guest: input.guest,
          guestName: input.guestName ?? null,
          guestEmail: input.guestEmail ?? null,
          asset: link.asset,
          amountMinor: input.amountMinor.toString(),
          feeMinor: input.feeMinor.toString(),
          entryId: input.entryId,
          paymentId: input.paymentId,
          idempotencyKey: input.idempotencyKey,
          traceId: TraceContext.get()?.traceId ?? null,
        }).returning({ id: linkPayments.id });
        linkPaymentId = inserted.id;
      } catch (e) {
        // A concurrent retry with the same key already recorded it.
        if (/link_payments_idem_uq|duplicate key/i.test((e as Error).message)) return;
        throw e;
      }

      this.metrics.linkPayments.inc({ guest: String(input.guest) });

      await tx
        .update(paymentLinks)
        .set({
          paidCount: sql`${paymentLinks.paidCount} + 1`,
          paidTotalMinor: sql`${paymentLinks.paidTotalMinor} + ${input.amountMinor.toString()}`,
          // A one-time link closes on its first payment; a reusable one stays
          // open until it is cancelled or expires.
          ...(link.reusable ? {} : { status: 'paid' as const }),
          updatedAt: new Date(),
        })
        .where(eq(paymentLinks.id, link.id));

      await tx.insert(outbox).values({
        topic: Topics.pay.linkPaid,
        payload: buildEvent({
          type: Topics.pay.linkPaid,
          aggregateId: link.id,
          traceId: TraceContext.get()?.traceId ?? link.id,
          actor: input.payerUserId ?? 'guest',
          payload: {
            linkId: link.id,
            // The individual payment, as distinct from the link. A reusable
            // link is paid many times, so a consumer that needs to point at one
            // payment — the receipt worker, the activity feed — cannot do it
            // from `linkId` alone.
            linkPaymentId,
            payeeUserId: link.payeeUserId,
            // Explicitly null rather than absent — the contract distinguishes
            // "no payer" from "payer unknown", and a guest is the former.
            payerUserId: input.payerUserId,
            guest: input.guest,
            asset: link.asset,
            amount: toMajor(input.amountMinor - input.feeMinor, input.scale),
            entryId: input.entryId ?? undefined,
          },
        }),
      });
    });
  }

  // --- Reads ----------------------------------------------------------------

  async list(userId: string, limit: number, cursor?: string): Promise<Page<OwnerLinkView>> {
    const after = parseCursor(cursor);
    const rows = await this.db
      .select({ id: paymentLinks.id, createdAt: paymentLinks.createdAt })
      .from(paymentLinks)
      .where(
        after
          ? and(
              eq(paymentLinks.payeeUserId, userId),
              sql`(${paymentLinks.createdAt}, ${paymentLinks.id}) < (${after.createdAt}, ${after.id})`,
            )
          : eq(paymentLinks.payeeUserId, userId),
      )
      .orderBy(desc(paymentLinks.createdAt), desc(paymentLinks.id))
      .limit(limit + 1);

    const page = toPage(rows, limit, (r) => `${r.createdAt.toISOString()}|${r.id}`);
    const data = await Promise.all(page.data.map((r) => this.ownerView(r.id, userId)));
    return { data, meta: page.meta };
  }

  /** Who has paid a link. Owner only. */
  async payments(userId: string, linkId: string) {
    const link = await this.load(linkId);
    if (link.payeeUserId !== userId) throw new NotFoundException('Link not found');
    const scale = await this.money.assetScale(link.asset);

    const rows = await this.db
      .select()
      .from(linkPayments)
      .where(eq(linkPayments.linkId, linkId))
      .orderBy(desc(linkPayments.createdAt));

    return {
      data: rows.map((r) => ({
        id: r.id,
        guest: r.guest,
        payerUserId: r.payerUserId,
        // Self-declared and unverified, so it is labelled as such rather than
        // presented as a name we stand behind.
        declaredName: r.guestName,
        amount: toMajor(BigInt(r.amountMinor), scale),
        entryId: r.entryId,
        at: r.createdAt.toISOString(),
      })),
      meta: { nextCursor: null, hasMore: false },
    };
  }

  async ownerView(linkId: string, userId: string): Promise<OwnerLinkView> {
    const link = await this.load(linkId);
    if (link.payeeUserId !== userId) throw new NotFoundException('Link not found');

    const scale = await this.money.assetScale(link.asset);
    const names = await this.profiles
      .displayNames([link.payeeUserId])
      .catch((): Record<string, string> => ({}));
    const token = mintLinkToken(link.id, link.expiresAt);

    return {
      linkId: link.id,
      payeeName: names[link.payeeUserId] ?? 'a FinFusion user',
      asset: link.asset,
      amount: link.amountMinor === null ? null : toMajor(BigInt(link.amountMinor), scale),
      title: link.title,
      note: link.note,
      reusable: link.reusable,
      status: this.effectiveStatus(link),
      expiresAt: link.expiresAt.toISOString(),
      guestMaxAmount: toMajor(this.guestCapMinor(scale), scale),
      url: `${this.env.PUBLIC_WEB_URL}/pay/${token}`,
      token,
      paidCount: link.paidCount,
      paidTotal: toMajor(BigInt(link.paidTotalMinor), scale),
      createdAt: link.createdAt.toISOString(),
    };
  }

  // --- Internals ------------------------------------------------------------

  /**
   * Token → the link it names, whatever state that link is in.
   *
   * The signature is checked before any query, so a forged or expired token
   * costs microseconds rather than a database round-trip — these are the only
   * unauthenticated endpoints in the system, and therefore the ones a stranger
   * can hammer.
   */
  private async resolveLink(token: string): Promise<LinkRow> {
    const verified = verifyLinkToken(token);
    if (!verified.ok) {
      this.logger.debug(`link token rejected: ${verified.reason}`);
      throw new NotFoundException('This payment link is not available');
    }

    const [link] = (await this.db
      .select()
      .from(paymentLinks)
      .where(eq(paymentLinks.id, verified.linkId))
      .limit(1)) as unknown as LinkRow[];

    if (!link) throw new NotFoundException('This payment link is not available');
    return link;
  }

  /**
   * Collapses every reason a link cannot be paid into one 404 — cancelled,
   * expired, or a one-time link already settled. A visitor either can pay or
   * cannot; enumerating which of the reasons applies tells an attacker which
   * tokens correspond to real links, and in what state.
   */
  private assertPayable(link: LinkRow): void {
    if (this.effectiveStatus(link) !== 'active') {
      throw new NotFoundException('This payment link is not available');
    }
  }

  /** Token → a link that can be paid right now. Used by the public view. */
  private async resolvePayable(token: string): Promise<LinkRow> {
    const link = await this.resolveLink(token);
    this.assertPayable(link);
    return link;
  }

  /** Expiry is derived on read, so a stale row can never be paid. */
  private effectiveStatus(link: LinkRow): LinkStatus {
    if (link.status === 'cancelled' || link.status === 'paid') return link.status;
    return link.expiresAt.getTime() <= Date.now() ? 'expired' : (link.status as LinkStatus);
  }

  /** Guest ceiling, in the asset's minor units. */
  private guestCapMinor(scale: number): bigint {
    return BigInt(this.env.LINK_GUEST_MAX_AMOUNT) * 10n ** BigInt(scale);
  }

  private async load(linkId: string): Promise<LinkRow> {
    const [row] = (await this.db
      .select()
      .from(paymentLinks)
      .where(eq(paymentLinks.id, linkId))
      .limit(1)) as unknown as LinkRow[];
    if (!row) throw new NotFoundException('Link not found');
    return row;
  }

  private async findByKey(userId: string, key: string) {
    const [row] = await this.db
      .select()
      .from(paymentLinks)
      .where(and(eq(paymentLinks.payeeUserId, userId), eq(paymentLinks.idempotencyKey, key)))
      .limit(1);
    return row;
  }

  private async findPaymentByKey(linkId: string, key: string) {
    const [row] = await this.db
      .select()
      .from(linkPayments)
      .where(and(eq(linkPayments.linkId, linkId), eq(linkPayments.idempotencyKey, key)))
      .limit(1);
    return row;
  }
}

export interface LinkRow {
  id: string;
  payeeUserId: string;
  asset: string;
  amountMinor: string | null;
  reusable: boolean;
  status: string;
  title: string | null;
  note: string | null;
  expiresAt: Date;
  cancelledAt: Date | null;
  paidCount: number;
  paidTotalMinor: string;
  idempotencyKey: string;
  traceId: string | null;
  createdAt: Date;
  updatedAt: Date;
}

function parseCursor(raw?: string): { createdAt: string; id: string } | null {
  const decoded = decodeCursor(raw);
  if (!decoded) return null;
  const sep = decoded.lastIndexOf('|');
  const createdAt = sep === -1 ? '' : decoded.slice(0, sep);
  const id = sep === -1 ? '' : decoded.slice(sep + 1);
  if (!createdAt || !id || Number.isNaN(Date.parse(createdAt))) {
    throw new DomainError(ErrorCode.VALIDATION_ERROR, 'Invalid cursor', [
      { field: 'cursor', issue: 'malformed' },
    ]);
  }
  return { createdAt, id };
}

void ForbiddenException;
