import { Inject, Injectable, Logger } from '@nestjs/common';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { and, desc, eq, or, sql } from 'drizzle-orm';
import { DomainError, ErrorCode } from '@finfusion/dto';
import { buildEvent, Topics } from '@finfusion/events';
import { paymentsIiTemplates, toMajor, toMinor } from '@finfusion/ledger-kit';
import { TraceContext } from '@finfusion/platform';
import { DB, type PaymentsDb } from '../db/db.module.js';
import { outbox, vouchers } from '../db/schema.js';
import { MoneyClient } from '../clients/money.client.js';
import { RiskService } from '../policy/risk.service.js';
import { PaymentsMetrics } from '../metrics/payments.metrics.js';
import { loadPaymentsEnv } from '../config/env.js';
import { OperatorGateway } from '../topups/operator.gateway.js';
import type { BuyVoucherDto, RedeemVoucherDto } from '../topups/topups.dto.js';

const SCALE = 2;

/** Unambiguous alphabet: no O/0, I/1, S/5 — codes get read aloud and copied. */
const ALPHABET = 'ACDEFGHJKLMNPQRTUVWXY2346789';

export interface VoucherView {
  id: string;
  /** `FIN-4K2P-••••-••••`. The full code is returned once, at purchase. */
  maskedCode: string;
  asset: string;
  amount: string;
  status: string;
  note: string | null;
  mine: 'bought' | 'redeemed';
  expiresAt: string | null;
  redeemedAt: string | null;
  createdAt: string;
}

/**
 * Gift vouchers (M04 §4 "donations & vouchers", screen 42).
 *
 * ## A voucher is a bearer instrument, so the code is not stored
 *
 * Whoever holds the code holds the money — that is the whole product, and it
 * is also the whole risk. Only a SHA-256 of the code is persisted, plus the
 * first group so a list can render `FIN-4K2P-••••-••••`. The full code is
 * returned exactly once, at purchase, and cannot be recovered afterwards.
 *
 * That is the same promise a scratch card makes, and it means a dump of this
 * table is not a payout. It also means "resend me my code" is a request the
 * system genuinely cannot satisfy, which is a cost worth paying and worth
 * saying out loud in the UI.
 *
 * ## It is S11, and S11 is not S10
 *
 * Buying a voucher moves no money out of the platform, so routing it through a
 * settlement account as a bill or top-up does would claim an outside party is
 * owed when none is. What actually happens is that the platform stops owing the
 * buyer and starts owing whoever ends up holding the code, so the counterpart
 * is `LIABILITY:SYSTEM:VOUCHERS_OUTSTANDING` — a real number the business cares
 * about (posting-schemes §3c).
 *
 * ## Redeeming twice is impossible, not merely checked for
 *
 * The claim is a conditional `UPDATE … WHERE status = 'issued'` that returns
 * the row. Two people racing on the same code both run it; exactly one gets a
 * row back and only that one posts. A read-then-write would have a window
 * between the read and the write, and for a bearer instrument that window is
 * the attack.
 */
@Injectable()
export class VouchersService {
  private readonly logger = new Logger(VouchersService.name);
  private readonly env = loadPaymentsEnv();

  constructor(
    @Inject(DB) private readonly handle: PaymentsDb,
    private readonly money: MoneyClient,
    private readonly risk: RiskService,
    private readonly metrics: PaymentsMetrics,
  ) {}

  private get db() {
    return this.handle.db;
  }

  /** The face values a voucher may be bought at, as major-unit strings. */
  denominations(): string[] {
    return OperatorGateway.VOUCHER_DENOMINATIONS.map((d) => toMajor(d, SCALE));
  }

  /**
   * Buys a voucher.
   *
   * Returns the code in this response and nowhere else, ever again.
   */
  async buy(
    ctx: { userId: string; tier: string | undefined; hasStepUp: boolean; idempotencyKey: string },
    dto: BuyVoucherDto,
  ): Promise<VoucherView & { code?: string }> {
    const asset = (dto.asset ?? 'USD').toUpperCase();
    const scale = await this.money.assetScale(asset);
    if (scale !== SCALE) {
      throw new DomainError(
        ErrorCode.VALIDATION_ERROR,
        `Vouchers are issued in two-decimal currencies; ${asset} has ${scale}.`,
        [{ field: 'asset', issue: 'unsupported_scale' }],
      );
    }

    const amountMinor = toMinor(dto.amount, scale);
    if (!OperatorGateway.VOUCHER_DENOMINATIONS.includes(amountMinor)) {
      throw new DomainError(
        ErrorCode.VALIDATION_ERROR,
        `Vouchers come in fixed values: ${this.denominations().join(', ')}.`,
        [{ field: 'amount', issue: 'not_a_denomination' }],
      );
    }

    const existing = await this.findByKey(ctx.userId, ctx.idempotencyKey);
    // A replay cannot return the code — it was shown once and never stored.
    // Saying so is better than returning a voucher that looks incomplete.
    if (existing) return this.view(existing, ctx.userId);

    await this.risk.assess({
      senderId: ctx.userId,
      tier: ctx.tier,
      // A voucher has no counterparty until somebody redeems it, so the buyer
      // stands in — and the consequence is that **every voucher purchase
      // demands step-up**, because a user never appears as their own
      // counterparty in `outbound_usd` and so is always "first time".
      //
      // This comment previously claimed the opposite ("never a first-time
      // recipient"), which the live walk disproved in one call. Keeping the
      // behaviour and correcting the words rather than the other way round,
      // because on reflection it is the right behaviour: a voucher is a bearer
      // instrument, and minting one is precisely the moment to ask whether the
      // person at the keyboard is the account holder. Elsewhere — auto-pay, a
      // bill paid monthly — reflexive step-up is the habit phishing exploits;
      // here the thing being created can be spent by anyone who sees it.
      recipientId: ctx.userId,
      asset,
      amountMinor,
      hasStepUp: ctx.hasStepUp,
      channel: 'link',
      kind: 'voucher',
    });

    const code = this.generateCode();
    const expiresAt = new Date(Date.now() + this.env.VOUCHER_EXPIRY_DAYS * 86_400_000);

    let row: VoucherRow;
    try {
      const [created] = await this.db
        .insert(vouchers)
        .values({
          buyerUserId: ctx.userId,
          codeHash: hash(code),
          codePrefix: code.split('-')[1],
          asset,
          amountMinor: amountMinor.toString(),
          usdMinor: amountMinor.toString(),
          status: 'issued',
          note: dto.note ?? null,
          expiresAt,
          idempotencyKey: ctx.idempotencyKey,
          traceId: TraceContext.get()?.traceId ?? null,
        })
        .returning();
      row = created;
    } catch (e) {
      const msg = (e as Error).message;
      if (/vouchers_idem_uq/.test(msg)) {
        const winner = await this.findByKey(ctx.userId, ctx.idempotencyKey);
        if (winner) return this.view(winner, ctx.userId);
      }
      // A code collision is astronomically unlikely and the unique index is
      // still what proves it: retrying once is cheaper than reasoning about
      // entropy, and if it happens twice something is badly wrong.
      if (/vouchers_code_uq/.test(msg)) {
        this.logger.error('voucher code collision — regenerating');
        return this.buy(ctx, dto);
      }
      throw e;
    }

    const settled = await this.metrics.timeSend('voucher', asset, () => this.postPurchase(row));
    return { ...this.view(settled, ctx.userId), code };
  }

  private async postPurchase(row: VoucherRow): Promise<VoucherRow> {
    const amountMinor = BigInt(row.amountMinor);
    let entryId: string;
    try {
      const posted = await this.money.postEntry(
        paymentsIiTemplates.voucherPurchase(row.buyerUserId, row.asset, amountMinor, row.id),
      );
      entryId = posted.entryId;
    } catch (e) {
      // The voucher exists but is unfunded, so it must not be redeemable. Void
      // is terminal and distinct from `expired`: one is a thing that never
      // worked, the other is a thing that stopped working.
      await this.db
        .update(vouchers)
        .set({ status: 'void', updatedAt: new Date() })
        .where(and(eq(vouchers.id, row.id), eq(vouchers.status, 'issued')));
      throw e;
    }

    return this.db.transaction(async (tx) => {
      const [updated] = await tx
        .update(vouchers)
        .set({ purchaseEntryId: entryId, updatedAt: new Date() })
        .where(eq(vouchers.id, row.id))
        .returning();

      await tx.insert(outbox).values({
        topic: Topics.topup.voucherIssued,
        payload: buildEvent({
          type: Topics.topup.voucherIssued,
          aggregateId: row.id,
          traceId: row.traceId ?? TraceContext.get()?.traceId ?? row.id,
          actor: row.buyerUserId,
          payload: {
            voucherId: row.id,
            userId: row.buyerUserId,
            action: 'purchase',
            asset: row.asset,
            amount: toMajor(amountMinor, SCALE),
            entryId,
          },
        }),
      });

      return updated;
    });
  }

  /**
   * Redeems a code into the caller's wallet.
   *
   * Every failure returns the same message. A redeem endpoint that
   * distinguishes "no such code" from "already redeemed" from "expired" is an
   * oracle: it tells somebody guessing codes which guesses were once real,
   * which is exactly the information needed to narrow a search.
   */
  async redeem(
    ctx: { userId: string; tier: string | undefined },
    dto: RedeemVoucherDto,
  ): Promise<VoucherView> {
    const code = normaliseCode(dto.code);
    const refuse = () =>
      new DomainError(
        ErrorCode.VALIDATION_ERROR,
        'That voucher code is not valid, or has already been used.',
        [{ field: 'code', issue: 'not_redeemable' }],
      );

    if (!/^FIN(-[A-Z0-9]{4}){3}$/.test(code)) throw refuse();

    // The conditional update *is* the claim. Whoever's UPDATE returns a row
    // owns the voucher; everybody else gets nothing back and stops here.
    const [claimed] = (await this.db
      .update(vouchers)
      .set({
        status: 'redeemed',
        redeemedByUserId: ctx.userId,
        redeemedAt: new Date(),
        updatedAt: new Date(),
        // The row-level CHECK requires a redeem entry on a redeemed voucher, so
        // a placeholder is written here and replaced with the real entry id
        // below. Using the voucher's own id keeps it obviously not-a-real-entry
        // if anything ever reads it in between.
        redeemEntryId: sql`${vouchers.id}`,
      })
      .where(
        and(
          eq(vouchers.codeHash, hash(code)),
          eq(vouchers.status, 'issued'),
          or(sql`${vouchers.expiresAt} IS NULL`, sql`${vouchers.expiresAt} > now()`),
        ),
      )
      .returning()) as VoucherRow[];

    if (!claimed) throw refuse();

    const amountMinor = BigInt(claimed.amountMinor);
    let entryId: string;
    try {
      const posted = await this.money.postEntry(
        paymentsIiTemplates.voucherRedeem(ctx.userId, claimed.asset, amountMinor, claimed.id),
      );
      entryId = posted.entryId;
    } catch (e) {
      // Hand it back. The claim was ours and the money did not move, so leaving
      // it `redeemed` would destroy a valid voucher — the one failure mode a
      // holder can neither detect nor appeal.
      await this.db
        .update(vouchers)
        .set({
          status: 'issued',
          redeemedByUserId: null,
          redeemedAt: null,
          redeemEntryId: null,
          updatedAt: new Date(),
        })
        .where(eq(vouchers.id, claimed.id));
      this.logger.error(`voucher ${claimed.id} redemption rolled back: ${(e as Error).message}`);
      throw e;
    }

    const done = await this.db.transaction(async (tx) => {
      const [updated] = await tx
        .update(vouchers)
        .set({ redeemEntryId: entryId, updatedAt: new Date() })
        .where(eq(vouchers.id, claimed.id))
        .returning();

      await tx.insert(outbox).values({
        topic: Topics.topup.voucherIssued,
        payload: buildEvent({
          type: Topics.topup.voucherIssued,
          aggregateId: claimed.id,
          traceId: TraceContext.get()?.traceId ?? claimed.id,
          actor: ctx.userId,
          payload: {
            voucherId: claimed.id,
            userId: ctx.userId,
            action: 'redeem',
            asset: claimed.asset,
            amount: toMajor(amountMinor, SCALE),
            entryId,
          },
        }),
      });

      return updated;
    });

    return this.view(done, ctx.userId);
  }

  /**
   * Expires vouchers past their date, returning the money to whoever bought
   * them.
   *
   * ## Why this has to exist at all
   *
   * `expired` was in the status enum from the first migration and nothing could
   * ever set it. `redeem` correctly refuses a voucher past `expires_at`, so the
   * money was already unreachable — but the row stayed `issued`, which meant
   * `LIABILITY:SYSTEM:VOUCHERS_OUTSTANDING` only ever grew. Posting-schemes §3c
   * calls that balance "a real number the business cares about — the total
   * value of vouchers sold and not yet redeemed", and a number that never comes
   * down is not that number. The UI also showed a dead voucher as live.
   *
   * ## The money goes back to the buyer, not to income
   *
   * The obvious alternative is breakage: recognise the unredeemed value as
   * revenue, which is what most gift-card issuers do and what a
   * `INCOME:SYSTEM:BREAKAGE` account would express.
   *
   * Refunding is chosen instead, for two reasons. It needs no new scheme — the
   * movement is exactly S11's redemption with the buyer as the redeemer, so it
   * reuses `voucherRedeem` rather than inventing a fourteenth posting scheme
   * for an edge case. And keeping money because somebody forgot is the kind of
   * decision that is defensible in a spreadsheet and indefensible to the person
   * it happened to — the same argument §3c makes about charging a fee on
   * donations.
   *
   * The ledger key is `voucher:<id>:redeem`, the same key a real redemption
   * would use. That is deliberate: a voucher has exactly one release, and the
   * key makes a second one impossible whether it arrives as a redemption or as
   * an expiry racing it.
   */
  async expireDue(now = new Date()): Promise<{ expired: number; refunded: string }> {
    const due = (await this.db
      .select()
      .from(vouchers)
      .where(
        and(
          eq(vouchers.status, 'issued'),
          sql`${vouchers.expiresAt} IS NOT NULL`,
          sql`${vouchers.expiresAt} <= ${now.toISOString()}::timestamptz`,
          // Never release a liability that was never taken on.
          //
          // `postPurchase` voids a voucher whose purchase entry fails, so in
          // principle every `issued` row is funded and this is redundant. It is
          // here because the live walk proved it is not: the integration suite
          // shares this database and posts to a *fake* ledger, so it leaves
          // `issued` rows whose purchase never credited
          // VOUCHERS_OUTSTANDING. The sweep expired one of those, debited 5.00
          // that belonged to a genuinely funded voucher, and the real one then
          // failed with "balance 0, needs 500".
          //
          // The rule is right on its own terms — refunding money the platform
          // never received is wrong however the row got there — and it is the
          // cheap half of the fix. The other half is that tests should not be
          // able to leave rows a live job will act on; that is recorded in
          // docs/known-gaps.md.
          sql`${vouchers.purchaseEntryId} IS NOT NULL`,
        ),
      )
      .orderBy(vouchers.expiresAt)
      .limit(200)) as VoucherRow[];

    let expired = 0;
    let refundedMinor = 0n;

    for (const v of due) {
      try {
        // Claim it the same way a redemption does, so an expiry sweep and a
        // last-second redemption cannot both succeed.
        const [claimed] = (await this.db
          .update(vouchers)
          .set({
            status: 'expired',
            redeemedByUserId: v.buyerUserId,
            redeemedAt: now,
            redeemEntryId: sql`${vouchers.id}`,
            updatedAt: now,
          })
          .where(and(eq(vouchers.id, v.id), eq(vouchers.status, 'issued')))
          .returning()) as VoucherRow[];
        if (!claimed) continue;

        const posted = await this.money.postEntry(
          paymentsIiTemplates.voucherRedeem(
            v.buyerUserId,
            v.asset,
            BigInt(v.amountMinor),
            v.id,
          ),
        );

        await this.db.transaction(async (tx) => {
          await tx
            .update(vouchers)
            .set({ redeemEntryId: posted.entryId, updatedAt: now })
            .where(eq(vouchers.id, v.id));

          await tx.insert(outbox).values({
            topic: Topics.topup.voucherIssued,
            payload: buildEvent({
              type: Topics.topup.voucherIssued,
              aggregateId: v.id,
              traceId: v.traceId ?? v.id,
              actor: v.buyerUserId,
              payload: {
                voucherId: v.id,
                userId: v.buyerUserId,
                // A refund *is* a redemption, by the buyer. Inventing a third
                // action would make every consumer handle a case that posts
                // the identical entry.
                action: 'redeem',
                asset: v.asset,
                amount: toMajor(BigInt(v.amountMinor), SCALE),
                entryId: posted.entryId,
              },
            }),
          });
        });

        expired++;
        refundedMinor += BigInt(v.amountMinor);
      } catch (e) {
        // Hand it back and move on. One voucher whose refund could not post
        // must not stop the rest expiring, and leaving it `expired` with no
        // entry would strand the money in a liability nobody can claim.
        await this.db
          .update(vouchers)
          .set({
            status: 'issued',
            redeemedByUserId: null,
            redeemedAt: null,
            redeemEntryId: null,
            updatedAt: now,
          })
          .where(and(eq(vouchers.id, v.id), eq(vouchers.status, 'expired')));
        this.logger.error(`voucher ${v.id} expiry rolled back: ${(e as Error).message}`);
      }
    }

    return { expired, refunded: toMajor(refundedMinor, SCALE) };
  }

  /** Vouchers this user bought, and ones they redeemed. */
  async mine(userId: string): Promise<VoucherView[]> {
    const rows = (await this.db
      .select()
      .from(vouchers)
      .where(or(eq(vouchers.buyerUserId, userId), eq(vouchers.redeemedByUserId, userId)))
      .orderBy(desc(vouchers.createdAt))
      .limit(100)) as VoucherRow[];
    return rows.map((r) => this.view(r, userId));
  }

  // --- Internals -------------------------------------------------------------

  /**
   * `FIN-XXXX-XXXX-XXXX` from a cryptographic source.
   *
   * Twelve characters of a 28-symbol alphabet is about 57 bits — far beyond
   * guessing, and the unique index catches a collision regardless. `randomBytes`
   * rather than `Math.random` because this is a bearer token and the difference
   * between the two is the difference between a voucher and a lottery.
   */
  private generateCode(): string {
    const bytes = randomBytes(12);
    let out = '';
    for (let i = 0; i < 12; i++) out += ALPHABET[bytes[i] % ALPHABET.length];
    return `FIN-${out.slice(0, 4)}-${out.slice(4, 8)}-${out.slice(8, 12)}`;
  }

  private async findByKey(userId: string, key: string): Promise<VoucherRow | undefined> {
    const [row] = await this.db
      .select()
      .from(vouchers)
      .where(and(eq(vouchers.buyerUserId, userId), eq(vouchers.idempotencyKey, key)))
      .limit(1);
    return row;
  }

  private view(row: VoucherRow, viewerId: string): VoucherView {
    return {
      id: row.id,
      maskedCode: `FIN-${row.codePrefix}-••••-••••`,
      asset: row.asset,
      amount: toMajor(BigInt(row.amountMinor), SCALE),
      status: row.status,
      note: row.note,
      mine: row.buyerUserId === viewerId ? 'bought' : 'redeemed',
      expiresAt: row.expiresAt ? row.expiresAt.toISOString() : null,
      redeemedAt: row.redeemedAt ? row.redeemedAt.toISOString() : null,
      createdAt: row.createdAt.toISOString(),
    };
  }
}

function hash(code: string): string {
  return createHash('sha256').update(`finfusion:voucher:${code}`).digest('hex');
}

/** Accepts what people type: lower case, missing dashes, stray spaces. */
function normaliseCode(raw: string): string {
  const s = (raw ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!s.startsWith('FIN') || s.length !== 15) return s;
  const b = s.slice(3);
  return `FIN-${b.slice(0, 4)}-${b.slice(4, 8)}-${b.slice(8, 12)}`;
}

void timingSafeEqual;

interface VoucherRow {
  id: string;
  buyerUserId: string;
  codeHash: string;
  codePrefix: string;
  asset: string;
  amountMinor: string;
  usdMinor: string;
  status: 'issued' | 'redeemed' | 'expired' | 'void';
  note: string | null;
  redeemedByUserId: string | null;
  redeemedAt: Date | null;
  expiresAt: Date | null;
  purchaseEntryId: string | null;
  redeemEntryId: string | null;
  idempotencyKey: string;
  traceId: string | null;
  createdAt: Date;
  updatedAt: Date;
}
