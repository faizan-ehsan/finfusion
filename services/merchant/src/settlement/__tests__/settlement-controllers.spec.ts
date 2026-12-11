import { describe, expect, it, vi } from 'vitest';
import { SettlementsController } from '../settlement.controller.js';
import { SettlementsApiController } from '../settlement-api.controller.js';

/**
 * The controllers are thin, and what they decide is who may: each route asks
 * for the permission it names, in the mode it was given, and hands the service
 * exactly what it was sent. Checked here against stand-ins so a route that
 * asks for the wrong permission fails a test rather than a review.
 */

const merchant = { id: 'm1', ownerUserId: 'u1' };
const user = { sub: 'u1', stepUp: false } as never;

function portal() {
  const access = { require: vi.fn().mockResolvedValue({ merchant }), requireActive: vi.fn().mockResolvedValue({ merchant }) };
  const settlement = {
    balance: vi.fn().mockResolvedValue({ object: 'balance' }),
    list: vi.fn().mockResolvedValue({ data: [] }),
    get: vi.fn().mockResolvedValue({ id: 's1' }),
    testRun: vi.fn().mockResolvedValue({ data: [] }),
    exportCsv: vi.fn().mockResolvedValue({ body: 'line\r\n', filename: 'run.csv' }),
  };
  const withdrawals = { list: vi.fn().mockResolvedValue({ data: [] }), create: vi.fn() };
  const statements = { statement: vi.fn().mockResolvedValue({ object: 'statement' }), csv: vi.fn(), pdf: vi.fn() };
  const ctl = new SettlementsController(access as never, settlement as never, withdrawals as never, statements as never, { run: vi.fn() } as never);
  return { ctl, access, settlement, withdrawals, statements };
}

describe('the portal routes', () => {
  it('read with finance:read, in the mode asked for (test by default)', async () => {
    const { ctl, access, settlement, withdrawals, statements } = portal();
    await ctl.balance(user, 'm1', 'live');
    expect(settlement.balance).toHaveBeenCalledWith('m1', 'live');
    await ctl.list(user, 'm1', undefined, 'completed', 'USD', '10', 'c');
    expect(settlement.list).toHaveBeenCalledWith('m1', 'test', { status: 'completed', asset: 'USD', limit: '10', cursor: 'c' });
    await ctl.get(user, 'm1', 's1', 'live');
    expect(settlement.get).toHaveBeenCalledWith('m1', 'live', 's1');
    const set = vi.fn();
    await ctl.exportRun(user, 'm1', 's1', { set }, 'live');
    expect(settlement.exportCsv).toHaveBeenCalledWith('m1', 'live', 's1');
    expect(set).toHaveBeenCalledWith(expect.objectContaining({ 'content-disposition': 'attachment; filename="run.csv"' }));
    await ctl.withdrawalList(user, 'm1', 'succeeded', '5', undefined);
    expect(withdrawals.list).toHaveBeenCalledWith('m1', { status: 'succeeded', limit: '5', cursor: undefined });
    await ctl.statement(user, 'm1', 'live', '2026-10-01', '2026-10-10', 'USD');
    expect(statements.statement).toHaveBeenCalledWith(merchant, 'live', { from: '2026-10-01', to: '2026-10-10', asset: 'USD' });
    for (const call of access.require.mock.calls) expect(call).toEqual(['m1', 'u1', 'finance:read']);
    expect(access.require).toHaveBeenCalledTimes(6);
  });

  it('runs a test settlement for whoever manages the sandbox', async () => {
    const { ctl, access, settlement } = portal();
    await ctl.testRun(user, 'm1', { includeReserve: true }, 'test');
    expect(access.require).toHaveBeenCalledWith('m1', 'u1', 'developers:manage');
    expect(settlement.testRun).toHaveBeenCalledWith(merchant, 'test', { includeReserve: true });
  });

  it('refuses anyone not signed in', async () => {
    const { ctl } = portal();
    await expect(ctl.balance(undefined, 'm1', 'live')).rejects.toThrow();
  });
});

describe('the server API', () => {
  it('reads runs and the balance in the key’s own mode', async () => {
    const settlement = {
      list: vi.fn().mockResolvedValue({ data: [] }),
      get: vi.fn().mockResolvedValue({ id: 's1' }),
      balance: vi.fn().mockResolvedValue({ object: 'balance' }),
    };
    const ctl = new SettlementsApiController(settlement as never);
    const key = { merchant, mode: 'live', apiKeyId: 'k1' } as never;
    await ctl.list(key, 'pending', 'USD', '20', undefined);
    expect(settlement.list).toHaveBeenCalledWith('m1', 'live', { status: 'pending', asset: 'USD', limit: '20', cursor: undefined });
    await ctl.get(key, 's1');
    expect(settlement.get).toHaveBeenCalledWith('m1', 'live', 's1');
    await ctl.balance(key);
    expect(settlement.balance).toHaveBeenCalledWith('m1', 'live');
  });
});
