import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { and, eq, sql } from 'drizzle-orm';
import { DB, type MoneyDb } from '../db/db.module.js';
import { assets, outbox, wallets } from '../db/schema.js';
import { toMajor } from '../assets/money.util.js';
import { TOPICS, envelope } from '../events/envelope.js';
import { DEFAULT_LIMIT, decodeCursor, toPage } from '../common/pagination.js';

export interface WalletBalance {
  asset: string;
  symbol: string;
  name: string;
  type: 'fiat' | 'crypto';
  scale: number;
  status: 'open' | 'closed';
  isPrimary: boolean;
  availableMinor: string;
  heldMinor: string;
  pendingMinor: string;
  available: string; // major, decimal string
  held: string;
  pending: string;
}

/**
 * Wallets are a thin lifecycle layer; every balance figure is a projection of
 * ledger postings (SUM CR - DR per LIABILITY:USER:… account). Nothing here
 * ever writes a balance.
 */
@Injectable()
export class WalletService {
  constructor(@Inject(DB) private readonly handle: MoneyDb) {}

  private get db() {
    return this.handle.db;
  }

  /** All balances for a user in one grouped query over postings. */
  private async balancesByAsset(userId: string): Promise<Map<string, { a: bigint; h: bigint; p: bigint }>> {
    const rows = (await this.db.execute(sql`
      SELECT split_part(account_code, ':', 4) AS asset,
             split_part(account_code, ':', 5) AS sub,
             COALESCE(SUM(CASE WHEN direction = 'CR' THEN amount_minor ELSE -amount_minor END), 0) AS bal
      FROM money.postings
      WHERE account_code LIKE ${'LIABILITY:USER:' + userId + ':%'}
      GROUP BY 1, 2
    `)) as unknown as Array<{ asset: string; sub: string; bal: string }>;
    const map = new Map<string, { a: bigint; h: bigint; p: bigint }>();
    for (const r of rows) {
      const cur = map.get(r.asset) ?? { a: 0n, h: 0n, p: 0n };
      if (r.sub === 'AVAILABLE') cur.a = BigInt(r.bal);
      else if (r.sub === 'HELD') cur.h = BigInt(r.bal);
      else if (r.sub === 'PENDING') cur.p = BigInt(r.bal);
      map.set(r.asset, cur);
    }
    return map;
  }

  /** Wallet list: union of opened wallets and any asset with a non-zero balance. */
  async list(userId: string): Promise<WalletBalance[]> {
    const [rows, balances] = await Promise.all([
      this.db
        .select({
          asset: wallets.asset,
          status: wallets.status,
          isPrimary: wallets.isPrimary,
          name: assets.name,
          symbol: assets.symbol,
          type: assets.type,
          scale: assets.scale,
        })
        .from(wallets)
        .innerJoin(assets, eq(assets.code, wallets.asset))
        .where(eq(wallets.userId, userId)),
      this.balancesByAsset(userId),
    ]);

    const known = new Set(rows.map((r) => r.asset));
    // Assets funded before a wallet row exists (e.g. demo funding) still show up.
    const extra: string[] = [...balances.keys()].filter((a) => !known.has(a));
    const extraMeta = extra.length
      ? await this.db.select().from(assets).where(sql`${assets.code} IN ${extra}`)
      : [];

    const all = [
      ...rows,
      ...extraMeta.map((m) => ({
        asset: m.code,
        status: 'open' as const,
        isPrimary: false,
        name: m.name,
        symbol: m.symbol,
        type: m.type,
        scale: m.scale,
      })),
    ];

    return all
      .map((r) => {
        const b = balances.get(r.asset) ?? { a: 0n, h: 0n, p: 0n };
        return {
          asset: r.asset,
          symbol: r.symbol,
          name: r.name,
          type: r.type,
          scale: r.scale,
          status: r.status,
          isPrimary: r.isPrimary,
          availableMinor: b.a.toString(),
          heldMinor: b.h.toString(),
          pendingMinor: b.p.toString(),
          available: toMajor(b.a, r.scale),
          held: toMajor(b.h, r.scale),
          pending: toMajor(b.p, r.scale),
        };
      })
      .sort((x, y) => (x.isPrimary === y.isPrimary ? x.asset.localeCompare(y.asset) : x.isPrimary ? -1 : 1));
  }

  async open(userId: string, asset: string): Promise<void> {
    const [a] = await this.db.select().from(assets).where(eq(assets.code, asset)).limit(1);
    if (!a || !a.enabled) throw new BadRequestException(`Unknown or disabled asset: ${asset}`);
    const [row] = await this.db
      .insert(wallets)
      .values({ userId, asset })
      .onConflictDoUpdate({
        target: [wallets.userId, wallets.asset],
        set: { status: 'open' },
      })
      .returning({ id: wallets.id });

    await this.emit(TOPICS.walletOpened, row.id, userId, { userId, asset });
  }

  /** Publishes a catalogued domain event through the transactional outbox. */
  private async emit(
    type: string,
    aggregateId: string,
    actor: string,
    payload: Record<string, unknown>,
  ): Promise<void> {
    await this.db.insert(outbox).values({
      topic: type,
      payload: envelope({ type, aggregateId, actor, payload }),
    });
  }

  async close(userId: string, asset: string): Promise<void> {
    const list = await this.balancesByAsset(userId);
    const b = list.get(asset);
    if (b && (b.a !== 0n || b.h !== 0n || b.p !== 0n)) {
      throw new ConflictException('Wallet balance must be zero before closing');
    }
    const res = await this.db
      .update(wallets)
      .set({ status: 'closed', isPrimary: false })
      .where(and(eq(wallets.userId, userId), eq(wallets.asset, asset)))
      .returning({ id: wallets.id });
    if (res.length === 0) throw new NotFoundException('Wallet not found');

    await this.emit(TOPICS.walletClosed, res[0].id, userId, { userId, asset });
  }

  async setPrimary(userId: string, asset: string): Promise<void> {
    await this.open(userId, asset); // ensure it exists & is open
    await this.db.update(wallets).set({ isPrimary: false }).where(eq(wallets.userId, userId));
    await this.db
      .update(wallets)
      .set({ isPrimary: true })
      .where(and(eq(wallets.userId, userId), eq(wallets.asset, asset)));
  }

  /**
   * History: postings touching this user's accounts for one asset, newest
   * first, cursor-paginated (api-standards §4).
   *
   * The LIKE pattern is scoped to `userId` server-side, so a forged cursor can
   * only ever move the time window — never reach another user's rows.
   */
  async history(userId: string, asset: string, limit = DEFAULT_LIMIT, cursor?: string) {
    const before = decodeCursor(cursor);
    const pattern = `LIABILITY:USER:${userId}:${asset}:%`;

    const rows = (await this.db.execute(sql`
      SELECT p.id, p.direction, p.amount_minor AS "amountMinor",
             split_part(p.account_code, ':', 5) AS sub,
             e.type, e.metadata, e.created_at AS "createdAt"
      FROM money.postings p
      JOIN money.journal_entries e ON e.id = p.entry_id
      WHERE p.account_code LIKE ${pattern}
        ${before ? sql`AND e.created_at < ${before}::timestamptz` : sql``}
      ORDER BY e.created_at DESC
      LIMIT ${limit + 1}
    `)) as unknown as Array<Record<string, unknown>>;

    // `created_at` arrives as a Date from the driver; normalise to ISO so the
    // cursor is a stable string regardless of driver behaviour.
    return toPage(rows, limit, (r) => new Date(r.createdAt as string | Date).toISOString());
  }
}
