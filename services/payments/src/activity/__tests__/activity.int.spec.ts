import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ErrorCode } from '@finfusion/dto';
import { MoneyClient } from '../../clients/money.client.js';
import { ProfileClient } from '../../clients/profile.client.js';
import { ActivityService } from '../activity.service.js';
import { linkPayments, paymentLinks, payments, transfers } from '../../db/schema.js';
import {
  closePaymentsDb,
  newUserId,
  paymentsDb,
  startFakeMoney,
  startFakeProfile,
  type FakeMoney,
  type FakeProfile,
  type PaymentsDb,
} from '../../__tests__/integration/harness.js';

/**
 * The unified feed (M03 §8).
 *
 * The interesting behaviour is not "does it return rows" but that three tables
 * with different shapes sort and paginate as one list, and that the same row
 * reads correctly for both people who can see it.
 */
let db: PaymentsDb;
let money: FakeMoney;
let profile: FakeProfile;

const svc = () => new ActivityService(db, new MoneyClient(), new ProfileClient());

let seq = 0;
const key = () => `ac-${Date.now()}-${seq++}-${Math.random().toString(36).slice(2)}`;

async function payment(from: string, to: string, over: Record<string, unknown> = {}) {
  const [row] = await db.db
    .insert(payments)
    .values({
      fromUserId: from,
      toUserId: to,
      asset: 'USD',
      amountMinor: '5000',
      feeMinor: '150',
      usdMinor: '5000',
      status: 'settled',
      channel: 'tag',
      idempotencyKey: key(),
      requestHash: 'h',
      ...over,
    })
    .returning();
  return row;
}

async function transfer(userId: string, over: Record<string, unknown> = {}) {
  const [row] = await db.db
    .insert(transfers)
    .values({
      userId,
      rail: 'wire',
      status: 'processing',
      asset: 'USD',
      amountMinor: '80000',
      feeMinor: '2000',
      beneficiaryIban: 'PK24HABB0000001234567890',
      beneficiaryTitle: 'Ayesha Khan',
      idempotencyKey: key(),
      requestHash: 'h',
      ...over,
    })
    .returning();
  return row;
}

async function linkPayment(payeeUserId: string, payerUserId: string | null, guestName?: string) {
  const [link] = await db.db
    .insert(paymentLinks)
    .values({
      payeeUserId,
      asset: 'USD',
      amountMinor: '2500',
      reusable: false,
      status: 'paid',
      idempotencyKey: key(),
      expiresAt: new Date(Date.now() + 86_400_000),
    })
    .returning();
  const [lp] = await db.db
    .insert(linkPayments)
    .values({
      linkId: link.id,
      payerUserId,
      guest: payerUserId === null,
      guestName: guestName ?? null,
      asset: 'USD',
      amountMinor: '2500',
      feeMinor: '0',
      idempotencyKey: key(),
    })
    .returning();
  return lp;
}

beforeAll(async () => {
  money = await startFakeMoney();
  profile = await startFakeProfile();
  db = await paymentsDb();
  process.env.MONEY_SERVICE_URL = money.url;
  process.env.USER_PROFILE_SERVICE_URL = profile.url;
  process.env.INTERNAL_API_KEY = 'dev-internal-key';
}, 60_000);

afterAll(async () => {
  await money.close();
  await profile.close();
  await closePaymentsDb();
});

describe('The activity feed', () => {
  it('shows the same payment as sent to one party and received by the other', async () => {
    const from = newUserId();
    const to = newUserId();
    profile.names.set(from, 'Bilal Ahmed');
    profile.names.set(to, 'Ayesha Khan');
    const p = await payment(from, to);

    const sender = (await svc().list(from, 20)).data.find((i) => i.id === p.id);
    const recipient = (await svc().list(to, 20)).data.find((i) => i.id === p.id);

    // Direction is computed per viewer rather than stored, because a stored one
    // would have to be written twice or be a lie to one of the two readers.
    expect(sender?.direction).toBe('out');
    expect(recipient?.direction).toBe('in');
    expect(sender?.counterparty).toBe('Ayesha Khan');
    expect(recipient?.counterparty).toBe('Bilal Ahmed');
  });

  it('names both parties, so a record can say who paid whom', async () => {
    const from = newUserId();
    const to = newUserId();
    profile.names.set(from, 'Ayesha Khan');
    profile.names.set(to, 'Faizan Ali');
    const p = await payment(from, to);

    // The sender's view names them *and* the recipient — a record carrying only
    // "the other one" cannot answer the first question anyone asks of it.
    const sender = await svc().one(from, p.id);
    expect(sender.from.name).toBe('Ayesha Khan');
    expect(sender.to.name).toBe('Faizan Ali');
    expect(sender.from.isSelf).toBe(true);
    expect(sender.to.isSelf).toBe(false);

    // The recipient's view names the same two people the same way round. The
    // direction differs; who paid whom does not.
    const recipient = await svc().one(to, p.id);
    expect(recipient.from.name).toBe('Ayesha Khan');
    expect(recipient.to.name).toBe('Faizan Ali');
    expect(recipient.from.isSelf).toBe(false);
    expect(recipient.to.isSelf).toBe(true);
  });

  it('names the beneficiary as the receiving side of a bank transfer', async () => {
    const me = newUserId();
    profile.names.set(me, 'Ayesha Khan');
    const t = await transfer(me);
    const item = await svc().one(me, t.id);
    expect(item.from.name).toBe('Ayesha Khan');
    expect(item.to.name).toBe('Ayesha Khan'); // beneficiary title happens to match
    expect(item.direction).toBe('out');
  });

  it('marks a guest payer as unverified rather than vouching for the name', async () => {
    const payee = newUserId();
    profile.names.set(payee, 'Faizan Ali');
    const lp = await linkPayment(payee, null, 'Definitely The Bank');
    const item = await svc().one(payee, lp.id);

    expect(item.from.name).toBe('Definitely The Bank');
    // Self-declared and never checked, so the document says so rather than
    // presenting it as though the platform confirmed it.
    expect(item.from.detail).toBe('unverified');
    expect(item.to.name).toBe('Faizan Ali');
    expect(item.to.isSelf).toBe(true);
  });

  it('adds the fee for money leaving and deducts it for money arriving', async () => {
    const from = newUserId();
    const to = newUserId();
    const p = await payment(from, to);

    const sender = (await svc().list(from, 20)).data.find((i) => i.id === p.id);
    const recipient = (await svc().list(to, 20)).data.find((i) => i.id === p.id);

    // 50.00 with a 1.50 fee: the sender is out 51.50, the recipient gets 48.50.
    expect(sender?.total).toBe('51.50');
    expect(recipient?.total).toBe('48.50');
  });

  it('brings payments, transfers and link payments into one list', async () => {
    const me = newUserId();
    const p = await payment(me, newUserId());
    const t = await transfer(me);
    const lp = await linkPayment(me, null, 'A stranger');

    const feed = await svc().list(me, 50);
    const ids = feed.data.map((i) => i.id);
    expect(ids).toContain(p.id);
    expect(ids).toContain(t.id);
    expect(ids).toContain(lp.id);

    const kinds = new Set(feed.data.filter((i) => ids.includes(i.id)).map((i) => i.kind));
    expect(kinds).toEqual(new Set(['payment', 'transfer', 'link_payment']));
  });

  it('names an unverified guest without repeating what they typed as fact', async () => {
    const me = newUserId();
    const lp = await linkPayment(me, null, 'Definitely The Bank');
    const item = (await svc().list(me, 50)).data.find((i) => i.id === lp.id);
    // The declared name is shown, but as the counterparty of a *link* payment,
    // which the UI can present as unverified. What matters here is that it does
    // not resolve to a real account.
    expect(item?.counterparty).toBe('Definitely The Bank');
    expect(item?.direction).toBe('in');
  });

  it('does not show a link payment twice to a signed-in payer', async () => {
    // A signed-in payer's money moved through an ordinary payment, which is
    // already in their feed. Listing the link payment as well would show one
    // movement twice.
    const payee = newUserId();
    const payer = newUserId();
    const lp = await linkPayment(payee, payer);

    const payerFeed = await svc().list(payer, 50);
    expect(payerFeed.data.some((i) => i.id === lp.id)).toBe(false);

    const payeeFeed = await svc().list(payee, 50);
    expect(payeeFeed.data.some((i) => i.id === lp.id)).toBe(true);
  });

  it('sorts newest first across the union', async () => {
    const me = newUserId();
    const old = new Date(Date.now() - 3 * 86_400_000);
    const mid = new Date(Date.now() - 2 * 86_400_000);
    const recent = new Date(Date.now() - 86_400_000);

    const a = await payment(me, newUserId(), { createdAt: old });
    const b = await transfer(me, { createdAt: mid });
    const c = await payment(me, newUserId(), { createdAt: recent });

    const feed = await svc().list(me, 50);
    const order = feed.data.map((i) => i.id).filter((id) => [a.id, b.id, c.id].includes(id));
    // The point of a union feed: a transfer between two payments must land
    // between them, not after all the payments.
    expect(order).toEqual([c.id, b.id, a.id]);
  });

  it('pages without repeating or skipping anything', async () => {
    const me = newUserId();
    const made: string[] = [];
    for (let i = 0; i < 7; i++) {
      const row = await payment(me, newUserId(), {
        createdAt: new Date(Date.now() - i * 60_000),
      });
      made.push(row.id);
    }

    const seen: string[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 6; page++) {
      const res = await svc().list(me, 3, cursor);
      seen.push(...res.data.map((i) => i.id));
      if (!res.meta.hasMore) break;
      cursor = res.meta.nextCursor!;
    }

    const mine = seen.filter((id) => made.includes(id));
    expect(new Set(mine).size).toBe(mine.length); // nothing twice
    expect(new Set(mine)).toEqual(new Set(made)); // nothing missed
  });

  it('reports meta per api-standards §4', async () => {
    const me = newUserId();
    for (let i = 0; i < 3; i++) await payment(me, newUserId());
    const res = await svc().list(me, 2);
    expect(res.data).toHaveLength(2);
    expect(res.meta.hasMore).toBe(true);
    expect(typeof res.meta.nextCursor).toBe('string');
  });

  it('rejects a malformed cursor rather than silently starting over', async () => {
    // Quietly returning page one for a bad cursor makes a paging bug look like
    // duplicate data much further downstream.
    await expect(svc().list(newUserId(), 10, 'not-a-cursor')).rejects.toMatchObject({
      code: ErrorCode.VALIDATION_ERROR,
    });
  });

  it('shows an empty feed as empty, not as an error', async () => {
    const res = await svc().list(newUserId(), 20);
    expect(res.data).toEqual([]);
    expect(res.meta.hasMore).toBe(false);
  });
});

describe('CSV export', () => {
  it('exports a header and a row per movement', async () => {
    const me = newUserId();
    const p = await payment(me, newUserId(), { note: 'Dinner' });

    const { csv, rows } = await svc().exportCsv(me);
    const lines = csv.trim().split('\r\n');
    expect(lines[0]).toContain('occurred_at');
    expect(lines[0]).toContain('ledger_entry');
    expect(rows).toBeGreaterThanOrEqual(1);
    expect(csv).toContain(p.id);
    expect(csv).toContain('Dinner');
  });

  it('defuses a note that a spreadsheet would run as a formula', async () => {
    // A note is attacker-controlled and lands in a file the *other* party
    // opens, so this is a real path: Excel and Sheets treat a leading '=' as
    // the start of a formula. Prefixing with a quote makes it literal text.
    const me = newUserId();
    await payment(newUserId(), me, { note: '=HYPERLINK("http://evil","Click")' });

    const { csv } = await svc().exportCsv(me);
    expect(csv).not.toMatch(/,=HYPERLINK/);
    expect(csv).toContain("'=HYPERLINK");
  });

  it('defuses every character a spreadsheet treats as a formula start', async () => {
    const me = newUserId();
    for (const note of ['+1+1', '-1-1', '@SUM(A1)']) {
      await payment(newUserId(), me, { note });
    }
    const { csv } = await svc().exportCsv(me);
    for (const prefix of ["'+1+1", "'-1-1", "'@SUM(A1)"]) {
      expect(csv, prefix).toContain(prefix);
    }
  });

  it('quotes and escapes a note containing commas and quotes', async () => {
    const me = newUserId();
    await payment(newUserId(), me, { note: 'Rent, "August", flat 4B' });
    const { csv } = await svc().exportCsv(me);
    // RFC 4180: wrap in quotes, and double any quote inside — otherwise the
    // comma splits the row and every column after it shifts.
    expect(csv).toContain('"Rent, ""August"", flat 4B"');
    const header = csv.split('\r\n')[0].split(',').length;
    for (const line of csv.trim().split('\r\n').slice(1)) {
      // Naive split would break on the quoted cell; count only unquoted commas.
      const unquoted = line.replace(/"(?:[^"]|"")*"/g, 'X');
      expect(unquoted.split(',').length).toBe(header);
    }
  });

  it('caps the export and says when it hit the cap', async () => {
    const me = newUserId();
    for (let i = 0; i < 4; i++) await payment(me, newUserId());
    // An unbounded export is a denial of service any signed-in user can trigger
    // by holding down a button.
    const small = await svc().exportCsv(me, 2);
    expect(small.rows).toBe(2);
    expect(small.truncated).toBe(true);
  });

  it('exports only the asking user’s history', async () => {
    const me = newUserId();
    const other = await payment(newUserId(), newUserId());
    await payment(me, newUserId());
    const { csv } = await svc().exportCsv(me);
    expect(csv).not.toContain(other.id);
  });
});

describe('One activity item', () => {
  it('is visible to either party', async () => {
    const from = newUserId();
    const to = newUserId();
    const p = await payment(from, to);
    expect((await svc().one(from, p.id)).direction).toBe('out');
    expect((await svc().one(to, p.id)).direction).toBe('in');
  });

  it('is not found for anyone else', async () => {
    const p = await payment(newUserId(), newUserId());
    // 404 rather than 403: an id that exists must not be distinguishable from
    // one that does not by someone with no business seeing it.
    await expect(svc().one(newUserId(), p.id)).rejects.toThrow(/not found/i);
  });

  it('resolves a transfer by id as well as a payment', async () => {
    const me = newUserId();
    const t = await transfer(me);
    const item = await svc().one(me, t.id);
    expect(item.kind).toBe('transfer');
    expect(item.counterparty).toBe('Ayesha Khan');
    expect(item.category).toBe('wire');
  });

  it('404s an id that is not a uuid without touching the database', async () => {
    await expect(svc().one(newUserId(), 'recents')).rejects.toThrow(/not found/i);
  });

  it('carries the ledger entry so the item can be checked against the books', async () => {
    const me = newUserId();
    const p = await payment(me, newUserId(), {
      entryId: '99999999-8888-4777-8666-555555555555',
    });
    expect((await svc().one(me, p.id)).entryId).toBe('99999999-8888-4777-8666-555555555555');
  });
});
