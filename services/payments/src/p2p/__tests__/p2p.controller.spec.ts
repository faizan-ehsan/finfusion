import { describe, expect, it, vi } from 'vitest';
import type { AuthUser } from '@finfusion/platform';
import { P2pController } from '../p2p.controller.js';
import type { P2pService, PaymentRow, PaymentView, SendContext } from '../p2p.service.js';
import type { SendP2pDto } from '../p2p.dto.js';

/**
 * The controller's job is small but load-bearing: refuse requests that would be
 * unsafe to retry, translate the JWT into a send context, and never show one
 * user another user's payment. A stub service keeps those three concerns
 * visible; the service's own behaviour is covered against a real database in
 * the integration suite.
 */
function setup() {
  const calls: Array<{ ctx: SendContext; dto: SendP2pDto }> = [];
  const service = {
    send: vi.fn(async (ctx: SendContext, dto: SendP2pDto): Promise<PaymentView> => {
      calls.push({ ctx, dto });
      return {
        id: 'pay-1',
        status: 'settled',
        asset: dto.asset,
        amount: dto.amount,
        fee: '0.00',
        note: dto.note ?? null,
        entryId: 'entry-1',
        recipient: { userId: 'u2', displayName: 'Ayesha', tag: 'ayesha' },
        createdAt: new Date().toISOString(),
        replayed: false,
      };
    }),
    resolve: vi.fn(async (handle: string) => ({
      userId: 'u2',
      displayName: 'Ayesha',
      tag: handle.replace('@', ''),
      avatarKey: null,
      matchedOn: 'tag' as const,
    })),
    get: vi.fn(),
  } as unknown as P2pService;

  return { controller: new P2pController(service), service, calls };
}

const user = (over: Partial<AuthUser> = {}): AuthUser => ({
  sub: 'u1',
  tier: 'tier2',
  ...over,
});

const body: SendP2pDto = { to: '@ayesha', asset: 'USD', amount: '10.00' };

describe('P2pController — idempotency key', () => {
  // The guard throws synchronously, before the handler returns a promise —
  // asserted that way on purpose, so a refactor that made it async-and-swallowed
  // would fail here rather than silently letting the request through.
  it('refuses a send with no Idempotency-Key', () => {
    const { controller, service } = setup();
    // Generating one server-side would turn every network retry into a second
    // payment, which is the exact failure the header exists to prevent.
    expect(() => controller.send(user(), body, undefined)).toThrow(/Idempotency-Key/i);
    expect(service.send).not.toHaveBeenCalled();
  });

  it('refuses a key too short to be plausibly unique', () => {
    const { controller, service } = setup();
    expect(() => controller.send(user(), body, 'abc')).toThrow(/min 8 chars/i);
    expect(service.send).not.toHaveBeenCalled();
  });

  it('passes a valid key straight through to the service', async () => {
    const { controller, calls } = setup();
    await controller.send(user(), body, 'a-good-idempotency-key');
    expect(calls[0]?.ctx.idempotencyKey).toBe('a-good-idempotency-key');
  });
});

describe('P2pController — auth context', () => {
  it('takes the sender and tier from the token, never from the body', async () => {
    const { controller, calls } = setup();
    await controller.send(user({ sub: 'real-user', tier: 'tier1' }), body, 'idem-key-1234');
    expect(calls[0]?.ctx.userId).toBe('real-user');
    expect(calls[0]?.ctx.tier).toBe('tier1');
  });

  it('treats step-up as present only when the claim is exactly true', async () => {
    const { controller, calls } = setup();
    // A truthy-but-not-true claim (a string, a 1) must not unlock a large send.
    for (const [claim, expected] of [
      [true, true],
      [false, false],
      [undefined, false],
      ['true', false],
      [1, false],
    ] as const) {
      await controller.send(
        user({ stepUp: claim as never }),
        body,
        `idem-key-${String(claim)}-xxxx`,
      );
      expect(calls[calls.length - 1]?.ctx.hasStepUp, String(claim)).toBe(expected);
    }
  });
});

describe('P2pController — resolve', () => {
  it('requires a handle rather than resolving an empty string', () => {
    const { controller, service } = setup();
    expect(() => controller.resolve(undefined)).toThrow(/handle/i);
    expect(() => controller.resolve('')).toThrow(/handle/i);
    expect(service.resolve).not.toHaveBeenCalled();
  });

  it('returns the recipient for a handle', async () => {
    const { controller } = setup();
    await expect(controller.resolve('@ayesha')).resolves.toMatchObject({
      userId: 'u2',
      displayName: 'Ayesha',
    });
  });
});

describe('P2pController — reading one payment', () => {
  const row = (over: Partial<PaymentRow> = {}): PaymentRow =>
    ({
      id: 'pay-1',
      kind: 'p2p',
      fromUserId: 'u1',
      toUserId: 'u2',
      asset: 'USD',
      amountMinor: '1000',
      feeMinor: '0',
      usdMinor: '1000',
      status: 'settled',
      channel: 'tag',
      note: null,
      entryId: 'entry-1',
      idempotencyKey: 'k',
      requestHash: 'h',
      traceId: null,
      failureReason: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      ...over,
    });

  it('labels the direction and counterparty from the caller’s point of view', async () => {
    const { controller, service } = setup();
    (service.get as ReturnType<typeof vi.fn>).mockResolvedValue(row());

    const asSender = await controller.one(user({ sub: 'u1' }), 'pay-1');
    expect(asSender.direction).toBe('out');
    expect(asSender.counterpartyId).toBe('u2');

    const asRecipient = await controller.one(user({ sub: 'u2' }), 'pay-1');
    expect(asRecipient.direction).toBe('in');
    expect(asRecipient.counterpartyId).toBe('u1');
  });

  it('surfaces the failure reason on a failed payment', async () => {
    const { controller, service } = setup();
    (service.get as ReturnType<typeof vi.fn>).mockResolvedValue(
      row({ status: 'failed', failureReason: 'Insufficient funds', entryId: null }),
    );
    const view = await controller.one(user(), 'pay-1');
    expect(view.status).toBe('failed');
    expect(view.failureReason).toBe('Insufficient funds');
    expect(view.entryId).toBeNull();
  });
});
