import { Inject, Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { and, eq, lt } from 'drizzle-orm';
import { DB, type MoneyDb } from '../db/db.module.js';
import { fxAlerts, fxAutoRules, fxQuotes, outbox } from '../db/schema.js';
import { FxService } from './fx.service.js';
import { MoneyMetrics } from '../ledger/money.metrics.js';
import { midRate } from './rate.engine.js';
import { toMajor } from '../assets/money.util.js';
import { assets } from '../db/schema.js';

import {
  autoConvertIdempotencyKey,
  shouldFireAlert,
  shouldRunRule,
} from './rule.evaluator.js';
import { TOPICS, envelope } from '../events/envelope.js';

/** Periodic evaluators for rate alerts and auto-convert rules. */
@Injectable()
export class FxJobsService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(FxJobsService.name);
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(
    @Inject(DB) private readonly handle: MoneyDb,
    private readonly fx: FxService,
    private readonly metrics: MoneyMetrics,
  ) {}

  private get db() {
    return this.handle.db;
  }

  onModuleInit(): void {
    this.timer = setInterval(() => void this.tick(), 30_000);
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  async tick(): Promise<void> {
    try {
      await this.evaluateAlerts();
      await this.evaluateRules();
      await this.collectExpiredQuotes();
    } catch (e) {
      this.logger.warn(`fx jobs tick failed: ${String(e)}`);
    }
  }

  /**
   * Quote GC (M02 §4). Unused quotes past their TTL are dead weight — delete
   * them so fx_quotes doesn't grow without bound. Used quotes are retained for
   * a grace period as an audit trail of what rate a conversion was struck at.
   */
  private async collectExpiredQuotes(): Promise<void> {
    const graceCutoff = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const expiredUnused = await this.db
      .delete(fxQuotes)
      .where(and(eq(fxQuotes.used, false), lt(fxQuotes.expiresAt, new Date())))
      .returning({ id: fxQuotes.id });

    const staleUsed = await this.db
      .delete(fxQuotes)
      .where(and(eq(fxQuotes.used, true), lt(fxQuotes.createdAt, graceCutoff)))
      .returning({ id: fxQuotes.id });

    if (expiredUnused.length > 0) {
      this.metrics.quotesExpired.inc(expiredUnused.length);
      this.logger.debug(`quote GC: removed ${expiredUnused.length} expired quote(s)`);
    }
    if (staleUsed.length > 0) {
      this.logger.debug(`quote GC: removed ${staleUsed.length} used quote(s) past retention`);
    }
  }

  private async evaluateAlerts(): Promise<void> {
    const rows = await this.db.select().from(fxAlerts).where(eq(fxAlerts.active, true));
    const now = Date.now();
    for (const a of rows) {
      let rate: number;
      try {
        rate = Number(midRate(a.fromAsset, a.toAsset));
      } catch {
        continue;
      }
      if (!shouldFireAlert(a, rate, now)) continue;
      await this.db.update(fxAlerts).set({ lastFiredAt: new Date() }).where(eq(fxAlerts.id, a.id));
      await this.db.insert(outbox).values({
        topic: TOPICS.fxAlertTriggered,
        payload: envelope({
          type: TOPICS.fxAlertTriggered,
          aggregateId: a.id,
          actor: a.userId,
          payload: {
            alertId: a.id,
            userId: a.userId,
            pair: `${a.fromAsset}/${a.toAsset}`,
            rate: rate.toFixed(8),
            threshold: a.thresholdRate,
            direction: a.direction,
          },
        }),
      });
      this.logger.log(`alert fired ${a.fromAsset}/${a.toAsset} ${a.direction} ${a.thresholdRate}`);
    }
  }

  private async evaluateRules(): Promise<void> {
    const rows = await this.db.select().from(fxAutoRules).where(eq(fxAutoRules.enabled, true));
    const now = Date.now();
    for (const r of rows) {
      let rate: number;
      try {
        rate = Number(midRate(r.fromAsset, r.toAsset));
      } catch {
        continue;
      }
      if (!shouldRunRule(r, rate, now)) continue;

      const [meta] = await this.db.select().from(assets).where(eq(assets.code, r.fromAsset)).limit(1);
      if (!meta) continue;
      const amountMajor = toMajor(BigInt(r.amountMinor), meta.scale);

      try {
        const quote = await this.fx.quote(r.userId, r.fromAsset, r.toAsset, amountMajor);
        // Window-bucketed idempotency: at most one auto-convert per rule per
        // cooldown window, even across restarts and duplicate ticks.
        await this.fx.convert(r.userId, quote.id, autoConvertIdempotencyKey(r.id, now));
        await this.db.update(fxAutoRules).set({ lastRunAt: new Date() }).where(eq(fxAutoRules.id, r.id));
        // Catalogued as `fx.converted` — an auto-convert is a conversion, not a
        // separate event type. `auto: true` distinguishes it for consumers that
        // care, without inventing an off-catalog topic.
        await this.db.insert(outbox).values({
          topic: TOPICS.fxConverted,
          payload: envelope({
            type: TOPICS.fxConverted,
            aggregateId: quote.id,
            actor: r.userId,
            payload: {
              auto: true,
              ruleId: r.id,
              userId: r.userId,
              quoteId: quote.id,
              pair: `${r.fromAsset}/${r.toAsset}`,
              fromAsset: r.fromAsset,
              toAsset: r.toAsset,
              fromAmount: amountMajor,
              toAmount: quote.netToAmount,
              rate: quote.rate,
            },
          }),
        });
        this.logger.log(`auto-convert executed for rule ${r.id}`);
      } catch (e) {
        // Insufficient funds etc. — mark attempted so we don't hammer every tick.
        await this.db.update(fxAutoRules).set({ lastRunAt: new Date() }).where(eq(fxAutoRules.id, r.id));
        this.logger.warn(`auto-convert rule ${r.id} skipped: ${String(e)}`);
      }
    }
  }
}
