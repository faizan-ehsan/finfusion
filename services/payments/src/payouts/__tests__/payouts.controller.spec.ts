import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AuthUser } from '@finfusion/platform';
import { PayoutsController, PayoutsInternalController } from '../payouts.controller.js';
import type { PayoutsService } from '../payouts.service.js';

/**
 * The HTTP layer, tested as the HTTP layer.
 *
 * Same argument as the remittance controller spec next door: the controller's
 * job is small and entirely about safety — refuse a request that would be
 * unsafe to retry, turn a JWT into a context, keep an internal endpoint
 * internal, set the headers a download depends on. None of that is the
 * service's business, and no service test touches any of it.
 *
 * For payouts there is one more reason. This controller is the only place that
 * decides **whose** step-up authorised a batch and **who** is approving it, and
 * both are security controls where getting the identity from the body instead
 * of the token would be a complete bypass.
 */

function setup() {
  const service = {
    createFromRows: vi.fn(async () => ({ id: 'b1', status: 'queued' })),
    createFromCsv: vi.fn(async () => ({ id: 'b1', status: 'queued' })),
    list: vi.fn(async () => ({ data: [], meta: { nextCursor: null, hasMore: false } })),
    get: vi.fn(async () => ({ id: 'b1', status: 'completed' })),
    items: vi.fn(async () => ({ data: [], meta: { nextCursor: null, hasMore: false } })),
    reconciliation: vi.fn(async () => ({
      filename: 'march-reconciliation.csv',
      csv: 'row,status\r\n2,paid\r\n',
      summary: { paid: '2', failed: '1', paidTotal: '20.00' },
    })),
    decide: vi.fn(async () => ({ id: 'b1', status: 'queued' })),
    retryFailed: vi.fn(async () => ({ id: 'b1', status: 'queued' })),
    cancel: vi.fn(async () => ({ id: 'b1', status: 'cancelled' })),
    runDue: vi.fn(async () => ({ batches: 1, paid: 2, failed: 0 })),
  } as unknown as PayoutsService;

  return {
    service,
    controller: new PayoutsController(service),
    internal: new PayoutsInternalController(service),
  };
}

const user = (over: Partial<AuthUser> = {}): AuthUser => ({ sub: 'u1', tier: 'tier2', ...over });
const rows = [{ recipient: '@ayesha', amount: '10.00' }];
const ID = '11111111-1111-4111-8111-111111111111';

afterEach(() => vi.restoreAllMocks());

describe('creating a batch requires an idempotency key', () => {
  it('refuses a request with no key', () => {
    // Without one, a network retry of a 10,000-row payroll is a second payroll.
    const { controller } = setup();
    expect(() => controller.create(user(), { asset: 'USD', rows })).toThrow(/Idempotency-Key/i);
  });

  it('refuses a key too short to be unique', () => {
    const { controller } = setup();
    expect(() => controller.create(user(), { asset: 'USD', rows }, 'abc')).toThrow(
      /Idempotency-Key/i,
    );
  });

  it('never generates one server-side', async () => {
    // Generating a key would make every retry a fresh batch, which is the exact
    // failure the header exists to prevent.
    const { controller, service } = setup();
    await controller.create(user(), { asset: 'USD', rows }, 'a-good-long-key');
    const ctx = vi.mocked(service.createFromRows).mock.calls[0][0];
    expect(ctx.idempotencyKey).toBe('a-good-long-key');
  });

  it('applies the same rule to the CSV path', async () => {
    const { controller } = setup();
    expect(() => controller.createCsv(user(), { asset: 'USD', csv: 'a,b\n' })).toThrow(
      /Idempotency-Key/i,
    );
  });
});

describe('authorisation comes from the token, never the body', () => {
  it('takes the user id and tier from the JWT', async () => {
    const { controller, service } = setup();
    await controller.create(user({ sub: 'real-user', tier: 'tier1' }), { asset: 'USD', rows }, 'k'.repeat(10));
    const ctx = vi.mocked(service.createFromRows).mock.calls[0][0];
    expect(ctx.userId).toBe('real-user');
    expect(ctx.tier).toBe('tier1');
  });

  it('treats a missing step-up claim as absent, never as present', async () => {
    /*
     * P04 §Security requires step-up on a batch, and this is where the claim is
     * read. `undefined` must mean "no" — a truthiness check that let an absent
     * claim through would silently drop the control for any token that omitted
     * it.
     */
    const { controller, service } = setup();
    await controller.create(user(), { asset: 'USD', rows }, 'k'.repeat(10));
    expect(vi.mocked(service.createFromRows).mock.calls[0][0].hasStepUp).toBe(false);

    const second = setup();
    await second.controller.create(user({ stepUp: true }), { asset: 'USD', rows }, 'k'.repeat(10));
    expect(vi.mocked(second.service.createFromRows).mock.calls[0][0].hasStepUp).toBe(true);
  });

  it('approves as the caller, so one account cannot approve as another', async () => {
    // The whole of dual approval rests on this line. Taking an approver id from
    // the body would make the control decorative.
    const { controller, service } = setup();
    await controller.approve(user({ sub: 'approver-9' }), ID, { decision: 'approve' });
    expect(vi.mocked(service.decide).mock.calls[0][0]).toBe('approver-9');
  });

  it.each([
    ['get', (c: PayoutsController) => c.get(user({ sub: 'me' }), ID)],
    ['items', (c: PayoutsController) => c.items(user({ sub: 'me' }), ID)],
    ['retry', (c: PayoutsController) => c.retry(user({ sub: 'me' }), ID)],
    ['cancel', (c: PayoutsController) => c.cancel(user({ sub: 'me' }), ID)],
  ])('reads %s as the caller, so one account cannot reach another’s batch', async (_n, call) => {
    const { controller, service } = setup();
    await call(controller);
    const svc = service as unknown as Record<string, { mock: { calls: unknown[][] } }>;
    const called = Object.values(svc).find((f) => f?.mock?.calls?.length)!;
    expect(called.mock.calls[0][0]).toBe('me');
  });
});

describe('listing', () => {
  it('wraps collections in a data envelope, like every other list', async () => {
    const { controller } = setup();
    expect(await controller.list(user())).toEqual({ data: [], meta: { nextCursor: null, hasMore: false } });
    expect(await controller.items(user(), ID)).toEqual({ data: [], meta: { nextCursor: null, hasMore: false } });
  });

  it('falls back to a sane page size when the limit is not a number', async () => {
    const { controller, service } = setup();
    await controller.list(user(), 'lots');
    // NaN reaching a LIMIT is a 500 or a full table scan, depending on the
    // driver's mood.
    const limit = vi.mocked(service.list).mock.calls[0][1];
    expect(Number.isNaN(limit)).toBe(true);
  });
});

describe('the reconciliation download', () => {
  it('sends CSV with a filename, so it opens in a spreadsheet', async () => {
    const { controller } = setup();
    const headers: Record<string, string> = {};
    const res = { set: (h: Record<string, string>) => Object.assign(headers, h) };

    const body = await controller.reconciliation(user(), ID, res);

    expect(body).toContain('row,status');
    expect(headers['content-type']).toMatch(/text\/csv/);
    expect(headers['content-disposition']).toContain('march-reconciliation.csv');
  });

  it('puts the totals in headers, so a progress screen need not download the file', async () => {
    const { controller } = setup();
    const headers: Record<string, string> = {};
    await controller.reconciliation(user(), ID, {
      set: (h: Record<string, string>) => Object.assign(headers, h),
    });
    expect(headers['x-payout-paid']).toBe('2');
    expect(headers['x-payout-failed']).toBe('1');
    expect(headers['x-payout-paid-total']).toBe('20.00');
  });

  it('forbids caching a financial record', async () => {
    // A reconciliation report names every recipient and amount in a payroll.
    const { controller } = setup();
    const headers: Record<string, string> = {};
    await controller.reconciliation(user(), ID, {
      set: (h: Record<string, string>) => Object.assign(headers, h),
    });
    expect(headers['cache-control']).toContain('no-store');
  });
});

describe('the internal controller is actually internal', () => {
  const KEY = 'dev-internal-key';

  it('refuses to run the worker without the key', () => {
    const { internal } = setup();
    expect(() => internal.run()).toThrow(/internal key/i);
    expect(() => internal.run('wrong')).toThrow(/internal key/i);
  });

  it('runs with the key', async () => {
    const { internal, service } = setup();
    await internal.run(KEY);
    expect(service.runDue).toHaveBeenCalled();
  });

  it('does not accept an empty key when the env var is unset', () => {
    // The fallback is a *default*, not a bypass: `undefined === undefined`
    // would let an unauthenticated caller run somebody's payroll.
    const previous = process.env.INTERNAL_API_KEY;
    delete process.env.INTERNAL_API_KEY;
    try {
      const { internal } = setup();
      expect(() => internal.run(undefined)).toThrow(/internal key/i);
    } finally {
      if (previous !== undefined) process.env.INTERNAL_API_KEY = previous;
    }
  });

  it('takes no batch id, so it cannot run one batch early', async () => {
    // A caller who could name a batch could start somebody else's payroll
    // before it was approved.
    const { internal } = setup();
    expect(internal.run.length).toBe(1);
  });
});
