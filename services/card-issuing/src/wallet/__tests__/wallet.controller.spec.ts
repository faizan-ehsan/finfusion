import { NotFoundException, UnauthorizedException } from '@nestjs/common';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AuthUser } from '@finfusion/platform';
import { WalletController } from '../wallet.controller.js';
import type { WalletTokensService } from '../wallet-tokens.service.js';
import type { AuthorizationsService } from '../../authorizations/authorizations.service.js';
import type { IdempotencyService } from '../../network/idempotency.service.js';
import { SimulatorEnabledGuard } from '../../network/simulator.guard.js';

/**
 * The wallet routes' wiring (P5.11). What the tokens *do* is asserted against
 * real Postgres in `wallet.int.spec.ts`; this is about what reaches the
 * services, in what order, and what never leaves the server.
 */

const user = { sub: 'user-1' } as AuthUser;
const KEY = 'tap-key-0001';

function controller() {
  const wallet = {
    list: vi.fn().mockResolvedValue([{ id: 'tok-1' }]),
    provision: vi.fn().mockResolvedValue({ id: 'tok-1' }),
    remove: vi.fn().mockResolvedValue({ id: 'tok-1', status: 'removed' }),
    refFor: vi.fn().mockResolvedValue({ tokenRef: 'wtk_apl_secret', asset: 'USD' }),
  };
  const auth = { authorize: vi.fn().mockResolvedValue({ status: 'approved' }) };
  const idem = {
    run: vi.fn((_u: string, _r: string, _k: string | undefined, _b: unknown, work: () => unknown) =>
      work(),
    ),
  };
  return {
    api: new WalletController(
      wallet as unknown as WalletTokensService,
      auth as unknown as AuthorizationsService,
      idem as unknown as IdempotencyService,
    ),
    wallet,
    auth,
    idem,
  };
}

describe('wallet routes', () => {
  it('lists in the doc-12 envelope', async () => {
    const { api, wallet } = controller();
    const res = await api.list(user, 'card-1');
    expect(wallet.list).toHaveBeenCalledWith('card-1', 'user-1');
    expect(res.meta).toEqual({ count: 1, hasMore: false, nextCursor: null });
  });

  it('provisions for the caller, with the DTO untouched', async () => {
    const { api, wallet } = controller();
    const dto = { wallet: 'apple_pay' as const, deviceName: 'Ayesha’s iPhone' };
    await api.provision(user, 'card-1', dto);
    expect(wallet.provision).toHaveBeenCalledWith('card-1', 'user-1', dto);
  });

  it('removes by card and token, in that order', async () => {
    const { api, wallet } = controller();
    await api.remove(user, 'card-1', 'tok-1');
    expect(wallet.remove).toHaveBeenCalledWith('card-1', 'user-1', 'tok-1');
  });

  it('a tap authorizes with the wallet token as a contactless purchase in the card’s currency', async () => {
    const { api, auth, idem } = controller();
    await api.tap(user, 'card-1', 'tok-1', { merchantId: 'mrc-daily-grocer', amount: '4.20' }, KEY);

    expect(auth.authorize).toHaveBeenCalledWith(
      {
        token: 'wtk_apl_secret',
        merchantId: 'mrc-daily-grocer',
        amount: '4.20',
        asset: 'USD',
        channel: 'contactless',
      },
      'user-1',
    );
    // The token reference is resolved server-side and is not part of the
    // remembered request body — only the token *id* is.
    expect(idem.run).toHaveBeenCalledWith(
      'user-1',
      'authorize',
      KEY,
      { tokenId: 'tok-1', merchantId: 'mrc-daily-grocer', amount: '4.20' },
      expect.any(Function),
    );
  });

  const callers: Array<[string, (api: WalletController) => unknown]> = [
    ['list', (api) => api.list(undefined, 'card-1')],
    ['provision', (api) => api.provision(undefined, 'card-1', {} as never)],
    ['remove', (api) => api.remove(undefined, 'card-1', 'tok-1')],
    ['tap', (api) => api.tap(undefined, 'card-1', 'tok-1', {} as never, KEY)],
  ];
  for (const [name, call] of callers) {
    it(`${name} refuses a request with no subject before touching anything`, async () => {
      const { api, wallet, auth, idem } = controller();
      await expect(async () => call(api)).rejects.toThrow(UnauthorizedException);
      for (const spy of Object.values(wallet)) expect(spy).not.toHaveBeenCalled();
      expect(auth.authorize).not.toHaveBeenCalled();
      expect(idem.run).not.toHaveBeenCalled();
    });
  }
});

describe('the simulator flag', () => {
  const original = process.env.CARD_NETWORK_SIMULATOR_ENABLED;
  afterEach(() => {
    if (original === undefined) delete process.env.CARD_NETWORK_SIMULATOR_ENABLED;
    else process.env.CARD_NETWORK_SIMULATOR_ENABLED = original;
  });

  it('lets requests through when on — the sandbox default', () => {
    delete process.env.CARD_NETWORK_SIMULATOR_ENABLED;
    expect(new SimulatorEnabledGuard().canActivate()).toBe(true);
  });

  it('answers 404 when off, as if the routes did not exist', () => {
    process.env.CARD_NETWORK_SIMULATOR_ENABLED = 'false';
    // A 403 would advertise a feature that is merely switched off.
    expect(() => new SimulatorEnabledGuard().canActivate()).toThrow(NotFoundException);
  });
});
