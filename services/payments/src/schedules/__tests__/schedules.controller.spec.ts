import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthUser } from '@finfusion/platform';
import { SchedulesController } from '../schedules.controller.js';
import { SchedulerInternalController } from '../scheduler-internal.controller.js';
import type { SchedulesService } from '../schedules.service.js';
import { AutopayInternalController } from '../../autopay/autopay-internal.controller.js';
import type { AutopayService } from '../../autopay/autopay.service.js';

/**
 * Schedules, and the three internal triggers that drive the timed work.
 *
 * The internal controllers are the ones worth the words. Each of them makes
 * money move on somebody's behalf without a session behind it — `runDue()`
 * executes standing orders, `runDue()` on auto-pay pays bills, `reminders()`
 * messages people. The only thing between them and the open internet is a
 * shared key check written out longhand in each file, and until this spec
 * nothing asserted that any of the three actually performed it.
 *
 * They are also deliberately absent from the gateway route table, so this is
 * defence in depth rather than the only lock. Both should hold.
 */

function schedules() {
  const service = {
    create: vi.fn(async () => ({ id: 'sch-1' })),
    list: vi.fn(async () => ({ data: [], meta: {} })),
    view: vi.fn(async () => ({ id: 'sch-1' })),
    runs: vi.fn(async () => []),
    update: vi.fn(async () => ({ id: 'sch-1' })),
    cancel: vi.fn(async () => ({ id: 'sch-1', status: 'cancelled' })),
    runDue: vi.fn(async () => ({ fired: 3, failed: 0 })),
  } as unknown as SchedulesService;
  return {
    service,
    controller: new SchedulesController(service),
    internal: new SchedulerInternalController(service),
  };
}

function autopay() {
  const service = {
    runDue: vi.fn(async () => ({ examined: 4, paid: 2 })),
    sendDueReminders: vi.fn(async () => 7),
  } as unknown as AutopayService;
  return { service, internal: new AutopayInternalController(service) };
}

const user = (over: Partial<AuthUser> = {}): AuthUser => ({ sub: 'u1', tier: 'tier2', ...over });
const dto = { to: '@ayesha', asset: 'USD', amount: '5.00', rule: 'monthly' } as never;

describe('creating a schedule', () => {
  it('refuses a request with no idempotency key', () => {
    const { controller } = schedules();
    expect(() => controller.create(user(), dto, undefined)).toThrow(/Idempotency-Key/i);
    expect(() => controller.create(user(), dto, 'short')).toThrow(/min 8 chars/i);
  });

  it('carries step-up, which is checked at creation and never at execution', async () => {
    // The service's rule, and the reason it matters here: a schedule fires
    // months later with nobody present to re-authenticate, so the whole
    // authority for every future run is the claim this controller passes once.
    const { controller, service } = schedules();
    await controller.create(user({ stepUp: true }), dto, 'idem-key-1234');
    expect(vi.mocked(service.create).mock.calls[0][0]).toMatchObject({
      userId: 'u1',
      hasStepUp: true,
    });
  });

  it('reports anything other than a literal true as no step-up', async () => {
    const { controller, service } = schedules();
    for (const claim of [undefined, false, 'true', 1, {}]) {
      vi.mocked(service.create).mockClear();
      await controller.create({ ...user(), stepUp: claim } as AuthUser, dto, 'idem-key-1234');
      expect(vi.mocked(service.create).mock.calls[0][0].hasStepUp).toBe(claim === true);
    }
  });
});

describe('reads and edits are scoped to the caller', () => {
  it('never takes an owner from anywhere but the token', async () => {
    const { controller, service } = schedules();
    const me = user({ sub: 'owner' });
    await controller.one(me, 'sch-1');
    await controller.runs(me, 'sch-1');
    await controller.update(me, 'sch-1', { paused: true } as never);
    await controller.cancel(me, 'sch-1');
    for (const fn of [service.view, service.runs, service.update, service.cancel]) {
      expect(vi.mocked(fn).mock.calls[0][0]).toBe('owner');
    }
  });

  it('passes the cursor through so pagination is not silently reset', async () => {
    const { controller, service } = schedules();
    await controller.list(user(), '25', 'cursor-abc');
    expect(vi.mocked(service.list).mock.calls[0][2]).toBe('cursor-abc');
  });
});

describe('every internal trigger checks the key', () => {
  const KEY = 'dev-internal-key';
  let saved: string | undefined;
  beforeEach(() => {
    saved = process.env.INTERNAL_API_KEY;
    process.env.INTERNAL_API_KEY = KEY;
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.INTERNAL_API_KEY;
    else process.env.INTERNAL_API_KEY = saved;
  });

  it('the scheduler refuses without it', async () => {
    const { internal } = schedules();
    await expect(internal.run(undefined)).rejects.toThrow(/internal key/i);
    await expect(internal.run('guess')).rejects.toThrow(/internal key/i);
  });

  it('the scheduler runs with it', async () => {
    const { internal, service } = schedules();
    await expect(internal.run(KEY)).resolves.toMatchObject({ fired: 3 });
    expect(vi.mocked(service.runDue)).toHaveBeenCalled();
  });

  it('auto-pay refuses both of its endpoints without it', async () => {
    const { internal } = autopay();
    await expect(internal.run(undefined)).rejects.toThrow(/internal key/i);
    await expect(internal.reminders(undefined)).rejects.toThrow(/internal key/i);
  });

  it('auto-pay runs both with it', async () => {
    const { internal, service } = autopay();
    await expect(internal.run(KEY)).resolves.toMatchObject({ paid: 2 });
    await expect(internal.reminders(KEY)).resolves.toEqual({ sent: 7 });
    expect(vi.mocked(service.sendDueReminders)).toHaveBeenCalled();
  });

  it('none of them takes a caller-supplied clock', () => {
    // Stated as arity, because it is the property that matters and it is easy
    // to break by adding "just a `now` parameter for testing". A caller who
    // could claim it was next year would fire every future schedule at once —
    // each exactly once, each correctly, and the account drained.
    const { internal } = schedules();
    const auto = autopay().internal;
    expect(internal.run).toHaveLength(1); // the key, and nothing else
    expect(auto.run).toHaveLength(1);
    expect(auto.reminders).toHaveLength(1);
  });
});
