import { Inject, Injectable } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { DB, type PaymentsDb } from '../db/db.module.js';
import { ProfileClient } from '../clients/profile.client.js';
import { limitedList, type Page } from '../common/pagination.js';

export interface Counterparty {
  userId: string;
  displayName: string;
  /**
   * The `@tag`, without the `@`. Null for a user who never claimed one.
   *
   * Present because a picker entry has to be *payable*: `/payments/p2p` takes a
   * handle, and `parseHandle` accepts a tag, an email or a phone — never a raw
   * user id. Without this the recipient picker could show someone and then had
   * no way to address them, which is precisely what it did.
   */
  tag: string | null;
  /** When they were last transacted with. Absent for a favourite never paid. */
  lastAt: string | null;
  /** How many settled payments in either direction. */
  count: number;
  direction: 'sent' | 'received' | 'both' | null;
  favorite: boolean;
}

/**
 * Who the user actually pays — the "recents and favorites" of M03 §1.
 *
 * A deliberate split of ownership:
 *
 * - **Contacts and the favourite flag** stay in `user-profile`, which has owned
 *   them since Phase 1. Copying them here would create a second address book to
 *   keep in sync, and the failure mode is paying a stale copy of someone.
 *
 * - **Recents** are derived from the payments table on read, never stored. A
 *   maintained `recents` table is a cache of a query that already exists, and
 *   caches of your own data are how "recent" ends up showing someone you last
 *   paid two years ago.
 */
@Injectable()
export class DirectoryService {
  constructor(
    @Inject(DB) private readonly handle: PaymentsDb,
    private readonly profiles: ProfileClient,
  ) {}

  private get db() {
    return this.handle.db;
  }

  /**
   * Counterparties, most recent first.
   *
   * Counts settled payments only: a failed send says nothing about who you pay,
   * and offering someone you *tried* and failed to pay as a suggestion is a
   * quiet way to repeat a mistake.
   */
  /**
   * `limit + 1`, so `meta.hasMore` is measured rather than assumed.
   *
   * This one pre-dated the sweep and was already wrapped in `wholeList`, which
   * asserts the list is complete — on a route that takes a `?limit=`. A picker
   * showing the first twenty of a hundred recents, reported as all of them, is
   * the exact failure the flag exists to prevent.
   */
  async recents(userId: string, limit: number): Promise<Page<Counterparty>> {
    const rows = await this.counterpartyStats(userId, limit + 1);

    const ids = rows.map((r) => r.counterparty);
    const [names, tags] = await Promise.all([
      this.profiles.displayNames(ids).catch((): Record<string, string> => ({})),
      this.profiles.tags(ids),
    ]);

    return limitedList(
      rows.map((r) => ({
        userId: r.counterparty,
        displayName: names[r.counterparty] ?? 'FinFusion user',
        tag: tags[r.counterparty] ?? null,
        lastAt: new Date(r.last_at).toISOString(),
        count: Number(r.count),
        direction: directionOf(r),
        favorite: false,
      })),
      limit,
    );
  }

  /**
   * Per-counterparty totals, newest first.
   *
   * Written as a CTE rather than a grouped `SELECT ... CASE`: the counterparty
   * is an *expression*, and Postgres requires the GROUP BY expression to match
   * the projected one textually. Naming it once in a subquery removes the
   * chance of the two drifting apart — which is exactly what happened when this
   * was first written with the query builder.
   */
  private async counterpartyStats(userId: string, limit?: number) {
    const limitClause = limit === undefined ? sql`` : sql` LIMIT ${limit}`;
    return (await this.db.execute(sql`
      WITH tx AS (
        SELECT
          CASE WHEN from_user_id = ${userId} THEN to_user_id ELSE from_user_id END AS counterparty,
          created_at,
          (from_user_id = ${userId}) AS outgoing
        FROM payments.payments
        WHERE (from_user_id = ${userId} OR to_user_id = ${userId})
          AND status = 'settled'
      )
      SELECT
        counterparty,
        MAX(created_at)                        AS last_at,
        COUNT(*)                               AS count,
        COUNT(*) FILTER (WHERE outgoing)       AS sent,
        COUNT(*) FILTER (WHERE NOT outgoing)   AS received
      FROM tx
      GROUP BY counterparty
      ORDER BY MAX(created_at) DESC${limitClause}
    `)) as unknown as Array<{
      // Raw SQL, so the keys arrive exactly as Postgres names them: `last_at`,
      // not `lastAt`. The query builder would have camel-cased them.
      counterparty: string;
      last_at: string;
      count: string;
      sent: string;
      received: string;
    }>;
  }

  /**
   * Starred contacts, from the address book in `user-profile`.
   *
   * Returned in the same `Counterparty` shape as recents so the recipient
   * picker renders one list type, not two. A favourite who has never been paid
   * has `lastAt: null` — which the UI can show as "no payments yet" rather than
   * inventing a date.
   */
  async favorites(userId: string, limit: number): Promise<Page<Counterparty>> {
    const contacts = await this.profiles.favoriteContacts(userId).catch(() => []);
    if (contacts.length === 0) return limitedList([], limit);

    /*
     * `limit + 1` contacts, so `meta.hasMore` is measured.
     *
     * Note the flag answers "were there more *contacts*", not "more resolvable
     * ones" — an unresolvable contact is dropped below, so a page can come back
     * shorter than the limit with `hasMore: true`. That is the honest answer:
     * there genuinely are more contacts, and raising the limit genuinely
     * surfaces more payable ones.
     */
    const resolved = await Promise.all(
      contacts.slice(0, limit + 1).map(async (c) => {
        const handle = c.tag ? `@${c.tag}` : (c.email ?? c.phone);
        if (!handle) return null;
        try {
          const r = await this.profiles.resolve(handle);
          return { contact: c, userId: r.userId, displayName: r.displayName, tag: r.tag };
        } catch {
          return null;
        }
      }),
    );

    const usable = resolved.filter((r): r is NonNullable<typeof r> => r !== null);
    if (usable.length === 0) return limitedList([], limit);

    const stats = await this.statsFor(
      userId,
      usable.map((u) => u.userId),
    );

    return limitedList(
      usable.map((u) => {
        const s = stats.get(u.userId);
        return {
          userId: u.userId,
          // The contact's own label wins: the user chose to save them as "Mum",
          // and overriding that with a legal name would be a worse answer.
          displayName: u.contact.name || u.displayName,
          tag: u.tag ?? u.contact.tag ?? null,
          lastAt: s?.lastAt ?? null,
          count: s?.count ?? 0,
          direction: s?.direction ?? null,
          favorite: true,
        };
      }),
      limit,
    );
  }

  private async statsFor(userId: string, counterpartyIds: string[]) {
    const out = new Map<
      string,
      { lastAt: string; count: number; direction: 'sent' | 'received' | 'both' }
    >();
    if (counterpartyIds.length === 0) return out;

    const wanted = new Set(counterpartyIds);
    for (const r of await this.counterpartyStats(userId)) {
      if (!wanted.has(r.counterparty)) continue;
      out.set(r.counterparty, {
        lastAt: new Date(r.last_at).toISOString(),
        count: Number(r.count),
        direction: directionOf(r),
      });
    }
    return out;
  }
}

/** `sent`/`received`/`both`, from the two filtered counts. */
function directionOf(r: { sent: string; received: string }): 'sent' | 'received' | 'both' {
  const sent = Number(r.sent);
  const received = Number(r.received);
  return sent > 0 && received > 0 ? 'both' : sent > 0 ? 'sent' : 'received';
}
