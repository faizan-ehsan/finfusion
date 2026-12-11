import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { harness, newUserId, type Harness } from './harness.js';
import { templates } from '../../ledger/templates.js';
import { coa } from '../../ledger/coa.js';
import { fxQuotes } from '../../db/schema.js';

let h: Harness;
beforeAll(async () => {
  h = await harness();
}, 60_000);
afterAll(async () => {
  await h.close();
});

const idem = (p: string) => `fx-${p}-${Math.random().toString(36).slice(2)}`;

async function funded(asset = 'USD', amountMinor = 1_000_00n): Promise<string> {
  const userId = newUserId();
  await h.ledger.postEntry(templates.demoFunding(userId, asset, amountMinor, idem('fund')));
  return userId;
}

describe('FxService — rates', () => {
  it('prices the requested pairs', async () => {
    const rates = await h.fx.rates([
      { from: 'USD', to: 'PKR' },
      { from: 'EUR', to: 'USD' },
    ]);
    expect(rates.length).toBe(2);
    for (const r of rates) expect(Number(r.rate)).toBeGreaterThan(0);
  });

  it('builds a rate board with sparklines and change %', async () => {
    const board = await h.fx.rateBoard('USD');
    expect(board.length).toBeGreaterThan(5);
    for (const row of board) {
      expect(row.to).toBe('USD');
      expect(row.spark.length).toBe(20);
      expect(Number(row.rate)).toBeGreaterThan(0);
      expect(Number.isFinite(row.changePct)).toBe(true);
    }
  });
});

describe('FxService — quotes', () => {
  it('issues a quote whose net + fee equals the gross', async () => {
    const userId = await funded();
    const q = await h.fx.quote(userId, 'USD', 'PKR', '100');
    expect(Number(q.netToAmount) + Number(q.fee)).toBeCloseTo(Number(q.grossToAmount), 2);
    expect(q.ttlSeconds).toBe(30);
    expect(new Date(q.expiresAt).getTime()).toBeGreaterThan(Date.now());
  });

  it('refuses a quote between identical assets', async () => {
    await expect(h.fx.quote(await funded(), 'USD', 'USD', '10')).rejects.toThrow(/differ/i);
  });

  it('refuses a non-positive amount', async () => {
    const userId = await funded();
    await expect(h.fx.quote(userId, 'USD', 'PKR', '0')).rejects.toThrow(/positive/i);
  });

  it('refuses an unknown asset', async () => {
    await expect(h.fx.quote(await funded(), 'USD', 'NOPE', '10')).rejects.toThrow(/unknown/i);
  });

  it('refuses an amount too small to be representable in the target scale', async () => {
    // A dust amount of PKR converts to strictly less than one satoshi.
    const userId = await funded('PKR', 1n);
    await expect(h.fx.quote(userId, 'PKR', 'BTC', '0.01')).rejects.toThrow(/too small/i);
  });
});

describe('FxService — convert', () => {
  it('moves both legs and books the spread as income', async () => {
    const userId = await funded('USD', 1_000_00n);
    const q = await h.fx.quote(userId, 'USD', 'PKR', '100');
    const feeBefore = await h.ledger.accountBalance(coa.fees('FX', 'PKR').code);

    const result = await h.fx.convert(userId, q.id, idem('conv'));
    expect(result.status).toBe('converted');
    expect(result.entries.length).toBe(2);

    expect(await h.ledger.accountBalance(coa.user(userId, 'USD').code)).toBe(900_00n);
    const pkr = await h.ledger.accountBalance(coa.user(userId, 'PKR').code);
    expect(pkr).toBeGreaterThan(0n);

    const feeAfter = await h.ledger.accountBalance(coa.fees('FX', 'PKR').code);
    expect(feeAfter).toBeGreaterThan(feeBefore);
  });

  it('marks the quote used and refuses a second conversion', async () => {
    const userId = await funded();
    const q = await h.fx.quote(userId, 'USD', 'PKR', '10');
    await h.fx.convert(userId, q.id, idem('once'));
    await expect(h.fx.convert(userId, q.id, idem('twice'))).rejects.toThrow(/already used/i);
  });

  it('refuses an expired quote', async () => {
    const userId = await funded();
    const q = await h.fx.quote(userId, 'USD', 'PKR', '10');
    // Age the quote rather than waiting 30 seconds.
    await h.db.db
      .update(fxQuotes)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(fxQuotes.id, q.id));
    await expect(h.fx.convert(userId, q.id, idem('expired'))).rejects.toThrow(/expired/i);
  });

  it("refuses another user's quote", async () => {
    const owner = await funded();
    const q = await h.fx.quote(owner, 'USD', 'PKR', '10');
    await expect(h.fx.convert(newUserId(), q.id, idem('steal'))).rejects.toThrow(/not found/i);
  });

  it('refuses an unknown quote id', async () => {
    await expect(
      h.fx.convert(newUserId(), '00000000-0000-0000-0000-000000000000', idem('ghost')),
    ).rejects.toThrow(/not found/i);
  });

  it('refuses a convert the user cannot fund, leaving both balances untouched', async () => {
    const userId = await funded('USD', 5_00n);
    const q = await h.fx.quote(userId, 'USD', 'PKR', '100');
    await expect(h.fx.convert(userId, q.id, idem('poor'))).rejects.toThrow(/insufficient/i);
    expect(await h.ledger.accountBalance(coa.user(userId, 'USD').code)).toBe(5_00n);
    expect(await h.ledger.accountBalance(coa.user(userId, 'PKR').code)).toBe(0n);
  });

  it('keeps the ledger balanced after a conversion', async () => {
    const userId = await funded();
    const q = await h.fx.quote(userId, 'USD', 'PKR', '25');
    await h.fx.convert(userId, q.id, idem('bal'));
    await h.invariant.run();
    expect(h.invariant.lastResult.ok).toBe(true);
  }, 30_000);
});

describe('FxService — alerts', () => {
  it('creates, lists and deletes an alert', async () => {
    const userId = newUserId();
    const created = await h.fx.createAlert(userId, 'USD', 'PKR', 'above', '300');
    expect(created.id).toBeTruthy();
    expect((await h.fx.listAlerts(userId)).length).toBe(1);
    await h.fx.deleteAlert(userId, created.id);
    expect(await h.fx.listAlerts(userId)).toEqual([]);
  });

  it('refuses a malformed threshold', async () => {
    await expect(h.fx.createAlert(newUserId(), 'USD', 'PKR', 'above', 'abc')).rejects.toThrow(
      /threshold/i,
    );
  });

  it("refuses to delete another user's alert", async () => {
    const owner = newUserId();
    const a = await h.fx.createAlert(owner, 'USD', 'PKR', 'below', '200');
    await expect(h.fx.deleteAlert(newUserId(), a.id)).rejects.toThrow(/not found/i);
  });
});

describe('FxService — auto-convert rules', () => {
  it('creates, toggles and deletes a rule', async () => {
    const userId = newUserId();
    const rule = await h.fx.createRule(userId, 'USD', 'PKR', 'above', '250', '10');
    expect(rule.enabled).toBe(true);

    const off = await h.fx.setRuleEnabled(userId, rule.id, false);
    expect(off.enabled).toBe(false);

    expect((await h.fx.listRules(userId)).length).toBe(1);
    await h.fx.deleteRule(userId, rule.id);
    expect(await h.fx.listRules(userId)).toEqual([]);
  });

  it('refuses a non-positive rule amount', async () => {
    await expect(
      h.fx.createRule(newUserId(), 'USD', 'PKR', 'above', '250', '0'),
    ).rejects.toThrow(/positive/i);
  });

  it("refuses to toggle or delete another user's rule", async () => {
    const owner = newUserId();
    const rule = await h.fx.createRule(owner, 'USD', 'PKR', 'above', '250', '10');
    await expect(h.fx.setRuleEnabled(newUserId(), rule.id, false)).rejects.toThrow(/not found/i);
    await expect(h.fx.deleteRule(newUserId(), rule.id)).rejects.toThrow(/not found/i);
  });
});

describe('FxJobsService', () => {
  it('fires a crossed alert and records it', async () => {
    const userId = newUserId();
    // Threshold far below the live rate, so the crossing is certain.
    const alert = await h.fx.createAlert(userId, 'USD', 'PKR', 'above', '1');
    await h.fxJobs.tick();
    const [after] = await h.fx.listAlerts(userId);
    expect(after.lastFiredAt).not.toBeNull();
    await h.fx.deleteAlert(userId, alert.id);
  }, 60_000);

  it('executes a crossed auto-convert rule against a funded wallet', async () => {
    const userId = await funded('USD', 500_00n);
    const rule = await h.fx.createRule(userId, 'USD', 'PKR', 'above', '1', '10');
    await h.fxJobs.tick();

    expect(await h.ledger.accountBalance(coa.user(userId, 'USD').code)).toBe(490_00n);
    expect(await h.ledger.accountBalance(coa.user(userId, 'PKR').code)).toBeGreaterThan(0n);
    await h.fx.deleteRule(userId, rule.id);
  }, 60_000);

  it('garbage-collects expired unused quotes', async () => {
    const userId = await funded();
    const q = await h.fx.quote(userId, 'USD', 'PKR', '10');
    await h.db.db
      .update(fxQuotes)
      .set({ expiresAt: new Date(Date.now() - 60_000) })
      .where(eq(fxQuotes.id, q.id));

    await h.fxJobs.tick();

    const rows = await h.db.db.select().from(fxQuotes).where(eq(fxQuotes.id, q.id));
    expect(rows.length).toBe(0);
  }, 60_000);
});
