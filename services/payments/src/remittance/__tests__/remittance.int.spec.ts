import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { and, eq, sql } from 'drizzle-orm';
import { ErrorCode } from '@finfusion/dto';
import { Topics, validateEvent } from '@finfusion/events';
import { MoneyClient } from '../../clients/money.client.js';
import { ProfileClient } from '../../clients/profile.client.js';
import { ActivityService } from '../../activity/activity.service.js';
import { RiskService } from '../../policy/risk.service.js';
import { RemittanceGateway } from '../remittance.gateway.js';
import { RemittanceService } from '../remittance.service.js';
import { outbox, remittanceEvents, remittances } from '../../db/schema.js';
import {
  closePaymentsDb,
  fakeBalance,
  fundFake,
  newUserId,
  paymentsDb,
  paymentsMetrics,
  startFakeMoney,
  startFakeProfile,
  type FakeMoney,
  type FakeProfile,
  type PaymentsDb,
} from '../../__tests__/integration/harness.js';

/**
 * The corridor, end to end, against real Postgres and a real ledger model.
 *
 * The unit spec next door proves the arithmetic. This one proves the things
 * arithmetic cannot: that the gross is actually held, that a refund returns the
 * fee too, that a delivered transfer posted both legs, and that the append-only
 * timeline says what happened.
 */

let db: PaymentsDb;
let money: FakeMoney;
let profile: FakeProfile;
let svc: RemittanceService;
let activity: ActivityService;
const gateway = new RemittanceGateway();

beforeAll(async () => {
  money = await startFakeMoney();
  profile = await startFakeProfile();
  db = await paymentsDb();

  process.env.MONEY_SERVICE_URL = money.url;
  process.env.USER_PROFILE_SERVICE_URL = profile.url;
  process.env.INTERNAL_API_KEY = 'dev-internal-key';
  process.env.STEP_UP_USD_THRESHOLD = '100000000';
  process.env.VELOCITY_MAX_SENDS_PER_HOUR = '500';

  // GBP ≈ $1.27, PKR ≈ $0.0036. Set explicitly rather than left at the
  // harness default of $1.00: a corridor where both sides are worth a dollar
  // would give a mid rate of exactly 100 and hide any error in the
  // triangulation that a real pair would expose.
  money.ledger.usdRates.set('GBP', 127_000_000n); // cents per million GBP
  money.ledger.usdRates.set('PKR', 360_000n); // cents per million PKR

  const moneyClient = new MoneyClient();
  const metrics = paymentsMetrics();
  svc = new RemittanceService(
    db,
    gateway,
    moneyClient,
    new ProfileClient(),
    new RiskService(db, moneyClient, metrics),
    metrics,
  );
  activity = new ActivityService(db, new MoneyClient(), new ProfileClient());
}, 60_000);

afterAll(async () => {
  await money.close();
  await profile.close();
  await closePaymentsDb();
});

let n = 0;
const key = () => `rm-${Date.now()}-${n++}-${Math.random().toString(36).slice(2)}`;

function sender(fund = 100_000_00n): string {
  const id = newUserId();
  fundFake(money, id, 'GBP', fund);
  return id;
}

const ctx = (id: string) => ({
  userId: id,
  tier: 'tier2',
  hasStepUp: true,
  idempotencyKey: key(),
});

/** Quotes GB-PK for `amount` and returns the option for `delivery`. */
/**
 * `delivery` is annotated rather than inferred. Written as
 * `delivery = 'cash_pickup' as const` the parameter's *type* became the literal
 * `'cash_pickup'`, so the two call sites that pass `'wallet'` were type errors —
 * invisible while `__tests__` was outside typecheck, and misleading to anyone
 * reading the signature.
 */
async function quoteFor(
  userId: string,
  amount: string,
  delivery: 'cash_pickup' | 'wallet' | 'bank' = 'cash_pickup',
) {
  const q = await svc.quote(userId, { corridorId: 'GB-PK', sendAmount: amount });
  const option = q.options.find((o) => o.delivery === delivery);
  expect(option, `no ${delivery} option`).toBeDefined();
  return option!;
}

/** Funds a transfer to a recipient whose name may carry a trigger. */
async function send(userId: string, amount: string, recipientName = 'Ayesha Khan') {
  const option = await quoteFor(userId, amount);
  return svc.create(ctx(userId), {
    quoteId: option.quoteId,
    recipientName,
    recipientDetail: '+923001234567',
  });
}

/** Runs the machine until nothing more moves, or the budget is spent. */
async function drain(ticks = 12): Promise<void> {
  for (let i = 0; i < ticks; i++) {
    // Each pass claims anything whose due time has arrived. Retries schedule
    // themselves into the future, so the clock is pushed back to let a backoff
    // elapse without the test sleeping for it.
    await db.db.execute(
      sql`UPDATE payments.remittances SET next_advance_at = now() - interval '1 second'
           WHERE next_advance_at IS NOT NULL`,
    );
    const { advanced } = await svc.advanceDue();
    if (!advanced) return;
  }
}

// ---------------------------------------------------------------------------

describe('quoting', () => {
  it('prices every delivery method so the comparison table has something to compare', async () => {
    const q = await svc.quote(sender(), { corridorId: 'GB-PK', sendAmount: '100.00' });
    expect(q.options).toHaveLength(3);
    expect(q.options.map((o) => o.delivery).sort()).toEqual(['bank', 'cash_pickup', 'wallet']);
    // Each option is separately fundable, or the comparison is decorative.
    expect(new Set(q.options.map((o) => o.quoteId)).size).toBe(3);
  });

  it('shows the market rate beside ours', async () => {
    // The transparency claim, as an assertion. A quote that reported only the
    // rate charged would pass every other test in this file.
    const o = await quoteFor(sender(), '100.00');
    expect(Number(o.midRate)).toBeGreaterThan(Number(o.rate));
    expect(o.spreadBps).toBeGreaterThan(0);
  });

  it('triangulates a real pair rather than assuming parity', async () => {
    // GBP≈$1.27 and PKR≈$0.0036 give roughly 352 PKR per GBP. Asserted as a
    // range because the exact figure is the fake's, not a fact — but an order
    // of magnitude wrong here means the USD triangulation is inverted, which
    // arithmetic-only tests cannot catch.
    const o = await quoteFor(sender(), '100.00');
    expect(Number(o.midRate)).toBeGreaterThan(300);
    expect(Number(o.midRate)).toBeLessThan(400);
  });

  it('refuses an amount outside the corridor', async () => {
    const u = sender();
    await expect(svc.quote(u, { corridorId: 'GB-PK', sendAmount: '1.00' })).rejects.toMatchObject({
      code: ErrorCode.VALIDATION_ERROR,
    });
    await expect(
      svc.quote(u, { corridorId: 'GB-PK', sendAmount: '99999.00' }),
    ).rejects.toMatchObject({ code: ErrorCode.VALIDATION_ERROR });
  });

  it('emits one quoted event for a request, not one per option', async () => {
    const u = sender();
    await svc.quote(u, { corridorId: 'GB-PK', sendAmount: '100.00' });
    const rows = await db.db
      .select()
      .from(outbox)
      .where(
        and(eq(outbox.topic, Topics.remittance.quoted), sql`${outbox.payload}->>'actor' = ${u}`),
      );
    const mine = rows.filter((r) => (r.payload as { actor?: string }).actor === u);
    expect(mine).toHaveLength(1);
    expect(validateEvent(Topics.remittance.quoted, mine[0].payload)).toEqual({ ok: true });
  });
});

describe('funding', () => {
  it('holds the gross — amount and fee — before anything is sent', async () => {
    const u = sender();
    const before = fakeBalance(money, u, 'GBP');
    const r = await send(u, '100.00');

    const available = fakeBalance(money, u, 'GBP');
    const moved = before - available;
    // The fee is held with the amount. Reserving only the amount would leave
    // the fee spendable and a refund short by exactly the fee.
    expect(moved).toBe(100_00n + BigInt(Math.round(Number(r.fee) * 100)));
    expect(r.status).toBe('funded');
  });

  it('returns the same transfer for a replayed idempotency key', async () => {
    const u = sender();
    const o = await quoteFor(u, '50.00');
    const c = ctx(u);
    const body = {
      quoteId: o.quoteId,
      recipientName: 'Ayesha Khan',
      recipientDetail: '+923001234567',
    };

    const first = await svc.create(c, body);
    const second = await svc.create(c, body);
    expect(second.id).toBe(first.id);

    const rows = await db.db.select().from(remittances).where(eq(remittances.userId, u));
    expect(rows).toHaveLength(1);
  });

  it('refuses to fund one quote twice', async () => {
    // A quote is a price for *a* transfer. Funding it twice under different
    // keys would honour one price for two — the unique index says so, and this
    // is the message a client gets instead of a 500.
    const u = sender();
    const o = await quoteFor(u, '50.00');
    const body = {
      quoteId: o.quoteId,
      recipientName: 'Ayesha Khan',
      recipientDetail: '+923001234567',
    };

    await svc.create(ctx(u), body);
    await expect(svc.create(ctx(u), body)).rejects.toMatchObject({ code: ErrorCode.CONFLICT });
  });

  it('refuses an expired quote rather than repricing it', async () => {
    const u = sender();
    const o = await quoteFor(u, '50.00');
    await db.db.execute(
      sql`UPDATE payments.remittance_quotes SET expires_at = now() - interval '1 minute'
           WHERE id = ${o.quoteId}::uuid`,
    );

    await expect(
      svc.create(ctx(u), {
        quoteId: o.quoteId,
        recipientName: 'Ayesha Khan',
        recipientDetail: '+923001234567',
      }),
    ).rejects.toMatchObject({ code: ErrorCode.QUOTE_EXPIRED });
  });

  it('will not fund somebody else’s quote', async () => {
    const owner = sender();
    const stranger = sender();
    const o = await quoteFor(owner, '50.00');
    await expect(
      svc.create(ctx(stranger), {
        quoteId: o.quoteId,
        recipientName: 'Ayesha Khan',
        recipientDetail: '+923001234567',
      }),
    ).rejects.toThrow(/not found/i);
  });

  it('refuses when the wallet cannot cover the gross', async () => {
    const u = sender(10_00n); // £10 against a £50 send
    await expect(send(u, '50.00')).rejects.toMatchObject({
      code: ErrorCode.INSUFFICIENT_FUNDS,
    });
    const [row] = await db.db.select().from(remittances).where(eq(remittances.userId, u));
    expect(row?.status).toBe('failed');
  });
});

describe('delivery', () => {
  it('delivers, posting one entry per currency', async () => {
    const u = sender();
    const r = await send(u, '100.00');
    await drain();

    const view = await svc.get(u, r.id);
    expect(view.status).toBe('delivered');

    const [row] = await db.db.select().from(remittances).where(eq(remittances.id, r.id));
    // Two legs, because I1 is per-asset and neither could balance across a pair.
    expect(row.outEntryId).toBeTruthy();
    expect(row.inEntryId).toBeTruthy();
    expect(row.outEntryId).not.toBe(row.inEntryId);
    expect(row.partnerRef).toBeTruthy();
  });

  it('walks the corridor’s own stages, not just the enum', async () => {
    const u = sender();
    const r = await send(u, '100.00');
    await drain();

    const view = await svc.get(u, r.id);
    const stages = view.timeline.map((t) => t.stage);
    // "Ready for collection" is what a cash-pickup sender needs to read.
    // `delivered` alone would be true and useless.
    expect(stages).toContain('Funded');
    expect(stages.at(-1)).toBe('Ready for collection');
    expect(view.stages.length).toBeGreaterThan(2);
  });

  it('keeps the timeline append-only', async () => {
    const u = sender();
    const r = await send(u, '100.00');
    await expect(
      db.db.execute(
        sql`UPDATE payments.remittance_events SET stage = 'tampered' WHERE remittance_id = ${r.id}::uuid`,
      ),
    ).rejects.toThrow();
  });

  it('credits a FinFusion recipient’s wallet on a wallet delivery', async () => {
    const u = sender();
    const recipient = newUserId();
    profile.handles.set('@ayesha', recipient);
    profile.names.set(recipient, 'Ayesha Khan');

    const o = await quoteFor(u, '100.00', 'wallet');
    const r = await svc.create(ctx(u), {
      quoteId: o.quoteId,
      recipientName: 'Ayesha Khan',
      recipientDetail: '@ayesha',
    });
    await drain();

    expect((await svc.get(u, r.id)).status).toBe('delivered');
    // The money landed in a wallet, not in a payable to a delivery partner.
    expect(fakeBalance(money, recipient, 'PKR')).toBeGreaterThan(0n);
  });
});

describe('compliance', () => {
  it('stops on a hold and waits for a person', async () => {
    const u = sender();
    const r = await send(u, '100.00', 'REVIEW Khan');
    await drain();

    const view = await svc.get(u, r.id);
    expect(view.status).toBe('compliance_hold');
    expect(view.complianceReason).toBeTruthy();

    // And stays there. A hold that a background job eventually shrugs off would
    // not be a control.
    await drain();
    expect((await svc.get(u, r.id)).status).toBe('compliance_hold');
  });

  it('holds on value alone, without a magic name', async () => {
    // £900 ≈ $1,143, over the $1,000 threshold.
    const u = sender();
    const r = await send(u, '900.00');
    await drain();
    expect((await svc.get(u, r.id)).status).toBe('compliance_hold');
  });

  it('releases into the corridor when an operator clears it', async () => {
    const u = sender();
    const r = await send(u, '100.00', 'REVIEW Khan');
    await drain();

    await svc.decideHold(r.id, { decision: 'release', note: 'Documents verified' });
    await drain();
    expect((await svc.get(u, r.id)).status).toBe('delivered');
  });

  it('refunds in full when an operator rejects it', async () => {
    const u = sender();
    const before = fakeBalance(money, u, 'GBP');
    const r = await send(u, '100.00', 'REVIEW Khan');
    await drain();

    await svc.decideHold(r.id, { decision: 'reject', note: 'Could not verify' });
    expect((await svc.get(u, r.id)).status).toBe('refunded');
    // Everything back, fee included.
    expect(fakeBalance(money, u, 'GBP')).toBe(before);
  });

  it('refuses a decision on a transfer that is not held', async () => {
    const u = sender();
    const r = await send(u, '100.00');
    await expect(svc.decideHold(r.id, { decision: 'release' })).rejects.toMatchObject({
      code: ErrorCode.CONFLICT,
    });
  });
});

describe('when the corridor does not cooperate', () => {
  it('refunds the gross when the partner rejects', async () => {
    const u = sender();
    const before = fakeBalance(money, u, 'GBP');
    const r = await send(u, '100.00', 'REJECT Ltd');
    await drain();

    const view = await svc.get(u, r.id);
    expect(view.status).toBe('refunded');
    expect(view.failureReason).toBeTruthy();
    // The fee buys delivery. Keeping it when nothing was delivered is
    // defensible in a spreadsheet and indefensible to the sender.
    expect(fakeBalance(money, u, 'GBP')).toBe(before);
  });

  it('retries an unreachable partner before giving up', async () => {
    const u = sender();
    const r = await send(u, '100.00', 'DELAY Khan');

    // One pass: it should still be trying, not refunded.
    await db.db.execute(
      sql`UPDATE payments.remittances SET next_advance_at = now() - interval '1 second' WHERE id = ${r.id}::uuid`,
    );
    await svc.advanceDue(); // funded -> processing
    await db.db.execute(
      sql`UPDATE payments.remittances SET next_advance_at = now() - interval '1 second' WHERE id = ${r.id}::uuid`,
    );
    await svc.advanceDue(); // first attempt fails
    const [mid] = await db.db.select().from(remittances).where(eq(remittances.id, r.id));
    expect(mid.status).toBe('processing');
    expect(mid.attempts).toBeGreaterThan(0);

    // And eventually gives up rather than holding the money forever.
    await drain();
    expect((await svc.get(u, r.id)).status).toBe('refunded');
  });

  it('records why, in the timeline, for a person to read', async () => {
    const u = sender();
    const r = await send(u, '100.00', 'REJECT Ltd');
    await drain();

    const view = await svc.get(u, r.id);
    const last = view.timeline.at(-1)!;
    expect(last.status).toBe('refunded');
    expect(last.reason).toBeTruthy();
  });
});

describe('limits and the feed', () => {
  it('counts a funded transfer against the daily allowance', async () => {
    // ADR-010. A remittance that did not count would let somebody exhaust a
    // tier limit on P2P and still send abroad, which is the exact gap 0009 was
    // written to close.
    const u = sender();
    await send(u, '100.00');

    const rows = await db.db.execute<{ total: string }>(sql`
      SELECT COALESCE(SUM(usd_minor), 0)::text AS total
        FROM payments.outbound_usd WHERE user_id = ${u}
    `);
    expect(BigInt(rows[0].total)).toBeGreaterThan(0n);
  });

  it('stops counting one that was refunded', async () => {
    const u = sender();
    await send(u, '100.00', 'REJECT Ltd');
    await drain();

    const rows = await db.db.execute<{ total: string }>(sql`
      SELECT COALESCE(SUM(usd_minor), 0)::text AS total
        FROM payments.outbound_usd WHERE user_id = ${u}
    `);
    expect(rows[0].total).toBe('0');
  });

  it('shows an in-flight transfer in the feed, not only a finished one', async () => {
    // Money that has left the wallet must be visible. A feed that waits for
    // delivery shows a balance that dropped for no stated reason.
    const u = sender();
    const r = await send(u, '100.00', 'REVIEW Khan');
    await drain();

    const feed = await activity.list(u, 20);
    const item = feed.data.find((i) => i.id === r.id);
    expect(item, 'held transfer missing from the feed').toBeDefined();
    expect(item!.kind).toBe('remittance');
    expect(item!.direction).toBe('out');
    // In the send currency: a PKR figure in a column of GBP is unreadable.
    expect(item!.asset).toBe('GBP');
  });

  it('resolves a single delivered transfer, which is what a receipt is built from', async () => {
    /*
     * `list()` and `one()` are separate queries over the same tables, and P4.6
     * extended only the first. Everything passed — the feed showed the transfer
     * and the tests said so — while `GET /activity/:id/receipt` returned 404,
     * because `ReceiptsService.fetch` starts by calling `one()`. The live walk
     * found it; nothing in the suite could have.
     */
    const u = sender();
    const r = await send(u, '100.00');
    await drain();

    const item = await activity.one(u, r.id);
    expect(item.kind).toBe('remittance');
    expect(item.asset).toBe('GBP');
  });

  it('shows the other side of a wallet delivery to the recipient', async () => {
    const u = sender();
    const recipient = newUserId();
    profile.handles.set('@bilal', recipient);
    profile.names.set(recipient, 'Bilal Ahmed');

    const o = await quoteFor(u, '100.00', 'wallet');
    const r = await svc.create(ctx(u), {
      quoteId: o.quoteId,
      recipientName: 'Bilal Ahmed',
      recipientDetail: '@bilal',
    });
    await drain();

    const feed = await activity.list(recipient, 20);
    const item = feed.data.find((i) => i.id === r.id);
    expect(item, 'recipient cannot see money that arrived').toBeDefined();
    expect(item!.direction).toBe('in');
    // What arrived, in what arrived — the send figure means nothing to them.
    expect(item!.asset).toBe('PKR');
  });
});

describe('saved payees (screen 45)', () => {
  const payee = (over: Record<string, unknown> = {}) => ({
    corridorId: 'GB-PK',
    delivery: 'cash_pickup' as const,
    nickname: 'Ammi',
    fullName: 'Ayesha Khan',
    detail: `+9230012${String(n++).padStart(5, '0')}`,
    ...over,
  });

  it('saves a payee and lists it back', async () => {
    const u = sender();
    const saved = await svc.saveRecipient(u, payee());
    const list = await svc.listRecipients(u);
    expect(list.map((r) => r.id)).toContain(saved.id);
    expect(saved.nickname).toBe('Ammi');
  });

  it('masks the destination in the list', async () => {
    // A saved-payee list is read on a phone in public. The nickname is what
    // identifies the row; the full account number adds nothing to that.
    const u = sender();
    const saved = await svc.saveRecipient(u, payee({ detail: 'PK36SCBL0000001123456702' }));
    expect(saved.detail).not.toContain('SCBL');
    expect(saved.detail.endsWith('6702')).toBe(true);
  });

  it('leaves a wallet handle unmasked, because it is not a secret', async () => {
    const u = sender();
    const saved = await svc.saveRecipient(u, payee({ delivery: 'wallet', detail: '@ayesha' }));
    expect(saved.detail).toBe('@ayesha');
  });

  it('refuses the same destination twice on one corridor', async () => {
    // Two rows paying one account is how a sender ends up unsure which entry
    // they used last time.
    const u = sender();
    const body = payee();
    await svc.saveRecipient(u, body);
    await expect(svc.saveRecipient(u, body)).rejects.toMatchObject({ code: ErrorCode.CONFLICT });
  });

  it('refuses a delivery method the corridor does not offer', async () => {
    // AE-PK bank is switched off, so a payee saved against it could never be
    // paid.
    const u = sender();
    await expect(
      svc.saveRecipient(u, payee({ corridorId: 'GB-NG', delivery: 'wallet' })),
    ).rejects.toMatchObject({ code: ErrorCode.VALIDATION_ERROR });
  });

  it('funds from a saved payee without retyping anything', async () => {
    const u = sender();
    const saved = await svc.saveRecipient(u, payee({ fullName: 'Fatima Noor' }));
    const o = await quoteFor(u, '100.00');
    const r = await svc.create(ctx(u), { quoteId: o.quoteId, recipientId: saved.id });
    expect(r.recipientName).toBe('Fatima Noor');
  });

  it('ignores a body detail sent alongside a saved id', async () => {
    // The important one. If both were honoured, a request could pair one
    // payee's name with another's account number and the address book would be
    // lying about where money went.
    const u = sender();
    const saved = await svc.saveRecipient(u, payee({ fullName: 'Fatima Noor' }));
    const o = await quoteFor(u, '100.00');
    const r = await svc.create(ctx(u), {
      quoteId: o.quoteId,
      recipientId: saved.id,
      recipientName: 'Somebody Else',
      recipientDetail: '+920000000000',
    });
    expect(r.recipientName).toBe('Fatima Noor');
    expect(r.recipientDetail).not.toBe('+920000000000');
  });

  it('refuses a payee saved for a different corridor', async () => {
    const u = sender();
    const saved = await svc.saveRecipient(u, payee({ corridorId: 'US-PK' }));
    const o = await quoteFor(u, '100.00'); // GB-PK
    await expect(
      svc.create(ctx(u), { quoteId: o.quoteId, recipientId: saved.id }),
    ).rejects.toMatchObject({ code: ErrorCode.VALIDATION_ERROR });
  });

  it('will not use somebody else’s payee', async () => {
    const owner = sender();
    const stranger = sender();
    const saved = await svc.saveRecipient(owner, payee());
    const o = await quoteFor(stranger, '100.00');
    await expect(
      svc.create(ctx(stranger), { quoteId: o.quoteId, recipientId: saved.id }),
    ).rejects.toThrow(/not found/i);
  });

  it('refuses a transfer that names neither a saved payee nor a destination', async () => {
    const u = sender();
    const o = await quoteFor(u, '100.00');
    await expect(svc.create(ctx(u), { quoteId: o.quoteId })).rejects.toMatchObject({
      code: ErrorCode.VALIDATION_ERROR,
    });
  });

  it('records use, so the picker can lead with who you actually send to', async () => {
    const u = sender();
    const saved = await svc.saveRecipient(u, payee());
    expect(saved.lastUsedAt).toBeNull();
    const o = await quoteFor(u, '100.00');
    await svc.create(ctx(u), { quoteId: o.quoteId, recipientId: saved.id });
    const [fresh] = await svc.listRecipients(u, 'GB-PK');
    expect(fresh.lastUsedAt).toBeTruthy();
  });

  it('saves a one-off payee when asked to', async () => {
    const u = sender();
    const o = await quoteFor(u, '100.00');
    await svc.create(ctx(u), {
      quoteId: o.quoteId,
      recipientName: 'Bilal Ahmed',
      recipientDetail: `+9230099${n++}`,
      saveAs: 'Bhai',
    });
    const list = await svc.listRecipients(u, 'GB-PK');
    expect(list.some((r) => r.nickname === 'Bhai')).toBe(true);
  });

  it('renames a payee but cannot be made to redirect one', async () => {
    // The destination is not an editable field at all — asserted by the shape
    // of the update, because "you cannot change it" is only true if there is
    // nowhere to put a new one.
    const u = sender();
    const saved = await svc.saveRecipient(u, payee());
    const renamed = await svc.updateRecipient(u, saved.id, { nickname: 'Ammi (Karachi)' });
    expect(renamed.nickname).toBe('Ammi (Karachi)');
    expect(renamed.detail).toBe(saved.detail);
  });

  it('keeps the transfer when the payee is forgotten', async () => {
    // ON DELETE SET NULL. Forgetting an address-book entry must not erase the
    // record of money that moved.
    const u = sender();
    const saved = await svc.saveRecipient(u, payee({ fullName: 'Zara Iqbal' }));
    const o = await quoteFor(u, '100.00');
    const r = await svc.create(ctx(u), { quoteId: o.quoteId, recipientId: saved.id });

    await svc.forgetRecipient(u, saved.id);
    const still = await svc.get(u, r.id);
    expect(still.recipientName).toBe('Zara Iqbal');
  });

  it('will not forget somebody else’s payee', async () => {
    const owner = sender();
    const stranger = sender();
    const saved = await svc.saveRecipient(owner, payee());
    await expect(svc.forgetRecipient(stranger, saved.id)).rejects.toThrow(/not found/i);
    await expect(svc.updateRecipient(stranger, saved.id, { nickname: 'x' })).rejects.toThrow(
      /not found/i,
    );
  });
});

describe('events', () => {
  it('emits a valid status event for every transition', async () => {
    const u = sender();
    const r = await send(u, '100.00');
    await drain();

    const rows = await db.db
      .select()
      .from(outbox)
      .where(
        and(
          eq(outbox.topic, Topics.remittance.statusChanged),
          sql`${outbox.payload}->'payload'->>'remittanceId' = ${r.id}`,
        ),
      );
    const mine = rows.filter(
      (row) =>
        (row.payload as { payload?: { remittanceId?: string } }).payload?.remittanceId === r.id,
    );
    expect(mine.length).toBeGreaterThanOrEqual(2); // funded, processing, delivered
    for (const row of mine) {
      expect(validateEvent(Topics.remittance.statusChanged, row.payload)).toEqual({ ok: true });
    }
  });

  it('records the same number of timeline rows as transitions', async () => {
    // The timeline and the event stream are written in the same transaction.
    // If they can disagree, one of them is lying to somebody.
    const u = sender();
    const r = await send(u, '100.00');
    await drain();

    const events = await db.db
      .select()
      .from(remittanceEvents)
      .where(eq(remittanceEvents.remittanceId, r.id));
    const view = await svc.get(u, r.id);
    expect(view.timeline).toHaveLength(events.length);
  });
});
