import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { and, eq, lt, sql, desc, inArray } from 'drizzle-orm';
import { DB, type MoneyDb } from '../db/db.module.js';
import { accounts, assets, journalEntries, postings, outbox } from '../db/schema.js';
import type { AccountRef } from './coa.js';
import { MoneyMetrics } from './money.metrics.js';
import { LedgerEventsService } from './ledger-events.service.js';
import { TOPICS, envelope } from '../events/envelope.js';
import { DEFAULT_LIMIT, decodeCursor, toPage } from '../common/pagination.js';

export interface PostingInput {
  account: AccountRef;
  direction: 'DR' | 'CR';
  /** Positive integer minor units, as bigint. */
  amountMinor: bigint;
}

export interface PostEntryInput {
  type: string;
  idempotencyKey: string;
  postings: PostingInput[];
  metadata?: Record<string, unknown>;
}

/**
 * The double-entry posting engine. Guarantees, atomically per entry:
 *  - every posting amount is a positive integer in minor units
 *  - SUM(debits) == SUM(credits) PER ASSET
 *  - a user's AVAILABLE/HELD balance can never go negative
 *  - idempotency-key replay returns the original entry (never a duplicate)
 * The write path takes per-account advisory locks (sorted, deadlock-free) so
 * concurrent transfers on a hot account serialize instead of losing updates.
 */
@Injectable()
export class LedgerService {
  private readonly logger = new Logger(LedgerService.name);

  constructor(
    @Inject(DB) private readonly handle: MoneyDb,
    private readonly metrics: MoneyMetrics,
    private readonly events: LedgerEventsService,
  ) {}

  private get db() {
    return this.handle.db;
  }

  /** Post a balanced journal entry. Returns the entry id (existing one on replay). */
  async postEntry(input: PostEntryInput): Promise<{ entryId: string; replayed: boolean }> {
    this.validate(input);

    // Idempotency fast-path (also enforced by a unique index inside the tx).
    const [existing] = await this.db
      .select({ id: journalEntries.id })
      .from(journalEntries)
      .where(eq(journalEntries.idempotencyKey, input.idempotencyKey))
      .limit(1);
    if (existing) return { entryId: existing.id, replayed: true };

    const accountCodes = [...new Set(input.postings.map((p) => p.account.code))].sort();

    try {
      const entryId = await this.db.transaction(async (tx) => {
        // Deadlock-free hot-account serialization: sorted advisory locks.
        for (const code of accountCodes) {
          await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${'ledger:' + code}))`);
        }

        // Ensure referenced accounts exist (auto-registration is idempotent).
        for (const p of input.postings) {
          await tx
            .insert(accounts)
            .values({
              code: p.account.code,
              type: p.account.type,
              ownerRef: p.account.ownerRef,
              asset: p.account.asset,
            })
            .onConflictDoNothing();
        }

        // Overdraft protection: no user LIABILITY sub-account may go negative.
        for (const code of accountCodes) {
          const legs = input.postings.filter((p) => p.account.code === code);
          if (!legs[0] || legs[0].account.type !== 'LIABILITY') continue;
          const delta = legs.reduce(
            (acc, p) => acc + (p.direction === 'CR' ? p.amountMinor : -p.amountMinor),
            0n,
          );
          if (delta >= 0n) continue; // only debits (spend) can overdraw
          const balance = await this.accountBalanceTx(tx, code);
          if (balance + delta < 0n) {
            throw new UnprocessableEntityException(
              `Insufficient funds in ${code}: balance ${balance}, needs ${-delta}`,
            );
          }
        }

        const [entry] = await tx
          .insert(journalEntries)
          .values({
            type: input.type,
            idempotencyKey: input.idempotencyKey,
            metadata: input.metadata ?? null,
          })
          .returning({ id: journalEntries.id });

        await tx.insert(postings).values(
          input.postings.map((p) => ({
            entryId: entry.id,
            accountCode: p.account.code,
            asset: p.account.asset,
            direction: p.direction,
            amountMinor: p.amountMinor.toString(),
          })),
        );

        // Written inside the same transaction as the postings — that atomicity
        // is the whole point of the outbox pattern.
        const userIds = [
          ...new Set(
            input.postings
              .filter((p) => p.account.code.startsWith('LIABILITY:USER:'))
              .map((p) => p.account.code.split(':')[2])
              .filter(Boolean),
          ),
        ];
        await tx.insert(outbox).values({
          topic: TOPICS.ledgerEntryPosted,
          payload: envelope({
            type: TOPICS.ledgerEntryPosted,
            aggregateId: entry.id,
            actor: userIds[0] ?? 'system',
            payload: {
              entryId: entry.id,
              type: input.type,
              userIds,
              assets: [...new Set(input.postings.map((p) => p.account.asset))],
            },
          }),
        });

        return entry.id;
      });

      // Observability (M02 §9): postings/sec + entry mix.
      this.metrics.entries.inc({ type: input.type });
      for (const p of input.postings) {
        this.metrics.postings.inc({ asset: p.account.asset, direction: p.direction });
      }

      // Live invalidation (M02 §3): tell subscribed clients money moved.
      // Account codes look like LIABILITY:USER:<id>:<asset>:<SUB>.
      const userIds = [
        ...new Set(
          input.postings
            .filter((p) => p.account.code.startsWith('LIABILITY:USER:'))
            .map((p) => p.account.code.split(':')[2])
            .filter(Boolean),
        ),
      ];
      if (userIds.length > 0) {
        this.events.publish({
          topic: 'ledger.entry.posted',
          entryId,
          type: input.type,
          userIds,
          assets: [...new Set(input.postings.map((p) => p.account.asset))],
          at: new Date().toISOString(),
        });
      }

      return { entryId, replayed: false };
    } catch (e) {
      // Unique-violation on idempotency key = concurrent replay; return the winner.
      if (e instanceof Error && /journal_idem_uq|duplicate key/i.test(e.message)) {
        const [row] = await this.db
          .select({ id: journalEntries.id })
          .from(journalEntries)
          .where(eq(journalEntries.idempotencyKey, input.idempotencyKey))
          .limit(1);
        if (row) return { entryId: row.id, replayed: true };
      }
      throw e;
    }
  }

  /** Validation: positive integer amounts, ≥2 postings, balanced per asset, known scale. */
  private validate(input: PostEntryInput): void {
    if (!input.idempotencyKey || input.idempotencyKey.length < 8) {
      throw new BadRequestException('idempotencyKey (min 8 chars) is required');
    }
    if (input.postings.length < 2) {
      throw new BadRequestException('A journal entry needs at least 2 postings');
    }
    const perAsset = new Map<string, bigint>();
    for (const p of input.postings) {
      if (p.amountMinor <= 0n) {
        throw new BadRequestException('Posting amounts must be positive integers (minor units)');
      }
      const delta = p.direction === 'DR' ? p.amountMinor : -p.amountMinor;
      perAsset.set(p.account.asset, (perAsset.get(p.account.asset) ?? 0n) + delta);
    }
    for (const [asset, sum] of perAsset) {
      if (sum !== 0n) {
        throw new ConflictException(`Unbalanced entry for ${asset}: DR-CR = ${sum}`);
      }
    }
  }

  /** Signed balance of one account, honoring its normal-balance side. */
  private async accountBalanceTx(
    tx: Pick<MoneyDb['db'], 'execute'>,
    code: string,
  ): Promise<bigint> {
    const rows = (await tx.execute(sql`
      SELECT COALESCE(SUM(CASE WHEN direction = 'CR' THEN amount_minor ELSE -amount_minor END), 0) AS bal
      FROM money.postings WHERE account_code = ${code}
    `)) as unknown as Array<{ bal: string }>;
    return BigInt(rows[0]?.bal ?? '0');
  }

  // --- Reads ---------------------------------------------------------------

  async getEntry(id: string) {
    const [entry] = await this.db
      .select()
      .from(journalEntries)
      .where(eq(journalEntries.id, id))
      .limit(1);
    if (!entry) throw new NotFoundException('Entry not found');
    const legs = await this.db.select().from(postings).where(eq(postings.entryId, id));
    return { ...entry, postings: legs };
  }

  /**
   * Recent journal entries, newest first, cursor-paginated (api-standards §4).
   *
   * The cursor is the `createdAt` of the last row returned; the next page asks
   * for strictly-older rows. Against an append-only ledger this is stable —
   * `OFFSET` would silently skip or repeat rows as new entries land mid-scroll.
   */
  async listEntries(limit = DEFAULT_LIMIT, type?: string, cursor?: string) {
    const before = decodeCursor(cursor);
    const filters = [
      type ? eq(journalEntries.type, type) : undefined,
      before ? lt(journalEntries.createdAt, new Date(before)) : undefined,
    ].filter(Boolean);

    const rows = await this.db
      .select()
      .from(journalEntries)
      .where(filters.length ? and(...filters) : undefined)
      .orderBy(desc(journalEntries.createdAt))
      .limit(limit + 1); // over-fetch by one to answer hasMore without a COUNT

    const page = toPage(rows, limit, (r) => r.createdAt.toISOString());
    if (page.data.length === 0) return page;

    const ids = page.data.map((r) => r.id);
    const legs = await this.db.select().from(postings).where(inArray(postings.entryId, ids));
    return {
      ...page,
      data: page.data.map((r) => ({ ...r, postings: legs.filter((l) => l.entryId === r.id) })),
    };
  }

  /**
   * One account over a period, for a statement (M07, P7.4): the balance at
   * `from`, every posting in `[from, to)` oldest first with its entry's type
   * and metadata, and the balance at `to`. The closing balance is computed, not
   * summed from the lines, so a truncated period still closes correctly and a
   * caller can check the lines against it.
   */
  async statement(code: string, from: Date, to: Date, limit = 2000) {
    const [open] = (await this.db.execute(sql`
      SELECT COALESCE(SUM(CASE WHEN direction = 'CR' THEN amount_minor ELSE -amount_minor END), 0)::text AS bal
      FROM money.postings WHERE account_code = ${code} AND created_at < ${from.toISOString()}::timestamptz
    `)) as unknown as Array<{ bal: string }>;
    const [close] = (await this.db.execute(sql`
      SELECT COALESCE(SUM(CASE WHEN direction = 'CR' THEN amount_minor ELSE -amount_minor END), 0)::text AS bal,
             COALESCE(SUM(amount_minor) FILTER (WHERE direction = 'CR' AND created_at >= ${from.toISOString()}::timestamptz), 0)::text AS credits,
             COALESCE(SUM(amount_minor) FILTER (WHERE direction = 'DR' AND created_at >= ${from.toISOString()}::timestamptz), 0)::text AS debits,
             COUNT(*) FILTER (WHERE created_at >= ${from.toISOString()}::timestamptz)::int AS n
      FROM money.postings WHERE account_code = ${code} AND created_at < ${to.toISOString()}::timestamptz
    `)) as unknown as Array<{ bal: string; credits: string; debits: string; n: number }>;
    const lines = (await this.db.execute(sql`
      SELECT p.entry_id AS "entryId", p.direction, p.amount_minor::text AS "amountMinor",
             e.type, e.metadata, p.created_at AS "createdAt"
      FROM money.postings p JOIN money.journal_entries e ON e.id = p.entry_id
      WHERE p.account_code = ${code}
        AND p.created_at >= ${from.toISOString()}::timestamptz AND p.created_at < ${to.toISOString()}::timestamptz
      ORDER BY p.created_at, p.id
      LIMIT ${limit}
    `)) as unknown as Array<{ entryId: string; direction: 'DR' | 'CR'; amountMinor: string; type: string; metadata: unknown; createdAt: Date | string }>;
    return {
      account: code,
      openingMinor: open?.bal ?? '0',
      closingMinor: close?.bal ?? '0',
      creditsMinor: close?.credits ?? '0',
      debitsMinor: close?.debits ?? '0',
      count: close?.n ?? 0,
      truncated: (close?.n ?? 0) > lines.length,
      lines: lines.map((l) => ({ ...l, createdAt: new Date(l.createdAt).toISOString() })),
    };
  }

  /**
   * One person's wallet in one asset, across all its sub-accounts (available,
   * savings pockets, holds), for a tax summary or a proof-of-funds letter
   * (P7.4): what moved in `[from, to)` by entry type and side, and every
   * sub-account's balance at `to`. `prefix` is `LIABILITY:USER:<id>:<asset>:`,
   * checked by the caller's controller to be exactly that shape.
   */
  async walletSummary(prefix: string, from: Date, to: Date) {
    const pattern = `${prefix}%`;
    const byType = (await this.db.execute(sql`
      SELECT e.type, p.direction, SUM(p.amount_minor)::text AS "totalMinor", COUNT(*)::int AS count
      FROM money.postings p JOIN money.journal_entries e ON e.id = p.entry_id
      WHERE p.account_code LIKE ${pattern}
        AND p.created_at >= ${from.toISOString()}::timestamptz AND p.created_at < ${to.toISOString()}::timestamptz
      GROUP BY e.type, p.direction ORDER BY e.type, p.direction
    `)) as unknown as Array<{ type: string; direction: 'DR' | 'CR'; totalMinor: string; count: number }>;
    const bySub = (await this.db.execute(sql`
      SELECT substr(account_code, ${prefix.length + 1}) AS sub,
             SUM(CASE WHEN direction = 'CR' THEN amount_minor ELSE -amount_minor END)::text AS "balanceMinor",
             MIN(created_at) AS "firstAt"
      FROM money.postings
      WHERE account_code LIKE ${pattern} AND created_at < ${to.toISOString()}::timestamptz
      GROUP BY 1 ORDER BY 1
    `)) as unknown as Array<{ sub: string; balanceMinor: string; firstAt: Date | string }>;
    return {
      prefix,
      byType,
      bySub: bySub.map((r) => ({ sub: r.sub, balanceMinor: r.balanceMinor, firstAt: new Date(r.firstAt).toISOString() })),
    };
  }

  /**
   * Wallets that moved in `[from, to)` — every `LIABILITY:USER:<id>:<asset>:AVAILABLE`
   * account with a posting in the window, oldest code first, keyset on the code
   * (`after`). For the engagement service's monthly statement run (M07 §1,
   * "statements generated by scheduled worker"): it says *whose* wallet moved,
   * never by how much.
   */
  async activeWallets(from: Date, to: Date, after: string | null, limit: number) {
    const rows = (await this.db.execute(sql`
      SELECT DISTINCT account_code AS code
      FROM money.postings
      WHERE account_code LIKE 'LIABILITY:USER:%:AVAILABLE'
        AND created_at >= ${from.toISOString()}::timestamptz AND created_at < ${to.toISOString()}::timestamptz
        AND (${after}::text IS NULL OR account_code > ${after}::text)
      ORDER BY account_code
      LIMIT ${limit + 1}
    `)) as unknown as Array<{ code: string }>;
    const page = rows.slice(0, limit);
    const data = page.flatMap((r) => {
      const m = /^LIABILITY:USER:([0-9a-f-]{36}):([A-Z0-9]{2,10}):AVAILABLE$/i.exec(r.code);
      return m ? [{ userId: m[1], asset: m[2] }] : [];
    });
    const hasMore = rows.length > limit;
    return { data, meta: { nextCursor: hasMore ? page[page.length - 1].code : null, hasMore } };
  }

  async accountBalance(code: string): Promise<bigint> {
    return this.accountBalanceTx(this.db, code);
  }

  /** Global invariant: for every asset, SUM(DR) == SUM(CR) across all postings. */
  async checkInvariant(): Promise<{ ok: boolean; drift: Array<{ asset: string; delta: string }> }> {
    const rows = (await this.db.execute(sql`
      SELECT asset,
             COALESCE(SUM(CASE WHEN direction = 'DR' THEN amount_minor ELSE -amount_minor END), 0) AS delta
      FROM money.postings GROUP BY asset
    `)) as unknown as Array<{ asset: string; delta: string }>;
    const drift = rows.filter((r) => BigInt(r.delta) !== 0n);
    if (drift.length > 0) {
      this.logger.error(`LEDGER IMBALANCE DETECTED: ${JSON.stringify(drift)}`);
    }
    return { ok: drift.length === 0, drift };
  }

  /** True if the asset exists and is enabled. */
  async assertAsset(code: string): Promise<{ code: string; scale: number }> {
    const [a] = await this.db
      .select({ code: assets.code, scale: assets.scale, enabled: assets.enabled })
      .from(assets)
      .where(and(eq(assets.code, code), eq(assets.enabled, true)))
      .limit(1);
    if (!a) throw new BadRequestException(`Unknown or disabled asset: ${code}`);
    return { code: a.code, scale: a.scale };
  }
}
