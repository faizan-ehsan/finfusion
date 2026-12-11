import { describe, expect, it, vi } from 'vitest';
import { UnauthorizedException } from '@nestjs/common';
import type { AuthUser } from '@finfusion/platform';
import { SubscriptionsController } from '../subscriptions.controller.js';
import { SubscriptionsApiController } from '../subscriptions-api.controller.js';
import { SubscriptionPublicController } from '../subscription-public.controller.js';
import type { SubscriptionsService } from '../subscriptions.service.js';
import type { MerchantAccess } from '../../access/merchant-access.service.js';
import type { ApiIdempotencyService } from '../../acquiring/idempotency.service.js';
import type { ApiPrincipal } from '../../api-keys/api-keys.service.js';

const M = '11111111-1111-4111-8111-111111111111';
const ID = '22222222-2222-4222-8222-222222222222';
const user = { sub: 'user-1', stepUp: true } as unknown as AuthUser;
const merchant = { id: M, displayName: 'Streamly' };

function svc() {
  const fn = () => vi.fn(async () => ({}));
  return {
    listPlans: fn(),
    getPlan: fn(),
    createPlan: fn(),
    updatePlan: fn(),
    getSettings: fn(),
    updateSettings: fn(),
    list: fn(),
    summary: fn(),
    dunning: fn(),
    create: fn(),
    get: fn(),
    change: fn(),
    cancelPendingChange: fn(),
    cancel: fn(),
    resume: fn(),
    retry: fn(),
    testAdvance: fn(),
    publicView: fn(),
    openCheckout: fn(),
    startTrialFromPage: fn(),
    mine: vi.fn(async () => [{ id: ID }]),
    mineOne: fn(),
    cancelMine: fn(),
    resumeMine: fn(),
    updateMethodMine: fn(),
  };
}

describe('SubscriptionsController (portal)', () => {
  it('asks for the permission each route needs — and an active business to start a subscription', async () => {
    const access = { require: vi.fn(async () => ({ merchant })), requireActive: vi.fn(async () => ({ merchant })) };
    const s = svc();
    const ctl = new SubscriptionsController(access as unknown as MerchantAccess, s as unknown as SubscriptionsService);
    const calls: Array<[string, 'require' | 'requireActive', () => Promise<unknown>]> = [
      ['subscriptions:read', 'require', () => ctl.plans(user, M)],
      ['subscriptions:write', 'require', () => ctl.createPlan(user, M, { name: 'Pro', amount: '9.99', interval: 'month' })],
      ['subscriptions:read', 'require', () => ctl.plan(user, M, ID)],
      ['subscriptions:write', 'require', () => ctl.updatePlan(user, M, ID, { active: false })],
      ['subscriptions:read', 'require', () => ctl.settings(user, M)],
      ['subscriptions:write', 'require', () => ctl.updateSettings(user, M, { retryDays: [1, 3] })],
      ['subscriptions:read', 'require', () => ctl.list(user, M)],
      ['subscriptions:read', 'require', () => ctl.summary(user, M)],
      ['subscriptions:read', 'require', () => ctl.dunning(user, M)],
      ['subscriptions:write', 'requireActive', () => ctl.create(user, M, { planId: ID })],
      ['subscriptions:read', 'require', () => ctl.get(user, M, ID)],
      ['subscriptions:write', 'require', () => ctl.change(user, M, ID, { quantity: 2 })],
      ['subscriptions:write', 'require', () => ctl.cancelPendingChange(user, M, ID)],
      ['subscriptions:write', 'require', () => ctl.cancel(user, M, ID, { atPeriodEnd: true })],
      ['subscriptions:write', 'require', () => ctl.resume(user, M, ID)],
      ['subscriptions:write', 'require', () => ctl.retry(user, M, ID)],
      ['subscriptions:write', 'require', () => ctl.testAdvance(user, M, ID, { outcome: 'decline' })],
    ];
    for (const [permission, kind, call] of calls) {
      access.require.mockClear();
      access.requireActive.mockClear();
      await call();
      expect(access[kind].mock.calls, permission).toEqual([[M, 'user-1', permission]]);
    }
    expect(s.cancel).toHaveBeenCalledWith(merchant, 'test', { kind: 'user', id: 'user-1' }, ID, { atPeriodEnd: true });
    expect(s.list).toHaveBeenCalledWith(M, 'test', { status: undefined, planId: undefined, customerId: undefined, search: undefined, limit: undefined, cursor: undefined });
    expect(s.testAdvance).toHaveBeenCalledWith(merchant, 'test', ID, { outcome: 'decline' });
    expect(s.updateSettings).toHaveBeenCalledWith(merchant, { kind: 'user', id: 'user-1' }, { retryDays: [1, 3] });
  });

  it('refuses without a signed-in user', async () => {
    const access = { require: vi.fn(), requireActive: vi.fn() };
    const ctl = new SubscriptionsController(access as unknown as MerchantAccess, svc() as unknown as SubscriptionsService);
    await expect(ctl.list(undefined, M)).rejects.toBeInstanceOf(UnauthorizedException);
    expect(access.require).not.toHaveBeenCalled();
  });
});

describe('SubscriptionsApiController (server API)', () => {
  it('acts as the key, in its mode, and creates through idempotency', async () => {
    const s = svc();
    const idem = { run: vi.fn(async (_scope: unknown, _key: unknown, _body: unknown, fn: () => Promise<unknown>) => fn()) };
    const ctl = new SubscriptionsApiController(s as unknown as SubscriptionsService, idem as unknown as ApiIdempotencyService);
    const key = { merchant, mode: 'live', apiKeyId: 'k1' } as unknown as ApiPrincipal;
    await ctl.create(key, 'idem-1', { planId: ID });
    expect(idem.run).toHaveBeenCalledWith({ merchantId: M, mode: 'live', route: 'subscriptions.create' }, 'idem-1', { planId: ID }, expect.any(Function), { required: false });
    expect(s.create).toHaveBeenCalledWith(merchant, 'live', { kind: 'api_key', id: 'k1' }, { planId: ID });
    await ctl.createPlan(key, undefined, { name: 'Pro' });
    expect(idem.run).toHaveBeenLastCalledWith({ merchantId: M, mode: 'live', route: 'plans.create' }, undefined, { name: 'Pro' }, expect.any(Function), { required: false });
    expect(s.createPlan).toHaveBeenCalledWith(merchant, 'live', { kind: 'api_key', id: 'k1' }, { name: 'Pro' });
    await ctl.plans(key, 'true');
    expect(s.listPlans).toHaveBeenCalledWith(M, 'live', { active: 'true', limit: undefined, cursor: undefined });
    await ctl.plan(key, ID);
    await ctl.list(key, 'active');
    expect(s.list).toHaveBeenCalledWith(M, 'live', { status: 'active', planId: undefined, customerId: undefined, limit: undefined, cursor: undefined });
    await ctl.get(key, ID);
    await ctl.change(key, ID, { quantity: 3 });
    await ctl.cancel(key, ID, {});
    await ctl.resume(key, ID);
    for (const f of [s.getPlan, s.get, s.change, s.cancel, s.resume]) expect(f).toHaveBeenCalledTimes(1);
    expect(s.cancel).toHaveBeenCalledWith(merchant, 'live', { kind: 'api_key', id: 'k1' }, ID, {});
  });
});

describe('SubscriptionPublicController (the customer)', () => {
  it('shows the offer, opens its checkout, and starts a trial — live as the signed-in user, test with an outcome', async () => {
    const s = svc();
    const ctl = new SubscriptionPublicController(s as unknown as SubscriptionsService);
    await ctl.view('tok');
    await ctl.checkout('tok');
    await ctl.startTrial(user, 'tok', { method: 'card', cardId: ID });
    await ctl.testStartTrial('tok', { method: 'wallet', outcome: 'decline' });
    expect(s.publicView).toHaveBeenCalledWith('tok');
    expect(s.openCheckout).toHaveBeenCalledWith('tok');
    expect(s.startTrialFromPage).toHaveBeenNthCalledWith(1, 'tok', { payer: { userId: 'user-1', stepUp: true } }, { method: 'card', cardId: ID });
    expect(s.startTrialFromPage).toHaveBeenNthCalledWith(2, 'tok', { test: true, outcome: 'decline' }, { method: 'wallet', cardId: undefined });
    expect(() => ctl.startTrial(undefined, 'tok', { method: 'wallet' })).toThrow(UnauthorizedException);
  });

  it("lets a signed-in user see and manage only their own", async () => {
    const s = svc();
    const ctl = new SubscriptionPublicController(s as unknown as SubscriptionsService);
    expect(await ctl.mine(user)).toMatchObject({ data: [{ id: ID }] });
    await ctl.mineOne(user, ID);
    await ctl.cancel(user, ID, { reason: 'Moving' });
    await ctl.resume(user, ID);
    await ctl.updateMethod({ sub: 'user-1', stepUp: false }, ID, { method: 'wallet' });
    expect(s.mineOne).toHaveBeenCalledWith('user-1', ID);
    expect(s.cancelMine).toHaveBeenCalledWith('user-1', ID, 'Moving');
    expect(s.resumeMine).toHaveBeenCalledWith('user-1', ID);
    expect(s.updateMethodMine).toHaveBeenCalledWith({ userId: 'user-1', stepUp: false }, ID, { method: 'wallet', cardId: undefined });
    await expect(ctl.mine(undefined)).rejects.toBeInstanceOf(UnauthorizedException);
  });
});
