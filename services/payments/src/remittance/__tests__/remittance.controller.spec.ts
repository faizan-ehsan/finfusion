import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthUser } from '@finfusion/platform';
import {
  RemittanceController,
  RemittanceInternalController,
} from '../remittance.controller.js';
import type { RemittanceService } from '../remittance.service.js';

/**
 * The HTTP layer, tested as the HTTP layer.
 *
 * ## Why this file exists at all
 *
 * P4.5 shipped a change that 512 green service tests did not notice, because
 * every one of them called the service directly and never went through a
 * controller. The live gate caught it. Then P4.6's coverage run put a number on
 * the shape of that blind spot: **every controller and every job in this
 * service was at 0%**.
 *
 * The controller's own job is small and entirely about safety — refuse a
 * request that would be unsafe to retry, turn a JWT into a send context, keep
 * an internal endpoint internal. None of that is the service's business, and
 * none of it is exercised by a service test.
 */

function setup() {
  const service = {
    listCorridors: vi.fn(() => [{ id: 'US-PK' }]),
    quote: vi.fn(async () => ({ corridorId: 'US-PK', options: [] })),
    create: vi.fn(async () => ({ id: 'remit-1', status: 'funded' })),
    get: vi.fn(async () => ({ id: 'remit-1', status: 'delivered' })),
    list: vi.fn(async () => []),
    advanceDue: vi.fn(async () => ({ advanced: 1, delivered: 1, refunded: 0 })),
    decideHold: vi.fn(async () => ({ id: 'remit-1', status: 'processing' })),
  } as unknown as RemittanceService;

  return {
    service,
    controller: new RemittanceController(service),
    internal: new RemittanceInternalController(service),
  };
}

const user = (over: Partial<AuthUser> = {}): AuthUser => ({ sub: 'u1', tier: 'tier2', ...over });

const body = {
  quoteId: '11111111-1111-4111-8111-111111111111',
  recipientName: 'Ayesha Khan',
  recipientDetail: '+923001234567',
};

describe('funding requires an idempotency key', () => {
  it('refuses a request with no key', () => {
    const { controller } = setup();
    // Thrown synchronously, before a promise exists. Asserted that way so a
    // refactor that made the guard async-and-swallowed would fail here.
    expect(() => controller.create(user(), body, undefined)).toThrow(/Idempotency-Key/i);
  });

  it('refuses a key too short to be unique', () => {
    const { controller } = setup();
    // A short key is worse than none: it looks like idempotency and collides.
    expect(() => controller.create(user(), body, 'abc')).toThrow(/min 8 chars/i);
  });

  it('passes a good key through untouched', async () => {
    const { controller, service } = setup();
    await controller.create(user(), body, 'a-good-idempotency-key');
    expect(vi.mocked(service.create).mock.calls[0][0].idempotencyKey).toBe(
      'a-good-idempotency-key',
    );
  });

  it('never generates a key server-side', async () => {
    // Generating one would make every network retry a fresh transfer, which is
    // the exact failure the header exists to prevent (api-standards §5).
    const { controller } = setup();
    for (const bad of [undefined, '', '   ', 'short']) {
      expect(() => controller.create(user(), body, bad)).toThrow();
    }
  });
});

describe('the send context comes from the token, not the body', () => {
  it('takes the user id and tier from the JWT', async () => {
    const { controller, service } = setup();
    await controller.create(user({ sub: 'real-user', tier: 'tier1' }), body, 'idem-key-1234');
    const ctx = vi.mocked(service.create).mock.calls[0][0];
    expect(ctx.userId).toBe('real-user');
    expect(ctx.tier).toBe('tier1');
  });

  it('treats a missing step-up claim as absent, never as present', async () => {
    // Fail closed. A truthy-but-not-true claim must not clear a step-up gate.
    const { controller, service } = setup();
    for (const claim of [undefined, false, 'yes', 1]) {
      vi.mocked(service.create).mockClear();
      await controller.create(
        { ...user(), stepUp: claim } as AuthUser,
        body,
        'idem-key-1234',
      );
      expect(vi.mocked(service.create).mock.calls[0][0].hasStepUp).toBe(claim === true);
    }
  });

  it('reads a transfer as the caller, so one account cannot name another', async () => {
    const { controller, service } = setup();
    await controller.get(user({ sub: 'caller' }), 'remit-1');
    expect(vi.mocked(service.get)).toHaveBeenCalledWith('caller', 'remit-1');
  });

  it('lists history for the caller only', async () => {
    const { controller, service } = setup();
    await controller.history(user({ sub: 'caller' }), '5');
    expect(vi.mocked(service.list)).toHaveBeenCalledWith('caller', 5);
  });

  it('falls back to a sane page size when the limit is not a number', async () => {
    const { controller, service } = setup();
    await controller.history(user(), undefined);
    expect(vi.mocked(service.list).mock.calls[0][1]).toBe(20);
  });
});

describe('corridors', () => {
  it('passes both filters through', () => {
    const { controller, service } = setup();
    controller.corridors('USD', 'PK');
    expect(vi.mocked(service.listCorridors)).toHaveBeenCalledWith('USD', 'PK');
  });

  it('wraps the list in a data envelope like every other collection', () => {
    // Doc 12 §2: collections are `{ data: [...] }`. A bare array here would be
    // the one endpoint a client has to special-case.
    const { controller } = setup();
    expect(controller.corridors()).toEqual({ data: [{ id: 'US-PK' }], meta: { nextCursor: null, hasMore: false } });
  });
});

describe('the internal controller is actually internal', () => {
  const KEY = 'dev-internal-key';
  let saved: string | undefined;

  beforeEach(() => {
    saved = process.env.INTERNAL_API_KEY;
    process.env.INTERNAL_API_KEY = KEY;
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.INTERNAL_API_KEY;
    else process.env.INTERNAL_API_KEY = saved;
  });

  it('refuses to advance the corridor without the key', () => {
    const { internal } = setup();
    expect(() => internal.advance(undefined)).toThrow(/internal key/i);
    expect(() => internal.advance('wrong')).toThrow(/internal key/i);
  });

  it('advances with the key', async () => {
    const { internal, service } = setup();
    await expect(internal.advance(KEY)).resolves.toMatchObject({ advanced: 1 });
    expect(vi.mocked(service.advanceDue)).toHaveBeenCalled();
  });

  it('refuses a compliance decision without the key', () => {
    // The one that matters most: a hold anybody could release would not be a
    // compliance control.
    const { internal } = setup();
    expect(() => internal.decide('remit-1', { decision: 'release' }, undefined)).toThrow(
      /internal key/i,
    );
  });

  it('takes a decision with the key', async () => {
    const { internal, service } = setup();
    await internal.decide('remit-1', { decision: 'reject', note: 'no' }, KEY);
    expect(vi.mocked(service.decideHold)).toHaveBeenCalledWith('remit-1', {
      decision: 'reject',
      note: 'no',
    });
  });

  it('does not accept an empty key when the env var is unset', () => {
    // If `INTERNAL_API_KEY` is missing the code falls back to the dev default,
    // and the danger would be a fallback of `undefined` matching a caller who
    // sends no header at all.
    delete process.env.INTERNAL_API_KEY;
    const { internal } = setup();
    expect(() => internal.advance(undefined)).toThrow(/internal key/i);
  });
});
