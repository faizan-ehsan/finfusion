import { UnauthorizedException } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import type { AuthUser } from '@finfusion/platform';
import { CardsController } from '../cards.controller.js';
import type { CardsService } from '../cards.service.js';

/**
 * The controller layer, tested as the thin thing it is.
 *
 * ## What is worth testing in a file of decorators
 *
 * Three things, and all three have bitten this repository before:
 *
 * 1. **The list envelope.** Doc 12 requires `{ data, meta }` on every list
 *    route, and P4.9's audit found **29 endpoints** across fourteen controllers
 *    returning a bare `{ data }`. Two routes here build that envelope by hand,
 *    which means two places it can be wrong.
 *
 * 2. **The missing-user case.** `uid()` throws `UnauthorizedException` when the
 *    guard let a request through without a subject. If it returned `undefined`
 *    instead, every service call would run with `userId: undefined` and
 *    `ownedOrThrow` would answer 404 — an authorization failure wearing a
 *    not-found costume.
 *
 * 3. **Argument order.** `setFrozen(id, userId, frozen)` and
 *    `reveal(cardId, userId)` take two strings each. Swapping them type-checks
 *    perfectly and fails at runtime as "card not found". Asserting the call
 *    shape is the only thing that catches it, and it is the same class of bug
 *    the three-arity typecheck hole hid in P4.8.
 *
 * The service is a spy here on purpose: what the service *does* is covered by
 * `cards.int.spec.ts` against real Postgres. This file is about the wiring.
 */

const user = { sub: 'user-1' } as AuthUser;

function controller() {
  const cards = {
    create: vi.fn().mockResolvedValue({ id: 'card-1' }),
    list: vi.fn().mockResolvedValue([{ id: 'card-1' }, { id: 'card-2' }]),
    simulatedMerchants: vi.fn().mockResolvedValue([{ id: 'mrc-daily-grocer' }]),
    detail: vi.fn().mockResolvedValue({ card: { id: 'card-1' } }),
    reveal: vi.fn().mockResolvedValue({ pan: '4242424242424242', cvv: '123' }),
    setFrozen: vi.fn().mockResolvedValue({ id: 'card-1', status: 'frozen' }),
    updateControls: vi.fn().mockResolvedValue({ online: false }),
    updateLimits: vi.fn().mockResolvedValue([]),
    setPin: vi.fn().mockResolvedValue({ hasPin: true }),
    orderPhysical: vi.fn().mockResolvedValue({ id: 'order-1' }),
    orderFor: vi.fn().mockResolvedValue(null),
    transaction: vi.fn().mockResolvedValue({ transaction: { id: 'auth-1' } }),
  };
  return { api: new CardsController(cards as unknown as CardsService), cards };
}

describe('the list envelope doc 12 requires', () => {
  it('wraps the card list in data + meta', async () => {
    const { api } = controller();
    const res = await api.list(user);

    expect(res.data).toHaveLength(2);
    // `meta` is the half that was missing on 29 endpoints. A client paginating
    // on `hasMore` against a response that has no `meta` reads `undefined` as
    // "no more" and silently shows the first page forever.
    expect(res.meta).toEqual({ count: 2, hasMore: false, nextCursor: null });
  });

  it('wraps the merchant list the same way', async () => {
    const { api } = controller();
    const res = await api.merchants();
    expect(res.meta).toEqual({ count: 1, hasMore: false, nextCursor: null });
  });

  it('counts what it actually returns', async () => {
    const { api, cards } = controller();
    cards.list.mockResolvedValue([]);
    const res = await api.list(user);
    // A hard-coded count would pass the shape check and lie about the content.
    expect(res.meta.count).toBe(0);
  });
});

describe('a request with no subject', () => {
  /*
   * Every route, not a representative one.
   *
   * `uid()` is called once per handler, and a handler that forgot to call it
   * would pass a review and fail as a 404 in production. Enumerating them is
   * cheap and makes "we check this everywhere" a fact rather than a claim.
   */
  const callers: Array<[name: string, call: (api: CardsController) => unknown]> = [
    ['create', (api) => api.create(undefined, {} as never)],
    ['list', (api) => api.list(undefined)],
    ['detail', (api) => api.detail(undefined, 'card-1')],
    ['reveal', (api) => api.reveal(undefined, 'card-1', {})],
    ['freeze', (api) => api.freeze(undefined, 'card-1')],
    ['unfreeze', (api) => api.unfreeze(undefined, 'card-1')],
    ['controls', (api) => api.controls(undefined, 'card-1', {})],
    ['limits', (api) => api.limits(undefined, 'card-1', { limits: [] })],
    ['pin', (api) => api.pin(undefined, 'card-1', { pin: '3947' })],
    ['order', (api) => api.order(undefined, 'card-1', {} as never)],
    ['orderStatus', (api) => api.orderStatus(undefined, 'card-1')],
    ['transaction', (api) => api.transaction(undefined, 'card-1', 'auth-1')],
  ];

  for (const [name, call] of callers) {
    it(`${name} refuses it`, async () => {
      const { api } = controller();
      await expect(async () => call(api)).rejects.toThrow(UnauthorizedException);
    });
  }

  it('refuses a user object with no subject, not just a missing one', async () => {
    const { api } = controller();
    await expect(async () => api.list({} as AuthUser)).rejects.toThrow(UnauthorizedException);
  });
});

describe('what reaches the service', () => {
  it('passes the caller, not the card, as the user', async () => {
    const { api, cards } = controller();
    await api.detail(user, 'card-1');
    // `detail(cardId, userId)` — swapping these type-checks and surfaces as
    // "card not found" for every request.
    expect(cards.detail).toHaveBeenCalledWith('card-1', 'user-1');
  });

  it('freeze and unfreeze differ only in the flag', async () => {
    const { api, cards } = controller();
    await api.freeze(user, 'card-1');
    await api.unfreeze(user, 'card-1');

    expect(cards.setFrozen).toHaveBeenNthCalledWith(1, 'card-1', 'user-1', true);
    expect(cards.setFrozen).toHaveBeenNthCalledWith(2, 'card-1', 'user-1', false);
  });

  it('unwraps the limits from their envelope', async () => {
    const { api, cards } = controller();
    const limits = [{ window: 'daily', amount: '500' }];
    await api.limits(user, 'card-1', { limits } as never);
    // `SetLimitsDto` wraps the array; the service takes the array. Passing the
    // DTO through would give the service an object where it expects a list.
    expect(cards.updateLimits).toHaveBeenCalledWith('card-1', 'user-1', limits);
  });

  it('unwraps the PIN from its DTO', async () => {
    const { api, cards } = controller();
    await api.pin(user, 'card-1', { pin: '3947' });
    expect(cards.setPin).toHaveBeenCalledWith('card-1', 'user-1', '3947');
  });

  it('passes the create DTO through untouched', async () => {
    const { api, cards } = controller();
    const dto = { type: 'virtual', asset: 'USD', label: 'Subscriptions' };
    await api.create(user, dto as never);
    // The user comes *first* here and second everywhere else, because a card
    // does not exist yet. Worth pinning for exactly that reason.
    expect(cards.create).toHaveBeenCalledWith('user-1', dto);
  });

  it('reads the order status through the ownership-checked wrapper', async () => {
    const { api, cards } = controller();
    await api.orderStatus(user, 'card-1');
    /*
     * `orderFor`, not `liveOrder`.
     *
     * Both return the same view; only `orderFor` checks ownership first.
     * `liveOrder(cardId)` takes no user at all, so calling it here would let
     * anyone read anyone's delivery address given a card id — and it would look
     * identical in a diff.
     *
     * The stub deliberately has no `liveOrder` property, so a controller that
     * called it would fail here with "not a function" rather than quietly
     * passing.
     */
    expect(cards.orderFor).toHaveBeenCalledWith('card-1', 'user-1');
  });

  it('asks for a transaction by card and authorization, as the caller', async () => {
    const { api, cards } = controller();
    await api.transaction(user, 'card-1', 'auth-1');
    // Three strings. The service checks the *pair* — an authorization asked for
    // under a card it is not on is a 404 — so the order is load-bearing.
    expect(cards.transaction).toHaveBeenCalledWith('card-1', 'auth-1', 'user-1');
  });
});
