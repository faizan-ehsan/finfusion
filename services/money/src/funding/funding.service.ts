import { Inject, Injectable, Logger } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import { DB, type MoneyDb } from '../db/db.module.js';
import { assets, outbox, wallets } from '../db/schema.js';
import { LedgerService } from '../ledger/ledger.service.js';
import { MoneyMetrics } from '../ledger/money.metrics.js';
import { templates } from '../ledger/templates.js';
import { toMinor } from '../assets/money.util.js';
import { loadMoneyEnv } from '../config/env.js';
import { TOPICS, envelope } from '../events/envelope.js';

/**
 * Sandbox demo funding (posting scheme S1). Idempotent per user+asset — a user
 * can only ever receive the grant once, no matter how many times KYC approval
 * is signalled.
 */
@Injectable()
export class FundingService {
  private readonly logger = new Logger(FundingService.name);
  private readonly env = loadMoneyEnv();

  constructor(
    @Inject(DB) private readonly handle: MoneyDb,
    private readonly ledger: LedgerService,
    private readonly metrics: MoneyMetrics,
  ) {}

  private get db() {
    return this.handle.db;
  }

  /**
   * Grant table, from either configuration form:
   *  - `DEMO_FUNDING_<ASSET>=<amount>` — the roadmap's convention, one var per asset
   *  - `DEMO_FUNDING=USD:10000,BTC:0.5` — compact override for a single-line env
   *
   * Both are supported because the repo ships the per-asset form in `.env`, and
   * having two sources that could silently disagree is exactly how the funded
   * amounts drifted away from the spec in the first place. The compact form wins
   * when set, so an operator can override everything in one place.
   */
  private grants(): Array<{ asset: string; amountMajor: string }> {
    const compact = (this.env.DEMO_FUNDING ?? '').trim();
    if (compact) {
      return compact
        .split(',')
        .map((part) => part.trim().split(':'))
        .filter((p) => p.length === 2 && p[1].trim() !== '')
        .map(([asset, amount]) => ({ asset: asset.trim().toUpperCase(), amountMajor: amount.trim() }));
    }

    return Object.entries(process.env)
      .filter(([k, v]) => k.startsWith('DEMO_FUNDING_') && v && v.trim() !== '')
      .map(([k, v]) => ({ asset: k.slice('DEMO_FUNDING_'.length).toUpperCase(), amountMajor: v!.trim() }));
  }

  async fund(userId: string): Promise<{ funded: Array<{ asset: string; amount: string }> }> {
    const funded: Array<{ asset: string; amount: string }> = [];

    for (const g of this.grants()) {
      const [meta] = await this.db.select().from(assets).where(eq(assets.code, g.asset)).limit(1);
      if (!meta || !meta.enabled) {
        this.logger.warn(`demo funding skipped unknown asset ${g.asset}`);
        continue;
      }
      let minor: bigint;
      try {
        minor = toMinor(g.amountMajor, meta.scale);
      } catch (e) {
        this.logger.warn(`demo funding bad amount for ${g.asset}: ${String(e)}`);
        continue;
      }
      if (minor <= 0n) continue;

      const { replayed } = await this.ledger.postEntry(
        templates.demoFunding(userId, g.asset, minor, `demo-funding:${userId}:${g.asset}`),
      );
      // Auto-open the wallet so it appears with metadata immediately.
      await this.db.insert(wallets).values({ userId, asset: g.asset }).onConflictDoNothing();
      if (!replayed) {
        funded.push({ asset: g.asset, amount: g.amountMajor });
        this.metrics.demoFunded.inc({ asset: g.asset });
      }
    }

    if (funded.length > 0) {
      await this.db.insert(outbox).values({
        topic: TOPICS.walletDemoFunded,
        payload: envelope({
          type: TOPICS.walletDemoFunded,
          aggregateId: userId,
          actor: 'kyc-approval',
          payload: { userId, funded },
        }),
      });
      this.logger.log(`demo funded user ${userId}: ${funded.map((f) => f.asset).join(', ')}`);
    }
    return { funded };
  }
}
