import { Inject, Injectable } from '@nestjs/common';
import { eq, sql } from 'drizzle-orm';
import { DB, type CardDb } from '../db/db.module.js';
import { cardLimits } from '../db/schema.js';
import type { LimitFact } from './decision.js';

/**
 * Spend limits, and how much of each is used.
 *
 * ## Usage is derived, never stored
 *
 * `M05 §5` sketches `card_limits(window, amount, **used**)`. There is no `used`
 * column, and its absence is deliberate.
 *
 * A stored counter is an independent claim about the authorizations table, and
 * an independent claim can drift from it. M04 spent a day on exactly that:
 * `payout_batches.paid_count` reached 792 against 764 paid rows, a check
 * constraint stopped the batch, and the fix was to stop tallying and start
 * counting. A spend limit is the same shape of problem with a worse failure —
 * a drifted counter either blocks a card that should work or lets spending
 * through a limit the user set.
 *
 * Counting costs one indexed aggregate per limit
 * (`authorizations_window_idx` on `(card_id, created_at)`), which is well inside
 * the decision's latency budget and cannot be wrong.
 *
 * ## Rolling, not calendar
 *
 * M05 §4 says "limits (rolling windows)" and that is also the right behaviour:
 * a calendar-day limit resets at midnight, so a determined spender gets twice
 * the cap across a single evening. Daily means the last 24 hours and monthly the
 * last 30 days, from the moment of the request.
 */
@Injectable()
export class LimitsService {
  constructor(@Inject(DB) private readonly handle: CardDb) {}

  private get db() {
    return this.handle.db;
  }

  async factsFor(cardId: string, now: Date): Promise<LimitFact[]> {
    const rows = await this.db.select().from(cardLimits).where(eq(cardLimits.cardId, cardId));
    if (!rows.length) return [];

    // Both windows in one pass rather than a query per limit: a card with a
    // daily cap, a monthly cap and three MCC caps would otherwise be five round
    // trips inside a decision with a 50 ms budget.
    const [daily, monthly] = await Promise.all([
      this.usedByMcc(cardId, since(now, 1)),
      this.usedByMcc(cardId, since(now, 30)),
    ]);

    return rows.map((row) => {
      const used = row.window === 'daily' ? daily : monthly;
      const usedMinor = row.mcc === null ? total(used) : (used.get(row.mcc) ?? 0n);
      return {
        window: row.window,
        mcc: row.mcc,
        capMinor: BigInt(row.amountMinor),
        usedMinor,
      };
    });
  }

  /**
   * What each MCC has committed since `from`.
   *
   * ## Which authorizations count
   *
   * An authorization counts for whatever it has actually committed:
   *
   * - `approved` and `partially_captured` — the whole amount. Money is either
   *   held or spent; either way the user cannot spend it twice.
   * - `captured`, `voided`, `expired` — only what was captured. A void or an
   *   expiry hands the remainder back, so it stops counting.
   * - `pending_3ds`, `declined`, `reversed` — nothing. No hold exists, so
   *   nothing is committed. Counting an outstanding challenge would let an
   *   abandoned checkout block a card for the life of the window.
   *
   * ## Refunds do not give headroom back
   *
   * Deliberate, and the one place this is stricter than a naive reading of
   * "used". A refund is a later, separate event; if it restored headroom, a
   * limit could be defeated by buying and returning in a loop. A limit is a rate
   * control on *attempts to spend*, not a net-spend budget.
   */
  private async usedByMcc(cardId: string, from: Date): Promise<Map<string, bigint>> {
    const rows = (await this.db.execute(sql`
      SELECT mcc,
             SUM(
               CASE status
                 WHEN 'approved'            THEN amount_minor
                 WHEN 'partially_captured'  THEN amount_minor
                 WHEN 'captured'            THEN captured_minor
                 WHEN 'voided'              THEN captured_minor
                 WHEN 'expired'             THEN captured_minor
                 ELSE 0
               END
             )::text AS used
        FROM cards.authorizations
       WHERE card_id = ${cardId}
         AND created_at >= ${from.toISOString()}
       GROUP BY mcc
    `)) as unknown as Array<{ mcc: string; used: string }>;

    return new Map(rows.map((r) => [r.mcc, BigInt(r.used ?? '0')]));
  }

  /** Replaces the whole set for a card, so the UI's saved state is the truth. */
  async replace(
    cardId: string,
    wanted: Array<{ window: 'daily' | 'monthly'; mcc: string | null; amountMinor: bigint }>,
  ): Promise<void> {
    await this.db.transaction(async (tx) => {
      await tx.delete(cardLimits).where(eq(cardLimits.cardId, cardId));
      if (!wanted.length) return;
      await tx.insert(cardLimits).values(
        wanted.map((w) => ({
          cardId,
          window: w.window,
          mcc: w.mcc,
          amountMinor: w.amountMinor.toString(),
        })),
      );
    });
  }

  async listFor(cardId: string): Promise<Array<{ window: 'daily' | 'monthly'; mcc: string | null; amountMinor: string }>> {
    const rows = await this.db.select().from(cardLimits).where(eq(cardLimits.cardId, cardId));
    return rows.map((r) => ({ window: r.window, mcc: r.mcc, amountMinor: r.amountMinor }));
  }

  /** Live usage for the card detail screen, so a user can see their headroom. */
  async usageFor(cardId: string, now: Date): Promise<{ dailyMinor: bigint; monthlyMinor: bigint }> {
    const [daily, monthly] = await Promise.all([
      this.usedByMcc(cardId, since(now, 1)),
      this.usedByMcc(cardId, since(now, 30)),
    ]);
    return { dailyMinor: total(daily), monthlyMinor: total(monthly) };
  }
}

function since(now: Date, days: number): Date {
  return new Date(now.getTime() - days * 24 * 60 * 60 * 1000);
}

function total(used: Map<string, bigint>): bigint {
  let sum = 0n;
  for (const v of used.values()) sum += v;
  return sum;
}

/** Exported for the window-boundary tests, which must not re-derive the maths. */
export const limitWindowStart = since;
