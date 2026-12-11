import { describe, expect, it } from 'vitest';
import { createServer, type ServerResponse } from 'node:http';
import { DomainError } from '@finfusion/dto';
import { signWebhook, verifyWebhook, WEBHOOK_TOLERANCE_SECONDS } from '../signing.js';
import { guardedLookup, isPrivateAddress, postWebhook } from '../transport.js';
import {
  ALL_EVENTS,
  checkSubscribedEvents,
  checkWebhookUrl,
  MAX_ATTEMPTS,
  MIN_RETRY_MS,
  RETRY_DELAYS_SECONDS,
  retryDelayMs,
  subscribes,
} from '../policy.js';
import { describeFailure } from '../webhook-dispatcher.js';

const body = JSON.stringify({ id: 'evt', type: 'payment.succeeded', data: { amount: '25.00' } });
const now = 1_790_622_818;

function issueOf(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (e) {
    if (e instanceof DomainError) return e.details?.[0]?.issue;
    throw e;
  }
  return undefined;
}

describe('webhook signing', () => {
  it('verifies what it signs, against the raw body', () => {
    const header = signWebhook(['whsec_a'], String(now), body);
    // Doc 12 §7: `X-FF-Signature: t=<ts>,v1=<hmac>` — the timestamp travels in the header it signs.
    expect(header).toMatch(new RegExp(`^t=${now}, v1=[0-9a-f]{64}$`));
    expect(verifyWebhook({ secret: 'whsec_a', timestamp: String(now), signatureHeader: header, rawBody: body, nowSeconds: now })).toEqual({ ok: true });
    // The header alone is enough …
    expect(verifyWebhook({ secret: 'whsec_a', timestamp: undefined, signatureHeader: header, rawBody: body, nowSeconds: now })).toEqual({ ok: true });
    // … and a receiver written against the first version — v1 only, the time in X-FF-Timestamp — still verifies.
    expect(verifyWebhook({ secret: 'whsec_a', timestamp: String(now), signatureHeader: header.replace(/^t=\d+, /, ''), rawBody: body, nowSeconds: now })).toEqual({ ok: true });
  });

  it('refuses a changed body, a changed timestamp and the wrong secret', () => {
    const header = signWebhook(['whsec_a'], String(now), body);
    const check = (o: Partial<Parameters<typeof verifyWebhook>[0]>) =>
      verifyWebhook({ secret: 'whsec_a', timestamp: String(now), signatureHeader: header, rawBody: body, nowSeconds: now, ...o });
    expect(check({ rawBody: body.replace('25.00', '250.00') })).toEqual({ ok: false, reason: 'mismatch' });
    expect(check({ signatureHeader: header.replace(`t=${now}`, `t=${now + 1}`), nowSeconds: now + 1 })).toEqual({ ok: false, reason: 'mismatch' });
    expect(check({ secret: 'whsec_b' })).toEqual({ ok: false, reason: 'mismatch' });
    // Re-serialised JSON is not the bytes that were signed.
    expect(check({ rawBody: JSON.stringify(JSON.parse(body), null, 2) })).toEqual({ ok: false, reason: 'mismatch' });
  });

  it('refuses a stale timestamp either side of the tolerance, and accepts one inside it', () => {
    const header = signWebhook(['s'], String(now), body);
    const at = (n: number) => verifyWebhook({ secret: 's', timestamp: String(now), signatureHeader: header, rawBody: body, nowSeconds: n });
    expect(at(now + WEBHOOK_TOLERANCE_SECONDS)).toEqual({ ok: true });
    expect(at(now + WEBHOOK_TOLERANCE_SECONDS + 1)).toEqual({ ok: false, reason: 'stale' });
    expect(at(now - WEBHOOK_TOLERANCE_SECONDS - 1)).toEqual({ ok: false, reason: 'stale' });
  });

  it('signs with every secret during a rotation; either one verifies', () => {
    const header = signWebhook(['new', 'old'], String(now), body);
    expect(header.split(', ')).toHaveLength(3);
    for (const secret of ['new', 'old']) {
      expect(verifyWebhook({ secret, timestamp: String(now), signatureHeader: header, rawBody: body, nowSeconds: now }).ok).toBe(true);
    }
    expect(verifyWebhook({ secret: 'other', timestamp: String(now), signatureHeader: header, rawBody: body, nowSeconds: now }).ok).toBe(false);
  });

  it('says what is missing or malformed, and ignores versions it does not know', () => {
    expect(verifyWebhook({ secret: 's', timestamp: undefined, signatureHeader: 'v1=00', rawBody: body })).toEqual({ ok: false, reason: 'missing' });
    expect(verifyWebhook({ secret: 's', timestamp: 'yesterday', signatureHeader: 'v1=00', rawBody: body })).toEqual({
      ok: false,
      reason: 'malformed_timestamp',
    });
    const v0 = signWebhook(['s'], String(now), body).replace('v1=', 'v0=');
    expect(verifyWebhook({ secret: 's', timestamp: String(now), signatureHeader: v0, rawBody: body, nowSeconds: now }).ok).toBe(false);
    expect(() => signWebhook([], String(now), body)).toThrow();
  });
});

describe('subscribed events', () => {
  it('keeps known types, sorted and de-duplicated; * means everything', () => {
    expect(checkSubscribedEvents(['refund.succeeded', 'payment.succeeded', 'refund.succeeded'])).toEqual(['payment.succeeded', 'refund.succeeded']);
    expect(checkSubscribedEvents(['payment.succeeded', '*'])).toEqual([ALL_EVENTS]);
    expect(subscribes(['*'], 'anything.new')).toBe(true);
    expect(subscribes(['payment.succeeded'], 'refund.succeeded')).toBe(false);
  });

  it('refuses an empty list and an unknown type', () => {
    expect(issueOf(() => checkSubscribedEvents([]))).toBe('empty');
    expect(issueOf(() => checkSubscribedEvents(['payment.succeded']))).toBe('unknown_type');
  });
});

describe('webhook URLs', () => {
  it('takes https anywhere, and http to localhost only in a sandbox test endpoint', () => {
    expect(checkWebhookUrl('https://shop.example/hooks#frag', 'live', false)).toBe('https://shop.example/hooks');
    expect(checkWebhookUrl('http://localhost:4010/hooks', 'test', true)).toBe('http://localhost:4010/hooks');
    expect(issueOf(() => checkWebhookUrl('http://localhost:4010/hooks', 'live', true))).toBe('insecure_url');
    expect(issueOf(() => checkWebhookUrl('http://shop.example/hooks', 'test', true))).toBe('insecure_url');
    expect(issueOf(() => checkWebhookUrl('ftp://shop.example/hooks', 'test', true))).toBe('insecure_url');
  });

  it('refuses credentials, garbage, and — outside the sandbox — private addresses', () => {
    expect(issueOf(() => checkWebhookUrl('https://u:p@shop.example/h', 'test', true))).toBe('credentials');
    expect(issueOf(() => checkWebhookUrl('not a url at all', 'test', true))).toBe('malformed');
    expect(issueOf(() => checkWebhookUrl(42, 'test', true))).toBe('malformed');
    for (const url of ['https://localhost/h', 'https://10.1.2.3/h', 'https://169.254.169.254/latest', 'https://[::1]/h', 'https://db.internal/h']) {
      expect(issueOf(() => checkWebhookUrl(url, 'live', false)), url).toBe('private_address');
    }
  });
});

describe('retry schedule', () => {
  it('is eight attempts, then nothing', () => {
    expect(MAX_ATTEMPTS).toBe(8);
    expect(retryDelayMs(MAX_ATTEMPTS, 86_400)).toBeNull();
    expect(retryDelayMs(0, 86_400)).toBeNull();
  });

  it('follows the real-time schedule on a real day, within the jitter', () => {
    RETRY_DELAYS_SECONDS.forEach((seconds, i) => {
      expect(retryDelayMs(i + 1, 86_400, () => 0)).toBe(Math.round(seconds * 1000 * 0.9));
      expect(retryDelayMs(i + 1, 86_400, () => 1)).toBe(Math.round(seconds * 1000 * 1.1));
    });
  });

  it('compresses onto the sandbox clock, never below a second', () => {
    const total = RETRY_DELAYS_SECONDS.reduce((sum, _s, i) => sum + (retryDelayMs(i + 1, 60, () => 0.5) ?? 0), 0);
    expect(total).toBeGreaterThan(100_000);
    expect(total).toBeLessThan(130_000);
    expect(retryDelayMs(1, 60, () => 0)).toBe(MIN_RETRY_MS);
  });
});

describe('private addresses', () => {
  it.each([
    ['127.0.0.1', true],
    ['10.20.30.40', true],
    ['172.16.0.1', true],
    ['172.32.0.1', false],
    ['192.168.1.1', true],
    ['169.254.169.254', true],
    ['100.64.0.1', true],
    ['0.0.0.0', true],
    ['224.0.0.1', true],
    ['8.8.8.8', false],
    ['::1', true],
    ['[::1]', true],
    ['fe80::1', true],
    ['fd12:3456::1', true],
    ['::ffff:127.0.0.1', true],
    ['::ffff:8.8.8.8', false],
    ['2606:4700::1111', false],
    ['shop.example', false],
  ])('%s → %s', (address, expected) => {
    expect(isPrivateAddress(address)).toBe(expected);
  });
});

describe('the connect-time address check', () => {
  const resolve = (allowLocal: boolean, host: string, all: boolean) =>
    new Promise<{ err: NodeJS.ErrnoException | null; address: unknown; family?: number }>((done) =>
      guardedLookup(allowLocal)(host, { all }, (err, address, family) => done({ err, address, family })),
    );

  it('refuses a name that resolves only to private addresses — the DNS-rebinding case', async () => {
    const out = await resolve(false, 'localhost', false);
    expect(out.err?.code).toBe('EBLOCKED');
    expect(out.err?.message).toMatch(/resolves only to private addresses/);
  });

  it('hands the address back when local targets are allowed, in either calling style', async () => {
    const one = await resolve(true, 'localhost', false);
    expect(one.err).toBeNull();
    expect(isPrivateAddress(one.address as string)).toBe(true);
    const all = await resolve(true, 'localhost', true);
    expect(Array.isArray(all.address)).toBe(true);
  });

  it('passes a resolver failure through', async () => {
    const out = await resolve(true, 'no-such-host.invalid', false);
    expect(out.err).not.toBeNull();
  });
});

describe('transport', () => {
  async function receiver(handler: (res: ServerResponse) => void) {
    const server = createServer((req, res) => {
      req.resume();
      req.on('end', () => handler(res));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    return { url: `http://127.0.0.1:${port}/hook`, close: () => new Promise<void>((r) => server.close(() => r())) };
  }

  it('refuses a private address before connecting when local targets are off', async () => {
    const r = await postWebhook('http://127.0.0.1:9/hook', {}, '{}', { timeoutMs: 1000, allowLocal: false });
    expect(r).toMatchObject({ statusCode: null, permanent: true });
    expect(r.error).toMatch(/private or internal/);
    const viaDns = await postWebhook('http://localhost:9/hook', {}, '{}', { timeoutMs: 1000, allowLocal: false });
    expect(viaDns.permanent).toBe(true);
  });

  it('reads the first kilobyte of an answer and reports the status', async () => {
    const r1 = await receiver((res) => {
      res.writeHead(500, { 'content-type': 'text/plain' });
      res.end('x'.repeat(5000));
    });
    try {
      const out = await postWebhook(r1.url, { 'content-type': 'application/json' }, '{}', { timeoutMs: 2000, allowLocal: true });
      expect(out.statusCode).toBe(500);
      expect(out.body?.length).toBe(1024);
      expect(out.error).toBeNull();
      expect(describeFailure(out)).toBe('HTTP 500');
    } finally {
      await r1.close();
    }
  });

  it('does not follow a redirect, and says where it pointed', async () => {
    const r1 = await receiver((res) => {
      res.writeHead(302, { location: 'http://10.0.0.5/internal' });
      res.end();
    });
    try {
      const out = await postWebhook(r1.url, {}, '{}', { timeoutMs: 2000, allowLocal: true });
      expect(out.statusCode).toBe(302);
      expect(describeFailure(out)).toMatch(/redirect to http:\/\/10\.0\.0\.5\/internal — webhooks do not follow redirects/);
    } finally {
      await r1.close();
    }
  });

  it('gives up at the timeout, and says so', async () => {
    const r1 = await receiver(() => undefined);
    try {
      const out = await postWebhook(r1.url, {}, '{}', { timeoutMs: 200, allowLocal: true });
      expect(out).toMatchObject({ statusCode: null, permanent: false });
      expect(out.error).toBe('No response within 0.2s');
      expect(out.latencyMs).toBeGreaterThanOrEqual(150);
    } finally {
      await r1.close();
    }
  });

  it('reports a refused connection in words', async () => {
    const r1 = await receiver(() => undefined);
    const url = r1.url;
    await r1.close();
    const out = await postWebhook(url, {}, '{}', { timeoutMs: 2000, allowLocal: true });
    expect(out.statusCode).toBeNull();
    expect(out.error).toMatch(/Connection refused/);
  });
});
