import { describe, expect, it, vi } from 'vitest';
import type { AuthUser } from '@finfusion/platform';
import { BillsController } from '../bills.controller.js';
import type { BillsService } from '../bills.service.js';
import { AutopayController } from '../../autopay/autopay.controller.js';
import type { AutopayService } from '../../autopay/autopay.service.js';

/**
 * Bills and auto-pay, at the HTTP layer.
 *
 * Both were at 0% coverage until P4.6's audit. The services are 90%+ against a
 * real database, so what was missing is not the logic but the boundary: who the
 * caller is, and whether a retry is safe.
 *
 * Auto-pay is the more interesting of the two. It is the only endpoint here
 * that creates a *standing instruction* — a rule that will move money on its
 * own, later, while nobody is looking — so the controller carrying the step-up
 * claim faithfully is the difference between a rule the user authorised and one
 * they did not.
 */

function bills() {
  const service = {
    listBillers: vi.fn(() => [{ id: 'metro-power' }]),
    fetch: vi.fn(async () => ({ id: 'bill-1', status: 'fetched' })),
    pay: vi.fn(async () => ({ id: 'bill-1', status: 'paid' })),
    history: vi.fn(async () => ({ data: [], meta: {} })),
    listSaved: vi.fn(async () => []),
    save: vi.fn(async () => ({ id: 'saved-1' })),
    removeSaved: vi.fn(async () => undefined),
  } as unknown as BillsService;
  return { service, controller: new BillsController(service) };
}

function autopay() {
  const service = {
    list: vi.fn(async () => []),
    create: vi.fn(async () => ({ id: 'rule-1' })),
    get: vi.fn(async () => ({ id: 'rule-1' })),
    runs: vi.fn(async () => []),
    update: vi.fn(async () => ({ id: 'rule-1' })),
    cancel: vi.fn(async () => undefined),
  } as unknown as AutopayService;
  return { service, controller: new AutopayController(service) };
}

const user = (over: Partial<AuthUser> = {}): AuthUser => ({ sub: 'u1', tier: 'tier2', ...over });

describe('bills', () => {
  it('fetches and pays as the caller, never as a body-supplied user', async () => {
    const { controller, service } = bills();
    await controller.fetch(user({ sub: 'payer' }), { billerId: 'metro-power', reference: '1' });
    await controller.pay(user({ sub: 'payer' }), 'bill-1');
    // The two take different shapes, and the difference is the point: fetching
    // needs only an owner, paying needs the risk context as well.
    expect(vi.mocked(service.fetch).mock.calls[0][0]).toBe('payer');
    expect(vi.mocked(service.pay).mock.calls[0][0]).toMatchObject({ userId: 'payer' });
  });

  it('needs no idempotency key to fetch, because fetching moves nothing', async () => {
    // Worth pinning: a key here would be ceremony, and adding one later would
    // be a breaking change for clients that never sent it.
    const { controller } = bills();
    await expect(
      controller.fetch(user(), { billerId: 'metro-power', reference: '1' }),
    ).resolves.toBeDefined();
  });

  it('pays by bill id alone — the amount is the biller’s, not the client’s', async () => {
    // The whole point of fetch-then-pay. If the client could name an amount,
    // the deterministic bill would be advisory.
    //
    // And note the arity: two arguments, neither of them an idempotency key.
    // The controller takes no such header on purpose (its own comment explains
    // why) — the ledger key is derived from the bill id, so a client cannot mint
    // a fresh key and pay the same bill twice. A header here would hand them
    // exactly that. This assertion is what stops one being added by habit.
    const { controller, service } = bills();
    await controller.pay(user(), 'bill-1');
    const call = vi.mocked(service.pay).mock.calls[0];
    expect(call).toHaveLength(2);
    expect(call[0]).toMatchObject({ userId: 'u1', tier: 'tier2', hasStepUp: false });
    expect(call[1]).toBe('bill-1');
    expect(controller.pay).toHaveLength(2);
  });

  it('wraps the biller directory in a data envelope', () => {
    const { controller } = bills();
    expect(controller.listBillers('electricity')).toEqual({
      data: [{ id: 'metro-power' }],
      meta: { nextCursor: null, hasMore: false },
    });
  });

  it('scopes saved billers to the caller', async () => {
    const { controller, service } = bills();
    await controller.listSaved(user({ sub: 'owner' }));
    await controller.removeSaved(user({ sub: 'owner' }), 'saved-1');
    expect(vi.mocked(service.listSaved)).toHaveBeenCalledWith('owner');
    expect(vi.mocked(service.removeSaved)).toHaveBeenCalledWith('owner', 'saved-1');
  });
});

describe('auto-pay', () => {
  it('refuses a rule with no idempotency key', () => {
    const { controller } = autopay();
    expect(() => controller.create(user(), { billerId: 'x' } as never, undefined)).toThrow(
      /Idempotency-Key/i,
    );
    expect(() => controller.create(user(), { billerId: 'x' } as never, 'short')).toThrow(
      /min 8 chars/i,
    );
  });

  it('carries the step-up claim into rule creation', async () => {
    // A rule created without step-up is a standing authority to move money that
    // the user never re-confirmed. The service enforces it; the controller must
    // report it honestly.
    const { controller, service } = autopay();
    await controller.create(user({ stepUp: true }), { billerId: 'x' } as never, 'idem-key-1234');
    expect(vi.mocked(service.create).mock.calls[0][0].hasStepUp).toBe(true);
  });

  it('reports a missing or falsy step-up claim as false', async () => {
    const { controller, service } = autopay();
    for (const claim of [undefined, false, 'true', 1]) {
      vi.mocked(service.create).mockClear();
      await controller.create(
        { ...user(), stepUp: claim } as AuthUser,
        { billerId: 'x' } as never,
        'idem-key-1234',
      );
      expect(vi.mocked(service.create).mock.calls[0][0].hasStepUp).toBe(claim === true);
    }
  });

  it('carries step-up into an update too, where raising a cap needs it', async () => {
    const { controller, service } = autopay();
    await controller.update(user({ stepUp: true }), 'rule-1', { capMinor: '999' } as never);
    expect(vi.mocked(service.update).mock.calls[0][0]).toMatchObject({
      userId: 'u1',
      hasStepUp: true,
    });
  });

  it('scopes reads and cancellation to the caller', async () => {
    const { controller, service } = autopay();
    await controller.get(user({ sub: 'owner' }), 'rule-1');
    await controller.runs(user({ sub: 'owner' }), 'rule-1');
    await controller.cancel(user({ sub: 'owner' }), 'rule-1');
    expect(vi.mocked(service.get)).toHaveBeenCalledWith('owner', 'rule-1');
    expect(vi.mocked(service.runs)).toHaveBeenCalledWith('owner', 'rule-1');
    expect(vi.mocked(service.cancel)).toHaveBeenCalledWith('owner', 'rule-1');
  });

  it('wraps the run log in a data envelope', async () => {
    const { controller } = autopay();
    await expect(controller.runs(user(), 'rule-1')).resolves.toEqual({ data: [], meta: { nextCursor: null, hasMore: false } });
  });
});
