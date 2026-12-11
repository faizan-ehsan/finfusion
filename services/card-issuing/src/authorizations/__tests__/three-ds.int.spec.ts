import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { ErrorCode } from '@finfusion/dto';
import { Topics, validateEvent } from '@finfusion/events';
import { MoneyClient } from '../../clients/money.client.js';
import { LimitsService } from '../../controls/limits.service.js';
import { VaultService } from '../../vault/vault.service.js';
import { CardsService } from '../../cards/cards.service.js';
import { WalletTokensService } from '../../wallet/wallet-tokens.service.js';
import { SimWalletProvisioningAdapter } from '../../wallet/wallet.gateway.js';
import { AuthorizationsService, MAX_CHALLENGES_PER_AUTH, SYSTEM } from '../authorizations.service.js';
import { authorizations, cardEvents, outbox, threeDsChallenges } from '../../db/schema.js';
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
 * 3-D Secure beyond "approve with the right code" — everything P5.11 added:
 * deny, reissue (`POST /3ds/challenge`), the challenge push, the closing of
 * challenges nobody answered, and the two defects found on the way (a 500 for
 * a 3-D-Secure purchase with no money behind it, and a double approval when
 * two correct answers race).
 *
 * Every purchase here is at Streamly, which is flagged to always challenge, so
 * no test depends on where the card-absent amount floor happens to sit.
 */

let db: CardsDb;
let money: FakeMoney;
let cards: CardsService;
let auth: AuthorizationsService;

beforeAll(async () => {
  money = await startFakeMoney();
  db = await cardsDb();
  process.env.MONEY_SERVICE_URL = money.url;
  process.env.INTERNAL_API_KEY = 'dev-internal-key';

  const metrics = cardMetrics();
  const limits = new LimitsService(db);
  const client = new MoneyClient();
  const wallet = new WalletTokensService(db, new SimWalletProvisioningAdapter());
  cards = new CardsService(db, new VaultService(db), limits, client, metrics, wallet);
  auth = new AuthorizationsService(db, limits, client, metrics);
}, 60_000);

afterAll(async () => {
  await money.close();
  await closeCardsDb();
});

const HELD = 'HELD';

async function challenged(amount = '20.00', funds = 1_000_00n) {
  const userId = newUserId();
  fundFake(money, userId, 'USD', funds);
  const card = await cards.create(userId, { type: 'virtual', asset: 'USD' } as never);
  const pending = await auth.authorize(
    {
      token: card.networkToken,
      merchantId: 'mrc-streamly',
      amount,
      asset: 'USD',
      channel: 'online',
    },
    SYSTEM,
  );
  expect(pending.status).toBe('pending_3ds');
  return { userId, card, pending };
}

async function authRow(id: string) {
  const [row] = await db.db.select().from(authorizations).where(eq(authorizations.id, id));
  return row;
}

async function challengeRow(id: string) {
  const [row] = await db.db.select().from(threeDsChallenges).where(eq(threeDsChallenges.id, id));
  return row;
}

async function eventsFor(topic: string, authorizationId: string) {
  const rows = await db.db.select().from(outbox).where(eq(outbox.topic, topic));
  return rows.filter(
    (r) =>
      (r.payload as { payload?: { authorizationId?: string } }).payload?.authorizationId ===
      authorizationId,
  );
}

describe('the challenge push', () => {
  it('emits card.3ds.challenged, valid against the catalogue, with no code in it', async () => {
    const { pending } = await challenged();
    const [event] = await eventsFor(Topics.card.threeDsChallenged, pending.authorizationId);
    expect(event).toBeTruthy();

    const result = validateEvent(event.topic, event.payload);
    expect(result.ok, result.ok ? '' : `${result.where}: ${result.message}`).toBe(true);

    const payload = (event.payload as { payload: Record<string, unknown> }).payload;
    expect(payload.challengeId).toBe(pending.challengeId);
    expect(payload.merchantName).toBe(pending.merchantName);
    // The whole point: an event is copied into an outbox, a relay, an inbox and
    // a log. The code must be in none of them.
    expect(JSON.stringify(event.payload)).not.toContain(pending.demoCode!);
    expect(payload).not.toHaveProperty('code');
    expect(payload).not.toHaveProperty('demoCode');
  });
});

describe('deny — "that was not me"', () => {
  it('declines the purchase as cardholder_declined, holds nothing, and needs no code', async () => {
    const { userId, pending } = await challenged();

    const denied = await auth.denyThreeDs(pending.challengeId!, userId);
    expect(denied.status).toBe('denied');

    const row = await authRow(pending.authorizationId);
    expect(row.status).toBe('declined');
    expect(row.declineCode).toBe('cardholder_declined');
    expect((await challengeRow(pending.challengeId!)).status).toBe('denied');
    expect(fakeBalance(money, userId, 'USD', HELD)).toBe(0n);
  });

  it('tells the cardholder, through a valid card.auth.declined', async () => {
    const { userId, pending } = await challenged();
    await auth.denyThreeDs(pending.challengeId!, userId);

    const events = await eventsFor(Topics.card.authDeclined, pending.authorizationId);
    // Exactly one: this path emitted nothing before P5.11, and a double emit
    // would be a double push.
    expect(events).toHaveLength(1);
    const result = validateEvent(events[0].topic, events[0].payload);
    expect(result.ok, result.ok ? '' : `${result.where}: ${result.message}`).toBe(true);
    const payload = (events[0].payload as { payload: Record<string, unknown> }).payload;
    expect(payload.declineCode).toBe('cardholder_declined');
    expect(payload.merchantName).toBe(pending.merchantName);
  });

  it('leaves the code useless afterwards', async () => {
    const { userId, pending } = await challenged();
    await auth.denyThreeDs(pending.challengeId!, userId);
    await expect(
      auth.verifyThreeDs(pending.challengeId!, pending.demoCode!, userId),
    ).rejects.toMatchObject({ code: ErrorCode.CONFLICT });
    expect(fakeBalance(money, userId, 'USD', HELD)).toBe(0n);
  });

  it('a stranger cannot deny someone else’s purchase', async () => {
    const { pending } = await challenged();
    await expect(auth.denyThreeDs(pending.challengeId!, newUserId())).rejects.toThrow(
      'Challenge not found',
    );
    expect((await challengeRow(pending.challengeId!)).status).toBe('issued');
  });
});

describe('reissue — POST /3ds/challenge', () => {
  it('supersedes the old code; only the new one approves', async () => {
    const { userId, pending } = await challenged('25.00');

    const fresh = await auth.reissueChallenge(pending.authorizationId, userId);
    expect(fresh.status).toBe('pending_3ds');
    expect(fresh.challengeId).not.toBe(pending.challengeId);
    expect(fresh.demoCode).toMatch(/^\d{6}$/);
    expect((await challengeRow(pending.challengeId!)).status).toBe('superseded');

    // The old challenge is dead even with its own correct code.
    await expect(
      auth.verifyThreeDs(pending.challengeId!, pending.demoCode!, userId),
    ).rejects.toMatchObject({ code: ErrorCode.CONFLICT });
    expect(fakeBalance(money, userId, 'USD', HELD)).toBe(0n);

    const approved = await auth.verifyThreeDs(fresh.challengeId!, fresh.demoCode!, userId);
    expect(approved.status).toBe('approved');
    expect(fakeBalance(money, userId, 'USD', HELD)).toBe(25_00n);
  });

  it('pushes again for the new challenge, and audits every code issued', async () => {
    const { userId, card, pending } = await challenged();
    await auth.reissueChallenge(pending.authorizationId, userId);

    expect(await eventsFor(Topics.card.threeDsChallenged, pending.authorizationId)).toHaveLength(2);
    const issued = await db.db
      .select()
      .from(cardEvents)
      .where(and(eq(cardEvents.cardId, card.id), eq(cardEvents.kind, 'card.3ds_issued')));
    expect(issued).toHaveLength(2);
  });

  it(`stops at ${MAX_CHALLENGES_PER_AUTH} codes per purchase`, async () => {
    const { userId, pending } = await challenged();
    for (let i = 1; i < MAX_CHALLENGES_PER_AUTH; i++) {
      await auth.reissueChallenge(pending.authorizationId, userId);
    }
    await expect(auth.reissueChallenge(pending.authorizationId, userId)).rejects.toMatchObject({
      code: ErrorCode.RATE_LIMITED,
    });

    // Refusing another code must not kill the one that is live.
    const live = await db.db
      .select()
      .from(threeDsChallenges)
      .where(
        and(
          eq(threeDsChallenges.authorizationId, pending.authorizationId),
          eq(threeDsChallenges.status, 'issued'),
        ),
      );
    expect(live).toHaveLength(1);
  });

  it('refuses a purchase that is not waiting on a challenge', async () => {
    const { userId, pending } = await challenged();
    await auth.denyThreeDs(pending.challengeId!, userId);
    await expect(auth.reissueChallenge(pending.authorizationId, userId)).rejects.toMatchObject({
      code: ErrorCode.CONFLICT,
    });
  });

  it('closes, rather than revives, a purchase whose challenge ran out', async () => {
    const { userId, pending } = await challenged();
    await db.db
      .update(threeDsChallenges)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(threeDsChallenges.id, pending.challengeId!));

    await expect(auth.reissueChallenge(pending.authorizationId, userId)).rejects.toMatchObject({
      code: ErrorCode.CONFLICT,
    });
    const row = await authRow(pending.authorizationId);
    expect(row.status).toBe('declined');
    expect(row.declineCode).toBe('authentication_failed');
  });

  it('a stranger gets the same 404 as a missing purchase', async () => {
    const { pending } = await challenged();
    await expect(auth.reissueChallenge(pending.authorizationId, newUserId())).rejects.toThrow(
      'Authorization not found',
    );
  });
});

describe('challenges nobody answers', () => {
  it('are closed by the tick, with the decline the cardholder is owed', async () => {
    const { pending } = await challenged();
    await db.db
      .update(threeDsChallenges)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(threeDsChallenges.id, pending.challengeId!));

    /*
     * Drained, not called once. The test database is shared and keeps every
     * challenge earlier runs left unanswered, so one batch of fifty may be all
     * somebody else's — the same trap `card.jobs.int.spec.ts` fell into with the
     * expiry job. Draining to zero proves both that this row closes and that
     * the backlog ends.
     */
    let closed = 0;
    for (let n = await auth.closeStaleChallenges(); n > 0; n = await auth.closeStaleChallenges()) {
      closed += n;
    }
    expect(closed).toBeGreaterThanOrEqual(1);

    const row = await authRow(pending.authorizationId);
    expect(row.status).toBe('declined');
    expect(row.declineCode).toBe('authentication_failed');
    expect((await challengeRow(pending.challengeId!)).status).toBe('expired');
    expect(await eventsFor(Topics.card.authDeclined, pending.authorizationId)).toHaveLength(1);

    // And only once: a second tick finds nothing to close for this purchase.
    await auth.closeStaleChallenges();
    expect(await eventsFor(Topics.card.authDeclined, pending.authorizationId)).toHaveLength(1);
  });

  it('three wrong codes decline as authentication_failed, not merchant_declined', async () => {
    const { userId, pending } = await challenged();
    const wrong = pending.demoCode === '000000' ? '111111' : '000000';
    for (let i = 0; i < 3; i++) {
      await auth.verifyThreeDs(pending.challengeId!, wrong, userId).catch(() => undefined);
    }
    const row = await authRow(pending.authorizationId);
    expect(row.status).toBe('declined');
    // It used to blame the merchant's bank for the cardholder's own mistyping.
    expect(row.declineCode).toBe('authentication_failed');
  });
});

describe('defects found while adding deny', () => {
  it('a 3-D Secure purchase with no money behind it is a decline, not a 500', async () => {
    // 5.00 in the wallet, a 20.00 purchase: the challenge opens (no hold yet),
    // the code is right, and the hold then fails.
    const { userId, pending } = await challenged('20.00', 5_00n);

    await expect(
      auth.verifyThreeDs(pending.challengeId!, pending.demoCode!, userId),
    ).rejects.toMatchObject({ code: ErrorCode.DECLINED });

    const row = await authRow(pending.authorizationId);
    expect(row.status).toBe('declined');
    expect(row.declineCode).toBe('insufficient_funds');
    // The stored name, not the "Merchant" fallback.
    expect(row.merchantName).toBe(pending.merchantName);
    expect(row.merchantName).not.toBe('Merchant');
  });

  it('two correct answers at once approve once', async () => {
    const { userId, pending } = await challenged('30.00');

    const results = await Promise.allSettled([
      auth.verifyThreeDs(pending.challengeId!, pending.demoCode!, userId),
      auth.verifyThreeDs(pending.challengeId!, pending.demoCode!, userId),
    ]);

    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    // The ledger is the thing that matters: one hold, not two.
    expect(fakeBalance(money, userId, 'USD', HELD)).toBe(30_00n);
  });
});
