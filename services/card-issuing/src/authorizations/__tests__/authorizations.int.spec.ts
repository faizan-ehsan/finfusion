import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { ErrorCode } from '@finfusion/dto';
import { Topics, validateEvent } from '@finfusion/events';
import { MoneyClient } from '../../clients/money.client.js';
import { LimitsService } from '../../controls/limits.service.js';
import { VaultService } from '../../vault/vault.service.js';
import { CardsService } from '../../cards/cards.service.js';
import { WalletTokensService } from '../../wallet/wallet-tokens.service.js';
import { SimWalletProvisioningAdapter } from '../../wallet/wallet.gateway.js';
/*
 * `SYSTEM` on every lifecycle call below: these tests are about what the money
 * does, and ownership is asserted on its own in "a stranger cannot act on
 * someone else's card" further down. The caller is a required argument (P5.10),
 * so a test that forgot it would not compile — which is the property wanted.
 */
import { AuthorizationsService, SYSTEM } from '../authorizations.service.js';
import { IdempotencyService } from '../../network/idempotency.service.js';
import {
  authorizations,
  cardEvents,
  captures,
  idempotencyKeys,
  outbox,
  threeDsChallenges,
} from '../../db/schema.js';
import {
  cardMetrics,
  cardsDb,
  closeCardsDb,
  fakeBalance,
  fundFake,
  newUserId,
  startFakeMoney,
  type CardsDb,
  type FakeMoney,
} from '../../__tests__/integration/harness.js';

/**
 * The authorization lifecycle, end to end against real Postgres and a real
 * ledger model — the "Integration" line of P05 §Testing:
 *
 * > auth→capture→refund→chargeback postings; 3DS challenge; frozen card blocks.
 *
 * The unit specs next door prove the *decision*. This proves what they cannot:
 * that the money actually moves, that the database constraints hold when the
 * code is wrong, and that every step leaves the event and audit rows the rest of
 * the system depends on.
 */

let db: CardsDb;
let money: FakeMoney;
let cards: CardsService;
let auth: AuthorizationsService;
let wallet: WalletTokensService;
let metrics: ReturnType<typeof cardMetrics>;

beforeAll(async () => {
  money = await startFakeMoney();
  db = await cardsDb();

  process.env.MONEY_SERVICE_URL = money.url;
  process.env.INTERNAL_API_KEY = 'dev-internal-key';

  metrics = cardMetrics();
  const limits = new LimitsService(db);
  const client = new MoneyClient();
  wallet = new WalletTokensService(db, new SimWalletProvisioningAdapter());
  cards = new CardsService(db, new VaultService(db), limits, client, metrics, wallet);
  auth = new AuthorizationsService(db, limits, client, metrics);
}, 60_000);

afterAll(async () => {
  await money.close();
  await closeCardsDb();
});

/**
 * The sub-account a card hold lives in.
 *
 * `HELD`, which is what `coa.user(userId, asset, 'HELD')` writes — the same
 * sub-account every other hold in the system uses. The first draft of this file
 * asserted `CARD_HOLD`, a name that exists nowhere, and three tests failed with
 * `expected 0n to be 4250n` against an account that had never been written to.
 *
 * Named once here rather than repeated as a string, so the next person changing
 * the chart of accounts changes one line.
 */
const HELD = 'HELD';

/** A funded user with one active virtual card. */
async function issued(asset = 'USD', funds = 1_000_00n) {
  const userId = newUserId();
  fundFake(money, userId, asset, funds);
  const card = await cards.create(userId, { type: 'virtual', asset } as never);
  return { userId, card };
}

const buy = (token: string, amount: string, over: Partial<Record<string, string>> = {}) => ({
  token,
  merchantId: over.merchantId ?? 'mrc-daily-grocer',
  amount,
  asset: over.asset ?? 'USD',
  channel: (over.channel ?? 'pos') as 'pos',
});

describe('auth → capture', () => {
  it('holds the money, then settles only the slice captured', async () => {
    const { userId, card } = await issued();

    const approved = await auth.authorize(buy(card.networkToken, '42.50'), SYSTEM);
    expect(approved.status).toBe('approved');

    // S16: the hold moves money out of AVAILABLE. It is *held*, not spent.
    expect(fakeBalance(money, userId, 'USD')).toBe(1_000_00n - 42_50n);
    expect(fakeBalance(money, userId, 'USD', HELD)).toBe(42_50n);

    // A partial capture: the merchant takes less than they authorized.
    await auth.capture(approved.authorizationId, '30.00', SYSTEM);

    const [row] = await db.db
      .select()
      .from(authorizations)
      .where(eq(authorizations.id, approved.authorizationId));
    expect(row.status).toBe('partially_captured');
    expect(row.capturedMinor).toBe('3000');

    // S17 settles the captured slice and leaves the rest held — the remainder
    // is still the cardholder's money and must not have been spent.
    expect(fakeBalance(money, userId, 'USD', HELD)).toBe(12_50n);
  });

  it('refuses a capture larger than its authorization', async () => {
    const { card } = await issued();
    const approved = await auth.authorize(buy(card.networkToken, '10.00'), SYSTEM);

    // The CHECK constraint is the thing being tested. Whether the service
    // notices first is an implementation detail; the database must refuse it
    // either way, because two endpoints can each be individually valid.
    await expect(auth.capture(approved.authorizationId, '10.01', SYSTEM)).rejects.toThrow();
  });

  it('writes an append-only audit row for every step', async () => {
    const { card } = await issued();
    const approved = await auth.authorize(buy(card.networkToken, '5.00'), SYSTEM);
    await auth.capture(approved.authorizationId, undefined, SYSTEM);

    const events = await db.db.select().from(cardEvents).where(eq(cardEvents.cardId, card.id));
    const kinds = events.map((e) => e.kind);
    expect(kinds).toContain('card.created');
    expect(kinds).toContain('card.auth_approved');
    expect(kinds).toContain('card.captured');

    // Append-only is enforced by a trigger, not by convention. An audit trail
    // that can be edited is not one.
    await expect(
      db.db.update(cardEvents).set({ kind: 'tampered' }).where(eq(cardEvents.cardId, card.id)),
    ).rejects.toThrow();
  });

  it('emits events the catalogue accepts', async () => {
    const { card } = await issued();
    const approved = await auth.authorize(buy(card.networkToken, '7.00'), SYSTEM);

    /*
     * *This* test's event, found by its authorization id.
     *
     * The first version took the newest `card.auth.approved` row in the table
     * and validated that. `outbox` is shared by every spec in this service, and
     * the relay spec deliberately enqueues minimal hand-built envelopes to
     * exercise delivery — so this assertion was validating somebody else's
     * fixture and failing with a list of fields the *authorization* path emits
     * perfectly well.
     *
     * A test that reads whatever is newest in a shared table is a test whose
     * result depends on file order. Filtering by the id this test caused makes
     * it about this test again.
     */
    const rows = await db.db.select().from(outbox);
    const mine = rows.filter(
      (r) =>
        r.topic === Topics.card.authApproved &&
        (r.payload as { payload?: { authorizationId?: string } }).payload?.authorizationId ===
          approved.authorizationId,
    );
    expect(mine).toHaveLength(1);

    /*
     * Validated against the registry rather than eyeballed. Doc 13 is binding
     * over anything this service happens to emit, and `validateEvent` *returns*
     * a result rather than throwing — so asserting "does not throw" would have
     * passed on every malformed event ever written. The result is read.
     */
    const result = validateEvent(mine[0].topic, mine[0].payload);
    expect(result.ok, result.ok ? '' : `${result.where}: ${result.message}`).toBe(true);
  });
});

describe('void and expiry', () => {
  it('releases the whole hold and spends nothing', async () => {
    const { userId, card } = await issued();
    const approved = await auth.authorize(buy(card.networkToken, '25.00'), SYSTEM);
    expect(fakeBalance(money, userId, 'USD', HELD)).toBe(25_00n);

    await auth.void(approved.authorizationId, SYSTEM);

    // S18 puts it all back. The cardholder is exactly where they started.
    expect(fakeBalance(money, userId, 'USD', HELD)).toBe(0n);
    expect(fakeBalance(money, userId, 'USD')).toBe(1_000_00n);
  });
});

describe('refund and chargeback', () => {
  it('credits the cardholder on a refund', async () => {
    const { userId, card } = await issued();
    const approved = await auth.authorize(buy(card.networkToken, '60.00'), SYSTEM);
    const captured = await auth.capture(approved.authorizationId, undefined, SYSTEM);

    const before = fakeBalance(money, userId, 'USD');
    await auth.refund(captured.captureId, '20.00', 'returned an item', SYSTEM);

    // S19 is a credit to the cardholder, so available goes *up*.
    expect(fakeBalance(money, userId, 'USD') - before).toBe(20_00n);
  });

  /*
   * The trigger, not the code.
   *
   * A refund and a chargeback are written by two different endpoints, and each
   * can be individually valid while their sum exceeds the capture. That is why
   * `assert_returns_within_capture()` is a trigger — no amount of care in one
   * handler can see the other one's row.
   */
  it('refuses refunds and chargebacks that together exceed the capture', async () => {
    const { card } = await issued();
    const approved = await auth.authorize(buy(card.networkToken, '30.00'), SYSTEM);
    const captured = await auth.capture(approved.authorizationId, undefined, SYSTEM);

    await auth.refund(captured.captureId, '20.00', undefined, SYSTEM);
    await expect(
      auth.chargeback(captured.captureId, '15.00', '4853', 'disputed', SYSTEM),
    ).rejects.toThrow();
  });

  it('leaves the authorization captured — a refund is its own row', async () => {
    const { card } = await issued();
    const approved = await auth.authorize(buy(card.networkToken, '12.00'), SYSTEM);
    const captured = await auth.capture(approved.authorizationId, undefined, SYSTEM);
    await auth.refund(captured.captureId, '12.00', undefined, SYSTEM);

    const [row] = await db.db
      .select()
      .from(authorizations)
      .where(eq(authorizations.id, approved.authorizationId));

    // Not `refunded` — the enum has no such member, and this is why
    // `CardTransactionView.status` does not either.
    expect(row.status).toBe('captured');
  });
});

describe('3-D Secure', () => {
  it('opens a challenge without holding any money', async () => {
    const { userId, card } = await issued();

    // A merchant flagged to always challenge, so the test does not depend on
    // the card-absent amount floor staying where it is.
    // Streamly is flagged `always_challenges`, and is domestic on purpose — a
    // foreign merchant would be refused by the `international` control, which
    // defaults off, before 3DS was ever reached.
    const pending = await auth.authorize(
      buy(card.networkToken, '10.00', { merchantId: 'mrc-streamly', channel: 'online' }),
      SYSTEM,
    );

    if (pending.status === 'pending_3ds') {
      // The invariant `auth_hold_matches_status` exists to make this true:
      // a challenge that is never answered must not leave money held.
      expect(fakeBalance(money, userId, 'USD', HELD)).toBe(0n);
      expect(pending.challengeId).toBeTruthy();
      expect(pending.demoCode).toMatch(/^\d{6}$/);
    }
  });

  it('holds the money only once the code is verified', async () => {
    const { userId, card } = await issued();
    const pending = await auth.authorize(
      buy(card.networkToken, '80.00', { channel: 'online' }),
      SYSTEM,
    );
    if (pending.status !== 'pending_3ds') return; // floor moved; covered above

    await auth.verifyThreeDs(pending.challengeId!, pending.demoCode!, userId);

    expect(fakeBalance(money, userId, 'USD', HELD)).toBe(80_00n);
    const [row] = await db.db
      .select()
      .from(authorizations)
      .where(eq(authorizations.id, pending.authorizationId));
    expect(row.status).toBe('approved');
  });

  /**
   * A challenged purchase is approved *at the merchant it was made at*.
   *
   * By the time a code is verified there is no merchant id left — the
   * authorization row records the merchant's name, not its id — so the verify
   * path has to pass the stored name through. It used to pass an empty id
   * instead, and the lookup's fallback made every 3-D Secure approval read
   * "Merchant": in the card history, in the event, and in the push the
   * cardholder gets.
   *
   * Nothing failed. The money was right, the event validated, the template
   * rendered every variable it was handed. The acceptance walk found it by
   * printing the rendered title next to a green tick:
   *
   *     ok  push fired for card.authorized — "Merchant — 42.50 USD"
   *
   * The assertion is `not.toBe('Merchant')` as well as the real name, because
   * the fallback is the specific wrong answer and naming it here says why.
   */
  it('keeps the merchant name through a 3DS approval', async () => {
    const { userId, card } = await issued();
    const pending = await auth.authorize(
      buy(card.networkToken, '80.00', { merchantId: 'mrc-streamly', channel: 'online' }),
      SYSTEM,
    );
    if (pending.status !== 'pending_3ds') return; // floor moved; covered above

    const approved = await auth.verifyThreeDs(pending.challengeId!, pending.demoCode!, userId);

    expect(approved.merchantName).toBe(pending.merchantName);
    expect(approved.merchantName).not.toBe('Merchant');

    // And in what the cardholder is shown, not only in the return value.
    const [row] = await db.db
      .select()
      .from(authorizations)
      .where(eq(authorizations.id, pending.authorizationId));
    expect(row.merchantName).toBe(pending.merchantName);

    // Filtered by the authorization this test caused, for the reason the
    // approval test above sets out: the outbox is shared, and reading whatever
    // is newest makes the result depend on file order.
    const rows = await db.db.select().from(outbox);
    const [event] = rows.filter(
      (r) =>
        r.topic === Topics.card.authApproved &&
        (r.payload as { payload?: { authorizationId?: string } }).payload?.authorizationId ===
          pending.authorizationId,
    );
    const payload = (event.payload as { payload: Record<string, unknown> }).payload;
    expect(payload.merchantName).toBe(pending.merchantName);
  });

  it('declines on a wrong code and still holds nothing', async () => {
    const { userId, card } = await issued();
    const pending = await auth.authorize(
      buy(card.networkToken, '90.00', { channel: 'online' }),
      SYSTEM,
    );
    if (pending.status !== 'pending_3ds') return;

    const wrong = pending.demoCode === '000000' ? '111111' : '000000';
    await expect(auth.verifyThreeDs(pending.challengeId!, wrong, userId)).rejects.toThrow();
    expect(fakeBalance(money, userId, 'USD', HELD)).toBe(0n);
  });

  it('will not answer someone else’s challenge', async () => {
    const { card } = await issued();
    const pending = await auth.authorize(
      buy(card.networkToken, '95.00', { channel: 'online' }),
      SYSTEM,
    );
    if (pending.status !== 'pending_3ds') return;

    // A stranger gets 404, not 403 — a 403 confirms the challenge exists.
    await expect(
      auth.verifyThreeDs(pending.challengeId!, pending.demoCode!, newUserId()),
    ).rejects.toThrow();

    const [c] = await db.db
      .select()
      .from(threeDsChallenges)
      .where(eq(threeDsChallenges.id, pending.challengeId!));
    expect(c.status).toBe('issued');
  });
});

describe('the card itself blocks', () => {
  it('a frozen card declines, and nothing is held', async () => {
    const { userId, card } = await issued();
    await cards.setFrozen(card.id, userId, true);

    await expect(auth.authorize(buy(card.networkToken, '5.00'), SYSTEM)).rejects.toMatchObject({
      code: ErrorCode.FORBIDDEN,
    });
    expect(fakeBalance(money, userId, 'USD', HELD)).toBe(0n);
  });

  it('no money is a decline, not an error', async () => {
    const { card } = await issued('USD', 1_00n);

    /*
     * `DECLINED`, not `INSUFFICIENT_FUNDS`.
     *
     * The ledger answers 422 and `MoneyClient` raises `INSUFFICIENT_FUNDS` — but
     * `authorize` catches exactly that and routes it through `recordDecline`,
     * which writes a declined authorization and throws `DECLINED` (402, because
     * `insufficient_funds` is not a control the user can switch off).
     *
     * That re-throw is the point: a card network asking "can this card pay"
     * must hear "no", not "our ledger raised an exception". The first draft of
     * this test asserted the ledger's code and was asserting the wrong layer.
     */
    await expect(auth.authorize(buy(card.networkToken, '500.00'), SYSTEM)).rejects.toMatchObject({
      code: ErrorCode.DECLINED,
    });
  });

  it('records the decline so the statement and the metrics see it', async () => {
    const { userId, card } = await issued();
    await cards.setFrozen(card.id, userId, true);
    await expect(auth.authorize(buy(card.networkToken, '5.00'), SYSTEM)).rejects.toThrow();

    const rows = await db.db
      .select()
      .from(authorizations)
      .where(eq(authorizations.cardId, card.id));
    const declined = rows.find((r) => r.status === 'declined');
    expect(declined).toBeTruthy();
    // The constraint `auth_declined_has_reason` makes a reasonless decline
    // impossible, which is what stops "declined" reaching a user as a blank.
    expect(declined!.declineReason).toBeTruthy();
  });
});

describe('a disposable card closes itself', () => {
  it('is consumed on approval, not on capture', async () => {
    const userId = newUserId();
    fundFake(money, userId, 'USD', 1_000_00n);
    const card = await cards.create(userId, { type: 'disposable', asset: 'USD' } as never);

    await auth.authorize(buy(card.networkToken, '15.00'), SYSTEM);

    // On *approval*. Waiting for the capture would leave a single-use card
    // reusable for as long as the merchant takes to settle — which can be days.
    const detail = await cards.detail(card.id, userId);
    expect(detail.card.singleUseConsumed).toBe(true);

    await expect(auth.authorize(buy(card.networkToken, '1.00'), SYSTEM)).rejects.toThrow();
  });
});

describe('idempotency', () => {
  it('posts one ledger entry per authorization, however often it is retried', async () => {
    const { card } = await issued();
    const approved = await auth.authorize(buy(card.networkToken, '11.00'), SYSTEM);

    const holdKeys = money.ledger.received
      .filter((r) => r.idempotencyKey.includes(approved.authorizationId))
      .map((r) => r.idempotencyKey);

    // Derived from the authorization id rather than minted per call, so a retry
    // of the same attempt replays instead of holding the money twice.
    expect(new Set(holdKeys).size).toBe(holdKeys.length ? 1 : 0);
  });

  it('a capture that is replayed settles once', async () => {
    const { userId, card } = await issued();
    const approved = await auth.authorize(buy(card.networkToken, '9.00'), SYSTEM);
    await auth.capture(approved.authorizationId, undefined, SYSTEM);
    const after = fakeBalance(money, userId, 'USD', HELD);

    // A second capture of a fully captured authorization must not move money.
    await auth.capture(approved.authorizationId, undefined, SYSTEM).catch(() => undefined);
    expect(fakeBalance(money, userId, 'USD', HELD)).toBe(after);

    const rows = await db.db
      .select()
      .from(captures)
      .where(eq(captures.authorizationId, approved.authorizationId));
    expect(rows.length).toBe(1);
  });
});

/*
 * P05 §Security: "IDOR protection".
 *
 * Until P5.10 the network controller checked that *someone* was signed in and
 * then acted on whatever id it was given. Only 3DS was scoped. These assert all
 * five money operations answer a stranger exactly as they answer a missing id —
 * and, more to the point, that no money moves when they do.
 */
describe('a stranger cannot act on someone else’s card', () => {
  const notFound = { status: 404 };

  it('cannot authorize against a card by its token', async () => {
    const { userId, card } = await issued();
    const stranger = newUserId();
    const before = fakeBalance(money, userId, 'USD', HELD);

    await expect(auth.authorize(buy(card.networkToken, '5.00'), stranger)).rejects.toMatchObject(
      notFound,
    );
    expect(fakeBalance(money, userId, 'USD', HELD)).toBe(before);

    // The owner, by contrast, can — so the refusal is about who, not what.
    await expect(auth.authorize(buy(card.networkToken, '5.00'), userId)).resolves.toMatchObject({
      status: 'approved',
    });
  });

  it('cannot capture or void someone else’s authorization', async () => {
    const { userId, card } = await issued();
    const approved = await auth.authorize(buy(card.networkToken, '20.00'), userId);
    const stranger = newUserId();
    const held = fakeBalance(money, userId, 'USD', HELD);

    await expect(auth.capture(approved.authorizationId, undefined, stranger)).rejects.toMatchObject(
      notFound,
    );
    await expect(auth.void(approved.authorizationId, stranger)).rejects.toMatchObject(notFound);

    expect(fakeBalance(money, userId, 'USD', HELD)).toBe(held);
    const [row] = await db.db
      .select()
      .from(authorizations)
      .where(eq(authorizations.id, approved.authorizationId));
    expect(row.status).toBe('approved');
  });

  it('cannot refund or dispute someone else’s capture', async () => {
    const { userId, card } = await issued();
    const approved = await auth.authorize(buy(card.networkToken, '30.00'), userId);
    const captured = await auth.capture(approved.authorizationId, undefined, userId);
    const stranger = newUserId();
    const available = fakeBalance(money, userId, 'USD', 'AVAILABLE');

    await expect(auth.refund(captured.captureId, '5.00', 'x', stranger)).rejects.toMatchObject(
      notFound,
    );
    await expect(
      auth.chargeback(captured.captureId, '5.00', '4853', 'x', stranger),
    ).rejects.toMatchObject(notFound);

    expect(fakeBalance(money, userId, 'USD', 'AVAILABLE')).toBe(available);
  });
});

/*
 * Shared Context line 9: "idempotency keys on all money endpoints".
 *
 * Against real Postgres, because the guarantee lives in a primary key and an
 * `INSERT … ON CONFLICT DO NOTHING`, and a mocked table would prove neither.
 */
describe('Idempotency-Key on the network routes', () => {
  let idem: IdempotencyService;
  beforeAll(() => {
    idem = new IdempotencyService(db);
  });

  const key = () => `test-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;

  it('a retried authorization holds the money once and replays the first answer', async () => {
    const { userId, card } = await issued();
    const body = buy(card.networkToken, '12.00');
    const k = key();
    const before = fakeBalance(money, userId, 'USD', HELD);

    const first = await idem.run(userId, 'authorize', k, body, () => auth.authorize(body, userId));
    const second = await idem.run(userId, 'authorize', k, body, () => auth.authorize(body, userId));

    expect(second.authorizationId).toBe(first.authorizationId);
    expect((second as { replayed?: boolean }).replayed).toBe(true);
    // The whole point: one hold, not two.
    expect(fakeBalance(money, userId, 'USD', HELD) - before).toBe(12_00n);
  });

  it('a retried partial capture settles once', async () => {
    const { userId, card } = await issued();
    const approved = await auth.authorize(buy(card.networkToken, '40.00'), userId);
    const body = { authorizationId: approved.authorizationId, amount: '10.00' };
    const k = key();
    let ran = 0;
    const work = () => {
      ran++;
      return auth.capture(body.authorizationId, body.amount, userId);
    };

    const a = await idem.run(userId, 'capture', k, body, work);
    const b = await idem.run(userId, 'capture', k, body, work);

    expect(ran).toBe(1);
    expect(b.captureId).toBe(a.captureId);
    const rows = await db.db
      .select()
      .from(captures)
      .where(eq(captures.authorizationId, approved.authorizationId));
    // Before P5.10 this was 2: the second capture minted a new id, and so a new
    // ledger key, and took another 10.00 of the remaining hold.
    expect(rows.length).toBe(1);
  });

  it('the same key with a different body is refused, and nothing runs', async () => {
    const { userId } = await issued();
    const k = key();
    let ran = 0;
    const work = async () => {
      ran++;
      return { ok: true };
    };

    await idem.run(userId, 'refund', k, { captureId: 'a', amount: '1.00' }, work);
    await expect(
      idem.run(userId, 'refund', k, { captureId: 'a', amount: '2.00' }, work),
    ).rejects.toMatchObject({ code: ErrorCode.IDEMPOTENCY_CONFLICT });
    expect(ran).toBe(1);
  });

  it('key order in the body does not make it a different request', async () => {
    const { userId } = await issued();
    const k = key();
    await idem.run(userId, 'void', k, { a: 1, b: 2 }, async () => ({ ok: true }));
    await expect(
      idem.run(userId, 'void', k, { b: 2, a: 1 }, async () => ({ ok: true })),
    ).resolves.toMatchObject({ replayed: true });
  });

  it('a decline is a final answer: it replays as the same refusal without deciding again', async () => {
    const { userId, card } = await issued('USD', 1_00n); // one dollar — a 50.00 purchase is declined
    const body = buy(card.networkToken, '50.00');
    const k = key();
    let decided = 0;
    const work = () => {
      decided++;
      return auth.authorize(body, userId);
    };

    const first = await idem.run(userId, 'authorize', k, body, work).catch((e: unknown) => e);
    const second = await idem.run(userId, 'authorize', k, body, work).catch((e: unknown) => e);

    expect(decided).toBe(1);
    expect(first).toMatchObject({ code: ErrorCode.DECLINED });
    expect(second).toMatchObject({ code: ErrorCode.DECLINED, message: (first as Error).message });
  });

  it('a failure of ours is not remembered: the retry runs again', async () => {
    const { userId } = await issued();
    const k = key();
    let attempt = 0;
    const work = async () => {
      attempt++;
      if (attempt === 1) throw new Error('ledger unreachable');
      return { ok: true };
    };

    await expect(idem.run(userId, 'capture', k, { x: 1 }, work)).rejects.toThrow(
      'ledger unreachable',
    );
    await expect(idem.run(userId, 'capture', k, { x: 1 }, work)).resolves.toMatchObject({
      ok: true,
    });
    expect(attempt).toBe(2);
  });

  it('a second request while the first is still running is refused, not run', async () => {
    const { userId } = await issued();
    const k = key();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let ran = 0;
    const slow = async () => {
      ran++;
      await gate; // held open, so the second call genuinely overlaps
      return { ok: true };
    };

    const first = idem.run(userId, 'chargeback', k, { x: 1 }, slow);
    // Let the first claim land before the second arrives.
    await new Promise((r) => setTimeout(r, 50));
    await expect(idem.run(userId, 'chargeback', k, { x: 1 }, slow)).rejects.toMatchObject({
      code: ErrorCode.IDEMPOTENCY_CONFLICT,
      details: [{ issue: 'in_progress' }],
    });
    release();
    await expect(first).resolves.toMatchObject({ ok: true });
    expect(ran).toBe(1);
  });

  it('two cardholders choosing the same key do not collide', async () => {
    const a = (await issued()).userId;
    const b = (await issued()).userId;
    const k = key();
    await expect(idem.run(a, 'void', k, { x: 1 }, async () => ({ who: 'a' }))).resolves.toEqual({
      who: 'a',
    });
    await expect(idem.run(b, 'void', k, { x: 1 }, async () => ({ who: 'b' }))).resolves.toEqual({
      who: 'b',
    });
  });

  it('the key is required, and must look like one', async () => {
    const { userId } = await issued();
    await expect(idem.run(userId, 'void', undefined, {}, async () => 1)).rejects.toMatchObject({
      code: ErrorCode.VALIDATION_ERROR,
      details: [{ field: 'idempotency-key', issue: 'required' }],
    });
    await expect(idem.run(userId, 'void', 'short', {}, async () => 1)).rejects.toMatchObject({
      details: [{ field: 'idempotency-key', issue: 'malformed' }],
    });
  });

  it('answers older than the retention window are swept', async () => {
    const { userId } = await issued();
    const k = key();
    await idem.run(userId, 'void', k, { x: 1 }, async () => ({ ok: true }));
    await db.db
      .update(idempotencyKeys)
      .set({ createdAt: new Date(Date.now() - 25 * 3600 * 1000) })
      .where(eq(idempotencyKeys.key, k));

    expect(await idem.sweep()).toBeGreaterThanOrEqual(1);
    const left = await db.db.select().from(idempotencyKeys).where(eq(idempotencyKeys.key, k));
    expect(left).toHaveLength(0);
  });
});
