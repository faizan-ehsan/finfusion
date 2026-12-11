import { describe, expect, it, vi } from 'vitest';
import type { AuthUser } from '@finfusion/platform';
import { RequestsController } from '../requests/requests.controller.js';
import { DirectoryController } from '../directory/directory.controller.js';
import { TransfersController } from '../transfers/transfers.controller.js';
import { RailInternalController } from '../transfers/rail-internal.controller.js';
import { RailJobs } from '../transfers/rail.jobs.js';
import {
  LinkPaymentController,
  LinksController,
  PublicLinksController,
} from '../links/links.controller.js';
import {
  SavingsController,
  SavingsInternalController,
} from '../savings/savings.controller.js';
import { VouchersInternalController } from '../vouchers/vouchers-internal.controller.js';
import {
  InsightsController,
  InsightsInternalController,
} from '../insights/insights.controller.js';

/**
 * Controllers are thin, but they are not empty: they decide what may be
 * retried, what a missing query parameter means, and which identity a handler
 * acts as. Every guard below turns a mistake that would otherwise reach the
 * ledger into a 400.
 *
 * The services they call are stubbed — those have their own DB-backed suites.
 */
const user = (over: Partial<AuthUser> = {}): AuthUser => ({ sub: 'u1', tier: 'tier2', ...over });

describe('RequestsController', () => {
  const setup = () => {
    const service = {
      createRequest: vi.fn(async () => ({ id: 'r1' })),
      createSplit: vi.fn(async () => ({ id: 's1' })),
      list: vi.fn(async () => ({ data: [], meta: {} })),
      view: vi.fn(async () => ({ id: 'r1' })),
      // Typed `...unknown[]` rather than `()`. A zero-parameter `vi.fn` gives
      // `mock.calls` the type `[][]`, so every `calls[0]![0]` below was a type
      // error the moment typecheck could see this file — and, worse, read as
      // "this function is never called with arguments" to anyone skimming it.
      pay: vi.fn(async (..._args: unknown[]) => ({ payment: {}, request: {} })),
      decline: vi.fn(async () => ({ id: 'r1' })),
      cancel: vi.fn(async () => ({ id: 'r1' })),
      remind: vi.fn(async () => ({ reminded: 1, skipped: 0 })),
    };
    return { c: new RequestsController(service as never), service };
  };

  const body = { from: ['@a'], asset: 'USD', amount: '5.00' };

  it('requires an Idempotency-Key on both creation routes', () => {
    const { c, service } = setup();
    expect(() => c.create(user(), body, undefined)).toThrow(/Idempotency-Key/i);
    expect(() => c.create(user(), body, 'short')).toThrow(/min 8 chars/i);
    expect(() =>
      c.split(user(), { total: '1.00', asset: 'USD', participants: [{ from: '@a' }] }, 'abc'),
    ).toThrow(/min 8 chars/i);
    expect(service.createRequest).not.toHaveBeenCalled();
    expect(service.createSplit).not.toHaveBeenCalled();
  });

  it('defaults the direction to incoming, and only "outgoing" flips it', async () => {
    const { c, service } = setup();
    for (const [input, expected] of [
      [undefined, 'incoming'],
      ['incoming', 'incoming'],
      ['outgoing', 'outgoing'],
      // Anything unrecognised is the safer of the two: your own requests are
      // not shown to you as things you owe.
      ['sideways', 'incoming'],
      ['OUTGOING', 'incoming'],
    ] as const) {
      await c.list(user(), input);
      expect(service.list).toHaveBeenLastCalledWith('u1', expected, 20, undefined);
    }
  });

  it('derives the pay key from the request, never from the client', async () => {
    const { c, service } = setup();
    await c.pay(user({ sub: 'payer' }), 'req-1');
    const ctx = service.pay.mock.calls[0][0] as { idempotencyKey: string; userId: string };
    // A client-chosen key could be reused across two different shares.
    expect(ctx.idempotencyKey).toBe('request:req-1:payer');
    expect(ctx.userId).toBe('payer');
  });

  it('carries the step-up claim through to the service', async () => {
    const { c, service } = setup();
    await c.pay(user({ stepUp: true }), 'r');
    expect((service.pay.mock.calls[0][0] as { hasStepUp: boolean }).hasStepUp).toBe(true);
    await c.pay(user({ stepUp: undefined }), 'r');
    expect((service.pay.mock.calls[1][0] as { hasStepUp: boolean }).hasStepUp).toBe(false);
  });

  it('acts as the signed-in user on every mutating route', async () => {
    const { c, service } = setup();
    await c.decline(user({ sub: 'me' }), 'r');
    await c.cancel(user({ sub: 'me' }), 'r');
    await c.remind(user({ sub: 'me' }), 'r');
    expect(service.decline).toHaveBeenCalledWith('me', 'r');
    expect(service.cancel).toHaveBeenCalledWith('me', 'r');
    expect(service.remind).toHaveBeenCalledWith('me', 'r');
  });
});

describe('DirectoryController', () => {
  const setup = () => {
    /*
     * The stubs return a `Page`, because the *service* now builds it.
     *
     * Both routes take a `?limit=`, so the envelope has to be assembled where
     * the query is — `limitedList` over-fetches by one to answer `hasMore`, and
     * a controller wrapping an already-truncated array with `wholeList` would
     * assert the list is complete when it may not be.
     */
    const service = {
      recents: vi.fn(async () => ({
        data: [{ userId: 'x' }],
        meta: { nextCursor: null, hasMore: false },
      })),
      favorites: vi.fn(async () => ({ data: [], meta: { nextCursor: null, hasMore: true } })),
    };
    return { c: new DirectoryController(service as never), service };
  };

  it('passes the service page straight through, envelope and all', async () => {
    const { c } = setup();
    expect(await c.recents(user())).toEqual({
      data: [{ userId: 'x' }],
      meta: { nextCursor: null, hasMore: false },
    });
    // `hasMore: true` survives rather than being flattened — a controller that
    // re-wrapped would report a truncated list as complete.
    expect(await c.favorites(user())).toEqual({
      data: [],
      meta: { nextCursor: null, hasMore: true },
    });
  });

  it('clamps the limit rather than trusting it', async () => {
    const { c, service } = setup();
    await c.recents(user(), '5000');
    expect(service.recents).toHaveBeenCalledWith('u1', 100);
    await c.recents(user());
    expect(service.recents).toHaveBeenLastCalledWith('u1', 20);
  });
});

describe('TransfersController', () => {
  const setup = () => {
    const service = {
      myIban: vi.fn(async () => ({ iban: 'PK00' })),
      titleFetch: vi.fn(async () => ({ title: 'A' })),
      quote: vi.fn(async () => ({ rails: [] })),
      initiate: vi.fn(async () => ({ id: 't1' })),
      list: vi.fn(async () => ({ data: [], meta: {} })),
      view: vi.fn(async () => ({ id: 't1' })),
    };
    return { c: new TransfersController(service as never), service };
  };

  const body = { iban: 'PK00X', rail: 'wire' as const, asset: 'USD', amount: '10.00' };

  it('requires an Idempotency-Key before any money moves', () => {
    const { c, service } = setup();
    expect(() => c.initiate(user(), body, undefined)).toThrow(/Idempotency-Key/i);
    expect(() => c.initiate(user(), body, 'tooshor')).toThrow(/min 8 chars/i);
    expect(service.initiate).not.toHaveBeenCalled();
  });

  it('requires both quote parameters instead of guessing one', () => {
    const { c } = setup();
    expect(() => c.quote(undefined, '10.00')).toThrow(/required/i);
    expect(() => c.quote('USD', undefined)).toThrow(/required/i);
  });

  it('passes the caller identity and step-up state through', async () => {
    const { c, service } = setup();
    await c.initiate(user({ sub: 'me', tier: 'tier1', stepUp: true }), body, 'a-valid-key-here');
    expect(service.initiate).toHaveBeenCalledWith(
      { userId: 'me', tier: 'tier1', hasStepUp: true, idempotencyKey: 'a-valid-key-here' },
      body,
    );
  });

  it('scopes reads to the caller', async () => {
    const { c, service } = setup();
    await c.one(user({ sub: 'me' }), 't1');
    expect(service.view).toHaveBeenCalledWith('me', 't1');
  });
});

describe('RailInternalController', () => {
  const setup = () => {
    const service = { advanceDue: vi.fn(async () => 3) };
    return { c: new RailInternalController(service as never), service };
  };

  it('refuses a wrong or missing internal key', async () => {
    const { c, service } = setup();
    process.env.INTERNAL_API_KEY = 'the-real-key';
    await expect(c.advance('wrong')).rejects.toThrow(/Invalid internal key/i);
    await expect(c.advance(undefined)).rejects.toThrow(/Invalid internal key/i);
    expect(service.advanceDue).not.toHaveBeenCalled();
  });

  it('advances with the right key and reports how many moved', async () => {
    const { c } = setup();
    process.env.INTERNAL_API_KEY = 'the-real-key';
    await expect(c.advance('the-real-key')).resolves.toEqual({ advanced: 3 });
  });

  it('never lets the caller supply the current time', async () => {
    const { c, service } = setup();
    process.env.INTERNAL_API_KEY = 'the-real-key';
    await c.advance('the-real-key');
    // A caller who could claim it is next week would settle every pending wire
    // on demand — a rail simulator with a "steal the money" button.
    expect(service.advanceDue).toHaveBeenCalledWith();
  });
});

describe('RailJobs', () => {
  it('never runs two ticks at once', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const transfers = {
      advanceDue: vi.fn(async () => {
        maxInFlight = Math.max(maxInFlight, ++inFlight);
        await new Promise((r) => setTimeout(r, 20));
        inFlight--;
        return 0;
      }),
    };
    const jobs = new RailJobs(transfers as never);

    // A job that generates load under contention gets worse exactly when
    // things are already bad.
    const tick = () => (jobs as unknown as { tick: () => Promise<void> }).tick();
    await Promise.all([tick(), tick(), tick()]);
    expect(maxInFlight).toBe(1);
    expect(transfers.advanceDue).toHaveBeenCalledTimes(1);
  });

  it('swallows a failed tick rather than killing the timer', async () => {
    const transfers = {
      advanceDue: vi.fn(async () => {
        throw new Error('database is on fire');
      }),
    };
    const jobs = new RailJobs(transfers as never);
    // An unhandled rejection here would take the interval down with it, and the
    // rails would stop moving silently.
    await expect(
      (jobs as unknown as { tick: () => Promise<void> }).tick(),
    ).resolves.toBeUndefined();
  });

  it('starts and stops cleanly', () => {
    const jobs = new RailJobs({ advanceDue: vi.fn(async () => 0) } as never);
    jobs.onModuleInit();
    expect(() => jobs.onModuleDestroy()).not.toThrow();
    // Destroying twice must not throw either — Nest can call it on a failed boot.
    expect(() => jobs.onModuleDestroy()).not.toThrow();
  });
});

describe('Links controllers', () => {
  const setup = () => {
    const service = {
      create: vi.fn(async () => ({ linkId: 'l1' })),
      list: vi.fn(async () => ({ data: [], meta: {} })),
      ownerView: vi.fn(async () => ({ linkId: 'l1' })),
      payments: vi.fn(async () => ({ data: [] })),
      cancel: vi.fn(async () => ({ linkId: 'l1' })),
      publicView: vi.fn(async () => ({ linkId: 'l1' })),
      // `...unknown[]`, for the reason given on `RequestsController`'s stub.
      pay: vi.fn(async (..._args: unknown[]) => ({ paymentId: 'p1' })),
    };
    return {
      owner: new LinksController(service as never),
      pub: new PublicLinksController(service as never),
      signedIn: new LinkPaymentController(service as never),
      service,
    };
  };

  it('requires an Idempotency-Key to create a link', () => {
    const { owner, service } = setup();
    expect(() => owner.create(user(), { asset: 'USD' }, undefined)).toThrow(/Idempotency-Key/i);
    expect(service.create).not.toHaveBeenCalled();
  });

  it('scopes every owner route to the caller', async () => {
    const { owner, service } = setup();
    await owner.payments(user({ sub: 'me' }), 'l1');
    await owner.cancel(user({ sub: 'me' }), 'l1');
    expect(service.payments).toHaveBeenCalledWith('me', 'l1');
    expect(service.cancel).toHaveBeenCalledWith('me', 'l1');
  });

  it('has no GET /links/:id, which would shadow the public token route', () => {
    const { owner } = setup();
    // M03 §8 gives the public route as `GET /links/:token`. An owner route on
    // the same shape would silently never fire — Nest matches in declaration
    // order — so the list carries the full owner view instead.
    expect((owner as unknown as { one?: unknown }).one).toBeUndefined();
  });

  it('marks the public pay route as a guest, with no identity attached', async () => {
    const { pub, service } = setup();
    await pub.view('tok');
    await pub.payAsGuest('tok', { amount: '5.00' });
    expect(service.publicView).toHaveBeenCalledWith('tok');
    expect(service.pay).toHaveBeenCalledWith('tok', { amount: '5.00' }, { guest: true });
  });

  it('marks the signed-in route as a user, and demands a key', async () => {
    const { signedIn, service } = setup();
    expect(() => signedIn.pay(user(), 'tok', {}, undefined)).toThrow(/Idempotency-Key/i);

    await signedIn.pay(user({ sub: 'me', stepUp: true }), 'tok', {}, 'a-valid-key-here');
    const [, , payer] = service.pay.mock.calls[0];
    // The two routes are separate precisely so this cannot be confused: a guest
    // posts S9, a signed-in payer posts S2.
    expect(payer).toEqual({
      ctx: {
        userId: 'me',
        tier: 'tier2',
        hasStepUp: true,
        idempotencyKey: 'a-valid-key-here',
      },
    });
  });
});

/**
 * Savings — the routing decisions, not the money.
 *
 * The service has its own database-backed suite. What is only visible here is
 * that every handler passes `user.sub` rather than anything the caller supplied,
 * that the internal worker routes refuse an unauthenticated call, and that
 * `runAccrual` is driven with no argument.
 *
 * That last one is the reason this block exists. `SavingsService.runAccrual`
 * takes a `now`, and a route that forwarded one from the request body would let
 * anybody claim it was next year — paying a year of simulated profit to every
 * term deposit on the platform, each posting correct and each keyed exactly
 * once. Exactly-once is not the same as safe, and the controller is the only
 * place that property lives.
 */
describe('SavingsController', () => {
  const setup = () => {
    // Every stub takes `...unknown[]`. A zero-parameter `vi.fn` types
    // `mock.calls` as `[][]`, which makes every argument assertion below a type
    // error and reads as "never called with arguments" — the same trap the
    // controllers above fell into.
    const stub = <T>(value: T) => vi.fn(async (..._args: unknown[]) => value);
    const service = {
      project: vi.fn(async (..._a: unknown[]) => ({ projectedProfit: '1.00' })),
      listPockets: vi.fn(async (..._a: unknown[]) => []),
      createPocket: stub({ id: 'p1' }),
      createTermDeposit: stub({ id: 'd1' }),
      listRules: stub([]),
      deleteRule: stub(undefined),
      getPocket: stub({ id: 'p1' }),
      updatePocket: stub({ id: 'p1' }),
      deposit: stub({ id: 'p1' }),
      withdraw: stub({ id: 'p1' }),
      closePocket: stub({ id: 'p1' }),
      movements: vi.fn(async (..._a: unknown[]) => []),
      setRule: stub({ id: 'r1' }),
      runAccrual: vi.fn(async (..._a: unknown[]) => ({ pockets: 0, credited: 0n })),
      runAutoSave: vi.fn(async (..._a: unknown[]) => ({ saved: 0, skipped: 0 })),
    };
    return {
      c: new SavingsController(service as never),
      internal: new SavingsInternalController(service as never),
      service,
    };
  };

  it('acts as the token holder on every route, never as a body or query value', async () => {
    /*
     * Eleven handlers, each of which could have taken a `userId` from the
     * request. Asserted as a sweep rather than one test per route: the failure
     * being guarded against is a *new* handler added without the check, and a
     * sweep is the only shape that would notice.
     */
    const { c, service } = setup();
    const me = user({ sub: 'me' });
    const id = '11111111-1111-4111-8111-111111111111';
    const evil = { userId: 'someone-else', amount: '5.00', asset: 'USD' } as never;

    await c.list(me);
    await c.create(me, evil);
    await c.createTerm(me, evil);
    await c.rules(me);
    await c.get(me, id);
    await c.update(me, id, evil);
    await c.deposit(me, id, evil);
    await c.withdraw(me, id, evil);
    await c.close(me, id);
    await c.movements(me, id);
    await c.setRule(me, id, evil);
    await c.createRule(me, { ...(evil as object), pocketId: id } as never);
    await c.deleteRule(me, id);

    const called = [
      service.listPockets,
      service.createPocket,
      service.createTermDeposit,
      service.listRules,
      service.getPocket,
      service.updatePocket,
      service.deposit,
      service.withdraw,
      service.closePocket,
      service.movements,
      service.setRule,
      service.deleteRule,
    ];
    for (const spy of called) {
      expect(spy, 'a savings route was not exercised').toHaveBeenCalled();
      for (const call of spy.mock.calls) {
        expect(call[0], 'a route acted as somebody other than the token holder').toBe('me');
      }
    }
  });

  it('offers both the flat and the nested rule route, over one implementation', async () => {
    /*
     * M04 §API names `POST /savings/rules` next to `POST /savings/pockets` and
     * `POST /savings/deposits`. Only the nested `POST /savings/pockets/:id/rules`
     * had been built — found by reading the contract line by line rather than
     * by anything failing, because a route that does not exist breaks no test.
     *
     * Both now exist, and this asserts they reach `setRule` with the *same*
     * three arguments. Two create routes that could drift apart would be worse
     * than the missing one: a rule accepted by one shape and rejected by the
     * other is a bug nobody reproduces.
     */
    const { c, service } = setup();
    const me = user({ sub: 'me' });
    const id = '11111111-1111-4111-8111-111111111111';
    const rule = { kind: 'round_up' as const, roundTo: '1.00', maxRoundUp: '5.00' };

    await c.createRule(me, { ...rule, pocketId: id });
    await c.setRule(me, id, rule);

    expect(service.setRule.mock.calls).toHaveLength(2);
    expect(service.setRule.mock.calls[0], 'the two routes disagree').toEqual(
      service.setRule.mock.calls[1],
    );
    // And `pocketId` is stripped from the body rather than forwarded — it is the
    // route's second argument, not part of the rule.
    expect(service.setRule.mock.calls[0]).toEqual(['me', id, rule]);
  });

  it('reads includeClosed as a strict "true", not as any truthy string', async () => {
    // `?includeClosed=false` reaching the service as `true` would show closed
    // pockets to somebody who asked not to see them — the classic query-string
    // coercion bug.
    const { c, service } = setup();
    const me = user({ sub: 'me' });

    await c.list(me, 'true');
    await c.list(me, 'false');
    await c.list(me, undefined);

    expect(service.listPockets.mock.calls.map((call) => call[1])).toEqual([true, false, false]);
  });

  it('defaults the movement limit rather than passing NaN', async () => {
    const { c, service } = setup();
    const id = '11111111-1111-4111-8111-111111111111';
    await c.movements(user({ sub: 'me' }), id);
    expect(service.movements.mock.calls[0][2]).toBe(50);
  });

  it('projects in USD when no asset is named', async () => {
    const { c, service } = setup();
    await c.project({ principal: '100.00', termDays: 90 });
    expect(service.project).toHaveBeenCalledWith('100.00', 90, 'USD');
  });

  it('refuses an internal worker call without the key', async () => {
    const { internal, service } = setup();
    await expect(async () => internal.accrue(undefined)).rejects.toThrow(/internal key/i);
    await expect(async () => internal.accrue('wrong')).rejects.toThrow(/internal key/i);
    await expect(async () => internal.autoSave('wrong')).rejects.toThrow(/internal key/i);
    expect(service.runAccrual, 'accrual ran for an unauthenticated caller').not.toHaveBeenCalled();
    expect(service.runAutoSave).not.toHaveBeenCalled();
  });

  it('never lets a caller choose what time it is', async () => {
    /*
     * The one that matters. `runAccrual(now)` defaults to the real clock, and a
     * route that forwarded a caller-supplied date would pay a year of profit to
     * every term deposit on the platform in one request — every posting keyed,
     * every posting correct, every posting wrong.
     */
    process.env.INTERNAL_API_KEY = 'dev-internal-key';
    const { internal, service } = setup();

    await internal.accrue('dev-internal-key');
    await internal.autoSave('dev-internal-key');

    expect(service.runAccrual).toHaveBeenCalledWith();
    expect(service.runAccrual.mock.calls[0], 'a time was forwarded to the accrual job').toEqual([]);
    expect(service.runAutoSave).toHaveBeenCalledWith();
  });

  it('returns something JSON can actually serialize', async () => {
    /*
     * `runAccrual` reports `credited` as a bigint — minor units, ADR-006 — and
     * `JSON.stringify` throws on one. The route returned this value directly,
     * so it answered 500 every time it *succeeded* and 200 only when there was
     * nothing to credit.
     *
     * Nothing in this suite could see it: every other test calls the service,
     * and the worker never serialises its own return value. The live walk
     * found it. This is the assertion that keeps it found — and it is written
     * against `JSON.stringify` rather than against the shape, because the shape
     * is not the point. Any future bigint on any of these routes fails here.
     */
    process.env.INTERNAL_API_KEY = 'dev-internal-key';
    const { internal, service } = setup();
    service.runAccrual.mockResolvedValueOnce({ pockets: 3, credited: 12_345n });

    const accrued = await internal.accrue('dev-internal-key');
    expect(() => JSON.stringify(accrued)).not.toThrow();
    expect(JSON.parse(JSON.stringify(accrued))).toEqual({ pockets: 3, creditedMinor: '12345' });

    const saved = await internal.autoSave('dev-internal-key');
    expect(() => JSON.stringify(saved)).not.toThrow();
  });
});

/**
 * Insights — the routing decisions, not the arithmetic.
 *
 * The service has its own database-backed suite. What is only visible here is
 * that every handler acts as the token holder, that the query flags are read
 * strictly, and that the internal backfill refuses an unauthenticated caller —
 * which matters more here than on most internal routes, because backfill takes
 * a `userId` in its body and would otherwise let anyone act on anyone.
 */
describe('InsightsController', () => {
  const setup = () => {
    const stub = <T>(value: T) => vi.fn(async (..._args: unknown[]) => value);
    const service = {
      listCategories: stub([]),
      spend: vi.fn(async (..._a: unknown[]) => ({ total: '0.00' })),
      cashflow: vi.fn(async (..._a: unknown[]) => ({ months: [] })),
      transactions: vi.fn(async (..._a: unknown[]) => []),
      recategorize: stub({ category: 'shopping' }),
      listBudgets: stub([]),
      setBudget: stub({ id: 'b1' }),
      deleteBudget: stub(undefined),
      backfill: vi.fn(async (..._a: unknown[]) => ({ scanned: 0, categorised: 0 })),
    };
    return {
      c: new InsightsController(service as never),
      internal: new InsightsInternalController(service as never),
      service,
    };
  };

  const id = '11111111-1111-4111-8111-111111111111';

  it('acts as the token holder on every route', async () => {
    const { c, service } = setup();
    const me = user({ sub: 'me' });
    const evil = { userId: 'someone-else', category: 'shopping', asset: 'USD', amount: '5.00' };

    await c.spend(me, {});
    await c.cashflow(me, {});
    await c.transactions(me);
    await c.recategorize(me, 'payment', id, evil);
    await c.budgets(me);
    await c.setBudget(me, evil);
    await c.deleteBudget(me, id);

    for (const spy of [
      service.spend,
      service.cashflow,
      service.transactions,
      service.recategorize,
      service.listBudgets,
      service.setBudget,
      service.deleteBudget,
    ]) {
      expect(spy, 'an insights route was not exercised').toHaveBeenCalled();
      for (const call of spy.mock.calls) {
        expect(call[0], 'a route acted as somebody other than the token holder').toBe('me');
      }
    }
  });

  it('defaults the spend window to this month, so a first render needs no arithmetic', async () => {
    const { c, service } = setup();
    await c.spend(user({ sub: 'me' }), {});

    const [, from, to] = service.spend.mock.calls[0] as [string, Date, Date];
    expect(from.getUTCDate(), 'the window did not start at a month boundary').toBe(1);
    expect(from.getTime()).toBeLessThan(to.getTime());
  });

  it('reads the review flag as a strict "true"', async () => {
    /*
     * `?review=false` reaching the service as `true` would show a review queue
     * to somebody who asked for the full list — the same coercion trap
     * `includeClosed` carries on savings, and the reason both are asserted.
     */
    const { c, service } = setup();
    const me = user({ sub: 'me' });

    await c.transactions(me, 'true');
    await c.transactions(me, 'false');
    await c.transactions(me, undefined);

    const flags = service.transactions.mock.calls.map(
      (call) => (call[1] as { review: boolean }).review,
    );
    expect(flags).toEqual([true, false, false]);
  });

  it('defaults the cashflow window rather than passing undefined', async () => {
    const { c, service } = setup();
    await c.cashflow(user({ sub: 'me' }), {});
    expect(service.cashflow.mock.calls[0][1]).toBe(6);
  });

  it('refuses a backfill without the internal key', async () => {
    /*
     * Sharper than the other internal routes: this one takes a `userId` in its
     * body, so an unauthenticated caller would be able to act on any account on
     * the platform rather than merely trigger a job.
     */
    process.env.INTERNAL_API_KEY = 'dev-internal-key';
    const { internal, service } = setup();

    await expect(internal.backfill({ userId: 'someone' }, undefined)).rejects.toThrow(
      /internal key/i,
    );
    await expect(internal.backfill({ userId: 'someone' }, 'wrong')).rejects.toThrow(/internal key/i);
    expect(service.backfill, 'a backfill ran for an unauthenticated caller').not.toHaveBeenCalled();
  });

  it('answers a keyed backfill with no userId as a 400, not a 401', async () => {
    // The caller authenticated fine and asked for something incoherent.
    // Answering 401 would send an operator looking for a key problem that does
    // not exist.
    process.env.INTERNAL_API_KEY = 'dev-internal-key';
    const { internal } = setup();
    await expect(internal.backfill({}, 'dev-internal-key')).rejects.toMatchObject({ status: 400 });
  });
});

/**
 * The voucher sweeper's internal route — 0% covered until now.
 *
 * Found while measuring savings, not while looking for it: this file was the
 * only controller in the service still at zero, left over from P4.4. Its two
 * properties are the same two the savings internal routes have, and they are
 * the two worth having: a caller without the key gets nothing, and no caller
 * gets to say what time it is.
 *
 * The second is the sharp one here. `expireDue()` takes no `now` on purpose —
 * a caller who could claim it was next year would expire every outstanding
 * voucher on the platform and refund them all, each correctly and exactly once,
 * destroying every unused gift in the system. Exactly-once is not the same as
 * safe, and this asserts the property rather than trusting the comment.
 */
describe('VouchersInternalController', () => {
  const setup = () => {
    const service = { expireDue: vi.fn(async (..._a: unknown[]) => ({ expired: 0, refunded: 0 })) };
    return { c: new VouchersInternalController(service as never), service };
  };

  it('refuses a sweep without the internal key', async () => {
    const { c, service } = setup();
    process.env.INTERNAL_API_KEY = 'dev-internal-key';
    await expect(c.expire(undefined)).rejects.toThrow(/internal key/i);
    await expect(c.expire('wrong')).rejects.toThrow(/internal key/i);
    expect(service.expireDue, 'vouchers were expired for an unauthenticated caller')
      .not.toHaveBeenCalled();
  });

  it('never lets a caller choose what time it is', async () => {
    const { c, service } = setup();
    process.env.INTERNAL_API_KEY = 'dev-internal-key';
    const out = await c.expire('dev-internal-key');
    expect(service.expireDue.mock.calls[0], 'a time was forwarded to the sweeper').toEqual([]);
    expect(() => JSON.stringify(out)).not.toThrow();
  });
});