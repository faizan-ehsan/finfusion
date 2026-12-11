import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { and, eq, sql } from 'drizzle-orm';
import { ErrorCode } from '@finfusion/dto';
import { Topics, eventEnvelopeSchema, validateEvent } from '@finfusion/events';
import { MoneyClient } from '../../clients/money.client.js';
import { ProfileClient } from '../../clients/profile.client.js';
import { RiskService } from '../../policy/risk.service.js';
import { P2pService, type SendContext } from '../../p2p/p2p.service.js';
import { LinksService } from '../links.service.js';
import { mintLinkToken } from '../token.js';
import { linkPayments, outbox, paymentLinks } from '../../db/schema.js';
import {
  closePaymentsDb,
  fundFake,
  newUserId,
  paymentsMetrics,
  paymentsDb,
  startFakeMoney,
  startFakeProfile,
  type FakeMoney,
  type FakeProfile,
  type PaymentsDb,
} from '../../__tests__/integration/harness.js';

let db: PaymentsDb;
let money: FakeMoney;
let profile: FakeProfile;

function services() {
  const moneyClient = new MoneyClient();
  const profileClient = new ProfileClient();
  const metrics = paymentsMetrics();
  const risk = new RiskService(db, moneyClient, metrics);
  const p2p = new P2pService(db, moneyClient, profileClient, risk, metrics);
  return { links: new LinksService(db, moneyClient, profileClient, p2p, metrics) };
}

beforeAll(async () => {
  money = await startFakeMoney();
  profile = await startFakeProfile();
  db = await paymentsDb();

  process.env.MONEY_SERVICE_URL = money.url;
  process.env.USER_PROFILE_SERVICE_URL = profile.url;
  process.env.INTERNAL_API_KEY = 'dev-internal-key';
  process.env.LINK_TOKEN_SECRET = 'an-integration-test-secret-key';
  process.env.PUBLIC_WEB_URL = 'http://localhost:3000';
  process.env.LINK_GUEST_MAX_AMOUNT = '500';
  process.env.LINK_GUEST_MAX_PER_HOUR = '20';
  process.env.STEP_UP_USD_THRESHOLD = '1000000';
  process.env.VELOCITY_MAX_SENDS_PER_HOUR = '500';
  process.env.P2P_FEE_BPS = '0';
}, 60_000);

afterAll(async () => {
  await money.close();
  await profile.close();
  await closePaymentsDb();
});

beforeEach(() => {
  money.ledger.failNext.count = 0;
});

let seq = 0;
const key = (p: string) => `lk-${p}-${Date.now()}-${seq++}-${Math.random().toString(36).slice(2)}`;

function user(fund = 10_000_00n) {
  const id = newUserId();
  const tag = `l${Math.random().toString(36).slice(2, 10)}`;
  profile.handles.set(`@${tag}`, id);
  profile.names.set(id, `User ${tag}`);
  fundFake(money, id, 'USD', fund);
  return { id, tag, handle: `@${tag}` };
}

const ctx = (userId: string, over: Partial<SendContext> = {}): SendContext => ({
  userId,
  tier: 'tier2',
  hasStepUp: true,
  idempotencyKey: key('ctx'),
  ...over,
});

const payeeAvailable = (userId: string) =>
  money.ledger.balances.get(`LIABILITY:USER:${userId}:USD:AVAILABLE`) ?? 0n;

describe('Creating links', () => {
  it('creates a fixed-amount link with a shareable URL', async () => {
    const { links } = services();
    const me = user();

    const link = await links.create(me.id, key('fixed'), {
      asset: 'USD',
      amount: '25.00',
      title: 'Design work — March',
    });

    expect(link.amount).toBe('25.00');
    expect(link.reusable).toBe(false);
    expect(link.status).toBe('active');
    expect(link.url).toContain('/pay/');
    expect(link.url).toContain(link.token);
    expect(link.paidCount).toBe(0);
  });

  it('creates an open link where the payer chooses', async () => {
    const { links } = services();
    const me = user();
    const link = await links.create(me.id, key('open'), { asset: 'USD', reusable: true });
    // A tip jar and an invoice are the same object with and without an amount.
    expect(link.amount).toBeNull();
    expect(link.reusable).toBe(true);
  });

  it('replays an identical creation rather than making a second link', async () => {
    const { links } = services();
    const me = user();
    const k = key('idem');
    const first = await links.create(me.id, k, { asset: 'USD', amount: '5.00' });
    const second = await links.create(me.id, k, { asset: 'USD', amount: '5.00' });
    expect(second.linkId).toBe(first.linkId);

    const rows = await db.db
      .select()
      .from(paymentLinks)
      .where(and(eq(paymentLinks.payeeUserId, me.id), eq(paymentLinks.idempotencyKey, k)));
    expect(rows).toHaveLength(1);
  });

  it('does not store the token — there is nothing payable in the database', async () => {
    const { links } = services();
    const me = user();
    const link = await links.create(me.id, key('notoken'), { asset: 'USD', amount: '5.00' });

    const [row] = await db.db.select().from(paymentLinks).where(eq(paymentLinks.id, link.linkId));
    expect(JSON.stringify(row)).not.toContain(link.token);
  });
});

describe('The public view', () => {
  it('shows a visitor what the link is for, and who to', async () => {
    const { links } = services();
    const me = user();
    const link = await links.create(me.id, key('view'), {
      asset: 'USD',
      amount: '25.00',
      title: 'Invoice 42',
    });

    const view = await links.publicView(link.token);
    expect(view.amount).toBe('25.00');
    expect(view.title).toBe('Invoice 42');
    expect(view.payeeName).toBe(`User ${me.tag}`);
    expect(view.guestMaxAmount).toBe('500.00');
  });

  it('gives the same 404 for a forged token, an unknown link and a cancelled one', async () => {
    const { links } = services();
    const me = user();
    const link = await links.create(me.id, key('404'), { asset: 'USD', amount: '5.00' });

    // A visitor either can pay or cannot; which of the reasons applies is not
    // theirs to enumerate.
    await expect(links.publicView('forged.token')).rejects.toThrow(/not available/i);
    await expect(
      links.publicView(mintLinkToken(newUserId(), new Date(Date.now() + 60_000))),
    ).rejects.toThrow(/not available/i);

    await links.cancel(me.id, link.linkId);
    await expect(links.publicView(link.token)).rejects.toThrow(/not available/i);
  });

  it('refuses an expired link even though the row still says active', async () => {
    const { links } = services();
    const me = user();
    const link = await links.create(me.id, key('exp'), { asset: 'USD', amount: '5.00' });

    await db.db
      .update(paymentLinks)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(paymentLinks.id, link.linkId));

    // The token itself is still signed for the original expiry, so this is the
    // database check catching it, not the signature.
    await expect(links.publicView(link.token)).rejects.toThrow(/not available/i);
  });
});

describe('Guest checkout', () => {
  it('credits the payee from the guest clearing account', async () => {
    const { links } = services();
    const me = user();
    const before = payeeAvailable(me.id);
    const link = await links.create(me.id, key('guest'), { asset: 'USD', amount: '25.00' });

    const result = await links.pay(link.token, { guestName: 'Ayesha' }, { guest: true });
    expect(result.guest).toBe(true);
    expect(result.amount).toBe('25.00');

    expect(payeeAvailable(me.id) - before).toBe(25_00n);
    // S9: a guest has no wallet, so funds enter through the clearing account.
    expect(money.ledger.balances.get('ASSET:SYSTEM:CLEARING:GUEST:USD')).toBeLessThan(0n);
  });

  it('closes a one-time link and leaves a reusable one open', async () => {
    const { links } = services();
    const me = user();

    const once = await links.create(me.id, key('once'), { asset: 'USD', amount: '5.00' });
    await links.pay(once.token, {}, { guest: true });
    await expect(links.publicView(once.token)).rejects.toThrow(/not available/i);

    const many = await links.create(me.id, key('many'), {
      asset: 'USD',
      amount: '5.00',
      reusable: true,
    });
    await links.pay(many.token, {}, { guest: true });
    await links.pay(many.token, {}, { guest: true });
    const view = await links.ownerView(many.linkId, me.id);
    expect(view.status).toBe('active');
    expect(view.paidCount).toBe(2);
    expect(view.paidTotal).toBe('10.00');
  });

  it('replays a retry even though the one-time link it paid is now closed', async () => {
    const { links } = services();
    const me = user();
    const before = payeeAvailable(me.id);
    // One-time on purpose: paying it closes it, so a retry has to succeed
    // *after* the link stopped being payable. Checking payability before
    // idempotency would make the guarantee unreachable in exactly the case
    // where a double charge is most confusing.
    const link = await links.create(me.id, key('retry-once'), { asset: 'USD', amount: '9.00' });

    const first = await links.pay(link.token, {}, { guest: true });
    await expect(links.publicView(link.token)).rejects.toThrow(/not available/i);

    const retry = await links.pay(link.token, { paymentId: first.paymentId }, { guest: true });
    expect(retry.paymentId).toBe(first.paymentId);
    expect(payeeAvailable(me.id) - before).toBe(9_00n);
    expect(
      await db.db.select().from(linkPayments).where(eq(linkPayments.linkId, link.linkId)),
    ).toHaveLength(1);
  });

  it('replays a retried guest payment instead of charging twice', async () => {
    const { links } = services();
    const me = user();
    const before = payeeAvailable(me.id);
    const link = await links.create(me.id, key('retry'), {
      asset: 'USD',
      amount: '9.00',
      reusable: true,
    });

    const first = await links.pay(link.token, {}, { guest: true });
    // The client echoes back the id it was given — the guest equivalent of an
    // Idempotency-Key, since a guest has no account to scope one to.
    const retry = await links.pay(link.token, { paymentId: first.paymentId }, { guest: true });

    expect(retry.paymentId).toBe(first.paymentId);
    expect(payeeAvailable(me.id) - before).toBe(9_00n);
    const rows = await db.db
      .select()
      .from(linkPayments)
      .where(eq(linkPayments.linkId, link.linkId));
    expect(rows).toHaveLength(1);
  });

  it('caps a single guest payment', async () => {
    const { links } = services();
    const me = user();
    const link = await links.create(me.id, key('cap'), { asset: 'USD', reusable: true });

    // Guest checkout is the one path where value enters without a debit from an
    // existing account. Uncapped, it is a URL a stranger can mint balance with.
    await expect(
      links.pay(link.token, { amount: '5000.00' }, { guest: true }),
    ).rejects.toMatchObject({ code: ErrorCode.LIMIT_EXCEEDED });
  });

  it('rate-limits guest payments per link', async () => {
    process.env.LINK_GUEST_MAX_PER_HOUR = '3';
    try {
      const { links } = services();
      const me = user();
      const link = await links.create(me.id, key('rate'), {
        asset: 'USD',
        amount: '1.00',
        reusable: true,
      });

      for (let i = 0; i < 3; i++) await links.pay(link.token, {}, { guest: true });
      await expect(links.pay(link.token, {}, { guest: true })).rejects.toMatchObject({
        code: ErrorCode.RATE_LIMITED,
      });
    } finally {
      process.env.LINK_GUEST_MAX_PER_HOUR = '20';
    }
  });

  it('refuses to let a guest change a fixed amount', async () => {
    const { links } = services();
    const me = user();
    const link = await links.create(me.id, key('fixed-pay'), { asset: 'USD', amount: '25.00' });
    await expect(links.pay(link.token, { amount: '1.00' }, { guest: true })).rejects.toMatchObject({
      code: ErrorCode.VALIDATION_ERROR,
    });
  });

  it('requires an amount on an open link', async () => {
    const { links } = services();
    const me = user();
    const link = await links.create(me.id, key('open-pay'), { asset: 'USD' });
    await expect(links.pay(link.token, {}, { guest: true })).rejects.toMatchObject({
      code: ErrorCode.VALIDATION_ERROR,
    });

    const ok = await links.pay(link.token, { amount: '12.00' }, { guest: true });
    expect(ok.amount).toBe('12.00');
  });

  it('records a declared name without treating it as identity', async () => {
    const { links } = services();
    const me = user();
    const link = await links.create(me.id, key('name'), { asset: 'USD', amount: '3.00' });
    await links.pay(
      link.token,
      { guestName: 'Ayesha', guestEmail: 'ayesha@example.com' },
      { guest: true },
    );

    const paid = await links.payments(me.id, link.linkId);
    // Labelled `declaredName`, not `name` — nothing verified it.
    expect(paid.data[0]?.declaredName).toBe('Ayesha');
    expect(paid.data[0]?.guest).toBe(true);
    expect(paid.data[0]?.payerUserId).toBeNull();
  });
});

describe('Signed-in checkout', () => {
  it('moves money between two accounts, not through the clearing account', async () => {
    const { links } = services();
    const payee = user();
    const payer = user();
    const link = await links.create(payee.id, key('signed'), { asset: 'USD', amount: '40.00' });

    const payeeBefore = payeeAvailable(payee.id);
    const payerBefore = payeeAvailable(payer.id);
    const clearingBefore = money.ledger.balances.get('ASSET:SYSTEM:CLEARING:GUEST:USD') ?? 0n;

    const result = await links.pay(link.token, {}, { ctx: ctx(payer.id) });
    expect(result.guest).toBe(false);

    // S2, not S9: this is an ordinary transfer between two real accounts.
    expect(payeeAvailable(payee.id) - payeeBefore).toBe(40_00n);
    expect(payerBefore - payeeAvailable(payer.id)).toBe(40_00n);
    expect(money.ledger.balances.get('ASSET:SYSTEM:CLEARING:GUEST:USD') ?? 0n).toBe(clearingBefore);
  });

  it('refuses to let the owner pay their own link', async () => {
    const { links } = services();
    const me = user();
    const link = await links.create(me.id, key('self'), { asset: 'USD', amount: '5.00' });
    await expect(links.pay(link.token, {}, { ctx: ctx(me.id) })).rejects.toMatchObject({
      code: ErrorCode.VALIDATION_ERROR,
    });
  });

  it('applies the ordinary send guards — a payer with no funds fails', async () => {
    const { links } = services();
    const payee = user();
    const broke = user(1_00n);
    const link = await links.create(payee.id, key('poor'), { asset: 'USD', amount: '500.00' });

    await expect(links.pay(link.token, {}, { ctx: ctx(broke.id) })).rejects.toMatchObject({
      code: ErrorCode.INSUFFICIENT_FUNDS,
    });
    // Nothing was recorded against the link, so it is still payable.
    expect((await links.ownerView(link.linkId, payee.id)).paidCount).toBe(0);
  });
});

describe('Ownership', () => {
  it('hides a link and its payments from everyone but its owner', async () => {
    const { links } = services();
    const me = user();
    const stranger = user();
    const link = await links.create(me.id, key('own'), { asset: 'USD', amount: '5.00' });

    await expect(links.ownerView(link.linkId, stranger.id)).rejects.toThrow(/not found/i);
    await expect(links.payments(stranger.id, link.linkId)).rejects.toThrow(/not found/i);
    await expect(links.cancel(stranger.id, link.linkId)).rejects.toThrow(/not found/i);
  });

  it('pages the owner list properly', async () => {
    const { links } = services();
    const me = user();
    for (let i = 0; i < 3; i++) {
      await links.create(me.id, key(`page-${i}`), { asset: 'USD', amount: `${i + 1}.00` });
    }

    const first = await links.list(me.id, 2);
    expect(first.data).toHaveLength(2);
    expect(first.meta.hasMore).toBe(true);

    const second = await links.list(me.id, 2, first.meta.nextCursor!);
    const overlap = second.data.filter((l) => first.data.some((f) => f.linkId === l.linkId));
    expect(overlap).toHaveLength(0);
  });
});

describe('Events', () => {
  it('emits a contract-valid link.paid with an explicit null payer for a guest', async () => {
    const { links } = services();
    const me = user();
    const link = await links.create(me.id, key('event-guest'), { asset: 'USD', amount: '18.00' });
    await links.pay(link.token, {}, { guest: true });

    const rows = await db.db
      .select()
      .from(outbox)
      .where(
        and(
          eq(outbox.topic, Topics.pay.linkPaid),
          sql`${outbox.payload}->>'aggregateId' = ${link.linkId}`,
        ),
      );
    const mine = rows.filter(
      (r) => (r.payload as { aggregateId?: string }).aggregateId === link.linkId,
    );
    expect(mine).toHaveLength(1);

    const envelope = eventEnvelopeSchema.parse(mine[0].payload);
    const check = validateEvent(Topics.pay.linkPaid, mine[0].payload);
    expect(check.ok, JSON.stringify(check)).toBe(true);

    const payload = envelope.payload as { guest: boolean; payerUserId: string | null };
    expect(payload.guest).toBe(true);
    // Explicitly null, not absent — the contract distinguishes "no payer" from
    // "payer unknown", and a guest is the former.
    expect(payload.payerUserId).toBeNull();
    expect(Object.hasOwn(payload, 'payerUserId')).toBe(true);
  });

  it('names the payer when they were signed in', async () => {
    const { links } = services();
    const payee = user();
    const payer = user();
    const link = await links.create(payee.id, key('event-user'), { asset: 'USD', amount: '7.00' });
    await links.pay(link.token, {}, { ctx: ctx(payer.id) });

    const rows = await db.db
      .select()
      .from(outbox)
      .where(
        and(
          eq(outbox.topic, Topics.pay.linkPaid),
          sql`${outbox.payload}->>'aggregateId' = ${link.linkId}`,
        ),
      );
    const mine = rows.find(
      (r) => (r.payload as { aggregateId?: string }).aggregateId === link.linkId,
    );
    const payload = (mine!.payload as { payload: { guest: boolean; payerUserId: string | null } })
      .payload;
    expect(payload.guest).toBe(false);
    expect(payload.payerUserId).toBe(payer.id);
  });
});
