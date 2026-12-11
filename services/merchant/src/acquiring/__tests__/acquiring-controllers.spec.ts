import { UnauthorizedException } from '@nestjs/common';
import { describe, expect, it, vi, type Mock } from 'vitest';
import type { AuthUser } from '@finfusion/platform';
import { CheckoutController } from '../checkout.controller.js';
import { AcquiringApiController } from '../acquiring-api.controller.js';
import { AcquiringPortalController } from '../acquiring-portal.controller.js';
import type { ApiPrincipal } from '../../api-keys/api-keys.service.js';

/**
 * The acquiring controllers as the wiring they are: who is acting, in which
 * mode, with which permission, and that lists come back in the doc-12
 * envelope. Behaviour lives in the services and their integration suites.
 */

type Stub = Record<string, Mock>;

/** A service whose every method resolves to `{ called: name }`, recording its arguments. */
function stub(overrides: Record<string, unknown> = {}): Stub {
  const target: Stub = {};
  return new Proxy(target, {
    get: (t, key: string) => {
      t[key] ??= vi.fn().mockResolvedValue(key in overrides ? overrides[key] : { called: key });
      return t[key];
    },
  });
}

const user = { sub: 'user-1', tier: 'tier1', stepUp: true } as AuthUser;
const M = '11111111-1111-4111-8111-111111111111';
const ID = '22222222-2222-4222-8222-222222222222';

describe('checkout controller (the customer’s side)', () => {
  function build() {
    const page = stub();
    const acquiring = stub();
    const links = stub();
    const customers = stub({ mine: [{ id: 'm1' }] });
    const ctl = new CheckoutController(page as never, acquiring as never, links as never, customers as never);
    return { ctl, page, acquiring, links, customers };
  }

  it('pays as the signed-in customer, carrying their tier and step-up', async () => {
    const { ctl, acquiring } = build();
    await ctl.pay(user, ID, { method: 'wallet' });
    expect(acquiring.pay).toHaveBeenCalledWith(ID, { userId: 'user-1', tier: 'tier1', stepUp: true }, { method: 'wallet' });
    await ctl.confirm(user, ID);
    expect(acquiring.confirm).toHaveBeenCalledWith(ID, 'user-1');
    const plain: AuthUser = { sub: 'user-2' };
    await ctl.pay(plain, ID, { method: 'card', cardId: ID });
    expect(acquiring.pay).toHaveBeenLastCalledWith(ID, { userId: 'user-2', tier: undefined, stepUp: false }, { method: 'card', cardId: ID });
  });

  it('refuses to pay or list without a signed-in customer', () => {
    const { ctl } = build();
    expect(() => ctl.pay(undefined, ID, { method: 'wallet' })).toThrow(UnauthorizedException);
    expect(() => ctl.revokeMandate(undefined, ID)).toThrow(UnauthorizedException);
  });

  it('serves the public routes and passes the Origin header to buttons', async () => {
    const { ctl, page, acquiring, links } = build();
    await ctl.session(ID);
    await ctl.testPay(ID, { method: 'card', outcome: 'succeed' });
    await ctl.testConfirm(ID, { code: '424242' });
    await ctl.link('AbCdEfGhIj');
    await ctl.openLink('AbCdEfGhIj', { amount: '5.00' });
    await ctl.button(ID, 'https://shop.example');
    await ctl.buttonSession(ID, 'https://shop.example', {});
    expect(page.view).toHaveBeenCalledWith(ID);
    expect(acquiring.testPay).toHaveBeenCalledWith(ID, { method: 'card', outcome: 'succeed' });
    expect(acquiring.testConfirm).toHaveBeenCalledWith(ID, { code: '424242' });
    expect(links.openLink).toHaveBeenCalledWith('AbCdEfGhIj', { amount: '5.00' });
    expect(links.publicButton).toHaveBeenCalledWith(ID, 'https://shop.example');
    expect(links.buttonSession).toHaveBeenCalledWith(ID, 'https://shop.example', {});
  });

  it('lists the customer’s saved methods in the envelope, and revokes as them', async () => {
    const { ctl, customers } = build();
    expect(await ctl.mandates(user)).toMatchObject({ data: [{ id: 'm1' }], meta: { hasMore: false, nextCursor: null } });
    await ctl.revokeMandate(user, ID);
    expect(customers.revokeMine).toHaveBeenCalledWith('user-1', ID);
  });
});

describe('merchant server API controller', () => {
  const key = { apiKeyId: 'key-1', keyId: 'ffk_test_x', merchant: { id: M }, mode: 'test', permissions: [] } as unknown as ApiPrincipal;

  function build() {
    const svc = {
      sessions: stub(),
      acquiring: stub(),
      refunds: stub(),
      orders: stub(),
      customers: stub({ mandatesFor: [{ id: 'md' }] }),
      queries: stub(),
      // Idempotency runs the work, so the delegation underneath is visible.
      idempotency: {
        run: vi.fn((_s: unknown, _k: unknown, _b: unknown, work: () => Promise<unknown>, _opts: { required: boolean }) => work()),
      },
    };
    const ctl = new AcquiringApiController(
      svc.sessions as never,
      svc.acquiring as never,
      svc.refunds as never,
      svc.orders as never,
      svc.customers as never,
      svc.queries as never,
      svc.idempotency as never,
    );
    return { ctl, ...svc };
  }

  it('acts as the key’s merchant in the key’s mode, through idempotency where money moves', async () => {
    const { ctl, sessions, acquiring, refunds, customers, idempotency } = build();
    await ctl.createSession(key, 'idem-0001', { amount: '5.00' });
    expect(sessions.create).toHaveBeenCalledWith(key.merchant, 'test', { amount: '5.00' }, { source: 'api', createdBy: { kind: 'api_key', id: 'key-1' } });
    await ctl.charge(key, 'idem-0002', { mandateId: ID, amount: '5.00' });
    expect(acquiring.charge).toHaveBeenCalledWith(key.merchant, 'test', { mandateId: ID, amount: '5.00' });
    await ctl.refund(key, 'idem-0003', { paymentId: ID });
    expect(refunds.create).toHaveBeenCalledWith(key.merchant, 'test', { paymentId: ID }, { kind: 'api_key', id: 'key-1' });
    await ctl.createCustomer(key, undefined, { email: 'a@b.co' });
    expect(customers.create).toHaveBeenCalledWith(M, 'test', { email: 'a@b.co' });
    const routes = idempotency.run.mock.calls.map((c) => [(c[0] as { route: string }).route, c[4].required]);
    expect(routes).toEqual([
      ['checkout.sessions.create', false],
      ['payments.charge', true],
      ['refunds.create', true],
      ['customers.create', false],
    ]);
  });

  it('reads within the merchant and mode, and wraps whole lists in the envelope', async () => {
    const { ctl, sessions, queries, refunds, orders, customers } = build();
    await ctl.listSessions(key, '5', undefined, 'open');
    await ctl.session(key, ID);
    await ctl.expire(key, ID);
    await ctl.payments(key, '10', 'c', 'succeeded', 'card', ID);
    await ctl.payment(key, ID);
    await ctl.listRefunds(key);
    await ctl.getRefund(key, ID);
    await ctl.listOrders(key, undefined, undefined, 'fulfilled', 'ORD-1');
    await ctl.order(key, ID);
    await ctl.listCustomers(key, undefined, undefined, 'a@b.co');
    await ctl.customer(key, ID);
    await ctl.updateCustomer(key, ID, { name: 'N' });
    await ctl.revokeMandate(key, ID);
    await ctl.events(key, undefined, undefined, 'payment.succeeded', ID);
    expect(sessions.list).toHaveBeenCalledWith(M, 'test', { limit: '5', cursor: undefined, status: 'open' });
    expect(queries.list).toHaveBeenCalledWith(M, 'test', { limit: '10', cursor: 'c', status: 'succeeded', method: 'card', customerId: ID });
    expect(orders.list).toHaveBeenCalledWith(M, 'test', { limit: undefined, cursor: undefined, fulfillment: 'fulfilled', search: 'ORD-1' });
    expect(refunds.get).toHaveBeenCalledWith(M, 'test', ID);
    expect(customers.update).toHaveBeenCalledWith(M, 'test', ID, { name: 'N' });
    expect(customers.revokeByMerchant).toHaveBeenCalledWith(M, 'test', ID);
    expect(queries.events).toHaveBeenCalledWith(M, 'test', { limit: undefined, cursor: undefined, type: 'payment.succeeded', objectId: ID });
    expect(await ctl.mandates(key, ID)).toMatchObject({ data: [{ id: 'md' }], meta: { hasMore: false } });
  });
});

describe('merchant portal acquiring controller', () => {
  function build() {
    const merchant = { id: M, displayName: 'Shop' };
    const access = { require: vi.fn().mockResolvedValue({ merchant, role: 'owner' }), requireActive: vi.fn().mockResolvedValue({ merchant, role: 'owner' }) };
    const svc = {
      sessions: stub(),
      refunds: stub(),
      orders: stub(),
      customers: stub({ get: { id: ID, name: 'C' }, mandatesFor: [{ id: 'md' }] }),
      queries: stub(),
      links: stub(),
      settings: stub({ get: { accentColor: null } }),
      clock: { dayLengthSeconds: 60 },
      // The real store's contract, without the store: run the work, or refuse a missing key.
      idempotency: {
        run: vi.fn(async (_scope: unknown, key: string | undefined, _body: unknown, work: () => Promise<unknown>) => {
          if (!key) throw Object.assign(new Error('Send an Idempotency-Key header'), { code: 'validation_error' });
          return work();
        }),
      },
    };
    const ctl = new AcquiringPortalController(
      access as never,
      svc.sessions as never,
      svc.refunds as never,
      svc.orders as never,
      svc.customers as never,
      svc.queries as never,
      svc.links as never,
      svc.settings as never,
      svc.clock as never,
      svc.idempotency as never,
    );
    return { ctl, access, merchant, ...svc };
  }

  it('asks for the permission each route needs, before touching anything', async () => {
    const { ctl, access } = build();
    const calls: Array<[string, () => Promise<unknown>]> = [
      ['payments:read', () => ctl.payments(user, M)],
      ['payments:read', () => ctl.overview(user, M)],
      ['payments:read', () => ctl.payment(user, M, ID)],
      ['payments:refund', () => ctl.refund(user, M, ID, { amount: '1.00' }, 'idem-refund-1')],
      ['payments:read', () => ctl.listRefunds(user, M)],
      ['payments:read', () => ctl.listOrders(user, M)],
      ['payments:read', () => ctl.order(user, M, ID)],
      ['orders:write', () => ctl.fulfil(user, M, ID, { status: 'fulfilled' })],
      ['orders:write', () => ctl.note(user, M, ID, { text: 'hi' })],
      ['customers:read', () => ctl.listCustomers(user, M)],
      ['customers:write', () => ctl.createCustomer(user, M, { name: 'N' })],
      ['customers:read', () => ctl.customer(user, M, ID)],
      ['customers:write', () => ctl.updateCustomer(user, M, ID, { name: 'N' })],
      ['customers:write', () => ctl.revokeMandate(user, M, ID)],
      ['customers:read', () => ctl.mandates(user, M, ID)],
      ['payments:read', () => ctl.listSessions(user, M)],
      ['checkout:manage', () => ctl.createSession(user, M, { amount: '1.00' })],
      ['payments:read', () => ctl.session(user, M, ID)],
      ['checkout:manage', () => ctl.expire(user, M, ID)],
      ['merchant:read', () => ctl.listLinks(user, M)],
      ['checkout:manage', () => ctl.createLink(user, M, { title: 'L' })],
      ['merchant:read', () => ctl.link(user, M, ID)],
      ['checkout:manage', () => ctl.updateLink(user, M, ID, { active: false })],
      ['merchant:read', () => ctl.listButtons(user, M)],
      ['checkout:manage', () => ctl.createButton(user, M, { name: 'B' })],
      ['checkout:manage', () => ctl.updateButton(user, M, ID, { active: false })],
      ['pos:operate', () => ctl.posSession(user, M, { amount: '1.00' })],
      ['pos:operate', () => ctl.posStatus(user, M, ID)],
      ['pos:operate', () => ctl.posCancel(user, M, ID)],
      ['merchant:read', () => ctl.getSettings(user, M)],
      ['checkout:manage', () => ctl.putSettings(user, M, { collectEmail: true })],
    ];
    for (const [permission, call] of calls) {
      access.require.mockClear();
      access.requireActive.mockClear();
      await call();
      const asked = [...access.require.mock.calls, ...access.requireActive.mock.calls];
      expect(asked, permission).toEqual([[M, 'user-1', permission]]);
    }
  });

  it('refunds as the teammate, with their step-up, in the chosen mode — under the Idempotency-Key it was sent', async () => {
    const { ctl, refunds, merchant, idempotency } = build();
    await ctl.refund(user, M, ID, { amount: '1.00', reason: 'r' }, 'idem-refund-2', 'live');
    expect(refunds.create).toHaveBeenCalledWith(merchant, 'live', { amount: '1.00', reason: 'r', paymentId: ID }, { kind: 'user', id: 'user-1', stepUp: true });
    expect(idempotency.run).toHaveBeenCalledWith(
      { merchantId: M, mode: 'live', route: 'portal.refunds.create' },
      'idem-refund-2',
      { amount: '1.00', reason: 'r', paymentId: ID },
      expect.any(Function),
      { required: true },
    );
  });

  it('refuses a refund without an Idempotency-Key (doc 12 §2) before refunding anything', async () => {
    const { ctl, refunds } = build();
    await expect(ctl.refund(user, M, ID, { amount: '1.00' }, undefined, 'live')).rejects.toThrow(/Idempotency-Key/);
    expect(refunds.create).not.toHaveBeenCalled();
  });

  it('passes the dashboard window and the payments table’s filters through as given', async () => {
    const { ctl, queries } = build();
    await ctl.overview(user, M, 'live', '7');
    expect(queries.overview).toHaveBeenCalledWith(M, 'live', { days: '7' });
    await ctl.payments(user, M, 'test', '20', 'c', 'succeeded', 'card', ID, 'ORD', 'pos', '2026-10-01', '2026-10-15');
    expect(queries.list).toHaveBeenLastCalledWith(M, 'test', {
      limit: '20',
      cursor: 'c',
      status: 'succeeded',
      method: 'card',
      customerId: ID,
      search: 'ORD',
      source: 'pos',
      from: '2026-10-01',
      to: '2026-10-15',
    });
  });

  it('defaults to test mode, refuses a nonsense mode, and adds the settlement day to settings', async () => {
    const { ctl, queries } = build();
    await ctl.payments(user, M);
    expect(queries.list).toHaveBeenCalledWith(M, 'test', expect.any(Object));
    await expect(ctl.payments(user, M, 'prod')).rejects.toMatchObject({ code: 'validation_error' });
    expect(await ctl.getSettings(user, M)).toMatchObject({ settlementDaySeconds: 60 });
    expect(await ctl.customer(user, M, ID)).toMatchObject({ id: ID, mandates: [{ id: 'md' }] });
  });
});
