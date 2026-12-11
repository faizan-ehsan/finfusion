import { Inject, Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { asc, eq } from 'drizzle-orm';
import { DB, type MoneyDb } from '../db/db.module.js';
import { assets } from '../db/schema.js';
import { ASSET_SEED } from './registry.js';

/** Asset registry: seeds the catalogue on boot (idempotent) and serves reads. */
@Injectable()
export class AssetsService implements OnModuleInit {
  private readonly logger = new Logger(AssetsService.name);
  constructor(@Inject(DB) private readonly handle: MoneyDb) {}

  private get db() {
    return this.handle.db;
  }

  async onModuleInit(): Promise<void> {
    for (const a of ASSET_SEED) {
      await this.db
        .insert(assets)
        .values({
          code: a.code,
          name: a.name,
          type: a.type,
          scale: a.scale,
          symbol: a.symbol,
          chain: a.chain ?? null,
          limitGroup: a.limitGroup,
        })
        // Update rather than ignore, so a registry change (e.g. a corrected
        // scale or a new limit group) reaches an already-seeded database.
        .onConflictDoUpdate({
          target: assets.code,
          set: { name: a.name, scale: a.scale, symbol: a.symbol, limitGroup: a.limitGroup },
        });
    }
    this.logger.log(`asset registry ready (${ASSET_SEED.length} seeded)`);
  }

  list() {
    return this.db.select().from(assets).orderBy(asc(assets.type), asc(assets.code));
  }

  async get(code: string) {
    const [a] = await this.db.select().from(assets).where(eq(assets.code, code)).limit(1);
    return a ?? null;
  }
}
