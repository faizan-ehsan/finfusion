import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { and, eq, sql } from 'drizzle-orm';
import { ErrorCode } from '@finfusion/dto';
import { Topics, eventEnvelopeSchema, validateEvent } from '@finfusion/events';
import { MoneyClient } from '../../clients/money.client.js';
import { ProfileClient } from '../../clients/profile.client.js';
import { RiskService } from '../../policy/risk.service.js';
import { BankRailGateway } from '../../bankrail/rail.gateway.js';
import { buildIban, ibanForUser } from '../../bankrail/iban.js';
import { TransfersService } from '../transfers.service.js';
import {
  ibans,
  outbox,
  railReconciliation,
  transfers,
  transferStatusHistory,
} from '../../db/schema.js';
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
  const rails = new BankRailGateway();
  return {
    transfers: new TransfersService(db, moneyClient, profileClient, risk, rails, metrics),
    rails,
  };
}

beforeAll(async () => {
  money = await startFakeMoney();
  profile = await startFakeProfile();
  db = await paymentsDb();

  process.env.MONEY_SERVICE_URL = money.url;
  process.env.USER_PROFILE_SERVICE_URL = profile.url;
  process.env.INTERNAL_API_KEY = 'dev-internal-key';
  process.env.STEP_UP_USD_THRESHOLD = '1000000';
  process.env.VELOCITY_MAX_SENDS_PER_HOUR = '500';
  // Every stage due immediately, so the machine is driven by explicit
  // `advanceDue()` calls rather than by waiting out a wire's ETA. A test that
  // sleeps twelve seconds is a test people stop running.
  process.env.RAIL_INSTANT_ETA_SECONDS = '0';
  process.env.RAIL_WIRE_ETA_SECONDS = '0';
  process.env.RAIL_WIRE_PROCESSING_SECONDS = '0';
}, 60_000);

/**
 * Take every earlier test's transfer off the queue before this one starts.
 *
 * `advanceDue` deliberately selects *the fifty oldest due rows from the whole
 * table* — that is what it does in production and the suite should not pretend
 * otherwise. But every rail ETA here is zeroed so the machine can be driven by
 * explicit calls rather than wall-clock, which means every row ever created by
 * this file stays permanently due. So one test calling `advanceDue()` was
 * advancing every other test's transfers too.
 *
 * The symptom was a suite that failed exactly one test per run and a *different*
 * one each time: whichever test happened to need its transfer to stay
 * `initiated` long enough to cancel it, when a neighbour ticked the machine
 * first. Bisecting proved it was not the newest tests — skipping them moved the
 * failure elsewhere rather than removing it.
 *
 * Nulling `next_advance_at` rather than truncating keeps the rows readable, so
 * anything asserting on history still works; they simply stop being due.
 */
beforeEach(async () => {
  await db.db.execute(sql`UPDATE payments.transfers SET next_advance_at = NULL`);
});

afterAll(async () => {
  await money.close();
  await profile.close();
  await closePaymentsDb();
});

beforeEach(() => {
  money.ledger.failNext.count = 0;
});

let seq = 0;
const key = (p: string) => `tr-${p}-${Date.now()}-${seq++}-${Math.random().toString(36).slice(2)}`;

function user(fund = 100_000_00n) {
  const id = newUserId();
  profile.names.set(id, 'Bilal Ahmed');
  fundFake(money, id, 'USD', fund);
  return id;
}

/** An external beneficiary whose last four digits pick the rail's behaviour. */
function beneficiary(suffix = '1234'): string {
  const account = `${Math.floor(Math.random() * 1e12)}`.padStart(12, '0') + suffix;
  return buildIban('PK', 'HABB', account);
}

const ctx = (userId: string, over: Record<string, unknown> = {}) => ({
  userId,
  tier: 'business' as string | undefined,
  hasStepUp: true,
  idempotencyKey: key('ctx'),
  ...over,
});

const held = (userId: string) =>
  money.ledger.balances.get(`LIABILITY:USER:${userId}:USD:HELD`) ?? 0n;
const available = (userId: string) =>
  money.ledger.balances.get(`LIABILITY:USER:${userId}:USD:AVAILABLE`) ?? 0n;

/**
 * System accounts are shared by every test in this file, so assertions on them
 * measure the *change* this test caused. An absolute figure passes only while
 * the test happens to run first, which is a test that will fail for the wrong
 * reason the moment somebody adds another one above it.
 */
const systemBalance = (code: string) => money.ledger.balances.get(code) ?? 0n;

/**
 * The raw transfer row.
 *
 * `view()` deliberately does not expose `advance_attempts` or `next_advance_at`
 * — they are machine bookkeeping, not something a user should see — so the
 * retry tests read the table directly rather than widening the API to make
 * itself testable.
 */
async function rawTransfer(id: string): Promise<{
  status: string;
  advance_attempts: number;
  next_advance_at: Date | null;
  failure_reason: string | null;
}> {
  const [row] = await db.db.execute(
    sql`SELECT status, advance_attempts, next_advance_at, failure_reason
        FROM payments.transfers WHERE id = ${id}`,
  );
  return row as never;
}

describe('Virtual IBAN', () => {
  it('issues one on first ask and returns the same one thereafter', async () => {
    const { transfers: svc } = services();
    const me = user();

    const first = await svc.myIban(me);
    const second = await svc.myIban(me);
    expect(second.iban).toBe(first.iban);
    expect(first.iban).toBe(ibanForUser(me));
    expect(first.formatted).toContain(' ');

    const rows = await db.db.select().from(ibans).where(eq(ibans.userId, me));
    expect(rows).toHaveLength(1);
  });

  it('does not issue two accounts when asked concurrently', async () => {
    const { transfers: svc } = services();
    const me = user();
    await Promise.all([svc.myIban(me), svc.myIban(me), svc.myIban(me)]);
    expect(await db.db.select().from(ibans).where(eq(ibans.userId, me))).toHaveLength(1);
  });
});

describe('Cancelling a transfer', () => {
  it('gives back the whole gross while the rail has not taken it yet', async () => {
    const { transfers: svc } = services();
    const me = user();

    const created = await svc.initiate(ctx(me), {
      iban: beneficiary(),
      rail: 'wire',
      asset: 'USD',
      amount: '400.00',
    });
    expect(created.status).toBe('initiated');
    expect(held(me)).toBeGreaterThan(0n);

    const cancelled = await svc.cancel(me, created.id);

    expect(cancelled.status).toBe('returned');
    expect(held(me)).toBe(0n);
    // Fee included. A transfer that never left must not cost anything, which is
    // the same reason S8 returns the gross for a rail rejection.
    expect(available(me)).toBe(100_000_00n);
  });

  it('refuses once the bank has it, and says why', async () => {
    const { transfers: svc } = services();
    const me = user();
    const created = await svc.initiate(ctx(me), {
      iban: beneficiary(),
      rail: 'wire',
      asset: 'USD',
      amount: '100.00',
    });

    // `nextAdvanceAt: null` alongside the status is deliberate cleanup, not
    // decoration. `advanceDue` takes the 50 oldest due rows from one shared
    // queue, so a test that leaves a transfer sitting in it can push another
    // test's row out of the batch — which is exactly what this suite's wire
    // state-machine test started failing on. Tests here own what they create.
    await db.db
      .update(transfers)
      .set({ status: 'processing', nextAdvanceAt: null })
      .where(eq(transfers.id, created.id));

    // Past `initiated` an external system holds the instruction, and this
    // service claiming otherwise is exactly the disagreement reconciliation
    // exists to catch.
    await expect(svc.cancel(me, created.id)).rejects.toThrow(/already has this transfer/i);
  });

  it('is idempotent — a second cancel does not return the money twice', async () => {
    const { transfers: svc } = services();
    const me = user();
    const created = await svc.initiate(ctx(me), {
      iban: beneficiary(),
      rail: 'wire',
      asset: 'USD',
      amount: '75.00',
    });

    await svc.cancel(me, created.id);
    await expect(svc.cancel(me, created.id)).rejects.toThrow(/already returned/i);
    expect(available(me)).toBe(100_000_00n);
  });

  it('is a 404 for somebody else’s transfer', async () => {
    const { transfers: svc } = services();
    const me = user();
    const created = await svc.initiate(ctx(me), {
      iban: beneficiary(),
      rail: 'wire',
      asset: 'USD',
      amount: '50.00',
    });
    await expect(svc.cancel(user(), created.id)).rejects.toThrow(/not found/i);

    // Left `initiated`, so take it out of the shared advance queue rather than
    // leaving it for another test to trip over.
    await db.db.update(transfers).set({ nextAdvanceAt: null }).where(eq(transfers.id, created.id));
  });
});

describe('Title fetch', () => {
  it('names the account holder at an outside bank', async () => {
    const { transfers: svc } = services();
    const result = await svc.titleFetch(beneficiary());
    expect(result.title).toMatch(/\w+ \w+/);
    expect(result.internal).toBe(false);
    expect(result.bankName).toBeTruthy();
  });

  it('names the real user behind one of our own IBANs', async () => {
    const { transfers: svc } = services();
    const me = user();
    const mine = await svc.myIban(me);
    const result = await svc.titleFetch(mine.iban);
    expect(result.internal).toBe(true);
    expect(result.title).toBe('Bilal Ahmed');
  });

  it('refuses to invent a name for an unissued FinFusion IBAN', async () => {
    const { transfers: svc } = services();
    // Structurally valid and ours, but nobody holds it. Fabricating a name here
    // would defeat the confirmation step entirely.
    await expect(svc.titleFetch(ibanForUser('nobody-has-this'))).rejects.toThrow(/No account/i);
  });

  it('rejects a malformed IBAN as a validation error', async () => {
    const { transfers: svc } = services();
    await expect(svc.titleFetch('PK00NOPE')).rejects.toMatchObject({
      code: ErrorCode.VALIDATION_ERROR,
    });
  });
});

describe('Instant rail', () => {
  it('holds then settles, leaving nothing held and the fee at zero', async () => {
    const { transfers: svc } = services();
    const me = user();
    const iban = beneficiary();
    const settlementBefore = systemBalance('ASSET:SYSTEM:SETTLEMENT:INSTANT:USD');

    const created = await svc.initiate(ctx(me), {
      iban,
      rail: 'instant',
      asset: 'USD',
      amount: '250.00',
    });
    expect(created.status).toBe('initiated');
    expect(created.fee).toBe('0.00');
    // S6 ran even for instant, so both rails leave an identical audit trail.
    expect(held(me)).toBe(250_00n);
    expect(available(me)).toBe(100_000_00n - 250_00n);

    await svc.advanceDue();

    const settled = await svc.view(me, created.id);
    expect(settled.status).toBe('settled');
    expect(held(me)).toBe(0n);
    // The money left the platform into the rail's settlement account.
    expect(systemBalance('ASSET:SYSTEM:SETTLEMENT:INSTANT:USD') - settlementBefore).toBe(250_00n);
  });

  it('refuses an amount above the instant cap and names the alternative', async () => {
    const { transfers: svc } = services();
    const me = user();
    await expect(
      svc.initiate(ctx(me), {
        iban: beneficiary(),
        rail: 'instant',
        asset: 'USD',
        amount: '5000.00',
      }),
    ).rejects.toMatchObject({ code: ErrorCode.LIMIT_EXCEEDED });
  });
});

describe('Wire rail — the state machine', () => {
  it('walks initiated → processing → settled, one step per callback', async () => {
    const { transfers: svc } = services();
    const me = user();
    const feesBefore = systemBalance('INCOME:SYSTEM:FEES:WIRE:USD');

    const created = await svc.initiate(ctx(me), {
      iban: beneficiary(),
      rail: 'wire',
      asset: 'USD',
      amount: '1000.00',
    });
    const fee = BigInt(Math.round(Number(created.fee) * 100));
    expect(fee).toBeGreaterThan(0n);
    // The gross is reserved, not just the amount — otherwise the user could
    // spend the remainder and leave nothing to charge the fee against.
    expect(held(me)).toBe(1000_00n + fee);

    await svc.advanceDue();
    expect((await svc.view(me, created.id)).status).toBe('processing');

    await svc.advanceDue();
    const settled = await svc.view(me, created.id);
    expect(settled.status).toBe('settled');

    expect(settled.timeline.map((t) => t.status)).toEqual(['initiated', 'processing', 'settled']);
    expect(held(me)).toBe(0n);
    // The fee is recognised only at settlement.
    expect(systemBalance('INCOME:SYSTEM:FEES:WIRE:USD') - feesBefore).toBe(fee);
  });

  it('backs a failing transfer off and eventually parks it, instead of retrying forever', async () => {
    const { transfers: svc } = services();
    const me = user();

    const created = await svc.initiate(ctx(me), {
      iban: beneficiary(),
      rail: 'wire',
      asset: 'USD',
      amount: '100.00',
    });

    // Poison the row: every advance throws. This is the shape of a real stuck
    // transfer — a rail that keeps erroring, a row the machine cannot move on.
    const advance = Reflect.get(svc, 'advance') as (r: unknown) => Promise<boolean>;
    Reflect.set(svc, 'advance', async () => {
      throw new Error('rail unreachable');
    });

    // Attempt 1 fails and is pushed 30s out, so it is no longer due *now*.
    // Before this fix `next_advance_at` was left in the past, so every tick
    // picked the same row up again for the rest of the process's life.
    let now = new Date();
    await svc.advanceDue(now);
    const afterOne = await rawTransfer(created.id);
    expect(afterOne.advance_attempts).toBe(1);
    // Asserted non-null first: `next_advance_at` is nullable, and a NULL there
    // means the transfer will never be retried at all — which is the failure
    // this test exists to catch, not something to coerce past.
    expect(afterOne.next_advance_at, 'no retry scheduled').not.toBeNull();
    expect(new Date(afterOne.next_advance_at!).getTime()).toBeGreaterThan(now.getTime());

    // A tick that arrives before the backoff expires must not touch it at all.
    await svc.advanceDue(new Date(now.getTime() + 1_000));
    expect((await rawTransfer(created.id)).advance_attempts).toBe(1);

    // Walk the backoff out. Six consecutive failures park the row.
    for (let i = 2; i <= 6; i++) {
      now = new Date(now.getTime() + 30_000 * 2 ** (i - 1));
      await svc.advanceDue(now);
    }

    const parked = await rawTransfer(created.id);
    expect(parked.advance_attempts).toBe(6);
    // Off the queue: this is what lets `transfers_in_flight` fall back to zero,
    // so the gauge that says "the rail is stuck" can be believed again.
    expect(parked.next_advance_at).toBeNull();
    expect(parked.failure_reason).toMatch(/manual review/i);
    // Deliberately NOT failed. Nobody has established the money did not move,
    // and marking it failed would release a hold on a transfer that may have
    // settled at the bank.
    expect(parked.status).toBe('initiated');

    // And it stays off the queue rather than being picked up again later.
    await svc.advanceDue(new Date(now.getTime() + 86_400_000));
    expect((await rawTransfer(created.id)).advance_attempts).toBe(6);

    Reflect.set(svc, 'advance', advance);
  });

  it('clears the attempt count once a transfer advances again', async () => {
    const { transfers: svc } = services();
    const me = user();

    const created = await svc.initiate(ctx(me), {
      iban: beneficiary(),
      rail: 'wire',
      asset: 'USD',
      amount: '100.00',
    });

    const advance = Reflect.get(svc, 'advance') as (r: unknown) => Promise<boolean>;
    Reflect.set(svc, 'advance', async () => {
      throw new Error('transient');
    });
    const now = new Date();
    await svc.advanceDue(now);
    expect((await rawTransfer(created.id)).advance_attempts).toBe(1);

    // The rail recovers. Attempts count *consecutive* failures, so one stumble
    // must not count towards parking a transfer months later.
    Reflect.set(svc, 'advance', advance);
    await svc.advanceDue(new Date(now.getTime() + 60_000));

    const after = await rawTransfer(created.id);
    expect(after.advance_attempts).toBe(0);
    // Which stage it reached is not the point and is not pinned: the rail ETAs
    // are zeroed in this suite, so a recovered transfer can move more than one
    // step in a tick. What matters is that it moved off `initiated` and that
    // the earlier failure no longer counts against it.
    expect(after.status).not.toBe('initiated');
  });

  it('returns the full gross, fee included, when the rail sends it back', async () => {
    const { transfers: svc } = services();
    const me = user();
    const before = available(me);

    const created = await svc.initiate(ctx(me), {
      // Deterministic trigger — a random failure would make this test flaky and
      // the demo unreliable.
      iban: beneficiary(BankRailGateway.TRIGGERS.RETURN),
      rail: 'wire',
      asset: 'USD',
      amount: '1000.00',
    });

    await svc.advanceDue(); // processing
    await svc.advanceDue(); // returned

    const returned = await svc.view(me, created.id);
    expect(returned.status).toBe('returned');
    expect(returned.failureReason).toMatch(/returned/i);
    expect(returned.timeline.map((t) => t.status)).toEqual(['initiated', 'processing', 'returned']);

    // A transfer that never arrived must not cost anything.
    expect(held(me)).toBe(0n);
    expect(available(me)).toBe(before);
  });

  it('fails before processing when the rail rejects outright', async () => {
    const { transfers: svc } = services();
    const me = user();
    const before = available(me);

    const created = await svc.initiate(ctx(me), {
      iban: beneficiary(BankRailGateway.TRIGGERS.FAIL),
      rail: 'wire',
      asset: 'USD',
      amount: '300.00',
    });
    await svc.advanceDue();

    const failed = await svc.view(me, created.id);
    expect(failed.status).toBe('failed');
    // Never reached `processing` — nothing was ever in flight.
    expect(failed.timeline.map((t) => t.status)).toEqual(['initiated', 'failed']);
    expect(available(me)).toBe(before);
    expect(held(me)).toBe(0n);
  });

  it('is unmoved by a duplicate callback', async () => {
    const { transfers: svc } = services();
    const me = user();
    const settlementBefore = systemBalance('ASSET:SYSTEM:SETTLEMENT:INSTANT:USD');
    const created = await svc.initiate(ctx(me), {
      iban: beneficiary(),
      rail: 'instant',
      asset: 'USD',
      amount: '100.00',
    });

    // Three workers, one due transfer. Every transition is a conditional UPDATE
    // on the expected current status, so the losers match zero rows.
    await Promise.all([svc.advanceDue(), svc.advanceDue(), svc.advanceDue()]);

    const view = await svc.view(me, created.id);
    expect(view.status).toBe('settled');
    expect(view.timeline.filter((t) => t.status === 'settled')).toHaveLength(1);
    // The decisive assertion: the money left once, not three times.
    expect(systemBalance('ASSET:SYSTEM:SETTLEMENT:INSTANT:USD') - settlementBefore).toBe(100_00n);
  });

  it('leaves a terminal transfer alone forever after', async () => {
    const { transfers: svc } = services();
    const me = user();
    const created = await svc.initiate(ctx(me), {
      iban: beneficiary(),
      rail: 'instant',
      asset: 'USD',
      amount: '10.00',
    });
    await svc.advanceDue();
    const settledAt = (await svc.view(me, created.id)).timeline.length;

    for (let i = 0; i < 3; i++) await svc.advanceDue();
    expect((await svc.view(me, created.id)).timeline).toHaveLength(settledAt);
  });

  it('keeps a status trail the database refuses to rewrite', async () => {
    const { transfers: svc } = services();
    const me = user();
    const created = await svc.initiate(ctx(me), {
      iban: beneficiary(),
      rail: 'instant',
      asset: 'USD',
      amount: '10.00',
    });

    await expect(
      db.db
        .update(transferStatusHistory)
        .set({ reason: 'tampered' })
        .where(eq(transferStatusHistory.transferId, created.id)),
    ).rejects.toThrow(/append-only/i);
  });
});

describe('Guards', () => {
  it('refuses to wire money to an account on FinFusion', async () => {
    const { transfers: svc } = services();
    const me = user();
    const other = user();
    const theirs = await svc.myIban(other);

    // It would leave the platform and come straight back, paying a fee for the
    // privilege.
    await expect(
      svc.initiate(ctx(me), { iban: theirs.iban, rail: 'wire', asset: 'USD', amount: '10.00' }),
    ).rejects.toMatchObject({ code: ErrorCode.VALIDATION_ERROR });
  });

  it('refuses when the confirmed name no longer matches the account', async () => {
    const { transfers: svc } = services();
    const me = user();
    // Without this check title fetch is decorative: a client could show one
    // name and submit a different account.
    await expect(
      svc.initiate(ctx(me), {
        iban: beneficiary(),
        rail: 'instant',
        asset: 'USD',
        amount: '10.00',
        confirmedTitle: 'Somebody Else',
      }),
    ).rejects.toMatchObject({ code: ErrorCode.CONFLICT });
  });

  it('accepts the transfer when the confirmed name does match', async () => {
    const { transfers: svc } = services();
    const me = user();
    const iban = beneficiary();
    const fetched = await svc.titleFetch(iban);
    const created = await svc.initiate(ctx(me), {
      iban,
      rail: 'instant',
      asset: 'USD',
      amount: '10.00',
      confirmedTitle: fetched.title,
    });
    expect(created.beneficiary.title).toBe(fetched.title);
  });

  it('marks the transfer failed when there is nothing to hold', async () => {
    const { transfers: svc } = services();
    const me = user(5_00n);
    await expect(
      svc.initiate(ctx(me), {
        iban: beneficiary(),
        rail: 'instant',
        asset: 'USD',
        amount: '500.00',
      }),
    ).rejects.toMatchObject({ code: ErrorCode.INSUFFICIENT_FUNDS });

    const [row] = await db.db.select().from(transfers).where(eq(transfers.userId, me));
    expect(row?.status).toBe('failed');
    // Nothing was reserved, so nothing is in flight and nothing is scheduled.
    expect(row?.nextAdvanceAt).toBeNull();
  });

  it('replays an identical transfer and rejects a changed one', async () => {
    const { transfers: svc } = services();
    const me = user();
    const iban = beneficiary();
    const k = key('idem');
    const body = { iban, rail: 'instant' as const, asset: 'USD', amount: '20.00' };

    const first = await svc.initiate(ctx(me, { idempotencyKey: k }), body);
    const replay = await svc.initiate(ctx(me, { idempotencyKey: k }), body);
    expect(replay.id).toBe(first.id);

    await expect(
      svc.initiate(ctx(me, { idempotencyKey: k }), { ...body, amount: '21.00' }),
    ).rejects.toMatchObject({ code: ErrorCode.IDEMPOTENCY_CONFLICT });

    const rows = await db.db
      .select()
      .from(transfers)
      .where(and(eq(transfers.userId, me), eq(transfers.idempotencyKey, k)));
    expect(rows).toHaveLength(1);
  });

  it('hides a transfer from everyone but its sender', async () => {
    const { transfers: svc } = services();
    const me = user();
    const stranger = user();
    const created = await svc.initiate(ctx(me), {
      iban: beneficiary(),
      rail: 'instant',
      asset: 'USD',
      amount: '10.00',
    });
    await expect(svc.view(stranger, created.id)).rejects.toThrow(/not found/i);
  });
});

describe('Reconciliation and events', () => {
  it('records what the rail reported, separately from what we posted', async () => {
    const { transfers: svc } = services();
    const me = user();
    const created = await svc.initiate(ctx(me), {
      iban: beneficiary(),
      rail: 'instant',
      asset: 'USD',
      amount: '75.00',
    });
    await svc.advanceDue();

    const [recon] = await db.db
      .select()
      .from(railReconciliation)
      .where(eq(railReconciliation.transferId, created.id));
    expect(recon?.reportedStatus).toBe('settled');
    expect(recon?.reportedAmountMinor).toBe('7500');
    expect(recon?.externalRef).toBeTruthy();
    // Not yet checked against our ledger — that is M13's job.
    expect(recon?.matched).toBeNull();
  });

  it('reconciles everything the rail touched, and nothing it did not', async () => {
    const { transfers: svc } = services();
    const me = user();

    // Three transfers with three different endings, plus one the rail never
    // sees because the hold could not be posted.
    const settled = await svc.initiate(ctx(me), {
      iban: beneficiary(),
      rail: 'instant',
      asset: 'USD',
      amount: '10.00',
    });
    const returned = await svc.initiate(ctx(me), {
      iban: beneficiary(BankRailGateway.TRIGGERS.RETURN),
      rail: 'instant',
      asset: 'USD',
      amount: '11.00',
    });
    const rejected = await svc.initiate(ctx(me), {
      iban: beneficiary(BankRailGateway.TRIGGERS.FAIL),
      rail: 'instant',
      asset: 'USD',
      amount: '12.00',
    });

    const broke = user(1_00n);
    await expect(
      svc.initiate(ctx(broke), {
        iban: beneficiary(),
        rail: 'instant',
        asset: 'USD',
        amount: '900.00',
      }),
    ).rejects.toThrow();

    await svc.advanceDue();
    await svc.advanceDue();

    /**
     * The invariant M13 will reconcile against: a transfer that reached the
     * rail — evidenced by an external reference — has exactly one record of
     * what the rail said. One that never reached it has none.
     *
     * Making this explicit matters because the two look identical in the
     * `transfers` table: both end up `failed`. Without the distinction,
     * "missing reconciliation record" is indistinguishable from "the rail was
     * never involved", and a genuinely lost rail event would hide among the
     * legitimate gaps.
     */
    for (const id of [settled.id, returned.id, rejected.id]) {
      const [row] = await db.db.select().from(transfers).where(eq(transfers.id, id));
      expect(row?.externalRef, id).toBeTruthy();
      const recon = await db.db
        .select()
        .from(railReconciliation)
        .where(eq(railReconciliation.transferId, id));
      expect(recon, `${id} (${row?.status})`).toHaveLength(1);
      expect(recon[0]?.reportedStatus).toBe(row?.status);
    }

    const [never] = await db.db.select().from(transfers).where(eq(transfers.userId, broke));
    expect(never?.status).toBe('failed');
    expect(never?.externalRef).toBeNull();
    expect(
      await db.db
        .select()
        .from(railReconciliation)
        .where(eq(railReconciliation.transferId, never.id)),
    ).toHaveLength(0);
  });

  it('emits a contract-valid initiated event', async () => {
    const { transfers: svc } = services();
    const me = user();
    const iban = beneficiary();
    const created = await svc.initiate(ctx(me), {
      iban,
      rail: 'wire',
      asset: 'USD',
      amount: '400.00',
    });

    const rows = await db.db
      .select()
      .from(outbox)
      .where(
        and(
          eq(outbox.topic, Topics.transfer.bankInitiated),
          sql`${outbox.payload}->>'aggregateId' = ${created.id}`,
        ),
      );
    const mine = rows.filter(
      (r) => (r.payload as { aggregateId?: string }).aggregateId === created.id,
    );
    expect(mine).toHaveLength(1);

    const envelope = eventEnvelopeSchema.parse(mine[0].payload);
    expect(envelope.actor).toBe(me);
    const check = validateEvent(Topics.transfer.bankInitiated, mine[0].payload);
    expect(check.ok, JSON.stringify(check)).toBe(true);

    const payload = envelope.payload as { beneficiaryIban: string; rail: string };
    expect(payload.beneficiaryIban).toBe(iban);
    expect(payload.rail).toBe('wire');
  });

  it('emits a contract-valid status change for every transition', async () => {
    const { transfers: svc } = services();
    const me = user();
    const created = await svc.initiate(ctx(me), {
      iban: beneficiary(),
      rail: 'wire',
      asset: 'USD',
      amount: '400.00',
    });
    await svc.advanceDue();
    await svc.advanceDue();

    const rows = await db.db
      .select()
      .from(outbox)
      .where(
        and(
          eq(outbox.topic, Topics.transfer.bankStatusChanged),
          sql`${outbox.payload}->>'aggregateId' = ${created.id}`,
        ),
      );
    const mine = rows.filter(
      (r) => (r.payload as { aggregateId?: string }).aggregateId === created.id,
    );
    expect(mine).toHaveLength(2);

    for (const row of mine) {
      const check = validateEvent(Topics.transfer.bankStatusChanged, row.payload);
      expect(check.ok, JSON.stringify(check)).toBe(true);
    }

    const transitions = mine.map((r) => {
      const p = (r.payload as { payload: { from: string; to: string } }).payload;
      return `${p.from}->${p.to}`;
    });
    expect(transitions.sort()).toEqual(['initiated->processing', 'processing->settled']);
  });

  it('carries a reason on a return and null on a normal settlement', async () => {
    const { transfers: svc } = services();
    const me = user();
    const created = await svc.initiate(ctx(me), {
      iban: beneficiary(BankRailGateway.TRIGGERS.RETURN),
      rail: 'wire',
      asset: 'USD',
      amount: '50.00',
    });
    await svc.advanceDue();
    await svc.advanceDue();

    const rows = await db.db
      .select()
      .from(outbox)
      .where(
        and(
          eq(outbox.topic, Topics.transfer.bankStatusChanged),
          sql`${outbox.payload}->>'aggregateId' = ${created.id}`,
        ),
      );
    const returned = rows
      .filter((r) => (r.payload as { aggregateId?: string }).aggregateId === created.id)
      .map((r) => (r.payload as { payload: { to: string; reason: string | null } }).payload)
      .find((p) => p.to === 'returned');
    expect(returned?.reason).toMatch(/returned/i);
  });
});

describe('Rail quotes', () => {
  it('prices both rails side by side for the selector', async () => {
    const { transfers: svc } = services();
    const quote = await svc.quote('USD', '1000.00');
    expect(quote.rails).toHaveLength(2);

    const instant = quote.rails.find((r) => r.rail === 'instant')!;
    const wire = quote.rails.find((r) => r.rail === 'wire')!;
    expect(instant.fee).toBe('0.00');
    expect(instant.total).toBe('1000.00');
    expect(Number(wire.fee)).toBeGreaterThan(0);
    expect(wire.total).toBe((1000 + Number(wire.fee)).toFixed(2));
    // The trade-off the selector exists to show.
    expect(Number(instant.maxUsd)).toBeLessThan(Number(wire.maxUsd));
  });
});
