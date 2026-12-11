import { describe, expect, it, vi } from 'vitest';
import type { AuthUser } from '@finfusion/platform';
import { WebhooksController } from '../webhooks.controller.js';
import type { WebhooksService } from '../webhooks.service.js';
import type { SandboxClock } from '../../acquiring/sandbox-clock.js';
import { MAX_ATTEMPTS } from '../policy.js';

const M = '11111111-1111-4111-8111-111111111111';
const E = '22222222-2222-4222-8222-222222222222';
const D = '33333333-3333-4333-8333-333333333333';
const user = { sub: 'user-1', stepUp: true } as unknown as AuthUser;

function build() {
  const svc = {
    eventTypes: vi.fn(() => [{ type: 'payment.succeeded' }]),
    list: vi.fn(async () => []),
    create: vi.fn(async () => ({})),
    get: vi.fn(async () => ({})),
    update: vi.fn(async () => ({})),
    remove: vi.fn(async () => undefined),
    revealSecret: vi.fn(async () => ({ secret: 's' })),
    rotateSecret: vi.fn(async () => ({})),
    sendTest: vi.fn(async () => ({})),
    redrive: vi.fn(async () => ({ queued: 0 })),
    deliveries: vi.fn(async () => ({ data: [], meta: {} })),
    delivery: vi.fn(async () => ({})),
    resend: vi.fn(async () => ({})),
    eventLog: vi.fn(async () => ({ data: [], meta: {} })),
    event: vi.fn(async () => ({})),
  };
  const ctl = new WebhooksController(svc as unknown as WebhooksService, { dayLengthSeconds: 60 } as SandboxClock);
  return { ctl, svc };
}

describe('WebhooksController', () => {
  it('passes the teammate, their step-up and the route ids to the service', async () => {
    const { ctl, svc } = build();
    await ctl.create(user, M, { url: 'https://x.example/h', events: ['*'], mode: 'live' });
    expect(svc.create).toHaveBeenCalledWith(M, { sub: 'user-1', stepUp: true }, { url: 'https://x.example/h', events: ['*'], mode: 'live' });
    await ctl.revealSecret(user, M, E);
    expect(svc.revealSecret).toHaveBeenCalledWith(M, { sub: 'user-1', stepUp: true }, E);
    await ctl.rotateSecret(user, M, E, { graceHours: 0 });
    expect(svc.rotateSecret).toHaveBeenCalledWith(M, { sub: 'user-1', stepUp: true }, E, { graceHours: 0 });
    await ctl.get(user, M, E);
    await ctl.update(user, M, E, { enabled: false });
    expect(svc.update).toHaveBeenCalledWith(M, 'user-1', E, { enabled: false });
    await ctl.remove(user, M, E);
    await ctl.sendTest(user, M, E);
    await ctl.redrive(user, M, E, {});
    await ctl.deliveries(user, M, E, 'dead', 'payment.succeeded', '10', undefined);
    expect(svc.deliveries).toHaveBeenCalledWith(M, 'user-1', E, { status: 'dead', eventType: 'payment.succeeded', limit: '10', cursor: undefined });
    await ctl.delivery(user, M, D);
    await ctl.resend(user, M, D);
    expect(svc.resend).toHaveBeenCalledWith(M, 'user-1', D);
    await ctl.event(user, M, E);
    for (const fn of [svc.get, svc.remove, svc.sendTest, svc.redrive, svc.delivery, svc.event]) expect(fn).toHaveBeenCalledTimes(1);
  });

  it('lists endpoints as a whole list, in every mode unless one is asked for', async () => {
    const { ctl, svc } = build();
    expect(await ctl.list(user, M)).toEqual({ data: [], meta: { nextCursor: null, hasMore: false } });
    expect(svc.list).toHaveBeenLastCalledWith(M, 'user-1', undefined);
    await ctl.list(user, M, 'live');
    expect(svc.list).toHaveBeenLastCalledWith(M, 'user-1', 'live');
  });

  it('defaults the event log to test mode and refuses a nonsense mode', async () => {
    const { ctl, svc } = build();
    await ctl.events(user, M);
    expect(svc.eventLog).toHaveBeenLastCalledWith(M, 'user-1', 'test', { limit: undefined, cursor: undefined, type: undefined, objectId: undefined });
    expect(() => ctl.events(user, M, 'prod')).toThrow();
  });

  it('publishes the retry policy with the event types, including the sandbox day', () => {
    const { ctl } = build();
    expect(ctl.eventTypes()).toMatchObject({ data: [{ type: 'payment.succeeded' }], policy: { maxAttempts: MAX_ATTEMPTS, sandboxDaySeconds: 60, signatureToleranceSeconds: 300 } });
  });
});
