import { UnauthorizedException } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import type { AuthUser } from '@finfusion/platform';
import { NetworkController, ThreeDsController } from '../network.controller.js';
import type { AuthorizationsService } from '../../authorizations/authorizations.service.js';
import type { IdempotencyService } from '../idempotency.service.js';

/**
 * The network simulator's inbound adapter.
 *
 * ## The subject is passed through — a decision reversed in P5.10
 *
 * This file used to pin the opposite. Its argument was that a real network
 * addresses a card by token and authenticates with mutual TLS, not as the
 * cardholder; that the merchant, not the cardholder, will call these routes once
 * M06 exists; and so that passing the subject through "would break every
 * merchant flow the moment M06 exists".
 *
 * The premise is right and the conclusion was not. Today the only principal
 * these routes can see is a *cardholder's* JWT, so "authenticate and discard the
 * subject" meant every signed-in user was, in effect, an acquirer for every card:
 * anyone could capture, void, refund or dispute anyone's transactions by id. P05
 * §Security asks for IDOR protection by name.
 *
 * M06 will not reuse a cardholder JWT to act as a merchant — it needs its own
 * principal (an acquirer credential), and when it arrives the rule belongs in
 * `owns()` in the authorizations service: "the card's owner, or an acquirer
 * entitled to this merchant". That is one function to extend, which is the right
 * size for the decision. Until then, the owner or `SYSTEM`.
 *
 * ## Every route is idempotent
 *
 * Each handler goes through `IdempotencyService.run` with the caller, its route
 * name, the `Idempotency-Key` header and the body. The mock below simply runs
 * the work, so these tests pin the *wiring*; the behaviour is asserted against
 * real Postgres in `authorizations.int.spec.ts`.
 */

const user = { sub: 'user-1' } as AuthUser;
const KEY = 'test-key-0001';

function controllers() {
  const auth = {
    authorize: vi.fn().mockResolvedValue({ status: 'approved' }),
    capture: vi.fn().mockResolvedValue({ captureId: 'cap-1' }),
    void: vi.fn().mockResolvedValue({ released: '10.00' }),
    refund: vi.fn().mockResolvedValue({ refundId: 'ref-1' }),
    chargeback: vi.fn().mockResolvedValue({ chargebackId: 'cb-1' }),
    verifyThreeDs: vi.fn().mockResolvedValue(undefined),
    denyThreeDs: vi.fn().mockResolvedValue({ status: 'denied' }),
    reissueChallenge: vi.fn().mockResolvedValue({ status: 'pending_3ds' }),
  };
  const idem = {
    run: vi.fn((_u: string, _r: string, _k: string | undefined, _b: unknown, work: () => unknown) =>
      work(),
    ),
  };
  const service = auth as unknown as AuthorizationsService;
  return {
    network: new NetworkController(service, idem as unknown as IdempotencyService),
    threeDs: new ThreeDsController(service),
    auth,
    idem,
  };
}

describe('the caller is passed through, and every route is idempotent', () => {
  it('authorize addresses the card by token and names the caller', async () => {
    const { network, auth, idem } = controllers();
    const dto = {
      token: 'tok_1',
      merchantId: 'mrc-daily-grocer',
      amount: '42.50',
      asset: 'USD',
      channel: 'pos',
    };
    await network.authorize(user, dto as never, KEY);

    expect(auth.authorize).toHaveBeenCalledWith(dto, 'user-1');
    expect(idem.run).toHaveBeenCalledWith('user-1', 'authorize', KEY, dto, expect.any(Function));
  });

  it('capture forwards the optional amount, and the caller', async () => {
    const { network, auth } = controllers();
    await network.capture(user, { authorizationId: 'auth-1', amount: '30.00' }, KEY);
    expect(auth.capture).toHaveBeenCalledWith('auth-1', '30.00', 'user-1');
  });

  it('capture with no amount means all of it', async () => {
    const { network, auth } = controllers();
    await network.capture(user, { authorizationId: 'auth-1' }, KEY);
    // `undefined`, not `'0'` and not omitted — the service reads an absent
    // amount as "the whole authorization", and a zero would capture nothing.
    expect(auth.capture).toHaveBeenCalledWith('auth-1', undefined, 'user-1');
  });

  it('void releases by authorization, for the caller', async () => {
    const { network, auth } = controllers();
    await network.voidAuth(user, { authorizationId: 'auth-1' }, KEY);
    expect(auth.void).toHaveBeenCalledWith('auth-1', 'user-1');
  });

  it('refund and chargeback address a capture, not an authorization', async () => {
    const { network, auth } = controllers();
    await network.refund(
      user,
      { captureId: 'cap-1', amount: '5.00', reason: 'returned' },
      KEY,
    );
    await network.chargeback(
      user,
      { captureId: 'cap-1', amount: '5.00', reasonCode: '4853', reason: 'disputed' },
      KEY,
    );

    // Money only comes back from something that was taken. Addressing these by
    // authorization id would type-check and fail to find the row.
    expect(auth.refund).toHaveBeenCalledWith('cap-1', '5.00', 'returned', 'user-1');
    expect(auth.chargeback).toHaveBeenCalledWith('cap-1', '5.00', '4853', 'disputed', 'user-1');
  });

  /*
   * Enumerated, so a new route added without the wrapper fails here rather than
   * in production on the first network retry.
   */
  const routes: Array<[route: string, call: (c: NetworkController, u?: AuthUser) => unknown]> = [
    ['authorize', (c, u) => c.authorize(u, {} as never, KEY)],
    ['capture', (c, u) => c.capture(u, {} as never, KEY)],
    ['void', (c, u) => c.voidAuth(u, {} as never, KEY)],
    ['refund', (c, u) => c.refund(u, {} as never, KEY)],
    ['chargeback', (c, u) => c.chargeback(u, {} as never, KEY)],
  ];

  for (const [route, call] of routes) {
    it(`${route} goes through the idempotency store with the key and the caller`, async () => {
      const { network, idem } = controllers();
      await call(network, user);
      expect(idem.run).toHaveBeenCalledWith('user-1', route, KEY, {}, expect.any(Function));
    });

    it(`${route} refuses an unauthenticated caller before anything runs`, async () => {
      const { network, auth, idem } = controllers();
      await expect(async () => call(network, undefined)).rejects.toThrow(UnauthorizedException);
      // Before the service *and* before the idempotency store: an anonymous
      // request must not even claim a key.
      for (const spy of Object.values(auth)) expect(spy).not.toHaveBeenCalled();
      expect(idem.run).not.toHaveBeenCalled();
    });
  }
});

describe('3-D Secure is the cardholder talking', () => {
  it('passes the caller through, so a stranger cannot answer a challenge', async () => {
    const { threeDs, auth } = controllers();
    await threeDs.verify(user, { challengeId: 'ch-1', code: '123456' });

    // The subject is the third argument and it is load-bearing:
    // `verifyThreeDs` refuses a challenge whose authorization belongs to
    // someone else. Dropping it here would make every challenge answerable by
    // anyone holding its id.
    expect(auth.verifyThreeDs).toHaveBeenCalledWith('ch-1', '123456', 'user-1');
  });

  it('refuses an unauthenticated caller', async () => {
    const { threeDs, auth } = controllers();
    await expect(async () =>
      threeDs.verify(undefined, { challengeId: 'ch-1', code: '123456' }),
    ).rejects.toThrow(UnauthorizedException);
    expect(auth.verifyThreeDs).not.toHaveBeenCalled();
  });

  it('refuses a token with no subject', async () => {
    const { threeDs } = controllers();
    await expect(async () =>
      threeDs.verify({} as AuthUser, { challengeId: 'ch-1', code: '123456' }),
    ).rejects.toThrow(UnauthorizedException);
  });
});

describe('3-D Secure deny and reissue (P5.11)', () => {
  it('deny goes to denyThreeDs with no code, and never to verify', async () => {
    const { threeDs, auth } = controllers();
    await threeDs.verify(user, { challengeId: 'ch-1', decision: 'deny' });

    expect(auth.denyThreeDs).toHaveBeenCalledWith('ch-1', 'user-1');
    // A deny that fell through to verify would try to match an absent code,
    // count it as a wrong attempt, and leave the purchase alive.
    expect(auth.verifyThreeDs).not.toHaveBeenCalled();
  });

  it('an explicit approve is the same as no decision', async () => {
    const { threeDs, auth } = controllers();
    await threeDs.verify(user, { challengeId: 'ch-1', decision: 'approve', code: '654321' });
    expect(auth.verifyThreeDs).toHaveBeenCalledWith('ch-1', '654321', 'user-1');
    expect(auth.denyThreeDs).not.toHaveBeenCalled();
  });

  it('a new code is asked for by authorization, as the caller', async () => {
    const { threeDs, auth } = controllers();
    await threeDs.challenge(user, { authorizationId: 'auth-1' });
    expect(auth.reissueChallenge).toHaveBeenCalledWith('auth-1', 'user-1');
  });

  it('refuses an unauthenticated reissue or deny', async () => {
    const { threeDs, auth } = controllers();
    await expect(async () =>
      threeDs.challenge(undefined, { authorizationId: 'auth-1' }),
    ).rejects.toThrow(UnauthorizedException);
    await expect(async () =>
      threeDs.verify(undefined, { challengeId: 'ch-1', decision: 'deny' }),
    ).rejects.toThrow(UnauthorizedException);
    expect(auth.reissueChallenge).not.toHaveBeenCalled();
    expect(auth.denyThreeDs).not.toHaveBeenCalled();
  });
});
