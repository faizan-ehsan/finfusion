import { describe, expect, it, vi } from 'vitest';
import type { AuthUser } from '@finfusion/platform';
import {
  DonationsController,
  TopupsController,
  VouchersController,
} from '../topups.controller.js';
import type { TopupsService } from '../topups.service.js';
import type { DonationsService } from '../../donations/donations.service.js';
import type { VouchersService } from '../../vouchers/vouchers.service.js';

/**
 * The three M04 purchase controllers, at the HTTP layer.
 *
 * Written in P4.6's audit, when a coverage run showed every controller in this
 * service sitting at 0% — 216 uncovered lines in this file alone. The services
 * behind them are covered 74–90% against a real database; what nothing touched
 * was the part that decides whether a *retry* buys a second voucher.
 *
 * Three concerns, and they are all the controller's own: refuse a request that
 * would be unsafe to replay, build the caller's context from the token rather
 * than the body, and shape collections the way every other endpoint does.
 */

function topups() {
  const service = {
    listOperators: vi.fn(() => [{ id: 'jazz' }]),
    listBundles: vi.fn(() => [{ id: 'jazz-1gb' }]),
    detect: vi.fn(() => ({ operator: { id: 'jazz' }, confident: true })),
    create: vi.fn(async () => ({ id: 'topup-1', status: 'completed' })),
    history: vi.fn(async () => []),
    listNumbers: vi.fn(async () => []),
    saveNumber: vi.fn(async () => ({ id: 'num-1' })),
    forgetNumber: vi.fn(async () => undefined),
  } as unknown as TopupsService;
  return { service, controller: new TopupsController(service) };
}

function donations() {
  const service = {
    listCauses: vi.fn(() => [{ id: 'edu' }]),
    donate: vi.fn(async () => ({ id: 'don-1' })),
    history: vi.fn(async () => []),
  } as unknown as DonationsService;
  return { service, controller: new DonationsController(service) };
}

function vouchers() {
  const service = {
    denominations: vi.fn(() => [1000, 2000]),
    buy: vi.fn(async () => ({ id: 'v-1', code: 'ONCE-ONLY' })),
    redeem: vi.fn(async () => ({ id: 'v-1', status: 'redeemed' })),
    mine: vi.fn(async () => []),
  } as unknown as VouchersService;
  return { service, controller: new VouchersController(service) };
}

const user = (over: Partial<AuthUser> = {}): AuthUser => ({ sub: 'u1', tier: 'tier2', ...over });

describe('top-ups', () => {
  it('refuses a recharge with no idempotency key', () => {
    const { controller } = topups();
    const body = { msisdn: '03001234567', amount: '5.00', asset: 'USD' } as never;
    expect(() => controller.create(user(), body, undefined)).toThrow(/Idempotency-Key/i);
    expect(() => controller.create(user(), body, 'short')).toThrow(/min 8 chars/i);
  });

  it('builds the context from the token', async () => {
    const { controller, service } = topups();
    await controller.create(
      user({ sub: 'payer', tier: 'tier1', stepUp: true }),
      { msisdn: '03001234567', amount: '5.00', asset: 'USD' },
      'idem-key-1234',
    );
    const ctx = vi.mocked(service.create).mock.calls[0][0];
    expect(ctx).toMatchObject({ userId: 'payer', tier: 'tier1', hasStepUp: true });
  });

  it('treats a step-up claim that is not exactly true as absent', async () => {
    const { controller, service } = topups();
    await controller.create(
      // Through `unknown`: the point of the test is that `stepUp` is the wrong
      // type, so it cannot also satisfy `AuthUser` directly.
      { ...user(), stepUp: 'yes' } as unknown as AuthUser,
      { msisdn: '03001234567', amount: '5.00', asset: 'USD' },
      'idem-key-1234',
    );
    expect(vi.mocked(service.create).mock.calls[0][0].hasStepUp).toBe(false);
  });

  it('rejects a detect call with no number instead of guessing', () => {
    // Defaulting to some number would answer a question about an account that
    // was never asked about.
    const { controller } = topups();
    expect(() => controller.detect(undefined)).toThrow(/msisdn/i);
  });

  it('wraps catalogues in the standard list envelope', () => {
    /*
     * `meta` as well as `data`, per doc 12 §4. A catalogue is genuinely
     * complete — every operator, every bundle — so `hasMore: false` here is a
     * statement of fact rather than a default, which is exactly when
     * `wholeList` is the right helper.
     */
    const complete = { nextCursor: null, hasMore: false };
    const { controller } = topups();
    expect(controller.operators('PK')).toEqual({ data: [{ id: 'jazz' }], meta: complete });
    expect(controller.bundles({ operatorId: 'jazz' })).toEqual({
      data: [{ id: 'jazz-1gb' }],
      meta: complete,
    });
  });

  it('scopes saved numbers to the caller', async () => {
    const { controller, service } = topups();
    await controller.numbers(user({ sub: 'owner' }));
    await controller.forget(user({ sub: 'owner' }), 'num-1');
    expect(vi.mocked(service.listNumbers)).toHaveBeenCalledWith('owner');
    expect(vi.mocked(service.forgetNumber)).toHaveBeenCalledWith('owner', 'num-1');
  });
});

describe('donations', () => {
  it('refuses a donation with no idempotency key', () => {
    const { controller } = donations();
    expect(() => controller.donate(user(), { causeId: 'edu' } as never, undefined)).toThrow(
      /Idempotency-Key/i,
    );
  });

  it('passes the caller through, anonymity being the service’s decision', async () => {
    // The controller does not decide anonymity — it must still name the donor,
    // because a receipt has to say who paid even when the cause is not told.
    const { controller, service } = donations();
    await controller.donate(
      user({ sub: 'donor' }),
      { causeId: 'edu', amount: '5.00', asset: 'USD', anonymous: true },
      'idem-key-1234',
    );
    expect(vi.mocked(service.donate).mock.calls[0][0].userId).toBe('donor');
  });
});

describe('vouchers', () => {
  it('refuses a purchase with no idempotency key', () => {
    // The highest-stakes one here: a replayed purchase without a key is a
    // second voucher, bought with real money, that nobody asked for.
    const { controller } = vouchers();
    expect(() => controller.buy(user(), { amount: '10.00', asset: 'USD' }, undefined),
    ).toThrow(/Idempotency-Key/i);
  });

  it('does not require an idempotency key to redeem', async () => {
    // Deliberate asymmetry. Redemption is idempotent on the *code* — the code
    // is the key — so demanding a header would add a failure mode without
    // preventing one.
    const { controller, service } = vouchers();
    await expect(controller.redeem(user(), { code: 'ABC-DEF' })).resolves.toBeDefined();
    expect(vi.mocked(service.redeem)).toHaveBeenCalled();
  });

  it('redeems as the caller and passes their tier', async () => {
    const { controller, service } = vouchers();
    await controller.redeem(user({ sub: 'redeemer', tier: 'tier0' }), { code: 'A' });
    expect(vi.mocked(service.redeem).mock.calls[0][0]).toEqual({
      userId: 'redeemer',
      tier: 'tier0',
    });
  });

  it('lists only the caller’s vouchers', async () => {
    const { controller, service } = vouchers();
    await controller.mine(user({ sub: 'owner' }));
    expect(vi.mocked(service.mine)).toHaveBeenCalledWith('owner');
  });
});
