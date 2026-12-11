import { describe, expect, it } from 'vitest';
import {
  BadRequestException,
  ForbiddenException,
  HttpException,
  NotFoundException,
  type ArgumentsHost,
} from '@nestjs/common';
import type { Redis } from 'ioredis';
import { DomainError, ErrorCode } from '@finfusion/dto';
import { AllExceptionsFilter } from '../filters/all-exceptions.filter.js';
import { IdempotencyService } from '../idempotency/idempotency.service.js';
import { TraceContext } from '../trace/trace-context.js';

/**
 * The uniform error envelope (doc 12 Â§3) and the idempotency primitive (Â§2) â€”
 * both inherited by every service, neither tested where they live until the
 * Phase 0â€“7 audit.
 */

function render(err: unknown) {
  const out: { status?: number; body?: { error: Record<string, unknown> } } = {};
  const res = {
    status(n: number) {
      out.status = n;
      return this;
    },
    json(b: { error: Record<string, unknown> }) {
      out.body = b;
    },
  };
  const host = { switchToHttp: () => ({ getResponse: () => res }) } as unknown as ArgumentsHost;
  TraceContext.run({ traceId: 'trace-1' }, () => new AllExceptionsFilter().catch(err, host));
  return out;
}

describe('AllExceptionsFilter', () => {
  it('renders a domain error with its own code and status', () => {
    const out = render(new DomainError(ErrorCode.INSUFFICIENT_FUNDS, 'Not enough.'));
    expect(out.status).toBe(422);
    expect(out.body?.error).toMatchObject({ code: 'insufficient_funds', message: 'Not enough.', traceId: 'trace-1' });
  });

  it('turns class-validator messages into details', () => {
    const out = render(new BadRequestException(['amount must be positive', 'currency is required']));
    expect(out.status).toBe(400);
    expect(out.body?.error).toMatchObject({
      code: 'validation_error',
      message: 'Validation failed.',
      details: [{ issue: 'amount must be positive' }, { issue: 'currency is required' }],
    });
  });

  it('maps HTTP statuses to stable codes', () => {
    expect(render(new ForbiddenException('No.')).body?.error).toMatchObject({ code: 'forbidden', message: 'No.' });
    expect(render(new NotFoundException()).body?.error.code).toBe('not_found');
    expect(render(new HttpException('Slow down', 429)).body?.error).toMatchObject({
      code: 'rate_limited',
      message: 'Slow down',
    });
    expect(render(new HttpException({ error: 'Teapot' }, 418)).body?.error).toMatchObject({
      code: 'validation_error',
      message: 'Teapot',
    });
    expect(render(new HttpException({}, 409)).body?.error).toMatchObject({ code: 'conflict', message: 'Request failed.' });
    expect(render(new HttpException('Bad gateway', 502)).body?.error.code).toBe('internal_error');
  });

  it('never leaks an unexpected errorâ€™s message or stack', () => {
    const out = render(new Error('password=hunter2 at db.ts:42'));
    expect(out.status).toBe(500);
    expect(out.body?.error).toEqual({ code: 'internal_error', message: 'An unexpected error occurred.', traceId: 'trace-1' });
  });
});

/** Enough of ioredis for the service: GET, SET with EX and NX, DEL. */
function fakeRedis() {
  const store = new Map<string, string>();
  const redis = {
    store,
    get: async (k: string) => store.get(k) ?? null,
    set: async (k: string, v: string, ...args: unknown[]) => {
      if (args.includes('NX') && store.has(k)) return null;
      store.set(k, v);
      return 'OK';
    },
    del: async (k: string) => (store.delete(k) ? 1 : 0),
  };
  return redis;
}

describe('IdempotencyService', () => {
  it('runs the work once and replays the stored result for the same key', async () => {
    const redis = fakeRedis();
    const idem = new IdempotencyService(redis as unknown as Redis);
    let runs = 0;
    const work = async () => ({ status: 201, body: { id: `tx-${++runs}` } });
    expect(await idem.run('p2p', 'k1', work)).toEqual({ status: 201, body: { id: 'tx-1' } });
    expect(await idem.run('p2p', 'k1', work)).toEqual({ status: 201, body: { id: 'tx-1' } });
    expect(runs).toBe(1);
    // A different scope is a different key.
    expect((await idem.run('topup', 'k1', work)).body).toEqual({ id: 'tx-2' });
    expect([...redis.store.keys()].some((k) => k.endsWith(':lock'))).toBe(false); // locks released
  });

  it('refuses a concurrent duplicate while the first is still running', async () => {
    const idem = new IdempotencyService(fakeRedis() as unknown as Redis);
    let release!: () => void;
    const first = idem.run(
      'p2p',
      'k2',
      () => new Promise<{ status: number; body: unknown }>((r) => (release = () => r({ status: 200, body: 1 }))),
    );
    await new Promise((r) => setTimeout(r, 0));
    await expect(idem.run('p2p', 'k2', async () => ({ status: 200, body: 2 }))).rejects.toMatchObject({
      code: ErrorCode.IDEMPOTENCY_CONFLICT,
    });
    release();
    expect((await first).body).toBe(1);
  });

  it('stores nothing when the work fails, so a retry runs again', async () => {
    const idem = new IdempotencyService(fakeRedis() as unknown as Redis);
    await expect(idem.run('p2p', 'k3', async () => Promise.reject(new Error('ledger down')))).rejects.toThrow(
      /ledger down/,
    );
    expect((await idem.run('p2p', 'k3', async () => ({ status: 201, body: 'ok' }))).body).toBe('ok');
  });
});
