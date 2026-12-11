import { Controller, Get } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { sql } from 'drizzle-orm';
import { Inject } from '@nestjs/common';
import { Public } from '@finfusion/platform';
import { DB, type MoneyDb } from '../db/db.module.js';
import { InvariantService } from './invariant.service.js';

/**
 * Public ops/monitoring snapshot of the ledger — no auth (health data only,
 * no user PII). Powers the project status dashboard.
 */
@ApiTags('health')
@Controller('health')
export class LedgerHealthController {
  constructor(
    @Inject(DB) private readonly handle: MoneyDb,
    private readonly invariant: InvariantService,
  ) {}

  @Public()
  @Get('ledger')
  @ApiOperation({ summary: 'Ledger integrity snapshot (invariant + counts)' })
  async ledger() {
    const db = this.handle.db;
    const [counts] = (await db.execute(sql`
      SELECT
        (SELECT count(*) FROM money.journal_entries) AS entries,
        (SELECT count(*) FROM money.postings)        AS postings,
        (SELECT count(*) FROM money.assets)           AS assets,
        (SELECT count(*) FROM money.wallets)          AS wallets
    `)) as unknown as Array<{ entries: string; postings: string; assets: string; wallets: string }>;
    return {
      invariant: this.invariant.lastResult,
      counts: {
        entries: Number(counts?.entries ?? 0),
        postings: Number(counts?.postings ?? 0),
        assets: Number(counts?.assets ?? 0),
        wallets: Number(counts?.wallets ?? 0),
      },
    };
  }
}
