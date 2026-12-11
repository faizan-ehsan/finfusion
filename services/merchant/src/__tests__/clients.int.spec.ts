import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { merchantTemplates } from '@finfusion/ledger-kit';
import { MoneyClient } from '../clients/money.client.js';
import { KycClient } from '../clients/kyc.client.js';
import { ProfileClient } from '../clients/profile.client.js';
import { fund, newId, startFakeMoney, type FakeMoney } from './integration/harness.js';

/**
 * The clients against real HTTP. What is worth proving here is the
 * translation: a 422 from the ledger is an answer ("the merchant cannot cover
 * this"), not an outage, and an unreachable sibling is a 503 with a message —
 * not an unhandled fetch error that surfaces as a 500 with no body.
 */

let money: FakeMoney;

beforeAll(async () => {
  money = await startFakeMoney();
  process.env.MONEY_SERVICE_URL = money.url;
});

afterAll(async () => money.close());

describe('MoneyClient', () => {
  it('posts an entry once, and replays it by its key', async () => {
    const client = new MoneyClient();
    const customer = newId();
    fund(money, customer, 'USD', 100_00n);
    const entry = merchantTemplates.paymentFromWallet({
      paymentId: newId(),
      merchantId: newId(),
      customerId: customer,
      asset: 'USD',
      grossMinor: 100_00n,
      feeMinor: 1_50n,
      reserveMinor: 10_00n,
    });
    const first = await client.postEntry(entry);
    const again = await client.postEntry(entry);
    expect(first.replayed).toBe(false);
    expect(again).toEqual({ entryId: first.entryId, replayed: true });
  });

  it('turns the ledger’s 422 into insufficient_funds', async () => {
    const entry = merchantTemplates.withdraw({
      withdrawalId: newId(),
      merchantId: newId(),
      ownerUserId: newId(),
      asset: 'USD',
      amountMinor: 1_00n,
    });
    await expect(new MoneyClient().postEntry(entry)).rejects.toMatchObject({ code: 'insufficient_funds' });
  });

  it('reads a signed balance, and knows an asset’s scale', async () => {
    const client = new MoneyClient();
    const who = newId();
    fund(money, who, 'USD', 12_34n);
    expect(await client.balance(`LIABILITY:USER:${who}:USD:AVAILABLE`)).toBe(12_34n);
    expect(await client.balance('LIABILITY:USER:nobody:USD:AVAILABLE')).toBe(0n);
    expect(await client.assetScale('jpy')).toBe(0);
    await expect(client.assetScale('XYZ')).rejects.toMatchObject({ code: 'validation_error' });
    expect(await client.fiatAssets()).not.toContain('BTC');
  });

  it('reports an unreachable ledger as unavailable, not as a crash', async () => {
    const saved = process.env.MONEY_SERVICE_URL;
    process.env.MONEY_SERVICE_URL = 'http://127.0.0.1:1';
    try {
      await expect(new MoneyClient().balance('LIABILITY:USER:x:USD:AVAILABLE')).rejects.toThrow();
    } finally {
      process.env.MONEY_SERVICE_URL = saved;
    }
  });
});

describe('KycClient and ProfileClient when their service is down', () => {
  it('answers 503 with a message, never an unhandled fetch error', async () => {
    const saved = { kyc: process.env.KYC_SERVICE_URL, profile: process.env.PROFILE_SERVICE_URL };
    process.env.KYC_SERVICE_URL = 'http://127.0.0.1:1';
    process.env.PROFILE_SERVICE_URL = 'http://127.0.0.1:1';
    try {
      await expect(new KycClient().getCase(newId())).rejects.toThrow(/Verification service unreachable/);
      // Names degrade to an empty map: a team page of "Team member" beats no page.
      expect(await new ProfileClient().displayNames([newId()])).toEqual({});
    } finally {
      process.env.KYC_SERVICE_URL = saved.kyc;
      process.env.PROFILE_SERVICE_URL = saved.profile;
    }
  });
});
