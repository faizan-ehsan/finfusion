import { beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { BadRequestException, UnauthorizedException } from '@nestjs/common';
import type { EventEnvelope } from '@finfusion/events';
import { ActivityInternalController, MerchantPaymentsInternalController } from '../merchant-internal.controller.js';
import type { MerchantPaymentsService } from '../merchant-payments.service.js';

/**
 * The internal edge between the merchant service and this one: the key check
 * and the input validation, with the service faked. The behaviour behind it is
 * in `merchant-payments.int.spec.ts`.
 */

const KEY = 'dev-internal-key';

function fakeService() {
  return {
    authorize: vi.fn(async (x: unknown) => x),
    complete: vi.fn(async (id: string, entryId: string) => ({ id, entryId })),
    fail: vi.fn(async (id: string, reason: string) => ({ id, reason })),
    recordRefund: vi.fn(async (id: string, x: unknown) => ({ id, x })),
    ingestCardEvent: vi.fn(async () => ({ stored: true })),
  };
}

let svc: ReturnType<typeof fakeService>;
let ctl: MerchantPaymentsInternalController;
let feed: ActivityInternalController;

beforeEach(() => {
  process.env.INTERNAL_API_KEY = KEY;
  svc = fakeService();
  ctl = new MerchantPaymentsInternalController(svc as unknown as MerchantPaymentsService);
  feed = new ActivityInternalController(svc as unknown as MerchantPaymentsService);
});

function body(over: Record<string, unknown> = {}) {
  return {
    paymentId: randomUUID(),
    userId: randomUUID(),
    tier: 'tier1',
    hasStepUp: true,
    merchantId: randomUUID(),
    merchantName: 'Chai & Co',
    source: 'checkout',
    description: 'Order 17',
    asset: 'USD',
    amountMinor: '2500',
    ...over,
  };
}

describe('authorize', () => {
  it('refuses a caller without the internal key', () => {
    expect(() => ctl.authorize(undefined, body())).toThrow(UnauthorizedException);
    expect(() => ctl.authorize('wrong', body())).toThrow(UnauthorizedException);
    expect(svc.authorize).not.toHaveBeenCalled();
  });

  it('passes a well-formed request through with amounts as bigint', async () => {
    const b = body();
    await ctl.authorize(KEY, b);
    expect(svc.authorize).toHaveBeenCalledWith(
      expect.objectContaining({ paymentId: b.paymentId, amountMinor: 2500n, hasStepUp: true, source: 'checkout' }),
    );
  });

  it('treats anything but a literal true as no step-up', async () => {
    await ctl.authorize(KEY, body({ hasStepUp: 'true' }));
    expect(svc.authorize).toHaveBeenCalledWith(expect.objectContaining({ hasStepUp: false }));
  });

  it('bounds the free text it stores', async () => {
    await ctl.authorize(KEY, body({ merchantName: 'x'.repeat(200), description: 'y'.repeat(500) }));
    const arg = svc.authorize.mock.calls[0][0] as { merchantName: string; description: string };
    expect(arg.merchantName).toHaveLength(60);
    expect(arg.description).toHaveLength(200);
  });

  it.each([
    ['source', { source: 'carrier-pigeon' }],
    ['asset', { asset: 'usd' }],
    ['merchantName', { merchantName: '' }],
    ['paymentId', { paymentId: 'not-a-uuid' }],
    ['userId', { userId: 42 }],
    ['merchantId', { merchantId: undefined }],
    ['amountMinor (zero)', { amountMinor: '0' }],
    ['amountMinor (decimal)', { amountMinor: '25.00' }],
    ['amountMinor (number)', { amountMinor: 2500 }],
  ])('refuses a bad %s', (_name, over) => {
    expect(() => ctl.authorize(KEY, body(over))).toThrow(BadRequestException);
    expect(svc.authorize).not.toHaveBeenCalled();
  });
});

describe('complete, fail, refund', () => {
  it('checks the key on every route', () => {
    const id = randomUUID();
    expect(() => ctl.complete(undefined, id, { entryId: randomUUID() })).toThrow(UnauthorizedException);
    expect(() => ctl.fail(undefined, id, { reason: 'x' })).toThrow(UnauthorizedException);
    expect(() => ctl.refund(undefined, id, {})).toThrow(UnauthorizedException);
  });

  it('requires an entry id to complete, a reason to fail', () => {
    const id = randomUUID();
    expect(() => ctl.complete(KEY, id, {})).toThrow(BadRequestException);
    expect(() => ctl.fail(KEY, id, {})).toThrow(BadRequestException);
    expect(() => ctl.fail(KEY, id, { reason: '' })).toThrow(BadRequestException);
  });

  it('delegates when the input is right', async () => {
    const id = randomUUID();
    const entryId = randomUUID();
    await ctl.complete(KEY, id, { entryId });
    await ctl.fail(KEY, id, { reason: 'declined' });
    const refundId = randomUUID();
    await ctl.refund(KEY, id, { refundId, amountMinor: '500', entryId });
    expect(svc.complete).toHaveBeenCalledWith(id, entryId);
    expect(svc.fail).toHaveBeenCalledWith(id, 'declined');
    expect(svc.recordRefund).toHaveBeenCalledWith(id, { refundId, amountMinor: 500n, entryId });
  });

  it('refuses a refund without a positive integer amount', () => {
    const id = randomUUID();
    expect(() => ctl.refund(KEY, id, { refundId: randomUUID(), amountMinor: '-1', entryId: randomUUID() })).toThrow(
      BadRequestException,
    );
  });
});

describe('card events', () => {
  it('needs the key, then hands the envelope over whole', async () => {
    const env = { id: randomUUID() } as unknown as EventEnvelope;
    expect(() => feed.cardEvent(undefined, env)).toThrow(UnauthorizedException);
    await feed.cardEvent(KEY, env);
    expect(svc.ingestCardEvent).toHaveBeenCalledWith(env);
  });
});
