import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { and, desc, eq } from 'drizzle-orm';
import { DB, type MoneyDb } from '../db/db.module.js';
import { assets, fxAlerts, fxAutoRules, fxQuotes, outbox } from '../db/schema.js';
import { TOPICS, envelope } from '../events/envelope.js';
import { LedgerService } from '../ledger/ledger.service.js';
import { MoneyMetrics } from '../ledger/money.metrics.js';
import { templates } from '../ledger/templates.js';
import { midRate } from './rate.engine.js';
import { FxCache } from './fx.cache.js';
import { mulRate, toMajor, toMinor } from '../assets/money.util.js';
import { loadMoneyEnv } from '../config/env.js';

/** FX: quotes (hard 30s TTL), conversion through the ledger (S3), alerts, rules. */
@Injectable()
export class FxService {
  private readonly env = loadMoneyEnv();

  /**
   * Rate cache window. One second: short enough that a user never sees a rate
   * the engine has moved past, long enough to collapse a burst of rate-board
   * polls into a single computation.
   */
  private static readonly RATE_TTL_SECONDS = 1;

  constructor(
    @Inject(DB) private readonly handle: MoneyDb,
    private readonly ledger: LedgerService,
    private readonly metrics: MoneyMetrics,
    private readonly cache: FxCache,
  ) {}

  private get db() {
    return this.handle.db;
  }

  private async scaleOf(code: string): Promise<number> {
    const [a] = await this.db.select().from(assets).where(eq(assets.code, code)).limit(1);
    if (!a || !a.enabled) throw new BadRequestException(`Unknown or disabled asset: ${code}`);
    return a.scale;
  }

  /**
   * Redis-cached mid rate. The engine is evaluated at the cache bucket's start
   * time, so a miss (or a Redis outage) yields exactly the same number a hit
   * would have — the cache affects latency only, never the quoted rate.
   */
  private cachedRate(from: string, to: string): Promise<string> {
    return this.cache.rate(from, to, FxService.RATE_TTL_SECONDS, (at) => midRate(from, to, at));
  }

  /**
   * Values an amount in USD minor units (cents), at the mid rate.
   *
   * Exists so that policy living in other services — tier limits, step-up
   * thresholds, velocity caps — can be expressed once in USD instead of being
   * restated per asset. Deliberately uses the *mid* rate with no spread: this
   * is a risk measurement, not a price offered to anyone, and charging a spread
   * against a limit check would make the limit depend on which way the user
   * happened to be trading.
   */
  async usdValueMinor(asset: string, amountMinor: bigint): Promise<bigint> {
    if (amountMinor < 0n) throw new BadRequestException('amountMinor must not be negative');
    const fromScale = await this.scaleOf(asset);
    if (asset === 'USD') return amountMinor;
    const usdScale = await this.scaleOf('USD');
    const rate = await this.cachedRate(asset, 'USD');
    return mulRate(amountMinor, fromScale, rate, usdScale);
  }

  /** Current mid-market rates for a set of pairs (for tickers/sparklines). */
  async rates(pairs: Array<{ from: string; to: string }>) {
    return Promise.all(
      pairs.map(async (p) => ({ from: p.from, to: p.to, rate: await this.cachedRate(p.from, p.to) })),
    );
  }

  /**
   * Rate board for the Live Rates page: every pair vs a base, with spread and a
   * short sampled sparkline (deterministic history from the drift engine).
   */
  async rateBoard(base: string) {
    const now = Date.now();
    const codes = [
      'USD', 'EUR', 'GBP', 'PKR', 'AED', 'SAR', 'INR', 'TRY',
      'BTC', 'ETH', 'USDT', 'BNB', 'SOL', 'XRP',
    ].filter((c) => c !== base);
    return codes.map((c) => {
      const spark: number[] = [];
      // 20 samples over the last ~10 minutes.
      for (let i = 19; i >= 0; i--) {
        spark.push(Number(midRate(c, base, new Date(now - i * 30_000))));
      }
      const rate = spark[spark.length - 1];
      const first = spark[0];
      const changePct = first === 0 ? 0 : ((rate - first) / first) * 100;
      return {
        from: c,
        to: base,
        rate: rate.toPrecision(8),
        spreadBps: this.env.FX_SPREAD_BPS,
        changePct: Number(changePct.toFixed(2)),
        spark,
      };
    });
  }

  /** Issue a quote: locked rate + fee breakdown, valid FX_QUOTE_TTL_SECONDS. */
  async quote(userId: string, fromAsset: string, toAsset: string, amountMajor: string) {
    if (fromAsset === toAsset) throw new BadRequestException('Assets must differ');
    const [fromScale, toScale] = [await this.scaleOf(fromAsset), await this.scaleOf(toAsset)];
    const fromMinor = toMinor(amountMajor, fromScale);
    if (fromMinor <= 0n) throw new BadRequestException('Amount must be positive');

    const rate = await this.cachedRate(fromAsset, toAsset);
    const grossToMinor = mulRate(fromMinor, fromScale, rate, toScale);
    if (grossToMinor <= 0n) throw new BadRequestException('Amount too small for this pair');
    const feeMinor = (grossToMinor * BigInt(this.env.FX_SPREAD_BPS)) / 10000n;
    const netToMinor = grossToMinor - feeMinor;
    const expiresAt = new Date(Date.now() + this.env.FX_QUOTE_TTL_SECONDS * 1000);

    const [q] = await this.db
      .insert(fxQuotes)
      .values({
        userId,
        fromAsset,
        toAsset,
        fromAmountMinor: fromMinor.toString(),
        toAmountMinor: grossToMinor.toString(),
        feeMinor: feeMinor.toString(),
        rate,
        spreadBps: this.env.FX_SPREAD_BPS,
        expiresAt,
      })
      .returning();

    this.metrics.quotesIssued.inc({ pair: `${fromAsset}/${toAsset}` });

    await this.db.insert(outbox).values({
      topic: TOPICS.fxQuoteIssued,
      payload: envelope({
        type: TOPICS.fxQuoteIssued,
        aggregateId: q.id,
        actor: userId,
        payload: {
          quoteId: q.id,
          userId,
          pair: `${fromAsset}/${toAsset}`,
          rate,
          spreadBps: this.env.FX_SPREAD_BPS,
          expiresAt: expiresAt.toISOString(),
        },
      }),
    });

    // Mirror into Redis with a TTL equal to the quote's life, so expiry is
    // enforced by the key itself. Postgres stays the durable record.
    await this.cache.putQuote(
      q.id,
      { userId, fromAsset, toAsset, expiresAt: expiresAt.toISOString() },
      this.env.FX_QUOTE_TTL_SECONDS,
    );

    return {
      id: q.id,
      fromAsset,
      toAsset,
      rate,
      spreadBps: this.env.FX_SPREAD_BPS,
      fromAmount: toMajor(fromMinor, fromScale),
      grossToAmount: toMajor(grossToMinor, toScale),
      fee: toMajor(feeMinor, toScale),
      netToAmount: toMajor(netToMinor, toScale),
      expiresAt: expiresAt.toISOString(),
      ttlSeconds: this.env.FX_QUOTE_TTL_SECONDS,
    };
  }

  /** Convert using an unexpired, unused quote. Posts the two balanced S3 entries. */
  async convert(userId: string, quoteId: string, idempotencyKey: string) {
    // Fast reject: if the Redis key is gone AND the DB row is past its expiry,
    // the quote is dead. Redis alone is never enough to *accept* a quote — the
    // DB check below is authoritative, so a cache flush can't mint money.
    const [q] = await this.db
      .select()
      .from(fxQuotes)
      .where(and(eq(fxQuotes.id, quoteId), eq(fxQuotes.userId, userId)))
      .limit(1);
    if (!q) throw new NotFoundException('Quote not found');
    if (q.used) throw new ConflictException('Quote already used');
    if (q.expiresAt.getTime() < Date.now()) {
      throw new ConflictException('Quote expired — request a new rate');
    }

    const [outEntry, inEntry] = templates.fxConvert(
      userId,
      q.fromAsset,
      q.toAsset,
      BigInt(q.fromAmountMinor),
      BigInt(q.toAmountMinor),
      BigInt(q.feeMinor),
      idempotencyKey,
      q.id,
    );
    // Post debit leg first (throws 422 on insufficient funds), then credit leg.
    const out = await this.ledger.postEntry(outEntry);
    const inn = await this.ledger.postEntry(inEntry);

    await this.db.update(fxQuotes).set({ used: true }).where(eq(fxQuotes.id, q.id));
    await this.cache.dropQuote(q.id); // consumed — don't leave a warm key behind
    this.metrics.quotesConverted.inc({ pair: `${q.fromAsset}/${q.toAsset}` });

    const toScale = await this.scaleOf(q.toAsset);
    const fromScale = await this.scaleOf(q.fromAsset);

    await this.db.insert(outbox).values({
      topic: TOPICS.fxConverted,
      payload: envelope({
        type: TOPICS.fxConverted,
        aggregateId: q.id,
        actor: userId,
        payload: {
          auto: false,
          quoteId: q.id,
          userId,
          pair: `${q.fromAsset}/${q.toAsset}`,
          fromAsset: q.fromAsset,
          toAsset: q.toAsset,
          fromAmount: toMajor(BigInt(q.fromAmountMinor), fromScale),
          toAmount: toMajor(BigInt(q.toAmountMinor) - BigInt(q.feeMinor), toScale),
          rate: q.rate,
          entries: [out.entryId, inn.entryId],
        },
      }),
    });
    return {
      status: 'converted',
      quoteId: q.id,
      entries: [out.entryId, inn.entryId],
      from: { asset: q.fromAsset, amount: toMajor(BigInt(q.fromAmountMinor), fromScale) },
      to: { asset: q.toAsset, amount: toMajor(BigInt(q.toAmountMinor) - BigInt(q.feeMinor), toScale) },
      fee: { asset: q.toAsset, amount: toMajor(BigInt(q.feeMinor), toScale) },
      rate: q.rate,
    };
  }

  // --- Alerts --------------------------------------------------------------

  async listAlerts(userId: string) {
    return this.db
      .select()
      .from(fxAlerts)
      .where(eq(fxAlerts.userId, userId))
      .orderBy(desc(fxAlerts.createdAt));
  }

  async createAlert(
    userId: string,
    fromAsset: string,
    toAsset: string,
    direction: 'above' | 'below',
    thresholdRate: string,
  ) {
    await this.scaleOf(fromAsset);
    await this.scaleOf(toAsset);
    if (!/^\d+(\.\d+)?$/.test(thresholdRate)) throw new BadRequestException('Invalid threshold');
    const [row] = await this.db
      .insert(fxAlerts)
      .values({ userId, fromAsset, toAsset, direction, thresholdRate })
      .returning();
    return row;
  }

  async deleteAlert(userId: string, id: string) {
    const res = await this.db
      .delete(fxAlerts)
      .where(and(eq(fxAlerts.id, id), eq(fxAlerts.userId, userId)))
      .returning({ id: fxAlerts.id });
    if (res.length === 0) throw new NotFoundException('Alert not found');
  }

  // --- Auto-convert rules --------------------------------------------------

  async listRules(userId: string) {
    return this.db
      .select()
      .from(fxAutoRules)
      .where(eq(fxAutoRules.userId, userId))
      .orderBy(desc(fxAutoRules.createdAt));
  }

  async createRule(
    userId: string,
    fromAsset: string,
    toAsset: string,
    direction: 'above' | 'below',
    thresholdRate: string,
    amountMajor: string,
  ) {
    const fromScale = await this.scaleOf(fromAsset);
    await this.scaleOf(toAsset);
    if (!/^\d+(\.\d+)?$/.test(thresholdRate)) throw new BadRequestException('Invalid threshold');
    const amountMinor = toMinor(amountMajor, fromScale);
    if (amountMinor <= 0n) throw new BadRequestException('Amount must be positive');
    const [row] = await this.db
      .insert(fxAutoRules)
      .values({ userId, fromAsset, toAsset, direction, thresholdRate, amountMinor: amountMinor.toString() })
      .returning();
    return row;
  }

  async setRuleEnabled(userId: string, id: string, enabled: boolean) {
    const res = await this.db
      .update(fxAutoRules)
      .set({ enabled })
      .where(and(eq(fxAutoRules.id, id), eq(fxAutoRules.userId, userId)))
      .returning();
    if (res.length === 0) throw new NotFoundException('Rule not found');
    return res[0];
  }

  async deleteRule(userId: string, id: string) {
    const res = await this.db
      .delete(fxAutoRules)
      .where(and(eq(fxAutoRules.id, id), eq(fxAutoRules.userId, userId)))
      .returning({ id: fxAutoRules.id });
    if (res.length === 0) throw new NotFoundException('Rule not found');
  }
}
